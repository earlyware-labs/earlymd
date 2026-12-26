//! IPC の権限の検査（C2、設計書 6.2）。
//!
//! 実際の `tauri.conf.json`・`capabilities/`・`build.rs` の AppManifest から作った権限（`generate_context!`）を
//! 模擬の実行環境（`tauri::test`）に読み込み、画面からの呼び出しが許可・拒否されることを確かめる。
//! コマンドの中身は呼ばず、どの呼び出しにも "handled" を返す仮の処理を使う（権限の判定はその前に行われる）。

use std::collections::BTreeSet;

use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{App, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::file_mode::FILE_WINDOW_LABEL;
use crate::ipc::commands::{FILE_WINDOW_COMMANDS, SHARED_COMMANDS};
use crate::ipc::COMMANDS;
use crate::webview_guard::MAIN_WINDOW_LABEL;

include!("ipc/command_names.rs");

/// capability で画面に許可するコアの権限（理由は C2 の記録）
const CORE_PERMISSIONS: &[&str] = &[
    // イベント（vault-changed・vault-rescan・index-ready、閉じる要求）の受け取り
    "core:event:allow-listen",
    "core:event:allow-unlisten",
    // E6 の終了処理：保存と確認の後でウィンドウを閉じる
    "core:window:allow-destroy",
];

/// ファイルモードのウィンドウに許可するコアの権限（FM1。タイトルに前面のタブのファイル名を出す）
const FILE_CORE_PERMISSIONS: &[&str] = &[
    "core:event:allow-listen",
    "core:event:allow-unlisten",
    "core:window:allow-destroy",
    "core:window:allow-set-title",
];

/// Vault のウィンドウ（main）が呼べるコマンド：ファイルモード専用のもの以外（設計書 6.2・12.6.8）
fn main_commands() -> Vec<&'static str> {
    COMMANDS
        .iter()
        .copied()
        .filter(|c| !FILE_WINDOW_COMMANDS.contains(c))
        .collect()
}

/// ファイルモードのウィンドウ（file）が呼べるコマンド
fn file_commands() -> Vec<&'static str> {
    FILE_WINDOW_COMMANDS
        .iter()
        .chain(SHARED_COMMANDS)
        .copied()
        .collect()
}

/// 試験のウィンドウの WebView2 のデータの場所（一時フォルダ）。指定しないと、Tauri は Windows で
/// 実際の %LOCALAPPDATA%\<identifier> を作る（RN2 で気づいた）。試験では利用者の場所に何も作らない
fn test_data_dir() -> std::path::PathBuf {
    std::env::temp_dir().join("earlymd-security-tests")
}

fn app() -> App<MockRuntime> {
    let mut context: tauri::Context<MockRuntime> = tauri::generate_context!();
    // アプリのフォルダ（localDataDir など）を一時フォルダに向ける。設定から作るウィンドウ（webview_guard::create_main_window）の
    // WebView2 のデータも、Tauri の既定どおり localDataDir に置かれるので、ここで一時フォルダになる
    context.config_mut().app.app_directories_override = Some(
        tauri::utils::config::AppDirectoriesOverride::Root(test_data_dir()),
    );
    mock_builder()
        .invoke_handler(|invoke| {
            invoke.resolver.resolve("handled");
            true
        })
        .build(context)
        .expect("模擬のアプリを作れる")
}

fn window(app: &App<MockRuntime>, label: &str) -> WebviewWindow<MockRuntime> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .data_directory(test_data_dir())
        .build()
        .expect("模擬のウィンドウを作れる")
}

/// 画面から `cmd` を呼んだ結果（成功なら戻り値、失敗ならエラーの値）
fn call(
    window: &WebviewWindow<MockRuntime>,
    cmd: &str,
    body: serde_json::Value,
) -> Result<serde_json::Value, serde_json::Value> {
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "http://tauri.localhost".parse().expect("URL"),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|body| body.deserialize().expect("戻り値を JSON にできる"))
}

/// 権限で拒否されたか（Tauri の ACL のエラー）
fn is_acl_denied(result: &Result<serde_json::Value, serde_json::Value>) -> bool {
    matches!(result, Err(serde_json::Value::String(msg)) if msg.contains("not allowed"))
}

/// IPC 契約のコマンドのうち、ファイルモード専用のもの以外は、メインウィンドウからすべて呼べる（FM1 で、ファイルモード専用の
/// コマンドを除いた。Vault のコマンドの許可は前と同じ）
#[test]
fn main_window_can_call_contract_commands() {
    let app = app();
    let main = window(&app, MAIN_WINDOW_LABEL);
    for cmd in main_commands() {
        let result = call(&main, cmd, serde_json::json!({}));
        assert_eq!(
            result,
            Ok(serde_json::json!("handled")),
            "{cmd} がメインウィンドウから呼べない"
        );
    }
}

/// ファイルモード専用のコマンドは、メインウィンドウからは呼べない（FM1。設計書 6.2）
#[test]
fn main_window_cannot_call_file_mode_commands() {
    let app = app();
    let main = window(&app, MAIN_WINDOW_LABEL);
    for cmd in FILE_WINDOW_COMMANDS {
        let result = call(&main, cmd, serde_json::json!({}));
        assert!(is_acl_denied(&result), "{cmd}: {result:?}");
    }
}

/// ファイルモードのウィンドウは、ファイルモードのコマンドと共有のコマンドだけを呼べる（FM1。設計書 6.2・12.6.8）
#[test]
fn file_window_can_call_only_file_mode_commands() {
    let app = app();
    let file = window(&app, FILE_WINDOW_LABEL);
    let allowed = file_commands();
    for cmd in COMMANDS {
        let result = call(&file, cmd, serde_json::json!({}));
        if allowed.contains(cmd) {
            assert_eq!(
                result,
                Ok(serde_json::json!("handled")),
                "{cmd} がファイルモードのウィンドウから呼べない"
            );
        } else {
            assert!(is_acl_denied(&result), "{cmd} が拒否されない: {result:?}");
        }
    }
    // Vault の操作は 1 つも呼べない
    for cmd in [
        "open_vault",
        "rename_entry",
        "trash_entry",
        "search",
        "set_settings",
        "read_note",
        "save_note",
    ] {
        assert!(
            is_acl_denied(&call(&file, cmd, serde_json::json!({}))),
            "{cmd}"
        );
    }
    // イベントの受け取り・タイトルの設定は許し、ウィンドウを作る・イベントを送るは拒否する
    let listen = call(
        &file,
        "plugin:event|listen",
        serde_json::json!({ "event": "file-changed", "target": { "kind": "Any" }, "handler": 0 }),
    );
    assert!(listen.is_ok(), "{listen:?}");
    let title = call(
        &file,
        "plugin:window|set_title",
        serde_json::json!({ "label": "file", "value": "x" }),
    );
    assert!(!is_acl_denied(&title), "{title:?}");
    for (cmd, body) in [
        (
            "plugin:event|emit",
            serde_json::json!({ "event": "vault-changed", "payload": null }),
        ),
        (
            "plugin:window|create",
            serde_json::json!({ "options": { "label": "x" } }),
        ),
    ] {
        assert!(is_acl_denied(&call(&file, cmd, body)), "{cmd}");
    }
}

/// メインウィンドウ・ファイルモードのウィンドウ以外からは、契約のコマンドも呼べない
#[test]
fn other_windows_cannot_call_commands() {
    let app = app();
    let other = window(&app, "other");
    for cmd in COMMANDS {
        let result = call(&other, cmd, serde_json::json!({}));
        assert!(is_acl_denied(&result), "{cmd}: {result:?}");
    }
    let result = call(
        &other,
        "plugin:event|listen",
        serde_json::json!({ "event": "vault-changed", "target": { "kind": "Any" }, "handler": 0 }),
    );
    assert!(is_acl_denied(&result), "{result:?}");
}

/// 許可していないコマンド（契約に無いアプリのコマンド、付けていないコアの権限）はメインウィンドウからも呼べない
#[test]
fn main_window_cannot_call_unpermitted_commands() {
    let app = app();
    let main = window(&app, MAIN_WINDOW_LABEL);
    let denied = [
        // 契約に無いアプリのコマンド
        ("no_such_command", serde_json::json!({})),
        // イベントを画面から送る
        (
            "plugin:event|emit",
            serde_json::json!({ "event": "vault-changed", "payload": null }),
        ),
        (
            "plugin:event|emit_to",
            serde_json::json!({ "target": { "kind": "Any" }, "event": "x", "payload": null }),
        ),
        // ウィンドウ・Webview の操作（destroy 以外）
        (
            "plugin:window|close",
            serde_json::json!({ "label": "main" }),
        ),
        (
            "plugin:window|set_title",
            serde_json::json!({ "label": "main", "value": "x" }),
        ),
        (
            "plugin:window|create",
            serde_json::json!({ "options": { "label": "x" } }),
        ),
        (
            "plugin:webview|create_webview_window",
            serde_json::json!({ "options": { "label": "x" } }),
        ),
        // パス・アプリの情報・メニュー・トレイ・画像
        (
            "plugin:path|resolve_directory",
            serde_json::json!({ "directory": 1 }),
        ),
        ("plugin:app|app_hide", serde_json::json!({})),
        ("plugin:app|version", serde_json::json!({})),
        ("plugin:menu|new", serde_json::json!({ "kind": "Menu" })),
        ("plugin:tray|new", serde_json::json!({ "options": {} })),
        ("plugin:image|new", serde_json::json!({})),
    ];
    for (cmd, body) in denied {
        let result = call(&main, cmd, body);
        assert!(
            result.is_err() && result != Ok(serde_json::json!("handled")),
            "{cmd}: {result:?}"
        );
        if !cmd.starts_with("no_such") {
            assert!(
                is_acl_denied(&result),
                "{cmd} が権限で拒否されない: {result:?}"
            );
        }
    }
}

/// 画面に許可したコアの権限（イベントの受け取り・ウィンドウの破棄）は、権限では拒否されない
#[test]
fn main_window_can_use_permitted_core_commands() {
    let app = app();
    let main = window(&app, MAIN_WINDOW_LABEL);
    let listen = call(
        &main,
        "plugin:event|listen",
        serde_json::json!({ "event": "vault-changed", "target": { "kind": "Any" }, "handler": 0 }),
    );
    assert!(listen.is_ok(), "{listen:?}");
    let event_id = listen.clone().unwrap_or_default();
    let unlisten = call(
        &main,
        "plugin:event|unlisten",
        serde_json::json!({ "event": "vault-changed", "eventId": event_id }),
    );
    assert!(unlisten.is_ok(), "{unlisten:?}");
    let destroy = call(
        &main,
        "plugin:window|destroy",
        serde_json::json!({ "label": "main" }),
    );
    assert!(!is_acl_denied(&destroy), "{destroy:?}");
}

/// build.rs で宣言するコマンドは、IPC 契約のコマンドの一覧と同じ
#[test]
fn manifest_declares_contract_commands() {
    assert_eq!(APP_COMMANDS, COMMANDS);
}

/// 1 つの capability ファイルを読み、窓・場所・許可の一覧を確かめて許可の集合を返す
fn granted(file: &str, label: &str) -> BTreeSet<String> {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
    let text = std::fs::read_to_string(dir.join(file)).expect("capability を読める");
    let cap: serde_json::Value = serde_json::from_str(&text).expect("JSON");
    assert_eq!(cap["windows"], serde_json::json!([label]));
    assert!(cap.get("webviews").is_none());
    assert!(cap.get("remote").is_none(), "外部のページに権限を与えない");
    assert_eq!(cap["local"], serde_json::json!(true));
    cap["permissions"]
        .as_array()
        .expect("permissions は配列")
        .iter()
        .map(|p| {
            p.as_str()
                .expect("権限は文字列（範囲の指定を付けない）")
                .to_string()
        })
        .collect()
}

fn allow(c: &str) -> String {
    format!("allow-{}", c.replace('_', "-"))
}

/// capabilities/ には default.json（main）と file-mode.json（file）だけがあり、それぞれ決めた権限だけを許可する
/// （FM1 で file-mode.json を足した。default.json はファイルモード専用のコマンドを含まない）
#[test]
fn capability_grants_only_expected_permissions() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
    let mut files: Vec<_> = std::fs::read_dir(&dir)
        .expect("capabilities を読める")
        .map(|e| e.expect("項目").file_name())
        .collect();
    files.sort();
    assert_eq!(
        files,
        ["default.json", "file-mode.json"],
        "capability ファイルが増えている"
    );

    let expected_main: BTreeSet<String> = main_commands()
        .into_iter()
        .map(allow)
        .chain(CORE_PERMISSIONS.iter().map(|p| p.to_string()))
        .collect();
    assert_eq!(granted("default.json", MAIN_WINDOW_LABEL), expected_main);

    let expected_file: BTreeSet<String> = file_commands()
        .into_iter()
        .map(allow)
        .chain(FILE_CORE_PERMISSIONS.iter().map(|p| p.to_string()))
        .collect();
    assert_eq!(granted("file-mode.json", FILE_WINDOW_LABEL), expected_file);
}

/// main.rs で登録しているコマンドは、すべて IPC 契約のコマンド（権限の無いコマンドを登録していない）
#[test]
fn registered_handlers_are_contract_commands() {
    let main = include_str!("main.rs");
    let start = main
        .find("generate_handler![")
        .expect("generate_handler がある")
        + "generate_handler![".len();
    let end = start + main[start..].find(']').expect("閉じ括弧");
    let registered: Vec<&str> = main[start..end]
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|path| path.rsplit("::").next().unwrap_or(path))
        .collect();
    assert!(!registered.is_empty());
    for name in registered {
        assert!(COMMANDS.contains(&name), "{name} は契約に無い");
    }
}

/// 2 つの入口（パスなしの 2 つ目の起動・「このフォルダを Vault として開く」）から同時に Vault の
/// ウィンドウを作ろうとしても、作るのは 1 回で、Gate は開いたまま（失敗した側が閉じない）。模擬の実行環境で確かめる
#[test]
fn concurrent_main_window_creation_keeps_gate_open() {
    use tauri::Manager;
    let app = app();
    app.manage(crate::vault::MainGate::default());
    let handle = app.handle().clone();
    let threads: Vec<_> = (0..4)
        .map(|_| {
            let h = handle.clone();
            std::thread::spawn(move || crate::webview_guard::create_main_window(&h).is_ok())
        })
        .collect();
    let results: Vec<bool> = threads
        .into_iter()
        .map(|t| t.join().expect("スレッドが終わる"))
        .collect();
    assert!(results.iter().all(|ok| *ok), "{results:?}");
    assert!(handle
        .get_webview_window(crate::webview_guard::MAIN_WINDOW_LABEL)
        .is_some());
    let gate = handle.state::<crate::vault::MainGate>();
    let state = gate.open_generation();
    // 開いていて、作ったのは 1 回（世代は 1 だけ進む）
    assert_eq!(state, Some(1));
}
