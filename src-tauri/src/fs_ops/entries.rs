//! フォルダの作成・名前変更と移動・エクスプローラーで場所を開く（実装計画 A3、設計書 6.2・8.3・11.4 の 3）
//!
//! # `create_folder`
//!
//! 移動先と同じ検証（`PathUse::Access`）を通し、`CreateDirectoryW`（`fs::create_dir`。既にあれば失敗）で作る。
//! 既にあれば `alreadyExists`（上書きしない）、親フォルダが無ければ `notFound`。
//!
//! # `rename_entry`（名前変更と移動）
//!
//! - 移動元は `PathUse::Relocate`（最上位・`.obsidian` を含むフォルダを拒否）、移動先は `PathUse::Access`。
//!   移動先が最上位そのもの（空のパス）は `invalidPath`（`vaultRoot`）、フォルダを自分の配下へ移すのは
//!   `invalidPath`（`invalidName`。モックと同じ）。
//! - 移動は `MoveFileExW`（`MOVEFILE_REPLACE_EXISTING` なし）で行い、移動先が既にあれば上書きしない（設計書 8.3）。
//! - **大文字・小文字だけの変更**：移動先の検証結果は既存の綴り（＝移動元そのもの）になるので、移動先の最後の名前は
//!   受け取った `to` の最後の要素（検証済み）を使う（A1 の申し送り）。綴りまで同じなら何もしない。
//! - 移動したノート（フォルダなら配下のノートすべて）の **移動の直前** と **直後** のディスクの指紋を `moved` で返す
//!   （IPC 契約 3.5 のタブの付け替え）。移動の前に指紋を読めないノートがあれば、何も移動せずにエラーにする。
//!   移動の前後で内容（大きさ・SHA-256）が違えば（移動の途中で外部が書き換えた）、直後の指紋を次の保存の基準に
//!   させない：`after` は更新日時を空にした移動前の指紋にし（次の保存は競合になる）、外部の内容は
//!   `vault-changed`（`modified`、`origin: "external"`）で知らせる。
//! - `updateLinks` が true なら、[`rename_entry_linked`] が移動の前に索引から書き換えを計画し、移動の後に書き換える
//!   （A6。`fs_ops::relink`・`index::relink`）。[`rename_entry_watched`] はリンクを書き換えない（`linkUpdate` は null）。
//!
//! # `reveal_in_explorer`
//!
//! 検証（`PathUse::Access`）を通した項目の場所をエクスプローラーで開き、項目を選んだ状態にする
//! （`SHOpenFolderAndSelectItems`。ファイルは開かない・実行しない）。
//!
//! # 監視との連携（A4、設計書 8.5）
//!
//! 作成・移動の前に対象のパス（移動なら移動元と移動先）を [`Watchers::begin`] で知らせ、成功したら
//! `vault-changed`（`created`・`renamed`、`origin: "app"`）を [`Operation::app_changes`] で送る。
//!
//! # 索引との連携（B4）
//!
//! - 索引は、監視に知らせた変更（`Operation::app_changes`）から更新される（`index::sync`）。ここでは何もしない。
//! - `updateLinks` が true の `rename_entry` は、移動の前に索引がリンクの書き換えを受け付けられるかを確かめる
//!   （[`Indexes::check_link_update`]。作成中は `indexNotReady`、再走査中は `rescanning` で、何も移動しない。
//!   設計書 8.5、IPC 契約 `rename_entry`）。
//!
//! # リンクの書き換え（A6）
//!
//! [`rename_entry_linked`]：索引の確かめ → 移動元・移動先の検証（[`plan_rename`]）→ 移動の**前**の索引で
//! 書き換えを計画（作成中・再走査中なら何も移動せずにエラー）→ 移動 → 開いていないノートを書き換える。
//! 綴りまで同じ名前への変更では何もせず、`linkUpdate` は空の結果。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::index::relink::{Relocation, Stage};
use crate::index::Indexes;
use crate::ipc::commands::{LinkUpdateReport, MovedNote, PathArgs, RenameEntryArgs, RenameResult};
use crate::ipc::error::PathViolation;
use crate::ipc::events::{ChangeOrigin, VaultChange};
use crate::ipc::types::{EntryKind, Fingerprint, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{
    check_relative, file_entry, io_error, times_in, CurrentVault, PathUse, ResolvedPath, Vault,
};
use crate::watcher::{Operation, WatcherHandle, Watchers};

use super::relink::{apply_relink, NoRelinkHooks, RelinkHooks};
use super::{blocking, disk_fingerprint, move_no_replace};

// ───────────── コマンド ─────────────

/// `create_folder`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn create_folder(
    args: PathArgs,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
) -> Result<(), IpcError> {
    let vault = current.get()?;
    let watchers = Watchers::clone_handle(&watchers);
    blocking(move || {
        let op = begin(&watchers, &vault, &[&args.path]);
        create_folder_watched(&vault, &args.path, op).map(|_| ())
    })
    .await
}

/// `rename_entry`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn rename_entry(
    args: RenameEntryArgs,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<RenameResult, IpcError> {
    let vault = current.get()?;
    let watchers = Watchers::clone_handle(&watchers);
    let indexes = Indexes::clone(&indexes);
    blocking(move || rename_entry_linked(&vault, &args, &watchers, &indexes)).await
}

/// `rename_entry` の本体。リンクも書き換える（`updateLinks`）なら、移動の前に、索引がリンクの書き換えを
/// 受け付けられるかを確かめ（作成中は `indexNotReady`、再走査中は `rescanning`。何も移動しない）、
/// 移動の前の索引で書き換えを計画してから移動し、移動の後に書き換える（モジュールの説明を参照）
pub(crate) fn rename_entry_linked(
    vault: &Vault,
    args: &RenameEntryArgs,
    watchers: &WatcherHandle,
    indexes: &Indexes,
) -> Result<RenameResult, IpcError> {
    rename_entry_linked_with(vault, args, watchers, indexes, &mut NoRelinkHooks)
}

/// 書き換えの途中に差し込み口を持つ [`rename_entry_linked`]（テストで外部の変更を差し込む）
pub(crate) fn rename_entry_linked_with(
    vault: &Vault,
    args: &RenameEntryArgs,
    watchers: &WatcherHandle,
    indexes: &Indexes,
    hooks: &mut dyn RelinkHooks,
) -> Result<RenameResult, IpcError> {
    if !args.update_links {
        return rename_entry_watched(vault, args, watchers);
    }
    indexes.check_link_update(vault)?;
    let Some(plan) = plan_rename(vault, &args.from, &args.to)? else {
        // 綴りまで同じ名前への変更：何もしない
        return Ok(RenameResult {
            moved: Vec::new(),
            link_update: Some(LinkUpdateReport {
                rewritten: Vec::new(),
                open_note_edits: Vec::new(),
                not_updated: Vec::new(),
                conflict_copies: Vec::new(),
            }),
        });
    };
    let relocation = Relocation {
        from: plan.from.rel.clone(),
        to: plan.to_rel.clone(),
    };
    let relink = indexes.plan_relink(vault, &relocation, Stage::BeforeMove, &args.open_notes)?;
    let moved = rename_planned(vault, &plan, watchers, &mut NoRenameHooks)?;
    let report = apply_relink(vault, relink, watchers, indexes, hooks);
    Ok(RenameResult {
        moved,
        link_update: Some(report),
    })
}

/// `reveal_in_explorer`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn reveal_in_explorer(
    args: PathArgs,
    current: tauri::State<'_, CurrentVault>,
) -> Result<(), IpcError> {
    let vault = current.get()?;
    blocking(move || reveal_in(&vault, &args.path, &super::shell::reveal)).await
}

/// 監視に「これらのパスを書き換える」と知らせる（実体の綴りで記録する。fs_ops の `begin_watched` と同じ）
fn begin(watchers: &WatcherHandle, vault: &Vault, paths: &[&VaultPath]) -> Option<Operation> {
    let rels: Vec<VaultPath> = paths
        .iter()
        .map(|path| {
            vault
                .resolve(path, PathUse::Access)
                .map_or_else(|_| (*path).clone(), |r| r.rel)
        })
        .collect();
    watchers.begin(vault, &rels)
}

// ───────────── フォルダの作成 ─────────────

/// フォルダを作り、作ったら `vault-changed`（`created`・`origin: "app"`）を監視から送る
pub(crate) fn create_folder_watched(
    vault: &Vault,
    path: &VaultPath,
    op: Option<Operation>,
) -> Result<VaultPath, IpcError> {
    let made = create_folder_in(vault, path)?;
    if let Some(op) = op {
        op.app_changes(
            vec![VaultChange::Created {
                path: made.clone(),
                kind: EntryKind::Folder,
                origin: ChangeOrigin::App,
                modified: None,
                created: None,
            }],
            Vec::new(),
        );
    }
    Ok(made)
}

/// フォルダを作る（既にあれば `alreadyExists`、親フォルダが無ければ `notFound`）。作ったパスを返す
pub fn create_folder_in(vault: &Vault, path: &VaultPath) -> Result<VaultPath, IpcError> {
    let target = vault.resolve(path, PathUse::Access)?;
    // 新しく付ける名前の規則（空白・`~$` で始まる名前を拒む。設計書 6.4。O1）
    crate::vault::check_new_entry_name(path)?;
    if target.exists {
        return Err(IpcError::AlreadyExists { path: target.rel });
    }
    if !target.real.parent().is_some_and(Path::is_dir) {
        return Err(IpcError::NotFound { path: target.rel });
    }
    match fs::create_dir(&target.real) {
        Ok(()) => Ok(target.rel),
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            Err(IpcError::AlreadyExists { path: target.rel })
        }
        Err(err) => Err(io_error(&target.rel.0, &err)),
    }
}

// ───────────── 名前変更・移動 ─────────────

/// 名前変更・移動し、成功したら `vault-changed`（`renamed`・`origin: "app"`）を監視から送る
pub(crate) fn rename_entry_watched(
    vault: &Vault,
    args: &RenameEntryArgs,
    watchers: &WatcherHandle,
) -> Result<RenameResult, IpcError> {
    rename_entry_watched_with(vault, args, watchers, &mut NoRenameHooks)
}

/// 移動の途中に差し込み口を持つ [`rename_entry_watched`]（テストで外部の書き換えを差し込む）
pub(crate) fn rename_entry_watched_with(
    vault: &Vault,
    args: &RenameEntryArgs,
    watchers: &WatcherHandle,
    hooks: &mut dyn RenameHooks,
) -> Result<RenameResult, IpcError> {
    let Some(plan) = plan_rename(vault, &args.from, &args.to)? else {
        // 綴りまで同じ名前への変更：何もしない
        return Ok(RenameResult {
            moved: Vec::new(),
            link_update: None,
        });
    };
    rename_planned(vault, &plan, watchers, hooks).map(|moved| RenameResult {
        moved,
        link_update: None,
    })
}

/// 検証済みの計画どおりに移動し、成功したら `vault-changed`（`renamed`・`origin: "app"`）を監視から送る。
/// 移動したノートを返す
pub(crate) fn rename_planned(
    vault: &Vault,
    plan: &RenamePlan,
    watchers: &WatcherHandle,
    hooks: &mut dyn RenameHooks,
) -> Result<Vec<MovedNote>, IpcError> {
    let op = watchers.begin(vault, &[plan.from.rel.clone(), plan.to_rel.clone()]);
    let Executed { moved, external } = execute_rename(plan, hooks)?;
    if let Some(op) = op {
        // 監視の照合の基準（アプリが動かした時点の内容）。タブの保存の基準（`moved.after`）とは分けて持つ：
        // 移動の途中で外部が書き換えたノートは、`after` が「移動前の内容」（次の保存を競合にするため）なのに対し、
        // 監視の基準は下で知らせる外部の内容の指紋にする（同じ書き換えを重ねて通知しない）
        let written = moved
            .iter()
            .map(|m| {
                let seen = external.iter().find(|(path, _)| *path == m.to);
                let baseline = seen.map_or_else(|| m.after.clone(), |(_, fp)| fp.clone());
                (m.to.clone(), baseline)
            })
            .collect();
        let mut changes = vec![VaultChange::Renamed {
            from: plan.from.rel.clone(),
            to: plan.to_rel.clone(),
            kind: plan.kind,
            origin: ChangeOrigin::App,
        }];
        // 移動の途中で外部が書き換えたノートは、外部の変更として知らせる。監視は写しを知らせた指紋にするので
        // （`Operation::app_changes`）、保留していた同じ書き換えの通知を重ねて送らない（フォルダの移動では、
        // 移動元のパスで届いた通知を監視が移動先で照合し直さないため、ここで知らせないと取りこぼす）
        changes.extend(
            external
                .into_iter()
                .map(|(path, fingerprint)| VaultChange::Modified {
                    created: times_in(vault, &path).1,
                    path,
                    fingerprint,
                    origin: ChangeOrigin::External,
                }),
        );
        op.app_changes(changes, written);
    }
    Ok(moved)
}

/// 移動の途中の差し込み口（テストで、指紋の取得と移動の間に外部の書き換えを起こす）
pub(crate) trait RenameHooks {
    /// 移動の直前の指紋を読み終えた後、移動の前
    fn after_fingerprints(&mut self, _plan: &RenamePlan) {}
    /// 移動した後、移動の直後の指紋を読む前
    fn after_move(&mut self, _plan: &RenamePlan) {}
}

/// 製品の差し込み口（何もしない）
pub(crate) struct NoRenameHooks;

impl RenameHooks for NoRenameHooks {}

/// 内容が同じか（大きさと SHA-256 で比べる。更新日時は見ない）
fn same_content(a: &Fingerprint, b: &Fingerprint) -> bool {
    a.size == b.size && a.sha256 == b.sha256
}

/// 検証済みの名前変更・移動の計画
#[derive(Debug)]
pub(crate) struct RenamePlan {
    /// 移動元（`entry` を動かす。リンクならリンクそのもの）
    pub from: ResolvedPath,
    /// 移動先の絶対パス
    pub to_abs: PathBuf,
    /// 移動先の Vault からの相対パス（親は実体の綴り、最後の名前は受け取った綴り）
    pub to_rel: VaultPath,
    /// 移動した項目の種類（移動先の名前で決める。フォルダならフォルダ）
    pub kind: EntryKind,
    /// 移動元がリンクでないフォルダか
    pub is_dir: bool,
}

/// 移動元・移動先を検証し、計画を作る。綴りまで同じ名前への変更なら None
pub(crate) fn plan_rename(
    vault: &Vault,
    from: &VaultPath,
    to: &VaultPath,
) -> Result<Option<RenamePlan>, IpcError> {
    let src = vault.resolve(from, PathUse::Relocate)?;
    if !src.exists {
        return Err(IpcError::NotFound { path: src.rel });
    }
    let dst = vault.resolve(to, PathUse::Access)?;
    if dst.rel.0.is_empty() {
        // Vault の最上位そのものへは移せない
        return Err(IpcError::InvalidPath {
            path: to.0.clone(),
            violation: PathViolation::VaultRoot,
        });
    }
    // 受け取った `to` の最後の名前（resolve を通ったので、字面の検証は済んでいる）
    let name = check_relative(&to.0)
        .ok()
        .and_then(|mut parts| parts.pop())
        .ok_or_else(|| IpcError::InvalidPath {
            path: to.0.clone(),
            violation: PathViolation::VaultRoot,
        })?;
    // 新しく付ける名前の規則（空白・`~$` で始まる名前を拒む。設計書 6.4。O1）。名前を変えずに移動するだけなら
    // 調べない（既にある名前のファイル・フォルダは、そのまま別のフォルダへ移せる）
    let src_name = src.entry.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if name != src_name {
        crate::vault::check_new_name(&name).map_err(|violation| IpcError::InvalidPath {
            path: to.0.clone(),
            violation,
        })?;
    }
    // 同じ項目（大文字・小文字だけの変更）なら、検証の結果は移動元と同じ実体になる
    let same_entry = dst.exists && dst.entry == src.entry;
    if dst.exists && !same_entry {
        return Err(IpcError::AlreadyExists { path: dst.rel });
    }
    let parent = dst.entry.parent().ok_or_else(|| IpcError::InvalidPath {
        path: to.0.clone(),
        violation: PathViolation::VaultRoot,
    })?;
    if !parent.is_dir() {
        return Err(IpcError::NotFound { path: dst.rel });
    }
    let to_abs = parent.join(&name);
    if same_entry && to_abs == src.entry {
        return Ok(None);
    }
    let to_rel = VaultPath(match dst.rel.0.rsplit_once('/') {
        Some((parent_rel, _)) => format!("{parent_rel}/{name}"),
        None => name.clone(),
    });
    let is_dir = fs::symlink_metadata(&src.entry)
        .map(|m| m.is_dir())
        .map_err(|e| io_error(&src.rel.0, &e))?;
    // フォルダを自分の配下へは移せない（実体のパスを要素ごとに比べる）
    if is_dir && to_abs.starts_with(&src.entry) {
        return Err(IpcError::InvalidPath {
            path: to.0.clone(),
            violation: PathViolation::InvalidName,
        });
    }
    let kind = if is_dir {
        EntryKind::Folder
    } else {
        file_entry(to_rel.0.clone(), &name).kind
    };
    Ok(Some(RenamePlan {
        from: src,
        to_abs,
        to_rel,
        kind,
        is_dir,
    }))
}

/// 移動する（上書きしない）。移動したノートの、移動の直前・直後の指紋を返す
/// 移動の結果
pub(crate) struct Executed {
    /// 移動したノート（タブの付け替え用）
    pub moved: Vec<MovedNote>,
    /// 移動の途中で外部に書き換えられていたノート（移動後のパスと、移動の直後に読んだディスクの指紋）
    pub external: Vec<(VaultPath, Fingerprint)>,
}

pub(crate) fn execute_rename(
    plan: &RenamePlan,
    hooks: &mut dyn RenameHooks,
) -> Result<Executed, IpcError> {
    let notes = notes_to_move(plan)?;
    // 移動の直前の指紋。読めないノートがあれば何も移動しない
    let mut before = Vec::with_capacity(notes.len());
    for (from_rel, to_rel, rest) in notes {
        let path = rest
            .iter()
            .fold(plan.from.entry.clone(), |acc, p| acc.join(p));
        match disk_fingerprint(&path) {
            Ok(Some(fp)) => before.push((from_rel, to_rel, rest, fp)),
            // 列挙の後に消えた：移動の対象ではなくなった
            Ok(None) => {}
            Err(err) => return Err(io_error(&from_rel.0, &err)),
        }
    }
    hooks.after_fingerprints(plan);
    move_no_replace(&plan.from.entry, &plan.to_abs).map_err(|err| {
        if err.kind() == io::ErrorKind::AlreadyExists {
            IpcError::AlreadyExists {
                path: plan.to_rel.clone(),
            }
        } else {
            io_error(&plan.from.rel.0, &err)
        }
    })?;
    hooks.after_move(plan);
    // 移動の直後の指紋。移動の前と内容（大きさ・SHA-256）が同じときだけ、次の保存の基準として使える。
    // 内容が違う（移動の前後の間に外部で書き換えられた）・読めないときは、更新日時を空にした移動前の内容の指紋
    // にする。タブの基準がこれになっても、次の保存はディスク（外部の内容）と一致せず競合になり、外部の内容を
    // 失わない。読めた外部の内容は `external` に入れ、`modified`（external）として知らせる
    let mut external = Vec::new();
    let moved = before
        .into_iter()
        .map(|(from, to, rest, before)| {
            let path = rest.iter().fold(plan.to_abs.clone(), |acc, p| acc.join(p));
            let after = match disk_fingerprint(&path) {
                Ok(Some(fp)) if same_content(&fp, &before) => fp,
                read => {
                    if let Ok(Some(fp)) = read {
                        external.push((to.clone(), fp));
                    }
                    Fingerprint {
                        modified: String::new(),
                        ..before.clone()
                    }
                }
            };
            MovedNote {
                from,
                to,
                before,
                after,
            }
        })
        .collect();
    Ok(Executed { moved, external })
}

/// 移動するノート（移動前の相対パス、移動後の相対パス、移動する項目からの残りの要素）。
/// フォルダなら配下のノートを、走査（A1）と同じ規則で集める（除外する名前・リンクのフォルダの中は含めない）
fn notes_to_move(plan: &RenamePlan) -> Result<Vec<(VaultPath, VaultPath, Vec<String>)>, IpcError> {
    let from_rel = &plan.from.rel;
    if !plan.is_dir {
        let is_note =
            file_entry(from_rel.0.clone(), last_name(&from_rel.0)).kind == EntryKind::Note;
        return Ok(if is_note {
            vec![(from_rel.clone(), plan.to_rel.clone(), Vec::new())]
        } else {
            Vec::new()
        });
    }
    let mut notes = Vec::new();
    let mut pending = vec![(plan.from.entry.clone(), Vec::<String>::new())];
    while let Some((dir, rest)) = pending.pop() {
        let items = fs::read_dir(&dir).map_err(|e| io_error(&from_rel.0, &e))?;
        for item in items {
            let item = item.map_err(|e| io_error(&from_rel.0, &e))?;
            let Some(name) = item.file_name().to_str().map(str::to_string) else {
                continue;
            };
            if crate::vault::is_excluded_name(&name) {
                continue;
            }
            let kind = item.file_type().map_err(|e| io_error(&from_rel.0, &e))?;
            let mut child = rest.clone();
            child.push(name.clone());
            if kind.is_dir() && !kind.is_symlink() {
                pending.push((item.path(), child));
            } else if file_entry(name.clone(), &name).kind == EntryKind::Note {
                let tail = child.join("/");
                notes.push((
                    VaultPath(format!("{}/{tail}", from_rel.0)),
                    VaultPath(format!("{}/{tail}", plan.to_rel.0)),
                    child,
                ));
            }
        }
    }
    Ok(notes)
}

fn last_name(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

// ───────────── エクスプローラーで場所を開く ─────────────

/// 検証した項目の場所を `open`（製品は `shell::reveal`）で開く
pub fn reveal_in(
    vault: &Vault,
    path: &VaultPath,
    open: &dyn Fn(&Path) -> io::Result<()>,
) -> Result<(), IpcError> {
    let target = vault.resolve(path, PathUse::Access)?;
    if !target.exists {
        return Err(IpcError::NotFound { path: target.rel });
    }
    open(&target.entry).map_err(|e| io_error(&target.rel.0, &e))
}

#[cfg(test)]
mod tests;
