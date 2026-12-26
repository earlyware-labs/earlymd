//! 名前変更・移動時のリンクの一括書き換え（閉じているノート側。実装計画 A6、設計書 11.4 の 4・5、IPC 契約
//! `rename_entry`・`update_links`）
//!
//! 計画（どのノートのどこをどう書き換えるか）は索引から作る（`index::relink`）。ここでは、開いていないノートを
//! 1 件ずつ次のように書き換える。開いているノートは書き換えず、計画の `openNoteEdits` をそのまま返す。
//!
//! 1. 監視（A4）に書き換えるパスを知らせる（その間、監視はそのパスの通知を保留する。設計書 8.5）。
//! 2. ディスクから読み、指紋を**計画に使った索引の指紋**と比べる。違えば（索引を集めた後に外部で変わった）書き換えず
//!    `fingerprintMismatch`。無ければ `notFound`、使用中で読めなければ `inUse`。UTF-8 として正しくないノートは
//!    書き換えると内容を失うので `failed`。単独の CR を含むノートも、読み取り専用で扱う（開いているときは書き換え
//!    ない。設計書 8.1 の 2）ので書き換えず `failed`（F1）。
//! 3. 読んだ本文（索引と同じ内容）のリンクの部分だけを置き換え、読み込み時の BOM の有無のまま、8.3 の方式
//!    （`save_note` と同じ [`save_note_in`]。期待する指紋は 2 で読んだもの）で保存する。改行コードは本文のまま。
//!    置き換えの直前に外部で書き換えられたら `conflict`（`fingerprintMismatch`）、置き換えに失敗したら
//!    `inUse`・`failed`。置き換えの後に外部の書き換えが見つかった場合（`savedWithConflictCopy`）は、外部の内容が
//!    競合コピーに残り、ノートは書き換えたので `rewritten` に入れ、競合コピーのパスを `conflictCopies` で知らせる（F1）。
//! 4. 保存できたら索引を更新し（[`Indexes::note_saved`]）、`vault-changed`（`modified`、`origin: "app"`）を
//!    [`Operation::app_changes`] で知らせる（書いた指紋を監視の照合の基準にする）。
//!
//! 途中で失敗・スキップしたノートがあっても、それまでに書き換えたノートは戻さず、残りも続ける（11.4 の 5）。
//! `rewritten`・`notUpdated` のパスは移動後のパス（`update_links` の `notes`・`openNotes` には今の（移動後の）パスを渡す。移動前のパスからの読み替えはしない）。
//!
//! # `update_links`（もう一度試す）
//!
//! 移動は済んでいるので、今の索引から計画し直す（`Stage::AfterMove`）。前回の後に外部で変わったノートも、索引が
//! その内容になっていれば書き換えられる。

use crate::index::relink::{apply_edits, NotePlan, RelinkPlan, Relocation, Stage};
use crate::index::Indexes;
use crate::ipc::commands::{
    LinkUpdateConflictCopy, LinkUpdateIssue, LinkUpdateReport, LinkUpdateSkipReason, SaveNoteArgs,
    SaveOutcome, UpdateLinksArgs,
};
use crate::ipc::events::{ChangeOrigin, VaultChange};
use crate::ipc::types::{ReadOnlyReason, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{CurrentVault, PathUse, Vault};
use crate::watcher::{WatcherHandle, Watchers};

use super::{blocking, read_note_in, save_note_in, NoHooks, SaveHooks};

/// 単独の CR を含むノートを書き換えない理由（`notUpdated` の `failed` の `message`）
pub(crate) const LONE_CR_MESSAGE: &str =
    "単独の CR（古い Mac 形式の改行）を含むノートは読み取り専用で扱うため、書き換えない";

/// 書き換えの途中の差し込み口（テストで、書き換えの途中の外部の変更・ロックを起こす）
pub(crate) trait RelinkHooks {
    /// ノート `path`（移動後のパス）を読む直前
    fn before_note(&mut self, _path: &VaultPath) {}
    /// ノートの保存（8.3）の差し込み口。None なら何も差し込まない（テストで、置き換えの直前の外部の書き換えを起こす）
    fn save_hooks(&mut self) -> Option<&mut dyn SaveHooks> {
        None
    }
}

/// 製品の差し込み口（何もしない）
pub(crate) struct NoRelinkHooks;

impl RelinkHooks for NoRelinkHooks {}

/// `update_links`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn update_links(
    args: UpdateLinksArgs,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<LinkUpdateReport, IpcError> {
    let vault = current.get()?;
    let watchers = Watchers::clone_handle(&watchers);
    let indexes = Indexes::clone(&indexes);
    blocking(move || update_links_in(&vault, &args, &watchers, &indexes, &mut NoRelinkHooks)).await
}

/// `update_links` の本体。`from` は移動前（もう無くてよい）、`to` は移動後（あること）。
/// エラーは `rename_entry` のリンクの部分と同じ（`indexNotReady`・`rescanning`）と、パスの検証・`to` が無い
pub(crate) fn update_links_in(
    vault: &Vault,
    args: &UpdateLinksArgs,
    watchers: &WatcherHandle,
    indexes: &Indexes,
    hooks: &mut dyn RelinkHooks,
) -> Result<LinkUpdateReport, IpcError> {
    indexes.check_link_update(vault)?;
    let from = vault.resolve(&args.from, PathUse::Relocate)?;
    let to = vault.resolve(&args.to, PathUse::Relocate)?;
    if !to.exists {
        return Err(IpcError::NotFound { path: to.rel });
    }
    let notes = args
        .notes
        .iter()
        .map(|n| vault.resolve(n, PathUse::Access).map(|r| r.rel))
        .collect::<Result<Vec<_>, _>>()?;
    let relocation = Relocation {
        from: from.rel,
        to: to.rel,
    };
    let plan = indexes.plan_relink(
        vault,
        &relocation,
        Stage::AfterMove(&notes),
        &args.open_notes,
    )?;
    Ok(apply_relink(vault, plan, watchers, indexes, hooks))
}

/// 計画どおりに、開いていないノートを 1 件ずつ書き換える（モジュールの説明を参照）
pub(crate) fn apply_relink(
    vault: &Vault,
    plan: RelinkPlan,
    watchers: &WatcherHandle,
    indexes: &Indexes,
    hooks: &mut dyn RelinkHooks,
) -> LinkUpdateReport {
    let mut report = LinkUpdateReport {
        rewritten: Vec::new(),
        open_note_edits: plan.open_note_edits,
        not_updated: plan.not_updated,
        conflict_copies: Vec::new(),
    };
    for note in plan.notes {
        hooks.before_note(&note.path);
        match rewrite_note(vault, &note, watchers, indexes, hooks) {
            Ok((path, copy)) => {
                if let Some(copy) = copy {
                    report.conflict_copies.push(LinkUpdateConflictCopy {
                        path: path.clone(),
                        copy,
                    });
                }
                report.rewritten.push(path);
            }
            Err(reason) => report.not_updated.push(LinkUpdateIssue {
                path: note.path,
                reason,
            }),
        }
    }
    report.not_updated.sort_by_key(|i| i.path.key());
    report
}

/// ノート 1 件を書き換えて保存する。保存したパス（実体の綴り）と、残した競合コピー（あれば）を返す
fn rewrite_note(
    vault: &Vault,
    note: &NotePlan,
    watchers: &WatcherHandle,
    indexes: &Indexes,
    hooks: &mut dyn RelinkHooks,
) -> Result<(VaultPath, Option<VaultPath>), LinkUpdateSkipReason> {
    let rel = vault
        .resolve(&note.path, PathUse::Access)
        .map_or_else(|_| note.path.clone(), |r| r.rel);
    let op = watchers.begin(vault, std::slice::from_ref(&rel));
    let content = read_note_in(vault, &note.path).map_err(skip_reason)?;
    if content.fingerprint != note.fingerprint {
        return Err(LinkUpdateSkipReason::FingerprintMismatch);
    }
    match content.read_only {
        Some(ReadOnlyReason::InvalidUtf8) => {
            return Err(LinkUpdateSkipReason::Failed {
                message: "UTF-8 として正しくないノートなので、書き換えると内容を失う".into(),
            });
        }
        // 単独の CR を含むノートは読み取り専用で開く（設計書 8.1 の 2）。開いているときは書き換えないので、
        // 閉じているときも書き換えない（Q1 で見つかった食い違い。F1）
        Some(ReadOnlyReason::LoneCr) => {
            return Err(LinkUpdateSkipReason::Failed {
                message: LONE_CR_MESSAGE.into(),
            });
        }
        None => {}
    }
    let text =
        apply_edits(&content.text, &note.edits).ok_or_else(|| LinkUpdateSkipReason::Failed {
            message: "書き換える位置が本文と合わない".into(),
        })?;
    let args = SaveNoteArgs {
        path: content.path.clone(),
        text,
        bom: content.bom,
        expected: Some(content.fingerprint),
    };
    let mut no_hooks = NoHooks;
    let save_hooks: &mut dyn SaveHooks = match hooks.save_hooks() {
        Some(h) => h,
        None => &mut no_hooks,
    };
    let (fingerprint, copy, created) =
        match save_note_in(vault, &args, save_hooks).map_err(skip_reason)? {
            SaveOutcome::Saved {
                fingerprint,
                created,
            } => (fingerprint, None, created),
            SaveOutcome::SavedWithConflictCopy {
                fingerprint,
                conflict_copy,
                created,
            } => (fingerprint, Some(conflict_copy), created),
            SaveOutcome::Conflict { .. } => return Err(LinkUpdateSkipReason::FingerprintMismatch),
            SaveOutcome::Missing => return Err(LinkUpdateSkipReason::NotFound),
        };
    let path = content.path;
    indexes.note_saved(vault, &path, &args.text, &fingerprint);
    if let Some(op) = op {
        op.app_changes(
            vec![VaultChange::Modified {
                path: path.clone(),
                fingerprint: fingerprint.clone(),
                origin: ChangeOrigin::App,
                created,
            }],
            vec![(path.clone(), fingerprint)],
        );
    }
    Ok((path, copy))
}

/// 読み書きのエラーを、書き換えなかった理由にする
fn skip_reason(err: IpcError) -> LinkUpdateSkipReason {
    match err {
        IpcError::NotFound { .. } => LinkUpdateSkipReason::NotFound,
        IpcError::InUse { .. } => LinkUpdateSkipReason::InUse,
        other => LinkUpdateSkipReason::Failed {
            message: other.to_string(),
        },
    }
}

#[cfg(test)]
mod tests;
