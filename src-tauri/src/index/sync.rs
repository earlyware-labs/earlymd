//! 変更と索引の連携（実装計画 B4、設計書 8.5・11.1）
//!
//! 保存・作成・名前変更・移動・削除（部分削除を含む）・外部変更・監視のあふれ（再走査）のどれでも、
//! ファイル一覧（監視の写しと、画面が受け取る `vault-changed`・`vault-rescan`）・索引・画面への通知が
//! 一致するようにつなぐ。
//!
//! # つなぎ方
//!
//! - **監視が送るイベント**：[`IndexedSink`] が監視（A4）の送り先を包み、`vault-changed`・`vault-rescan` を
//!   **索引に当てはめてから**画面へ送る。画面がイベントを受けて索引を引き直すとき、索引はそのイベントの
//!   内容を含んでいる。当てはめる順は、画面が受け取る順（監視の処理役の 1 本のスレッド）と同じ。
//! - **アプリのコマンド**（作成・名前変更・移動・削除・部分削除。`origin: "app"`）：コマンドが
//!   [`crate::watcher::Operation::app_changes`] で知らせた変更を、コマンドのスレッドで先に当てはめる
//!   （[`EventSink::app_changed`]）。コマンドが戻った時点で、索引はその結果を含んでいる。同じ変更は後から
//!   イベントでも届くが、当てはめはディスクの状態に合わせる形なので、二度当てはめても同じ結果になる。
//! - **自分の保存**：監視からは通知されない（8.5）ので、保存の処理が [`Indexes::note_saved`] を呼ぶ
//!   （保存した本文と指紋を渡す。ディスクは読まない）。監視がそのパスの通知を保留している間に呼ぶこと。
//! - **再走査**：`started` から、`finished` の一覧と索引を照合し終えるまでを「再走査中」として持つ
//!   （[`Indexes::check_link_update`]・[`Indexes::is_accurate`]）。`finished` では、画面が受け取るのと同じ一覧に
//!   索引を合わせる（無いファイルを外し、増えたファイルと、更新日時・大きさが索引の指紋と違うノートを読み直す）。
//!
//! # 変更の当てはめ方
//!
//! 変更は「どのパスを見るか」の手がかりとして使い、内容はディスクから読む。
//!
//! | 変更 | 当てはめ |
//! |---|---|
//! | `created`・`modified` | そのファイルを読んで入れる。もう無ければ何もしない（削除・名前変更の知らせが後から届く）。`modified` の指紋が索引の指紋と同じなら読まない |
//! | `removed` | ディスクに無ければ配下ごと外す。あれば（古い知らせ）、その配下をディスクと照合する |
//! | `renamed` | 索引の中で移す（本文を読み直さない）。その後、移動先の配下をディスクと照合する（移動の前後の書き換えを拾う） |
//!
//! # ロック
//!
//! ディスクの読み取りと本文の抽出は、索引のロックの外で行う。書き込みのロックを取るのは、読み終えた内容を
//! 反映する短い間だけ。そのため、照会（読み取りのロック）・保存（[`Indexes::note_saved`]）・Vault の切り替え
//! （[`Indexes::begin`]）が、ほかの更新の読み取りを待つことはない。
//!
//! - 反映するときに Vault の番号（session）を確かめ、別の Vault に切り替わっていれば捨てる。
//! - 読み始めた後に、同じパス（その親・配下を含む）がほかのスレッドから書き換えられていたら、読んだ内容は
//!   古いかもしれないので捨てて読み直す（[`Slot`] の `rev`・`touched`）。例：監視の通知で読んでいる間に
//!   保存された場合、保存した内容を古い内容で上書きしない。
//! - 同じパスの更新はまとめる：1 回の変更の束の中で同じパスは 1 回だけ読み、[`Indexes::refresh`] は重複と、
//!   親が一覧にあるパスを除く。
//!
//! # 読めなかったノート（未解決の更新）
//!
//! ほかのアプリが使用中で読めなかったノートは、索引の前の内容を残したまま（配下ごとの読み直しでも消さない）、
//! [`Slot`] の `unresolved` に持つ。別のスレッドが、OS の通知が無くても、間隔を延ばしながら（0.2 秒から最大
//! 5 秒）読めるまで読み直す。未解決が残っている間は、索引は正確でない：[`Indexes::is_accurate`] は false、
//! [`Indexes::check_link_update`] は `rescanning`（再走査の最後の照合で読めなかった場合も、照合が終わるまで
//! 再走査中と同じに扱う）。別の Vault に切り替わったら、未解決の更新は索引ごと捨てる。
//! アクセス拒否など、待っても読める見込みの無いエラーは未解決にしない（前の内容を残すだけ）。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::{load_entries, Index, Indexes, Loaded, NoteIndex, Slot, SlotState};
use crate::fs_ops::{file_meta, read_note_in};
use crate::ipc::events::{VaultChange, VaultChangedPayload, VaultRescanPayload};
use crate::ipc::types::{EntryKind, FileEntry, Fingerprint, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{file_entry, is_excluded_rel, PathUse, Vault};
use crate::watcher::EventSink;

/// 使用中で読めないノートを読み直す回数と間隔（外部のアプリが書き込みを終えるのを少しだけ待つ）
const READ_ATTEMPTS: u32 = 3;
const READ_RETRY_DELAY: Duration = Duration::from_millis(20);

/// 未解決の更新（使用中で読めなかったノート）を読み直す間隔（最初の値から倍にしていき、上限で止める）
const RETRY_FIRST: Duration = Duration::from_millis(200);
const RETRY_MAX: Duration = Duration::from_secs(5);

// ───────────── 更新の依頼 ─────────────

/// 索引への更新の依頼
#[derive(Debug, Clone)]
pub(super) enum Work {
    /// 監視・コマンドが知らせた変更（知らされた順。ディスクで起きた順とは限らない）
    Changes(Vec<VaultChange>),
    /// パス（フォルダなら配下ごと）をディスクから読み直す
    Reload(Vec<VaultPath>),
    /// 自分の保存（初回の作成中に届いたもの。保存した本文と指紋から作ったノート。ディスクは読まない）
    Saved(Box<NoteIndex>),
    /// 未解決の更新（使用中で読めなかったノート）を読み直す
    Retry,
    /// `prefix` とその配下（None なら Vault 全体）をディスクと照合し、違うものだけを直す。
    /// `entries` があれば、ディスクを走査せずにその一覧と照合する（再走査の `finished`）
    Verify {
        prefix: Option<VaultPath>,
        entries: Option<Vec<FileEntry>>,
    },
}

/// 作成中に頼まれた更新を覚えておく（続けて届いた変更は 1 つにまとめ、同じパスを 1 回だけ読むようにする）
fn push_pending(pending: &mut Vec<Work>, work: Work) {
    match (pending.last_mut(), work) {
        (Some(Work::Changes(list)), Work::Changes(more)) => list.extend(more),
        (_, work) => pending.push(work),
    }
}

/// 読むために索引から写しておくもの（短い読み取りのロックの中で作る）
#[derive(Default)]
struct View {
    /// `modified` の変更のパスの、索引にある指紋
    fingerprints: HashMap<VaultPath, Fingerprint>,
    /// 照合する範囲の、索引にあるファイルと指紋
    under: Vec<(VaultPath, Option<Fingerprint>)>,
    /// 未解決の更新のパス
    unresolved: Vec<VaultPath>,
}

fn view_of(index: &Index, unresolved: &HashSet<VaultPath>, work: &Work) -> View {
    match work {
        Work::Changes(changes) => View {
            fingerprints: changes
                .iter()
                .filter_map(|change| match change {
                    VaultChange::Modified { path, .. } => index
                        .note(path)
                        .map(|note| (path.clone(), note.fingerprint.clone())),
                    _ => None,
                })
                .collect(),
            ..View::default()
        },
        Work::Reload(_) | Work::Saved(_) => View::default(),
        Work::Retry => View {
            unresolved: unresolved.iter().cloned().collect(),
            ..View::default()
        },
        Work::Verify { prefix, .. } => View {
            under: index.files_under(prefix.as_ref()),
            ..View::default()
        },
    }
}

// ───────────── 読み取り（ロックの外） ─────────────

/// 読んだ結果から作る、索引への反映の単位
#[derive(Debug)]
enum Step {
    /// ファイル 1 件を入れる
    Put(Loaded),
    /// このパスはファイルではない（フォルダ）。ファイルとして入っていれば外す
    NotFile(VaultPath),
    /// パスとその配下を外す
    Remove(VaultPath),
    /// パスとその配下を、読んだ内容に合わせる：読んだ一覧に無いファイルを外し（中身を読めなかったフォルダ
    /// `unreadable` の配下は残す）、読んだファイルを入れる。読めなかったノートは前の内容を残す
    Tree {
        path: VaultPath,
        loaded: Vec<Loaded>,
        unreadable: Vec<VaultPath>,
    },
    /// 未解決の更新が片付いた（もう無い、など。索引は変えない）
    Settled(VaultPath),
    /// 名前変更・移動（`from_gone`：移動元がディスクに無い、`to_exists`：移動先がディスクにある）
    Rename {
        from: VaultPath,
        to: VaultPath,
        from_gone: bool,
        to_exists: bool,
    },
    /// 綴り（大文字・小文字）だけを直す
    Respell(VaultPath, VaultPath),
    /// 反映の後に続けて行う更新
    Follow(Work),
}

/// 索引の更新で読んだノートの指紋（監視が、写しの未計算の SHA-256 を埋めるのに使う。O2）
pub(crate) type NotesRead = Vec<(VaultPath, Fingerprint)>;

/// 反映する内容のうち、ディスクから読んだノートの指紋
fn notes_read(steps: &[Step], into: &mut NotesRead) {
    let mut note = |loaded: &Loaded| {
        if let Loaded::Note(note) = loaded {
            into.push((note.path.clone(), note.fingerprint.clone()));
        }
    };
    for step in steps {
        match step {
            Step::Put(loaded) => note(loaded),
            Step::Tree { loaded, .. } => loaded.iter().for_each(&mut note),
            _ => {}
        }
    }
}

impl Step {
    /// 書き換えるパスのキーと、配下にも及ぶか
    fn scopes(&self) -> Vec<(String, bool)> {
        match self {
            Step::Put(loaded) => vec![(loaded.path().key(), false)],
            // 「片付いた」も、読んだ時点のディスクの状態にもとづく。読んだ後に同じパス（か親）が更新されて
            // いたら（その更新が読めずに、新しく未解決になっているかもしれない）、古い結果で消さずに読み直す
            Step::NotFile(path) | Step::Settled(path) => vec![(path.key(), false)],
            Step::Remove(path) | Step::Tree { path, .. } => vec![(path.key(), true)],
            Step::Rename { from, to, .. } | Step::Respell(from, to) => {
                vec![(from.key(), true), (to.key(), true)]
            }
            Step::Follow(_) => Vec::new(),
        }
    }
}

/// ディスクの今の状態
enum Disk {
    /// 無い（除外する名前・パス検証を通らないもの・フォルダへのリンクを含む。走査の一覧に入らないもの）
    Missing,
    /// フォルダ（実体の綴りの相対パス）
    Folder(VaultPath),
    /// ファイル（ノートかそれ以外か）
    File(EntryKind),
}

fn probe(vault: &Vault, path: &VaultPath) -> Disk {
    if path.0.is_empty() || is_excluded_rel(&path.0) {
        return Disk::Missing;
    }
    match vault.resolve(path, PathUse::Access) {
        Ok(resolved) if resolved.exists => {
            if !resolved.real.is_dir() {
                let name = path.0.rsplit('/').next().unwrap_or_default();
                Disk::File(file_entry(path.0.clone(), name).kind)
            } else if resolved.entry == resolved.real {
                Disk::Folder(resolved.rel)
            } else {
                // フォルダへのリンクは走査と同じく一覧に入れない
                Disk::Missing
            }
        }
        _ => Disk::Missing,
    }
}

/// ノートを 1 件読む。使用中なら少し待って読み直す
fn load_note_patiently(vault: &Vault, path: &VaultPath) -> Loaded {
    #[cfg(test)]
    NOTE_READS.with(|n| n.set(n.get() + 1));
    for attempt in 1..=READ_ATTEMPTS {
        match read_note_in(vault, path) {
            Ok(content) => {
                return Loaded::Note(Box::new(NoteIndex::new(
                    path.clone(),
                    content.text,
                    content.fingerprint,
                )))
            }
            Err(IpcError::InUse { .. } | IpcError::AccessDenied { .. })
                if attempt < READ_ATTEMPTS =>
            {
                std::thread::sleep(READ_RETRY_DELAY);
            }
            Err(err) => {
                eprintln!("索引に入れるノートを読めなかった: {}: {err}", path.0);
                return Loaded::Unreadable {
                    path: path.clone(),
                    busy: matches!(err, IpcError::InUse { .. }),
                };
            }
        }
    }
    Loaded::Unreadable {
        path: path.clone(),
        busy: true,
    }
}

/// ファイル 1 件の今の状態を読む。無ければ None（何もしない。削除・名前変更の知らせが後から届く）
fn load_file(vault: &Vault, path: &VaultPath) -> Option<Step> {
    match probe(vault, path) {
        Disk::Missing => None,
        Disk::Folder(_) => Some(Step::NotFile(path.clone())),
        Disk::File(EntryKind::Note) => Some(Step::Put(load_note_patiently(vault, path))),
        Disk::File(_) => Some(Step::Put(Loaded::File(path.clone()))),
    }
}

type Alive<'a> = &'a (dyn Fn() -> bool + Sync);

/// これ以上の件数のファイルは並列に読む（大量のコピーなどで、監視の処理役を長く止めないため）
const PARALLEL_FROM: usize = 16;

/// 同時に読み込むスレッドの数の上限
const MAX_THREADS: usize = 8;

/// ファイルをまとめて読む（結果は `paths` と同じ並び）。件数が多ければ並列に読む。
/// `alive` が false を返したら、残りを読まずにやめる
fn load_files(vault: &Vault, paths: &[&VaultPath], alive: Alive<'_>) -> Vec<Option<Step>> {
    if paths.len() < PARALLEL_FROM {
        return paths
            .iter()
            .map(|path| alive().then(|| load_file(vault, path)).flatten())
            .collect();
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .clamp(1, MAX_THREADS);
    let next = AtomicUsize::new(0);
    let mut loaded: Vec<Option<Step>> = paths.iter().map(|_| None).collect();
    let read: Vec<(usize, Option<Step>)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut out = Vec::new();
                    while alive() {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(path) = paths.get(i) else { break };
                        out.push((i, load_file(vault, path)));
                    }
                    out
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|w| w.join().unwrap_or_default())
            .collect()
    });
    for (i, step) in read {
        if let Some(slot) = loaded.get_mut(i) {
            *slot = step;
        }
    }
    loaded
}

fn load(vault: &Vault, work: &Work, view: &View, alive: Alive<'_>) -> Vec<Step> {
    match work {
        Work::Changes(changes) => load_changes(vault, changes, view, alive),
        Work::Reload(paths) => load_reload(vault, paths, alive),
        Work::Saved(note) => vec![Step::Put(Loaded::Note(note.clone()))],
        // 未解決のノートを読み直す。もう無ければ片付いたことにする（削除・名前変更の知らせで外れる）
        Work::Retry => view
            .unresolved
            .iter()
            .map(|path| load_file(vault, path).unwrap_or_else(|| Step::Settled(path.clone())))
            .collect(),
        Work::Verify { prefix, entries } => {
            load_verify(vault, prefix.as_ref(), entries.as_deref(), view, alive)
        }
    }
}

/// 変更の束を読む。束を受け取った後のディスクの状態を読むので、同じパスは 1 回だけ読めばよい。
/// 作成・変更されたファイルは、変更の並びを見終えてからまとめて読む（多ければ並列）
fn load_changes(
    vault: &Vault,
    changes: &[VaultChange],
    view: &View,
    alive: Alive<'_>,
) -> Vec<Step> {
    /// 反映の順に並べたもの（ファイルは後でまとめて読む）
    enum Planned<'a> {
        File(&'a VaultPath),
        Step(Step),
    }
    let mut plan: Vec<Planned<'_>> = Vec::new();
    let mut done: HashSet<String> = HashSet::new();
    for change in changes {
        if !alive() {
            break;
        }
        match change {
            VaultChange::Created { path, .. } => {
                if !is_excluded_rel(&path.0) && done.insert(path.key()) {
                    plan.push(Planned::File(path));
                }
            }
            VaultChange::Modified {
                path, fingerprint, ..
            } => {
                // 索引がもうその内容なら読まない（コマンドが先に当てはめた変更が、後からイベントで届いたとき）
                let known = view.fingerprints.get(path) == Some(fingerprint);
                if !known && !is_excluded_rel(&path.0) && done.insert(path.key()) {
                    plan.push(Planned::File(path));
                }
            }
            VaultChange::Removed { path, .. } => {
                if is_excluded_rel(&path.0) || !done.insert(path.key()) {
                    continue;
                }
                plan.push(Planned::Step(match probe(vault, path) {
                    Disk::Missing => Step::Remove(path.clone()),
                    // 知らせの後に同じ名前で作り直された：配下をディスクと照合する
                    _ => Step::Follow(Work::Verify {
                        prefix: Some(path.clone()),
                        entries: None,
                    }),
                }));
            }
            VaultChange::Renamed { from, to, .. } => {
                // 名前変更の前に出てきたパスは、後の変更でもう一度当てはめる
                done.clear();
                let same = from.key() == to.key();
                plan.push(Planned::Step(Step::Rename {
                    from: from.clone(),
                    to: to.clone(),
                    from_gone: same || matches!(probe(vault, from), Disk::Missing),
                    to_exists: !matches!(probe(vault, to), Disk::Missing),
                }));
            }
        }
    }
    let files: Vec<&VaultPath> = plan
        .iter()
        .filter_map(|planned| match planned {
            Planned::File(path) => Some(*path),
            Planned::Step(_) => None,
        })
        .collect();
    let mut loaded = load_files(vault, &files, alive).into_iter();
    plan.into_iter()
        .filter_map(|planned| match planned {
            Planned::File(_) => loaded.next().flatten(),
            Planned::Step(step) => Some(step),
        })
        .collect()
}

/// パス（フォルダなら配下ごと）を読み直す
fn load_reload(vault: &Vault, paths: &[VaultPath], alive: Alive<'_>) -> Vec<Step> {
    let mut steps = Vec::new();
    for path in paths {
        if path.0.is_empty() || is_excluded_rel(&path.0) {
            continue;
        }
        match probe(vault, path) {
            Disk::Missing => steps.push(Step::Remove(path.clone())),
            Disk::File(kind) => {
                let entry = FileEntry::untimed(path.clone(), kind);
                steps.push(Step::Tree {
                    path: path.clone(),
                    loaded: load_entries(vault, std::slice::from_ref(&entry), alive),
                    unreadable: Vec::new(),
                });
            }
            Disk::Folder(rel) => match vault.scan_under(&rel.0) {
                Ok(scan) => steps.push(Step::Tree {
                    path: path.clone(),
                    loaded: load_entries(vault, &scan.entries, alive),
                    unreadable: scan.unreadable,
                }),
                // 読めないフォルダは、索引をそのままにする（消したことにしない）
                Err(err) => eprintln!("索引を更新するフォルダを読めなかった: {}: {err}", path.0),
            },
        }
    }
    steps
}

/// ノートの更新日時と大きさが、索引の指紋と同じか（同じなら読み直さない）
fn same_meta(vault: &Vault, path: &VaultPath, fingerprint: &Fingerprint) -> bool {
    let abs = path
        .0
        .split('/')
        .filter(|p| !p.is_empty())
        .fold(vault.root().to_path_buf(), |acc, p| acc.join(p));
    file_meta(&abs).is_some_and(|(modified, size)| {
        fingerprint.modified.parse() == Ok(modified) && fingerprint.size == size
    })
}

/// 範囲をディスク（または渡された一覧）と照合し、違いだけを読む
fn load_verify(
    vault: &Vault,
    prefix: Option<&VaultPath>,
    entries: Option<&[FileEntry]>,
    view: &View,
    alive: Alive<'_>,
) -> Vec<Step> {
    let scanned;
    // 自分で走査したときに、中身を読めなかったフォルダ（その配下は、無いと確かめられていないので外さない）
    let mut unreadable: Vec<VaultPath> = Vec::new();
    let disk: &[FileEntry] = match (entries, prefix) {
        (Some(entries), _) => entries,
        (None, None) => match vault.scan() {
            Ok(scan) => {
                scanned = scan.entries;
                unreadable = scan.unreadable;
                &scanned
            }
            Err(err) => {
                eprintln!("索引と照合する Vault を走査できなかった: {err}");
                return Vec::new();
            }
        },
        (None, Some(prefix)) => match probe(vault, prefix) {
            Disk::Missing => return vec![Step::Remove(prefix.clone())],
            Disk::File(kind) => {
                scanned = vec![FileEntry::untimed(prefix.clone(), kind)];
                &scanned
            }
            Disk::Folder(rel) => match vault.scan_under(&rel.0) {
                Ok(scan) => {
                    scanned = scan.entries;
                    unreadable = scan.unreadable;
                    &scanned
                }
                Err(err) => {
                    eprintln!("索引と照合するフォルダを読めなかった: {}: {err}", prefix.0);
                    return Vec::new();
                }
            },
        },
    };
    let files = || {
        disk.iter()
            .filter(|e| e.kind != EntryKind::Folder && !is_excluded_rel(&e.path.0))
    };
    let on_disk: HashSet<&VaultPath> = files().map(|e| &e.path).collect();
    let known: HashMap<&VaultPath, &Option<Fingerprint>> =
        view.under.iter().map(|(p, fp)| (p, fp)).collect();

    // 1. 索引にあってディスクに無いものを外す
    let mut steps: Vec<Step> = view
        .under
        .iter()
        .filter(|(path, _)| {
            !on_disk.contains(path) && !unreadable.iter().any(|d| is_under(path, d))
        })
        .map(|(path, _)| Step::Remove(path.clone()))
        .collect();
    // 2. 増えたもの・内容が変わったかもしれないものを読む
    let mut reload: Vec<FileEntry> = Vec::new();
    for entry in files() {
        match known.get_key_value(&entry.path) {
            None => reload.push(entry.clone()),
            Some((spelled, fingerprint)) => {
                if spelled.0 != entry.path.0 {
                    steps.push(Step::Respell((**spelled).clone(), entry.path.clone()));
                }
                let current = match (entry.kind, fingerprint) {
                    (EntryKind::Note, Some(fp)) => same_meta(vault, &entry.path, fp),
                    // 前に読めなかったノート：もう一度読んでみる
                    (EntryKind::Note, None) => false,
                    (_, None) => true,
                    // ノートとして入っているが、ノートではなくなった
                    (_, Some(_)) => false,
                };
                if !current {
                    reload.push(entry.clone());
                }
            }
        }
    }
    steps.extend(
        load_entries(vault, &reload, alive)
            .into_iter()
            .map(Step::Put),
    );
    steps
}

// ───────────── 反映（ディスクを読まない） ─────────────

/// `path` が `base` そのものか、その配下か
fn is_under(path: &VaultPath, base: &VaultPath) -> bool {
    let (k, b) = (path.key(), base.key());
    b.is_empty() || k == b || (k.starts_with(&b) && k[b.len()..].starts_with('/'))
}

/// ファイル 1 件を索引に入れる。使用中で読めなかったノートは（前の内容を残して）未解決の更新にし、
/// 読めたら未解決から外す
fn put(index: &mut Index, unresolved: &mut HashSet<VaultPath>, loaded: Loaded) {
    match &loaded {
        Loaded::Unreadable { path, busy: true } => {
            unresolved.insert(path.clone());
        }
        other => {
            unresolved.remove(other.path());
        }
    }
    index.insert_loaded(loaded);
}

/// 読んだ結果を索引に反映する。続けて行う更新があれば `follow` に入れる
fn apply(
    index: &mut Index,
    unresolved: &mut HashSet<VaultPath>,
    step: Step,
    follow: &mut Vec<Work>,
) {
    let verify = |path: &VaultPath| Work::Verify {
        prefix: Some(path.clone()),
        entries: None,
    };
    match step {
        Step::Put(loaded) => put(index, unresolved, loaded),
        Step::NotFile(path) => {
            unresolved.remove(&path);
            if index.has_file(&path) {
                index.remove(&path);
            }
        }
        Step::Remove(path) => {
            unresolved.retain(|p| !is_under(p, &path));
            index.remove(&path);
        }
        Step::Tree {
            path,
            loaded,
            unreadable,
        } => {
            // 無いと確かめたものだけを外す（範囲全体を消してから入れ直すと、読めなかったノートの前の内容を失う）
            let present: HashSet<&VaultPath> = loaded.iter().map(Loaded::path).collect();
            let gone: Vec<VaultPath> = index
                .files_under(Some(&path))
                .into_iter()
                .map(|(file, _)| file)
                .filter(|file| {
                    !present.contains(file) && !unreadable.iter().any(|d| is_under(file, d))
                })
                .collect();
            for file in gone {
                unresolved.remove(&file);
                index.remove(&file);
            }
            for file in loaded {
                put(index, unresolved, file);
            }
        }
        Step::Settled(path) => {
            unresolved.remove(&path);
        }
        Step::Respell(from, to) => index.rename(&from, &to),
        Step::Rename {
            from,
            to,
            from_gone,
            to_exists,
        } => {
            if from.key() == to.key() {
                // 大文字・小文字だけの変更
                index.rename(&from, &to);
            } else if index.has_under(&from) {
                if !from_gone {
                    // 知らせの後に、移動元と同じ名前のものができている：索引の移動元をディスクと照合する
                    follow.push(verify(&from));
                } else {
                    // 移動元の未解決の更新は、下の移動先の照合で読み直す（読めなければまた未解決になる）
                    unresolved.retain(|p| !is_under(p, &from));
                    if to_exists && !index.has_under(&to) {
                        index.rename(&from, &to);
                    } else {
                        index.remove(&from);
                    }
                }
            }
            if to_exists {
                // 移動の前後の書き換えと、索引が知らなかったファイルを拾う（更新日時・大きさが同じノートは読まない）
                follow.push(verify(&to));
            }
        }
        Step::Follow(work) => follow.push(work),
    }
}

/// 読み始めた後（番号 `rev0` より後）に、`key`（その親。`deep` なら配下も）が書き換えられたか
fn conflicts(touched: &HashMap<String, u64>, rev0: u64, key: &str, deep: bool) -> bool {
    let newer = |k: &str| touched.get(k).is_some_and(|rev| *rev > rev0);
    let ancestors = key.match_indices('/').map(|(i, _)| &key[..i]);
    if ancestors.chain(std::iter::once(key)).any(newer) {
        return true;
    }
    if !deep {
        return false;
    }
    let prefix = format!("{key}/");
    touched
        .iter()
        .any(|(k, rev)| *rev > rev0 && (key.is_empty() || k.starts_with(&prefix)))
}

/// 作成中の索引（まだどこにも見せていない）に、覚えておいた更新を当てはめる。ロックは要らない。
/// 読んだノートの指紋を `read` に足す
pub(super) fn run_local(
    vault: &Vault,
    index: &mut Index,
    unresolved: &mut HashSet<VaultPath>,
    work: Work,
    alive: Alive<'_>,
    read: &mut NotesRead,
) {
    let mut queue = VecDeque::from([work]);
    while let Some(work) = queue.pop_front() {
        let view = view_of(index, unresolved, &work);
        let mut follow = Vec::new();
        let steps = load(vault, &work, &view, alive);
        notes_read(&steps, read);
        for step in steps {
            apply(index, unresolved, step, &mut follow);
        }
        queue.extend(follow);
    }
}

/// 反映の結果
enum Commit {
    /// 反映した。続けて行う更新と、未解決の更新を読み直すスレッドを始めるか、反映したうちの読んだノートの指紋
    Done(Vec<Work>, bool, NotesRead),
    /// 読んでいる間に同じパスが書き換えられた（読み直す）
    Conflict,
    /// 別の Vault に切り替わった
    Gone,
}

#[cfg(test)]
thread_local! {
    /// 変更の当てはめでノートを読んだ回数（テストで、同じパスを 1 回だけ読むことを確かめる）
    pub(super) static NOTE_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    /// true の間、このスレッドからは未解決の更新を読み直すスレッドを始めない（テストが `Work::Retry` を
    /// 自分で動かして、順序を決めるため）
    pub(super) static NO_RETRY_THREAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// 読み終えてから反映するまでの間に 1 回だけ呼ぶ差し込み口（テストで、読み取りの途中の出来事を起こす）
    pub(super) static AFTER_LOAD: std::cell::RefCell<Option<Box<dyn FnOnce()>>> =
        const { std::cell::RefCell::new(None) };
}

// ───────────── 索引の更新（Indexes） ─────────────

impl Indexes {
    /// 番号 `session` の Vault の索引に、更新を当てはめる。読み取りはロックの外で行い、反映のときに
    /// Vault の番号と、読んでいる間に同じパスが書き換えられていないことを確かめる（モジュールの説明を参照）。
    /// 初回の作成中なら覚えておき、作成が終わったときに当てはめる。別の Vault の索引なら何もしない。
    /// 反映したうちの、ディスクから読んだノートの指紋を返す（O2。監視が写しに使う）
    fn sync(&self, session: u64, work: Work) -> NotesRead {
        let alive = || self.is_current(session);
        let mut read = NotesRead::new();
        let mut queue = VecDeque::from([work]);
        while let Some(work) = queue.pop_front() {
            loop {
                // 1. 短い読み取りのロックで、今の番号と、読むのに要る索引の内容を写す
                let ready = {
                    let slot = self.lock_read();
                    let Some(current) = slot.as_ref().filter(|s| s.session() == session) else {
                        return read;
                    };
                    match &current.state {
                        SlotState::Building { .. } => None,
                        SlotState::Ready(index) => Some((
                            Arc::clone(&current.vault),
                            current.rev,
                            view_of(index, &current.unresolved, &work),
                        )),
                    }
                };
                let Some((vault, rev0, view)) = ready else {
                    let mut slot = self.write();
                    let Some(current) = slot.as_mut().filter(|s| s.session() == session) else {
                        return read;
                    };
                    if let SlotState::Building { pending } = &mut current.state {
                        push_pending(pending, work);
                        for rest in queue.drain(..) {
                            push_pending(pending, rest);
                        }
                        return read;
                    }
                    // その間に作成が終わった：使える索引に当てはめる
                    continue;
                };
                // 2. ロックの外で読む
                let steps = load(&vault, &work, &view, &alive);
                #[cfg(test)]
                if let Some(hook) = AFTER_LOAD.with(|h| h.borrow_mut().take()) {
                    hook();
                }
                // 3. 短い書き込みのロックで反映する
                match self.commit(session, rev0, steps) {
                    Commit::Done(follow, retry, done) => {
                        read.extend(done);
                        queue.extend(follow);
                        if retry {
                            self.spawn_retry(session);
                        }
                        break;
                    }
                    Commit::Conflict => continue,
                    Commit::Gone => return read,
                }
            }
        }
        read
    }

    fn commit(&self, session: u64, rev0: u64, steps: Vec<Step>) -> Commit {
        let mut slot = self.write();
        let Some(Slot {
            state: SlotState::Ready(index),
            rev,
            touched,
            unresolved,
            retrying,
            ..
        }) = slot.as_mut().filter(|s| s.session() == session)
        else {
            return Commit::Gone;
        };
        let scopes: Vec<(String, bool)> = steps.iter().flat_map(Step::scopes).collect();
        if *rev != rev0
            && scopes
                .iter()
                .any(|(key, deep)| conflicts(touched, rev0, key, *deep))
        {
            return Commit::Conflict;
        }
        if !scopes.is_empty() {
            *rev += 1;
            for (key, _) in scopes {
                touched.insert(key, *rev);
            }
        }
        let mut follow = Vec::new();
        let mut read = NotesRead::new();
        notes_read(&steps, &mut read);
        for step in steps {
            apply(index, unresolved, step, &mut follow);
        }
        // 未解決の更新ができたら、読み直すスレッドを始める（動いていなければ）
        let retry = !unresolved.is_empty() && !*retrying;
        *retrying |= retry;
        Commit::Done(follow, retry, read)
    }

    /// 未解決の更新（使用中で読めなかったノート）を、OS の通知が無くても、読めるまで読み直すスレッドを始める。
    /// 未解決が無くなるか、別の Vault に切り替わったら終わる（切り替わったら、未解決の更新は索引ごと捨てられている）
    pub(super) fn spawn_retry(&self, session: u64) {
        #[cfg(test)]
        if NO_RETRY_THREAD.with(std::cell::Cell::get) {
            return;
        }
        let indexes = self.clone();
        let spawned = std::thread::Builder::new()
            .name("earlymd-index-retry".into())
            .spawn(move || {
                let mut delay = RETRY_FIRST;
                loop {
                    std::thread::sleep(delay);
                    indexes.sync(session, Work::Retry);
                    {
                        let mut slot = indexes.write();
                        let Some(current) = slot.as_mut().filter(|s| s.session() == session) else {
                            return;
                        };
                        if current.unresolved.is_empty() {
                            current.retrying = false;
                            return;
                        }
                    }
                    delay = (delay * 2).min(RETRY_MAX);
                }
            });
        if let Err(err) = spawned {
            eprintln!("索引の読み直しのスレッドを始められなかった: {err}");
            if let Some(current) = self.write().as_mut().filter(|s| s.session() == session) {
                current.retrying = false;
            }
        }
    }

    /// 監視・コマンドが知らせた変更を、番号 `session` の Vault の索引に当てはめる（[`IndexedSink`] が使う）。
    /// 読んだノートの指紋を返す（作成中で覚えておいただけなら空）
    pub fn apply_changes(&self, session: u64, changes: &[VaultChange]) -> NotesRead {
        if changes.is_empty() {
            return NotesRead::new();
        }
        self.sync(session, Work::Changes(changes.to_vec()))
    }

    /// ディスクの今の状態に合わせて `paths`（フォルダなら配下も）を読み直す。消えたパスは外す。
    /// 重複と、親が一覧にあるパスは除く。`vault` の索引でなければ何もしない
    pub fn refresh(&self, vault: &Vault, paths: &[VaultPath]) {
        let paths = distinct_roots(paths);
        if !paths.is_empty() {
            self.sync(vault.info().session, Work::Reload(paths));
        }
    }

    /// 自分の保存（A2 の `save_note`）の後に、保存した本文と指紋で索引を更新する（ディスクを読まない）。
    /// 保存の処理が、監視にそのパスの保留を解かせる（`Operation::saved`）前に呼ぶ。保留の間は、監視がこのパスの
    /// 外部変更を索引に当てはめないので、保存した内容より古い内容で上書きされない。
    /// 初回の作成中なら、保存した内容を覚えておき、作成が終わったときに当てはめる（ディスクは読まない。
    /// その後に届いた外部変更は、その後に当てはめる）
    pub fn note_saved(
        &self,
        vault: &Vault,
        path: &VaultPath,
        text: &str,
        fingerprint: &Fingerprint,
    ) {
        if is_excluded_rel(&path.0) {
            return;
        }
        let session = vault.info().session;
        if !self.is_current(session) {
            return;
        }
        // 抽出はロックの外で行う
        let note = NoteIndex::new(path.clone(), text.to_string(), fingerprint.clone());
        let mut slot = self.write();
        let Some(current) = slot.as_mut().filter(|s| s.session() == session) else {
            return;
        };
        match &mut current.state {
            SlotState::Building { pending } => push_pending(pending, Work::Saved(Box::new(note))),
            SlotState::Ready(index) => {
                current.rev += 1;
                current.touched.insert(path.key(), current.rev);
                // 保存できたので、このノートの内容は分かっている
                current.unresolved.remove(path);
                index.upsert_note(note);
            }
        }
    }

    /// 監視が再走査を始めた（`vault-rescan` の `started`）
    pub fn rescan_started(&self, session: u64) {
        self.set_rescanning(session, true);
    }

    /// 監視が再走査を終えた（`vault-rescan` の `finished`）。画面が受け取るのと同じ一覧 `entries` に索引を
    /// 合わせてから、再走査中を解く
    /// 読んだノートの指紋を返す
    pub fn rescan_finished(&self, session: u64, entries: &[FileEntry]) -> NotesRead {
        let read = self.sync(
            session,
            Work::Verify {
                prefix: None,
                entries: Some(entries.to_vec()),
            },
        );
        self.set_rescanning(session, false);
        read
    }

    fn set_rescanning(&self, session: u64, rescanning: bool) {
        if let Some(current) = self.write().as_mut().filter(|s| s.session() == session) {
            current.rescanning = rescanning;
        }
    }

    /// 名前変更・移動時のリンクの書き換え（設計書 11.4、A6）を受け付けられるか。
    /// 索引の作成中・別の Vault なら `indexNotReady`、再走査中（8.5）なら `rescanning`。
    /// 未解決の更新（使用中で読めなかったノート）が残っている間も、索引がディスクに追いついていないので
    /// `rescanning`（読めるようになれば、通知が無くても解ける）
    pub fn check_link_update(&self, vault: &Vault) -> Result<(), IpcError> {
        let slot = self.lock_read();
        match slot
            .as_ref()
            .filter(|s| s.session() == vault.info().session)
        {
            Some(Slot {
                state: SlotState::Ready(_),
                rescanning,
                unresolved,
                ..
            }) => {
                if *rescanning || !unresolved.is_empty() {
                    Err(IpcError::Rescanning)
                } else {
                    Ok(())
                }
            }
            _ => Err(IpcError::IndexNotReady),
        }
    }

    /// リンクの件数が正確か（A5 の `preview_rename` の `accurate`）。索引の作成中・再走査中と、
    /// 未解決の更新が残っている間は false
    pub fn is_accurate(&self, vault: &Vault) -> bool {
        self.check_link_update(vault).is_ok()
    }
}

/// 重複と、親が一覧にあるパスを除く（親を読み直せば配下も読み直される）
fn distinct_roots(paths: &[VaultPath]) -> Vec<VaultPath> {
    let mut seen: HashSet<String> = HashSet::new();
    let unique: Vec<(String, &VaultPath)> = paths
        .iter()
        .map(|p| (p.key(), p))
        .filter(|(k, _)| seen.insert(k.clone()))
        .collect();
    unique
        .iter()
        .filter(|(k, _)| !k.match_indices('/').any(|(i, _)| seen.contains(&k[..i])))
        .map(|(_, p)| (*p).clone())
        .collect()
}

// ───────────── 監視の送り先を包む ─────────────

/// 監視（A4）の送り先を包み、送る変更を画面より先に索引に当てはめる（モジュールの説明を参照）
pub struct IndexedSink {
    inner: Box<dyn EventSink>,
    indexes: Indexes,
}

impl IndexedSink {
    /// `inner`（製品は画面へのイベント）へ送る前に、`indexes` に当てはめる
    pub fn new(inner: Box<dyn EventSink>, indexes: Indexes) -> Self {
        IndexedSink { inner, indexes }
    }
}

impl EventSink for IndexedSink {
    fn changed(&self, payload: VaultChangedPayload) {
        self.changed_and_read(payload);
    }

    fn rescan(&self, payload: VaultRescanPayload) {
        self.rescan_and_read(payload);
    }

    /// 索引に当てはめ（そのとき読んだノートの指紋を監視へ返す。O2）、画面へ送る
    fn changed_and_read(&self, payload: VaultChangedPayload) -> NotesRead {
        let read = self
            .indexes
            .apply_changes(payload.session, &payload.changes);
        self.inner.changed(payload);
        read
    }

    fn rescan_and_read(&self, payload: VaultRescanPayload) -> NotesRead {
        let read = match &payload {
            VaultRescanPayload::Started { session, .. } => {
                self.indexes.rescan_started(*session);
                NotesRead::new()
            }
            VaultRescanPayload::Finished { session, entries } => {
                self.indexes.rescan_finished(*session, entries)
            }
        };
        self.inner.rescan(payload);
        read
    }

    fn app_changed(&self, session: u64, changes: &[VaultChange]) {
        // アプリのコマンドの変更は、写しをアプリが書いた時点の指紋に合わせる（ここで読んだ指紋は使わない）
        self.indexes.apply_changes(session, changes);
        self.inner.app_changed(session, changes);
    }
}

#[cfg(test)]
mod tests;
