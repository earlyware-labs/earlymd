//! ウィンドウを作る・前面に出す・イベントを送る・知らせを出す処理（設計書 12.6.1・12.6.2）
//!
//! 振り分けや頼みの処理（`FileMode`）はこの trait を通してウィンドウに触れる。テストでは差し替える。

use std::sync::Arc;

use tauri::{AppHandle, Emitter as _, Manager, Runtime};

use crate::ipc::events::{
    FileChangedPayload, FileVaultMembershipPayload, WindowRequestsPayload, FILE_CHANGED,
    FILE_VAULT_MEMBERSHIP, WINDOW_REQUESTS,
};
use crate::ipc::file_mode::{OpenProblem, OpenProblemReason};
use crate::webview_guard::MAIN_WINDOW_LABEL;

use super::{Emitter, FileMode, FILE_WINDOW_LABEL};

/// ウィンドウの操作
pub trait WindowShell: Send + Sync {
    /// ファイルモードのウィンドウが無ければ作る
    fn ensure_file_window(&self, file_mode: &FileMode);
    /// Vault のウィンドウが無ければ作る
    fn ensure_main_window(&self);
    fn focus_file(&self);
    fn focus_main(&self);
    /// ファイルモードのウィンドウに `window-requests` を送る
    fn notify_file_requests(&self);
    /// Vault のウィンドウに `window-requests` を送る
    fn notify_vault_requests(&self);
    /// ファイルモードのウィンドウに `file-vault-membership` を送る
    fn notify_membership(&self);
    /// 監視のスレッドから使う送り先
    fn emitter(&self) -> Arc<dyn Emitter>;
}

/// 製品のウィンドウの操作
pub struct TauriShell<R: Runtime>(pub AppHandle<R>);

impl<R: Runtime> TauriShell<R> {
    fn focus(&self, label: &str) {
        let Some(window) = self.0.get_webview_window(label) else {
            return;
        };
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    }

    fn file_session(&self) -> u64 {
        self.0.try_state::<FileMode>().map_or(0, |fm| fm.session())
    }
}

/// `file-changed` を送る（監視のスレッドから）
struct TauriEmitter<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Emitter for TauriEmitter<R> {
    fn file_changed(&self, payload: FileChangedPayload) {
        if let Err(err) = self.0.emit_to(FILE_WINDOW_LABEL, FILE_CHANGED, payload) {
            eprintln!("file-changed を送れなかった: {err}");
        }
    }
}

impl<R: Runtime> WindowShell for TauriShell<R> {
    fn ensure_file_window(&self, file_mode: &FileMode) {
        if self.0.get_webview_window(FILE_WINDOW_LABEL).is_some() {
            return;
        }
        file_mode.window_created();
        if let Err(err) = crate::webview_guard::create_window(&self.0, FILE_WINDOW_LABEL) {
            eprintln!("ファイルモードのウィンドウを作れない: {err}");
        }
    }

    fn ensure_main_window(&self) {
        // 有無の確かめと作成は create_main_window が 1 つずつ行う
        if let Err(err) = crate::webview_guard::create_main_window(&self.0) {
            eprintln!("Vault のウィンドウを作れない: {err}");
        }
    }

    fn focus_file(&self) {
        self.focus(FILE_WINDOW_LABEL);
    }

    fn focus_main(&self) {
        self.focus(MAIN_WINDOW_LABEL);
    }

    fn notify_file_requests(&self) {
        let _ = self
            .0
            .emit_to(FILE_WINDOW_LABEL, WINDOW_REQUESTS, WindowRequestsPayload {});
    }

    fn notify_vault_requests(&self) {
        let _ = self
            .0
            .emit_to(MAIN_WINDOW_LABEL, WINDOW_REQUESTS, WindowRequestsPayload {});
    }

    fn notify_membership(&self) {
        let session = self.file_session();
        let _ = self.0.emit_to(
            FILE_WINDOW_LABEL,
            FILE_VAULT_MEMBERSHIP,
            FileVaultMembershipPayload { session },
        );
    }

    fn emitter(&self) -> Arc<dyn Emitter> {
        Arc::new(TauriEmitter(self.0.clone()))
    }
}

/// 開けなかったパスの知らせの文言（メッセージボックス。設計書 12.6.2）
pub fn problems_message(problems: &[OpenProblem]) -> String {
    let mut text = String::from("次のファイルを開けませんでした。\n");
    for p in problems {
        let reason = match p.reason {
            OpenProblemReason::InvalidPath => "扱えないパスです",
            OpenProblemReason::NotFound => "見つかりません",
            OpenProblemReason::NotMarkdown => ".md のファイルではありません",
            OpenProblemReason::ObsidianFolder => ".obsidian フォルダの中のファイルは開きません",
            OpenProblemReason::IsFolder => "フォルダです",
            OpenProblemReason::Unreadable => "読み取れません",
            OpenProblemReason::BackupNotRestored => {
                "見つかりません（保存の途中のバックアップが残っています。README の手順で元に戻してください）"
            }
        };
        text.push_str(&format!("\n・{}\n　{reason}", p.path));
    }
    text
}

/// 開けなかったパスを、ほかの処理を止めないよう別のスレッドのメッセージボックスで知らせる
pub fn show_problems_async(problems: Vec<OpenProblem>) {
    if problems.is_empty() {
        return;
    }
    let text = problems_message(&problems);
    let _ = std::thread::Builder::new()
        .name("earlymd-open-problems".into())
        .spawn(move || crate::startup::show_error(&text));
}
