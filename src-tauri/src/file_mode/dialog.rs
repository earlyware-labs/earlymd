//! ファイルモードのネイティブのダイアログ（設計書 12.6.13・8.4）
//!
//! `folder_dialog.rs` と同じく、既に依存している `windows` クレートで Windows 標準のダイアログ（`IFileOpenDialog`・
//! `IFileSaveDialog`）を直接出す。種類は `Markdown（*.md）` だけ。選んだパスは呼び出し側（Rust）が確かめて登録する。
//! 自動テストではダイアログを出さず、[`Dialogs`] を差し替えて選んだパスを渡す。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::ipc::IpcError;

/// ダイアログ（テストで差し替える）
pub trait Dialogs: Send + Sync {
    /// 開くダイアログ（複数選べる）。取り消したら None
    fn pick_open(
        &self,
        owner: Option<isize>,
        folder: Option<&Path>,
    ) -> Result<Option<Vec<String>>, IpcError>;
    /// 保存ダイアログ。取り消したら None
    fn pick_save(
        &self,
        owner: Option<isize>,
        folder: Option<&Path>,
        name: &str,
    ) -> Result<Option<String>, IpcError>;
}

/// ダイアログを出している間は true（2 つ目は出さない）
static SHOWING: AtomicBool = AtomicBool::new(false);

struct ShowingGuard;

impl Drop for ShowingGuard {
    fn drop(&mut self) {
        SHOWING.store(false, Ordering::SeqCst);
    }
}

/// Windows のダイアログ
pub struct NativeDialogs;

impl Dialogs for NativeDialogs {
    fn pick_open(
        &self,
        owner: Option<isize>,
        folder: Option<&Path>,
    ) -> Result<Option<Vec<String>>, IpcError> {
        if SHOWING.swap(true, Ordering::SeqCst) {
            return Ok(None);
        }
        let _guard = ShowingGuard;
        platform::pick_open(owner, folder)
    }

    fn pick_save(
        &self,
        owner: Option<isize>,
        folder: Option<&Path>,
        name: &str,
    ) -> Result<Option<String>, IpcError> {
        if SHOWING.swap(true, Ordering::SeqCst) {
            return Ok(None);
        }
        let _guard = ShowingGuard;
        platform::pick_save(owner, folder, name)
    }
}

/// 親にするウィンドウのハンドル（スレッドをまたいで渡すため数値にする）
#[cfg(windows)]
pub fn owner_handle<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) -> Option<isize> {
    window.hwnd().ok().map(|hwnd| hwnd.0 as isize)
}

#[cfg(not(windows))]
pub fn owner_handle<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>) -> Option<isize> {
    None
}

fn internal(err: impl std::fmt::Display) -> IpcError {
    IpcError::Internal {
        message: format!("ファイルのダイアログを出せない: {err}"),
    }
}

#[cfg(windows)]
mod platform {
    use std::path::Path;

    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileOpenDialog, FileSaveDialog, IFileDialog, IFileOpenDialog, IFileSaveDialog, IShellItem,
        SHCreateItemFromParsingName, FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM,
        FOS_NOCHANGEDIR, FOS_OVERWRITEPROMPT, FOS_PATHMUSTEXIST, SIGDN_FILESYSPATH,
    };

    use super::internal;
    use crate::ipc::IpcError;

    struct ComScope;

    impl Drop for ComScope {
        fn drop(&mut self) {
            // SAFETY: 同じスレッドで成功した CoInitializeEx と対にして呼ぶ
            unsafe { CoUninitialize() };
        }
    }

    fn owner_hwnd(owner: Option<isize>) -> Option<HWND> {
        owner.map(|h| HWND(h as *mut core::ffi::c_void))
    }

    /// 種類（Markdown だけ）と最初のフォルダを設定する
    ///
    /// SAFETY: COM を初期化したスレッドで呼ぶ
    unsafe fn prepare(
        dialog: &IFileDialog,
        folder: Option<&Path>,
        title: &str,
    ) -> Result<(), IpcError> {
        let name = HSTRING::from("Markdown（*.md）");
        let spec = HSTRING::from("*.md");
        let filters = [COMDLG_FILTERSPEC {
            pszName: PCWSTR(name.as_ptr()),
            pszSpec: PCWSTR(spec.as_ptr()),
        }];
        dialog.SetFileTypes(&filters).map_err(internal)?;
        dialog
            .SetDefaultExtension(&HSTRING::from("md"))
            .map_err(internal)?;
        dialog.SetTitle(&HSTRING::from(title)).map_err(internal)?;
        if let Some(folder) = folder.and_then(crate::file_mode::check::display_of) {
            if let Ok(item) =
                SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(folder), None)
            {
                let _ = dialog.SetFolder(&item);
            }
        }
        Ok(())
    }

    /// SAFETY: COM を初期化したスレッドで呼ぶ
    unsafe fn path_of(item: &IShellItem) -> Result<String, IpcError> {
        let raw = item.GetDisplayName(SIGDN_FILESYSPATH).map_err(internal)?;
        let path = raw.to_string();
        CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
        path.map_err(|err| IpcError::Io {
            path: None,
            message: format!("選んだファイルのパスを扱えない: {err}"),
        })
    }

    pub fn pick_open(
        owner: Option<isize>,
        folder: Option<&Path>,
    ) -> Result<Option<Vec<String>>, IpcError> {
        // SAFETY: COM はこのスレッドで初期化し（ComScope で戻す）、インターフェースはこの関数の中だけで使う
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE)
                .ok()
                .map_err(internal)?;
            let _com = ComScope;
            let dialog: IFileOpenDialog =
                CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER).map_err(internal)?;
            let options = dialog.GetOptions().map_err(internal)?;
            dialog
                .SetOptions(
                    options
                        | FOS_ALLOWMULTISELECT
                        | FOS_FILEMUSTEXIST
                        | FOS_PATHMUSTEXIST
                        | FOS_FORCEFILESYSTEM
                        | FOS_NOCHANGEDIR,
                )
                .map_err(internal)?;
            prepare(&dialog.clone().into(), folder, "ファイルを開く")?;
            if let Err(err) = dialog.Show(owner_hwnd(owner)) {
                if err.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(None);
                }
                return Err(internal(err));
            }
            let items = dialog.GetResults().map_err(internal)?;
            let count = items.GetCount().map_err(internal)?;
            let mut paths = Vec::new();
            for i in 0..count {
                let item = items.GetItemAt(i).map_err(internal)?;
                paths.push(path_of(&item)?);
            }
            Ok(Some(paths))
        }
    }

    pub fn pick_save(
        owner: Option<isize>,
        folder: Option<&Path>,
        name: &str,
    ) -> Result<Option<String>, IpcError> {
        // SAFETY: 同上
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE)
                .ok()
                .map_err(internal)?;
            let _com = ComScope;
            let dialog: IFileSaveDialog =
                CoCreateInstance(&FileSaveDialog, None, CLSCTX_INPROC_SERVER).map_err(internal)?;
            let options = dialog.GetOptions().map_err(internal)?;
            // 既にあるファイルを選んでも上書きの確認は出さない（Rust が作らずに alreadyExists を返す。設計書 12.6.13）
            dialog
                .SetOptions(
                    (options & !FOS_OVERWRITEPROMPT)
                        | FOS_PATHMUSTEXIST
                        | FOS_FORCEFILESYSTEM
                        | FOS_NOCHANGEDIR,
                )
                .map_err(internal)?;
            prepare(&dialog.clone().into(), folder, "名前を付けて保存")?;
            dialog.SetFileName(&HSTRING::from(name)).map_err(internal)?;
            if let Err(err) = dialog.Show(owner_hwnd(owner)) {
                if err.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(None);
                }
                return Err(internal(err));
            }
            let item = dialog.GetResult().map_err(internal)?;
            path_of(&item).map(Some)
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;

    use crate::ipc::IpcError;

    pub fn pick_open(_: Option<isize>, _: Option<&Path>) -> Result<Option<Vec<String>>, IpcError> {
        Err(super::internal("Windows 以外には対応していない"))
    }

    pub fn pick_save(
        _: Option<isize>,
        _: Option<&Path>,
        _: &str,
    ) -> Result<Option<String>, IpcError> {
        Err(super::internal("Windows 以外には対応していない"))
    }
}
