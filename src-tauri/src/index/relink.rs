//! 名前変更・移動時のリンクの書き換えの計画（実装計画 A6、設計書 11.4 の 4、IPC 契約 `rename_entry`・`update_links`）
//!
//! 索引から「どのノートのどこを、どう書き換えるか」を決める（ディスクには触れない）。書き換えて保存するのは
//! `fs_ops::relink`。
//!
//! # 書き換える対象
//!
//! - **変更対象に今一意に解決するリンク**（A5 の `preview_rename` が数えるのと同じ。解決の規則は
//!   `resolve_link`・バックリンクと同じで、候補がちょうど 1 件で、それが変更対象（フォルダなら配下のファイル）のもの）。
//! - **移動したノートの中の、移動で切れる相対パスの Markdown リンク**（`/` を含む `[x](../a.md)` のように、
//!   リンク元のフォルダからの相対で探すもの。移動したノートから、移動していないファイルを指すもの）。
//! - ほかのノートの移動で解決が変わるもの（同名の候補が増える・減る）は書き換えない（次版）。
//! - 移動の後もそのままで同じ先を指すリンク（フォルダを移しても `[[名前]]`、フォルダの中どうしの相対パス、
//!   など。移動後の一覧で解決し直して確かめる）は書き換えない（大文字・小文字だけの名前変更では、綴りを
//!   新しい名前に合わせる）。書き換えるリンクが 1 つも無いノートは、結果のどの一覧にも入れない。
//!
//! # 書き方を保つ
//!
//! リンクの行き先の部分（[`parse::Link::target_range`]）だけを置き換え、見出し（`#...`）・別名（`|...`）・埋め込みの
//! `!`・表示文・参照形式の定義の書き方は変えない。
//!
//! - Wiki リンク：ファイル名だけ（`[[b]]`）なら新しいファイル名だけ、パス付き（`[[f/b]]`・`[[/b]]`）なら最上位からの
//!   新しいパス（最上位のノートは `/名前`）。`.md` を書いていなければ書かない。ファイル名だけでは一意に指せなくなる
//!   （移動先に同名のファイルがある）ときは、最上位からのパスにする（E7 の補完と同じ）。
//! - Markdown リンク：ファイル名だけ（`[x](b.md)`）なら新しいファイル名だけ、パス付きならリンク元（移動後）のフォルダ
//!   からの新しい相対パス（同じフォルダでも `./` を付ける。元が `./` で始まっていれば、上へ戻らない限り付ける）。
//!   区切りごとに、Markdown のリンク先で意味を持つ文字（`%`・`#`・空白・括弧など。E7 の `encodeLinkSegment` と同じ）を
//!   `%XX` にする。元が日本語などを `%XX` で書いていれば（リンク先が ASCII だけで、解いた名前が ASCII でない）、
//!   ASCII でない文字も `%XX` にする。`<...>` の形なら空白と括弧はそのまま書く。
//! - Wiki リンクで表せない名前（`#`・`|`・`[`・`]` を含む、区切りの前後に空白がある）になる、または Wiki リンクでは
//!   一意に指せないときは、E7 の補完と同じく Markdown リンク（リンク元のフォルダからの相対パスを区切りごとに
//!   エンコードしたもの）に変える。表示文は別名、無ければ新しい名前（拡張子を除く）、見出しは `#` の後ろに残す。
//! - 書き換えた文字列は、移動後のファイルの一覧で解決し直して、ちょうど行き先 1 件に解決することを確かめる。
//!   どの書き方でも確かめられなければ、そのノートは書き換えず `failed` として返す。
//!
//! # 開いているノート（IPC 契約 3.5）
//!
//! 画面が渡した `openNotes`（`rename_entry` では移動前のパス、`update_links` では今の（移動後の）パス）は、
//! ファイルを書き換えず、画面がエディタの編集として当てはめる [`LinkEdit`] を返す。未保存の本文（`unsavedText`）が
//! あればその本文で、無ければ索引の本文で探し、行番号もその本文での位置。編集は書き換えのある**行ごとに 1 件**で、
//! `original` はその行全体、`replacement` は同じ行のリンクをすべて書き換えた後の行（リンクの文字列だけだと、
//! 同じ行のインラインコードなどにある同じ文字列と区別できないため）。複数行にまたがるリンクの書き換え（Wiki リンクを
//! Markdown リンクに変える場合など）は 1 行の中の編集で表せないので、そのリンクと、それが触れる行は書き換えず、
//! そのノートを理由つきで `notUpdated`（`failed`）に入れる（ほかの行の編集は返す。閉じてから「もう一度試す」と、
//! ディスクの書き換えで直せる）。閉じているノートはバイトの範囲で書き換えるので、この制限は無い。
//!
//! # 移動の前と後
//!
//! - `rename_entry`（[`Stage::BeforeMove`]）：移動の**前**の索引で集める（移動の前の解決で、変更対象を指していた
//!   リンクを探す）。移動後のファイルの一覧は、索引の一覧を移動に合わせて読み替えたもの（[`Relocated`]）で表す。
//! - `update_links`（[`Stage::AfterMove`]。「もう一度試す」）：移動は済んでいるので、今の索引を移動後の一覧とし、
//!   移動前の一覧は今の一覧を逆に読み替えて作る。対象は渡されたノートだけ。`notes`・`openNotes` は今の（移動後の）
//!   パスとして扱い、移動前のパスからの読み替えはしない（移動元に新しく作られた別のノートと取り違えないため）。
//!
//! どちらも、索引の状態の確かめ（作成中は `indexNotReady`、再走査中・未解決の更新が残っている間は `rescanning`）と
//! 集める処理を、同じ読み取りのロックの中で行う。

use std::collections::{BTreeMap, HashMap};
use std::ops::Range;

use super::{link_query, parse, resolve, Index, Indexes, LineTable, NoteIndex, Slot, SlotState};
use crate::ipc::commands::{LinkEdit, LinkUpdateIssue, LinkUpdateSkipReason, OpenNoteEdits};
use crate::ipc::types::{Fingerprint, LineRef, LinkKind, OpenNote, VaultPath};
use crate::ipc::IpcError;
use crate::vault::Vault;

use resolve::{FileLookup, LinkQuery};

// ───────────── 移動の読み替え ─────────────

/// 名前変更・移動（どちらも Vault からの相対パス。移動元は実体の綴り、移動先は `rename_entry` が使う綴り）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Relocation {
    pub from: VaultPath,
    pub to: VaultPath,
}

impl Relocation {
    /// 移動元の配下（それ自身を含む）のパスを、移動後のパスにする。配下でなければ None
    pub fn forward(&self, path: &VaultPath) -> Option<VaultPath> {
        relocate(path, &self.from, &self.to)
    }

    /// 移動先の配下（それ自身を含む）のパスを、移動前のパスにする。配下でなければ None
    pub fn backward(&self, path: &VaultPath) -> Option<VaultPath> {
        relocate(path, &self.to, &self.from)
    }
}

/// `path` が `prefix` そのものか、その配下か（大文字・小文字を区別しない）
fn is_under(path: &VaultPath, prefix: &VaultPath) -> bool {
    let k = path.key();
    let base = prefix.key();
    k == base || (k.len() > base.len() && k.starts_with(&base) && k[base.len()..].starts_with('/'))
}

/// `from` の配下のパスを `to` の配下に移す。配下でなければ None
fn relocate(path: &VaultPath, from: &VaultPath, to: &VaultPath) -> Option<VaultPath> {
    if !is_under(path, from) {
        return None;
    }
    // 小文字にしても `/` の数は変わらないので、区切りの数で残りの部分（元の綴り）を取り出せる
    let depth = from.0.split('/').count();
    let rest: Vec<&str> = path.0.split('/').skip(depth).collect();
    Some(if rest.is_empty() {
        to.clone()
    } else {
        VaultPath(format!("{}/{}", to.0, rest.join("/")))
    })
}

/// 索引のファイルの一覧を、`from` の配下が `to` の配下へ移ったものとして読み替えた一覧。
/// `to` の配下に元からあるファイルは見えなくする（大文字・小文字だけの変更なら読み替えは綴りだけ）
pub(crate) struct Relocated<'a> {
    base: &'a dyn FileLookup,
    from: &'a VaultPath,
    to: &'a VaultPath,
}

impl Relocated<'_> {
    fn hides_destination(&self) -> bool {
        self.from.key() != self.to.key()
    }
}

impl FileLookup for Relocated<'_> {
    fn files_named(&self, name_key: &str) -> Vec<VaultPath> {
        let hide = self.hides_destination();
        let mut found: Vec<VaultPath> = self
            .base
            .files_named(name_key)
            .into_iter()
            .filter(|p| !(hide && is_under(p, self.to)))
            .map(|p| relocate(&p, self.from, self.to).unwrap_or(p))
            // 名前が変わったファイル（ファイルの名前変更）は、元の名前では見つからない
            .filter(|p| resolve::key(resolve::base_name(&p.0)) == name_key)
            .collect();
        // ファイルの名前変更：新しい名前で見つかる
        if resolve::key(resolve::base_name(&self.to.0)) == name_key
            && self.base.file_at(&self.from.key()).is_some()
            && !found.contains(self.to)
        {
            found.push(self.to.clone());
        }
        found
    }

    fn file_at(&self, path_key: &str) -> Option<VaultPath> {
        let path = VaultPath(path_key.to_string());
        if let Some(before) = relocate(&path, self.to, self.from) {
            return self
                .base
                .file_at(&before.key())
                .map(|f| relocate(&f, self.from, self.to).unwrap_or(f));
        }
        if self.hides_destination() && is_under(&path, self.from) {
            return None;
        }
        self.base.file_at(path_key)
    }
}

/// 問い合わせの解決先。候補がちょうど 1 件のときだけ（バックリンク・`preview_rename` と同じ数え方）
fn unique(query: &LinkQuery, source: &VaultPath, files: &dyn FileLookup) -> Option<VaultPath> {
    match query {
        LinkQuery::SameNote | LinkQuery::Unresolvable => None,
        _ => {
            let (mut candidates, _) = resolve::resolve_query(query, source, files);
            (candidates.len() == 1).then(|| candidates.remove(0))
        }
    }
}

// ───────────── リンクの文字列 ─────────────

/// 本文の中の置き換え 1 か所（範囲は本文の中のバイト範囲）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextEdit {
    pub range: Range<usize>,
    pub replacement: String,
}

/// 置き換えを本文に当てはめる（`edits` は開始位置の順で重ならないこと）。範囲が本文に合わなければ None
pub fn apply_edits(text: &str, edits: &[TextEdit]) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut pos = 0;
    for edit in edits {
        if edit.range.start < pos {
            return None;
        }
        out.push_str(text.get(pos..edit.range.start)?);
        text.get(edit.range.clone())?;
        out.push_str(&edit.replacement);
        pos = edit.range.end;
    }
    out.push_str(text.get(pos..)?);
    Some(out)
}

/// Markdown のリンク先のエンコードの書き方
#[derive(Debug, Clone, Copy, Default)]
struct Style {
    /// `<...>` の形（空白と括弧をそのまま書ける）
    angle: bool,
    /// ASCII でない文字も `%XX` にする
    non_ascii: bool,
}

/// Markdown のリンク先の区切り 1 つをエンコードする（E7 の `encodeLinkSegment` と同じ文字。`Style` で加減する）
fn encode_segment(segment: &str, style: Style) -> String {
    let mut out = String::with_capacity(segment.len());
    for c in segment.chars() {
        let special = match c {
            '%' | '#' | '<' | '>' | '[' | ']' | '\\' | '|' | '`' | '&' => true,
            ' ' | '(' | ')' => !style.angle,
            c if c.is_control() => true,
            c => style.non_ascii && !c.is_ascii(),
        };
        if special {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn encode_path(path: &str, style: Style) -> String {
    path.split('/')
        .map(|s| encode_segment(s, style))
        .collect::<Vec<_>>()
        .join("/")
}

/// Markdown のリンクの表示文のうち、記法になる文字をエスケープする（E7 の `escapeLinkText` と同じ）。
/// `|` は表の中で列の区切りにならないよう `\|` にする（表の外でも `|` と表示される。TB1、設計書 9.3.1 の 5）
fn escape_link_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(
            c,
            '\\' | '[' | ']' | '*' | '_' | '`' | '<' | '>' | '&' | '|'
        ) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Wiki リンクの中にそのまま書けるか（E7 の `wikiSafe` と同じ）
fn wiki_safe(target: &str) -> bool {
    !target.contains(['#', '|', '[', ']']) && target.split('/').all(|s| s == s.trim())
}

/// `keep_md` が false なら末尾の `.md` を除く
fn stem(path: &str, keep_md: bool) -> &str {
    if !keep_md && resolve::ends_with_md(path) {
        &path[..path.len() - 3]
    } else {
        path
    }
}

/// フォルダ `from_folder` から `to` への相対パス（E7 の `relativePath` と同じ）
fn relative_path(from_folder: &str, to: &str) -> String {
    let a: Vec<&str> = if from_folder.is_empty() {
        Vec::new()
    } else {
        from_folder.split('/').collect()
    };
    let b: Vec<&str> = to.split('/').collect();
    let mut i = 0;
    while i < a.len() && i + 1 < b.len() && resolve::key(a[i]) == resolve::key(b[i]) {
        i += 1;
    }
    let mut parts: Vec<&str> = vec![".."; a.len() - i];
    parts.extend_from_slice(&b[i..]);
    parts.join("/")
}

/// 書いた文字列が、移動後の一覧でちょうど `target` に解決するか
fn resolves_to(
    written: &str,
    kind: LinkKind,
    source: &VaultPath,
    target: &VaultPath,
    post: &dyn FileLookup,
) -> bool {
    unique(&resolve::query_for(written, kind, source), source, post).as_ref() == Some(target)
}

/// リンク 1 件を、移動後のリンク元 `source` から移動後の `target` を指すように書き換える
fn rewrite_link(
    text: &str,
    link: &parse::Link,
    source: &VaultPath,
    target: &VaultPath,
    post: &dyn FileLookup,
) -> Result<TextEdit, String> {
    match link.kind {
        parse::LinkKind::Wiki => rewrite_wiki(text, link, source, target, post),
        parse::LinkKind::Markdown => rewrite_markdown(text, link, source, target, post),
    }
}

fn rewrite_wiki(
    text: &str,
    link: &parse::Link,
    source: &VaultPath,
    target: &VaultPath,
    post: &dyn FileLookup,
) -> Result<TextEdit, String> {
    let written = text.get(link.target_range.clone()).unwrap_or_default();
    let full = stem(&target.0, resolve::ends_with_md(written));
    let as_path = |lead: bool| {
        if lead || !full.contains('/') {
            format!("/{full}")
        } else {
            full.to_string()
        }
    };
    let forms = if written.contains('/') {
        vec![as_path(written.starts_with('/'))]
    } else {
        vec![resolve::base_name(full).to_string(), as_path(false)]
    };
    for form in forms {
        if wiki_safe(&form) && resolves_to(&form, LinkKind::Wiki, source, target, post) {
            return Ok(TextEdit {
                range: link.target_range.clone(),
                replacement: form,
            });
        }
    }
    // Wiki リンクで表せない・一意に指せない：Markdown リンクに変える（E7 の補完と同じ）
    let rel = relative_path(resolve::parent_of(&source.0), &target.0);
    let encoded = encode_path(&rel, Style::default());
    let dest = if rel.contains('/') {
        encoded
    } else {
        format!("./{encoded}")
    };
    if !resolves_to(&dest, LinkKind::Markdown, source, target, post) {
        return Err(format!(
            "「{}」を指すリンクを書けない（{}）",
            target.0,
            text.get(link.range.clone()).unwrap_or_default()
        ));
    }
    let display = link
        .alias
        .clone()
        .unwrap_or_else(|| stem(resolve::base_name(&target.0), false).to_string());
    let heading = link
        .subpath
        .as_ref()
        .map(|h| format!("#{}", encode_segment(h, Style::default())))
        .unwrap_or_default();
    let bang = if link.embed { "!" } else { "" };
    Ok(TextEdit {
        range: link.range.clone(),
        replacement: format!("{bang}[{}]({dest}{heading})", escape_link_text(&display)),
    })
}

fn rewrite_markdown(
    text: &str,
    link: &parse::Link,
    source: &VaultPath,
    target: &VaultPath,
    post: &dyn FileLookup,
) -> Result<TextEdit, String> {
    let start = link.target_range.start;
    let style = Style {
        angle: start > 0 && text.as_bytes().get(start - 1) == Some(&b'<'),
        non_ascii: link.dest.is_ascii() && !link.target.is_ascii(),
    };
    let full = stem(&target.0, resolve::ends_with_md(&link.target));
    let rel = relative_path(resolve::parent_of(&source.0), full);
    let encoded = encode_path(&rel, style);
    let relative = if !rel.contains('/') || (link.dest.starts_with("./") && !rel.starts_with("../"))
    {
        format!("./{encoded}")
    } else {
        encoded
    };
    let forms = if link.dest.contains('/') {
        vec![relative]
    } else {
        vec![encode_segment(resolve::base_name(full), style), relative]
    };
    for form in forms {
        if resolves_to(&form, LinkKind::Markdown, source, target, post) {
            return Ok(TextEdit {
                range: link.target_range.clone(),
                replacement: form,
            });
        }
    }
    Err(format!(
        "「{}」を指すリンクを書けない（{}）",
        target.0,
        text.get(link.range.clone()).unwrap_or_default()
    ))
}

// ───────────── ノート 1 件の計画 ─────────────

/// 移動前と移動後のファイルの一覧
struct Views<'a> {
    pre: &'a dyn FileLookup,
    post: &'a dyn FileLookup,
    relocation: &'a Relocation,
}

/// ノート 1 件の書き換えを決める。`links` はリンクと、移動前のリンク元 `pre_source` での問い合わせ。
/// 書き換えが要らなければ空。書けないリンクがあれば Err（理由）
fn plan_note(
    text: &str,
    links: &[(&parse::Link, LinkQuery)],
    pre_source: &VaultPath,
    post_source: &VaultPath,
    views: &Views<'_>,
) -> Result<Vec<TextEdit>, String> {
    let source_moved = pre_source.key() != post_source.key();
    let mut planned: Vec<TextEdit> = Vec::new();
    for (link, query) in links {
        let Some(before) = unique(query, pre_source, views.pre) else {
            continue;
        };
        let target = match views.relocation.forward(&before) {
            Some(after) => after,
            // 移動したノートの中の相対パスの Markdown リンク：リンク元が動いたので相対パスが変わる
            None if source_moved
                && link.kind == parse::LinkKind::Markdown
                && matches!(query, LinkQuery::Path(_)) =>
            {
                before
            }
            None => continue,
        };
        let edit = rewrite_link(text, link, post_source, &target, views.post)?;
        let written = text.get(edit.range.clone()).unwrap_or_default();
        if written == edit.replacement {
            continue;
        }
        // 移動の後もそのままで同じ先を指すリンク（フォルダの中どうしの `sub/../c.md` のような相対パスなど）は、
        // 書き方を変えない。ただし大文字・小文字だけの名前変更では、綴りを新しい名前に合わせる
        let still_resolves = unique(&link_query(link, post_source), post_source, views.post)
            .as_ref()
            == Some(&target);
        if still_resolves && resolve::key(written) != resolve::key(&edit.replacement) {
            continue;
        }
        planned.push(edit);
    }
    // 参照形式で同じ定義を使うリンクは同じ範囲になるので 1 つにする。重なりは書き換えられない
    planned.sort_by_key(|e| (e.range.start, e.range.end));
    planned.dedup_by(|b, a| a == b);
    if planned
        .windows(2)
        .any(|w| w[1].range.start < w[0].range.end)
    {
        return Err("書き換える範囲が重なっている".into());
    }
    Ok(planned)
}

/// 開いているノートに画面が当てはめる編集にする（IPC 契約 3.5）。
///
/// 画面は `at.line` の行で `original` を文字列として探して置き換えるので、リンクの文字列だけを `original` にすると、
/// 同じ行のインラインコードなどにある同じ文字列と区別できない。そのため、書き換えのある行ごとに 1 件、
/// `original` をその行全体（改行を除く）、`replacement` を同じ行のリンクをすべて書き換えた後の行にする。
///
/// 書き換える範囲が行をまたぐ（複数行にわたるリンクを Markdown リンクに変える）ものは、1 行の中で探す契約の
/// 当てはめでは表せないので、そのリンクと、それが触れる行（同じ行のほかのリンクを含む）の編集は返さない。
/// 返さなかった行の行番号を 2 つ目の値で返す（呼び出し側が `notUpdated` に理由つきで入れる）
fn line_edits(text: &str, lines: &LineTable, edits: &[TextEdit]) -> (Vec<LinkEdit>, Vec<u32>) {
    // (行番号, 行の範囲（改行を除く）, その中の書き換え)。`edits` は開始位置の順で重ならない
    let mut groups: Vec<(u32, Range<usize>, Vec<&TextEdit>)> = Vec::new();
    for edit in edits {
        let (line, first) = lines.line_of(edit.range.start);
        let (_, last) = lines.line_of(edit.range.end);
        let span = first.start..last.end.max(first.end);
        match groups.last_mut() {
            Some((_, current, members)) if span.start <= current.end => {
                current.end = current.end.max(span.end);
                members.push(edit);
            }
            _ => groups.push((line, span, vec![edit])),
        }
    }
    let mut skipped = Vec::new();
    let edits = groups
        .into_iter()
        .filter(|(line, span, _)| {
            let one_line = !text
                .get(span.clone())
                .unwrap_or_default()
                .contains(['\r', '\n']);
            if !one_line {
                skipped.push(*line);
            }
            one_line
        })
        .map(|(line, span, members)| {
            let original = text.get(span.clone()).unwrap_or_default();
            let shifted: Vec<TextEdit> = members
                .iter()
                .map(|e| TextEdit {
                    range: e.range.start - span.start..e.range.end - span.start,
                    replacement: e.replacement.clone(),
                })
                .collect();
            let (_, first) = lines.line_of(span.start);
            LinkEdit {
                at: LineRef {
                    line,
                    line_text: text.get(first).unwrap_or_default().to_string(),
                },
                original: original.to_string(),
                replacement: apply_edits(original, &shifted)
                    .unwrap_or_else(|| original.to_string()),
            }
        })
        .collect();
    (edits, skipped)
}

// ───────────── 全体の計画 ─────────────

/// どの時点の索引から計画するか
#[derive(Debug, Clone, Copy)]
pub enum Stage<'a> {
    /// 移動の前（`rename_entry`）。変更対象を指すリンクを持つノート・変更対象の配下のノート・未保存の本文がある
    /// 開いているノートを調べる
    BeforeMove,
    /// 移動の後（`update_links`）。渡されたノート（今の（移動後の）パス）だけを調べる
    AfterMove(&'a [VaultPath]),
}

/// Rust が書き換えて保存する（開いていない）ノート 1 件
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotePlan {
    /// 移動後のパス
    pub path: VaultPath,
    /// 計画に使った索引の指紋（書き換える直前にディスクと比べる。設計書 11.4 の 4）
    pub fingerprint: Fingerprint,
    /// 索引の本文に対する置き換え（開始位置の順）
    pub edits: Vec<TextEdit>,
}

/// リンクの書き換えの計画
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RelinkPlan {
    /// Rust が書き換えるノート（パスの順）
    pub notes: Vec<NotePlan>,
    /// 画面がエディタの編集として当てはめるノート（パスの順）
    pub open_note_edits: Vec<OpenNoteEdits>,
    /// 計画の時点で書き換えられないと分かったノート
    pub not_updated: Vec<LinkUpdateIssue>,
}

impl Indexes {
    /// リンクの書き換えを計画する（モジュールの説明を参照）。索引の作成中・別の Vault なら `indexNotReady`、
    /// 再走査中・未解決の更新が残っている間は `rescanning`（[`Indexes::check_link_update`] と同じ条件を、
    /// 集める処理と同じロックの中で確かめる）
    pub fn plan_relink(
        &self,
        vault: &Vault,
        relocation: &Relocation,
        stage: Stage<'_>,
        open_notes: &[OpenNote],
    ) -> Result<RelinkPlan, IpcError> {
        // 未保存の本文の抽出はロックの外で行う
        let open = open_notes_of(relocation, stage, open_notes);
        let slot = self.lock_read();
        match slot
            .as_ref()
            .filter(|s| s.session() == vault.info().session)
        {
            Some(Slot {
                state: SlotState::Ready(index),
                rescanning,
                unresolved,
                ..
            }) => {
                if *rescanning || !unresolved.is_empty() {
                    Err(IpcError::Rescanning)
                } else {
                    Ok(plan_in(index, relocation, stage, &open))
                }
            }
            _ => Err(IpcError::IndexNotReady),
        }
    }
}

/// 画面が渡した開いているノートを、移動後のパスのキーで引けるようにする（未保存の本文は移動前のパスで抽出する）。
/// パスの扱いは [`post_path`] を参照
pub(crate) fn open_notes_of(
    relocation: &Relocation,
    stage: Stage<'_>,
    open_notes: &[OpenNote],
) -> OpenNotes {
    let mut open: OpenNotes = HashMap::new();
    for note in open_notes {
        let post = post_path(relocation, stage, &note.path);
        let pre = relocation.backward(&post).unwrap_or_else(|| post.clone());
        let parsed = note
            .unsaved_text
            .as_ref()
            .map(|text| NoteIndex::new(pre, text.clone(), unknown_fingerprint()));
        open.insert(post.key(), (post, parsed));
    }
    open
}

/// 画面が渡したパスを、移動後のパスにする。
///
/// - 移動の前（`rename_entry`）：渡されるのは移動前のパスなので、移動元の配下なら移動先へ読み替える。
/// - 移動の後（`update_links`）：渡されるのは**今の**パス（移動後）で、読み替えない。移動元のパスに新しく作られた
///   別のノートを、移動済みのノートと取り違えないため
fn post_path(relocation: &Relocation, stage: Stage<'_>, path: &VaultPath) -> VaultPath {
    match stage {
        Stage::BeforeMove => relocation.forward(path).unwrap_or_else(|| path.clone()),
        Stage::AfterMove(_) => path.clone(),
    }
}

fn unknown_fingerprint() -> Fingerprint {
    Fingerprint {
        modified: String::new(),
        size: 0,
        sha256: String::new(),
    }
}

/// 開いているノート：移動後のパスのキー → (移動後のパス, 未保存の本文を移動前のパスで抽出したもの)
pub(crate) type OpenNotes = HashMap<String, (VaultPath, Option<NoteIndex>)>;

/// 索引 `index` から計画する
pub(crate) fn plan_in(
    index: &Index,
    relocation: &Relocation,
    stage: Stage<'_>,
    open: &OpenNotes,
) -> RelinkPlan {
    let forward = Relocated {
        base: index,
        from: &relocation.from,
        to: &relocation.to,
    };
    let backward = Relocated {
        base: index,
        from: &relocation.to,
        to: &relocation.from,
    };
    let views = match stage {
        Stage::BeforeMove => Views {
            pre: index,
            post: &forward,
            relocation,
        },
        Stage::AfterMove(_) => Views {
            pre: &backward,
            post: index,
            relocation,
        },
    };

    // 調べるノート（移動後のパスのキーの順）
    let mut paths: Vec<VaultPath> = Vec::new();
    match stage {
        Stage::BeforeMove => {
            paths.extend(
                index
                    .links_into(&relocation.from)
                    .into_iter()
                    .map(|s| s.path),
            );
            paths.extend(
                index
                    .paths_under(&relocation.from)
                    .into_iter()
                    .filter(|p| index.note(p).is_some()),
            );
            paths.extend(
                open.values()
                    .filter(|(_, parsed)| parsed.is_some())
                    .map(|(post, _)| post.clone()),
            );
        }
        Stage::AfterMove(notes) => paths.extend(notes.iter().cloned()),
    }
    let mut candidates: BTreeMap<String, VaultPath> = BTreeMap::new();
    for path in paths {
        let post = post_path(relocation, stage, &path);
        candidates.entry(post.key()).or_insert(post);
    }

    let mut plan = RelinkPlan::default();
    for (key, post) in candidates {
        let pre = relocation.backward(&post).unwrap_or_else(|| post.clone());
        let indexed = match stage {
            Stage::BeforeMove => index.note(&pre),
            Stage::AfterMove(_) => index.note(&post),
        };
        let opened = open.get(&key).map(|(_, parsed)| parsed);
        let note = match (opened, indexed) {
            (Some(Some(parsed)), _) => parsed,
            (_, Some(indexed)) => indexed,
            (_, None) => {
                if matches!(stage, Stage::AfterMove(_)) {
                    plan.not_updated.push(LinkUpdateIssue {
                        path: post,
                        reason: LinkUpdateSkipReason::NotFound,
                    });
                }
                continue;
            }
        };
        // 問い合わせは移動前のリンク元で作る（索引のノートが移動後のパスで入っていれば作り直す）
        let links: Vec<(&parse::Link, LinkQuery)> = note
            .links
            .iter()
            .map(|l| {
                let query = if note.path.key() == pre.key() {
                    l.query.clone()
                } else {
                    link_query(&l.link, &pre)
                };
                (&l.link, query)
            })
            .collect();
        let planned = match plan_note(&note.text, &links, &pre, &post, &views) {
            Ok(planned) => planned,
            Err(message) => {
                plan.not_updated.push(LinkUpdateIssue {
                    path: post,
                    reason: LinkUpdateSkipReason::Failed { message },
                });
                continue;
            }
        };
        if planned.is_empty() {
            continue;
        }
        if opened.is_some() {
            let lines = LineTable::new(&note.text);
            let (edits, skipped) = line_edits(&note.text, &lines, &planned);
            if !skipped.is_empty() {
                let at: Vec<String> = skipped.iter().map(u32::to_string).collect();
                plan.not_updated.push(LinkUpdateIssue {
                    path: post.clone(),
                    reason: LinkUpdateSkipReason::Failed {
                        message: format!(
                            "複数行にまたがるリンク（{} 行目）は、開いているノートでは書き換えられない。\
                             ノートを閉じてから、もう一度試す",
                            at.join("・")
                        ),
                    },
                });
            }
            if !edits.is_empty() {
                plan.open_note_edits
                    .push(OpenNoteEdits { path: post, edits });
            }
        } else {
            plan.notes.push(NotePlan {
                path: post,
                fingerprint: note.fingerprint.clone(),
                edits: planned,
            });
        }
    }
    plan
}

#[cfg(test)]
mod tests;
