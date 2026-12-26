//! リンクの書き換えの計画（A6）の単体テスト。メモリ上の索引だけを使う（ディスクには触れない）。
//! ディスクの書き換え・指紋の照合・保存は `fs_ops::relink` のテストで確かめる。

use super::*;
use crate::ipc::commands::LinkEdit;

fn p(s: &str) -> VaultPath {
    VaultPath(s.into())
}

fn fp() -> Fingerprint {
    Fingerprint {
        modified: "1".into(),
        size: 1,
        sha256: "x".into(),
    }
}

/// ノート（本文つき）とファイル（添付・空のノート）を入れた索引
fn index_of(notes: &[(&str, &str)], files: &[&str]) -> Index {
    let mut index = Index::default();
    for f in files {
        index.add_file(&p(f));
    }
    for (path, text) in notes {
        index.upsert_note(NoteIndex::new(p(path), (*text).into(), fp()));
    }
    index
}

fn relocation(from: &str, to: &str) -> Relocation {
    Relocation {
        from: p(from),
        to: p(to),
    }
}

/// 移動の前の索引から計画する（`rename_entry`）
fn plan_before(index: &Index, from: &str, to: &str, open: &[OpenNote]) -> RelinkPlan {
    let r = relocation(from, to);
    plan_in(
        index,
        &r,
        Stage::BeforeMove,
        &open_notes_of(&r, Stage::BeforeMove, open),
    )
}

/// 書き換えた後の本文（移動後のパス, 本文）。`index` は計画に使った索引
fn rewritten(index: &Index, r: &Relocation, plan: &RelinkPlan) -> Vec<(String, String)> {
    plan.notes
        .iter()
        .map(|n| {
            let source = index
                .note(&n.path)
                .or_else(|| index.note(&r.backward(&n.path).unwrap_or(n.path.clone())))
                .unwrap();
            (
                n.path.0.clone(),
                apply_edits(&source.text, &n.edits).unwrap(),
            )
        })
        .collect()
}

/// 移動の前の索引で計画し、書き換えた後の本文を返す（開いているノートなし）
fn rename(index: &Index, from: &str, to: &str) -> Vec<(String, String)> {
    let plan = plan_before(index, from, to, &[]);
    assert!(plan.not_updated.is_empty(), "{:?}", plan.not_updated);
    assert!(plan.open_note_edits.is_empty());
    rewritten(index, &relocation(from, to), &plan)
}

fn pairs(v: &[(&str, &str)]) -> Vec<(String, String)> {
    v.iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect()
}

// ───────────── Wiki リンク ─────────────

#[test]
fn wiki_links_keep_heading_alias_embed_and_extension() {
    let index = index_of(
        &[
            ("b.md", "# B\n"),
            (
                "n.md",
                "[[b]] と [[b#見出し]] と [[b|別名]] と [[b#見出し|別名]]\n![[b]] ![[B.md]] [[ b ]] [[f/x]]\n",
            ),
        ],
        &["f/x.md"],
    );
    assert_eq!(
        rename(&index, "b.md", "c.md"),
        pairs(&[(
            "n.md",
            "[[c]] と [[c#見出し]] と [[c|別名]] と [[c#見出し|別名]]\n![[c]] ![[c.md]] [[ c ]] [[f/x]]\n"
        )])
    );
}

#[test]
fn wiki_path_links_stay_paths_and_name_links_survive_folder_moves() {
    let index = index_of(
        &[
            ("b.md", ""),
            ("n.md", "[[b]] [[/b]] [[b.md]]\n"),
            ("m.md", "[[f/c]] [[F/C|別名]] [[c]]\n"),
        ],
        &["f/c.md"],
    );
    // 別のフォルダへ移すだけ：ファイル名だけのリンクは変わらない。最上位からのパスは新しいパス
    assert_eq!(
        rename(&index, "b.md", "g/b.md"),
        pairs(&[("n.md", "[[b]] [[/g/b]] [[b.md]]\n")])
    );
    // パス付きのリンクを最上位へ移す：`/` を付けてパスのまま（ファイル名で探すリンクにしない）
    assert_eq!(
        rename(&index, "f/c.md", "c.md"),
        pairs(&[("m.md", "[[/c]] [[/c|別名]] [[c]]\n")])
    );
}

#[test]
fn wiki_name_link_becomes_path_when_new_name_is_ambiguous() {
    let index = index_of(&[("a.md", ""), ("n.md", "[[a]] [[a|別名]]\n")], &["g/c.md"]);
    assert_eq!(
        rename(&index, "a.md", "c.md"),
        pairs(&[("n.md", "[[/c]] [[/c|別名]]\n")])
    );
    assert_eq!(
        rename(&index, "a.md", "h/c.md"),
        pairs(&[("n.md", "[[h/c]] [[h/c|別名]]\n")])
    );
}

#[test]
fn wiki_link_becomes_markdown_when_name_cannot_be_written() {
    let index = index_of(
        &[
            ("b.md", ""),
            ("sub/n.md", "[[b]] [[b#見出し|別名]] ![[b]] [[b#見出し]]\n"),
        ],
        &[],
    );
    assert_eq!(
        rename(&index, "b.md", "b#1 [x].md"),
        pairs(&[(
            "sub/n.md",
            "[b#1 \\[x\\]](../b%231%20%5Bx%5D.md) [別名](../b%231%20%5Bx%5D.md#見出し) ![b#1 \\[x\\]](../b%231%20%5Bx%5D.md) [b#1 \\[x\\]](../b%231%20%5Bx%5D.md#見出し)\n"
        )])
    );
    // 同じフォルダなら `./` を付ける（ファイル名で探すリンクにしない）
    let index = index_of(&[("b.md", ""), ("n.md", "[[b|x]]\n")], &[]);
    assert_eq!(
        rename(&index, "b.md", "a]b.md"),
        pairs(&[("n.md", "[x](./a%5Db.md)\n")])
    );
}

#[test]
fn attachments_keep_their_extension() {
    let index = index_of(
        &[("n.md", "![[img.png]] ![](img.png) ![](f/img.png)\n")],
        &["f/img.png"],
    );
    assert_eq!(
        rename(&index, "f/img.png", "f/pic.png"),
        pairs(&[("n.md", "![[pic.png]] ![](pic.png) ![](f/pic.png)\n")])
    );
}

// ───────────── Markdown リンク ─────────────

#[test]
fn markdown_links_keep_heading_reference_and_relative_form() {
    let index = index_of(
        &[
            ("b.md", ""),
            (
                "md.md",
                "[x](b.md) [y](b.md#%E8%A6%8B%E5%87%BA%E3%81%97) ![z](./b.md) [w](b)\n\n[参照][id] [もう一度][id]\n\n[id]: b.md \"題\"\n",
            ),
            ("sub/rel.md", "[up](../b.md) [up2](<../b.md>)\n"),
        ],
        &[],
    );
    assert_eq!(
        rename(&index, "b.md", "c.md"),
        pairs(&[
            (
                "md.md",
                "[x](c.md) [y](c.md#%E8%A6%8B%E5%87%BA%E3%81%97) ![z](./c.md) [w](c)\n\n[参照][id] [もう一度][id]\n\n[id]: c.md \"題\"\n"
            ),
            ("sub/rel.md", "[up](../c.md) [up2](<../c.md>)\n"),
        ])
    );
    // フォルダへ移す：ファイル名だけのリンクはそのまま、相対パスは新しい相対パス
    assert_eq!(
        rename(&index, "b.md", "sub/deep/b.md"),
        pairs(&[
            (
                "md.md",
                "[x](b.md) [y](b.md#%E8%A6%8B%E5%87%BA%E3%81%97) ![z](./sub/deep/b.md) [w](b)\n\n[参照][id] [もう一度][id]\n\n[id]: b.md \"題\"\n"
            ),
            ("sub/rel.md", "[up](deep/b.md) [up2](<deep/b.md>)\n"),
        ])
    );
}

#[test]
fn markdown_links_encode_like_the_original() {
    let index = index_of(
        &[
            ("dir/あ b.md", ""),
            (
                "dir/src.md",
                "[1](%E3%81%82%20b.md) [2](./あ%20b.md#見出し) [3](<あ b.md>)\n",
            ),
        ],
        &[],
    );
    assert_eq!(
        rename(&index, "dir/あ b.md", "dir/新 #2(1).md"),
        pairs(&[(
            "dir/src.md",
            "[1](%E6%96%B0%20%232%281%29.md) [2](./新%20%232%281%29.md#見出し) [3](<新 %232(1).md>)\n"
        )])
    );
}

#[test]
fn markdown_name_link_becomes_relative_when_ambiguous() {
    let index = index_of(&[("a.md", ""), ("sub/n.md", "[x](a.md)\n")], &["g/c.md"]);
    assert_eq!(
        rename(&index, "a.md", "c.md"),
        pairs(&[("sub/n.md", "[x](../c.md)\n")])
    );
}

// ───────────── 移動したノートの中のリンク ─────────────

#[test]
fn relative_links_inside_moved_note_are_fixed() {
    let index = index_of(
        &[
            ("b.md", ""),
            (
                "sub/n.md",
                "[up](../b.md) [[b]] [x](b.md) [self](./n.md) [[n]] [なし](../無い.md)\n",
            ),
        ],
        &[],
    );
    assert_eq!(
        rename(&index, "sub/n.md", "other/deep/n.md"),
        pairs(&[(
            "other/deep/n.md",
            "[up](../../b.md) [[b]] [x](b.md) [self](./n.md) [[n]] [なし](../無い.md)\n"
        )])
    );
    // 同じフォルダの中での名前変更：相対パスはそのまま、自分を指すリンクは新しい名前
    assert_eq!(
        rename(&index, "sub/n.md", "sub/m.md"),
        pairs(&[(
            "sub/m.md",
            "[up](../b.md) [[b]] [x](b.md) [self](./m.md) [[m]] [なし](../無い.md)\n"
        )])
    );
}

#[test]
fn folder_move_rewrites_outside_links_and_outward_links_only() {
    let index = index_of(
        &[
            ("b.md", ""),
            ("f/c.md", "[d](d.md) [d2](./d.md) [[f/d]] [up](../b.md)\n"),
            ("f/d.md", "[c](sub/../c.md)\n"),
            ("n.md", "[[f/c]] [x](f/c.md) [[c]] ![](f/img.png)\n"),
        ],
        &["f/img.png"],
    );
    assert_eq!(
        rename(&index, "f", "g/f2"),
        pairs(&[
            (
                "g/f2/c.md",
                "[d](d.md) [d2](./d.md) [[g/f2/d]] [up](../../b.md)\n"
            ),
            (
                "n.md",
                "[[g/f2/c]] [x](g/f2/c.md) [[c]] ![](g/f2/img.png)\n"
            ),
        ])
    );
}

// ───────────── 対象にしないリンク ─────────────

#[test]
fn ambiguous_unresolved_external_and_code_links_are_left() {
    let index = index_of(
        &[
            ("b.md", ""),
            (
                "n.md",
                "[[dup]] [[b]] [[無い]] [e](https://example.com/b.md) `[[b]]`\n```\n[[b]]\n```\n[[#見出し]]\n",
            ),
        ],
        &["f/dup.md", "g/dup.md"],
    );
    assert_eq!(
        rename(&index, "f/dup.md", "f/dup2.md"),
        Vec::<(String, String)>::new()
    );
    assert_eq!(
        rename(&index, "b.md", "c.md"),
        pairs(&[(
            "n.md",
            "[[dup]] [[c]] [[無い]] [e](https://example.com/b.md) `[[b]]`\n```\n[[b]]\n```\n[[#見出し]]\n"
        )])
    );
}

#[test]
fn many_links_on_one_line_and_many_lines() {
    let line = "[[b]] [x](b.md) [[b|y]] ";
    let text = format!("{}\n{}\n", line.repeat(50), line.repeat(3));
    let expected = text.replace("[[b", "[[c").replace("(b.md)", "(c.md)");
    let index = index_of(&[("b.md", ""), ("n.md", &text)], &[]);
    let plan = plan_before(&index, "b.md", "c.md", &[]);
    assert_eq!(plan.notes[0].edits.len(), 159);
    assert_eq!(
        rewritten(&index, &relocation("b.md", "c.md"), &plan),
        pairs(&[("n.md", &expected)])
    );
}

// ───────────── 開いているノート ─────────────

#[test]
fn open_notes_get_editor_edits_instead_of_disk_writes() {
    let index = index_of(
        &[
            ("b.md", ""),
            ("open.md", "[[b]] を参照\n"),
            (
                "clean.md",
                "前\r\n[x](b.md) [[b|別]]\r\n\r\n[id]: b.md\r\n[r][id]\r\n",
            ),
            ("closed.md", "[[b]]\n"),
            ("self.md", "[[self]] [up](./b.md)\n"),
        ],
        &[],
    );
    let open = vec![
        // 未保存の内容がある：その本文で探す（索引に無いリンクも）
        OpenNote {
            path: p("open.md"),
            unsaved_text: Some("1 行目を追加\n[[b]] を参照 [[b#h]]\n".into()),
        },
        // 未保存の内容が無い：索引の本文で探す
        OpenNote {
            path: p("clean.md"),
            unsaved_text: None,
        },
        // 移動するノート自身（移動前のパスで渡す）
        OpenNote {
            path: p("self.md"),
            unsaved_text: None,
        },
        // リンクの無いノート
        OpenNote {
            path: p("無関係.md"),
            unsaved_text: Some("何もない\n".into()),
        },
    ];
    let plan = plan_before(&index, "b.md", "f/c.md", &open);
    let r = relocation("b.md", "f/c.md");
    assert_eq!(
        rewritten(&index, &r, &plan),
        pairs(&[("closed.md", "[[c]]\n")])
    );
    let edit = |line: u32, text: &str, original: &str, replacement: &str| LinkEdit {
        at: LineRef {
            line,
            line_text: text.into(),
        },
        original: original.into(),
        replacement: replacement.into(),
    };
    assert_eq!(
        plan.open_note_edits,
        vec![
            OpenNoteEdits {
                path: p("clean.md"),
                // 行ごとに 1 件。original はその行全体
                edits: vec![
                    edit(
                        2,
                        "[x](b.md) [[b|別]]",
                        "[x](b.md) [[b|別]]",
                        "[x](c.md) [[c|別]]"
                    ),
                    edit(4, "[id]: b.md", "[id]: b.md", "[id]: c.md"),
                ],
            },
            OpenNoteEdits {
                path: p("open.md"),
                edits: vec![edit(
                    2,
                    "[[b]] を参照 [[b#h]]",
                    "[[b]] を参照 [[b#h]]",
                    "[[c]] を参照 [[c#h]]"
                )],
            },
            OpenNoteEdits {
                path: p("self.md"),
                edits: vec![edit(
                    1,
                    "[[self]] [up](./b.md)",
                    "[[self]] [up](./b.md)",
                    "[[self]] [up](./f/c.md)"
                )],
            },
        ]
    );
    assert!(plan.not_updated.is_empty());
    // 開いている移動するノート自身（移動前のパスで渡した）：移動後のパスで、相対パスのリンクの書き換えを返す
    let r2 = relocation("self.md", "f/self.md");
    let plan = plan_in(
        &index,
        &r2,
        Stage::BeforeMove,
        &open_notes_of(&r2, Stage::BeforeMove, &open),
    );
    assert_eq!(
        plan.open_note_edits,
        vec![OpenNoteEdits {
            path: p("f/self.md"),
            edits: vec![edit(
                1,
                "[[self]] [up](./b.md)",
                "[[self]] [up](./b.md)",
                "[[self]] [up](../b.md)"
            )],
        }]
    );
}

#[test]
fn reference_definition_edit_starts_at_line_start() {
    let index = index_of(
        &[("b.md", ""), ("n.md", "[r][id]\n\n[id]: sub/b.md\n")],
        &["sub/b.md"],
    );
    let open = vec![OpenNote {
        path: p("n.md"),
        unsaved_text: None,
    }];
    let plan = plan_before(&index, "sub/b.md", "sub/c.md", &open);
    assert_eq!(
        plan.open_note_edits[0].edits,
        vec![LinkEdit {
            at: LineRef {
                line: 3,
                line_text: "[id]: sub/b.md".into(),
            },
            original: "[id]: sub/b.md".into(),
            replacement: "[id]: sub/c.md".into(),
        }]
    );
}

// ───────────── 移動の後（もう一度試す） ─────────────

#[test]
fn after_move_plan_matches_before_move_plan() {
    let notes = [
        ("b.md", ""),
        ("n.md", "[[b]] [x](./b.md)\n"),
        ("sub/m.md", "[up](../b.md) [[b|別]]\n"),
        ("f/c.md", "[up](../n.md) [[b]]\n"),
    ];
    let before = index_of(&notes, &[]);
    let r = relocation("f", "g/f");
    let plan_b = plan_in(&before, &r, Stage::BeforeMove, &HashMap::new());

    // 移動の後の索引（移動したノートは移動後のパス）
    let mut after = index_of(&notes, &[]);
    after.rename(&p("f"), &p("g/f"));
    let all = [p("n.md"), p("sub/m.md"), p("g/f/c.md")];
    let plan_a = plan_in(&after, &r, Stage::AfterMove(&all), &HashMap::new());
    assert_eq!(plan_a.notes, plan_b.notes);
    assert_eq!(
        rewritten(&after, &r, &plan_a),
        pairs(&[("g/f/c.md", "[up](../../n.md) [[b]]\n")])
    );

    // ファイルの名前変更の後：渡したノートだけ。移動前のパスで渡してもよい。無いノートは notFound
    let r = relocation("b.md", "c.md");
    let mut after = index_of(&notes, &[]);
    after.rename(&p("b.md"), &p("c.md"));
    let asked = [p("sub/m.md"), p("無い.md")];
    let plan = plan_in(&after, &r, Stage::AfterMove(&asked), &HashMap::new());
    assert_eq!(
        rewritten(&after, &r, &plan),
        // `f/c.md` があるので、ファイル名だけでは一意に指せない
        pairs(&[("sub/m.md", "[up](../c.md) [[/c|別]]\n")])
    );
    assert_eq!(
        plan.not_updated,
        vec![LinkUpdateIssue {
            path: p("無い.md"),
            reason: LinkUpdateSkipReason::NotFound,
        }]
    );
    // 一度書き換えたノートをもう一度試しても、何も変えない
    let mut done = index_of(&notes, &[]);
    done.rename(&p("b.md"), &p("c.md"));
    done.upsert_note(NoteIndex::new(
        p("sub/m.md"),
        "[up](../c.md) [[/c|別]]\n".into(),
        fp(),
    ));
    let plan = plan_in(&done, &r, Stage::AfterMove(&asked[..1]), &HashMap::new());
    assert_eq!(plan, RelinkPlan::default());
}

#[test]
fn case_only_rename() {
    let index = index_of(&[("b.md", ""), ("n.md", "[[b]] [x](./b.md)\n")], &[]);
    assert_eq!(
        rename(&index, "b.md", "B.md"),
        pairs(&[("n.md", "[[B]] [x](./B.md)\n")])
    );
}

// ───────────── 部品 ─────────────

#[test]
fn relocated_view_moves_files_and_hides_destination() {
    let index = index_of(&[], &["a/x.md", "a/y.md", "b.md", "c/x.md"]);
    let from = p("a");
    let to = p("z/a2");
    let view = Relocated {
        base: &index,
        from: &from,
        to: &to,
    };
    let mut named = view.files_named("x.md");
    named.sort();
    assert_eq!(named, vec![p("c/x.md"), p("z/a2/x.md")]);
    assert_eq!(view.file_at("z/a2/y.md"), Some(p("z/a2/y.md")));
    assert_eq!(view.file_at("a/y.md"), None);
    assert_eq!(view.file_at("b.md"), Some(p("b.md")));

    // ファイルの名前変更：新しい名前で見つかり、古い名前では見つからない
    let from = p("b.md");
    let to = p("q/新.md");
    let view = Relocated {
        base: &index,
        from: &from,
        to: &to,
    };
    assert_eq!(view.files_named("b.md"), Vec::<VaultPath>::new());
    assert_eq!(view.files_named("新.md"), vec![p("q/新.md")]);
    assert_eq!(view.file_at("q/新.md"), Some(p("q/新.md")));
}

#[test]
fn encoding_and_relative_paths() {
    assert_eq!(
        encode_segment("a b#%()<>[]\\|`&\u{7}あ", Style::default()),
        "a%20b%23%25%28%29%3C%3E%5B%5D%5C%7C%60%26%07あ"
    );
    assert_eq!(
        encode_segment(
            "a b(あ)",
            Style {
                angle: true,
                non_ascii: true
            }
        ),
        "a b(%E3%81%82)"
    );
    assert_eq!(relative_path("", "a/b.md"), "a/b.md");
    assert_eq!(relative_path("a", "a/b.md"), "b.md");
    assert_eq!(relative_path("a/x", "a/b.md"), "../b.md");
    assert_eq!(relative_path("X/y", "x/y/z.md"), "z.md");
    assert_eq!(relative_path("p", "q.md"), "../q.md");
    assert!(wiki_safe("f/a b"));
    assert!(!wiki_safe("a#b") && !wiki_safe("a|b") && !wiki_safe("a]") && !wiki_safe("f/ a"));
    assert_eq!(
        apply_edits(
            "abcdef",
            &[
                TextEdit {
                    range: 1..2,
                    replacement: "XX".into()
                },
                TextEdit {
                    range: 4..6,
                    replacement: String::new()
                }
            ]
        ),
        Some("aXXcd".into())
    );
    assert_eq!(
        apply_edits(
            "あ",
            &[TextEdit {
                range: 1..2,
                replacement: String::new()
            }]
        ),
        None
    );
}

// ───────────── openNoteEdits の当てはめ・再試行のパス ─────────────

/// 画面と同じ当てはめ（IPC 契約 3.5）：`at.line` の行で `original` を最初の一致で探して `replacement` に置き換える
fn apply_like_editor(text: &str, edits: &[LinkEdit]) -> String {
    let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
    for e in edits {
        let i = usize::try_from(e.at.line).unwrap() - 1;
        let pos = lines[i].find(&e.original).expect("original が行に無い");
        lines[i].replace_range(pos..pos + e.original.len(), &e.replacement);
    }
    lines.join("\n")
}

/// 同じ行のインラインコードに同じ文字列があっても、当てはめるとリンクだけが変わる。同じ行に複数のリンク
#[test]
fn open_note_edits_do_not_touch_code_with_the_same_text() {
    let text =
        "`[[b]]` [[b]] と `[x](b.md)` [x](b.md) [[b|別]]\n前 `[[b]]`\n[[b]] `[[b]]` [[b#h]]\n";
    let index = index_of(&[("b.md", ""), ("n.md", text)], &[]);
    let open = vec![OpenNote {
        path: p("n.md"),
        unsaved_text: None,
    }];
    let plan = plan_before(&index, "b.md", "c.md", &open);
    let edits = &plan.open_note_edits[0].edits;
    // 書き換えのある行ごとに 1 件（2 行目は書き換えが無い）。original はその行全体
    assert_eq!(
        edits.iter().map(|e| e.at.line).collect::<Vec<_>>(),
        vec![1, 3]
    );
    assert!(edits.iter().all(|e| e.original == e.at.line_text));
    assert_eq!(
        apply_like_editor(text, edits),
        "`[[b]]` [[c]] と `[x](b.md)` [x](c.md) [[c|別]]\n前 `[[b]]`\n[[c]] `[[b]]` [[c#h]]\n"
    );
}

/// 再試行（移動の後）：移動元のパスに新しく作られた別のノートを、移動済みのノートと取り違えない。
/// `b.md` → `c.md` の後、`c.md` の中の自己リンク `[[b]]` の書き換えが前回できなかった。移動元に別の `b.md` ができた
#[test]
fn retry_does_not_confuse_a_new_note_at_the_old_path() {
    let r = relocation("b.md", "c.md");
    let mut index = index_of(&[("b.md", "[[b]] 自分\n")], &[]);
    index.rename(&p("b.md"), &p("c.md"));
    index.upsert_note(NoteIndex::new(p("b.md"), "新しい b\n".into(), fp()));
    let asked = [p("c.md")];
    let retry = |open: &[OpenNote]| {
        let stage = Stage::AfterMove(&asked);
        plan_in(&index, &r, stage, &open_notes_of(&r, stage, open))
    };
    let new_b = OpenNote {
        path: p("b.md"),
        unsaved_text: Some("UNRELATED [[c]]\n".into()),
    };
    let moved_c = OpenNote {
        path: p("c.md"),
        unsaved_text: Some("未保存 [[b]] 自分\n".into()),
    };
    let c_edit = OpenNoteEdits {
        path: p("c.md"),
        edits: vec![LinkEdit {
            at: LineRef {
                line: 1,
                line_text: "未保存 [[b]] 自分".into(),
            },
            original: "未保存 [[b]] 自分".into(),
            replacement: "未保存 [[c]] 自分".into(),
        }],
    };

    // 移動元（新しい b.md）だけを開いている：c.md は閉じているので、索引の本文で書き換える（b.md の未保存の
    // 本文を使わない）
    let plan = retry(std::slice::from_ref(&new_b));
    assert!(plan.open_note_edits.is_empty() && plan.not_updated.is_empty());
    assert_eq!(
        rewritten(&index, &r, &plan),
        pairs(&[("c.md", "[[c]] 自分\n")])
    );

    // 移動先（c.md）だけを開いている：その未保存の本文で編集を返す
    let plan = retry(std::slice::from_ref(&moved_c));
    assert!(plan.notes.is_empty() && plan.not_updated.is_empty());
    assert_eq!(plan.open_note_edits, vec![c_edit.clone()]);

    // 両方を開いている：c.md は c.md の未保存の本文で
    let plan = retry(&[new_b, moved_c]);
    assert!(plan.notes.is_empty() && plan.not_updated.is_empty());
    assert_eq!(plan.open_note_edits, vec![c_edit]);

    // 移動前のパスを notes に渡しても読み替えない（今の b.md は別のノートで、書き換えるリンクが無い）
    let old = [p("b.md")];
    let stage = Stage::AfterMove(&old);
    let plan = plan_in(&index, &r, stage, &open_notes_of(&r, stage, &[]));
    assert_eq!(plan, RelinkPlan::default());
}

// ───────────── 複数行にまたがるリンク ─────────────

/// 開いているノートの複数行にまたがるリンクの書き換えを計画する（`b.md` を `a#c.md` にする。`#` を含むので
/// Wiki リンクを Markdown リンクに変える）
fn plan_open_multiline(index_text: &str, unsaved: Option<&str>) -> RelinkPlan {
    let index = index_of(&[("b.md", ""), ("n.md", index_text)], &[]);
    let open = vec![OpenNote {
        path: p("n.md"),
        unsaved_text: unsaved.map(str::to_string),
    }];
    plan_before(&index, "b.md", "a#c.md", &open)
}

/// 返す編集は、どれも 1 行の中で当てはめられる行全体の編集である
fn assert_fits_editor_line(edits: &[LinkEdit]) {
    for e in edits {
        assert!(!e.original.contains(['\r', '\n']), "{e:?}");
        assert!(!e.replacement.contains(['\r', '\n']), "{e:?}");
        assert_eq!(e.original, e.at.line_text);
    }
}

fn multiline_issue(plan: &RelinkPlan, lines: &str) {
    assert_eq!(plan.not_updated.len(), 1, "{:?}", plan.not_updated);
    assert_eq!(plan.not_updated[0].path, p("n.md"));
    match &plan.not_updated[0].reason {
        LinkUpdateSkipReason::Failed { message } => {
            assert!(message.contains(&format!("（{lines} 行目）")), "{message}")
        }
        other => panic!("failed でない: {other:?}"),
    }
}

#[test]
fn review_multiline_links_fit_editor_line() {
    // 複数行のリンクだけ：編集は返さず、理由つきで notUpdated に入れる
    let plan = plan_open_multiline("[[b|first\nsecond]]\n", None);
    assert!(
        plan.open_note_edits.is_empty(),
        "{:?}",
        plan.open_note_edits
    );
    assert!(plan.notes.is_empty());
    multiline_issue(&plan, "1");

    // 通常のリンクとの併記：複数行のリンクが触れる行（同じ行の通常のリンクを含む）は書き換えず、ほかの行の
    // 編集は返す
    let text = "前 [[b]]\n[[b|first\nsecond]] [[b]]\n`[[b]]` [[b]] 後\n";
    let plan = plan_open_multiline(text, None);
    multiline_issue(&plan, "2");
    let edits = &plan.open_note_edits[0].edits;
    assert_fits_editor_line(edits);
    assert_eq!(
        edits.iter().map(|e| e.at.line).collect::<Vec<_>>(),
        vec![1, 4]
    );
    assert_eq!(
        apply_like_editor(text, edits),
        "前 [a#c](./a%23c.md)\n[[b|first\nsecond]] [[b]]\n`[[b]]` [a#c](./a%23c.md) 後\n"
    );
}

/// 改行コードの違い：索引の本文が CRLF、未保存の本文が LF のどちらでも、1 行の中の編集だけを返す
#[test]
fn multiline_links_with_crlf_and_lf() {
    let crlf = "前 [[b]]\r\n[[b|first\r\nsecond]] [[b]]\r\n後 [[b]]\r\n";
    let lf = crlf.replace("\r\n", "\n");
    for plan in [
        // 未保存の内容が無い：索引の本文（CRLF）で
        plan_open_multiline(crlf, None),
        // 未保存の内容（エディタの本文。LF）がある：その本文で
        plan_open_multiline(crlf, Some(&lf)),
    ] {
        multiline_issue(&plan, "2");
        let edits = &plan.open_note_edits[0].edits;
        assert_fits_editor_line(edits);
        assert_eq!(
            edits
                .iter()
                .map(|e| (e.at.line, e.replacement.as_str()))
                .collect::<Vec<_>>(),
            vec![(1, "前 [a#c](./a%23c.md)"), (4, "後 [a#c](./a%23c.md)")]
        );
        assert_eq!(
            apply_like_editor(&lf, edits),
            "前 [a#c](./a%23c.md)\n[[b|first\nsecond]] [[b]]\n後 [a#c](./a%23c.md)\n"
        );
    }

    // 書き換える範囲が 1 行に収まる複数行のリンク（Wiki のまま書ける名前）は、その行の編集を返す
    let index = index_of(&[("b.md", ""), ("n.md", crlf)], &[]);
    let open = vec![OpenNote {
        path: p("n.md"),
        unsaved_text: None,
    }];
    let plan = plan_before(&index, "b.md", "c.md", &open);
    assert!(plan.not_updated.is_empty());
    let edits = &plan.open_note_edits[0].edits;
    assert_fits_editor_line(edits);
    assert_eq!(
        apply_like_editor(&lf, edits),
        "前 [[c]]\n[[c|first\nsecond]] [[c]]\n後 [[c]]\n"
    );
}

/// 閉じているノートは、複数行にまたがるリンクもバイトの範囲で書き換える（改行コードを保つ）
#[test]
fn closed_note_rewrites_multiline_links() {
    let crlf = "前 [[b]]\r\n[[b|first\r\nsecond]] [[b]]\r\n";
    let index = index_of(&[("b.md", ""), ("n.md", crlf)], &[]);
    assert_eq!(
        rename(&index, "b.md", "a#c.md"),
        pairs(&[(
            "n.md",
            "前 [a#c](./a%23c.md)\r\n[first\r\nsecond](./a%23c.md) [a#c](./a%23c.md)\r\n"
        )])
    );
}

// ───────────── 表の中のリンク（TB1、設計書 9.3.1 の 5） ─────────────

/// 製品の索引と同じ pulldown-cmark の設定（`parse::markdown_options` と同じ）で解析した、表の行ごとのセルの数
fn table_row_cells(text: &str) -> Vec<usize> {
    use pulldown_cmark::{Event, Options, Parser, Tag};
    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_MATH
        | Options::ENABLE_WIKILINKS;
    let mut rows = Vec::new();
    for event in Parser::new_ext(text, options) {
        match event {
            Event::Start(Tag::TableHead | Tag::TableRow) => rows.push(0),
            Event::Start(Tag::TableCell) => {
                if let Some(n) = rows.last_mut() {
                    *n += 1;
                }
            }
            _ => {}
        }
    }
    rows
}

/// 表の中の `[[旧\|表示]]` は、リンク先の範囲だけを書き換えるので `\|` と表示名・ほかのセルが残る
#[test]
fn table_links_keep_escaped_pipe() {
    let text =
        "| a | b | c |\n|---|---|---|\n| [[b\\|表示]] | [[b#見出し\\|表示]] | ![[b.png\\|100]] |\n";
    let index = index_of(&[("b.md", ""), ("n.md", text)], &["b.png"]);
    assert_eq!(
        rename(&index, "b.md", "c.md"),
        pairs(&[(
            "n.md",
            "| a | b | c |\n|---|---|---|\n| [[c\\|表示]] | [[c#見出し\\|表示]] | ![[b.png\\|100]] |\n"
        )])
    );
    assert_eq!(
        rename(&index, "b.png", "d.png"),
        pairs(&[(
            "n.md",
            "| a | b | c |\n|---|---|---|\n| [[b\\|表示]] | [[b#見出し\\|表示]] | ![[d.png\\|100]] |\n"
        )])
    );
}

/// 開いているノートの行ごとの編集でも、置き換えた行が同じ形になる
#[test]
fn table_links_in_open_notes_keep_escaped_pipe() {
    let line = "| [[b\\|表示]] | x |";
    let text = format!("| a | b |\n|---|---|\n{line}\n");
    let index = index_of(&[("b.md", ""), ("n.md", &text)], &[]);
    let open = vec![OpenNote {
        path: p("n.md"),
        unsaved_text: None,
    }];
    let plan = plan_before(&index, "b.md", "c.md", &open);
    assert!(plan.not_updated.is_empty(), "{:?}", plan.not_updated);
    assert_eq!(plan.open_note_edits.len(), 1);
    let after = apply_like_editor(&text, &plan.open_note_edits[0].edits);
    assert_eq!(after, "| a | b |\n|---|---|\n| [[c\\|表示]] | x |\n");
}

/// Wiki リンクで書けない名前になって Markdown リンクに変えるとき、表示文の `|` を `\|` にして、表の列の数を保つ
#[test]
fn table_link_becoming_markdown_escapes_pipe_in_text() {
    let text = "| a | b |\n|---|---|\n| [[b\\|表\\|示]] | x |\n";
    let index = index_of(&[("b.md", ""), ("n.md", text)], &[]);
    let out = rename(&index, "b.md", "b#1.md");
    assert_eq!(out.len(), 1);
    let after = &out[0].1;
    // 製品の解析で、表の形（見出しの行とデータの行がそれぞれ 2 セル）が変わらない
    assert_eq!(table_row_cells(text), vec![2, 2]);
    assert_eq!(table_row_cells(after), vec![2, 2], "{after}");
    // 書き換えた行は 1 つの Markdown リンクとして読め、新しいノートを指し、表示文は元の `表|示`
    let links = parse::parse_note(after).links;
    assert_eq!(links.len(), 1, "{links:?}");
    assert_eq!(links[0].kind, parse::LinkKind::Markdown, "{links:?}");
    assert!(after.contains("](./b%231.md)"), "{after}");
    let row = after.lines().nth(2).unwrap();
    let link_text = &row[row.find('[').unwrap() + 1..row.find("](").unwrap()];
    // 表示名の中の 2 つ目の `\|` は、EarlyMD の画面では表の中・外とも `表\|示` と出る（Obsidian は表の中で `表|示`）。
    // 書き換えでは画面の表示を変えないよう、`\` と `|` をそれぞれエスケープして `表\|示` と出る表示文にする
    assert_eq!(link_text, "表\\\\\\|示", "{row}");
}
