//! アプリの診断ログ（設計書 5 章・8.6）
//!
//! 製品版はコンソールを持たない（`windows_subsystem = "windows"`）ので、後から調べる必要がある出来事
//! （ごみ箱へ送れず完全に削除された項目の検知など）はファイルに追記する。
//!
//! - 場所：`%LOCALAPPDATA%\local.earlymd.app\logs\diagnostics.log`（Tauri の `app_log_dir`）。
//!   開発ビルドで `EARLYMD_DEV_DATA_DIR` があれば `<そのフォルダ>\logs\diagnostics.log`（[`crate::config::dev_data_dir`]）。
//! - 1 行 1 件。先頭に現地時刻（`YYYY-MM-DD HH:MM:SS.mmm`）を付ける。フォルダは書くときに作る。
//! - 書き込みに失敗しても呼び出し側の処理は続ける（[`record`] はエラーを標準エラーに出すだけ）。
//! - 外部へは送らない。ノートの本文は書かない（パスだけ）。

use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;

use tauri::Manager;

/// ログのファイル名
const LOG_FILE: &str = "diagnostics.log";

/// 診断ログの書き込み先（テストで差し替える）
pub trait DiagSink: Send + Sync {
    /// 1 行を追記する（`line` は改行を含まない）
    fn append(&self, line: &str) -> io::Result<()>;
}

/// ファイルへの診断ログ（Tauri の状態として登録する）
#[derive(Debug, Clone)]
pub struct DiagLog {
    /// ログのフォルダ。求められなかったら理由
    dir: Result<PathBuf, String>,
}

impl DiagLog {
    /// `dir` の下の `diagnostics.log` に追記する
    pub fn new(dir: PathBuf) -> Self {
        DiagLog { dir: Ok(dir) }
    }

    /// アプリのログの場所（モジュールの説明を参照）
    pub fn for_app<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Self {
        if let Some(base) = crate::config::dev_data_dir() {
            return Self::new(base.join("logs"));
        }
        match app.path().app_log_dir() {
            Ok(dir) => Self::new(dir),
            Err(err) => DiagLog {
                dir: Err(err.to_string()),
            },
        }
    }

    /// ログのファイルのパス（テスト用）
    #[cfg(test)]
    pub fn file(&self) -> Option<PathBuf> {
        self.dir.as_ref().ok().map(|dir| dir.join(LOG_FILE))
    }
}

impl DiagSink for DiagLog {
    fn append(&self, line: &str) -> io::Result<()> {
        let dir = self
            .dir
            .as_ref()
            .map_err(|reason| io::Error::other(format!("ログの場所を求められない: {reason}")))?;
        fs::create_dir_all(dir)?;
        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(LOG_FILE))?;
        // 1 回の書き込みで 1 行を書く（並行して追記しても行が混ざらないように）
        file.write_all(format!("{line}\r\n").as_bytes())?;
        file.flush()
    }
}

/// 現地時刻を付けて 1 件を追記する。失敗しても呼び出し側は続ける（標準エラーに出すだけ）。
/// 書けたら true
pub fn record(sink: &dyn DiagSink, message: &str) -> bool {
    let line = format!("{} {}", now(), message.replace(['\r', '\n'], " "));
    match sink.append(&line) {
        Ok(()) => true,
        Err(err) => {
            eprintln!("診断ログに書けなかった（{err}）: {line}");
            false
        }
    }
}

/// 現地時刻（`YYYY-MM-DD HH:MM:SS.mmm`）
#[cfg(windows)]
fn now() -> String {
    use windows_sys::Win32::Foundation::SYSTEMTIME;
    use windows_sys::Win32::System::SystemInformation::GetLocalTime;
    let mut t = SYSTEMTIME {
        wYear: 0,
        wMonth: 0,
        wDayOfWeek: 0,
        wDay: 0,
        wHour: 0,
        wMinute: 0,
        wSecond: 0,
        wMilliseconds: 0,
    };
    // SAFETY: 書き込み先は有効な SYSTEMTIME
    unsafe { GetLocalTime(&mut t) };
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond, t.wMilliseconds
    )
}

/// Windows 以外（開発時のコンパイル用。UNIX 時刻の秒）
#[cfg(not(windows))]
fn now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 一時フォルダ（排他的に作る）の下のログのフォルダに追記でき、フォルダが無ければ作る
    #[test]
    fn appends_lines_with_timestamp() {
        let base = std::env::temp_dir().join(format!(
            "earlymd-a3-log-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir(&base).unwrap();
        let log = DiagLog::new(base.join("logs"));
        assert!(record(&log, "one"));
        assert!(record(&log, "two\nlines"));
        let text = fs::read_to_string(log.file().unwrap()).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].ends_with(" one"), "{text}");
        assert!(lines[1].ends_with(" two lines"), "{text}");
        // 先頭は時刻（YYYY-MM-DD）
        #[cfg(windows)]
        assert_eq!(lines[0].as_bytes()[4], b'-');
        let _ = fs::remove_dir_all(&base);
    }

    /// 場所を求められない・書けないときは false を返すだけ（panic しない）
    #[test]
    fn failure_is_reported_not_fatal() {
        let log = DiagLog {
            dir: Err("無い".into()),
        };
        assert!(log.file().is_none());
        assert!(!record(&log, "x"));
    }
}
