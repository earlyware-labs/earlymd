//! 開こうとしたファイルが無いときの、残ったバックアップからの復旧（設計書 12.6.4、8.3「置き換えの途中で強制終了した
//! 場合の復旧」と同じ規則）
//!
//! 親フォルダの直下だけを名前で列挙し、そのファイルの名前から作られるバックアップ（`.<名前>.<16 桁>.bak.tmp`・
//! 前の版の `.<名前>.<乱数>.bak`）を探す。いちばん新しいものを、既にあれば失敗する方式で元の名前に戻す
//! （上書きも削除もしない）。バックアップの内容は読まない。

use std::fs;
use std::path::Path;

use crate::ipc::types::LeftoverKind;

/// 復旧の結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Restore {
    /// 戻した（戻したバックアップの名前）
    Restored { backup: String },
    /// そのファイルのバックアップは無い
    Nothing,
    /// バックアップはあるが戻せなかった（いちばん新しいものが決まらない・移動に失敗した）
    Failed,
}

/// `raw`（開こうとした絶対パス）のファイルが無いときに、バックアップから戻す
pub fn restore_missing(raw: &str) -> Restore {
    restore_missing_with(raw, crate::fs_ops::move_no_replace)
}

/// [`restore_missing`] の本体（`move_file` を差し替えてテストする）
pub fn restore_missing_with(
    raw: &str,
    move_file: impl Fn(&Path, &Path) -> std::io::Result<()>,
) -> Restore {
    let Ok(plain) = super::check::plain_absolute(raw) else {
        return Restore::Nothing;
    };
    let (Some(parent), Some(name)) = (plain.parent(), plain.file_name().and_then(|n| n.to_str()))
    else {
        return Restore::Nothing;
    };
    if !super::check::is_md_name(name) {
        return Restore::Nothing;
    }
    let Ok(parent) = fs::canonicalize(parent) else {
        return Restore::Nothing;
    };
    if super::check::has_obsidian(&parent) {
        return Restore::Nothing;
    }
    let Ok(items) = fs::read_dir(&parent) else {
        return Restore::Nothing;
    };
    let wanted = super::check::path_key(name);
    let mut backups = Vec::new();
    for item in items.flatten() {
        let Some(file_name) = item.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let Some((LeftoverKind::Bak, Some(original))) =
            crate::fs_ops::parse_leftover_name(&file_name)
        else {
            continue;
        };
        if super::check::path_key(&original) != wanted {
            continue;
        }
        if !item.file_type().is_ok_and(|t| t.is_file()) {
            continue;
        }
        let modified = item.metadata().and_then(|m| m.modified()).ok();
        backups.push((file_name, modified, original));
    }
    if backups.is_empty() {
        return Restore::Nothing;
    }
    // いちばん新しいもの（決まらなければ戻さない）
    let newest = backups.iter().filter_map(|b| b.1).max();
    let Some(newest) = newest else {
        return Restore::Failed;
    };
    let best: Vec<_> = backups.iter().filter(|b| b.1 == Some(newest)).collect();
    let [(backup, _, original)] = best.as_slice() else {
        return Restore::Failed;
    };
    match move_file(&parent.join(backup), &parent.join(original)) {
        Ok(()) => Restore::Restored {
            backup: backup.clone(),
        },
        Err(err) => {
            eprintln!("バックアップ {backup} を元の名前に戻せなかった: {err}");
            Restore::Failed
        }
    }
}
