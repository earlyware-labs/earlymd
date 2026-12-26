//! `preview_rename`（A5）の単体テスト。
//!
//! 数え方はメモリ上の索引で、コマンドの本体（パスの検証・作成中・再走査中の「不正確」）はテスト用の一時フォルダ
//! （`%TEMP%\earlymd-a5-test-*`）の中の Vault で確かめる。一時フォルダは終わったら消す。

use super::super::{build, Fingerprint, Index, IndexReadyPayload, IndexSink, NoteIndex};
use super::*;
use crate::ipc::events::{ChangeOrigin, VaultChange};
use crate::ipc::types::EntryKind;
use crate::ipc::types::FileEntry;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

fn p(s: &str) -> VaultPath {
    VaultPath(s.into())
}

fn fp() -> Fingerprint {
    Fingerprint {
        modified: "0".into(),
        size: 0,
        sha256: String::new(),
    }
}

/// ノート（本文つき）とファイルを入れた索引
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

/// 影響を (リンク元, [(行番号, 行の文字列)]) の並びにする
fn impact(index: &Index, target: &str) -> Vec<(String, Vec<(u32, String)>)> {
    index
        .links_into(&p(target))
        .into_iter()
        .map(|s| {
            (
                s.path.0,
                s.links.into_iter().map(|l| (l.line, l.line_text)).collect(),
            )
        })
        .collect()
}

/// 影響を受けるリンクの総数
fn total(index: &Index, target: &str) -> usize {
    index
        .links_into(&p(target))
        .iter()
        .map(|s| s.links.len())
        .sum()
}

fn lines(v: &[(u32, &str)]) -> Vec<(u32, String)> {
    v.iter().map(|(n, s)| (*n, s.to_string())).collect()
}

// ───────────── 数え方（ノート 1 件） ─────────────

#[test]
fn counts_wiki_markdown_heading_alias_embed_and_reference_links() {
    let index = index_of(
        &[
            ("b.md", "# B\n## 見出し\n"),
            (
                "wiki.md",
                "[[b]] と [[b#見出し]] と [[b|別名]] と [[b#見出し|別名]]\n![[b]] ![[B.md]]\n",
            ),
            (
                "md.md",
                "[x](b.md) [y](b.md#%E8%A6%8B%E5%87%BA%E3%81%97) ![z](./b.md)\n\n[参照][id]\n\n[id]: b.md\n",
            ),
            ("sub/rel.md", "[up](../b.md) [[b]]\n"),
            (
                "none.md",
                "[[c]] [x](c.md) [ext](https://example.com/b.md) `[[b]]`\n```\n[[b]]\n```\n",
            ),
        ],
        &[],
    );
    assert_eq!(
        impact(&index, "b.md"),
        vec![
            (
                "md.md".into(),
                lines(&[
                    (
                        1,
                        "[x](b.md) [y](b.md#%E8%A6%8B%E5%87%BA%E3%81%97) ![z](./b.md)"
                    ),
                    (
                        1,
                        "[x](b.md) [y](b.md#%E8%A6%8B%E5%87%BA%E3%81%97) ![z](./b.md)"
                    ),
                    (
                        1,
                        "[x](b.md) [y](b.md#%E8%A6%8B%E5%87%BA%E3%81%97) ![z](./b.md)"
                    ),
                    (3, "[参照][id]"),
                ])
            ),
            (
                "sub/rel.md".into(),
                lines(&[(1, "[up](../b.md) [[b]]"), (1, "[up](../b.md) [[b]]")])
            ),
            (
                "wiki.md".into(),
                lines(&[
                    (
                        1,
                        "[[b]] と [[b#見出し]] と [[b|別名]] と [[b#見出し|別名]]"
                    ),
                    (
                        1,
                        "[[b]] と [[b#見出し]] と [[b|別名]] と [[b#見出し|別名]]"
                    ),
                    (
                        1,
                        "[[b]] と [[b#見出し]] と [[b|別名]] と [[b#見出し|別名]]"
                    ),
                    (
                        1,
                        "[[b]] と [[b#見出し]] と [[b|別名]] と [[b#見出し|別名]]"
                    ),
                    (2, "![[b]] ![[B.md]]"),
                    (2, "![[b]] ![[B.md]]"),
                ])
            ),
        ]
    );
    assert_eq!(total(&index, "b.md"), 12);
    // 大文字・小文字を区別しない
    assert_eq!(total(&index, "B.MD"), 12);
}

#[test]
fn same_note_links_are_not_counted_but_self_links_are() {
    let index = index_of(
        &[
            (
                "a.md",
                "# 見出し\n[[#見出し]] [x](#見出し) [[a]] [[a#見出し]]\n",
            ),
            ("other.md", "[[#見出し]]\n"),
        ],
        &[],
    );
    // 同じノートの中を指すリンクは数えない。ノート自身の名前で指すリンクは、名前を変えると切れるので数える
    assert_eq!(
        impact(&index, "a.md"),
        vec![(
            "a.md".into(),
            lines(&[
                (2, "[[#見出し]] [x](#見出し) [[a]] [[a#見出し]]"),
                (2, "[[#見出し]] [x](#見出し) [[a]] [[a#見出し]]"),
            ])
        )]
    );
}

#[test]
fn attachments_are_counted() {
    let index = index_of(
        &[(
            "n.md",
            "![[図.png]]\n![図](図.png)\n[[図.png|別名]]\n![[図.png.md]]\n",
        )],
        &["図.png"],
    );
    // `![[図.png.md]]` は `.md` で終わるので `図.png` を探さない
    assert_eq!(
        impact(&index, "図.png"),
        vec![(
            "n.md".into(),
            lines(&[
                (1, "![[図.png]]"),
                (2, "![図](図.png)"),
                (3, "[[図.png|別名]]")
            ])
        )]
    );
}

#[test]
fn target_without_links_or_not_in_index_is_empty() {
    let index = index_of(&[("a.md", "[[b]]\n"), ("b.md", "")], &[]);
    assert!(index.links_into(&p("a.md")).is_empty());
    assert!(index.links_into(&p("無い.md")).is_empty());
    assert!(index.links_into(&p("無いフォルダ")).is_empty());
}

// ───────────── 同名のノート ─────────────

#[test]
fn ambiguous_name_links_are_not_counted_but_path_links_are() {
    let index = index_of(
        &[
            ("a/foo.md", ""),
            ("b/foo.md", ""),
            (
                "n.md",
                "[[foo]] [x](foo.md)\n[[a/foo]] [[a/foo#h|別名]] [y](a/foo.md) ![[a/foo]]\n[[b/foo]]\n",
            ),
            ("a/rel.md", "[z](foo.md) [w](./foo.md)\n"),
        ],
        &[],
    );
    // `[[foo]]`・`[x](foo.md)`（パスを含まない Markdown リンクもファイル名で探す）は候補 2 件なので数えない。
    // a/rel.md の `[z](foo.md)` も同じ（パスを含まないのでファイル名で探す）。
    // `[w](./foo.md)` はリンク元のフォルダからの相対パスなので a/foo.md に決まる
    assert_eq!(
        impact(&index, "a/foo.md"),
        vec![
            (
                "a/rel.md".into(),
                lines(&[(1, "[z](foo.md) [w](./foo.md)")])
            ),
            (
                "n.md".into(),
                lines(&[
                    (2, "[[a/foo]] [[a/foo#h|別名]] [y](a/foo.md) ![[a/foo]]"),
                    (2, "[[a/foo]] [[a/foo#h|別名]] [y](a/foo.md) ![[a/foo]]"),
                    (2, "[[a/foo]] [[a/foo#h|別名]] [y](a/foo.md) ![[a/foo]]"),
                    (2, "[[a/foo]] [[a/foo#h|別名]] [y](a/foo.md) ![[a/foo]]"),
                ])
            ),
        ]
    );
    assert_eq!(total(&index, "b/foo.md"), 1);
    // フォルダ a を移すときも、候補 2 件の `[[foo]]`・`[z](foo.md)` は数えない
    assert_eq!(total(&index, "a"), 5);
}

#[test]
fn unique_name_links_are_counted_and_other_notes_are_not() {
    // a/foo.md だけが foo という名前。名前で探すリンクは a/foo.md に決まる
    let index = index_of(
        &[
            ("a/foo.md", ""),
            ("b/bar.md", ""),
            ("n.md", "[[foo]] [[foo|別名]] [[bar]]\n"),
        ],
        &[],
    );
    assert_eq!(total(&index, "a/foo.md"), 2);
    // 変更対象を指していないリンクは、移動で解決が変わるもの（b/bar.md を foo.md に名前変更すると `[[foo]]` が
    // 候補 2 件になる）でも数えない（設計書 11.4 の 1：変更対象を指すリンクを集める）
    assert_eq!(
        impact(&index, "b/bar.md"),
        vec![("n.md".into(), lines(&[(1, "[[foo]] [[foo|別名]] [[bar]]")]))]
    );
}

#[test]
fn note_name_and_attachment_with_same_base_resolve_to_note_first() {
    // `[[x]]` は x.md を先に探す。x（拡張子なし）は x.md が無いときだけ
    let index = index_of(&[("x.md", ""), ("n.md", "[[x]] ![[x]]\n")], &["d/x"]);
    assert_eq!(total(&index, "x.md"), 2);
    assert_eq!(total(&index, "d/x"), 0);
}

// ───────────── フォルダの移動 ─────────────

#[test]
fn folder_counts_links_to_all_notes_and_attachments_under_it() {
    let index = index_of(
        &[
            (
                "proj/a.md",
                "[[b]] [[proj/b]] [b](b.md) [o](../outside.md)\n",
            ),
            ("proj/sub/b.md", ""),
            ("proj/b.md", "[[a]]\n![[図.png]]\n"),
            ("projX/c.md", "[[c]]\n"),
            (
                "outside.md",
                "[[a]] [[proj/sub/b]] [x](proj/a.md)\n![[図.png]] [[c]]\n",
            ),
            ("deep/n.md", "[r](../proj/sub/b.md) [[sub/b]]\n"),
        ],
        &["proj/図.png", "proj/empty.txt"],
    );
    // b は proj/b.md と proj/sub/b.md の 2 件あるので `[[b]]` は数えない。`[b](b.md)` も名前で探すので数えない。
    // `[[sub/b]]` は最上位からのパスなので見つからない。projX（名前の先頭が同じ別のフォルダ）は含めない。
    // proj の外を指す `[o](../outside.md)` は数えない
    assert_eq!(
        impact(&index, "proj"),
        vec![
            (
                "deep/n.md".into(),
                lines(&[(1, "[r](../proj/sub/b.md) [[sub/b]]")])
            ),
            (
                "outside.md".into(),
                lines(&[
                    (1, "[[a]] [[proj/sub/b]] [x](proj/a.md)"),
                    (1, "[[a]] [[proj/sub/b]] [x](proj/a.md)"),
                    (1, "[[a]] [[proj/sub/b]] [x](proj/a.md)"),
                    (2, "![[図.png]] [[c]]"),
                ])
            ),
            (
                "proj/a.md".into(),
                lines(&[(1, "[[b]] [[proj/b]] [b](b.md) [o](../outside.md)")])
            ),
            (
                "proj/b.md".into(),
                lines(&[(1, "[[a]]"), (2, "![[図.png]]")])
            ),
        ]
    );
    assert_eq!(total(&index, "proj"), 8);
    // 大文字・小文字を区別しない
    assert_eq!(total(&index, "PROJ"), 8);
    // 配下のフォルダだけを移す
    assert_eq!(
        impact(&index, "proj/sub"),
        vec![
            (
                "deep/n.md".into(),
                lines(&[(1, "[r](../proj/sub/b.md) [[sub/b]]")])
            ),
            (
                "outside.md".into(),
                lines(&[(1, "[[a]] [[proj/sub/b]] [x](proj/a.md)")])
            ),
        ]
    );
    // 名前の先頭が同じ別のフォルダ
    assert_eq!(
        impact(&index, "projX"),
        vec![
            ("outside.md".into(), lines(&[(2, "![[図.png]] [[c]]")])),
            ("projX/c.md".into(), lines(&[(1, "[[c]]")])),
        ]
    );
}

#[test]
fn mock_flow_example_agrees() {
    // モックの代表的な流れ（src/lib/ipc/mock/flows.test.ts「名前変更 → リンク更新」）と同じ件数になる
    let index = index_of(
        &[
            ("b.md", "# B\n"),
            (
                "閉じたノート.md",
                "前 [[b]] と [[b#見出し|別名]]\r\n後 ![[b]]\r\n",
            ),
            ("開いたノート.md", "[[b]] を参照\n"),
            ("sub/相対.md", "[相対](../b.md)\n"),
        ],
        &[],
    );
    let sources = index.links_into(&p("b.md"));
    assert_eq!(total(&index, "b.md"), 5);
    assert_eq!(
        sources
            .iter()
            .map(|s| s.path.0.as_str())
            .collect::<Vec<_>>(),
        // キーの順（「閉」U+9589 は「開」U+958B より前）
        ["sub/相対.md", "閉じたノート.md", "開いたノート.md"]
    );
}

// ───────────── コマンドの本体（一時フォルダの Vault） ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// テスト用の一時フォルダの Vault。落とすと全体を消す
struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = std::env::temp_dir().join(format!(
            "earlymd-a5-test-{}-{}-{nanos}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(base.join("vault")).unwrap();
        Sandbox { base }
    }

    fn write(&self, rel: &str, bytes: &[u8]) {
        let path = self.base.join("vault").join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fn open(&self) -> (Arc<Vault>, Vec<FileEntry>) {
        let vault = Vault::open(self.base.join("vault").to_str().unwrap()).unwrap();
        let entries = vault.scan().unwrap().entries;
        (Arc::new(vault), entries)
    }
}

impl Sandbox {
    /// Vault の番号（`VaultInfo.session`）を決めて開く
    fn open_as(&self, session: u64) -> (Arc<Vault>, Vec<FileEntry>) {
        let mut vault = Vault::open(self.base.join("vault").to_str().unwrap()).unwrap();
        vault.set_session_for_test(session);
        let entries = vault.scan().unwrap().entries;
        (Arc::new(vault), entries)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

struct NullSink;

impl IndexSink for NullSink {
    fn ready(&self, _: IndexReadyPayload) {}
}

/// 索引を作り終えた `Indexes`
fn ready_indexes(vault: &Arc<Vault>, entries: &[FileEntry]) -> Indexes {
    let indexes = Indexes::default();
    indexes.begin(Arc::clone(vault));
    indexes.finish(vault, build(vault, entries), &NullSink);
    indexes
}

fn args(from: &str, to: &str) -> PreviewRenameArgs {
    PreviewRenameArgs {
        from: p(from),
        to: p(to),
    }
}

/// 一時フォルダの Vault の例：ノート・フォルダ・添付・同名のノート
fn sample() -> Sandbox {
    let sb = Sandbox::new();
    sb.write("b.md", "# B\n## 見出し\n".as_bytes());
    sb.write(
        "n.md",
        "[[b]] [[b#見出し|別名]] ![[b]]\r\n[x](b.md) [参照][id]\r\n\r\n[id]: b.md\r\n[[dup]] [[f/dup]] [[f/c]]\r\n"
            .as_bytes(),
    );
    sb.write("f/c.md", "[[n]] [up](../b.md)\n".as_bytes());
    sb.write("f/dup.md", b"");
    sb.write("g/dup.md", b"");
    sb.write("f/img.png", b"\x89PNG");
    sb.write("img.md", "![[img.png]]\n".as_bytes());
    sb
}

#[test]
fn preview_counts_note_and_folder_on_disk() {
    let sb = sample();
    let (vault, entries) = sb.open();
    let indexes = ready_indexes(&vault, &entries);

    let note = preview_rename_in(&vault, &indexes, &args("b.md", "新/b2.md")).unwrap();
    assert!(note.accurate);
    assert_eq!(note.total, 6);
    assert_eq!(
        note.sources
            .iter()
            .map(|s| (s.path.0.as_str(), s.links.len()))
            .collect::<Vec<_>>(),
        [("f/c.md", 1), ("n.md", 5)]
    );
    let n = &note.sources[1].links;
    assert_eq!(
        n.iter().map(|l| l.line).collect::<Vec<_>>(),
        [1, 1, 1, 2, 2]
    );
    assert_eq!(n[0].line_text, "[[b]] [[b#見出し|別名]] ![[b]]");

    // フォルダ：配下のノート（f/c.md・f/dup.md）と添付（f/img.png）を指すリンク。
    // `[[dup]]` は f/dup.md と g/dup.md の 2 件あるので数えない
    let folder = preview_rename_in(&vault, &indexes, &args("f", "h/f")).unwrap();
    assert!(folder.accurate);
    assert_eq!(folder.total, 3);
    assert_eq!(
        folder
            .sources
            .iter()
            .map(|s| (s.path.0.as_str(), s.links.len()))
            .collect::<Vec<_>>(),
        [("img.md", 1), ("n.md", 2)]
    );
    // 実体と違う大文字・小文字で渡しても同じ
    let upper = preview_rename_in(&vault, &indexes, &args("F", "h/f")).unwrap();
    assert_eq!(upper.total, 3);
}

#[test]
fn preview_while_index_is_building_is_inaccurate_not_an_error() {
    let sb = sample();
    let (vault, entries) = sb.open();
    let indexes = Indexes::default();
    // 作成を始める前・作成中は、0 件・不正確として答える（indexNotReady にしない）
    let before = preview_rename_in(&vault, &indexes, &args("b.md", "c.md")).unwrap();
    assert_eq!(
        (before.total, before.sources.len(), before.accurate),
        (0, 0, false)
    );
    indexes.begin(Arc::clone(&vault));
    let building = preview_rename_in(&vault, &indexes, &args("b.md", "c.md")).unwrap();
    assert!(!building.accurate);
    // 作成中でもパスの検証はする
    assert!(matches!(
        preview_rename_in(&vault, &indexes, &args("無い.md", "c.md")),
        Err(IpcError::NotFound { .. })
    ));
    indexes.finish(&vault, build(&vault, &entries), &NullSink);
    let ready = preview_rename_in(&vault, &indexes, &args("b.md", "c.md")).unwrap();
    assert!(ready.accurate);
    assert_eq!(ready.total, 6);
}

#[test]
fn preview_of_other_vault_index_is_inaccurate() {
    let sb = sample();
    let other = sample();
    let (vault, entries) = sb.open_as(2001);
    let (other_vault, _) = other.open_as(2002);
    let indexes = ready_indexes(&vault, &entries);
    // 索引が別の Vault のもの（Vault を開き直して作成中）なら、その索引で数えない
    let r = preview_rename_in(&other_vault, &indexes, &args("b.md", "c.md")).unwrap();
    assert_eq!((r.total, r.accurate), (0, false));
}

#[test]
fn preview_validates_paths() {
    let sb = sample();
    sb.write(".obsidian/app.json", b"{}");
    sb.write("w/.obsidian/x.json", b"{}");
    let (vault, entries) = sb.open();
    let indexes = ready_indexes(&vault, &entries);
    let call = |from: &str, to: &str| preview_rename_in(&vault, &indexes, &args(from, to));
    let violation = |r: Result<RenamePreview, IpcError>| match r {
        Err(IpcError::InvalidPath { violation, .. }) => Some(violation),
        _ => None,
    };
    // 移動元
    assert_eq!(violation(call("", "x")), Some(PathViolation::VaultRoot));
    assert_eq!(
        violation(call("../x.md", "c.md")),
        Some(PathViolation::OutsideVault)
    );
    assert_eq!(
        violation(call(".obsidian/app.json", "c.md")),
        Some(PathViolation::ObsidianFolder)
    );
    assert_eq!(
        violation(call("w", "w2")),
        Some(PathViolation::ContainsObsidian)
    );
    assert_eq!(
        violation(call("a?.md", "c.md")),
        Some(PathViolation::InvalidName)
    );
    assert!(matches!(
        call("無い.md", "c.md"),
        Err(IpcError::NotFound { .. })
    ));
    // 移動先
    assert_eq!(violation(call("b.md", "")), Some(PathViolation::VaultRoot));
    assert_eq!(
        violation(call("b.md", "../c.md")),
        Some(PathViolation::OutsideVault)
    );
    assert_eq!(
        violation(call("b.md", ".obsidian/b.md")),
        Some(PathViolation::ObsidianFolder)
    );
    assert_eq!(
        violation(call("b.md", "c|d.md")),
        Some(PathViolation::InvalidName)
    );
    // 移動先に同名がある・親フォルダが無いのは rename_entry が知らせる（ここでは件数を返す）
    assert_eq!(call("b.md", "n.md").map(|r| r.total), Ok(6));
    assert_eq!(call("b.md", "無い/フォルダ/b.md").map(|r| r.total), Ok(6));
}

// ───────────── 正確さ：再走査の各段階 ─────────────

/// 件数と正確さ
fn counted(vault: &Vault, indexes: &Indexes) -> (u32, bool) {
    let r = preview_rename_in(vault, indexes, &args("b.md", "c.md")).unwrap();
    (r.total, r.accurate)
}

/// `f` を別のスレッドで動かし、B4 の更新が「ディスクを読み終えて、索引に反映する前」に来たところで止める。
/// 戻り値の送り手を落とすと反映を続け、受け手で終わりを待てる
fn pause_before_commit(
    f: impl FnOnce() + Send + 'static,
) -> (mpsc::Sender<()>, mpsc::Receiver<()>) {
    let (loaded_tx, loaded_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let (done_tx, done_rx) = mpsc::channel();
    std::thread::spawn(move || {
        super::super::sync::AFTER_LOAD.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                let _ = loaded_tx.send(());
                let _ = release_rx.recv_timeout(Duration::from_secs(30));
            }));
        });
        f();
        let _ = done_tx.send(());
    });
    loaded_rx
        .recv_timeout(Duration::from_secs(30))
        .expect("索引の更新が読み取りを終えない");
    (release_tx, done_rx)
}

#[test]
fn accuracy_follows_rescan_until_index_is_reconciled() {
    let sb = sample();
    let (vault, entries) = sb.open();
    let session = vault.info().session;
    let indexes = ready_indexes(&vault, &entries);
    assert_eq!(counted(&vault, &indexes), (6, true));

    // ① started：索引はまだ前のまま。件数は前の索引で数え、不正確
    indexes.rescan_started(session);
    assert_eq!(counted(&vault, &indexes), (6, false));

    // ② 差分：再走査で見つかった変更（vault-changed）は索引に当たるが、再走査中なので不正確のまま
    sb.write("new.md", "[[b]]\n".as_bytes());
    indexes.apply_changes(
        session,
        &[VaultChange::Created {
            path: p("new.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::External,
            created: None,
            modified: None,
        }],
    );
    assert_eq!(counted(&vault, &indexes), (7, false));

    // ③ finished：監視は再走査を終えた（監視のフラグは下りる）が、`finished` の一覧と索引の照合（反映）は
    //    まだ終わっていない。通知に出なかった変更（missed.md）はまだ索引に無い
    sb.write("missed.md", "[x](b.md)\n".as_bytes());
    let finished_entries = vault.scan().unwrap().entries;
    let (release, done) = {
        let indexes = indexes.clone();
        pause_before_commit(move || {
            indexes.rescan_finished(session, &finished_entries);
        })
    };
    // ④ 索引への反映待ち：前の索引の件数で、不正確
    assert_eq!(counted(&vault, &indexes), (7, false));

    // ⑤ 反映が終われば、照合した索引の件数で正確
    drop(release);
    done.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(counted(&vault, &indexes), (8, true));
    // 同じディスクから作り直した索引と同じ件数
    let rebuilt = ready_indexes(&vault, &vault.scan().unwrap().entries);
    assert_eq!(counted(&vault, &rebuilt), (8, true));
}

#[test]
fn accurate_count_is_never_from_an_unreconciled_index() {
    // 数えている間に別のスレッドが再走査の開始と終了（照合）を繰り返しても、件数と正確さは同じロックの中で
    // 決まるので、「再走査を始めた後の、照合前の索引の件数（6）」が正確（true）として返ることはない
    let sb = sample();
    let (vault, entries) = sb.open();
    let session = vault.info().session;
    let indexes = ready_indexes(&vault, &entries);
    sb.write("new.md", "[[b]]\n".as_bytes());
    let entries_after = vault.scan().unwrap().entries;
    // 最初の再走査を始めてから、別のスレッドで繰り返す
    indexes.rescan_started(session);
    let stop = Arc::new(AtomicBool::new(false));
    let toggler = {
        let indexes = indexes.clone();
        let stop = Arc::clone(&stop);
        std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                indexes.rescan_finished(session, &entries_after);
                indexes.rescan_started(session);
            }
            indexes.rescan_finished(session, &entries_after);
        })
    };
    for _ in 0..300 {
        let (total, accurate) = counted(&vault, &indexes);
        if accurate {
            assert_eq!(total, 7);
        }
    }
    stop.store(true, Ordering::SeqCst);
    toggler.join().unwrap();
    assert_eq!(counted(&vault, &indexes), (7, true));
}

// ───────────── 正確さ：Vault の切り替え ─────────────

#[test]
fn accuracy_uses_state_of_the_same_vault_during_switch() {
    let a = sample();
    let b = sample();
    let (vault_a, entries_a) = a.open_as(3001);
    let (vault_b, entries_b) = b.open_as(3002);
    let indexes = ready_indexes(&vault_a, &entries_a);
    assert_eq!(counted(&vault_a, &indexes), (6, true));

    // A の再走査中に、B の監視（別の番号）が再走査を終えても、A は正確にならない
    indexes.rescan_started(3001);
    indexes.rescan_finished(3002, &entries_b);
    assert_eq!(counted(&vault_a, &indexes), (6, false));
    indexes.rescan_finished(3001, &entries_a);
    assert_eq!(counted(&vault_a, &indexes), (6, true));
    // 逆に、B の監視の再走査の開始は A の正確さに影響しない
    indexes.rescan_started(3002);
    assert_eq!(counted(&vault_a, &indexes), (6, true));

    // 切り替えの順（vault.rs の install_linked）：① 索引を B の作成中にする → ② 監視を B にする →
    // ③ 今の Vault を B にする。① の後は、A を取り出していたコマンドは A の結果を返さない（0 件・不正確）。
    // ② で監視だけが B になっても、正確さは索引（B の作成中）から決めるので A を正確とはしない
    indexes.begin(Arc::clone(&vault_b));
    assert_eq!(counted(&vault_a, &indexes), (0, false));
    assert_eq!(counted(&vault_b, &indexes), (0, false));
    // 前の Vault の監視の知らせ（番号 3001）が遅れて届いても、B の索引の状態は変わらない
    indexes.rescan_started(3001);
    indexes.finish(&vault_b, build(&vault_b, &entries_b), &NullSink);
    assert_eq!(counted(&vault_b, &indexes), (6, true));
    assert_eq!(counted(&vault_a, &indexes), (0, false));
    // B 自身の再走査は B を不正確にする
    indexes.rescan_started(3002);
    assert_eq!(counted(&vault_b, &indexes), (6, false));
}

// ───────────── 計算量 ─────────────

/// 時間の目安（デバッグビルドで余裕を持たせた上限。修正前は同名 5,000 件・リンク 5,000 個で約 24 秒）
const TIME_LIMIT: Duration = Duration::from_secs(3);

#[test]
fn many_same_name_notes_and_repeated_ambiguous_queries_are_fast() {
    const N: usize = 5_000;
    let mut index = Index::default();
    for i in 0..N {
        index.upsert_note(NoteIndex::new(
            p(&format!("d{i}/foo.md")),
            String::new(),
            fp(),
        ));
    }
    index.upsert_note(NoteIndex::new(p("source.md"), "[[foo]]\n".repeat(N), fp()));
    let started = Instant::now();
    // 候補 N 件の `[[foo]]` は数えない（ファイルでもフォルダでも）
    assert_eq!(total(&index, "d0/foo.md"), 0);
    assert_eq!(total(&index, "d0"), 0);
    let elapsed = started.elapsed();
    assert!(elapsed < TIME_LIMIT, "{elapsed:?}");
}

#[test]
fn many_links_with_the_same_unique_query_are_fast() {
    const N: usize = 5_000;
    let mut index = Index::default();
    index.upsert_note(NoteIndex::new(p("x/foo.md"), String::new(), fp()));
    // 1 つのノートに同じ問い合わせが N 個と、N 個のノートに 1 個ずつ
    index.upsert_note(NoteIndex::new(p("source.md"), "[[foo]] ".repeat(N), fp()));
    for i in 0..N {
        index.upsert_note(NoteIndex::new(
            p(&format!("s/n{i}.md")),
            "[[x/foo|別名]]".into(),
            fp(),
        ));
    }
    let started = Instant::now();
    let sources = index.links_into(&p("x"));
    let elapsed = started.elapsed();
    assert_eq!(sources.len(), N + 1);
    assert_eq!(sources.iter().map(|s| s.links.len()).sum::<usize>(), 2 * N);
    assert!(elapsed < TIME_LIMIT, "{elapsed:?}");
}

#[test]
fn unique_target_agrees_with_resolved() {
    // 一意かどうかだけを調べる照会が、バックリンクの解決（Index::resolved）と同じ結果になる
    // （同じノートの中を指すリンクは、変更対象を指さないので None）
    let index = index_of(
        &[
            ("a/foo.md", ""),
            ("b/foo.md", ""),
            ("x.md", ""),
            ("v1.2 メモ.md", ""),
            ("Sub/T.md", ""),
            (
                "n.md",
                "[[foo]] [[a/foo]] [[x]] ![[x]] [[x.md]] [[d/x]] [[図.png]] [[図]] [[v1.2 メモ]] [[none]]\n\
                 [a](a/foo.md) [b](./x.md) [c](sub/t.md) [d](Sub%2FT.md) [e](../x.md) [f](#h) [[#h]]\n\
                 [g](図.png) [h](x) [i](%E5%9B%B3.png) [[d]] [j](.) [k](..) [[A/FOO]]\n",
            ),
            ("sub/r.md", "[up](../x.md) [s](../Sub/T.md) [[sub/r]]\n"),
        ],
        &["d/x", "図.png", "図.png.md"],
    );
    let mut checked = 0;
    for note in index.notes() {
        for link in &note.links {
            let expected = match link.query {
                LinkQuery::SameNote => None,
                _ => index.resolved(&link.query, &note.path),
            };
            assert_eq!(
                index.unique_target(&link.query).cloned(),
                expected,
                "{} の {:?}",
                note.path.0,
                link.link
            );
            checked += 1;
        }
    }
    assert!(checked > 20, "{checked}");
}

// ───────────── ファイル名の % エンコード・予約名・Vault の外 ─────────────

/// 影響を (リンク元, 件数) にする
fn per_source(r: &RenamePreview) -> Vec<(&str, usize)> {
    r.sources
        .iter()
        .map(|s| (s.path.0.as_str(), s.links.len()))
        .collect()
}

#[test]
fn percent_encoded_file_names_through_preview() {
    let sb = Sandbox::new();
    sb.write("空 白.md", b"");
    sb.write("a#b.md", b"");
    sb.write("a.md", b"");
    sb.write("%23x.md", b"");
    sb.write("sub/t.md", b"");
    sb.write(
        "n.md",
        concat!(
            // 1 行目：空白。Markdown は 1 回デコード（16 進の大小・拡張子の大小を問わない）、Wiki はデコードしない
            "[1](空%20白.md) [2](%E7%A9%BA%20%E7%99%BD.md) [3](%e7%a9%ba%20%e7%99%bd.MD) [[空 白]] [[空%20白]]\n",
            // 2 行目：二重エンコードは 1 回だけデコードするので別の名前（空%20白.md）になる
            "[4](%25E7%25A9%25BA%2520%25E7%2599%25BD.md) [5](空%2520白.md)\n",
            // 3 行目：# はエンコードすればファイル名、しなければ見出し
            "[6](a%23b.md) [7](a#b.md) [[a#b]] [[a%23b]]\n",
            // 4 行目：%2523 は 1 回のデコードで %23（ファイル名 %23x.md）。Wiki はそのまま
            "[8](%2523x.md) [[%23x]] [9](%23x.md)\n",
            // 5 行目：エンコードした区切り（%2F・%5C、大小）は解決しない。区切りそのもの・大小の違いは解決する
            "[10](sub%2Ft.md) [11](sub%2ft.md) [12](sub%5Ct.md) [13](sub%5ct.md) [14](sub/t.md) [15](SUB/T.MD) [[sub/t]]\n",
        )
        .as_bytes(),
    );
    sb.write(
        "sub/r.md",
        "[up](../空%20白.md) [u2](..%2F空%20白.md)\n".as_bytes(),
    );
    let (vault, entries) = sb.open();
    let indexes = ready_indexes(&vault, &entries);
    let preview = |from: &str| preview_rename_in(&vault, &indexes, &args(from, "z.md")).unwrap();

    let space = preview("空 白.md");
    assert!(space.accurate);
    assert_eq!(per_source(&space), [("n.md", 4), ("sub/r.md", 1)]);
    assert!(space.sources[0].links.iter().all(|l| l.line == 1));
    let hash = preview("a#b.md");
    assert_eq!(per_source(&hash), [("n.md", 1)]);
    assert_eq!(hash.sources[0].links[0].line, 3);
    // `[7](a#b.md)`・`[[a#b]]` は a.md の見出し b
    assert_eq!(per_source(&preview("a.md")), [("n.md", 2)]);
    let pct = preview("%23x.md");
    assert_eq!(per_source(&pct), [("n.md", 2)]);
    assert!(pct.sources[0].links.iter().all(|l| l.line == 4));
    let sub = preview("sub/t.md");
    assert_eq!(per_source(&sub), [("n.md", 3)]);
    assert!(sub.sources[0].links.iter().all(|l| l.line == 5));
    // フォルダ sub：sub/t.md を指す 3 件（sub/r.md の中のリンクは sub の外を指す）
    assert_eq!(preview("sub").total, 3);
}

/// ジャンクションを作る（権限は要らない）。作れなければテストを失敗させる
fn junction(link: &std::path::Path, target: &std::path::Path) {
    let out = std::process::Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(link)
        .arg(target)
        .output()
        .expect("mklink を実行できる");
    assert!(
        out.status.success(),
        "ジャンクションを作れない：{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn reserved_names_and_links_outside_vault_through_preview() {
    let sb = Sandbox::new();
    // Vault の外（一時フォルダの中）のノートとフォルダ
    std::fs::create_dir_all(sb.base.join("outside")).unwrap();
    std::fs::write(sb.base.join("outside/x.md"), b"").unwrap();
    std::fs::write(sb.base.join("out.md"), b"").unwrap();
    sb.write("in/x.md", b"");
    sb.write(
        "n.md",
        concat!(
            "[[CON]] [[NUL.txt]] [c](CON.md) [n](nul.txt) [[aux]]\n",
            "[o](../out.md) [[../out]] [e](%2E%2E/out.md) [[ext/x]] [j](ext/x.md)\n",
            "[[in/x]] [i](in/x.md) [[alias/x]]\n",
        )
        .as_bytes(),
    );
    // Vault の中から外を指すフォルダのジャンクションと、Vault の中を指すジャンクション
    junction(&sb.base.join("vault").join("ext"), &sb.base.join("outside"));
    junction(
        &sb.base.join("vault").join("alias"),
        &sb.base.join("vault").join("in"),
    );
    let (vault, entries) = sb.open();
    let indexes = ready_indexes(&vault, &entries);
    let call = |from: &str, to: &str| preview_rename_in(&vault, &indexes, &args(from, to));
    let violation = |r: Result<RenamePreview, IpcError>| match r {
        Err(IpcError::InvalidPath { violation, .. }) => violation,
        other => panic!("{other:?}"),
    };
    // 予約名の移動元は拒否する
    assert_eq!(
        violation(call("CON.md", "z.md")),
        PathViolation::InvalidName
    );
    assert_eq!(
        violation(call("NUL.txt", "z.md")),
        PathViolation::InvalidName
    );
    assert_eq!(
        violation(call("sub/aux.md", "z.md")),
        PathViolation::InvalidName
    );
    // Vault の外：`..`・外を指すジャンクションの先
    assert_eq!(
        violation(call("../out.md", "z.md")),
        PathViolation::OutsideVault
    );
    assert_eq!(
        violation(call("ext/x.md", "z.md")),
        PathViolation::OutsideVault
    );
    // 移動先が予約名・Vault の外
    assert_eq!(
        violation(call("in/x.md", "CON.md")),
        PathViolation::InvalidName
    );
    assert_eq!(
        violation(call("in/x.md", "ext/y.md")),
        PathViolation::OutsideVault
    );
    // Vault の中のノート：予約名・外を指すリンク・ジャンクションの中を通るリンクは数えず、in/x.md を指す 2 件だけ
    let inside = call("in/x.md", "z.md").unwrap();
    assert_eq!(per_source(&inside), [("n.md", 2)]);
    assert!(inside.sources[0].links.iter().all(|l| l.line == 3));
    assert_eq!(call("in", "z").unwrap().total, 2);
}
