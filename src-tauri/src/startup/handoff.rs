//! 起動の引数と 2 つ目の起動からの頼みの処理、ウィンドウを閉じたときの後始末（設計書 12.3・12.6.1・12.6.2）

use tauri::{AppHandle, Manager};

use crate::file_mode::shell::{problems_message, show_problems_async};
use crate::file_mode::{FileMode, TauriShell, WindowShell, FILE_WINDOW_LABEL};
use crate::index::Indexes;
use crate::vault::CurrentVault;
use crate::watcher::Watchers;
use crate::webview_guard::MAIN_WINDOW_LABEL;

/// 最初の起動の振り分け（`setup` から呼ぶ）。パスが無ければ Vault のウィンドウを作る。
/// パスがあればファイルモードで開き（Vault を開いていないので）、Vault のウィンドウは作らない。
/// 開けるパスが 1 つも無ければ理由を出して false（呼び出し側が終了する）
pub fn initial_launch(app: &AppHandle, paths: &[String]) -> Result<bool, String> {
    if paths.is_empty() {
        crate::webview_guard::create_main_window(app).map_err(|e| e.to_string())?;
        return Ok(true);
    }
    let file_mode = app.state::<FileMode>();
    let shell = TauriShell(app.clone());
    let (routed, problems) = file_mode.route(paths, None, &shell);
    if routed.is_empty() {
        crate::startup::show_error(&problems_message(&problems));
        return Ok(false);
    }
    show_problems_async(problems);
    Ok(true)
}

/// 2 つ目の起動からの頼みを 1 つの処理役（スレッド）で順に振り分けるための送り口を作る。パイプの待ち受けは頼みを
/// ここに積むだけにし、振り分けに時間がかかっても次の 2 つ目の起動に応答できるようにする
pub fn start_router(app: AppHandle) -> std::sync::mpsc::Sender<Vec<String>> {
    let (tx, rx) = std::sync::mpsc::channel::<Vec<String>>();
    let spawned = std::thread::Builder::new()
        .name("earlymd-router".into())
        .spawn(move || {
            for paths in rx {
                handle_request(&app, paths);
            }
        });
    if let Err(err) = spawned {
        eprintln!("振り分けの処理役を始められない: {err}");
    }
    tx
}

/// 2 つ目の起動からの頼み。パスが無ければ Vault のウィンドウを前面に出す（無ければ作る。F-10）。
/// パスがあれば今の Vault を見て振り分ける（設計書 12.6.2）
pub fn handle_request(app: &AppHandle, paths: Vec<String>) {
    let file_mode = app.state::<FileMode>();
    let shell = TauriShell(app.clone());
    if paths.is_empty() {
        shell.ensure_main_window();
        shell.focus_main();
        return;
    }
    let vault = app.state::<CurrentVault>().get().ok();
    let (_, problems) = file_mode.route(&paths, vault.as_ref(), &shell);
    show_problems_async(problems);
}

/// ウィンドウが閉じられた（破棄された）ときの後始末
pub fn window_destroyed(app: &AppHandle, label: &str) {
    let file_mode = app.state::<FileMode>();
    if label == MAIN_WINDOW_LABEL {
        // 閉じた Vault を「今開いている Vault」として振り分けに使わないよう、Vault を閉じる（設計書 12.6.1）。
        // 世代を進め、進行中の open_vault が後から Vault を入れ直さないようにする
        {
            let gate = app.state::<crate::vault::MainGate>();
            let _closed = gate.close();
            app.state::<CurrentVault>().clear();
            app.state::<Watchers>().switch(None, &[]);
            app.state::<Indexes>().clear();
        }
        file_mode.main_window_destroyed(&TauriShell(app.clone()));
    } else if label == FILE_WINDOW_LABEL {
        file_mode.file_window_destroyed();
    }
}
