//! フォルダを選ぶダイアログ（`pick_vault_folder`。実装計画 C1、要求 F-01）
//!
//! Tauri のダイアログ用プラグイン（tauri-plugin-dialog）は使わない。ファイルシステム用プラグイン
//! （設計書 2 章で使わないとしたもの）に依存し、画面から呼べるコマンドも増えるため。代わりに、既に依存している
//! `windows` クレートで Windows 標準のフォルダ選択ダイアログ（`IFileOpenDialog`）を直接出す。
//! 画面から触れるのはこのコマンドだけで、権限（capability）の追加は要らない。

use std::sync::atomic::{AtomicBool, Ordering};

use crate::ipc::IpcError;

/// ダイアログを出している間は true（2 つ目は出さない）
static SHOWING: AtomicBool = AtomicBool::new(false);

/// 落としたときに `SHOWING` を戻す
struct ShowingGuard;

impl Drop for ShowingGuard {
    fn drop(&mut self) {
        SHOWING.store(false, Ordering::SeqCst);
    }
}

/// `pick_vault_folder`（docs/contracts/ipc.md）。選んだ絶対パス、取り消したら null
#[tauri::command]
pub async fn pick_vault_folder(window: tauri::WebviewWindow) -> Result<Option<String>, IpcError> {
    if SHOWING.swap(true, Ordering::SeqCst) {
        return Ok(None);
    }
    let _guard = ShowingGuard;
    let owner = owner_handle(&window);
    // ダイアログは閉じるまで戻らないので、画面の処理を止めないよう別のスレッドで出す
    tauri::async_runtime::spawn_blocking(move || platform::pick_folder(owner))
        .await
        .map_err(|e| IpcError::Internal {
            message: e.to_string(),
        })?
}

/// 親にするウィンドウのハンドル（スレッドをまたいで渡すため数値にする）
#[cfg(windows)]
fn owner_handle(window: &tauri::WebviewWindow) -> Option<isize> {
    window.hwnd().ok().map(|hwnd| hwnd.0 as isize)
}

#[cfg(not(windows))]
fn owner_handle(_window: &tauri::WebviewWindow) -> Option<isize> {
    None
}

fn internal(err: impl std::fmt::Display) -> IpcError {
    IpcError::Internal {
        message: format!("フォルダ選択のダイアログを出せない: {err}"),
    }
}

#[cfg(windows)]
mod platform {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST,
        FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    use super::internal;
    use crate::ipc::IpcError;

    /// このスレッドの COM の初期化を、落としたときに戻す
    struct ComScope;

    impl Drop for ComScope {
        fn drop(&mut self) {
            // SAFETY: 同じスレッドで成功した CoInitializeEx と対にして呼ぶ
            unsafe { CoUninitialize() };
        }
    }

    /// ダイアログを出して、選んだフォルダの絶対パスを返す（取り消したら None）
    pub fn pick_folder(owner: Option<isize>) -> Result<Option<String>, IpcError> {
        // SAFETY: COM はこのスレッドで初期化し（ComScope で戻す）、インターフェースはこの関数の中だけで使う。
        // GetDisplayName が返した文字列は CoTaskMemFree で 1 回だけ解放する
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
                        | FOS_PICKFOLDERS
                        | FOS_FORCEFILESYSTEM
                        | FOS_PATHMUSTEXIST
                        | FOS_NOCHANGEDIR,
                )
                .map_err(internal)?;
            dialog
                .SetTitle(&HSTRING::from("ノート保管フォルダを選ぶ"))
                .map_err(internal)?;
            let owner = owner.map(|h| HWND(h as *mut core::ffi::c_void));
            if let Err(err) = dialog.Show(owner) {
                if err.code() == ERROR_CANCELLED.to_hresult() {
                    return Ok(None);
                }
                return Err(internal(err));
            }
            let item = dialog.GetResult().map_err(internal)?;
            let raw = item.GetDisplayName(SIGDN_FILESYSPATH).map_err(internal)?;
            let path = raw.to_string();
            CoTaskMemFree(Some(raw.0 as *const core::ffi::c_void));
            path.map(Some).map_err(|err| IpcError::Io {
                path: None,
                message: format!("選んだフォルダのパスを扱えない: {err}"),
            })
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use crate::ipc::IpcError;

    pub fn pick_folder(_owner: Option<isize>) -> Result<Option<String>, IpcError> {
        Err(super::internal("Windows 以外には対応していない"))
    }
}
