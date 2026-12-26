//! ノート本文からのリンク・タグ・見出しの抽出（設計書 11.2）
//!
//! ファイル操作に依存しない純粋な関数として作る。位置はすべて、渡された文字列の中のバイト範囲で返す。
//! 名前変更時のリンク書き換え（設計書 11.4）では `Link::target_range` の部分だけを置き換える。
//!
//! Markdown の構造（コードブロック・インラインコード・数式・リンク・見出し）の判定は
//! pulldown-cmark に任せ、Wiki リンクの中身・リンク先の位置・タグ・フロントマターは
//! 元の文字列を直接読んで取り出す。

use std::ops::Range;

use pulldown_cmark::{Event, LinkType, Options, Parser, Tag as MdTag, TagEnd};

/// 1 件のノートから抽出した情報
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedNote {
    /// フロントマター（先頭の `---` から閉じの `---` の行末まで）の範囲
    pub frontmatter: Option<Range<usize>>,
    /// 出ていくリンク（本文に現れた順）
    pub links: Vec<Link>,
    /// タグ（フロントマターのものが先、続いて本文に現れた順。重複はそのまま残す）
    pub tags: Vec<Tag>,
    /// 見出し（現れた順）
    pub headings: Vec<Heading>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkKind {
    /// `[[対象]]`・`![[対象]]`
    Wiki,
    /// `[text](パス)`・`[text][id]`・`![alt](パス)`・`<https://...>`
    Markdown,
}

/// リンク 1 件
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    pub kind: LinkKind,
    /// `![[...]]` または `![...](...)` の埋め込み（画像など）
    pub embed: bool,
    /// リンク全体の範囲（`[[`〜`]]`、`[`〜`)` など。参照形式では使う側の範囲）
    pub range: Range<usize>,
    /// リンク先のパス部分。`#` 以降を除く。
    /// Wiki リンクは書かれたまま（前後の空白を除く）、Markdown リンクはエスケープを解いて URL デコードした値。
    /// 外部リンクは URL 全体（デコードしない）。`[[#見出し]]` のように同じノートを指すときは空文字列
    pub target: String,
    /// URL デコードする前のリンク先のパス部分（`#` 以降を除く）。Markdown リンクは、パーサー（pulldown-cmark）が
    /// エスケープと文字参照（HTML の名前付き参照すべて・数値参照）を解いた値で、`%XX` はそのまま残る。
    /// 索引（B2）はこれを `resolve_link` と同じ規則（区切りごとに 1 回デコード、`%2F`・`%5C` の拒否）で解決する。
    /// Wiki リンクと外部リンクは `target` と同じ
    pub dest: String,
    /// リンク先のパス部分の、元の文字列での範囲（書き換え用）。
    /// `#` 以降は含まない。区切りの `#` が `\#`・`&#35;`・`&num;` と書かれていても、区切り全体を除く。
    /// 範囲の中はエスケープ・文字参照・URL エンコードを含む原文のままなので、
    /// 置き換える側は Markdown のリンク先として正しい形に直した文字列を入れること。
    ///
    /// 参照形式の Markdown リンクでは、定義（`[id]: パス`）の側を指す。
    /// **同じ定義を使う複数のリンクは同じ範囲を返す**ので、書き換える側（A5・A6）は
    /// 範囲の重複を除いてから、後ろ（開始位置の大きいもの）から順に置き換えること
    pub target_range: Range<usize>,
    /// `#` 以降（見出しやブロック参照）。`#` は含まない。
    /// 見出しと照合するときは `normalize_heading` をかけてから `Heading::text` と比べる
    pub subpath: Option<String>,
    /// Wiki リンクの `|` 以降（表示名）
    pub alias: Option<String>,
    /// 外部リンクのスキーム（小文字）。`Some` なら外部リンク
    pub scheme: Option<String>,
    /// 参照形式の Markdown リンクのラベル（`[text][id]` の `id`）
    pub reference: Option<String>,
}

impl Link {
    /// スキームを持つ外部リンクか
    pub fn is_external(&self) -> bool {
        self.scheme.is_some()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TagSource {
    /// 本文の `#タグ`
    Body,
    /// フロントマターの `tags` / `tag`
    Frontmatter,
}

/// タグ 1 件
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tag {
    /// `#` を除いたタグ名（書かれたまま。大文字・小文字の正規化はしない）
    pub name: String,
    /// 本文では `#` を含む範囲、フロントマターではタグ名（引用符と `#` を除く）の範囲
    pub range: Range<usize>,
    pub source: TagSource,
}

/// 見出し 1 件
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    /// 1〜6
    pub level: u8,
    /// 見出しの文字列。次の規則で作る（リンクの `#見出し` との照合用）。
    /// - 行内の要素の文字だけをつなぐ。強調などの記号は除き、エスケープと文字参照は解く。
    ///   インラインコード・数式は区切り記号を除いた中身、リンクは表示文（Wiki リンクで表示名が無ければリンク先）を使う
    /// - 改行（複数行の Setext 見出しの行の区切りなど）は空白にする
    /// - 最後に `normalize_heading` をかける（連続する空白を 1 つの半角空白にまとめ、前後の空白を除く）
    pub text: String,
    /// 見出し全体の範囲（Setext 形式では下線の行を含む）
    pub range: Range<usize>,
}

/// ノートの本文からリンク・タグ・見出しを抽出する。
///
/// 返す範囲はすべて `text` の中のバイト範囲。リンクを書き換えるときは `Link::target_range` を使い、
/// 重複を除いてから後ろから順に置き換える（参照形式では複数のリンクが同じ範囲を返すため）
pub fn parse_note(text: &str) -> ParsedNote {
    let mut note = ParsedNote::default();
    let body_start = match find_frontmatter(text) {
        Some(fm) => {
            frontmatter_tags(text, fm.inner, &mut note.tags);
            note.frontmatter = Some(fm.range.clone());
            fm.range.end
        }
        None => bom_len(text),
    };
    parse_body(text, body_start, &mut note);
    note
}

/// 見出しの照合用の正規化：連続する空白（改行・全角空白を含む）を 1 つの半角空白にまとめ、前後の空白を除く。
/// 大文字・小文字やそのほかの文字は変えない
pub fn normalize_heading(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

// ---------------------------------------------------------------------------
// 本文
// ---------------------------------------------------------------------------

fn markdown_options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_MATH
        | Options::ENABLE_WIKILINKS
}

struct HeadingBuilder {
    level: u8,
    text: String,
    range: Range<usize>,
}

/// 処理中のリンク・画像
struct OpenLink {
    /// `slots` の中の位置
    slot: usize,
    range: Range<usize>,
    /// 表示文（画像では代替文字列）の中の要素が終わる位置の最大値
    content_end: usize,
    /// インライン形式のときの、リンク先が決まるまで保留する情報（埋め込みか、リンク先）
    inline: Option<(bool, String)>,
}

fn parse_body(text: &str, base: usize, note: &mut ParsedNote) {
    let body = &text[base..];
    let mut iter = Parser::new_ext(body, markdown_options()).into_offset_iter();
    // コードブロックの中か
    let mut code_depth = 0usize;
    // 処理中のリンク・画像（入れ子になりうる）。中にある #... はタグにしない
    let mut open_links: Vec<OpenLink> = Vec::new();
    // 現れた順のリンク。インライン形式はリンクの終わりでリンク先が決まるので、先に枠を取っておく
    let mut slots: Vec<Option<Link>> = Vec::new();
    let mut heading: Option<HeadingBuilder> = None;
    // タグを探す対象の文字列の範囲
    let mut text_ranges: Vec<Range<usize>> = Vec::new();

    while let Some((event, r)) = iter.next() {
        let range = r.start + base..r.end + base;
        let closes_link = matches!(event, Event::End(TagEnd::Link) | Event::End(TagEnd::Image));
        if !closes_link {
            // 表示文の中の要素（入れ子のリンクの開始を含む）が終わる位置を記録する
            if let Some(top) = open_links.last_mut() {
                top.content_end = top.content_end.max(range.end);
            }
        }
        match event {
            Event::Start(MdTag::CodeBlock(_)) => code_depth += 1,
            Event::End(TagEnd::CodeBlock) => code_depth = code_depth.saturating_sub(1),
            Event::Start(MdTag::Heading { level, .. }) => {
                heading = Some(HeadingBuilder {
                    level: level as u8,
                    text: String::new(),
                    range,
                });
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some(h) = heading.take() {
                    note.headings.push(Heading {
                        level: h.level,
                        text: normalize_heading(&h.text),
                        range: h.range,
                    });
                }
            }
            Event::Start(MdTag::Link {
                link_type,
                dest_url,
                id,
                ..
            })
            | Event::Start(MdTag::Image {
                link_type,
                dest_url,
                id,
                ..
            }) => {
                let embed = text[range.clone()].starts_with('!');
                let content_start = range.start + if embed { 2 } else { 1 };
                let inline = if link_type == LinkType::Inline {
                    slots.push(None);
                    Some((embed, dest_url.to_string()))
                } else {
                    let def_span = iter
                        .reference_definitions()
                        .get(&id)
                        .map(|def| def.span.start + base..def.span.end + base);
                    slots.push(make_link(
                        text,
                        range.clone(),
                        embed,
                        link_type,
                        &dest_url,
                        &id,
                        def_span,
                    ));
                    None
                };
                open_links.push(OpenLink {
                    slot: slots.len() - 1,
                    range,
                    content_end: content_start,
                    inline,
                });
            }
            Event::End(TagEnd::Link) | Event::End(TagEnd::Image) => {
                if let Some(open) = open_links.pop() {
                    if let Some((embed, dest_url)) = open.inline {
                        slots[open.slot] = inline_dest(
                            text.as_bytes(),
                            open.content_end,
                            open.range.clone(),
                        )
                        .map(|dest| {
                            markdown_link(text, open.range, embed, &dest_url, dest, None, None)
                        });
                    }
                }
            }
            Event::Text(t) => {
                if let Some(h) = heading.as_mut() {
                    h.text.push_str(&t);
                }
                if code_depth == 0 && open_links.is_empty() {
                    text_ranges.push(range);
                }
            }
            Event::Code(t) | Event::InlineMath(t) | Event::DisplayMath(t) => {
                if let Some(h) = heading.as_mut() {
                    h.text.push_str(&t);
                }
            }
            Event::SoftBreak | Event::HardBreak => {
                if let Some(h) = heading.as_mut() {
                    h.text.push(' ');
                }
            }
            _ => {}
        }
    }
    note.links.extend(slots.into_iter().flatten());

    // pulldown-cmark は文字列を細かく分けて返すので、隣り合う範囲をつなげてからタグを探す
    let mut merged: Vec<Range<usize>> = Vec::new();
    for r in text_ranges {
        match merged.last_mut() {
            Some(last) if last.end == r.start => last.end = r.end,
            _ => merged.push(r),
        }
    }
    for seg in merged {
        scan_tags(text, seg, &mut note.tags);
    }
}

/// 参照形式・Wiki リンク・自動リンクを組み立てる（インライン形式は `inline_dest` で別に扱う）
fn make_link(
    text: &str,
    range: Range<usize>,
    embed: bool,
    link_type: LinkType,
    dest_url: &str,
    id: &str,
    def_span: Option<Range<usize>>,
) -> Option<Link> {
    match link_type {
        LinkType::WikiLink { .. } => wiki_link(text, range, embed),
        LinkType::Reference | LinkType::Collapsed | LinkType::Shortcut => {
            let dest = definition_dest(text.as_bytes(), def_span?)?;
            Some(markdown_link(
                text,
                range,
                embed,
                dest_url,
                dest,
                Some(id.to_string()),
                None,
            ))
        }
        LinkType::Autolink | LinkType::Email => {
            // `<` と `>` の内側
            let dest = range.start + 1..range.end.checked_sub(1)?;
            let scheme = (link_type == LinkType::Email).then(|| "mailto".to_string());
            Some(markdown_link(
                text, range, embed, dest_url, dest, None, scheme,
            ))
        }
        // 未定義の参照（BrokenLinkCallback を使わないので現れない）
        _ => None,
    }
}

/// `[[対象#見出し|表示名]]` を元の文字列から読む
fn wiki_link(text: &str, range: Range<usize>, embed: bool) -> Option<Link> {
    let open = range.start + if embed { 3 } else { 2 };
    let close = range.end.checked_sub(2)?;
    if open > close || !text.get(range.clone())?.ends_with("]]") {
        return None;
    }
    let inner = &text[open..close];
    // 表の中では `|` を `\|` と書く（Obsidian の慣習）
    let (target_end, alias) = match inner.find('|') {
        Some(i) => {
            let end = if inner[..i].ends_with('\\') { i - 1 } else { i };
            (open + end, Some(inner[i + 1..].trim().to_string()))
        }
        None => (close, None),
    };
    let (path_end, subpath) = match text[open..target_end].find('#') {
        Some(i) => (
            open + i,
            Some(text[open + i + 1..target_end].trim().to_string()),
        ),
        None => (target_end, None),
    };
    let target_range = trim_range(text, open..path_end);
    Some(Link {
        kind: LinkKind::Wiki,
        embed,
        range,
        target: text[target_range.clone()].to_string(),
        dest: text[target_range.clone()].to_string(),
        target_range,
        subpath,
        alias,
        scheme: None,
        reference: None,
    })
}

/// Markdown リンクを組み立てる。`dest` はリンク先の元の文字列での範囲
fn markdown_link(
    text: &str,
    range: Range<usize>,
    embed: bool,
    dest_url: &str,
    dest: Range<usize>,
    reference: Option<String>,
    scheme: Option<String>,
) -> Link {
    let scheme = scheme.or_else(|| url_scheme(dest_url));
    let (target, dest_path, target_range, subpath) = if scheme.is_some() {
        (dest_url.to_string(), dest_url.to_string(), dest, None)
    } else {
        let (path, fragment) = match dest_url.split_once('#') {
            Some((p, f)) => (p, Some(percent_decode(f))),
            None => (dest_url, None),
        };
        // 区切りの `#` は `\#`・`&#35;`・`&num;` などで書かれていることがある。
        // 区切りを構成する原文全体をパスの範囲から除く
        let raw_end = fragment_delimiter(text, dest.clone()).map_or(dest.end, |d| d.start);
        (
            percent_decode(path),
            path.to_string(),
            dest.start..raw_end,
            fragment,
        )
    };
    Link {
        kind: LinkKind::Markdown,
        embed,
        range,
        target,
        dest: dest_path,
        target_range,
        subpath,
        alias: None,
        scheme,
        reference,
    }
}

/// リンク先の原文 `dest` を、エスケープ（`\` ＋記号）と文字参照（`&...;`）の単位で読み、
/// 復号すると最初の `#` になる単位の範囲を返す。pulldown-cmark が復号したリンク先を
/// 最初の `#` で分けるのと同じ位置になる
fn fragment_delimiter(text: &str, dest: Range<usize>) -> Option<Range<usize>> {
    let bytes = text.as_bytes();
    let mut i = dest.start;
    while i < dest.end {
        match bytes[i] {
            b'#' => return Some(i..i + 1),
            b'\\' if i + 1 < dest.end && bytes[i + 1].is_ascii_punctuation() => {
                if bytes[i + 1] == b'#' {
                    return Some(i..i + 2);
                }
                i += 2;
            }
            b'&' => match char_reference(&text[i..dest.end]) {
                Some((len, decoded)) => {
                    if decoded == Some('#') {
                        return Some(i..i + len);
                    }
                    i += len;
                }
                None => i += 1,
            },
            _ => i += 1,
        }
    }
    None
}

/// `s` の先頭の文字参照を読み、(原文の長さ, `#` かどうかの判定に使う復号結果) を返す。
/// 名前付きの参照は `&num;` だけを復号し、ほかは `None`（`#` ではない）とする。
/// 文字参照として成り立たないときは `None` を返す（`&` はただの文字）
fn char_reference(s: &str) -> Option<(usize, Option<char>)> {
    let semi = s.as_bytes().iter().take(40).position(|&b| b == b';')?;
    let name = &s[1..semi];
    let len = semi + 1;
    if let Some(num) = name.strip_prefix('#') {
        let (digits, radix, max) = match num.strip_prefix(['x', 'X']) {
            Some(hex) => (hex, 16, 6),
            None => (num, 10, 7),
        };
        if digits.is_empty() || digits.len() > max || !digits.chars().all(|c| c.is_digit(radix)) {
            return None;
        }
        let value = u32::from_str_radix(digits, radix).ok()?;
        return Some((len, char::from_u32(value)));
    }
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    Some((len, (name == "num").then_some('#')))
}

/// `[text](dest "title")` のリンク先の範囲。`range` はリンク全体、`content_end` は表示文の中の要素が終わる位置。
/// 表示文の中身（数式・HTML・インラインコードなど）はパーサーのイベントで読み飛ばしてあるので、
/// その後の最初の `]` が表示文の閉じになる。表示文を読み直さないので、処理時間は入力の長さに比例する
fn inline_dest(bytes: &[u8], content_end: usize, range: Range<usize>) -> Option<Range<usize>> {
    let close = content_end
        + bytes
            .get(content_end..range.end)?
            .iter()
            .position(|&b| b == b']')?;
    if bytes.get(close + 1) != Some(&b'(') {
        return None;
    }
    scan_dest(bytes, close + 2, range.end)
}

/// `[id]: dest "title"` のリンク先の範囲。`span` は定義全体
fn definition_dest(bytes: &[u8], span: Range<usize>) -> Option<Range<usize>> {
    let mut i = span.start;
    while i < span.end && bytes[i] == b' ' {
        i += 1;
    }
    if bytes.get(i) != Some(&b'[') {
        return None;
    }
    i += 1;
    while i < span.end {
        match bytes[i] {
            b'\\' => i += 2,
            b']' => break,
            _ => i += 1,
        }
    }
    if bytes.get(i + 1) != Some(&b':') {
        return None;
    }
    scan_dest(bytes, i + 2, span.end)
}

/// 空白を読み飛ばしてからリンク先を読む（`<...>` 形式と、括弧の対応を取る形式）
fn scan_dest(bytes: &[u8], start: usize, end: usize) -> Option<Range<usize>> {
    let mut i = start;
    while i < end && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    if i < end && bytes[i] == b'<' {
        let s = i + 1;
        let mut j = s;
        while j < end {
            match bytes[j] {
                b'\\' => j += 2,
                b'>' => return Some(s..j),
                b'\n' | b'<' => return None,
                _ => j += 1,
            }
        }
        return None;
    }
    let mut depth = 0usize;
    let mut j = i;
    while j < end {
        match bytes[j] {
            b'\\' => {
                j += 2;
                continue;
            }
            b'(' => depth += 1,
            b')' => {
                if depth == 0 {
                    break;
                }
                depth -= 1;
            }
            c if c <= b' ' => break,
            _ => {}
        }
        j += 1;
    }
    Some(i..j.min(end))
}

/// URL のスキーム（小文字）。Windows のドライブ名（`C:`）と区別するため 2 文字以上とする
fn url_scheme(url: &str) -> Option<String> {
    let (scheme, _) = url.split_once(':')?;
    let mut chars = scheme.chars();
    let first = chars.next()?;
    let valid = scheme.len() >= 2
        && first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    valid.then(|| scheme.to_ascii_lowercase())
}

/// `%XX` を解く。UTF-8 として正しくならなければ元の文字列を返す
fn percent_decode(s: &str) -> String {
    if !s.contains('%') {
        return s.to_string();
    }
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| s.to_string())
}

fn hex_value(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// タグ
// ---------------------------------------------------------------------------

/// タグに使える文字：文字・数字（日本語を含む）・`_`・`-`・`/`
fn is_tag_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '/')
}

/// 空でなく、使える文字だけからなり、数字だけではないもの
fn is_valid_tag_name(name: &str) -> bool {
    !name.is_empty() && name.chars().all(is_tag_char) && !name.chars().all(char::is_numeric)
}

/// 本文の文字列の範囲 `seg` から `#タグ` を探す。
/// `#` の直前は空白か行頭でなければならない（`a#b` や URL の `#` をタグにしないため）。
/// ただし強調記号などの直後（文字列の範囲の先頭）は、エスケープ（`\#`）と英数字の直後を除いて認める
fn scan_tags(text: &str, seg: Range<usize>, out: &mut Vec<Tag>) {
    let s = &text[seg.clone()];
    for (i, c) in s.char_indices() {
        if c != '#' {
            continue;
        }
        let abs = seg.start + i;
        let prev = text[..abs].chars().next_back();
        let boundary = match prev {
            None => true,
            Some(p) if p.is_whitespace() => true,
            Some(p) => i == 0 && p != '\\' && !p.is_alphanumeric(),
        };
        if !boundary {
            continue;
        }
        let name_len: usize = text[abs + 1..seg.end]
            .chars()
            .take_while(|&c| is_tag_char(c))
            .map(char::len_utf8)
            .sum();
        let name = &text[abs + 1..abs + 1 + name_len];
        if is_valid_tag_name(name) {
            out.push(Tag {
                name: name.to_string(),
                range: abs..abs + 1 + name_len,
                source: TagSource::Body,
            });
        }
    }
}

// ---------------------------------------------------------------------------
// フロントマター
// ---------------------------------------------------------------------------

struct Frontmatter {
    /// 開きの `---` から閉じの `---` の改行まで
    range: Range<usize>,
    /// 開きと閉じの間の行
    inner: Range<usize>,
}

fn bom_len(text: &str) -> usize {
    if text.starts_with('\u{feff}') {
        '\u{feff}'.len_utf8()
    } else {
        0
    }
}

/// 行の一覧：(行頭, 改行を除いた行末, 次の行頭)
fn line_spans(text: &str, range: Range<usize>) -> Vec<(usize, usize, usize)> {
    let mut out = Vec::new();
    let mut pos = range.start;
    while pos < range.end {
        let rest = &text[pos..range.end];
        let (len, next) = match rest.find('\n') {
            Some(i) => (i, pos + i + 1),
            None => (rest.len(), range.end),
        };
        let mut end = pos + len;
        if text[pos..end].ends_with('\r') {
            end -= 1;
        }
        out.push((pos, end, next));
        pos = next;
    }
    out
}

/// 1 行目が `---` で、後に `---` だけの行があればフロントマターとする
fn find_frontmatter(text: &str) -> Option<Frontmatter> {
    let start = bom_len(text);
    let lines = line_spans(text, start..text.len());
    let (first_start, first_end, inner_start) = *lines.first()?;
    if text[first_start..first_end].trim_end() != "---" {
        return None;
    }
    lines[1..]
        .iter()
        .find(|(s, e, _)| text[*s..*e].trim_end() == "---")
        .map(|&(s, _, next)| Frontmatter {
            range: start..next,
            inner: inner_start..s,
        })
}

/// フロントマターの `tags` / `tag` を読む。
/// YAML の全体は解釈せず、次の形だけを受け付ける。
/// - `tags: a, b`・`tags: "a, b"`（文字列のカンマ区切り）、`tags: a`
/// - `tags: [a, "b"]`（フロー形式のリスト。各要素が 1 つのタグ。閉じの `]` まで複数行にわたってよい）
/// - `tags:` の後の `- a` の行（ブロック形式のリスト。各要素が 1 つのタグ）。空行とコメント行は読み飛ばす
///
/// YAML と同じく、引用符（`"..."`・`'...'`）の外で、行頭か空白の直後にある `#` からはコメントとする。
/// 引用符は値（要素）の先頭にあるときだけ引用として扱う。
/// 引用符の中の値の先頭の `#` は取り除く（`"#a"` は `a`）。
/// タグに使えない文字を含む値は、その値（要素）だけを無視し、ほかの値は残す。
///
/// 既知の制限：二重引用符の中のエスケープ（`"日"`・`"\t"` など）は復号しない。
/// `\` はタグに使えない文字なので、エスケープを含む値はその値だけが無視される
fn frontmatter_tags(text: &str, inner: Range<usize>, out: &mut Vec<Tag>) {
    let bytes = text.as_bytes();
    let inner_end = inner.end;
    let lines = line_spans(text, inner);
    let mut i = 0;
    while i < lines.len() {
        let (s, e, _) = lines[i];
        i += 1;
        let Some(value_offset) = tags_key_value_offset(&text[s..e]) else {
            continue;
        };
        let value = trim_range(text, s + value_offset..e);
        if value.is_empty() || bytes[value.start] == b'#' {
            // 値が無い（コメントだけを含む）ので、次の行からのブロック形式のリストを読む
            while i < lines.len() {
                let (s2, e2, _) = lines[i];
                let line = &text[s2..e2];
                let trimmed = line.trim_start();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    i += 1;
                    continue;
                }
                let is_item =
                    trimmed == "-" || trimmed.starts_with("- ") || trimmed.starts_with("-\t");
                if !is_item {
                    break;
                }
                let item_start = s2 + (line.len() - trimmed.len()) + 1;
                if let Some(r) = yaml_scalar(text, item_start..e2) {
                    push_frontmatter_tag(text, r, out);
                }
                i += 1;
            }
        } else if bytes[value.start] == b'[' {
            // 閉じの `]` が後の行にあれば、その行までを読み終えたことにする
            if let Some((items, end)) = flow_sequence(text, value.start..inner_end) {
                for r in items {
                    push_frontmatter_tag(text, r, out);
                }
                while i < lines.len() && lines[i].0 < end {
                    i += 1;
                }
            }
        } else if let Some(r) = yaml_scalar(text, value) {
            let mut pos = r.start;
            for piece in text[r].split(',') {
                push_frontmatter_tag(text, pos..pos + piece.len(), out);
                pos += piece.len() + 1;
            }
        }
    }
}

/// YAML のスカラー値（1 行）の中身の範囲。引用符付きなら引用符の内側、
/// 引用符なしならコメントを除いて前後の空白を除いたもの。値が無ければ `None`
fn yaml_scalar(text: &str, range: Range<usize>) -> Option<Range<usize>> {
    let bytes = text.as_bytes();
    let r = trim_range(text, range);
    if r.is_empty() {
        return None;
    }
    match bytes[r.start] {
        b'"' | b'\'' => {
            let close = closing_quote(bytes, r.start, r.end)?;
            Some(r.start + 1..close)
        }
        b'#' => None,
        _ => {
            let end = (r.start + 1..r.end)
                .find(|&j| bytes[j] == b'#' && matches!(bytes[j - 1], b' ' | b'\t'))
                .unwrap_or(r.end);
            let c = trim_range(text, r.start..end);
            (!c.is_empty()).then_some(c)
        }
    }
}

/// `open` の引用符に対応する閉じの引用符の位置。
/// `"..."` では `\` によるエスケープ、`'...'` では `''` を引用符そのものとして扱う
fn closing_quote(bytes: &[u8], open: usize, end: usize) -> Option<usize> {
    let quote = bytes[open];
    let mut j = open + 1;
    while j < end {
        if quote == b'"' && bytes[j] == b'\\' {
            j += 2;
            continue;
        }
        if bytes[j] == quote {
            if quote == b'\'' && j + 1 < end && bytes[j + 1] == b'\'' {
                j += 2;
                continue;
            }
            return Some(j);
        }
        j += 1;
    }
    None
}

/// `region.start` の `[` から始まるフロー形式のリスト（`[a, "b", 'c']`）を、閉じの `]` まで
/// 複数行にわたって読む。各要素の中身の範囲と、`]` の次の位置を返す。閉じの `]` が無ければ `None`。
///
/// 引用符は、要素の先頭（空白を除く）にあるときだけ引用付きの値の始まりとし、
/// それ以外の位置の引用符（`can't` など）は通常の文字として扱う。
/// 引用符の外で、行頭か空白の直後にある `#` から行末まではコメントとする
fn flow_sequence(text: &str, region: Range<usize>) -> Option<(Vec<Range<usize>>, usize)> {
    let bytes = text.as_bytes();
    let mut items = Vec::new();
    let mut item_start = region.start + 1;
    // 要素の中で、コメントが始まった位置（要素はその手前で終わる）
    let mut comment_at: Option<usize> = None;
    // 要素の中に空白以外の文字が現れたか
    let mut has_content = false;
    let mut j = item_start;
    while j < region.end {
        let b = bytes[j];
        match b {
            b'"' | b'\'' if !has_content && comment_at.is_none() => {
                j = closing_quote(bytes, j, region.end)? + 1;
                has_content = true;
                continue;
            }
            b'#' if matches!(bytes[j - 1], b' ' | b'\t' | b'\r' | b'\n') => {
                // 行末まで読み飛ばす
                let line_end = bytes[j..region.end]
                    .iter()
                    .position(|&c| c == b'\n')
                    .map_or(region.end, |p| j + p);
                if has_content {
                    comment_at.get_or_insert(j);
                } else {
                    // 要素の中身がまだ無ければ、コメントの後から要素が始まる
                    item_start = line_end;
                }
                j = line_end;
                continue;
            }
            b',' | b']' => {
                let end = comment_at.unwrap_or(j);
                if let Some(r) = yaml_scalar(text, item_start..end) {
                    items.push(r);
                }
                if b == b']' {
                    return Some((items, j + 1));
                }
                item_start = j + 1;
                comment_at = None;
                has_content = false;
            }
            b' ' | b'\t' | b'\r' | b'\n' => {}
            _ => has_content = true,
        }
        j += 1;
    }
    None
}

/// 字下げの無い `tags:` / `tag:` の行なら、`:` の次の位置を返す
fn tags_key_value_offset(line: &str) -> Option<usize> {
    let colon = line.find(':')?;
    let key = &line[..colon];
    let key = key.trim_end().trim_matches(|c| c == '"' || c == '\'');
    if line.starts_with(char::is_whitespace) {
        return None;
    }
    let rest = &line[colon + 1..];
    if !(rest.is_empty() || rest.starts_with(char::is_whitespace)) {
        return None;
    }
    (key.eq_ignore_ascii_case("tags") || key.eq_ignore_ascii_case("tag")).then_some(colon + 1)
}

fn push_frontmatter_tag(text: &str, range: Range<usize>, out: &mut Vec<Tag>) {
    let mut r = trim_range(text, range);
    if text[r.clone()].starts_with('#') {
        r.start += 1;
    }
    let name = &text[r.clone()];
    if is_valid_tag_name(name) {
        out.push(Tag {
            name: name.to_string(),
            range: r,
            source: TagSource::Frontmatter,
        });
    }
}

/// 前後の空白を除いた範囲
fn trim_range(text: &str, range: Range<usize>) -> Range<usize> {
    let s = &text[range.clone()];
    let lead = s.len() - s.trim_start().len();
    let start = range.start + lead;
    start..start + s.trim().len()
}

#[cfg(test)]
mod tests;
