//! 索引（実装計画 B2、設計書 11 章）
//!
//! - `parse`：ノート本文からのリンク・タグ・見出しの抽出（B1）
//! - `resolve`：リンク解決の規則（11.3）
//! - `search`：全文検索（11.5、B3）
//! - ここ：索引の保持（[`Index`]）・Vault を開いたときの作成（[`build`]）・1 件ずつの更新・
//!   バックリンク・タグ一覧（11.6）・補完用のノート名と、Tauri の状態（[`Indexes`]）とコマンド
//!
//! # 索引の中身
//!
//! - ノートごとの [`NoteIndex`]（全文・リンク・タグ・見出し・指紋。設計書 11.1）。
//! - Vault の中のファイル（ノートと添付。フォルダは含まない）の一覧と、ファイル名 → パスの逆引き
//!   （リンク解決に使う。`![[画像.png]]` も解決する）。
//! - リンクの逆引き：問い合わせ（[`resolve::QueryKey`]：ファイル名で探す・パスで探す）→ そのリンクを持つノート。
//!   リンクはファイルの一覧によらない「問い合わせ」の形で持ち、解決はバックリンクを求めるときに行う。
//!   そのため、ファイルが増えたり減ったりしても（同名のノートができて候補が 2 つになる、など）、
//!   ほかのノートの索引を作り直さなくてよい。
//! - タグの逆引き：タグ（階層の親を含む）→ そのタグを持つノート。
//!
//! # 解決とバックリンクの規則
//!
//! - バックリンクに数えるのは、解決した結果が 1 件だけで、それが対象のファイルであるリンク
//!   （同名が複数あって候補を選ばせるリンクは、どれのバックリンクにも数えない。モックと同じ）。
//!   同じノートの中を指すリンク（`[[#見出し]]`）・外部リンクは数えない。
//! - 索引の Markdown リンクは、原文のリンク先からエスケープと文字参照を解いた「URL エンコードのまま」の形を
//!   `resolve_link` と同じ規則で解決する（抽出（B1）のパーサーがエスケープと文字参照を解いた、URL デコード前の
//!   リンク先 [`parse::Link::dest`] を使う）。
//! - リンクの行は、行番号と本文の中の行の範囲だけを持つ（行の文字列は持たない。1 行に多数のリンクがあっても
//!   保持量は本文とリンク数に比例する）。`LineRef` は IPC の戻り値を作るときに [`NoteIndex::line_ref`] で作る。
//!
//! # 更新（B4。[`sync`]）
//!
//! 索引の更新は [`sync`] にまとめてある（変更と索引の連携）。保存・作成・名前変更・移動・削除・外部変更・
//! 再走査のどれも、ほかのタスクが索引を自分で更新する必要は無い：
//!
//! - 監視（A4）が画面へ送る `vault-changed`・`vault-rescan` は、[`sync::IndexedSink`] が画面より先に索引へ
//!   当てはめる。アプリのコマンドが [`crate::watcher::Operation::app_changes`] で知らせた変更は、コマンドが
//!   戻る前にも当てはめる。
//! - 自分の保存は監視から通知されないので、保存の処理が [`Indexes::note_saved`] を呼ぶ。
//! - 初回の作成中に届いた分は覚えておき、作成が終わったときに当てはめてから `index-ready` を送る。
//! - [`Index`] の [`Index::upsert_note`]・[`Index::add_file`]・[`Index::remove`]・[`Index::rename`] は
//!   ディスクを読まない 1 件ずつの更新（[`sync`] が使う）。
//!
//! # 後続タスク向け（A5・A6・B3）
//!
//! - 参照：[`Indexes::read`] で索引を借りる（作成中は `indexNotReady`）。
//!   リンクの一覧は [`Index::notes`] の [`NoteIndex::links`]、解決先は [`Index::resolved`]。
//! - リンクを書き換えてよいか（A6）：[`Indexes::check_link_update`]（作成中は `indexNotReady`、再走査中は
//!   `rescanning`）。件数が正確か（A5 の `accurate`）：[`Indexes::is_accurate`]。

pub mod parse;
pub mod resolve;
pub mod search;
pub mod sync;
// 名前変更・移動の影響調査 preview_rename（A5）
pub mod impact;
// 名前変更・移動時のリンクの書き換えの計画（A6）
pub mod relink;

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, PoisonError, RwLock};

use crate::fs_ops::read_note_in;
use crate::ipc::commands::{
    LinkResolution, LinkSource, NoteName, PathArgs, ResolveLinkArgs, TagEntry,
};
use crate::ipc::events::IndexReadyPayload;
use crate::ipc::types::{EntryKind, FileEntry, Fingerprint, LineRef, LinkKind, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{check_relative, is_excluded_rel, CurrentVault, Vault};
use crate::watcher::Watchers;

use resolve::{FileLookup, LinkQuery, QueryKey};

// ───────────── ノート 1 件 ─────────────

/// 索引の中のリンク 1 件
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexedLink {
    /// 抽出（B1）の結果（範囲は `NoteIndex::text` の中のバイト範囲）
    pub link: parse::Link,
    /// 解決の問い合わせ（ファイルの一覧によらない部分）
    pub query: LinkQuery,
    /// リンクの始まりの行（1 始まり。IPC 契約 3.3 の数え方）
    pub line: u32,
    /// その行の、本文（`NoteIndex::text`）の中のバイト範囲（改行を含まない）
    pub line_span: std::ops::Range<usize>,
}

/// ノート 1 件の索引（設計書 11.1）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteIndex {
    pub path: VaultPath,
    /// 全文（BOM を除いた本文。改行は原文のまま。検索用）
    pub text: String,
    /// 出ていくリンク（外部リンクは除く。現れた順）
    pub links: Vec<IndexedLink>,
    /// タグ（`#` を除き、階層の空の要素を除いたもの。大文字・小文字を区別せずに重複を除き、最初の綴りを残す。
    /// 現れた順。親は含まない）
    pub tags: Vec<String>,
    /// 見出し
    pub headings: Vec<parse::Heading>,
    /// 索引を作ったときのファイルの指紋（A6 が書き換える前に確かめる）
    pub fingerprint: Fingerprint,
}

impl NoteIndex {
    /// リンクの行（IPC の戻り値用。ここで初めて行の文字列を作る）
    pub fn line_ref(&self, link: &IndexedLink) -> LineRef {
        LineRef {
            line: link.line,
            line_text: self
                .text
                .get(link.line_span.clone())
                .unwrap_or_default()
                .to_string(),
        }
    }

    /// 本文を抽出して作る
    pub fn new(path: VaultPath, text: String, fingerprint: Fingerprint) -> NoteIndex {
        let parsed = parse::parse_note(&text);
        let lines = LineTable::new(&text);
        let links = parsed
            .links
            .into_iter()
            .filter(|l| !l.is_external())
            .map(|link| {
                let query = link_query(&link, &path);
                let (line, line_span) = lines.line_of(link.range.start);
                IndexedLink {
                    link,
                    query,
                    line,
                    line_span,
                }
            })
            .collect();
        let mut tags: Vec<String> = Vec::new();
        for tag in parsed.tags {
            if let Some(name) = normalize_tag(&tag.name) {
                // 大文字・小文字を区別しない（最初に現れた綴りを残す）
                if !tags.iter().any(|t| resolve::key(t) == resolve::key(&name)) {
                    tags.push(name);
                }
            }
        }
        NoteIndex {
            path,
            text,
            links,
            tags,
            headings: parsed.headings,
            fingerprint,
        }
    }
}

/// 抽出したリンクの問い合わせ
fn link_query(link: &parse::Link, source: &VaultPath) -> LinkQuery {
    match link.kind {
        parse::LinkKind::Wiki => resolve::query_for(&link.target, LinkKind::Wiki, source),
        // パーサーがエスケープと文字参照を解いた、URL エンコードのままのリンク先（画面が resolve_link に渡す形）
        parse::LinkKind::Markdown => resolve::query_for(&link.dest, LinkKind::Markdown, source),
    }
}

/// タグの階層を整える（空の要素を除く。`a//b/` → `a/b`）。何も残らなければ None
fn normalize_tag(name: &str) -> Option<String> {
    let parts: Vec<&str> = name.split('/').filter(|p| !p.is_empty()).collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// タグとその祖先（`a/b/c` → `a`、`a/b`、`a/b/c`）
fn tag_with_ancestors(tag: &str) -> impl Iterator<Item = &str> {
    tag.match_indices('/')
        .map(move |(i, _)| &tag[..i])
        .chain(std::iter::once(tag))
}

/// 行の表（改行は CRLF・LF・単独 CR をどれも 1 つと数える。IPC 契約 3.3）。ノート 1 件につき 1 回だけ作る
struct LineTable {
    /// 各行の、改行を除いた範囲
    spans: Vec<std::ops::Range<usize>>,
}

impl LineTable {
    fn new(text: &str) -> LineTable {
        let bytes = text.as_bytes();
        let mut spans = Vec::new();
        let mut start = 0;
        let mut i = 0;
        while i < bytes.len() {
            match bytes[i] {
                b'\r' if bytes.get(i + 1) == Some(&b'\n') => {
                    spans.push(start..i);
                    i += 2;
                    start = i;
                }
                b'\r' | b'\n' => {
                    spans.push(start..i);
                    i += 1;
                    start = i;
                }
                _ => i += 1,
            }
        }
        spans.push(start..bytes.len());
        LineTable { spans }
    }

    /// `offset` を含む行の行番号（1 始まり）と範囲
    fn line_of(&self, offset: usize) -> (u32, std::ops::Range<usize>) {
        // spans[0].start = 0 なので、index は 0 以上
        let index = self
            .spans
            .partition_point(|s| s.start <= offset)
            .saturating_sub(1);
        let span = self.spans.get(index).cloned().unwrap_or(0..0);
        (u32::try_from(index + 1).unwrap_or(u32::MAX), span)
    }
}

// ───────────── 索引 ─────────────

/// Vault 全体の索引（モジュールの説明を参照）
#[derive(Debug, Default)]
pub struct Index {
    notes: HashMap<VaultPath, NoteIndex>,
    /// Vault の中のファイル（ノート・添付。フォルダは含まない）
    files: HashSet<VaultPath>,
    /// ファイル名のキー → そのファイル名のファイル
    by_name: HashMap<String, BTreeSet<VaultPath>>,
    /// 問い合わせ → そのリンクを持つノート
    by_query: HashMap<QueryKey, BTreeSet<VaultPath>>,
    /// タグのキー（祖先を含む。大文字・小文字を揃えたもの）→ そのタグを持つノートと、そのノートでの綴り
    by_tag: HashMap<String, BTreeMap<VaultPath, String>>,
}

impl FileLookup for Index {
    fn files_named(&self, name_key: &str) -> Vec<VaultPath> {
        self.by_name
            .get(name_key)
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default()
    }

    fn file_at(&self, path_key: &str) -> Option<VaultPath> {
        self.files.get(&VaultPath(path_key.to_string())).cloned()
    }
}

impl Index {
    /// 索引に入っているノートの数
    pub fn note_count(&self) -> usize {
        self.notes.len()
    }

    /// ノートの索引（無ければ None）
    pub fn note(&self, path: &VaultPath) -> Option<&NoteIndex> {
        self.notes.get(path)
    }

    /// すべてのノートの索引（順序は決めない）
    pub fn notes(&self) -> impl Iterator<Item = &NoteIndex> {
        self.notes.values()
    }

    /// ファイル（ノート・添付）が索引にあるか
    pub fn has_file(&self, path: &VaultPath) -> bool {
        self.files.contains(path)
    }

    /// 問い合わせの解決先。候補がちょうど 1 件のときだけそれを返す（バックリンク・名前変更の影響の数え方）
    pub fn resolved(&self, query: &LinkQuery, source: &VaultPath) -> Option<VaultPath> {
        match query {
            LinkQuery::SameNote | LinkQuery::Unresolvable => None,
            _ => {
                let (mut candidates, _) = resolve::resolve_query(query, source, self);
                (candidates.len() == 1).then(|| candidates.remove(0))
            }
        }
    }

    // ───── 更新 ─────

    /// ノートを入れる（あれば置き換える）
    pub fn upsert_note(&mut self, note: NoteIndex) {
        let path = note.path.clone();
        self.forget_note(&path);
        self.insert_file(&path);
        for link in &note.links {
            for key in link.query.keys() {
                self.by_query.entry(key).or_default().insert(path.clone());
            }
        }
        for tag in &note.tags {
            for t in tag_with_ancestors(tag) {
                // 同じノートで先に現れた綴りを残す（`#Work` と `#work/x` なら `Work`）
                self.by_tag
                    .entry(resolve::key(t))
                    .or_default()
                    .entry(path.clone())
                    .or_insert_with(|| t.to_string());
            }
        }
        self.notes.insert(path, note);
    }

    /// ノート以外のファイル（添付）を入れる。ノートとして入っていれば、ノートの内容を外す
    pub fn add_file(&mut self, path: &VaultPath) {
        self.forget_note(path);
        self.insert_file(path);
    }

    /// パスとその配下（フォルダなら中身すべて）を外す
    pub fn remove(&mut self, path: &VaultPath) {
        for p in self.paths_under(path) {
            self.forget_note(&p);
            self.files.remove(&p);
            let name = resolve::key(resolve::base_name(&p.0));
            if let Some(set) = self.by_name.get_mut(&name) {
                set.remove(&p);
                if set.is_empty() {
                    self.by_name.remove(&name);
                }
            }
        }
    }

    /// 名前変更・移動（フォルダなら配下すべて）。ノートの本文・指紋・抽出の結果は保ち、リンクの問い合わせ
    /// （相対パスの解決はリンク元のパスで変わる）だけを作り直す（本文を解析し直さない）
    pub fn rename(&mut self, from: &VaultPath, to: &VaultPath) {
        let moved = self.paths_under(from);
        let mut notes = Vec::new();
        let mut files = Vec::new();
        for p in moved {
            match self.forget_note(&p) {
                Some(note) => notes.push(note),
                None => files.push(p),
            }
        }
        self.remove(from);
        // 配下の部分は要素の数で切り出す（大文字・小文字の違いでバイト数が変わることがあるため）
        let depth = from.0.split('/').count();
        let new_path = |p: &VaultPath| {
            let rest: Vec<&str> = p.0.split('/').skip(depth).collect();
            if rest.is_empty() {
                to.clone()
            } else {
                VaultPath(format!("{}/{}", to.0, rest.join("/")))
            }
        };
        for p in &files {
            self.add_file(&new_path(p));
        }
        for mut note in notes {
            note.path = new_path(&note.path);
            for link in &mut note.links {
                link.query = link_query(&link.link, &note.path);
            }
            self.upsert_note(note);
        }
    }

    /// `path` そのものか、その配下にファイルがあるか
    pub fn has_under(&self, path: &VaultPath) -> bool {
        let base = path.key();
        let prefix = format!("{base}/");
        self.files.iter().any(|p| {
            let k = p.key();
            k == base || k.starts_with(&prefix)
        })
    }

    /// `prefix` そのものとその配下（None なら全体）のファイルと、ノートならその指紋（ノート以外と、
    /// 読めなかったノートは None）
    pub(crate) fn files_under(
        &self,
        prefix: Option<&VaultPath>,
    ) -> Vec<(VaultPath, Option<Fingerprint>)> {
        let paths: Vec<VaultPath> = match prefix {
            Some(prefix) => self.paths_under(prefix),
            None => self.files.iter().cloned().collect(),
        };
        paths
            .into_iter()
            .map(|p| {
                let fingerprint = self.notes.get(&p).map(|n| n.fingerprint.clone());
                (p, fingerprint)
            })
            .collect()
    }

    /// ディスクから読んだファイル 1 件を入れる
    pub(crate) fn insert_loaded(&mut self, loaded: Loaded) {
        match loaded {
            Loaded::Note(note) => self.upsert_note(*note),
            Loaded::File(path) => self.add_file(&path),
            // 読めなかったノート：前に読めた内容があれば残す（無ければファイルとしてだけ入れる）
            Loaded::Unreadable { path, .. } => {
                if !self.notes.contains_key(&path) {
                    self.add_file(&path);
                }
            }
        }
    }

    /// `path` そのものと、その配下のファイル（キーで比べる）
    fn paths_under(&self, path: &VaultPath) -> Vec<VaultPath> {
        let base = path.key();
        let prefix = format!("{base}/");
        self.files
            .iter()
            .filter(|p| {
                let k = p.key();
                k == base || k.starts_with(&prefix)
            })
            .cloned()
            .collect()
    }

    fn insert_file(&mut self, path: &VaultPath) {
        // 綴り（大文字・小文字）が変わった場合に備えて、入れ直す
        self.files.replace(path.clone());
        let set = self
            .by_name
            .entry(resolve::key(resolve::base_name(&path.0)))
            .or_default();
        set.replace(path.clone());
    }

    /// ノートの内容（リンク・タグ）を逆引きから外し、外したノートを返す。ファイルの一覧には残す
    fn forget_note(&mut self, path: &VaultPath) -> Option<NoteIndex> {
        let old = self.notes.remove(path)?;
        for link in &old.links {
            for key in link.query.keys() {
                remove_from(&mut self.by_query, &key, path);
            }
        }
        for tag in &old.tags {
            for t in tag_with_ancestors(tag) {
                let key = resolve::key(t);
                if let Some(notes) = self.by_tag.get_mut(&key) {
                    notes.remove(path);
                    if notes.is_empty() {
                        self.by_tag.remove(&key);
                    }
                }
            }
        }
        Some(old)
    }

    // ───── 問い合わせ（コマンド） ─────

    /// `resolve_link`（設計書 11.3）
    pub fn resolve_link(&self, args: &ResolveLinkArgs) -> LinkResolution {
        resolve::resolve_link(&args.target, args.kind, &args.source, self)
    }

    /// `get_backlinks`：`target` を指すリンクを持つノートと、そのリンクの行（リンク元のパスの順）
    pub fn backlinks(&self, target: &VaultPath) -> Vec<LinkSource> {
        let Some(target) = self.files.get(target) else {
            return Vec::new();
        };
        let mut keys = vec![QueryKey::Path(target.key())];
        let name_key = resolve::key(resolve::base_name(&target.0));
        if self.by_name.get(&name_key).is_some_and(|s| s.len() == 1) {
            keys.push(QueryKey::Name(name_key));
        }
        let sources: BTreeSet<&VaultPath> = keys
            .iter()
            .filter_map(|k| self.by_query.get(k))
            .flatten()
            .collect();
        sources
            .into_iter()
            .filter_map(|source| {
                let note = self.notes.get(source)?;
                let links: Vec<LineRef> = note
                    .links
                    .iter()
                    .filter(|l| self.resolved(&l.query, &note.path).as_ref() == Some(target))
                    .map(|l| note.line_ref(l))
                    .collect();
                (!links.is_empty()).then(|| LinkSource {
                    path: note.path.clone(),
                    links,
                })
            })
            .collect()
    }

    /// `get_tags`（設計書 11.6、IPC 契約 1.2）：大文字・小文字を区別しない。件数はそのタグか子孫のタグを持つ
    /// ノートの数（同じノートは 1 件）。
    ///
    /// 表示する綴りは階層ごとに決める：そのタグ（キー）を持つノートのうちパスの順で最初のノートの、
    /// そのノートで最初に現れた綴りの最後の要素を、親の表示の後に `/` でつなぐ
    /// （親と子の表示が食い違わない。`#Work` と `#work/x` なら `Work`、`Work/x`）。並びはキーの順
    pub fn tags(&self) -> Vec<TagEntry> {
        let mut keys: Vec<&String> = self.by_tag.keys().collect();
        // 親（短いキー）が先に来るように、キーの順に並べる（親は子の接頭辞なので必ず先）
        keys.sort();
        let mut shown: HashMap<&str, String> = HashMap::new();
        let mut tags = Vec::with_capacity(keys.len());
        for key in keys {
            let notes = &self.by_tag[key];
            let spelled = notes.values().next().map(String::as_str).unwrap_or(key);
            let segment = spelled.rsplit('/').next().unwrap_or(spelled);
            let display = match key.rfind('/').and_then(|i| shown.get(&key[..i])) {
                Some(parent) => format!("{parent}/{segment}"),
                None => spelled.to_string(),
            };
            shown.insert(key.as_str(), display.clone());
            tags.push(TagEntry {
                tag: display,
                count: u32::try_from(notes.len()).unwrap_or(u32::MAX),
                notes: notes.keys().cloned().collect(),
            });
        }
        tags
    }

    /// `list_note_names`：拡張子を除いたファイル名とパス（パスの順）
    pub fn note_names(&self) -> Vec<NoteName> {
        let paths: BTreeSet<&VaultPath> = self.notes.keys().collect();
        paths
            .into_iter()
            .map(|path| NoteName {
                name: strip_md(resolve::base_name(&path.0)).to_string(),
                path: path.clone(),
            })
            .collect()
    }
}

/// 逆引きの集合から 1 つ外し、空になったらキーごと外す
fn remove_from<K, Q>(map: &mut HashMap<K, BTreeSet<VaultPath>>, key: &Q, path: &VaultPath)
where
    K: std::borrow::Borrow<Q> + std::hash::Hash + Eq,
    Q: std::hash::Hash + Eq + ?Sized,
{
    if let Some(set) = map.get_mut(key) {
        set.remove(path);
        if set.is_empty() {
            map.remove(key);
        }
    }
}

/// 末尾の `.md`（大文字・小文字を問わない）を除く
fn strip_md(name: &str) -> &str {
    let cut = name.len().saturating_sub(3);
    match name.get(cut..) {
        Some(ext) if ext.eq_ignore_ascii_case(".md") => &name[..cut],
        _ => name,
    }
}

// ───────────── 作成（設計書 11.1） ─────────────

/// 同時に読み込むスレッドの数の上限
const MAX_THREADS: usize = 8;

/// ディスクから読んだファイル 1 件（索引に入れる前のもの。読み取りと抽出は索引のロックの外で行う）
#[derive(Debug)]
pub(crate) enum Loaded {
    /// 読み込んで抽出したノート
    Note(Box<NoteIndex>),
    /// ノート以外のファイル（添付）
    File(VaultPath),
    /// 読めなかったノート（リンク解決の対象にはなる）。`busy` は、ほかのアプリが使用中で読めなかった
    /// （後で読めるようになる見込みがあるので、索引の未解決の更新として持ち、読み直す。[`sync`]）
    Unreadable { path: VaultPath, busy: bool },
}

impl Loaded {
    pub(crate) fn path(&self) -> &VaultPath {
        match self {
            Loaded::Note(note) => &note.path,
            Loaded::File(path) | Loaded::Unreadable { path, .. } => path,
        }
    }

    /// 使用中で読めなかったノートのパス
    fn busy_path(&self) -> Option<&VaultPath> {
        match self {
            Loaded::Unreadable { path, busy: true } => Some(path),
            _ => None,
        }
    }
}

/// ファイル一覧（`Vault::scan` の結果）から索引を作る。ノートは並列に読み込む。
/// 読めなかったノートは、ファイルとしてだけ入れる（リンク解決の対象にはなる）
pub fn build(vault: &Vault, entries: &[FileEntry]) -> Index {
    index_of(load_entries(vault, entries, &|| true))
}

/// 読んだファイルから索引を作る
fn index_of(loaded: Vec<Loaded>) -> Index {
    let mut index = Index::default();
    for file in loaded {
        index.insert_loaded(file);
    }
    index
}

/// 一覧のファイル（フォルダと除外する名前を除く）をディスクから読む。ノートは並列に読み込む。
/// `alive` が false を返したら、残りを読まずにやめる（別の Vault に切り替わった。結果は使われない）
pub(crate) fn load_entries(
    vault: &Vault,
    entries: &[FileEntry],
    alive: &(dyn Fn() -> bool + Sync),
) -> Vec<Loaded> {
    let mut loaded = Vec::new();
    let mut notes: Vec<&VaultPath> = Vec::new();
    for entry in entries {
        match entry.kind {
            _ if is_excluded_rel(&entry.path.0) => {}
            EntryKind::Folder => {}
            EntryKind::Note => notes.push(&entry.path),
            EntryKind::File => loaded.push(Loaded::File(entry.path.clone())),
        }
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .clamp(1, MAX_THREADS)
        .min(notes.len().max(1));
    let next = AtomicUsize::new(0);
    let read: Vec<Loaded> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut out = Vec::new();
                    while alive() {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(path) = notes.get(i) else { break };
                        out.push(load_note(vault, path));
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
    loaded.extend(read);
    loaded
}

/// ノートを 1 件読み込んで抽出する（A2 の読み込み。パス検証を通す）
pub(crate) fn load_note(vault: &Vault, path: &VaultPath) -> Loaded {
    match read_note_in(vault, path) {
        // 走査のパス（ファイルへのリンクならリンクそのもののパス）を索引のキーにする
        Ok(content) => Loaded::Note(Box::new(NoteIndex::new(
            path.clone(),
            content.text,
            content.fingerprint,
        ))),
        Err(err) => {
            eprintln!("索引に入れるノートを読めなかった: {}: {err}", path.0);
            Loaded::Unreadable {
                path: path.clone(),
                busy: matches!(err, IpcError::InUse { .. }),
            }
        }
    }
}

// ───────────── Tauri の状態 ─────────────

/// `index-ready` の送り先。製品は [`TauriIndexSink`]。テストは記録するだけのものを使う
pub trait IndexSink: Send + 'static {
    fn ready(&self, payload: IndexReadyPayload);
}

/// 画面へイベントとして送る
pub struct TauriIndexSink(tauri::AppHandle);

impl TauriIndexSink {
    pub fn new(app: tauri::AppHandle) -> Self {
        TauriIndexSink(app)
    }
}

impl IndexSink for TauriIndexSink {
    fn ready(&self, payload: IndexReadyPayload) {
        use tauri::Emitter;
        if let Err(err) = self.0.emit_to(
            crate::webview_guard::MAIN_WINDOW_LABEL,
            crate::ipc::events::INDEX_READY,
            payload,
        ) {
            eprintln!("index-ready を送れなかった: {err}");
        }
    }
}

/// 索引の状態
#[derive(Debug)]
enum SlotState {
    /// 初回の作成中。その間に頼まれた更新（作成が終わったら、順に当てはめる）
    Building { pending: Vec<sync::Work> },
    /// 使える（大きいので箱に入れる）
    Ready(Box<Index>),
}

#[derive(Debug)]
struct Slot {
    /// どの Vault の索引か（番号 `VaultInfo.session` で見分ける）
    vault: Arc<Vault>,
    state: SlotState,
    /// 監視の再走査中か（`vault-rescan` の `started` から、`finished` の一覧と照合し終えるまで）
    rescanning: bool,
    /// 索引を書き換えるたびに増える番号
    rev: u64,
    /// パス（キー）ごとの、最後に書き換えたときの番号。ロックの外で読んだ内容を反映するときに、
    /// 読み始めた後で同じパスが書き換えられていないかを確かめるのに使う（[`sync`]）
    touched: HashMap<String, u64>,
    /// 未解決の更新：使用中で読めなかったノート（索引には前の内容が残っている）。OS の通知が無くても
    /// 読めるまで読み直す。残っている間は、索引は正確でない（[`Indexes::is_accurate`]）
    unresolved: HashSet<VaultPath>,
    /// 未解決の更新を読み直すスレッドが動いているか
    retrying: bool,
}

impl Slot {
    fn session(&self) -> u64 {
        self.vault.info().session
    }
}

/// 今の Vault の索引（Tauri の状態として登録する）。`open_vault` が作成を始める
#[derive(Debug, Default, Clone)]
pub struct Indexes(Arc<RwLock<Option<Slot>>>);

impl Indexes {
    /// 索引を捨てる（Vault のウィンドウを閉じたとき。設計書 12.6.1）
    pub fn clear(&self) {
        *self.write() = None;
    }

    /// `vault` の索引の作成を別のスレッドで始める。終わったら `sink` に `index-ready` を送る。
    /// 前の Vault の索引は捨てる（作成中なら、終わっても当てはめず、送らない）
    pub fn start(&self, vault: Arc<Vault>, entries: Vec<FileEntry>, sink: Box<dyn IndexSink>) {
        self.begin(Arc::clone(&vault));
        self.build_in_background(vault, entries, sink, None);
    }

    /// `vault` の索引を「作成中」にする（以降、索引を使うコマンドは `indexNotReady`。前の Vault の索引は捨てる）。
    /// `open_vault` は、監視（A4）が変更を送り始めるより前にこれを呼ぶ。作成中に届いた変更は覚えておき、
    /// 作成が終わったときに当てはめる（走査と監視の開始の間の変更を取りこぼさない）
    pub fn begin(&self, vault: Arc<Vault>) {
        *self.write() = Some(Slot {
            vault,
            state: SlotState::Building {
                pending: Vec::new(),
            },
            rescanning: false,
            rev: 0,
            touched: HashMap::new(),
            unresolved: HashSet::new(),
            retrying: false,
        });
    }

    /// 走査の結果 `entries` から、別のスレッドで索引を作る（[`Indexes::begin`] の後に呼ぶ）。
    /// `watchers` があれば、読んだノートの指紋を監視の写しに渡す（写しの未計算の SHA-256 を埋める。
    /// 監視はノートの内容を読まずに写しを作るので、ここで読んだ内容を使い、二度読みしない。O2）
    pub fn build_in_background(
        &self,
        vault: Arc<Vault>,
        entries: Vec<FileEntry>,
        sink: Box<dyn IndexSink>,
        watchers: Option<Watchers>,
    ) {
        let indexes = self.clone();
        let spawned = std::thread::Builder::new()
            .name("earlymd-index".into())
            .spawn(move || {
                let session = vault.info().session;
                // 別の Vault に切り替わったら、残りを読まずにやめる
                let loaded = load_entries(&vault, &entries, &|| indexes.is_current(session));
                if let Some(watchers) = &watchers {
                    let read = loaded
                        .iter()
                        .filter_map(|l| match l {
                            Loaded::Note(note) => {
                                Some((note.path.clone(), note.fingerprint.clone()))
                            }
                            _ => None,
                        })
                        .collect();
                    // 別の Vault に切り替わっていれば、監視が受け取らない
                    watchers.fill(&vault, read);
                }
                // 使用中で読めなかったノートは、未解決の更新として読み直す
                let unresolved = loaded
                    .iter()
                    .filter_map(Loaded::busy_path)
                    .cloned()
                    .collect();
                let read = indexes.finish_with(&vault, index_of(loaded), unresolved, sink.as_ref());
                // 作成中に届いた変更（開いた後に作られたノートなど）を当てはめるときに読んだ指紋も渡す
                if let Some(watchers) = &watchers {
                    watchers.fill(&vault, read);
                }
            });
        if let Err(err) = spawned {
            eprintln!("索引を作るスレッドを始められなかった: {err}");
        }
    }

    /// 作成を終える。作成中に頼まれた更新を当てはめてから使えるようにし、`index-ready` を送る。
    /// その間に別の Vault を開いていたら何もしない。
    /// 更新の当てはめ（ディスクの読み取り）はロックの外で行う。その間に頼まれた分は、次の回で当てはめる
    fn finish(&self, vault: &Vault, index: Index, sink: &dyn IndexSink) {
        self.finish_with(vault, index, HashSet::new(), sink);
    }

    /// [`Indexes::finish`] に、作成のときに使用中で読めなかったノート（未解決の更新）を渡す。
    /// 作成中に頼まれた更新を当てはめるときに読んだノートの指紋を返す（O2。監視の写しに使う）
    fn finish_with(
        &self,
        vault: &Vault,
        mut index: Index,
        mut unresolved: HashSet<VaultPath>,
        sink: &dyn IndexSink,
    ) -> sync::NotesRead {
        let session = vault.info().session;
        let mut read = sync::NotesRead::new();
        let retry = loop {
            let pending = {
                let mut slot = self.write();
                let Some(current) = slot.as_mut().filter(|s| s.session() == session) else {
                    return read;
                };
                let SlotState::Building { pending } = &mut current.state else {
                    return read;
                };
                if pending.is_empty() {
                    let note_count = u32::try_from(index.note_count()).unwrap_or(u32::MAX);
                    current.state = SlotState::Ready(Box::new(index));
                    // 書き込みのロックを持ったまま送る（この間に次の Vault の作成が始まって、
                    // 古い知らせが後から届くことを防ぐ）
                    sink.ready(IndexReadyPayload {
                        session,
                        note_count,
                    });
                    current.retrying = !unresolved.is_empty();
                    current.unresolved = unresolved;
                    break current.retrying;
                }
                std::mem::take(pending)
            };
            for work in pending {
                sync::run_local(
                    vault,
                    &mut index,
                    &mut unresolved,
                    work,
                    &|| self.is_current(session),
                    &mut read,
                );
            }
        };
        if retry {
            self.spawn_retry(session);
        }
        read
    }

    /// 今の索引が、番号 `session` の Vault のものか
    fn is_current(&self, session: u64) -> bool {
        self.lock_read()
            .as_ref()
            .is_some_and(|s| s.session() == session)
    }

    /// 今の Vault の索引を借りて `f` を呼ぶ。作成中・別の Vault の索引なら `indexNotReady`。
    /// 索引の更新は、ディスクを読み終えてから短い間だけ書き込みのロックを取るので、長くは待たされない
    pub fn read<T>(&self, vault: &Vault, f: impl FnOnce(&Index) -> T) -> Result<T, IpcError> {
        let slot = self.lock_read();
        match slot.as_ref() {
            Some(Slot {
                vault: owner,
                state: SlotState::Ready(index),
                ..
            }) if owner.info().session == vault.info().session => Ok(f(index)),
            _ => Err(IpcError::IndexNotReady),
        }
    }

    fn lock_read(&self) -> std::sync::RwLockReadGuard<'_, Option<Slot>> {
        self.0.read().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, Option<Slot>> {
        self.0.write().unwrap_or_else(PoisonError::into_inner)
    }
}

// ───────────── コマンド（IPC 契約 5 章） ─────────────

/// `get_tags`
#[tauri::command]
pub async fn get_tags(
    current: tauri::State<'_, CurrentVault>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<Vec<TagEntry>, IpcError> {
    let vault = current.get()?;
    indexes.read(&vault, Index::tags)
}

/// `get_backlinks`
#[tauri::command]
pub async fn get_backlinks(
    args: PathArgs,
    current: tauri::State<'_, CurrentVault>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<Vec<LinkSource>, IpcError> {
    let vault = current.get()?;
    backlinks_in(&vault, &indexes, &args.path)
}

/// `get_backlinks` の本体（パスを字面で検証してから索引を引く）
pub fn backlinks_in(
    vault: &Vault,
    indexes: &Indexes,
    path: &VaultPath,
) -> Result<Vec<LinkSource>, IpcError> {
    let parts = check_relative(&path.0).map_err(|violation| IpcError::InvalidPath {
        path: path.0.clone(),
        violation,
    })?;
    let target = VaultPath(parts.join("/"));
    indexes.read(vault, |index| index.backlinks(&target))
}

/// `resolve_link`
#[tauri::command]
pub async fn resolve_link(
    args: ResolveLinkArgs,
    current: tauri::State<'_, CurrentVault>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<LinkResolution, IpcError> {
    let vault = current.get()?;
    indexes.read(&vault, |index| index.resolve_link(&args))
}

/// `list_note_names`
#[tauri::command]
pub async fn list_note_names(
    current: tauri::State<'_, CurrentVault>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<Vec<NoteName>, IpcError> {
    let vault = current.get()?;
    indexes.read(&vault, Index::note_names)
}

#[cfg(test)]
mod tests;
