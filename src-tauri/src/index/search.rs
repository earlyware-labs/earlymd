//! 全文検索（実装計画 B3、設計書 11.5、IPC 契約 5 章 `search`）
//!
//! # 規則（契約のとおり。画面のモック `src/lib/ipc/mock/text.ts` と同じ結果を返す）
//!
//! 1. 本文と検索語は同じ手順で正規化する。検索語は正規化してから空白で語に分ける。
//! 2. 文字列を「正規化の単位」に分ける。コードポイント c の前を境界にするのは、d ＝ NFKD(c) の最初の文字の
//!    正準結合クラスが 0 で、かつ d が前の文字と合成されうる文字（NFKC_Quick_Check が Maybe）でないときだけ。
//! 3. 単位ごとに NFKC をかけ、1 コードポイントずつ小文字にしてつなぐ（[`char::to_lowercase`]）。
//!    契約の保証により、これは「文字列全体の NFKC を 1 文字ずつ小文字にしたもの」と一致する。
//! 4. ノートはすべての語を含めば一致（AND）。一致した範囲は単位の境界まで広げて原文に戻す（空にならない）。
//!
//! # 速さとロック
//!
//! - 索引の読み取りロックは、本文を写し取る間だけ持つ（[`Indexes::search`]）。検索はロックの外で行う。
//! - ノートの絞り込みは、本文全体に NFKC をかけて小文字にしたもの（規則 3 の保証により単位ごとの結果と同じ）で
//!   行い、スレッドに分けて並列に調べる。単位と原文の対応（規則 2〜4）は、上限 `maxNotes` までの
//!   返すノートの、語を含む行だけで求める。
//!
//! # モックと合わせたこと
//!
//! - 行は CRLF・LF・単独 CR をどれも 1 つの改行と数える（契約 3.3）。フロントマターも本文として検索する。
//! - 検索語を分ける空白は JavaScript の `\s` と同じ文字（[`is_query_space`]）。
//! - 1 行の `matched` は、語ごとに、行の左から重ならないように探した順に並べる（同じ語を 2 回書けば 2 回入る）。
//! - `unsaved` は索引にあるノートの本文だけを置き換える（索引に無いパスは使わない）。同じパスが複数あれば後のもの。
//! - 並び順はパスの順（契約 3.1 のキーの順）。既定の上限は [`DEFAULT_MAX_NOTES`]。

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::OnceLock;

use icu_normalizer::properties::CanonicalCombiningClassMapBorrowed;
use icu_normalizer::{ComposingNormalizerBorrowed, DecomposingNormalizerBorrowed};

use super::{Index, Indexes};
use crate::ipc::commands::{SearchArgs, SearchLineMatch, SearchNoteHit, SearchResult};
use crate::ipc::error::PathViolation;
use crate::ipc::types::{LineRef, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{check_relative, Vault};

/// `maxNotes` が null のときに返すノートの最大数（モックと同じ）
pub const DEFAULT_MAX_NOTES: usize = 200;

// ───────────── 正規化 ─────────────

/// 境界の表を持つ範囲（正準合成を持つ文字はすべてこの中にある）
const TABLE_LIMIT: u32 = 0x2_0000;

/// 前の文字と合成されうる文字と、各文字の前が単位の境界になるかの表（初めて使うときに 1 回だけ作る）
struct BoundaryTable {
    /// `combines_backward[cp]`：cp が前の文字と合成されうる（NFKC_Quick_Check が Maybe）
    combines_backward: Vec<bool>,
    /// `boundary_before[cp]`：cp の前が単位の境界になる
    boundary_before: Vec<bool>,
}

fn table() -> &'static BoundaryTable {
    static TABLE: OnceLock<BoundaryTable> = OnceLock::new();
    TABLE.get_or_init(build_table)
}

fn build_table() -> BoundaryTable {
    let nfd = DecomposingNormalizerBorrowed::new_nfd();
    let nfc = ComposingNormalizerBorrowed::new_nfc();
    let size = TABLE_LIMIT as usize;
    // 一次合成文字 X（NFC(X) = X で、正準分解を持つ）の正準分解の最後の文字が、前の文字と合成されうる文字
    // （モックの combinesBackward と同じ求め方）
    let mut combines_backward = vec![false; size];
    let mut buf = [0u8; 4];
    for cp in 0..TABLE_LIMIT {
        let Some(x) = char::from_u32(cp) else {
            continue;
        };
        let s: &str = x.encode_utf8(&mut buf);
        let decomposed = nfd.normalize(s);
        if decomposed != s && nfc.normalize(s) == s {
            if let Some(last) = decomposed.chars().next_back() {
                if let Some(slot) = combines_backward.get_mut(last as usize) {
                    *slot = true;
                }
            }
        }
    }
    let mut table = BoundaryTable {
        combines_backward,
        boundary_before: Vec::new(),
    };
    let mut boundary_before = vec![false; size];
    for cp in 0..TABLE_LIMIT {
        if let (Some(c), Some(slot)) = (char::from_u32(cp), boundary_before.get_mut(cp as usize)) {
            *slot = compute_boundary_before(&table, c);
        }
    }
    table.boundary_before = boundary_before;
    table
}

/// 規則 2 の判定（表を使わずに求める）
fn compute_boundary_before(table: &BoundaryTable, c: char) -> bool {
    let nfkd = DecomposingNormalizerBorrowed::new_nfkd();
    let ccc = CanonicalCombiningClassMapBorrowed::new();
    let mut buf = [0u8; 4];
    let decomposed = nfkd.normalize(c.encode_utf8(&mut buf));
    let d = decomposed.chars().next().unwrap_or(c);
    let maybe = table
        .combines_backward
        .get(d as usize)
        .copied()
        .unwrap_or(false);
    ccc.get_u8(d) == 0 && !maybe
}

/// コードポイント c の前が正規化の単位の境界になるか（規則 2）
pub fn is_boundary_before(c: char) -> bool {
    if c.is_ascii() {
        return true;
    }
    let table = table();
    match table.boundary_before.get(c as usize) {
        Some(b) => *b,
        None => compute_boundary_before(table, c),
    }
}

/// 1 コードポイントずつ小文字にして `out` に足す（前後の文字によらない）
fn push_lower(src: &str, out: &mut String) {
    if src.is_ascii() {
        let start = out.len();
        out.push_str(src);
        if let Some(tail) = out.get_mut(start..) {
            tail.make_ascii_lowercase();
        }
        return;
    }
    for c in src.chars() {
        if c.is_ascii() {
            out.push(c.to_ascii_lowercase());
        } else {
            out.extend(c.to_lowercase());
        }
    }
}

/// 文字列全体に NFKC をかけ、1 コードポイントずつ小文字にしたもの（`out` に入れ直す）。
/// 規則 3 の保証により、単位ごとに正規化してつないだもの（[`normalize_for_search`]）と同じ
fn normalize_whole_into(text: &str, out: &mut String) {
    out.clear();
    let nfkc = ComposingNormalizerBorrowed::new_nfkc();
    let normalized: Cow<'_, str> = nfkc.normalize(text);
    push_lower(&normalized, out);
}

/// 文字列全体に NFKC をかけ、1 コードポイントずつ小文字にしたもの
pub fn normalize_whole(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    normalize_whole_into(text, &mut out);
    out
}

/// 正規化した文字列と、その各バイトが来た単位の原文での範囲（バイト位置）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Normalized {
    pub normalized: String,
    /// 正規化後の各バイトが来た単位の、原文での始まり
    pub starts: Vec<usize>,
    /// 同じく終わり（含まない）
    pub ends: Vec<usize>,
}

/// 文字列を正規化の単位に分ける（原文でのバイト範囲）
pub fn search_units(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut units = Vec::new();
    let mut start = 0;
    for (pos, c) in text.char_indices() {
        if pos > 0 && is_boundary_before(c) {
            units.push(start..pos);
            start = pos;
        }
    }
    if !text.is_empty() {
        units.push(start..text.len());
    }
    units
}

/// 本文・検索語の共通の正規化（規則 1〜3）。正規化後の各バイトに単位の原文での範囲を対応させる
pub fn normalize_for_search(text: &str) -> Normalized {
    let nfkc = ComposingNormalizerBorrowed::new_nfkc();
    let mut out = Normalized {
        normalized: String::with_capacity(text.len()),
        starts: Vec::with_capacity(text.len()),
        ends: Vec::with_capacity(text.len()),
    };
    for unit in search_units(text) {
        let piece = text.get(unit.clone()).unwrap_or_default();
        let before = out.normalized.len();
        push_lower(&nfkc.normalize(piece), &mut out.normalized);
        let added = out.normalized.len() - before;
        out.starts.extend(std::iter::repeat_n(unit.start, added));
        out.ends.extend(std::iter::repeat_n(unit.end, added));
    }
    out
}

/// JavaScript の正規表現の `\s` と同じ空白か（モックの `split(/\s+/)` と同じ区切り。
/// Rust の [`char::is_whitespace`] と違い、U+FEFF を含み U+0085 を含まない）
pub fn is_query_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// 検索語を正規化して空白で語に分ける（全角の空白も NFKC で半角になる）
pub fn search_terms(query: &str) -> Vec<String> {
    normalize_whole(query)
        .split(is_query_space)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .collect()
}

/// 行の中で語が一致した部分の原文の文字列（規則 4。空文字列は返さない）
pub fn matched_substrings(line: &str, terms: &[String]) -> Vec<String> {
    let n = normalize_for_search(line);
    let mut out = Vec::new();
    for term in terms {
        if term.is_empty() {
            continue;
        }
        let mut from = 0;
        while let Some(found) = n.normalized.get(from..).and_then(|s| s.find(term.as_str())) {
            let at = from + found;
            let last = at + term.len() - 1;
            if let (Some(&s), Some(&e)) = (n.starts.get(at), n.ends.get(last)) {
                if let Some(piece) = line.get(s..e) {
                    if !piece.is_empty() {
                        out.push(piece.to_string());
                    }
                }
            }
            from = at + term.len();
        }
    }
    out
}

/// 行に分ける。改行は CRLF・LF・単独 CR をどれも 1 つと数える（契約 3.3）
pub fn split_lines(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\r' | b'\n' => {
                lines.push(text.get(start..i).unwrap_or_default());
                i += if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = i;
            }
            _ => i += 1,
        }
    }
    lines.push(text.get(start..).unwrap_or_default());
    lines
}

// ───────────── 検索 ─────────────

/// ノート 1 件の一致する行（ノートが一致すると分かった後に呼ぶ）
fn note_matches(text: &str, terms: &[String]) -> Vec<SearchLineMatch> {
    let lines = split_lines(text);
    let mut buf = String::new();
    let mut out = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        // 先に行全体の正規化で語を含むか調べ、含む行だけ単位との対応を求める
        normalize_whole_into(line, &mut buf);
        if !terms.iter().any(|t| buf.contains(t.as_str())) {
            continue;
        }
        let matched = matched_substrings(line, terms);
        if matched.is_empty() {
            continue;
        }
        out.push(SearchLineMatch {
            at: LineRef {
                line: u32::try_from(i + 1).unwrap_or(u32::MAX),
                line_text: (*line).to_string(),
            },
            matched,
            before: i
                .checked_sub(1)
                .and_then(|j| lines.get(j))
                .map(|s| (*s).to_string()),
            after: lines.get(i + 1).map(|s| (*s).to_string()),
        });
    }
    out
}

/// 全文がすべての語を含むか
fn contains_all(text: &str, terms: &[String], buf: &mut String) -> bool {
    normalize_whole_into(text, buf);
    terms.iter().all(|t| buf.contains(t.as_str()))
}

/// 一致するノートの添字（並列に調べる）
fn matching_notes(notes: &[(VaultPath, String)], terms: &[String]) -> Vec<usize> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .clamp(1, 16);
    if threads == 1 || notes.len() < 64 {
        let mut buf = String::new();
        return (0..notes.len())
            .filter(|&i| {
                notes
                    .get(i)
                    .is_some_and(|(_, t)| contains_all(t, terms, &mut buf))
            })
            .collect();
    }
    let chunk = notes.len().div_ceil(threads);
    std::thread::scope(|scope| {
        let handles: Vec<_> = notes
            .chunks(chunk)
            .enumerate()
            .map(|(k, part)| {
                scope.spawn(move || {
                    let mut buf = String::new();
                    part.iter()
                        .enumerate()
                        .filter(|(_, (_, t))| contains_all(t, terms, &mut buf))
                        .map(|(i, _)| k * chunk + i)
                        .collect::<Vec<usize>>()
                })
            })
            .collect();
        let mut out = Vec::new();
        for (k, h) in handles.into_iter().enumerate() {
            match h.join() {
                Ok(found) => out.extend(found),
                // 起きないはずだが、そのときはその部分を 1 つのスレッドで調べ直す
                Err(_) => {
                    let mut buf = String::new();
                    let begin = k * chunk;
                    let end = (begin + chunk).min(notes.len());
                    out.extend((begin..end).filter(|&i| {
                        notes
                            .get(i)
                            .is_some_and(|(_, t)| contains_all(t, terms, &mut buf))
                    }));
                }
            }
        }
        out
    })
}

/// 写し取ったノート（パスと検索する本文）を検索する（ロックの外で呼ぶ）
pub fn search_notes(
    notes: &[(VaultPath, String)],
    query: &str,
    max_notes: Option<u32>,
) -> SearchResult {
    let terms = search_terms(query);
    if terms.is_empty() {
        return SearchResult {
            notes: Vec::new(),
            truncated: false,
        };
    }
    #[cfg(test)]
    tests::run_search_hook();
    let mut hits = matching_notes(notes, &terms);
    hits.sort_by(|&a, &b| {
        let pa = notes.get(a).map(|n| &n.0);
        let pb = notes.get(b).map(|n| &n.0);
        pa.cmp(&pb)
    });
    let limit = max_notes.map_or(DEFAULT_MAX_NOTES, |m| m as usize);
    let truncated = hits.len() > limit;
    let notes = hits
        .into_iter()
        .take(limit)
        .filter_map(|i| notes.get(i))
        .map(|(path, text)| SearchNoteHit {
            path: path.clone(),
            matches: note_matches(text, &terms),
        })
        .collect();
    SearchResult { notes, truncated }
}

/// 索引のノートの本文を写し取る。`unsaved` にあるノートは、索引の内容の代わりにそれを使う
pub fn snapshot(
    index: &Index,
    unsaved: Vec<crate::ipc::types::UnsavedNote>,
) -> Vec<(VaultPath, String)> {
    let mut unsaved: HashMap<VaultPath, String> =
        unsaved.into_iter().map(|u| (u.path, u.text)).collect();
    index
        .notes()
        .map(|note| {
            let text = unsaved
                .remove(&note.path)
                .unwrap_or_else(|| note.text.clone());
            (note.path.clone(), text)
        })
        .collect()
}

/// `unsaved` の各パスに共通のパス検証（字面。契約 3.1、設計書 6.2）を通し、正規化したパスにする。
/// 違反は `invalidPath`（最上位そのもの＝空のパスは `vaultRoot`）。検索はこのパスでファイルを開かず、
/// 索引のキーと照合するだけなので、ファイルシステムを見る検証（リンクの包含）は要らない
pub fn validate_unsaved(
    unsaved: Vec<crate::ipc::types::UnsavedNote>,
) -> Result<Vec<crate::ipc::types::UnsavedNote>, IpcError> {
    unsaved
        .into_iter()
        .map(|u| {
            let reject = |violation| IpcError::InvalidPath {
                path: u.path.0.clone(),
                violation,
            };
            let parts = check_relative(&u.path.0).map_err(reject)?;
            if parts.is_empty() {
                return Err(reject(PathViolation::VaultRoot));
            }
            Ok(crate::ipc::types::UnsavedNote {
                path: VaultPath(parts.join("/")),
                text: u.text,
            })
        })
        .collect()
}

impl Indexes {
    /// `search` の本体。`unsaved` のパスを検証し（違反は検索語が空でも `invalidPath`）、
    /// 読み取りロックは本文を写し取る間だけ持ち、検索はロックの外で行う。
    /// 作成中・別の Vault の索引なら `indexNotReady`
    pub fn search(&self, vault: &Vault, args: SearchArgs) -> Result<SearchResult, IpcError> {
        let SearchArgs {
            query,
            unsaved,
            max_notes,
        } = args;
        let unsaved = validate_unsaved(unsaved)?;
        // 空の検索語でも、作成中なら indexNotReady を返す（モックと同じ）
        if search_terms(&query).is_empty() {
            return self.read(vault, |_| SearchResult {
                notes: Vec::new(),
                truncated: false,
            });
        }
        let notes = self.read(vault, |index| snapshot(index, unsaved))?;
        Ok(search_notes(&notes, &query, max_notes))
    }
}

/// `search`（画面の処理を止めないよう別のスレッドで行う）
#[tauri::command]
pub async fn search(
    args: SearchArgs,
    current: tauri::State<'_, crate::vault::CurrentVault>,
    indexes: tauri::State<'_, Indexes>,
) -> Result<SearchResult, IpcError> {
    let vault = current.get()?;
    let indexes = indexes.inner().clone();
    crate::fs_ops::blocking(move || indexes.search(&vault, args)).await
}

#[cfg(test)]
mod tests;
