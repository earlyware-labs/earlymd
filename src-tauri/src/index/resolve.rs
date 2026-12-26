//! リンク解決（設計書 11.3、IPC 契約 `resolve_link`）
//!
//! ファイル操作に依存しない純粋な関数として作る。解決は 2 段に分ける。
//!
//! 1. [`parse_target`]：リンクの文字列とリンク元から、ファイルの一覧によらない「問い合わせ」
//!    （[`LinkQuery`]：ファイル名で探す・パスで探す・同じノート・解決しない）と見出しを求める。
//!    索引はリンクごとにこれを持ち、ファイルが増えたり減ったりしても作り直さない。
//! 2. [`resolve_query`]：問い合わせを、その時点のファイルの一覧（[`FileLookup`]）に当てはめて候補を求める。
//!
//! 規則はモック（`src/lib/ipc/mock/mockBackend.ts` の `resolve`）と同じ。両方を共通のテストデータ
//! `tests/fixtures/link-resolution-cases.json` で確かめている。
//!
//! - 見出しの区切り：Wiki リンクは最初の `#`。Markdown リンクはエンコードされていない最初の `#`
//!   （`%23` はファイル名の `#`）。Markdown の見出しは 1 回だけデコードする。
//! - Markdown リンクのパスにエンコードされた区切り（`%2F`・`%5C`、大文字・小文字を問わない）があれば解決しない。
//! - Markdown リンクのパスは `/` で区切り、区切りごとに 1 回だけデコードする（`decodeURIComponent` 相当。
//!   不正な並びはその区切りを元のまま）。Wiki リンクはデコードしない。
//! - リンク先が `.md`（大文字・小文字を問わない）で終わらなければ、まず `.md` を付けた名前で探し、
//!   無ければそのままの名前で探す（添付ファイル用。`[[2026.11.17 会議]]` は `2026.11.17 会議.md`、
//!   `![[画像.png]]` は `画像.png.md` が無ければ `画像.png`）。作成先はいつも `.md` を付けた名前（IPC 契約 1.2）。
//! - `/` を含まないリンクは Vault 全体からファイル名で探す。含む Wiki リンクは最上位から、
//!   含む Markdown リンクはリンク元のフォルダからの相対で探す。見つからなくても、もう一方の規則では探し直さない。
//! - 求めたパスに共通のパス検証（設計書 6.2 の字面の部分）をかけ、通らなければ候補も作成先も返さない。
//!   同じノートの中を指すリンク（空のパス・見出しだけ）は、リンク元に同じ検証をかけ、通ればリンク元を候補にする。
//! - 大文字・小文字は区別しない（`VaultPath` のキーで比べる）。

use crate::ipc::commands::LinkResolution;
use crate::ipc::types::{LinkKind, VaultPath};
use crate::vault::{check_relative, is_obsidian};

/// リンク先の問い合わせ（ファイルの一覧によらない部分）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkQuery {
    /// 同じノートの中（`[[#見出し]]`・`[x](#見出し)`）
    SameNote,
    /// Vault 全体からファイル名で探す。0 件なら最上位に `Wanted::md` の名前で作る
    Name(Wanted),
    /// このパス（Vault の最上位から）で探す。0 件なら `Wanted::md` のパスに作る
    Path(Wanted),
    /// 解決しない（エンコードされた区切り・パス検証を通らない）。候補も作成先も無い
    Unresolvable,
}

/// 探す名前（パス）。まず `md` で探し、無ければ `raw` で探す
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wanted {
    /// `.md` で終わる名前（リンク先が `.md` で終わらなければ `.md` を付けたもの）。作成先にもなる
    pub md: String,
    /// リンク先が `.md` で終わらないときの、そのままの名前（添付ファイル用）。
    /// `.md` で終わるとき・そのままではパス検証を通らないときは None
    pub raw: Option<String>,
}

impl Wanted {
    /// 探す順の名前
    fn names(&self) -> impl Iterator<Item = &String> {
        std::iter::once(&self.md).chain(self.raw.as_ref())
    }
}

/// 問い合わせの比較用のキー（大文字・小文字を揃えたもの）。索引の逆引きのキーに使う
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum QueryKey {
    Name(String),
    Path(String),
}

impl LinkQuery {
    /// 逆引き用のキー（解決先になりうるファイルそれぞれ）。ファイルを指さない問い合わせ（同じノート・解決しない）は空
    pub fn keys(&self) -> Vec<QueryKey> {
        match self {
            LinkQuery::Name(w) => w.names().map(|n| QueryKey::Name(key(n))).collect(),
            LinkQuery::Path(w) => w.names().map(|n| QueryKey::Path(key(n))).collect(),
            LinkQuery::SameNote | LinkQuery::Unresolvable => Vec::new(),
        }
    }
}

/// リンクの文字列を分けた結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedTarget {
    pub query: LinkQuery,
    /// `#` 以降（Markdown はデコード済み）。`#` が無ければ None
    pub heading: Option<String>,
}

/// その時点のファイルの一覧（索引が持つ）
pub trait FileLookup {
    /// ファイル名（キー）が一致するファイル（ノートと添付。フォルダは含まない）
    fn files_named(&self, name_key: &str) -> Vec<VaultPath>;
    /// パス（キー）が一致するファイル
    fn file_at(&self, path_key: &str) -> Option<VaultPath>;
}

/// 比較用のキー（1 文字ずつ Unicode の小文字にする。`VaultPath::key` と同じ規則）
pub fn key(s: &str) -> String {
    s.chars().flat_map(char::to_lowercase).collect()
}

/// パスの最後の要素（ファイル名）
pub fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// パスの親フォルダ（最上位なら空文字列）
pub fn parent_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// `resolve_link` の本体：リンクを分けて、ファイルの一覧に当てはめる
pub fn resolve_link(
    target: &str,
    kind: LinkKind,
    source: &VaultPath,
    files: &dyn FileLookup,
) -> LinkResolution {
    let parsed = parse_target(target, kind, source);
    let (candidates, create_path) = resolve_query(&parsed.query, source, files);
    LinkResolution {
        candidates,
        heading: parsed.heading,
        create_path,
    }
}

/// 問い合わせを当てはめ、候補と（0 件のときの）作成先を返す
pub fn resolve_query(
    query: &LinkQuery,
    source: &VaultPath,
    files: &dyn FileLookup,
) -> (Vec<VaultPath>, Option<VaultPath>) {
    let (wanted, by_name) = match query {
        // 同じノートの中：リンク元にも共通のパス検証をかける（Vault の外・`.obsidian` などを候補にしない）
        LinkQuery::SameNote if is_valid_link_path(&source.0) => {
            return (vec![source.clone()], None)
        }
        LinkQuery::SameNote => return (Vec::new(), None),
        LinkQuery::Unresolvable => return (Vec::new(), None),
        LinkQuery::Name(w) => (w, true),
        LinkQuery::Path(w) => (w, false),
    };
    for name in wanted.names() {
        let mut found: Vec<VaultPath> = if by_name {
            files.files_named(&key(name))
        } else {
            files.file_at(&key(name)).into_iter().collect()
        };
        if !found.is_empty() {
            // 並びはモック（JavaScript の既定の sort：UTF-16 の単位の順）と同じにする
            found.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            return (found, None);
        }
    }
    (Vec::new(), Some(VaultPath(wanted.md.clone())))
}

/// リンクの文字列（表示名を除く。`#見出し` を含んでよい。Markdown はエンコードのままでよい）を分ける
pub fn parse_target(target: &str, kind: LinkKind, source: &VaultPath) -> ParsedTarget {
    let (name, heading) = match target.split_once('#') {
        Some((name, heading)) => (name, Some(heading)),
        None => (target, None),
    };
    let heading = heading.map(|h| match kind {
        LinkKind::Wiki => h.to_string(),
        LinkKind::Markdown => decode_component(h),
    });
    ParsedTarget {
        query: query_for(name, kind, source),
        heading,
    }
}

/// 見出しを除いたリンク先（Markdown はエンコードのまま）から問い合わせを作る
pub fn query_for(name: &str, kind: LinkKind, source: &VaultPath) -> LinkQuery {
    if name.is_empty() {
        return LinkQuery::SameNote;
    }
    if kind == LinkKind::Markdown && has_encoded_separator(name) {
        return LinkQuery::Unresolvable;
    }
    let by_name = !name.contains('/');
    let wanted = if by_name {
        let file_name = match kind {
            LinkKind::Wiki => name.to_string(),
            LinkKind::Markdown => decode_component(name),
        };
        if file_name == "." || file_name == ".." {
            return LinkQuery::Unresolvable;
        }
        file_name
    } else {
        let resolved = match kind {
            LinkKind::Markdown => match resolve_relative(parent_of(&source.0), name) {
                Some(resolved) => resolved,
                None => return LinkQuery::Unresolvable,
            },
            LinkKind::Wiki => name.trim_start_matches('/').to_string(),
        };
        if resolved.is_empty() {
            return LinkQuery::Unresolvable;
        }
        resolved
    };
    let Some(wanted) = wanted_names(wanted) else {
        return LinkQuery::Unresolvable;
    };
    if by_name {
        LinkQuery::Name(wanted)
    } else {
        LinkQuery::Path(wanted)
    }
}

/// エンコードされた区切り（`%2F`・`%5C`。大文字・小文字を問わない）を含むか
fn has_encoded_separator(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    lower.contains("%2f") || lower.contains("%5c")
}

/// 探す名前を決める。`.md` で終わらなければ `.md` を付けた名前を先に、そのままの名前を後に探す。
/// `.md` を付けた名前（作成先）がパス検証を通らなければ None（解決しない）。
/// そのままの名前は、パス検証を通るときだけ探す
fn wanted_names(path: String) -> Option<Wanted> {
    if ends_with_md(&path) {
        return is_valid_link_path(&path).then_some(Wanted {
            md: path,
            raw: None,
        });
    }
    let md = format!("{path}.md");
    if !is_valid_link_path(&md) {
        return None;
    }
    Some(Wanted {
        md,
        raw: is_valid_link_path(&path).then_some(path),
    })
}

/// `.md`（大文字・小文字を問わない）で終わるか
pub fn ends_with_md(path: &str) -> bool {
    path.len() >= 3
        && path
            .get(path.len() - 3..)
            .is_some_and(|ext| ext.eq_ignore_ascii_case(".md"))
}

/// リンク元のフォルダ `source_dir` からの相対パス（エンコードされたまま）を Vault からのパスにする。
/// `/` で区切ってから区切りごとにデコードし、空と `.` を除き、`..` で 1 つ上がる。最上位より上に出れば None
pub fn resolve_relative(source_dir: &str, relative: &str) -> Option<String> {
    let mut parts: Vec<String> = source_dir
        .split('/')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect();
    for raw in relative.split('/') {
        let segment = decode_component(raw);
        match segment.as_str() {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            _ => parts.push(segment),
        }
    }
    Some(parts.join("/"))
}

/// 求めたパスが共通のパス検証（設計書 6.2 の字面の部分）を通るか。モックの `checkPath` と同じ結果になる。
/// 空・絶対パス・ドライブ指定・空や `.`・`..` の要素・`\`・`.obsidian`・ファイル名として使えない名前を拒否する
pub fn is_valid_link_path(path: &str) -> bool {
    if path.is_empty() || path.starts_with('/') || path.contains('\\') {
        return false;
    }
    let mut chars = path.chars();
    if let (Some(drive), Some(':')) = (chars.next(), chars.next()) {
        if drive.is_ascii_alphabetic() {
            return false;
        }
    }
    let segments_ok = path
        .split('/')
        .all(|s| !matches!(s, "" | "." | "..") && !is_obsidian(s));
    // 名前の検証（禁止文字・予約名・末尾の `.`・空白・長さ）は A1 の規則に任せる
    segments_ok && check_relative(path).is_ok()
}

/// `%XX` をデコードする（JavaScript の `decodeURIComponent` 相当）。
/// `%` の後に 16 進 2 桁が無い、または結果が UTF-8 として正しくないときは、元の文字列のまま返す
pub fn decode_component(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = |b: Option<&u8>| b.and_then(|b| (*b as char).to_digit(16));
            match (hex(bytes.get(i + 1)), hex(bytes.get(i + 2))) {
                (Some(h), Some(l)) => {
                    // 16 進 2 桁なので 255 を超えない
                    out.push(u8::try_from(h * 16 + l).unwrap_or(0));
                    i += 3;
                }
                _ => return s.to_string(),
            }
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

#[cfg(test)]
mod tests;
