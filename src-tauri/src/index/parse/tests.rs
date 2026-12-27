//! 抽出規則（設計書 11.2）の単体テスト

use super::*;

/// 範囲が指す元の文字列
fn at(text: &str, r: &Range<usize>) -> String {
    text[r.clone()].to_string()
}

fn link_targets(text: &str) -> Vec<String> {
    parse_note(text)
        .links
        .into_iter()
        .map(|l| l.target)
        .collect()
}

fn tag_names(text: &str) -> Vec<String> {
    parse_note(text).tags.into_iter().map(|t| t.name).collect()
}

fn heading_list(text: &str) -> Vec<(u8, String)> {
    parse_note(text)
        .headings
        .into_iter()
        .map(|h| (h.level, h.text))
        .collect()
}

// ---------------------------------------------------------------------------
// Wiki リンク
// ---------------------------------------------------------------------------

#[test]
fn wiki_link_forms() {
    let text =
        "あ[[ノートA]] [[b|表示名]] [[c#見出し]] [[d#見出し|表示]] ![[画像.png]] [[#同じノート]]";
    let links = parse_note(text).links;
    assert_eq!(links.len(), 6);

    let a = &links[0];
    assert_eq!(a.kind, LinkKind::Wiki);
    assert!(!a.embed);
    assert_eq!(a.target, "ノートA");
    assert_eq!(at(text, &a.range), "[[ノートA]]");
    assert_eq!(at(text, &a.target_range), "ノートA");
    assert_eq!((a.subpath.as_deref(), a.alias.as_deref()), (None, None));

    let b = &links[1];
    assert_eq!(b.target, "b");
    assert_eq!(b.alias.as_deref(), Some("表示名"));
    assert_eq!(at(text, &b.target_range), "b");

    let c = &links[2];
    assert_eq!(c.target, "c");
    assert_eq!(c.subpath.as_deref(), Some("見出し"));
    assert_eq!(at(text, &c.target_range), "c");

    let d = &links[3];
    assert_eq!(
        (d.target.as_str(), d.subpath.as_deref(), d.alias.as_deref()),
        ("d", Some("見出し"), Some("表示"))
    );

    let e = &links[4];
    assert!(e.embed);
    assert_eq!(e.target, "画像.png");
    assert_eq!(at(text, &e.range), "![[画像.png]]");

    let f = &links[5];
    assert_eq!(f.target, "");
    assert_eq!(f.subpath.as_deref(), Some("同じノート"));
    assert!(links.iter().all(|l| !l.is_external()));
}

#[test]
fn wiki_link_with_path_and_spaces() {
    let text = "[[ フォルダ/ノート B ]]";
    let link = &parse_note(text).links[0];
    assert_eq!(link.target, "フォルダ/ノート B");
    assert_eq!(at(text, &link.target_range), "フォルダ/ノート B");
}

#[test]
fn wiki_link_in_table_with_escaped_pipe() {
    let text = "| a | b |\n|---|---|\n| [[ノート\\|表示]] | x |\n";
    let links = parse_note(text).links;
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].target, "ノート");
    assert_eq!(links[0].alias.as_deref(), Some("表示"));
    assert_eq!(at(text, &links[0].target_range), "ノート");
}

/// 表の中のバックスラッシュの無い `[[ノート|表示]]` は、GFM・Obsidian と同じく列が分かれてリンクにならない
/// （画面の表示と同じ。TB1、設計書 9.3.1 の 5）
#[test]
fn unescaped_pipe_in_table_splits_wiki_link() {
    let text = "| a | b |\n|---|---|\n| [[ノート|表示]] |\n";
    assert!(
        parse_note(text).links.is_empty(),
        "{:?}",
        parse_note(text).links
    );
}

#[test]
fn escaped_wiki_link_is_ignored() {
    assert!(link_targets("\\[\\[a]] と \\[[b]]").is_empty());
}

// ---------------------------------------------------------------------------
// Markdown リンク
// ---------------------------------------------------------------------------

#[test]
fn inline_markdown_links() {
    let text = "[文書](フォルダ/my%20note.md#%E8%A6%8B%E5%87%BA%E3%81%97 \"題\") ![画像](<img dir/a b.png>)";
    let links = parse_note(text).links;
    assert_eq!(links.len(), 2);

    let a = &links[0];
    assert_eq!(a.kind, LinkKind::Markdown);
    assert!(!a.embed);
    assert_eq!(a.target, "フォルダ/my note.md");
    assert_eq!(a.subpath.as_deref(), Some("見出し"));
    assert_eq!(at(text, &a.target_range), "フォルダ/my%20note.md");
    assert!(!a.is_external());

    let b = &links[1];
    assert!(b.embed);
    assert_eq!(b.target, "img dir/a b.png");
    assert_eq!(at(text, &b.target_range), "img dir/a b.png");
    assert_eq!(at(text, &b.range), "![画像](<img dir/a b.png>)");
}

#[test]
fn nested_brackets_and_parens() {
    let text = "[a [b] `]` c](x(1).md) [\\]](y.md) [![画像](i.png)](z.md)";
    let links = parse_note(text).links;
    let got: Vec<(String, String)> = links
        .iter()
        .map(|l| (l.target.clone(), at(text, &l.target_range)))
        .collect();
    assert_eq!(
        got,
        vec![
            ("x(1).md".into(), "x(1).md".into()),
            ("y.md".into(), "y.md".into()),
            ("z.md".into(), "z.md".into()),
            ("i.png".into(), "i.png".into()),
        ]
    );
    assert!(links[3].embed);
}

#[test]
fn backslash_escape_in_destination() {
    let text = "[a](a\\(b.md)";
    let link = &parse_note(text).links[0];
    assert_eq!(link.target, "a(b.md");
    assert_eq!(at(text, &link.target_range), "a\\(b.md");
}

#[test]
fn reference_links() {
    let text = "[全体][ID] [短縮][] [短縮] ![画像][img] [未定義][nope]\n\n[Id]:\n  ノート%201.md#節\n[短縮]: <a b.md>\n[img]: pic.png \"題\"\n[未使用]: unused.md\n";
    let links = parse_note(text).links;
    let got: Vec<(&str, Option<&str>, String)> = links
        .iter()
        .map(|l| {
            (
                l.target.as_str(),
                l.reference.as_deref(),
                at(text, &l.target_range),
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            ("ノート 1.md", Some("ID"), "ノート%201.md".to_string()),
            ("a b.md", Some("短縮"), "a b.md".to_string()),
            ("a b.md", Some("短縮"), "a b.md".to_string()),
            ("pic.png", Some("img"), "pic.png".to_string()),
        ]
    );
    assert_eq!(links[0].subpath.as_deref(), Some("節"));
    assert_eq!(at(text, &links[0].range), "[全体][ID]");
    // 同じ定義を使うリンクは同じ書き換え範囲を指す
    assert_eq!(links[1].target_range, links[2].target_range);
    assert!(links[3].embed);
}

#[test]
fn external_links() {
    let text = "[a](https://example.com/a%20b#x) [b](HTTP://x) [c](javascript:alert(1)) <https://auto.example> <me@example.com> [d](C:/note.md) [e](mailto:a@b)";
    let links = parse_note(text).links;
    let schemes: Vec<Option<&str>> = links.iter().map(|l| l.scheme.as_deref()).collect();
    assert_eq!(
        schemes,
        vec![
            Some("https"),
            Some("http"),
            Some("javascript"),
            Some("https"),
            Some("mailto"),
            None,
            Some("mailto"),
        ]
    );
    // 外部リンクはデコードせず、見出しも切り離さない
    assert_eq!(links[0].target, "https://example.com/a%20b#x");
    assert_eq!(links[0].subpath, None);
    assert_eq!(at(text, &links[3].target_range), "https://auto.example");
    assert_eq!(links[5].target, "C:/note.md");
}

#[test]
fn invalid_percent_encoding_is_kept() {
    assert_eq!(link_targets("[a](a%ZZ%E3.md)"), vec!["a%ZZ%E3.md"]);
}

// ---------------------------------------------------------------------------
// 除外範囲（コード・数式）
// ---------------------------------------------------------------------------

#[test]
fn code_and_math_are_excluded() {
    let text = "\
```
[[code]] #code [c](c.md)
```

~~~md
[[tilde]] #tilde
~~~

    [[indented]] #indented

`[[inline]] #inline` ``a ` [[double]] #double``

$[[m]] #math$ と

$$
[[display]] #display
$$

[[ok]] #ok
";
    let note = parse_note(text);
    let targets: Vec<&str> = note.links.iter().map(|l| l.target.as_str()).collect();
    assert_eq!(targets, vec!["ok"]);
    let tags: Vec<&str> = note.tags.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(tags, vec!["ok"]);
    assert!(note.headings.is_empty());
}

#[test]
fn code_block_inside_list_is_excluded() {
    let text = "- 項目\n\n  ```\n  [[x]] #x\n  ```\n- [[y]] #y\n";
    assert_eq!(link_targets(text), vec!["y"]);
    assert_eq!(tag_names(text), vec!["y"]);
}

#[test]
fn unclosed_inline_code_is_text() {
    // 閉じのバッククォートが無ければインラインコードではない
    assert_eq!(link_targets("`[[a]]"), vec!["a"]);
}

// ---------------------------------------------------------------------------
// タグ
// ---------------------------------------------------------------------------

#[test]
fn body_tags() {
    let text = "#日本語 本文 #仕事/会議 #a_b-c #タグ123 #123 #１２３ #2024年\u{3000}#全角空白の後";
    assert_eq!(
        tag_names(text),
        vec![
            "日本語",
            "仕事/会議",
            "a_b-c",
            "タグ123",
            "2024年",
            "全角空白の後"
        ]
    );
}

#[test]
fn tag_ranges_include_hash() {
    let text = "あ #タグ。終わり";
    let tags = parse_note(text).tags;
    assert_eq!(tags.len(), 1);
    assert_eq!(tags[0].name, "タグ");
    assert_eq!(at(text, &tags[0].range), "#タグ");
    assert_eq!(tags[0].source, TagSource::Body);
}

#[test]
fn hash_that_is_not_a_tag() {
    // 直前が文字、URL の断片、エスケープ、記号だけ、# の連続
    let text = "a#b https://example.com/#frag \\#esc # ## #! #-";
    assert_eq!(tag_names(text), vec!["-"]);
}

#[test]
fn tag_after_emphasis_marker() {
    assert_eq!(tag_names("**#強調** _#下線_"), vec!["強調", "下線"]);
}

#[test]
fn tags_in_link_text_are_ignored() {
    assert!(tag_names("[#a](x.md) [[n|#b]] ![#c](i.png)").is_empty());
}

#[test]
fn tag_at_line_start_is_not_heading() {
    let text = "#タグ\n# 見出し\n#5\n";
    let note = parse_note(text);
    let tags: Vec<&str> = note.tags.iter().map(|t| t.name.as_str()).collect();
    assert_eq!(tags, vec!["タグ"]);
    assert_eq!(
        note.headings
            .iter()
            .map(|h| (h.level, h.text.as_str()))
            .collect::<Vec<_>>(),
        vec![(1, "見出し")]
    );
}

#[test]
fn tags_in_html_are_ignored() {
    assert!(tag_names("<div>\n#html\n</div>\n").is_empty());
}

// ---------------------------------------------------------------------------
// 見出し
// ---------------------------------------------------------------------------

#[test]
fn atx_and_setext_headings() {
    let text = "# 一\n## 二 ##\n###### 六\n####### 七ではない\n\n設定\n===\n\n下線2\n---\n\n#見出しではない\n";
    assert_eq!(
        heading_list(text),
        vec![
            (1, "一".to_string()),
            (2, "二".to_string()),
            (6, "六".to_string()),
            (1, "設定".to_string()),
            (2, "下線2".to_string()),
        ]
    );
    let note = parse_note(text);
    assert_eq!(at(text, &note.headings[3].range), "設定\n===\n");
}

#[test]
fn heading_text_with_inline_elements() {
    let text = "## `code` と [[リンク|表示]] と #タグ\n";
    let note = parse_note(text);
    assert_eq!(note.headings[0].text, "code と 表示 と #タグ");
    assert_eq!(note.tags[0].name, "タグ");
    assert_eq!(note.links[0].target, "リンク");
}

#[test]
fn escaped_heading_marker() {
    assert!(heading_list("\\# 見出しではない\n").is_empty());
}

// ---------------------------------------------------------------------------
// フロントマター
// ---------------------------------------------------------------------------

#[test]
fn frontmatter_block_list() {
    let text =
        "---\ntitle: x\ntags:\n  - 日本語\n  - \"#引用\"\n- 'b/c'\nother: 1\n---\n本文 #本文\n";
    let note = parse_note(text);
    let tags: Vec<(&str, TagSource)> = note
        .tags
        .iter()
        .map(|t| (t.name.as_str(), t.source))
        .collect();
    assert_eq!(
        tags,
        vec![
            ("日本語", TagSource::Frontmatter),
            ("引用", TagSource::Frontmatter),
            ("b/c", TagSource::Frontmatter),
            ("本文", TagSource::Body),
        ]
    );
    assert_eq!(at(text, &note.tags[1].range), "引用");
    assert_eq!(note.frontmatter, Some(0..text.find("本文").unwrap_or(0)));
}

#[test]
fn frontmatter_comma_and_flow_list() {
    assert_eq!(
        tag_names("---\ntags: a,#b, \"c d\",, 123 #コメント\n---\n"),
        vec!["a", "b"]
    );
    assert_eq!(tag_names("---\ntags: [x, 'y']\n---\n"), vec!["x", "y"]);
    assert_eq!(tag_names("---\ntag: 単独\n---\n"), vec!["単独"]);
    // 字下げされたキーや別のキーは対象外
    assert!(tag_names("---\nmeta:\n  tags: a\nmytags: b\n---\n").is_empty());
}

#[test]
fn frontmatter_must_start_at_first_line_and_be_closed() {
    // 閉じが無ければフロントマターではない（--- は区切り線）
    let note = parse_note("---\ntags: a\n本文 #b\n");
    assert_eq!(note.frontmatter, None);
    assert_eq!(
        note.tags
            .iter()
            .map(|t| t.name.as_str())
            .collect::<Vec<_>>(),
        vec!["b"]
    );
    // 1 行目以外の --- はフロントマターではない
    let note = parse_note("\n---\ntags: a\n---\n");
    assert_eq!(note.frontmatter, None);
    assert!(note.tags.is_empty());
}

#[test]
fn frontmatter_with_bom() {
    let text = "\u{feff}---\ntags: [a]\n---\n# 見出し\n";
    let note = parse_note(text);
    assert_eq!(note.tags[0].name, "a");
    assert_eq!(at(text, &note.tags[0].range), "a");
    assert_eq!(heading_list(text), vec![(1, "見出し".to_string())]);
}

#[test]
fn frontmatter_contents_are_not_body() {
    // フロントマターの中の # や [[ ]] は本文のタグ・リンク・見出しにならない
    let text = "---\n# comment: x\nlink: \"[[a]]\"\n---\n";
    let note = parse_note(text);
    assert!(note.links.is_empty());
    assert!(note.tags.is_empty());
    assert!(note.headings.is_empty());
}

// ---------------------------------------------------------------------------
// CRLF
// ---------------------------------------------------------------------------

#[test]
fn crlf_document() {
    let text = "---\r\ntags:\r\n  - 一\r\n  - 二\r\n---\r\n# 見出し\r\n\r\n本文 #タグ\r\n[[リンク]] [md](a.md)\r\n\r\n設定\r\n---\r\n\r\n```\r\n#x [[y]]\r\n```\r\n";
    let note = parse_note(text);
    let tags: Vec<String> = note.tags.iter().map(|t| at(text, &t.range)).collect();
    assert_eq!(tags, vec!["一", "二", "#タグ"]);
    assert_eq!(
        note.headings
            .iter()
            .map(|h| (h.level, h.text.as_str()))
            .collect::<Vec<_>>(),
        vec![(1, "見出し"), (2, "設定")]
    );
    let links: Vec<String> = note
        .links
        .iter()
        .map(|l| at(text, &l.target_range))
        .collect();
    assert_eq!(links, vec!["リンク", "a.md"]);
    assert_eq!(
        note.frontmatter.map(|r| at(text, &r)).as_deref(),
        Some("---\r\ntags:\r\n  - 一\r\n  - 二\r\n---\r\n")
    );
}

#[test]
fn empty_document() {
    assert_eq!(parse_note(""), ParsedNote::default());
}

#[test]
fn target_ranges_allow_rewriting() {
    // 書き換え範囲だけを置き換えると、ほかの部分は変わらない（設計書 11.4）
    let text = "[[旧#節|表示]] と [a](旧.md#節) と [r]\n\n[r]: 旧.md\n";
    let note = parse_note(text);
    let mut out = text.to_string();
    let mut ranges: Vec<Range<usize>> = note.links.iter().map(|l| l.target_range.clone()).collect();
    ranges.sort_by_key(|r| std::cmp::Reverse(r.start));
    for r in ranges {
        let replacement = if text[r.clone()].ends_with(".md") {
            "新.md"
        } else {
            "新"
        };
        out.replace_range(r, replacement);
    }
    assert_eq!(
        out,
        "[[新#節|表示]] と [a](新.md#節) と [r]\n\n[r]: 新.md\n"
    );
}

#[test]
fn reference_label_is_case_and_space_insensitive() {
    let text = "[a][Foo   Bar]\n\n[foo bar]: x.md\n";
    let links = parse_note(text).links;
    assert_eq!(links.len(), 1);
    assert_eq!(at(text, &links[0].target_range), "x.md");
}

// ---------------------------------------------------------------------------
// 書き換えの範囲・フロントマター・バッククォート・見出しの端のケース
// ---------------------------------------------------------------------------

/// Markdown リンクの target_range を後ろから置き換える（重複は除く）
fn rewrite_markdown_targets(text: &str, replacement: &str) -> String {
    let note = parse_note(text);
    let mut ranges: Vec<Range<usize>> = note
        .links
        .iter()
        .filter(|l| l.kind == LinkKind::Markdown)
        .map(|l| l.target_range.clone())
        .collect();
    ranges.sort_by_key(|r| std::cmp::Reverse(r.start));
    ranges.dedup();
    let mut out = text.to_string();
    for r in ranges {
        out.replace_range(r, replacement);
    }
    out
}

/// 区切りの # がエスケープや文字参照で書かれていても、パスだけを置き換えられる
#[test]
fn fragment_delimiter_written_with_escape_or_reference() {
    let cases = [
        ("[x](old.md&#35;head)", "[x](new.md&#35;head)"),
        ("[x](old.md&#x23;head)", "[x](new.md&#x23;head)"),
        ("[x](old.md&#X0023;head)", "[x](new.md&#X0023;head)"),
        ("[x](old.md&num;head)", "[x](new.md&num;head)"),
        ("[x](old.md\\#head)", "[x](new.md\\#head)"),
        ("[x](old.md#head)", "[x](new.md#head)"),
        ("[x](<old.md&#35;head>)", "[x](<new.md&#35;head>)"),
        (
            "[x](old.md&#35;head \"題 #\")",
            "[x](new.md&#35;head \"題 #\")",
        ),
        ("![x](old.md&num;head)", "![x](new.md&num;head)"),
    ];
    for (before, after) in cases {
        let link = &parse_note(before).links[0];
        assert_eq!(link.target, "old.md", "{before}");
        assert_eq!(link.subpath.as_deref(), Some("head"), "{before}");
        assert_eq!(at(before, &link.target_range), "old.md", "{before}");

        let rewritten = rewrite_markdown_targets(before, "new.md");
        assert_eq!(rewritten, after);
        let again = &parse_note(&rewritten).links[0];
        assert_eq!(again.target, "new.md", "{before}");
        assert_eq!(again.subpath.as_deref(), Some("head"), "{before}");
    }
}

#[test]
fn references_that_are_not_fragment_delimiters() {
    // &amp; はパスの一部、文字参照として成り立たない &#xZZ; の # は区切り
    let text = "[x](a&amp;b.md#h) [y](a&#xZZ;b.md)";
    let links = parse_note(text).links;
    assert_eq!(links[0].target, "a&b.md");
    assert_eq!(at(text, &links[0].target_range), "a&amp;b.md");
    assert_eq!(links[1].target, "a&");
    assert_eq!(links[1].subpath.as_deref(), Some("xZZ;b.md"));
    assert_eq!(at(text, &links[1].target_range), "a&");
}

/// 置き換えてから再抽出すると、リンク先は新しく、見出しは元のまま、ほかの部分は変わらない
#[test]
fn rewrite_then_reparse_keeps_everything_else() {
    let text = "# 見出し\r\n\r\n日本語の[文書](旧ノート.md&#35;節 \"題\")と![図](<旧ノート.md\\#図>)と[参照][r]と[省略][]と[r]\r\n\r\n[r]:\r\n  旧ノート.md&num;参照先 '題'\r\n[省略]: <旧ノート.md#節2>\r\n\r\n#タグ\r\n";
    let before = parse_note(text);
    let rewritten = rewrite_markdown_targets(text, "新ノート.md");
    assert_eq!(
        rewritten,
        "# 見出し\r\n\r\n日本語の[文書](新ノート.md&#35;節 \"題\")と![図](<新ノート.md\\#図>)と[参照][r]と[省略][]と[r]\r\n\r\n[r]:\r\n  新ノート.md&num;参照先 '題'\r\n[省略]: <新ノート.md#節2>\r\n\r\n#タグ\r\n"
    );
    let after = parse_note(&rewritten);
    assert_eq!(before.links.len(), 5);
    assert_eq!(after.links.len(), before.links.len());
    for (b, a) in before.links.iter().zip(&after.links) {
        assert_eq!(b.target, "旧ノート.md");
        assert_eq!(a.target, "新ノート.md");
        assert_eq!(a.subpath, b.subpath);
        assert!(a.subpath.is_some());
        assert_eq!(a.reference, b.reference);
        assert_eq!(a.embed, b.embed);
    }
    assert_eq!(after.headings, before.headings);
    assert_eq!(
        after.tags.iter().map(|t| &t.name).collect::<Vec<_>>(),
        vec!["タグ"]
    );
}

#[test]
fn frontmatter_quotes_and_comments() {
    // 引用符の中のカンマ区切り
    let text = "---\ntags: \"a, b\"\n---\n";
    let tags = parse_note(text).tags;
    assert_eq!(
        tags.iter().map(|t| at(text, &t.range)).collect::<Vec<_>>(),
        vec!["a", "b"]
    );
    // フロー形式の後のコメント
    assert_eq!(
        tag_names("---\ntags: [a, \"#b\", 'c, d'] # comment\n---\n"),
        vec!["a", "b"]
    );
    // キーの行のコメント、リストの中の空行とコメント行
    assert_eq!(
        tag_names(
            "---\ntags: # comment\n  - x\n\n  # comment\n# 行頭のコメント\n  - \"#y\" # 後ろのコメント\n  - 'z' \nother: [w]\n---\n"
        ),
        vec!["x", "y", "z"]
    );
    // 引用符の中の # はコメントではない（tag キーでも同じ）
    assert_eq!(tag_names("---\ntag: 'a,#b' # c\n---\n"), vec!["a", "b"]);
    assert_eq!(tag_names("---\ntag: \"#単独\"\n---\n"), vec!["単独"]);
    assert_eq!(
        tag_names("---\ntag: # c\n  - \"#p\"\n  - q\n---\n"),
        vec!["p", "q"]
    );
    // 引用符が閉じていない値・閉じていないフロー形式は無視する
    assert!(tag_names("---\ntags: \"a\ntag: [b\n---\n").is_empty());
}

#[test]
fn frontmatter_tag_ranges_with_quotes_and_crlf() {
    let text = "---\r\ntags: [\"#一\", '二']\r\ntag:\r\n  - \"三\"  # c\r\n---\r\n";
    let tags = parse_note(text).tags;
    assert_eq!(
        tags.iter()
            .map(|t| (t.name.as_str(), at(text, &t.range)))
            .collect::<Vec<_>>(),
        vec![
            ("一", "一".to_string()),
            ("二", "二".to_string()),
            ("三", "三".to_string())
        ]
    );
}

#[test]
fn link_text_with_math_html_and_code_containing_bracket() {
    let text = "[$x]$](old.md) [<span title=\"]\">x</span>](old2.md) [`]`](old3.md) [a&#93;b](old4.md) [$[[w]] #t$](old5.md)";
    let note = parse_note(text);
    let got: Vec<(String, String)> = note
        .links
        .iter()
        .map(|l| (l.target.clone(), at(text, &l.target_range)))
        .collect();
    assert_eq!(
        got,
        vec![
            ("old.md".into(), "old.md".into()),
            ("old2.md".into(), "old2.md".into()),
            ("old3.md".into(), "old3.md".into()),
            ("old4.md".into(), "old4.md".into()),
            ("old5.md".into(), "old5.md".into()),
        ]
    );
    // 数式の中の Wiki リンク・タグは抽出しない
    assert!(note.tags.is_empty());
}

#[test]
fn image_alt_with_math_bracket() {
    let text = "![$a]$](i.png)";
    let link = &parse_note(text).links[0];
    assert!(link.embed);
    assert_eq!(at(text, &link.target_range), "i.png");
}

/// 長さ 1〜n のバッククォート列を a で区切って並べた表示文
fn backtick_runs_link(n: usize) -> String {
    let mut s = String::from("[");
    for k in 1..=n {
        s.push_str(&"`".repeat(k));
        s.push('a');
    }
    s.push_str("](x.md)");
    s
}

/// `text` を `times` 回続けて解析した時間
fn parse_time(text: &str, times: usize) -> std::time::Duration {
    let start = std::time::Instant::now();
    let mut links = 0;
    for _ in 0..times {
        links += parse_note(text).links.len();
    }
    let elapsed = start.elapsed();
    assert_eq!(links, times);
    elapsed
}

#[test]
fn unclosed_backtick_runs_take_linear_time() {
    // N を 4 倍にすると入力は約 16 倍になる。修正前の実装（表示文の再走査）は
    // 入力の 1.5 乗ほどで増え、1 バイトあたりの時間が約 4 倍になる。
    // 1 バイトあたりの時間の比が 2 倍未満なら線形とみなす（線形の実装では約 0.8）。
    // 重い PC では、小さい入力と大きい入力を別の時に測ると、混み具合の違いで比が大きくゆれる。
    // そこで、小さい入力を入力の比の回数だけ続けて解析して測りの長さを大きい入力とそろえ、
    // 大きい入力とすぐ続けて測る。この組を順を替えながら 9 回測り、組ごとの比の中央の値で
    // 比べる。9 組のうち 5 組以上の比が 2 未満なら通る。線形の実装の比はふだん 2 より十分小さいので、
    // 負荷で比が 2 以上になった組が 4 組までなら落ちない
    let small = backtick_runs_link(250);
    let large = backtick_runs_link(1000);
    let repeat = (large.len() as f64 / small.len() as f64).round() as usize;
    let small_bytes = (small.len() * repeat) as f64;
    let large_bytes = large.len() as f64;
    parse_time(&small, 1);
    parse_time(&large, 1);
    let mut ratios: Vec<f64> = (0..9)
        .map(|round| {
            let (t_small, t_large) = if round % 2 == 0 {
                let s = parse_time(&small, repeat);
                (s, parse_time(&large, 1))
            } else {
                let l = parse_time(&large, 1);
                (parse_time(&small, repeat), l)
            };
            (t_large.as_secs_f64() / large_bytes) / (t_small.as_secs_f64() / small_bytes).max(1e-15)
        })
        .collect();
    ratios.sort_by(f64::total_cmp);
    let median = ratios[ratios.len() / 2];
    assert!(
        median < 2.0,
        "1 バイトあたりの時間の比の中央の値={median:.2}（組ごと：{ratios:.2?}。small={} bytes を {repeat} 回、large={} bytes）",
        small.len(),
        large.len()
    );
}

#[test]
fn multiline_heading_keeps_spaces() {
    assert_eq!(
        heading_list(
            "Heading\ncontinued\n---\n\n行1  \n行2\n===\n\n# a   b\u{3000}c\n\n行\r\n続き\r\n---\r\n"
        ),
        vec![
            (2, "Heading continued".to_string()),
            (1, "行1 行2".to_string()),
            (1, "a b c".to_string()),
            (2, "行 続き".to_string()),
        ]
    );
}

#[test]
fn heading_normalization_matches_link_subpath() {
    assert_eq!(normalize_heading("  a \t b\n\u{3000}c  "), "a b c");
    assert_eq!(normalize_heading("Abc"), "Abc");
    let text = "設定の\n説明\n---\n\n[[ノート#設定の  説明]]\n";
    let note = parse_note(text);
    let subpath = note.links[0].subpath.as_deref().unwrap_or_default();
    assert_eq!(normalize_heading(subpath), note.headings[0].text);
}

// ---------------------------------------------------------------------------
// フロントマターのフロー形式
// ---------------------------------------------------------------------------

/// (タグ名, 原文の範囲の文字列) の一覧
fn frontmatter_tag_spans(text: &str) -> Vec<(String, String)> {
    parse_note(text)
        .tags
        .iter()
        .filter(|t| t.source == TagSource::Frontmatter)
        .map(|t| (t.name.clone(), at(text, &t.range)))
        .collect()
}

#[test]
fn quote_inside_flow_item_is_plain_text() {
    // 要素の途中の引用符は通常の文字。無効なタグ名の要素だけを除く
    assert_eq!(tag_names("---\ntags: [can't, a]\n---\n"), vec!["a"]);
    assert_eq!(tag_names("---\ntags: [a, can't, b]\n---\n"), vec!["a", "b"]);
    assert_eq!(tag_names("---\ntags: [a, b, can't]\n---\n"), vec!["a", "b"]);
    assert_eq!(
        tag_names("---\ntags: [x\"y, 'q', z]\n---\n"),
        vec!["q", "z"]
    );
    // 文字列のカンマ区切りでも同じ
    assert_eq!(tag_names("---\ntags: can't, a\n---\n"), vec!["a"]);
}

#[test]
fn quoted_flow_item_ranges() {
    let text = "---\ntags: [ \"#日本\" , 'b''c', '仕事/会議' ]\n---\n";
    assert_eq!(
        frontmatter_tag_spans(text),
        vec![
            ("日本".to_string(), "日本".to_string()),
            ("仕事/会議".to_string(), "仕事/会議".to_string()),
        ]
    );
}

#[test]
fn multiline_flow_sequence() {
    let text = "---\ntags: [a,\n  b, # コメント\n  \"c\"\n  ]\ntitle: x\ntag: [d]\n---\n本文\n";
    assert_eq!(
        frontmatter_tag_spans(text),
        vec![
            ("a".to_string(), "a".to_string()),
            ("b".to_string(), "b".to_string()),
            ("c".to_string(), "c".to_string()),
            ("d".to_string(), "d".to_string()),
        ]
    );
    // CRLF・コメント行・閉じ括弧の後のコメント
    let crlf =
        "---\r\ntags: [\r\n  一, # c\r\n  # 行のコメント\r\n  '二',\r\n  三\r\n] # 後\r\n---\r\n";
    assert_eq!(
        frontmatter_tag_spans(crlf),
        vec![
            ("一".to_string(), "一".to_string()),
            ("二".to_string(), "二".to_string()),
            ("三".to_string(), "三".to_string()),
        ]
    );
    // 閉じ括弧が無ければフロー形式のリストは無視する（ほかのキーは読む）
    assert_eq!(tag_names("---\ntags: [a,\n  b\ntag: c\n---\n"), vec!["c"]);
}

#[test]
fn escaped_value_in_double_quotes_is_skipped() {
    // 既知の制限：二重引用符の中のエスケープは復号しない。その要素だけを除く
    assert_eq!(
        tag_names("---\ntags: [\"\\u65E5\", a, \"x\\\"y\", b]\n---\n"),
        vec!["a", "b"]
    );
    assert_eq!(
        tag_names("---\ntags:\n  - \"\\u65E5\"\n  - c\n---\n"),
        vec!["c"]
    );
}

// ---------------------------------------------------------------------------
// エディタ（TypeScript）と共通のテストデータ（tests/fixtures/syntax-cases.json）
// ---------------------------------------------------------------------------

/// 共通のテストデータ。エディタの構文拡張（src/lib/editor/syntax/）も同じものを読む
const SYNTAX_CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../tests/fixtures/syntax-cases.json"
));

/// 数式（`$...$`・`$$...$$`）の原文を現れた順に返す
fn math_spans(text: &str) -> Vec<String> {
    Parser::new_ext(text, markdown_options())
        .into_offset_iter()
        .filter(|(e, _)| matches!(e, Event::InlineMath(_) | Event::DisplayMath(_)))
        .map(|(_, r)| at(text, &r))
        .collect()
}

/// Wiki リンク・埋め込みの原文を現れた順に返す
fn wiki_spans(text: &str) -> Vec<String> {
    parse_note(text)
        .links
        .iter()
        .filter(|l| l.kind == LinkKind::Wiki)
        .map(|l| at(text, &l.range))
        .collect()
}

#[test]
fn shared_syntax_cases_match_index() {
    let data: serde_json::Value =
        serde_json::from_str(SYNTAX_CASES).expect("JSON として読めること");
    let cases = data["cases"].as_array().expect("cases があること");
    assert!(!cases.is_empty());
    let strings = |v: &serde_json::Value| -> Vec<String> {
        v.as_array()
            .expect("文字列の配列であること")
            .iter()
            .map(|s| s.as_str().expect("文字列であること").to_string())
            .collect()
    };
    let mut failures = Vec::new();
    for case in cases {
        let name = case["name"].as_str().expect("name があること");
        let text = case["text"].as_str().expect("text があること");
        let math = math_spans(text);
        let links = wiki_spans(text);
        if math != strings(&case["math"]) || links != strings(&case["links"]) {
            failures.push(format!(
                "{name}: text={text:?} math={math:?} links={links:?}"
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "共通のテストデータと違う：\n{}",
        failures.join("\n")
    );
}
