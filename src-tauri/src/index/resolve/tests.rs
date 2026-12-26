//! リンク解決（設計書 11.3）の単体テスト。ファイルは使わない（メモリ上の索引に当てはめる）

use super::*;
use crate::index::{parse, Index};
use serde_json::Value;

fn p(s: &str) -> VaultPath {
    VaultPath(s.into())
}

/// ファイルだけを入れた索引
fn index_with(files: &[&str]) -> Index {
    let mut index = Index::default();
    for f in files {
        index.add_file(&p(f));
    }
    index
}

// ───────────── 共通のテストデータ（モックと同じ） ─────────────

/// 共通のテストデータ。モック（src/lib/ipc/mock/resolve.test.ts）も同じものを読む
const CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../tests/fixtures/link-resolution-cases.json"
));

#[test]
fn shared_link_resolution_cases() {
    let data: Value = serde_json::from_str(CASES).unwrap();
    let files: Vec<&str> = data["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f.as_str().unwrap())
        .collect();
    let index = index_with(&files);
    let cases = data["cases"].as_array().unwrap();
    assert!(cases.len() >= 40, "テストデータが読めている");
    let mut failures = Vec::new();
    for case in cases {
        let kind: LinkKind = serde_json::from_value(case["kind"].clone()).unwrap();
        let target = case["target"].as_str().unwrap();
        let source = p(case["source"].as_str().unwrap());
        let got = serde_json::to_value(resolve_link(target, kind, &source, &index)).unwrap();
        if got != case["expected"] {
            failures.push(format!(
                "{}: {target:?}（{kind:?}、{}）\n  期待：{}\n  結果：{got}",
                case["note"], source.0, case["expected"]
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

// ───────────── 部品 ─────────────

#[test]
fn decode_component_matches_decode_uri_component() {
    assert_eq!(decode_component("a%20b"), "a b");
    assert_eq!(decode_component("%E6%97%A5%E6%9C%AC"), "日本");
    assert_eq!(decode_component("%e6%97%a5"), "日");
    // 1 回だけ
    assert_eq!(decode_component("%2523"), "%23");
    // 不正な並び・UTF-8 として不正なら全体を元のまま
    assert_eq!(decode_component("%zz%20"), "%zz%20");
    assert_eq!(decode_component("a%2"), "a%2");
    assert_eq!(decode_component("%"), "%");
    assert_eq!(decode_component("%E3%81%20"), "%E3%81%20");
    assert_eq!(decode_component("%C0%80"), "%C0%80");
    // デコードしない文字はそのまま
    assert_eq!(decode_component("日本 語"), "日本 語");
}

#[test]
fn ends_with_md_ignores_case() {
    assert!(ends_with_md("a.md"));
    assert!(ends_with_md("dir/A.MD"));
    assert!(ends_with_md(".md"));
    assert!(!ends_with_md("a.png"));
    assert!(!ends_with_md("2026.11.17 会議"));
    assert!(!ends_with_md("md"));
    assert!(!ends_with_md("日"));
}

#[test]
fn resolve_relative_pops_and_rejects_escape() {
    assert_eq!(
        resolve_relative("dir", "./a.md").as_deref(),
        Some("dir/a.md")
    );
    assert_eq!(
        resolve_relative("dir/sub", "../a.md").as_deref(),
        Some("dir/a.md")
    );
    assert_eq!(resolve_relative("", "a//b.md").as_deref(), Some("a/b.md"));
    assert_eq!(resolve_relative("", "../a.md"), None);
    assert_eq!(resolve_relative("dir", "%2E%2E/%2E%2E/a.md"), None);
}

fn wanted(md: &str, raw: Option<&str>) -> Wanted {
    Wanted {
        md: md.into(),
        raw: raw.map(str::to_string),
    }
}

#[test]
fn queries_do_not_depend_on_files() {
    let src = p("dir/b.md");
    assert_eq!(
        query_for("A", LinkKind::Wiki, &src),
        LinkQuery::Name(wanted("A.md", Some("A")))
    );
    assert_eq!(
        query_for("A.MD", LinkKind::Wiki, &src),
        LinkQuery::Name(wanted("A.MD", None))
    );
    assert_eq!(
        query_for("x/y.png", LinkKind::Wiki, &src),
        LinkQuery::Path(wanted("x/y.png.md", Some("x/y.png")))
    );
    assert_eq!(
        query_for("./y", LinkKind::Markdown, &src),
        LinkQuery::Path(wanted("dir/y.md", Some("dir/y")))
    );
    // そのままの名前がパス検証を通らなければ、.md を付けた名前だけを探す
    assert_eq!(
        query_for("a.", LinkKind::Wiki, &src),
        LinkQuery::Name(wanted("a..md", None))
    );
    assert_eq!(query_for("", LinkKind::Wiki, &src), LinkQuery::SameNote);
    assert_eq!(
        query_for("a%2Fb", LinkKind::Markdown, &src),
        LinkQuery::Unresolvable
    );
    // キーは大文字・小文字を揃え、探す順に並ぶ
    assert_eq!(
        LinkQuery::Name(wanted("Ä.png.md", Some("Ä.png"))).keys(),
        vec![
            QueryKey::Name("ä.png.md".into()),
            QueryKey::Name("ä.png".into())
        ]
    );
    assert!(LinkQuery::SameNote.keys().is_empty());
}

/// 同じ規則で、ファイルが増えると候補が変わる（索引を作り直さなくても解決し直せる）
#[test]
fn candidates_follow_current_files() {
    let mut index = index_with(&["a.md"]);
    let src = p("x.md");
    let r = resolve_link("a", LinkKind::Wiki, &src, &index);
    assert_eq!(r.candidates, vec![p("a.md")]);
    index.add_file(&p("sub/A.md"));
    let r = resolve_link("a", LinkKind::Wiki, &src, &index);
    assert_eq!(r.candidates, vec![p("a.md"), p("sub/A.md")]);
    // 表示用の綴りのまま返す
    assert_eq!(r.candidates[1].0, "sub/A.md");
    index.remove(&p("a.md"));
    index.remove(&p("sub"));
    let r = resolve_link("a", LinkKind::Wiki, &src, &index);
    assert!(r.candidates.is_empty());
    assert_eq!(r.create_path, Some(p("a.md")));
}

// ───────────── 索引の Markdown リンク（抽出のリンク先） ─────────────

/// 抽出（B1）の `Link::dest`（エスケープと文字参照を解き、URL デコード前）。
/// 名前付き参照は HTML の名前すべて（Markdown の規則）で、未定義の名前は文字のまま残る
#[test]
fn markdown_dest_handles_escapes_and_references() {
    let cases = [
        (r"[x](a\(b\).md)", "a(b).md"),
        (r"[x](a\b.md)", r"a\b.md"),
        ("[x](a&amp;b.md)", "a&b.md"),
        ("[x](a&eacute;.md)", "aé.md"),
        ("[x](a&#233;&#xE9;.md)", "aéé.md"),
        ("[x](a&nosuch;.md)", "a&nosuch;.md"),
        ("[x](a&b.md)", "a&b.md"),
        ("[x](a&#37;2F.md)", "a%2F.md"),
        ("[x](a&#x2F;b)", "a/b"),
        ("[x](a%20b.md#%E8%A6%8B)", "a%20b.md"),
        (
            "[x][r]

[r]: <d&eacute; e.md>",
            "dé e.md",
        ),
    ];
    for (md, dest) in cases {
        let parsed = parse::parse_note(md);
        let link = parsed.links.first().unwrap();
        assert_eq!(link.dest, dest, "{md}");
        // 区切りごとに 1 回デコードすると、抽出がデコードしたリンク先と一致する（同じ文字列を見ている）
        let decoded: Vec<String> = link.dest.split('/').map(decode_component).collect();
        assert_eq!(decoded.join("/"), link.target, "{md}");
    }
}

/// 区切りを隠したリンクは、文字参照やエスケープで書かれていても解決しない
#[test]
fn hidden_separators_in_markdown_dest_are_unresolvable() {
    for md in [
        "[x](sub%2Ftarget.md)",
        "[x](sub&#37;2Ftarget.md)",
        r"[x](sub\%2Ftarget.md)",
        "[x](sub&percnt;5Ctarget.md)",
    ] {
        let parsed = parse::parse_note(md);
        let link = parsed.links.first().unwrap();
        assert_eq!(
            query_for(&link.dest, LinkKind::Markdown, &p("src.md")),
            LinkQuery::Unresolvable,
            "{md}"
        );
    }
}

/// 見出しだけのリンクも、リンク元に共通のパス検証をかける
#[test]
fn same_note_link_validates_source() {
    let index = Index::default();
    for source in [
        "../outside.md",
        ".obsidian/config.md",
        "C:/outside.md",
        "a?.md",
        "",
    ] {
        for (target, kind) in [
            ("#h", LinkKind::Wiki),
            ("#h", LinkKind::Markdown),
            ("", LinkKind::Wiki),
        ] {
            let r = resolve_link(target, kind, &p(source), &index);
            assert!(
                r.candidates.is_empty() && r.create_path.is_none(),
                "{source} {target}"
            );
        }
    }
    let r = resolve_link("#h", LinkKind::Wiki, &p("dir/ok.md"), &index);
    assert_eq!(r.candidates, vec![p("dir/ok.md")]);
}
