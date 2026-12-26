// release ビルドでは Windows のコンソール窓を出さない
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// 画像の表示用の asset プロトコル（C2）
mod asset;
// 添付ファイルの保存・既定のアプリで開く・外部 URL を開く（C4）
mod attach;
// 診断ログ（完全削除の検知などを %LOCALAPPDATA%\local.earlymd.app\logs に残す。設計書 5 章・8.6）
mod diag_log;
// ファイルモード（.md をダブルクリックで開く。FM1、設計書 12.6）
mod file_mode;
// 索引（設計書 11 章、B1・B2）と、変更と索引の連携（B4。index::sync）。索引の参照の一部（Index::notes、
// Indexes::is_accurate など）は A5・A6 が使い始めるまで未使用
#[allow(dead_code)]
mod index;
// 設定と Vault ごとの状態（C1）。vault_state_path などは C3 が使い始めるまで未使用
#[allow(dead_code)]
mod config;
mod folder_dialog;
// ノートの読み込み・原子的保存・新規作成（A2）、フォルダの作成・名前変更・移動・ごみ箱への削除（A3）。
// 保存の差し込み口（SaveHooks）などはテストからだけ使う
mod fs_ops;
mod ipc;
// 起動処理：多重起動の防止・WebView2 の確認・設定の先読み（C3、設計書 12.3）
mod startup;
// Vault とパス検証（A1）。パス検証・除外規則の多くは後続タスク（A2〜A6・C2・C4）が使い始めるまで未使用
#[allow(dead_code)]
mod vault;
// Vault の監視と自分の書き込みの除外（A4）。再走査中かは索引の側（Indexes::check_link_update。B4）に問い合わせるので、
// 監視の側の問い合わせ（Watchers::is_rescanning）は未使用
#[allow(dead_code)]
mod watcher;
mod webview_guard;

use tauri::Manager;

/// 表示用の版の目印（R1d、設計書 14 章）。build.rs が package.json の version と releaseCandidate から作った表示用の版
/// （例：1.0.0-rc2）を、exe の中に平文で残す。梱包のスクリプト（scripts/release/package.ps1）が exe を起動せずに
/// バイト列から読み、画面の表示用の版と同じか確かめる。前後の NUL は目印のレコードの区切り。
/// build.rs は、exe に取り込む画面の出力の目印がこの版と同じでなければビルドを失敗させる
#[used]
static DISPLAY_VERSION_MARKER: &str = concat!(
    "\0EARLYMD_DISPLAY_VERSION=",
    env!("EARLYMD_DISPLAY_VERSION"),
    "\0"
);

#[cfg(test)]
mod release_version;

fn main() {
    // 目印を最適化で消させない（値を使うだけで、動作には関わらない）
    std::hint::black_box(DISPLAY_VERSION_MARKER);
    // 設計書 12.3 の 0：起動の引数を開くファイルのパスとして読む（12.6.2）
    let launch = startup::launch_paths();
    // 12.3 の 1：2 つ目の起動なら、動いているアプリにパスを渡して終了する（F-10、FM-02。12.6.3）
    let instance = match startup::check_single_instance(&launch) {
        startup::InstanceDecision::Continue(lock) => lock,
        startup::InstanceDecision::Exit => return,
    };
    // 12.3 の 2：WebView2 ランタイムが無い・古ければ、メッセージボックスで理由を出して終了する（N-02）
    if !startup::check_webview2() {
        std::process::exit(1);
    }
    let result = tauri::Builder::default()
        .manage(vault::CurrentVault::default())
        .manage(watcher::Watchers::default())
        // 索引（B2）。open_vault が作成を始め、監視が送る変更と保存を当てはめる（B4）
        .manage(index::Indexes::default())
        // ファイルモードの登録・頼みの列・監視（設計書 12.6）
        .manage(file_mode::FileMode::default())
        // Vault のウィンドウの世代（閉じた後に open_vault が Vault を入れ直さない。設計書 12.6.1）
        .manage(vault::MainGate::default())
        // 画像の表示用。要求のたびに開いている Vault でパス検証を通す（設計書 6.2。asset.rs）
        .register_asynchronous_uri_scheme_protocol(asset::SCHEME, asset::handle)
        .invoke_handler(tauri::generate_handler![
            vault::open_vault,
            folder_dialog::pick_vault_folder,
            config::get_settings,
            config::set_settings,
            config::get_vault_state,
            config::set_vault_state,
            fs_ops::read_note,
            fs_ops::save_note,
            fs_ops::create_note,
            fs_ops::entries::create_folder,
            fs_ops::entries::rename_entry,
            fs_ops::relink::update_links,
            fs_ops::trash::trash_entry,
            fs_ops::entries::reveal_in_explorer,
            attach::save_attachment,
            attach::open_attachment,
            attach::open_external,
            index::get_tags,
            index::get_backlinks,
            index::resolve_link,
            index::list_note_names,
            index::search::search,
            index::impact::preview_rename,
            file_mode::commands::take_file_window_requests,
            file_mode::commands::read_file,
            file_mode::commands::save_file,
            file_mode::commands::pick_file_save_path,
            file_mode::commands::close_file,
            file_mode::commands::save_file_attachment,
            file_mode::commands::open_file_link,
            file_mode::commands::resolve_file_image,
            file_mode::commands::reveal_file_attachment,
            file_mode::commands::open_file_folder_as_vault,
            file_mode::commands::hand_over_file_to_vault,
            file_mode::commands::pick_files_to_open,
            file_mode::commands::create_new_file,
            file_mode::commands::get_file_mode_state,
            file_mode::commands::set_file_mode_state,
            file_mode::commands::take_vault_window_requests,
            file_mode::commands::report_vault_window_request,
            file_mode::commands::focus_if_open_in_file_mode,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                startup::handoff::window_destroyed(window.app_handle(), window.label());
            }
        })
        .setup(move |app| {
            // 設定の保存先（%APPDATA%\earlymd。設計書 5 章）
            app.manage(config::ConfigStore::for_app(app.handle()));
            // 12.3 の 3：設定を読んでからウィンドウを作る（最後の Vault は画面が get_settings で受け取って開く）
            startup::preload_settings(app.handle());
            // 診断ログの場所（設計書 5 章）
            app.manage(diag_log::DiagLog::for_app(app.handle()));
            // パスが無ければ Vault のウィンドウ、あればファイルモードのウィンドウを作る（設計書 12.3 の 3）。
            // どのウィンドウにもナビゲーション制御・新しいウィンドウの拒否・SmartScreen の無効化を付ける（設計書 6.1）
            if !startup::handoff::initial_launch(app.handle(), &launch)? {
                // 開けるパスが 1 つも無い：理由を出したので終了する（Vault のウィンドウを勝手に開かない）
                std::process::exit(0);
            }
            // 2 つ目の起動からの頼みを待ち受けて振り分ける。ロックはアプリが終わるまで持つ
            if let Some(lock) = instance {
                // 待ち受けは頼みを処理役の列に積むだけ（振り分けは 1 つのスレッドで順に行う）
                let router = startup::handoff::start_router(app.handle().clone());
                if let Err(err) = lock.listen(move |paths| {
                    let _ = router.send(paths);
                }) {
                    eprintln!("2 つ目の起動の待ち受けを始められない: {err}");
                }
                app.manage(lock);
            }
            Ok(())
        })
        .run(tauri::generate_context!());
    if let Err(err) = result {
        eprintln!("EarlyMD を起動できなかった: {err}");
        std::process::exit(1);
    }
}

// IPC の権限（capability）の検査（C2、設計書 6.2）
#[cfg(test)]
mod security_tests;

// OneDrive の同期フォルダに置いた Vault の確認（O1。実物の OneDrive が要るので ignore）
#[cfg(all(test, windows))]
mod onedrive_tests;

// Vault を開く時間の計測（O2。計測用なので ignore）
#[cfg(test)]
mod open_timing_tests;

#[cfg(test)]
mod tests {
    /// tauri.conf.json のアプリ名と識別子が決定どおりであること（設計書 16 章 D-4）
    #[test]
    fn config_has_expected_name_and_identifier() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let config = context.config();
        assert_eq!(config.product_name.as_deref(), Some("EarlyMD"));
        assert_eq!(config.identifier, "local.earlymd.app");
        // ウィンドウのタイトルの文字列は残す（タスクバー・Alt+Tab に出る名前。タイトルバーには描かない。設計書 12.10。TT1）
        let main = config
            .app
            .windows
            .iter()
            .find(|w| w.label == "main")
            .expect("main のウィンドウの設定がある");
        assert_eq!(main.title, "EarlyMD");
        assert!(
            main.decorations,
            "Windows の標準の枠を使う（設計書 12.10.1）"
        );
        assert!(
            !config.bundle.active,
            "インストーラーは作らない（設計書 14 章）"
        );
    }

    /// パッケージ・exe・設定の保存先・開発の環境変数が新しい名前であること（設計書 14.1.1。RN2）
    #[test]
    fn names_follow_the_rename() {
        assert_eq!(env!("CARGO_PKG_NAME"), "earlymd");
        assert_eq!(env!("CARGO_BIN_NAME"), "earlymd");
        assert_eq!(crate::config::APP_DIR_NAME, "earlymd");
        assert_eq!(crate::config::DEV_DATA_DIR_ENV, "EARLYMD_DEV_DATA_DIR");
        assert_eq!(
            crate::startup::webview2::DEV_MIN_VERSION_ENV,
            "EARLYMD_DEV_WEBVIEW2_MIN"
        );
        assert_eq!(
            crate::webview_guard::DEV_SKIP_CONTEXT_MENU_SETTING_ENV,
            "EARLYMD_DEV_SKIP_CONTEXT_MENU_SETTING"
        );
    }

    /// 旧名の開発の環境変数（EW_NOTES_DEV_DATA_DIR）は見ない（設計書 14.1。RN2）
    #[test]
    fn old_dev_data_dir_env_is_ignored() {
        let old = std::env::temp_dir().join(format!("earlymd-rn2-old-env-{}", std::process::id()));
        std::env::set_var("EW_NOTES_DEV_DATA_DIR", &old);
        let seen = crate::config::dev_data_dir();
        std::env::remove_var("EW_NOTES_DEV_DATA_DIR");
        assert_ne!(seen.as_deref(), Some(old.as_path()));
    }

    /// CSP を「ディレクティブ名 → 値の並び」に分ける
    fn directives(csp: &str) -> std::collections::BTreeMap<String, Vec<String>> {
        csp.split(';')
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(|d| {
                let mut parts = d.split_whitespace().map(str::to_string);
                let name = parts.next().expect("ディレクティブ名がある");
                (name, parts.collect())
            })
            .collect()
    }

    /// 設計書 6.1 (1) の CSP
    fn expected_production_csp() -> std::collections::BTreeMap<String, Vec<String>> {
        directives(
            "default-src 'self';
             script-src 'self';
             style-src 'self' 'unsafe-inline';
             img-src 'self' asset: http://asset.localhost data: blob:;
             font-src 'self' data:;
             connect-src ipc: http://ipc.localhost;
             frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'",
        )
    }

    /// 本番の CSP が null・空でなく、設計書 6.1 (1) の値と一致すること
    #[test]
    fn production_csp_matches_design() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let csp = context
            .config()
            .app
            .security
            .csp
            .as_ref()
            .expect("本番の CSP が設定されている")
            .to_string();
        assert!(!csp.trim().is_empty(), "本番の CSP が空でない");
        assert_eq!(directives(&csp), expected_production_csp());
    }

    /// 開発用の CSP は、本番の CSP に開発サーバー（Vite の HMR）への接続だけを足したものであること
    #[test]
    fn dev_csp_only_adds_dev_server() {
        let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let dev_csp = context
            .config()
            .app
            .security
            .dev_csp
            .as_ref()
            .expect("開発用の CSP が設定されている")
            .to_string();
        let mut expected = expected_production_csp();
        expected
            .get_mut("connect-src")
            .expect("connect-src がある")
            .extend(["ws://localhost:1420".into(), "http://localhost:1420".into()]);
        assert_eq!(directives(&dev_csp), expected);
    }
}
