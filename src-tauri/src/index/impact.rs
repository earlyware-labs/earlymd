//! 名前変更・移動の影響調査 `preview_rename`（実装計画 A5、設計書 11.4 の 1、IPC 契約 `preview_rename`）
//!
//! # 数え方
//!
//! - 変更対象（ファイルならそれ自身、フォルダなら配下のファイル（ノート・添付）すべて）のどれかに、
//!   **今の索引で**解決するリンクを数える。解決はバックリンク（`get_backlinks`）と同じ規則：
//!   `resolve_link` の規則で候補が**ちょうど 1 件**で、それが変更対象であるリンク（Wiki・Markdown・埋め込み・参照形式。
//!   見出し付き・別名付きも同じ）。
//!   - 同名のノートが複数あって候補を選ばせるリンクは、どれを指すとも決まらないので数えない（バックリンクと同じ）。
//!   - 同じノートの中を指すリンク（`[[#見出し]]`・`[x](#見出し)`）と外部リンクは数えない。
//!   - 変更対象のノート自身の中のリンク（`a.md` の中の `[[a]]`、フォルダの中どうしのリンク）も、変更対象を指していれば数える。
//! - 設計書 11.4 の 1「変更対象を指すリンクを索引から集め」のとおり、移動の後にも同じ先へ解決するリンク
//!   （ノートを別のフォルダへ移しても `[[名前]]` は解決する、など）も数える（書き換えるかどうかは A6 が決める）。
//!   変更対象を指していないリンクは、移動によって解決先が変わるもの（移動先の名前と同名のノートを指していた
//!   `[[名前]]` が候補 2 件になる、移動したノートの中の相対パスの Markdown リンク、など）でも数えない。
//! - リンク元はパスの順（IPC 契約 3.1 のキーの順）、各リンク元の `links` は本文に現れた順。
//!
//! # 「件数が不正確」（`accurate: false`）
//!
//! 正確さは、件数を数えた索引と**同じ読み取りのロックの中で**、その索引の持ち主（Vault の番号 `session`）の状態から
//! 決める（B4 の [`Indexes::is_accurate`] と同じ条件）。監視（`Watchers`）のその時点の状態は見ない
//! （Vault の切り替えの途中で、別の Vault の監視の状態を見てしまうため。IndexedSink が、番号の一致する索引にだけ
//! 再走査の状態を当てはめる）。
//!
//! - 初回の索引の作成中・索引が別の Vault のもの（切り替えの途中）：`indexNotReady` にせず、0 件・`accurate: false`。
//! - 再走査中（`vault-rescan` の `started` から、`finished` の一覧を索引に当てはめ終えるまで）：数えたうえで
//!   `accurate: false`。`finished` が届いても、索引への当てはめが終わるまでは再走査中のまま（B4 の `rescan_finished`）。
//! - 未解決の更新（使用中で読めなかったノート）が残っている間：数えたうえで `accurate: false`。
//!
//! # 計算量
//!
//! 一意に解決するかどうかは、候補を複製・並べ替えずに、ファイル名・パスの逆引きの件数だけで調べる
//! （[`Index::unique_target`]。`resolve::resolve_query` と同じ順で探す）。同名のノートが D 件、リンクが L 個でも
//! O(L) で、読み取りのロックを長く持たない。

use std::collections::{BTreeSet, HashSet};

use super::{resolve, Index, Indexes};
use crate::ipc::commands::{LinkSource, PreviewRenameArgs, RenamePreview};
use crate::ipc::error::PathViolation;
use crate::ipc::types::{LineRef, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{CurrentVault, PathUse, Vault};

use super::{Slot, SlotState};
use resolve::{LinkQuery, QueryKey};

impl Index {
    /// `target`（フォルダなら配下のファイルすべて）を指すリンクを持つノートと、そのリンクの行（リンク元のパスの順）。
    /// 数え方はモジュールの説明を参照
    pub fn links_into(&self, target: &VaultPath) -> Vec<LinkSource> {
        let moved: HashSet<VaultPath> = self.paths_under(target).into_iter().collect();
        if moved.is_empty() {
            return Vec::new();
        }
        // 候補のリンク元：変更対象のファイルをパスかファイル名で探す問い合わせを持つノート（最終的な判定は解決で行う）
        let sources: BTreeSet<&VaultPath> = moved
            .iter()
            .flat_map(|file| {
                [
                    QueryKey::Path(file.key()),
                    QueryKey::Name(resolve::key(resolve::base_name(&file.0))),
                ]
            })
            .filter_map(|k| self.by_query.get(&k))
            .flatten()
            .collect();
        sources
            .into_iter()
            .filter_map(|source| {
                let note = self.notes.get(source)?;
                let links: Vec<LineRef> = note
                    .links
                    .iter()
                    .filter(|l| {
                        self.unique_target(&l.query)
                            .is_some_and(|to| moved.contains(to))
                    })
                    .map(|l| note.line_ref(l))
                    .collect();
                (!links.is_empty()).then(|| LinkSource {
                    path: note.path.clone(),
                    links,
                })
            })
            .collect()
    }

    /// 問い合わせの解決先が**ちょうど 1 件**ならそれを返す（[`Index::resolved`] と同じ結果）。候補を複製・並べ替えず、
    /// 逆引きの件数だけを見る。同じノートの中・解決しない問い合わせは None（変更対象を指さない）
    fn unique_target(&self, query: &LinkQuery) -> Option<&VaultPath> {
        let (wanted, by_name) = match query {
            LinkQuery::SameNote | LinkQuery::Unresolvable => return None,
            LinkQuery::Name(w) => (w, true),
            LinkQuery::Path(w) => (w, false),
        };
        // `resolve_query` と同じく、`.md` の名前 → そのままの名前の順に探し、最初に見つかった名前で決める
        for name in std::iter::once(&wanted.md).chain(wanted.raw.as_ref()) {
            let key = resolve::key(name);
            if by_name {
                match self.by_name.get(&key) {
                    Some(set) if set.len() == 1 => return set.iter().next(),
                    Some(set) if !set.is_empty() => return None,
                    _ => {}
                }
            } else if let Some(found) = self.files.get(&VaultPath(key)) {
                return Some(found);
            }
        }
        None
    }
}

impl Indexes {
    /// `vault` の索引を借りて `f` を呼び、**同じ読み取りのロックの中で**その索引が正確か
    /// （[`Indexes::is_accurate`] と同じ条件：再走査中でなく、未解決の更新が無い）も返す。
    /// 作成中・別の Vault の索引なら None
    fn read_with_accuracy<T>(
        &self,
        vault: &Vault,
        f: impl FnOnce(&Index) -> T,
    ) -> Option<(T, bool)> {
        let slot = self.lock_read();
        match slot.as_ref() {
            Some(
                current @ Slot {
                    state: SlotState::Ready(index),
                    ..
                },
            ) if current.session() == vault.info().session => {
                let accurate = !current.rescanning && current.unresolved.is_empty();
                Some((f(index), accurate))
            }
            _ => None,
        }
    }
}

/// 一覧から `RenamePreview` を作る
fn preview_of(sources: Vec<LinkSource>, accurate: bool) -> RenamePreview {
    let total = sources.iter().map(|s| s.links.len()).sum::<usize>();
    RenamePreview {
        total: u32::try_from(total).unwrap_or(u32::MAX),
        sources,
        accurate,
    }
}

/// `preview_rename` の本体。
///
/// - 移動元は `rename_entry`（A3）と同じ検証（`PathUse::Relocate`：最上位・`.obsidian` を含むフォルダを拒否）を通し、
///   無ければ `notFound`。移動先は字面とパスの検証（`PathUse::Access`。最上位そのものは `vaultRoot`）だけを通す
///   （移動先に同名がある・親フォルダが無いなどは `rename_entry` が知らせる）。
pub fn preview_rename_in(
    vault: &Vault,
    indexes: &Indexes,
    args: &PreviewRenameArgs,
) -> Result<RenamePreview, IpcError> {
    let src = vault.resolve(&args.from, PathUse::Relocate)?;
    if !src.exists {
        return Err(IpcError::NotFound { path: src.rel });
    }
    let dst = vault.resolve(&args.to, PathUse::Access)?;
    if dst.rel.0.is_empty() {
        return Err(IpcError::InvalidPath {
            path: args.to.0.clone(),
            violation: PathViolation::VaultRoot,
        });
    }
    match indexes.read_with_accuracy(vault, |index| index.links_into(&src.rel)) {
        Some((sources, accurate)) => Ok(preview_of(sources, accurate)),
        // 初回の作成中（または別の Vault の索引）：数えられないので 0 件・不正確として答える
        None => Ok(preview_of(Vec::new(), false)),
    }
}

/// `preview_rename`（IPC 契約 5 章）
#[tauri::command]
pub async fn preview_rename(
    args: PreviewRenameArgs,
    current: tauri::State<'_, CurrentVault>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<RenamePreview, IpcError> {
    let vault = current.get()?;
    let indexes = Indexes::clone(&indexes);
    crate::fs_ops::blocking(move || preview_rename_in(&vault, &indexes, &args)).await
}

#[cfg(test)]
mod tests;
