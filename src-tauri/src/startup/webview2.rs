//! WebView2 ランタイムの確認（設計書 12.3 の 2、N-02）
//!
//! 起動の最初（ウィンドウを作る前）に、使える WebView2 ランタイムの版を WebView2 の読み込み部
//! （`GetAvailableCoreWebView2BrowserVersionString`）に問い合わせる。見つからない・古いときは、
//! 呼び出し側がメッセージボックスで理由を出して終了する。ダウンロードや自動インストールはしない。

/// 必要な WebView2 ランタイムの最低版。
///
/// SmartScreen の無効化の補助（`ICoreWebView2Settings8::IsReputationCheckingRequired`。設計書 6.1 (4)）が
/// 正式に使えるようになった WebView2 SDK 1.0.1722.45 に対応するランタイムの版。これより古いランタイムでも
/// 画面は動きうるが、設計書の前提（6.1 (4) の補助の防御）が成り立たないので起動しない。
/// Windows 11 の WebView2 は常緑版で自動更新されるため、通常はこれよりずっと新しい（S4 では 157）。
pub const MIN_VERSION: &str = "112.0.1722.45";

/// 開発ビルドだけで見る、最低版を差し替える環境変数（「古い」ときのメッセージを実機で確かめるため）。
/// 製品ビルドでは見ない。
pub const DEV_MIN_VERSION_ENV: &str = "EARLYMD_DEV_WEBVIEW2_MIN";

/// 起動できない理由
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeProblem {
    /// ランタイムが見つからない（読み込み部のエラーの内容）
    Missing { detail: String },
    /// ランタイムが古い
    TooOld { found: String, required: String },
}

impl RuntimeProblem {
    /// メッセージボックスに出す文言
    pub fn message(&self) -> String {
        const ASK: &str = "Windows 11 には標準で入っていますが、削除されたか壊れている可能性があります。\
                           PC の管理者に、Microsoft Edge WebView2 ランタイムの導入または修復を依頼してください。";
        match self {
            Self::Missing { detail } => format!(
                "WebView2 ランタイムが見つかりません。\n\n\
                 EarlyMD の画面の表示には Microsoft Edge WebView2 ランタイムが必要です。\n{ASK}\n\n\
                 EarlyMD を終了します。\n\n（詳細：{detail}）"
            ),
            Self::TooOld { found, required } => format!(
                "WebView2 ランタイムが古いため、EarlyMD を起動できません。\n\n\
                 見つかった版：{found}\n必要な版：{required} 以上\n\n\
                 PC の管理者に、Microsoft Edge WebView2 ランタイムの更新を依頼してください。\n\n\
                 EarlyMD を終了します。"
            ),
        }
    }
}

/// 版の文字列の先頭の「数.数.数.数」を数の並びにする。
///
/// 常緑版でないランタイムは `"120.0.2210.91 canary"` のように後ろに名前が付くので、空白より前だけを見る。
/// 数として読めなければ None。
pub fn parse_version(text: &str) -> Option<Vec<u32>> {
    let head = text.split_whitespace().next()?;
    let parts = head
        .split('.')
        .map(|p| p.parse::<u32>().ok())
        .collect::<Option<Vec<_>>>()?;
    (!parts.is_empty()).then_some(parts)
}

/// 版を比べる。足りない桁は 0 とみなす
fn at_least(found: &[u32], required: &[u32]) -> bool {
    let len = found.len().max(required.len());
    let at = |v: &[u32], i: usize| v.get(i).copied().unwrap_or(0);
    for i in 0..len {
        match at(found, i).cmp(&at(required, i)) {
            std::cmp::Ordering::Greater => return true,
            std::cmp::Ordering::Less => return false,
            std::cmp::Ordering::Equal => {}
        }
    }
    true
}

/// 問い合わせの結果から、起動してよいかを決める。
///
/// - `found`：見つかった版。見つからなければ `Err(理由)`
/// - 版の形式を読めないときは、未知の形式として起動を止めない（ランタイム自体はある）
pub fn judge(found: Result<String, String>, required: &str) -> Result<String, RuntimeProblem> {
    let found = found.map_err(|detail| RuntimeProblem::Missing { detail })?;
    let (Some(have), Some(need)) = (parse_version(&found), parse_version(required)) else {
        return Ok(found);
    };
    if at_least(&have, &need) {
        Ok(found)
    } else {
        Err(RuntimeProblem::TooOld {
            found,
            required: required.to_string(),
        })
    }
}

/// 必要な最低版（開発ビルドでは [`DEV_MIN_VERSION_ENV`] で差し替えられる）
pub fn required_version() -> String {
    if cfg!(debug_assertions) {
        if let Ok(v) = std::env::var(DEV_MIN_VERSION_ENV) {
            if parse_version(&v).is_some() {
                return v;
            }
        }
    }
    MIN_VERSION.to_string()
}

/// この PC で使える WebView2 ランタイムを確かめる。使えれば版を返す
pub fn check() -> Result<String, RuntimeProblem> {
    judge(installed_version(), &required_version())
}

/// 使える WebView2 ランタイムの版を問い合わせる。
///
/// 環境変数 `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` などの WebView2 の決まり（wry が実際に使うものと同じ）に従う。
#[cfg(windows)]
fn installed_version() -> Result<String, String> {
    installed_version_in(None)
}

/// `folder` が Some なら、そのフォルダの固定版のランタイムを問い合わせる（テストで「無い」場合を作るため）
#[cfg(windows)]
fn installed_version_in(folder: Option<&std::path::Path>) -> Result<String, String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::GetAvailableCoreWebView2BrowserVersionString;
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows_core::{PCWSTR, PWSTR};

    let folder: Option<Vec<u16>> = folder.map(|f| {
        use std::os::windows::ffi::OsStrExt;
        f.as_os_str().encode_wide().chain(Some(0)).collect()
    });
    let folder_ptr = folder
        .as_ref()
        .map_or(PCWSTR::null(), |f| PCWSTR(f.as_ptr()));
    let mut info = PWSTR::null();
    // SAFETY: フォルダは null か NUL 終端の文字列で、呼び出しの間生きている。出力先のポインタは有効。返った文字列は CoTaskMemAlloc で確保されたものなので、読んだ後に CoTaskMemFree で解放する
    let result = unsafe { GetAvailableCoreWebView2BrowserVersionString(folder_ptr, &mut info) };
    if let Err(err) = result {
        return Err(format!("{err}"));
    }
    if info.is_null() {
        return Err("版を取得できなかった".into());
    }
    // SAFETY: null でない、読み込み部が返した NUL 終端の文字列
    let text = unsafe { info.to_string() };
    // SAFETY: 読み込み部が CoTaskMemAlloc で確保した領域を一度だけ解放する
    unsafe { CoTaskMemFree(Some(info.as_ptr() as *const _)) };
    text.map_err(|err| format!("版の文字列を読めない: {err}"))
}

#[cfg(not(windows))]
fn installed_version() -> Result<String, String> {
    Ok("0".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_versions() {
        assert_eq!(parse_version("157.0.4341.46"), Some(vec![157, 0, 4341, 46]));
        assert_eq!(
            parse_version("120.0.2210.91 canary"),
            Some(vec![120, 0, 2210, 91])
        );
        assert_eq!(parse_version(""), None);
        assert_eq!(parse_version("abc"), None);
        assert_eq!(parse_version("1..2"), None);
    }

    #[test]
    fn missing_runtime_is_a_problem() {
        let r = judge(Err("0x80070002".into()), MIN_VERSION);
        assert_eq!(
            r,
            Err(RuntimeProblem::Missing {
                detail: "0x80070002".into()
            })
        );
        let message = r.err().map(|p| p.message()).unwrap_or_default();
        assert!(message.starts_with("WebView2 ランタイムが見つかりません"));
        assert!(message.contains("0x80070002"));
    }

    #[test]
    fn new_enough_runtime_passes() {
        for v in [
            "157.0.4341.46",
            MIN_VERSION,
            "112.0.1722.46",
            "113.0.0.0",
            "200",
        ] {
            assert_eq!(judge(Ok(v.into()), MIN_VERSION), Ok(v.to_string()), "{v}");
        }
        // 後ろに名前の付いた版も比べる
        assert!(judge(Ok("120.0.2210.91 canary".into()), MIN_VERSION).is_ok());
    }

    #[test]
    fn old_runtime_is_a_problem() {
        for v in [
            "112.0.1722.44",
            "111.9.9999.9",
            "86.0.616.0 canary",
            "112.0.1722",
        ] {
            let r = judge(Ok(v.into()), MIN_VERSION);
            assert_eq!(
                r,
                Err(RuntimeProblem::TooOld {
                    found: v.into(),
                    required: MIN_VERSION.into()
                }),
                "{v}"
            );
        }
        let message = RuntimeProblem::TooOld {
            found: "100.0.0.0".into(),
            required: MIN_VERSION.into(),
        }
        .message();
        assert!(message.contains("100.0.0.0"));
        assert!(message.contains(MIN_VERSION));
    }

    #[test]
    fn unknown_version_format_does_not_block() {
        assert_eq!(
            judge(Ok("unknown".into()), MIN_VERSION),
            Ok("unknown".into())
        );
    }

    /// この PC（Windows 11 の開発機）にはランタイムがあり、最低版を満たす
    #[cfg(windows)]
    #[test]
    fn this_machine_has_a_runtime() {
        let version = installed_version().expect("WebView2 ランタイムがある");
        assert!(parse_version(&version).is_some(), "{version}");
        assert!(judge(Ok(version), MIN_VERSION).is_ok());
    }

    /// ランタイムの無いフォルダを指すと「見つからない」になる（実機の「無い」環境の代わり）
    #[cfg(windows)]
    #[test]
    fn empty_folder_has_no_runtime() {
        let dir = std::env::temp_dir().join(format!("earlymd-c3-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("一時フォルダを作れる");
        let r = installed_version_in(Some(&dir));
        let _ = std::fs::remove_dir_all(&dir);
        let problem = judge(r, MIN_VERSION).expect_err("見つからない");
        assert!(
            matches!(problem, RuntimeProblem::Missing { .. }),
            "{problem:?}"
        );
    }

    /// 旧名の開発の環境変数（EW_NOTES_DEV_WEBVIEW2_MIN）は見ない（設計書 14.1。RN2）。
    /// 新しい名前の変数はどの試験も付けないので、旧名だけを付けた状態になる
    #[test]
    fn old_dev_min_version_env_is_ignored() {
        assert!(std::env::var_os(DEV_MIN_VERSION_ENV).is_none());
        std::env::set_var("EW_NOTES_DEV_WEBVIEW2_MIN", "999.0.0.0");
        let seen = required_version();
        std::env::remove_var("EW_NOTES_DEV_WEBVIEW2_MIN");
        assert_eq!(seen, MIN_VERSION);
    }
}
