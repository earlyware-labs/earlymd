//! 索引（B2）の単体テスト。
//!
//! バックリンク・タグ（設計書 11.6 の数え方）・更新はメモリ上の索引で、作成（ディスクからの並列読み込み）と
//! `Indexes`（作成中は `indexNotReady`、作成後に `index-ready`）はテスト用の一時フォルダ
//! （`%TEMP%\earlymd-b2-test-*`）の中の Vault で確かめる。一時フォルダは終わったら消す。

use super::*;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::mpsc;
use std::time::Duration;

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

/// バックリンクを (リンク元, 行番号の並び) にする
fn backlink_lines(index: &Index, target: &str) -> Vec<(String, Vec<u32>)> {
    index
        .backlinks(&p(target))
        .into_iter()
        .map(|s| (s.path.0, s.links.iter().map(|l| l.line).collect()))
        .collect()
}

/// タグを (タグ, 件数, ノート) にする
fn tag_table(index: &Index) -> Vec<(String, u32, Vec<String>)> {
    index
        .tags()
        .into_iter()
        .map(|t| (t.tag, t.count, t.notes.into_iter().map(|n| n.0).collect()))
        .collect()
}

fn owned(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

// ───────────── 行の位置 ─────────────

#[test]
fn line_refs_count_crlf_lf_and_lone_cr() {
    let text = "a\r\nb\nc\rd [[x]] e\r\n\r\n[[y]]";
    let note = NoteIndex::new(p("n.md"), text.into(), fp());
    let at: Vec<(u32, String)> = note
        .links
        .iter()
        .map(|l| {
            let r = note.line_ref(l);
            (r.line, r.line_text)
        })
        .collect();
    assert_eq!(at, vec![(4, "d [[x]] e".into()), (6, "[[y]]".into())]);
}

/// 索引が持つ量（本文と、リンクごとに持つ文字列・構造体）。行の文字列はリンクごとに持たない
fn retained_bytes(note: &NoteIndex) -> usize {
    let opt = |s: &Option<String>| s.as_ref().map_or(0, String::len);
    let query = |q: &resolve::LinkQuery| match q {
        resolve::LinkQuery::Name(w) | resolve::LinkQuery::Path(w) => w.md.len() + opt(&w.raw),
        _ => 0,
    };
    note.text.len()
        + note
            .links
            .iter()
            .map(|l| {
                std::mem::size_of::<IndexedLink>()
                    + l.link.target.len()
                    + l.link.dest.len()
                    + opt(&l.link.subpath)
                    + opt(&l.link.alias)
                    + opt(&l.link.scheme)
                    + opt(&l.link.reference)
                    + query(&l.query)
            })
            .sum::<usize>()
}

/// 1 行に多数のリンクがあっても、保持量は本文の大きさとリンク数に比例する
#[test]
fn many_links_on_one_line_keep_linear_memory() {
    let note_of = |n: usize| NoteIndex::new(p("n.md"), "[[a]] ".repeat(n), fp());
    let small = note_of(2000);
    let large = note_of(4000);
    assert_eq!(small.links.len(), 2000);
    let per_link = std::mem::size_of::<IndexedLink>() + 64;
    // 以前は行の全文をリンクごとに持ち、2,000 個で約 24 MB になっていた
    assert!(retained_bytes(&small) <= small.text.len() + 2000 * per_link);
    assert!(retained_bytes(&large) <= large.text.len() + 4000 * per_link);
    // 2 倍のリンク・本文で、保持量もおよそ 2 倍（二次的に増えない）
    assert!(retained_bytes(&large) <= retained_bytes(&small) * 2 + 64);
    // 行の文字列は戻り値を作るときに取り出す
    let r = small.line_ref(&small.links[1999]);
    assert_eq!((r.line, r.line_text.len()), (1, 12_000));
}

// ───────────── バックリンク・解決（11.3） ─────────────

#[test]
fn backlinks_count_wiki_markdown_and_embeds() {
    let index = index_of(
        &[
            ("a.md", "# A"),
            (
                "dir/src.md",
                "[[a]] と [[a#見出し|表示]]\n[md](../a.md) ![[a]]\n[同じ](#h) [[#h]] [外](https://x/a.md)",
            ),
            ("dir/other.md", "[[A.md]]\n```\n[[a]]\n```\n`[[a]]`"),
            ("b.md", "[r][id]\n\n[id]: a.md"),
        ],
        &[],
    );
    assert_eq!(
        backlink_lines(&index, "a.md"),
        vec![
            ("b.md".into(), vec![1]),
            ("dir/other.md".into(), vec![1]),
            ("dir/src.md".into(), vec![1, 1, 2, 2]),
        ]
    );
    // 同じノートの中を指すリンクは自分のバックリンクにしない
    assert!(index.backlinks(&p("dir/src.md")).is_empty());
    // 大文字・小文字を区別しない
    assert_eq!(backlink_lines(&index, "A.MD").len(), 3);
    // 無いファイルのバックリンクは空
    assert!(index.backlinks(&p("none.md")).is_empty());
}

#[test]
fn same_name_notes_are_candidates_not_backlinks() {
    let mut index = index_of(
        &[
            ("a.md", ""),
            ("src.md", "[[a]]\n[[dir/a]]\n[x](a.md)\n[y](./a.md)"),
        ],
        &[],
    );
    assert_eq!(
        backlink_lines(&index, "a.md"),
        vec![("src.md".into(), vec![1, 3, 4])]
    );
    // 同名のノートができると、ファイル名だけのリンクは候補が 2 つになり、どちらのバックリンクにも数えない
    index.upsert_note(NoteIndex::new(p("dir/a.md"), String::new(), fp()));
    assert_eq!(
        backlink_lines(&index, "a.md"),
        vec![("src.md".into(), vec![4])]
    );
    assert_eq!(
        backlink_lines(&index, "dir/a.md"),
        vec![("src.md".into(), vec![2])]
    );
    let r = index.resolve_link(&ResolveLinkArgs {
        target: "a".into(),
        kind: LinkKind::Wiki,
        source: p("src.md"),
    });
    assert_eq!(r.candidates, vec![p("a.md"), p("dir/a.md")]);
    // 片方が消えれば、また 1 件に解決する
    index.remove(&p("dir"));
    assert_eq!(
        backlink_lines(&index, "a.md"),
        vec![("src.md".into(), vec![1, 3, 4])]
    );
}

#[test]
fn path_links_follow_their_own_rule() {
    let index = index_of(
        &[
            ("sub/t.md", ""),
            ("dir/t.md", ""),
            // Wiki のパスは最上位から。Markdown のパスはリンク元から（最上位からは探し直さない）
            (
                "dir/src.md",
                "[[sub/t]]\n[a](sub/t.md)\n[b](../sub/t.md)\n[c](./t.md)",
            ),
        ],
        &[],
    );
    assert_eq!(
        backlink_lines(&index, "sub/t.md"),
        vec![("dir/src.md".into(), vec![1, 3])]
    );
    assert_eq!(
        backlink_lines(&index, "dir/t.md"),
        vec![("dir/src.md".into(), vec![4])]
    );
}

#[test]
fn markdown_links_with_escapes_and_hidden_separators() {
    let index = index_of(
        &[
            ("dir/a#b %c 日本 語.md", ""),
            ("sub/target.md", ""),
            (
                "dir/src.md",
                "[1](a%23b%20%25c%20日本%20語.md)\n[2](<./a#b %c 日本 語.md>)\n[3](./a%23b%20%25c%20%E6%97%A5%E6%9C%AC%20語.md#%E8%A6%8B)\n[4](../sub%2Ftarget.md)\n[5](..&#47;sub/target.md)\n[6](..&#37;2Fsub/target.md)",
            ),
        ],
        &[],
    );
    // [2] は <...> の中の # が見出しの区切り（a.md を探す）
    assert_eq!(
        backlink_lines(&index, "dir/a#b %c 日本 語.md"),
        vec![("dir/src.md".into(), vec![1, 3])]
    );
    // 文字参照の / は区切り。エンコードされた区切りは（文字参照で書かれていても）解決しない
    assert_eq!(
        backlink_lines(&index, "sub/target.md"),
        vec![("dir/src.md".into(), vec![5])]
    );
}

#[test]
fn attachments_are_resolved_and_have_backlinks() {
    let index = index_of(
        &[(
            "n.md",
            "![[画像.png]]\n![alt](添付/画像.png)\n![[無い.png]]",
        )],
        &["添付/画像.png"],
    );
    assert_eq!(
        backlink_lines(&index, "添付/画像.png"),
        vec![("n.md".into(), vec![1, 2])]
    );
    // 添付はノート名の一覧に入らない
    assert_eq!(index.note_names().len(), 1);
}

/// 拡張子の規則（IPC 契約 1.2）：`.md` で終わらなければ、まず `.md` を付けて探し、無ければそのままの名前
#[test]
fn names_with_dots_resolve_to_notes_first() {
    let mut index = index_of(
        &[
            ("2026.11.17 会議.md", ""),
            ("dir/v1.2 メモ.md", ""),
            (
                "src.md",
                "[[2026.11.17 会議]]
[[v1.2 メモ]]
[x](dir/v1.2%20メモ)
![[図.png]]
[[dir/v1.2 メモ#節]]",
            ),
        ],
        &["図.png"],
    );
    assert_eq!(
        backlink_lines(&index, "2026.11.17 会議.md"),
        vec![("src.md".into(), vec![1])]
    );
    assert_eq!(
        backlink_lines(&index, "dir/v1.2 メモ.md"),
        vec![("src.md".into(), vec![2, 3, 5])]
    );
    assert_eq!(
        backlink_lines(&index, "図.png"),
        vec![("src.md".into(), vec![4])]
    );
    // `図.png.md` ができると、そちらを先に探す（添付のバックリンクではなくなる）
    index.upsert_note(NoteIndex::new(p("図.png.md"), String::new(), fp()));
    assert!(index.backlinks(&p("図.png")).is_empty());
    assert_eq!(
        backlink_lines(&index, "図.png.md"),
        vec![("src.md".into(), vec![4])]
    );
    // 未作成の作成先は .md を付けた名前
    let r = index.resolve_link(&ResolveLinkArgs {
        target: "無い.png".into(),
        kind: LinkKind::Wiki,
        source: p("src.md"),
    });
    assert_eq!(r.create_path, Some(p("無い.png.md")));
}

// ───────────── タグ（11.6） ─────────────

#[test]
fn tag_counts_are_notes_including_descendants() {
    let index = index_of(
        &[
            // 同じノートの中の重複は 1 件
            ("a.md", "#仕事 #仕事 #仕事/会議"),
            (
                "b.md",
                "---\ntags: [仕事/会議, 日記]\n---\n#仕事/会議/議事録",
            ),
            // 子のタグだけを持つノートも親に数える
            ("c.md", "#仕事/報告"),
            // コードの中・数字だけ・見出しはタグにしない
            ("d.md", "# 見出し\n`#コード` #123 #趣味/"),
            ("e.md", "---\ntag: 日記, 趣味\n---\n"),
        ],
        &[],
    );
    assert_eq!(
        tag_table(&index),
        vec![
            ("仕事".into(), 3, owned(&["a.md", "b.md", "c.md"])),
            ("仕事/会議".into(), 2, owned(&["a.md", "b.md"])),
            ("仕事/会議/議事録".into(), 1, owned(&["b.md"])),
            ("仕事/報告".into(), 1, owned(&["c.md"])),
            ("日記".into(), 2, owned(&["b.md", "e.md"])),
            ("趣味".into(), 2, owned(&["d.md", "e.md"])),
        ]
    );
}

#[test]
fn parent_tag_is_listed_without_own_notes() {
    let index = index_of(&[("a.md", "#a/b/c")], &[]);
    let tags: Vec<(String, u32)> = index.tags().into_iter().map(|t| (t.tag, t.count)).collect();
    assert_eq!(
        tags,
        vec![("a".into(), 1), ("a/b".into(), 1), ("a/b/c".into(), 1)]
    );
}

/// タグは大文字・小文字を区別しない（IPC 契約 1.2）。表示の綴りはパスの順で最初のノートの、
/// そのノートで最初に現れた綴り（階層ごと。親と子の表示が食い違わない）
#[test]
fn tags_ignore_case_and_use_first_spelling() {
    let mut index = index_of(
        &[
            ("b.md", "#work/Meeting #TODO"),
            ("a.md", "#Work #todo #todo/X"),
            ("c.md", "#WORK/meeting/議事録"),
        ],
        &[],
    );
    assert_eq!(
        tag_table(&index),
        vec![
            ("todo".into(), 2, owned(&["a.md", "b.md"])),
            ("todo/X".into(), 1, owned(&["a.md"])),
            ("Work".into(), 3, owned(&["a.md", "b.md", "c.md"])),
            ("Work/Meeting".into(), 2, owned(&["b.md", "c.md"])),
            ("Work/Meeting/議事録".into(), 1, owned(&["c.md"])),
        ]
    );
    // 同じノートの中の綴り違いは 1 件。綴りを決めていたノートが消えれば、次のノートの綴りになる
    index.remove(&p("a.md"));
    index.upsert_note(NoteIndex::new(p("d.md"), "#Todo #TODO".into(), fp()));
    let names: Vec<(String, u32)> = index.tags().into_iter().map(|t| (t.tag, t.count)).collect();
    assert_eq!(
        names,
        vec![
            ("TODO".into(), 2),
            ("work".into(), 2),
            ("work/Meeting".into(), 2),
            ("work/Meeting/議事録".into(), 1),
        ]
    );
}

// ───────────── 更新 ─────────────

#[test]
fn updates_replace_links_and_tags() {
    let mut index = index_of(&[("a.md", ""), ("src.md", "[[a]] #x")], &[]);
    assert_eq!(backlink_lines(&index, "a.md").len(), 1);
    index.upsert_note(NoteIndex::new(p("src.md"), "#y".into(), fp()));
    assert!(index.backlinks(&p("a.md")).is_empty());
    assert_eq!(tag_table(&index), vec![("y".into(), 1, owned(&["src.md"]))]);
    index.remove(&p("src.md"));
    assert!(index.tags().is_empty());
    assert_eq!(index.note_count(), 1);
    assert!(!index.has_file(&p("src.md")));
}

#[test]
fn rename_moves_folder_and_reresolves_relative_links() {
    let mut index = index_of(
        &[
            ("t.md", ""),
            ("dir/t.md", ""),
            ("dir/src.md", "[a](./t.md)\n[b](../t.md) #tag"),
        ],
        &["dir/img.png"],
    );
    index.rename(&p("dir"), &p("new/deep"));
    assert!(index.has_file(&p("new/deep/img.png")));
    assert!(!index.has_file(&p("dir/img.png")));
    // 相対リンクは移動先のフォルダから解決し直す（../t.md は new/t.md になり、無い）
    assert_eq!(
        backlink_lines(&index, "new/deep/t.md"),
        vec![("new/deep/src.md".into(), vec![1])]
    );
    assert!(index.backlinks(&p("t.md")).is_empty());
    assert_eq!(
        index.note(&p("new/deep/src.md")).map(|n| n.tags.clone()),
        Some(owned(&["tag"]))
    );
    // 1 件の名前変更（大文字・小文字だけ）
    index.rename(&p("t.md"), &p("T.md"));
    assert_eq!(
        index.note(&p("t.md")).map(|n| n.path.0.clone()),
        Some("T.md".into())
    );
}

#[test]
fn note_names_strip_extension() {
    let index = index_of(&[("b.MD", ""), ("dir/a.md", ""), ("c.md", "")], &["x.png"]);
    let names: Vec<(String, String)> = index
        .note_names()
        .into_iter()
        .map(|n| (n.name, n.path.0))
        .collect();
    assert_eq!(
        names,
        vec![
            ("b".into(), "b.MD".into()),
            ("c".into(), "c.md".into()),
            ("a".into(), "dir/a.md".into()),
        ]
    );
}

// ───────────── ディスクからの作成と Indexes ─────────────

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
            "earlymd-b2-test-{}-{}-{nanos}",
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

    fn remove(&self, rel: &str) {
        let path = self.base.join("vault").join(rel);
        if path.is_dir() {
            std::fs::remove_dir_all(path).unwrap();
        } else {
            std::fs::remove_file(path).unwrap();
        }
    }

    fn open(&self) -> (Arc<Vault>, Vec<FileEntry>) {
        let vault = Vault::open(self.base.join("vault").to_str().unwrap()).unwrap();
        let entries = vault.scan().unwrap().entries;
        (Arc::new(vault), entries)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

/// `index-ready` を記録する
struct ChannelSink(mpsc::Sender<IndexReadyPayload>);

impl IndexSink for ChannelSink {
    fn ready(&self, payload: IndexReadyPayload) {
        let _ = self.0.send(payload);
    }
}

#[test]
fn build_reads_all_notes_in_parallel() {
    let sb = Sandbox::new();
    for i in 0..200 {
        sb.write(
            &format!("d{}/n{i}.md", i % 7),
            format!("[[hub]] #t{}", i % 3).as_bytes(),
        );
    }
    // BOM・CRLF・不正な UTF-8 のノート、添付、除外するフォルダ
    sb.write("hub.md", b"\xEF\xBB\xBF# hub\r\n[[d0/n0]]");
    sb.write("bad.md", b"[[hub]] \xFF");
    sb.write("img.png", b"\x89PNG");
    sb.write(".obsidian/x.md", b"[[hub]]");
    sb.write(".trash/y.md", b"[[hub]]");
    let (vault, entries) = sb.open();
    let index = build(&vault, &entries);
    assert_eq!(index.note_count(), 202);
    assert!(index.has_file(&p("img.png")));
    let back = index.backlinks(&p("hub.md"));
    assert_eq!(back.len(), 201);
    assert!(back.iter().all(|s| !s.path.0.starts_with('.')));
    assert_eq!(
        backlink_lines(&index, "d0/n0.md"),
        vec![("hub.md".into(), vec![2])]
    );
    let hub = index.note(&p("hub.md")).unwrap();
    assert_eq!(hub.text, "# hub\r\n[[d0/n0]]", "BOM を除いた本文");
    assert_eq!(hub.fingerprint.size, 19);
    let counts: Vec<u32> = index.tags().iter().map(|t| t.count).collect();
    assert_eq!(counts, vec![67, 67, 66]);
}

#[test]
fn indexes_report_not_ready_until_built() {
    let sb = Sandbox::new();
    sb.write("a.md", b"#tag [[b]]");
    sb.write("b.md", b"");
    let (vault, entries) = sb.open();
    let indexes = Indexes::default();
    // 作成を始める前・作成中は indexNotReady
    assert_eq!(
        indexes.read(&vault, Index::tags),
        Err(IpcError::IndexNotReady)
    );
    let session = vault.info().session;
    indexes.begin(Arc::clone(&vault));
    assert_eq!(
        indexes.read(&vault, Index::note_names),
        Err(IpcError::IndexNotReady)
    );
    assert_eq!(
        backlinks_in(&vault, &indexes, &p("b.md")),
        Err(IpcError::IndexNotReady)
    );
    // 作成中に頼まれた更新は、作成が終わったときにディスクから読み直す
    let index = build(&vault, &entries);
    sb.write("c.md", b"[[b]]");
    sb.write("a.md", b"#new");
    indexes.refresh(&vault, &[p("c.md"), p("a.md")]);
    let (tx, rx) = mpsc::channel();
    indexes.finish(&vault, index, &ChannelSink(tx));
    assert_eq!(
        rx.try_recv(),
        Ok(IndexReadyPayload {
            session,
            note_count: 3
        })
    );
    let back = backlinks_in(&vault, &indexes, &p("b.md")).unwrap();
    assert_eq!(
        back.iter().map(|s| s.path.0.as_str()).collect::<Vec<_>>(),
        ["c.md"]
    );
    let tags = indexes.read(&vault, Index::tags).unwrap();
    assert_eq!(
        tags.iter().map(|t| t.tag.as_str()).collect::<Vec<_>>(),
        ["new"]
    );
}

#[test]
fn start_builds_in_background_and_sends_index_ready() {
    let sb = Sandbox::new();
    sb.write("a.md", b"[[b]]");
    sb.write("b.md", b"");
    let (vault, entries) = sb.open();
    let indexes = Indexes::default();
    let (tx, rx) = mpsc::channel();
    indexes.start(Arc::clone(&vault), entries, Box::new(ChannelSink(tx)));
    let ready = rx.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(ready.note_count, 2);
    let names = indexes.read(&vault, Index::note_names).unwrap();
    assert_eq!(names.len(), 2);
}

#[test]
fn index_of_previous_vault_is_not_used() {
    let sb = Sandbox::new();
    sb.write("a.md", b"");
    let (mut first, entries) = {
        let vault = Vault::open(sb.base.join("vault").to_str().unwrap()).unwrap();
        let entries = vault.scan().unwrap().entries;
        (vault, entries)
    };
    first.set_session_for_test(1001);
    let first = Arc::new(first);
    let mut second = Vault::open(sb.base.join("vault").to_str().unwrap()).unwrap();
    second.set_session_for_test(1002);
    let second = Arc::new(second);

    let indexes = Indexes::default();
    indexes.begin(Arc::clone(&first));
    let old = build(&first, &entries);
    // 前の Vault の作成中に次の Vault を開いた：前の作成が終わっても当てはめず、知らせない
    indexes.begin(Arc::clone(&second));
    let (tx, rx) = mpsc::channel();
    indexes.finish(&first, old, &ChannelSink(tx));
    assert!(rx.try_recv().is_err());
    assert_eq!(
        indexes.read(&second, Index::tags),
        Err(IpcError::IndexNotReady)
    );
    // 今の Vault の索引ができても、前の Vault からは使えない
    let (tx, rx) = mpsc::channel();
    indexes.finish(&second, build(&second, &entries), &ChannelSink(tx));
    assert!(rx.try_recv().is_ok());
    assert!(indexes.read(&second, Index::tags).is_ok());
    assert_eq!(
        indexes.read(&first, Index::tags),
        Err(IpcError::IndexNotReady)
    );
}

#[test]
fn refresh_and_note_saved_update_ready_index() {
    let sb = Sandbox::new();
    sb.write("a.md", b"");
    sb.write("dir/b.md", b"[[a]]");
    sb.write("dir/c.png", b"");
    let (vault, entries) = sb.open();
    let indexes = Indexes::default();
    indexes.begin(Arc::clone(&vault));
    let (tx, _rx) = mpsc::channel();
    indexes.finish(&vault, build(&vault, &entries), &ChannelSink(tx));

    // 自分の保存（ディスクを読まない）
    indexes.note_saved(&vault, &p("a.md"), "#saved [[dir/b]]", &fp());
    let back = backlinks_in(&vault, &indexes, &p("dir/b.md")).unwrap();
    assert_eq!(back.len(), 1);

    // フォルダの削除・作成を読み直す
    sb.remove("dir");
    sb.write("dir2/b.md", b"[[a]]");
    indexes.refresh(&vault, &[p("dir"), p("dir2")]);
    let names: Vec<String> = indexes
        .read(&vault, Index::note_names)
        .unwrap()
        .into_iter()
        .map(|n| n.path.0)
        .collect();
    assert_eq!(names, owned(&["a.md", "dir2/b.md"]));
    assert!(indexes
        .read(&vault, |i| i.has_file(&p("dir/c.png")))
        .is_ok_and(|has| !has));
    let back = backlinks_in(&vault, &indexes, &p("a.md")).unwrap();
    assert_eq!(back[0].path.0, "dir2/b.md");
}

#[test]
fn get_backlinks_validates_path() {
    let sb = Sandbox::new();
    let (vault, entries) = sb.open();
    let indexes = Indexes::default();
    indexes.begin(Arc::clone(&vault));
    let (tx, _rx) = mpsc::channel();
    indexes.finish(&vault, build(&vault, &entries), &ChannelSink(tx));
    for bad in ["../x.md", ".obsidian/a.md", "a?.md", "C:/x.md"] {
        assert!(
            matches!(
                backlinks_in(&vault, &indexes, &p(bad)),
                Err(IpcError::InvalidPath { .. })
            ),
            "{bad}"
        );
    }
    assert_eq!(backlinks_in(&vault, &indexes, &p("x.md")), Ok(Vec::new()));
}

// ───────────── 共通のテストデータ（モックと同じ） ─────────────

/// 共通のテストデータ。モック（src/lib/ipc/mock/backlinks.test.ts）も同じものを読む
const BACKLINK_CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../tests/fixtures/backlink-cases.json"
));

#[test]
fn shared_backlink_cases() {
    let data: serde_json::Value = serde_json::from_str(BACKLINK_CASES).unwrap();
    let mut index = Index::default();
    for (path, text) in data["files"].as_object().unwrap() {
        if resolve::ends_with_md(path) {
            let text = text.as_str().unwrap().to_string();
            index.upsert_note(NoteIndex::new(p(path), text, fp()));
        } else {
            index.add_file(&p(path));
        }
    }
    let cases = data["cases"].as_array().unwrap();
    assert!(cases.len() >= 8, "テストデータが読めている");
    for case in cases {
        let target = case["target"].as_str().unwrap();
        let got = serde_json::to_value(index.backlinks(&p(target))).unwrap();
        assert_eq!(got, case["expected"], "{}: {target}", case["note"]);
    }
}

/// 文字参照・数値参照・未定義の名前・参照形式の Markdown リンクで、抽出（B1）・解決（resolve_link）・
/// バックリンクが一致する
#[test]
fn markdown_references_agree_between_extract_resolve_and_backlinks() {
    let text = "[1](a&eacute;.md)\n[2](a&#233;.md)\n[3](a&#xE9;.md)\n[4](a%C3%A9.md)\n[5][r]\n[6](a&nosuch;.md)\n[7](a&eacute;%2F.md)\n\n[r]: a&eacute;.md";
    let index = index_of(
        &[("aé.md", ""), ("a&nosuch;.md", ""), ("src.md", text)],
        &[],
    );
    let src = index.note(&p("src.md")).unwrap();
    for link in &src.links {
        // 抽出のリンク先（URL デコード済み）と、resolve_link に dest を渡した結果が同じファイルを指す
        let resolution = index.resolve_link(&ResolveLinkArgs {
            target: link.link.dest.clone(),
            kind: LinkKind::Markdown,
            source: p("src.md"),
        });
        let resolved = index.resolved(&link.query, &src.path);
        assert_eq!(
            resolution.candidates.first().cloned(),
            resolved,
            "{:?}",
            link.link.dest
        );
        if let Some(found) = resolved {
            assert_eq!(found.0, link.link.target);
        }
    }
    assert_eq!(
        backlink_lines(&index, "aé.md"),
        vec![("src.md".into(), vec![1, 2, 3, 4, 5])]
    );
    // 未定義の名前は文字のまま残る（Markdown の規則）
    assert_eq!(
        backlink_lines(&index, "a&nosuch;.md"),
        vec![("src.md".into(), vec![6])]
    );
}
