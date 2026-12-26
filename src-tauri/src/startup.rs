//! 起動処理（C3、設計書 12.3）
//!
//! 起動の順序（main.rs）：
//!
//! 1. 2 つ目の起動なら、既存のウィンドウを前面に出すよう頼んで終了する（[`single_instance`]。F-10）
//! 2. WebView2 ランタイムを確かめ、無い・古ければメッセージボックスで理由を出して終了する（[`webview2`]。N-02）
//! 3. 設定を読む（[`preload_settings`]。ウィンドウを作る前）→ ウィンドウを作る → 画面が設定の最後の Vault を開く
//!    （無い・開けなければ「Vault を開く」画面。画面側の `src/lib/shell/startup.ts`、E1）
//!
//! 3 の画面側は `get_settings` で読み込み済みの設定（と問題の知らせ）を受け取る。

pub mod handoff;
pub mod single_instance;
pub mod webview2;

use tauri::{AppHandle, Manager, Runtime};

/// 1 の判定の結果、このまま起動を続けるか
pub enum InstanceDecision {
    /// 最初の起動。ロックはアプリが終わるまで持つ（判定できなかったときは None で起動を続ける）
    Continue(Option<single_instance::InstanceLock>),
    /// 2 つ目の起動。既存のウィンドウに引き渡したので終了する
    Exit,
}

/// 0：起動の引数（`argv[1..]`）を開くファイルのパスとして読む（設計書 12.6.2）。相対パスはカレントフォルダで
/// 絶対パスにする（2 つ目の起動は、絶対パスにしてから渡す）
pub fn launch_paths() -> Vec<String> {
    let cwd = std::env::current_dir().ok();
    absolute_paths(std::env::args_os().skip(1), cwd.as_deref())
}

/// 引数を絶対パスの文字列にする（UTF-8 で表せないものは捨てる）
pub fn absolute_paths(
    args: impl IntoIterator<Item = std::ffi::OsString>,
    cwd: Option<&std::path::Path>,
) -> Vec<String> {
    args.into_iter()
        .filter_map(|a| a.into_string().ok())
        .filter(|a| !a.trim().is_empty())
        .filter_map(|a| {
            let p = std::path::Path::new(&a);
            if p.is_absolute() {
                Some(a)
            } else {
                cwd.map(|c| c.join(p))
                    .and_then(|p| p.to_str().map(str::to_string))
            }
        })
        .collect()
}

/// 1：多重起動を判定する。2 つ目なら最初の起動に `paths`（空なら Vault のウィンドウを前面に出す）を渡し、
/// 受けたと応答があれば終了する。
///
/// 判定そのものができない（SID を取得できないなど）ときや、最初の起動から期限までに応答が無いとき
/// （名前を先に取られた・最初の起動が準備中・応答しない）は、起動を止めず多重起動の防止なしで続ける
/// （F-10 は推奨の要求で、起動できないことの方が困るため。まれに 2 つ起動しうる。設計書 12.3）。
pub fn check_single_instance(paths: &[String]) -> InstanceDecision {
    let names = match single_instance::app_instance_names() {
        Ok(names) => names,
        Err(err) => {
            eprintln!("多重起動の判定に使う名前を作れない（判定せずに起動する）: {err}");
            return InstanceDecision::Continue(None);
        }
    };
    match single_instance::decide(
        &names,
        paths,
        single_instance::HANDOFF_WAIT,
        single_instance::HANDOFF_ATTEMPTS,
    ) {
        single_instance::Decision::Primary(lock) => InstanceDecision::Continue(Some(lock)),
        single_instance::Decision::HandedOff => {
            // 頼みの大きさの上限で送れなかったパスがあれば知らせる（設計書 12.6.3）
            let (_, dropped) = single_instance::encode_request(paths);
            if let Some(message) = dropped_paths_message(&dropped) {
                show_error(&message);
            }
            InstanceDecision::Exit
        }
        single_instance::Decision::Unprotected(reason) => {
            eprintln!("多重起動の防止なしで起動する: {reason}");
            InstanceDecision::Continue(None)
        }
    }
}

/// 頼みに入りきらず送れなかったパスの知らせ（無ければ None）
pub fn dropped_paths_message(dropped: &[String]) -> Option<String> {
    if dropped.is_empty() {
        return None;
    }
    let mut text = format!(
        "一度に開くファイルが多すぎるため、次の {} 件を開けませんでした。もう一度開いてください。\n",
        dropped.len()
    );
    for p in dropped.iter().take(20) {
        text.push_str(&format!("\n・{p}"));
    }
    if dropped.len() > 20 {
        text.push_str(&format!("\n…ほか {} 件", dropped.len() - 20));
    }
    Some(text)
}

/// 2：WebView2 ランタイムを確かめる。使えなければメッセージボックスで理由を出して false
pub fn check_webview2() -> bool {
    match webview2::check() {
        Ok(_) => true,
        Err(problem) => {
            eprintln!("WebView2 ランタイムを使えない: {problem:?}");
            show_error(&problem.message());
            false
        }
    }
}

/// 3：設定を読む（ウィンドウを作る前）。問題の知らせは画面の最初の `get_settings` に渡すため残る
pub fn preload_settings<R: Runtime>(app: &AppHandle<R>) {
    if let Some(store) = app.try_state::<crate::config::ConfigStore>() {
        let _ = store.settings();
    }
}

/// 起動できない理由をメッセージボックスで出す（ウィンドウを作る前なので親は無い）
#[cfg(windows)]
pub fn show_error(message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND,
    };
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let text = wide(message);
    let caption = wide("EarlyMD");
    // SAFETY: どちらも NUL 終端の文字列で、呼び出しの間生きている
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            caption.as_ptr(),
            MB_OK | MB_ICONERROR | MB_SETFOREGROUND,
        )
    };
}

#[cfg(not(windows))]
pub fn show_error(message: &str) {
    eprintln!("{message}");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ConfigStore;

    /// テスト用の一時フォルダ（実際の %APPDATA% には書かない）
    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default();
        let dir = std::env::temp_dir().join(format!(
            "earlymd-c3-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("一時フォルダを作れる");
        dir
    }

    /// 設定はウィンドウより前に読む。読んだ時点で壊れたファイルは別名で残り、その知らせは画面の最初の
    /// get_settings に届く（先読みで失わない）
    #[test]
    fn preloaded_settings_keep_notices_for_the_screen() {
        let dir = temp_dir("preload");
        std::fs::write(dir.join("settings.json"), "{").expect("書ける");
        let app = tauri::test::mock_app();
        app.manage(ConfigStore::new(dir.clone()));
        preload_settings(app.handle());
        // 先読みの時点でファイルを読んでいる（壊れたファイルは別名で残っている）
        let kept = std::fs::read_dir(&dir)
            .expect("一覧を読める")
            .filter_map(Result::ok)
            .any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("settings.json.broken-")
            });
        assert!(kept, "先読みで設定ファイルを読んでいる");
        let store = app.state::<ConfigStore>();
        let first = store.load();
        assert_eq!(first.notices.len(), 1, "知らせは画面の最初の読み込みに届く");
        assert!(first.settings.last_vault.is_none());
        assert!(store.load().notices.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 最後の Vault は先読みした設定から画面に渡る
    #[test]
    fn preloaded_settings_carry_last_vault() {
        let dir = temp_dir("last-vault");
        std::fs::write(
            dir.join("settings.json"),
            r#"{"version":1,"lastVault":"C:\\Users\\me\\Notes"}"#,
        )
        .expect("書ける");
        let app = tauri::test::mock_app();
        app.manage(ConfigStore::new(dir.clone()));
        preload_settings(app.handle());
        let loaded = app.state::<ConfigStore>().load();
        assert_eq!(
            loaded.settings.last_vault.as_deref(),
            Some(r"C:\Users\me\Notes")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 起動の引数：相対パスはカレントフォルダで絶対パスにし、空のものは捨てる（設計書 12.6.2）
    #[test]
    fn launch_paths_become_absolute() {
        let cwd = std::path::Path::new(r"C:\work");
        let got = absolute_paths(
            [r"C:.md", "c.md", "", r"sub\d.md"].map(std::ffi::OsString::from),
            Some(cwd),
        );
        assert_eq!(got, [r"C:.md", r"C:\work\c.md", r"C:\work\sub\d.md"]);
        // カレントフォルダが分からなければ相対パスは捨てる
        assert_eq!(
            absolute_paths(["x.md"].map(std::ffi::OsString::from), None),
            Vec::<String>::new()
        );
    }

    /// 設定の保存先が無くても（状態が未登録でも）先読みは何もせずに戻る
    #[test]
    fn preload_without_store_is_noop() {
        let app = tauri::test::mock_app();
        preload_settings(app.handle());
    }
}
