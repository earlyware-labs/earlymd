//! Windows Shell API の呼び出し（実装計画 A3。設計書 8.6、S1）
//!
//! - [`ShellRecycler`]：`IFileOperation` でごみ箱へ送る（[`super::trash::Recycler`] の製品の実装）。
//!   `PreDeleteItem` でごみ箱へ送る指定（`TSF_DELETE_RECYCLE_IF_POSSIBLE`）が無い項目を `E_ABORT` で中止し、
//!   `PostDeleteItem` の報告を記録して返す。判定はしない（判定は `trash` の、差し替えられる部分で行う）。
//! - [`SystemBin`]：ごみ箱の設定（ボリューム GUID・`MaxCapacity`・`NukeOnDelete`・ポリシー）を読む
//!   （[`super::trash::BinSettings`] の製品の実装）。読み取りだけで、何も変えない。
//! - [`reveal`]：エクスプローラーで項目の場所を開く（`SHOpenFolderAndSelectItems`。ファイルは開かない・実行しない）。
//! - [`open_file`]・[`open_url`]（C4）：既定のアプリ・既定のブラウザで開く（`ShellExecuteExW` の `open`）。
//!   開いてよいかの判定（拡張子の許可リスト・http/https だけ）は呼び出し側（`attach`）が済ませてから呼ぶ。
//!
//! COM を使う処理は、毎回専用のスレッドを立てて STA で初期化して行う（Tauri の非同期の実行環境のスレッドの
//! COM の状態に左右されないため）。自動テストからは呼ばない（実際にごみ箱へ送らない。S1 の注意 1）。

use std::path::{Path, PathBuf};

/// Shell API・Win32 API に渡す形のパス（`\\?\` を外す。`\\?\UNC\server\share` は `\\server\share`）。
/// Shell の API は `\\?\` の付いたパスを解釈できないことがあるため。長いパスも Windows 10 以降の Shell は扱える（S1 の 5）
pub(crate) fn plain_path(path: &Path) -> PathBuf {
    let Some(s) = path.to_str() else {
        return path.to_path_buf();
    };
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

#[cfg(windows)]
pub use platform::{open_file, open_url, reveal, ShellRecycler, SystemBin};

#[cfg(all(windows, test))]
pub(crate) use platform::pre_delete;

#[cfg(not(windows))]
pub use fallback::{open_file, open_url, reveal, ShellRecycler, SystemBin};

#[cfg(windows)]
mod platform {
    use std::cell::RefCell;
    use std::io;
    use std::path::{Path, PathBuf};
    use std::rc::Rc;

    use windows::core::{implement, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS, E_ABORT, E_UNEXPECTED};
    use windows::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::System::Registry::{
        RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IFileOperationProgressSink, IFileOperationProgressSink_Impl,
        ILCreateFromPathW, ILFree, IShellItem, SHCreateItemFromParsingName,
        SHOpenFolderAndSelectItems, ShellExecuteExW, FILEOPERATION_FLAGS, SHELLEXECUTEINFOW,
        SICHINT_CANONICAL, SICHINT_TEST_FILESYSPATH_IF_NOT_EQUAL, SIGDN_FILESYSPATH,
    };
    use windows_core::Ref;

    use super::plain_path;
    use crate::fs_ops::trash::{
        pre_delete_allows, BinInfo, BinSettings, PostReport, RecycleRun, Recycler,
    };

    /// FOF_ALLOWUNDO
    const FOF_ALLOWUNDO: u32 = 0x0040;
    /// FOF_NO_UI（FOF_SILENT | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_NOCONFIRMMKDIR）
    const FOF_NO_UI: u32 = 0x0614;
    /// FOFX_RECYCLEONDELETE（Windows 8 以降）
    const FOFX_RECYCLEONDELETE: u32 = 0x0008_0000;

    const BITBUCKET_VOLUME: &str =
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume";
    const POLICIES_EXPLORER: &str = r"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";

    /// NUL で終わる UTF-16 の文字列
    fn wide_str(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    fn wide_path(path: &Path) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        plain_path(path)
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect()
    }

    fn from_wide(buf: &[u16]) -> String {
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..n])
    }

    /// このスレッドの COM の初期化を、落としたときに戻す
    struct ComScope;

    impl ComScope {
        fn enter() -> windows::core::Result<ComScope> {
            // SAFETY: このスレッドで初期化し、Drop で同じスレッドで解除する
            unsafe {
                CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).ok()?
            };
            Ok(ComScope)
        }
    }

    impl Drop for ComScope {
        fn drop(&mut self) {
            // SAFETY: enter で成功した CoInitializeEx と対にして呼ぶ
            unsafe { CoUninitialize() };
        }
    }

    /// 専用のスレッドで COM（STA）を初期化して `f` を実行する。スレッドを立てられない・`f` が途中で
    /// 止まった（panic）ときは None
    fn on_sta_thread<T: Send + 'static>(
        f: impl FnOnce() -> windows::core::Result<T> + Send + 'static,
    ) -> Option<windows::core::Result<T>> {
        let handle = std::thread::Builder::new()
            .name("earlymd-shell".into())
            .spawn(move || {
                let _com = ComScope::enter()?;
                f()
            })
            .ok()?;
        handle.join().ok()
    }

    /// `IShellItem` のファイルシステム上のパス
    fn item_path(item: &IShellItem) -> Option<PathBuf> {
        // SAFETY: GetDisplayName が返した文字列は、写し取った後に CoTaskMemFree で 1 回だけ解放する
        unsafe {
            let raw = item.GetDisplayName(SIGDN_FILESYSPATH).ok()?;
            let s = raw.to_string();
            CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
            s.ok().map(PathBuf::from)
        }
    }

    // ───────────── ごみ箱へ送る ─────────────

    /// 製品のごみ箱送り（`IFileOperation`）
    pub struct ShellRecycler;

    impl Recycler for ShellRecycler {
        fn recycle(&self, target: &Path) -> Result<RecycleRun, i32> {
            let target = target.to_path_buf();
            match on_sta_thread(move || recycle_on_this_thread(&target)) {
                Some(Ok(result)) => result,
                // COM の初期化に失敗した：まだ何もしていない
                Some(Err(err)) => Err(err.code().0),
                // スレッドを立てられない、または途中で止まった：何が起きたか分からないので、
                // 実在確認だけで判定させる（成功とは扱われない）
                None => Ok(RecycleRun {
                    perform_hr: E_UNEXPECTED.0,
                    any_aborted: None,
                    posts: Vec::new(),
                    vetoed: 0,
                }),
            }
        }
    }

    /// 外側の Err は COM の初期化の失敗。内側の Err(HRESULT) は `PerformOperations` の前の失敗（何も消していない）
    fn recycle_on_this_thread(target: &Path) -> windows::core::Result<Result<RecycleRun, i32>> {
        let path = wide_path(target);
        let posts = Rc::new(RefCell::new(Vec::new()));
        let vetoed = Rc::new(RefCell::new(0));
        // SAFETY: COM はこのスレッドで初期化済み（on_sta_thread）。引数の文字列は呼び出しの間生きている
        unsafe {
            let prepared = (|| -> windows::core::Result<(IFileOperation, u32)> {
                let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
                op.SetOperationFlags(FILEOPERATION_FLAGS(
                    FOFX_RECYCLEONDELETE | FOF_ALLOWUNDO | FOF_NO_UI,
                ))?;
                let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(path.as_ptr()), None)?;
                let sink: IFileOperationProgressSink = Sink {
                    target: item.clone(),
                    target_path: item_path(&item),
                    posts: Rc::clone(&posts),
                    vetoed: Rc::clone(&vetoed),
                }
                .into();
                let cookie = op.Advise(&sink)?;
                op.DeleteItem(&item, None)?;
                Ok((op, cookie))
            })();
            let (op, cookie) = match prepared {
                Ok(prepared) => prepared,
                Err(err) => return Ok(Err(err.code().0)),
            };
            let perform_hr = match op.PerformOperations() {
                Ok(()) => 0,
                Err(err) => err.code().0,
            };
            let any_aborted = op.GetAnyOperationsAborted().ok().map(|b| b.as_bool());
            let _ = op.Unadvise(cookie);
            let posts = posts.borrow().clone();
            let vetoed = *vetoed.borrow();
            Ok(Ok(RecycleRun {
                perform_hr,
                any_aborted,
                posts,
                vetoed,
            }))
        }
    }

    /// `PreDeleteItem` での中止と `PostDeleteItem` の記録（S1 の判定方法の手順 2・3）
    #[implement(IFileOperationProgressSink)]
    struct Sink {
        /// `DeleteItem` に渡した項目（`PostDeleteItem` の項目と比べる。パスは 8.3 形式で返ることがあるため、
        /// 文字列ではなく `IShellItem::Compare` で比べる。S1 の注意点）
        target: IShellItem,
        target_path: Option<PathBuf>,
        posts: Rc<RefCell<Vec<PostReport>>>,
        vetoed: Rc<RefCell<usize>>,
    }

    impl Sink {
        fn is_target(&self, item: &IShellItem) -> bool {
            // SAFETY: どちらも有効な IShellItem
            let same = unsafe {
                self.target.Compare(
                    item,
                    (SICHINT_CANONICAL.0 | SICHINT_TEST_FILESYSPATH_IF_NOT_EQUAL.0) as u32,
                )
            };
            same.is_ok_and(|order| order == 0)
                || matches!((&self.target_path, item_path(item)), (Some(a), Some(b)) if a.as_os_str().eq_ignore_ascii_case(b.as_os_str()))
        }
    }

    /// `PreDeleteItem` の戻り値：ごみ箱へ送る指定が無ければ中止の件数を増やして `E_ABORT`（判定は
    /// [`pre_delete_allows`]。コールバックから切り出してテストする）
    pub(crate) fn pre_delete(flags: u32, vetoed: &RefCell<usize>) -> windows::core::Result<()> {
        if pre_delete_allows(flags, &mut vetoed.borrow_mut()) {
            Ok(())
        } else {
            Err(E_ABORT.into())
        }
    }

    #[allow(non_snake_case)]
    impl IFileOperationProgressSink_Impl for Sink_Impl {
        fn StartOperations(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn FinishOperations(&self, _hrresult: HRESULT) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreRenameItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostRenameItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
            _: HRESULT,
            _: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreMoveItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostMoveItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
            _: HRESULT,
            _: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PreCopyItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostCopyItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
            _: HRESULT,
            _: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        /// ごみ箱へ送る指定が無い項目（ごみ箱を使えない場所。完全削除されてしまう）は中止する（S1 の結論 2）
        fn PreDeleteItem(
            &self,
            dwflags: u32,
            _psiitem: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            pre_delete(dwflags, &self.vetoed)
        }
        fn PostDeleteItem(
            &self,
            _dwflags: u32,
            psiitem: Ref<'_, IShellItem>,
            hrdelete: HRESULT,
            psinewlycreated: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            let item = psiitem.as_ref();
            self.posts.borrow_mut().push(PostReport {
                path: item.and_then(item_path),
                hr: hrdelete.0,
                recycled_to: psinewlycreated.as_ref().is_some(),
                is_target: item.is_some_and(|i| self.is_target(i)),
            });
            Ok(())
        }
        fn PreNewItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn PostNewItem(
            &self,
            _: u32,
            _: Ref<'_, IShellItem>,
            _: &PCWSTR,
            _: &PCWSTR,
            _: u32,
            _: HRESULT,
            _: Ref<'_, IShellItem>,
        ) -> windows::core::Result<()> {
            Ok(())
        }
        fn UpdateProgress(&self, _: u32, _: u32) -> windows::core::Result<()> {
            Ok(())
        }
        fn ResetTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn PauseTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
        fn ResumeTimer(&self) -> windows::core::Result<()> {
            Ok(())
        }
    }

    // ───────────── ごみ箱の設定（事前チェック） ─────────────

    /// 製品のごみ箱の設定の読み取り（レジストリとボリューム。読み取りだけ）
    pub struct SystemBin;

    impl BinSettings for SystemBin {
        fn bin_info(&self, target: &Path) -> BinInfo {
            read_bin_info(target)
        }
    }

    /// DWORD の値を読む。値・キーが無ければ None
    fn reg_dword(root: HKEY, subkey: &str, value: &str) -> Result<Option<u32>, String> {
        let sk = wide_str(subkey);
        let v = wide_str(value);
        let mut data: u32 = 0;
        let mut cb = std::mem::size_of::<u32>() as u32;
        // SAFETY: data と cb はこの呼び出しの間生きている。読み取りだけを行う
        let r = unsafe {
            RegGetValueW(
                root,
                PCWSTR(sk.as_ptr()),
                PCWSTR(v.as_ptr()),
                RRF_RT_REG_DWORD,
                None,
                Some(std::ptr::from_mut(&mut data).cast()),
                Some(&mut cb),
            )
        };
        if r == ERROR_SUCCESS {
            Ok(Some(data))
        } else if r == ERROR_FILE_NOT_FOUND {
            Ok(None)
        } else {
            Err(format!(
                r"レジストリ {subkey}\{value} を読めない（{}）",
                r.0
            ))
        }
    }

    /// `target` があるドライブのごみ箱の設定を読む（S1 の `capacity::bin_info` と同じ。読み取りだけ）
    fn read_bin_info(target: &Path) -> BinInfo {
        let mut info = BinInfo::default();
        let pw = wide_path(target);
        let mut mount = vec![0u16; 1024];
        // SAFETY: 読み取りだけの API。バッファはこの関数の間だけ使う
        if let Err(e) = unsafe { GetVolumePathNameW(PCWSTR(pw.as_ptr()), &mut mount) } {
            info.errors
                .push(format!("ボリュームのパスを求められない: {e}"));
            return info;
        }
        let mount = from_wide(&mount);
        let mw = wide_str(&mount);

        let mut volume = vec![0u16; 64];
        // SAFETY: 同上。ネットワークドライブ・subst では失敗する（ボリュームを特定できない）
        if unsafe { GetVolumeNameForVolumeMountPointW(PCWSTR(mw.as_ptr()), &mut volume) }.is_ok() {
            let v = from_wide(&volume);
            info.volume_guid = match (v.find('{'), v.find('}')) {
                (Some(a), Some(b)) if a < b => Some(v[a..=b].to_string()),
                _ => None,
            };
        }

        let mut total: u64 = 0;
        // SAFETY: 同上
        if unsafe { GetDiskFreeSpaceExW(PCWSTR(mw.as_ptr()), None, Some(&mut total), None) }.is_ok()
        {
            info.volume_total = Some(total);
        }

        let mut errors = Vec::new();
        let mut keep = |r: Result<Option<u32>, String>| match r {
            Ok(v) => v,
            Err(e) => {
                errors.push(e);
                None
            }
        };
        if let Some(guid) = &info.volume_guid {
            let key = format!(r"{BITBUCKET_VOLUME}\{guid}");
            info.max_capacity_mb = keep(reg_dword(HKEY_CURRENT_USER, &key, "MaxCapacity"));
            info.nuke_on_delete = keep(reg_dword(HKEY_CURRENT_USER, &key, "NukeOnDelete"));
        }
        // ポリシーは HKLM を優先し、無ければ HKCU を見る
        let mut policy = |name: &str| {
            keep(reg_dword(HKEY_LOCAL_MACHINE, POLICIES_EXPLORER, name))
                .or_else(|| keep(reg_dword(HKEY_CURRENT_USER, POLICIES_EXPLORER, name)))
        };
        info.policy_no_recycle = policy("NoRecycleFiles");
        info.policy_size_percent = policy("RecycleBinSize");
        info.errors.extend(errors);
        info
    }

    // ───────────── エクスプローラーで場所を開く ─────────────

    /// エクスプローラーで `path` の親フォルダを開き、`path` を選んだ状態にする（開かない・実行しない）
    pub fn reveal(path: &Path) -> io::Result<()> {
        let wide = wide_path(path);
        let result = on_sta_thread(move || {
            // SAFETY: COM はこのスレッドで初期化済み。ILCreateFromPathW が返した ITEMIDLIST は ILFree で 1 回だけ解放する
            unsafe {
                let pidl = ILCreateFromPathW(PCWSTR(wide.as_ptr()));
                if pidl.is_null() {
                    return Err(windows::core::Error::from(E_UNEXPECTED));
                }
                let shown = SHOpenFolderAndSelectItems(pidl, None, 0);
                ILFree(Some(pidl));
                shown
            }
        });
        match result {
            Some(Ok(())) => Ok(()),
            Some(Err(err)) => Err(io::Error::other(format!(
                "エクスプローラーで開けない: {err}"
            ))),
            None => Err(io::Error::other("エクスプローラーで開けない")),
        }
    }

    // ───────────── 既定のアプリ・ブラウザで開く（C4） ─────────────

    /// SEE_MASK_NOASYNC（このスレッドはすぐ終わるので、起動の処理を終えてから戻らせる）
    const SEE_MASK_NOASYNC: u32 = 0x0000_0100;
    /// SEE_MASK_FLAG_NO_UI（開けないときに Windows のエラーのダイアログを出さず、失敗として返す）
    const SEE_MASK_FLAG_NO_UI: u32 = 0x0000_0400;
    /// SW_SHOWNORMAL
    const SW_SHOWNORMAL: i32 = 1;

    /// `ShellExecuteExW` の動詞 `open` で `target`（ファイルのパスか URL）を開く。引数（`lpParameters`）は渡さない
    fn shell_open(target: Vec<u16>, what: &'static str) -> io::Result<()> {
        let result = on_sta_thread(move || {
            let verb = wide_str("open");
            let mut info = SHELLEXECUTEINFOW {
                cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
                fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
                lpVerb: PCWSTR(verb.as_ptr()),
                lpFile: PCWSTR(target.as_ptr()),
                nShow: SW_SHOWNORMAL,
                ..Default::default()
            };
            // SAFETY: COM はこのスレッドで初期化済み。info の文字列は NUL で終わり、呼び出しの間は生きている
            unsafe { ShellExecuteExW(&mut info) }
        });
        match result {
            Some(Ok(())) => Ok(()),
            Some(Err(err)) => Err(io::Error::other(format!("{what}で開けない: {err}"))),
            None => Err(io::Error::other(format!("{what}で開けない"))),
        }
    }

    /// 既定のアプリでファイルを開く（許可リストの確認と、Shell に渡す形（`\\?\` の無い形）への変換・同じファイルを
    /// 指すことの確認は、呼び出し側の `attach` が済ませる。ここでの `plain_path` は何も変えない）
    pub fn open_file(path: &Path) -> io::Result<()> {
        shell_open(wide_path(path), "既定のアプリ")
    }

    /// 既定のブラウザで URL を開く（http・https の確認と正規化は呼び出し側で済ませる）
    pub fn open_url(url: &str) -> io::Result<()> {
        shell_open(wide_str(url), "既定のブラウザ")
    }
}

/// Windows 以外（開発時のコンパイル用。何もしない）
#[cfg(not(windows))]
mod fallback {
    use std::io;
    use std::path::Path;

    use crate::fs_ops::trash::{BinInfo, BinSettings, RecycleRun, Recycler};

    /// E_NOTIMPL
    const E_NOTIMPL: i32 = 0x8000_4001_u32 as i32;

    pub struct ShellRecycler;

    impl Recycler for ShellRecycler {
        fn recycle(&self, _target: &Path) -> Result<RecycleRun, i32> {
            Err(E_NOTIMPL)
        }
    }

    pub struct SystemBin;

    impl BinSettings for SystemBin {
        fn bin_info(&self, _target: &Path) -> BinInfo {
            BinInfo {
                errors: vec!["Windows 以外ではごみ箱を使わない".into()],
                ..BinInfo::default()
            }
        }
    }

    pub fn reveal(_path: &Path) -> io::Result<()> {
        Err(io::Error::other("Windows 以外には対応していない"))
    }

    pub fn open_file(_path: &Path) -> io::Result<()> {
        Err(io::Error::other("Windows 以外には対応していない"))
    }

    pub fn open_url(_url: &str) -> io::Result<()> {
        Err(io::Error::other("Windows 以外には対応していない"))
    }
}
