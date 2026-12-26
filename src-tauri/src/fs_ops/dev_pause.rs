//! 開発ビルドだけの、保存の各段階での一時停止（データ保全試験 Q3 の実物の確認に使う）。
//!
//! 開発ビルド（`debug_assertions`）で `EARLYMD_DEV_DATA_DIR`（[`crate::config::dev_data_dir`]）があり、その下に
//! `save-pause.json`（`{"stage": "<段階>", "ms": <ミリ秒>}`）があれば、`save_note` の保存（[`super::save_note_watched`]）を
//! その段階で止める。止めたときは同じフォルダに `save-paused.json`（段階・対象・一時ファイル・バックアップの絶対パス）を
//! 書いてから、指定の時間だけ待って続ける。確認のスクリプトは、この間にプロセスを強制終了したり、外部でファイルを
//! 書き換えたり、入力を続けたりする。
//!
//! 段階：
//! - `writing`：一時ファイルを作り、前半だけ書いてディスクへ書き出した後（書き込みの途中）
//! - `temp-written`：一時ファイルを書き終えて書き出した後、置き換え直前の指紋の再確認より前
//! - `before-replace`：指紋の再確認の後、`ReplaceFileW` の直前
//! - `after-replace`：`ReplaceFileW` の直後、バックアップの照合・削除（後始末）の前
//!
//! 製品ビルドでは `dev_data_dir` が常に None なので、ファイルを見ず、何もしない（[`NoHooks`] と同じ）。
//! リンクの一括書き換え（A6）の保存には使わない。

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{write_new_file, NoHooks, SaveHooks};

/// 指示のファイル名
const PAUSE_FILE: &str = "save-pause.json";
/// 止めたことを知らせるファイル名
const PAUSED_FILE: &str = "save-paused.json";
/// 待つ時間の上限（指示の誤りでいつまでも止まらないように）
const MAX_PAUSE_MS: u64 = 120_000;

/// 止める段階
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    Writing,
    TempWritten,
    BeforeReplace,
    AfterReplace,
}

impl Stage {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "writing" => Some(Self::Writing),
            "temp-written" => Some(Self::TempWritten),
            "before-replace" => Some(Self::BeforeReplace),
            "after-replace" => Some(Self::AfterReplace),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Writing => "writing",
            Self::TempWritten => "temp-written",
            Self::BeforeReplace => "before-replace",
            Self::AfterReplace => "after-replace",
        }
    }
}

/// 一時停止の差し込み口
struct DevPause {
    dir: PathBuf,
    stage: Stage,
    ms: u64,
}

/// 保存に使う差し込み口。開発ビルドで指示のファイルがあれば一時停止するもの、なければ [`NoHooks`]
pub(crate) fn hooks() -> Box<dyn SaveHooks> {
    match crate::config::dev_data_dir().and_then(|dir| load(&dir)) {
        Some(pause) => Box::new(pause),
        None => Box::new(NoHooks),
    }
}

/// 指示のファイルを読む（無い・読めない・形が違うときは None）
fn load(dir: &Path) -> Option<DevPause> {
    let text = fs::read_to_string(dir.join(PAUSE_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let stage = Stage::parse(value.get("stage")?.as_str()?)?;
    let ms = value.get("ms")?.as_u64()?.min(MAX_PAUSE_MS);
    Some(DevPause {
        dir: dir.to_path_buf(),
        stage,
        ms,
    })
}

impl DevPause {
    /// 止めたことを書いてから待つ
    fn pause(&self, stage: Stage, target: &Path, tmp: &Path, bak: Option<&Path>) {
        if stage != self.stage {
            return;
        }
        let info = serde_json::json!({
            "stage": stage.name(),
            "target": target.to_string_lossy(),
            "tmp": tmp.to_string_lossy(),
            "bak": bak.map(|b| b.to_string_lossy().into_owned()),
        });
        // 書いている途中を読まれないよう、別の名前に書いてから改名する
        let part = self.dir.join(format!("{PAUSED_FILE}.part"));
        if fs::write(&part, info.to_string()).is_ok() {
            let _ = fs::rename(&part, self.dir.join(PAUSED_FILE));
        }
        eprintln!("[dev] 保存を {} で {} ms 止める", stage.name(), self.ms);
        std::thread::sleep(Duration::from_millis(self.ms));
    }
}

impl SaveHooks for DevPause {
    fn write_temp(&mut self, tmp: &Path, content: &[u8]) -> io::Result<()> {
        if self.stage != Stage::Writing {
            return write_new_file(tmp, content);
        }
        // 前半を書いて書き出し、止め、残りを書く
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp)?;
        let half = content.len() / 2;
        file.write_all(&content[..half])?;
        file.sync_all()?;
        let target = tmp.parent().unwrap_or(tmp);
        self.pause(Stage::Writing, target, tmp, None);
        file.write_all(&content[half..])?;
        file.sync_all()
    }

    fn after_temp_written(&mut self, target: &Path, tmp: &Path) {
        self.pause(Stage::TempWritten, target, tmp, None);
    }

    fn before_replace(&mut self, target: &Path, tmp: &Path, bak: &Path) {
        self.pause(Stage::BeforeReplace, target, tmp, Some(bak));
    }

    fn after_replace(&mut self, target: &Path, bak: &Path) {
        self.pause(Stage::AfterReplace, target, bak, Some(bak));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pause_file() {
        let dir = std::env::temp_dir().join(format!(
            "earlymd-q3-devpause-{}-{}",
            std::process::id(),
            super::super::random_token()
        ));
        fs::create_dir_all(&dir).unwrap();
        assert!(load(&dir).is_none());
        fs::write(
            dir.join(PAUSE_FILE),
            r#"{"stage":"before-replace","ms":999999}"#,
        )
        .unwrap();
        let p = load(&dir).unwrap();
        assert_eq!(p.stage, Stage::BeforeReplace);
        assert_eq!(p.ms, MAX_PAUSE_MS);
        fs::write(dir.join(PAUSE_FILE), r#"{"stage":"nope","ms":1}"#).unwrap();
        assert!(load(&dir).is_none());
        for s in ["writing", "temp-written", "before-replace", "after-replace"] {
            assert_eq!(Stage::parse(s).map(Stage::name), Some(s));
        }
        fs::remove_dir_all(&dir).unwrap();
    }
}
