//! 全文検索（B3）の単体テスト。
//!
//! - 設計書 11.5 の各規則（全角・半角、大文字・小文字、複数語の AND、未保存の本文）を正解例つきで確かめる。
//! - 画面のモックと食い違わないことを、モックの結果から作った正解例 `cases.json`（固定の例と、固定の種の
//!   乱数の例）と照合して確かめる。同じ正解例をモックの側でも `searchCases.test.ts` が確かめている。
//! - 5,000 件の試験 Vault での速さは `search_5000_notes_within_one_second`（`#[ignore]`。リリースビルドで
//!   実行する）。

use super::*;
use crate::index::{IndexSink, NoteIndex};
use crate::ipc::error::PathViolation;
use crate::ipc::events::IndexReadyPayload;
use crate::ipc::types::{Fingerprint, UnsavedNote};
use serde::Deserialize;
use std::sync::Arc;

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

fn find(line: &str, query: &str) -> Vec<String> {
    matched_substrings(line, &search_terms(query))
}

fn owned(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// ノートを並べた写し（パスと本文）
fn notes(list: &[(&str, &str)]) -> Vec<(VaultPath, String)> {
    list.iter().map(|(a, b)| (p(a), (*b).to_string())).collect()
}

/// 一致した行の (行番号, matched)
type Lines = Vec<(u32, Vec<String>)>;

/// 検索結果を (パス, [(行番号, matched)]) にする
fn table(r: &SearchResult) -> Vec<(String, Lines)> {
    r.notes
        .iter()
        .map(|n| {
            (
                n.path.0.clone(),
                n.matches
                    .iter()
                    .map(|m| (m.at.line, m.matched.clone()))
                    .collect(),
            )
        })
        .collect()
}

// ───────────── 11.5 の規則（正解例つき） ─────────────

#[test]
fn fullwidth_and_halfwidth_are_not_distinguished() {
    // 半角カナと全角カナ（どちらの向きでも）。matched は原文の字形
    assert_eq!(find("ｶﾞｲﾄﾞを読む", "ガイド"), owned(&["ｶﾞｲﾄﾞ"]));
    assert_eq!(find("ガイドを読む", "ｶﾞｲﾄﾞ"), owned(&["ガイド"]));
    assert_eq!(find("ﾊﾟｿｺﾝ", "パソコン"), owned(&["ﾊﾟｿｺﾝ"]));
    // 全角英数字と半角英数字
    assert_eq!(find("全角ＡＢＣと Abc", "abc"), owned(&["ＡＢＣ", "Abc"]));
    assert_eq!(find("価格は１２３円", "123"), owned(&["１２３"]));
    assert_eq!(find("price 123", "１２３"), owned(&["123"]));
    // 互換文字（丸数字・合字・組文字）
    assert_eq!(find("①②", "1"), owned(&["①"]));
    assert_eq!(find("o\u{fb03}ce", "office"), owned(&["o\u{fb03}ce"]));
    assert_eq!(
        find("ﬀ", "f"),
        owned(&["ﬀ", "ﬀ"]),
        "合字の一部の一致は合字全体を返す"
    );
    assert_eq!(find("㍿", "株式会社"), owned(&["㍿"]));
    // 全角の空白は語の区切り
    assert_eq!(search_terms("ＡＢＣ\u{3000}xyz"), owned(&["abc", "xyz"]));
}

#[test]
fn case_is_not_distinguished() {
    assert_eq!(find("Hello WORLD", "hello"), owned(&["Hello"]));
    assert_eq!(find("Hello WORLD", "World"), owned(&["WORLD"]));
    assert_eq!(
        find("ＨＥＬＬＯ", "hello"),
        owned(&["ＨＥＬＬＯ"]),
        "全角の大文字"
    );
    // 1 文字ずつの小文字化：語末の Σ も σ
    assert_eq!(find("ΟΔΟΣ", "οδοσ"), owned(&["ΟΔΟΣ"]));
    assert_eq!(
        find("ΟΔΟΣ", "ΟΔΟς"),
        Vec::<String>::new(),
        "ς は σ にしない"
    );
    assert_eq!(find("Straße", "STRAßE"), owned(&["Straße"]));
}

#[test]
fn multiple_words_are_and_search() {
    let vault = notes(&[
        ("both.md", "りんごを買う\nみかん\nぶどうも買う"),
        ("one.md", "りんごだけ"),
        ("same-line.md", "ぶどう と りんご"),
        ("none.md", "なし"),
    ]);
    let r = search_notes(&vault, "りんご　ぶどう", None);
    assert_eq!(
        table(&r),
        vec![
            (
                "both.md".into(),
                vec![(1, owned(&["りんご"])), (3, owned(&["ぶどう"]))]
            ),
            (
                "same-line.md".into(),
                vec![(1, owned(&["りんご", "ぶどう"]))],
            ),
        ],
        "すべての語を含むノートだけ。語は別の行にあってよい。1 行の matched は語の順"
    );
    assert!(!r.truncated);
    // 語の並びは問わない（AND）
    assert_eq!(table(&search_notes(&vault, "ぶどう りんご", None)).len(), 2);
}

#[test]
fn unsaved_text_replaces_index_content() {
    let mut index = Index::default();
    for (path, text) in [
        ("開いている.md", "保存済みの古い語"),
        ("閉じている.md", "新しい語"),
    ] {
        index.upsert_note(NoteIndex::new(p(path), text.into(), fp()));
    }
    let unsaved = vec![
        UnsavedNote {
            // 大文字・小文字の違うパスでも同じノート（契約 3.1）
            path: p("開いている.MD"),
            text: "未保存の新しい語\nCRLF ではなく LF".into(),
        },
        UnsavedNote {
            path: p("索引に無い.md"),
            text: "新しい語".into(),
        },
    ];
    let snap = snapshot(&index, unsaved);
    let r = search_notes(&snap, "新しい", None);
    assert_eq!(
        table(&r),
        vec![
            ("閉じている.md".into(), vec![(1, owned(&["新しい"]))]),
            ("開いている.md".into(), vec![(1, owned(&["新しい"]))]),
        ],
        "未保存の本文を検索し、索引に無いパスは使わない"
    );
    assert_eq!(r.notes[1].path.0, "開いている.md", "パスは索引の綴り");
    assert!(
        search_notes(&snap, "古い", None).notes.is_empty(),
        "保存済みの内容は検索しない"
    );
}

// ───────────── 行・文脈・並び順・上限 ─────────────

#[test]
fn lines_count_crlf_lf_and_lone_cr_and_include_context() {
    let vault = notes(&[("n.md", "---\r\ntags: [x]\r\n---\ra\nb x\r\n\r\nX")]);
    let r = search_notes(&vault, "x", None);
    let m = &r.notes[0].matches;
    let got: Vec<_> = m
        .iter()
        .map(|m| {
            (
                m.at.line,
                m.at.line_text.as_str(),
                m.before.as_deref(),
                m.after.as_deref(),
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            (2, "tags: [x]", Some("---"), Some("---")),
            (5, "b x", Some("a"), Some("")),
            (7, "X", Some(""), None),
        ],
        "フロントマターも検索する。改行コードは行の文字列に含めない"
    );
}

#[test]
fn results_are_sorted_by_path_key_and_truncated() {
    let vault = notes(&[
        ("b.md", "語"),
        ("A.md", "語"),
        ("c/z.md", "語"),
        ("a/b.md", "語"),
        ("日本.md", "語"),
        ("Ω.md", "語"),
        ("none.md", "無し"),
    ]);
    let r = search_notes(&vault, "語", None);
    let paths: Vec<_> = r.notes.iter().map(|n| n.path.0.as_str()).collect();
    // キー（1 文字ずつ小文字）のコードポイントの順。`.`（U+002E）は `/`（U+002F）より前
    // Ω の小文字 ω（U+03C9）は日（U+65E5）より前（モックの search.test.ts と同じ例）
    assert_eq!(
        paths,
        ["A.md", "a/b.md", "b.md", "c/z.md", "Ω.md", "日本.md"]
    );
    assert!(!r.truncated);
    let r = search_notes(&vault, "語", Some(2));
    let paths: Vec<_> = r.notes.iter().map(|n| n.path.0.as_str()).collect();
    assert_eq!(paths, ["A.md", "a/b.md"]);
    assert!(r.truncated);
    let r = search_notes(&vault, "語", Some(6));
    assert!(!r.truncated, "ちょうど上限なら打ち切っていない");
    // 既定の上限
    let many: Vec<(VaultPath, String)> = (0..DEFAULT_MAX_NOTES + 1)
        .map(|i| (p(&format!("n{i:04}.md")), "語".to_string()))
        .collect();
    let r = search_notes(&many, "語", None);
    assert_eq!(r.notes.len(), DEFAULT_MAX_NOTES);
    assert!(r.truncated);
}

#[test]
fn empty_query_returns_nothing() {
    let vault = notes(&[("a.md", "abc")]);
    for q in ["", "  ", "\u{3000}", "\t\n"] {
        assert_eq!(
            search_notes(&vault, q, None),
            SearchResult {
                notes: Vec::new(),
                truncated: false
            }
        );
    }
}

// ───────────── 正規化の単位 ─────────────

#[test]
fn units_keep_combining_sequences_together() {
    // a + U+0315（ccc 232）+ U+0300（ccc 230）は 1 つの単位。全体の NFKC と同じ à + U+0315
    assert_eq!(search_units("a\u{315}\u{300}b"), vec![0..5, 5..6]);
    assert_eq!(find("a\u{315}\u{300}b", "à"), owned(&["a\u{315}\u{300}"]));
    // 正準等価で結合文字の順序が違う文字列
    assert_eq!(
        normalize_for_search("a\u{323}\u{302}").normalized,
        normalize_for_search("a\u{302}\u{323}").normalized
    );
    // ハングルの字母（中声・終声は ccc 0 だが前と合成される）
    assert!(!is_boundary_before('\u{1161}'));
    assert!(!is_boundary_before('\u{11A8}'));
    assert_eq!(
        find("\u{1100}\u{1161}\u{11A8}", "각"),
        owned(&["\u{1100}\u{1161}\u{11A8}"])
    );
    // 半角の濁点は NFKD で U+3099（ccc 8）になるので境界にならない
    assert!(!is_boundary_before('\u{FF9E}'));
    assert!(is_boundary_before('ｶ'));
    // サロゲートペアの文字を壊さない
    assert_eq!(find("𠮷野家", "𠮷"), owned(&["𠮷"]));
}

#[test]
fn unit_normalization_equals_whole_normalization() {
    // 契約の保証：単位ごとに正規化してつないだもの ＝ 全体の NFKC を 1 文字ずつ小文字にしたもの
    let pool: Vec<char> = "aAZ1 \u{3000}ｶﾞﾟカ\u{3099}\u{300}\u{301}\u{315}\u{323}\u{302}\u{345}éﬀﬃ㍿①Σςßİᄀ\u{1161}\u{11A8}각\u{B47}\u{B3E}\u{B57}Å\u{212B}𠮷\u{F71}\u{F72}\u{F80}\u{344}\u{958}क\u{93C}"
        .chars()
        .collect();
    let mut seed: u32 = 0x9E37_79B9;
    let mut next = |n: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize % n
    };
    for _ in 0..3000 {
        let len = 1 + next(12);
        let s: String = (0..len).map(|_| pool[next(pool.len())]).collect();
        let n = normalize_for_search(&s);
        assert_eq!(n.normalized, normalize_whole(&s), "{s:?}");
        assert_eq!(n.starts.len(), n.normalized.len());
        assert_eq!(n.ends.len(), n.normalized.len());
    }
}

// ───────────── モックとの照合 ─────────────

#[derive(Deserialize)]
struct Cases {
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    name: String,
    text: String,
    query: String,
    terms: Vec<String>,
    normalized: String,
    hit: bool,
    lines: Vec<CaseLine>,
}

#[derive(Deserialize)]
struct CaseLine {
    line: u32,
    matched: Vec<String>,
}

#[test]
fn matches_mock_on_shared_cases() {
    let cases: Cases = serde_json::from_str(include_str!("cases.json")).unwrap();
    assert!(cases.cases.len() > 400);
    let mut failures = Vec::new();
    for c in &cases.cases {
        let terms = search_terms(&c.query);
        let normalized = normalize_for_search(&c.text).normalized;
        let r = search_notes(&[(p("n.md"), c.text.clone())], &c.query, None);
        let lines: Vec<(u32, Vec<String>)> = r
            .notes
            .first()
            .map(|n| {
                n.matches
                    .iter()
                    .map(|m| (m.at.line, m.matched.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let expected: Vec<(u32, Vec<String>)> = c
            .lines
            .iter()
            .map(|l| (l.line, l.matched.clone()))
            .collect();
        if terms != c.terms
            || normalized != c.normalized
            || r.notes.is_empty() == c.hit
            || lines != expected
        {
            failures.push(format!(
                "{}: text={:?} query={:?} terms={terms:?} (期待 {:?}) lines={lines:?} (期待 {expected:?})",
                c.name, c.text, c.query, c.terms
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "モックと食い違う:\n{}",
        failures.join("\n")
    );
}

// ───────────── Indexes（ロックと indexNotReady） ─────────────

struct NullSink;

impl IndexSink for NullSink {
    fn ready(&self, _: IndexReadyPayload) {}
}

/// テスト用の一時フォルダ（`%TEMP%\earlymd-b3-test-*`）。落とすと全体を消す
struct TempVault {
    base: std::path::PathBuf,
}

impl TempVault {
    fn new(tag: &str) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = std::env::temp_dir().join(format!(
            "earlymd-b3-test-{tag}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(base.join("vault")).unwrap();
        TempVault { base }
    }

    fn write(&self, rel: &str, text: &str) {
        let path = self.base.join("vault").join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// Vault を開いて索引を作る（作り終わるまで待つ）
    fn open_indexed(&self) -> (Arc<Vault>, Indexes) {
        let vault = Arc::new(Vault::open(self.base.join("vault").to_str().unwrap()).unwrap());
        let entries = vault.scan().unwrap().entries;
        let indexes = Indexes::default();
        indexes.begin(Arc::clone(&vault));
        let index = crate::index::build(&vault, &entries);
        indexes.finish(&vault, index, &NullSink);
        (vault, indexes)
    }
}

impl Drop for TempVault {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

fn args(query: &str, unsaved: Vec<UnsavedNote>) -> SearchArgs {
    SearchArgs {
        query: query.into(),
        unsaved,
        max_notes: None,
    }
}

#[test]
fn indexes_search_reports_not_ready_and_uses_unsaved() {
    let tv = TempVault::new("small");
    tv.write("a.md", "\u{FEFF}ディスクの語\r\n二行目");
    tv.write("b.md", "ディスクの語");
    let vault = Arc::new(Vault::open(tv.base.join("vault").to_str().unwrap()).unwrap());
    let indexes = Indexes::default();
    // 作成前・作成中は、空の検索語でも indexNotReady
    for q in ["語", ""] {
        assert_eq!(
            indexes.search(&vault, args(q, vec![])),
            Err(IpcError::IndexNotReady)
        );
    }
    indexes.begin(Arc::clone(&vault));
    assert_eq!(
        indexes.search(&vault, args("語", vec![])),
        Err(IpcError::IndexNotReady)
    );
    drop(indexes);

    let (vault, indexes) = tv.open_indexed();
    let r = indexes.search(&vault, args("ディスク", vec![])).unwrap();
    assert_eq!(
        table(&r),
        vec![
            ("a.md".into(), vec![(1, owned(&["ディスク"]))]),
            ("b.md".into(), vec![(1, owned(&["ディスク"]))]),
        ],
        "BOM は本文に含めない"
    );
    let unsaved = vec![UnsavedNote {
        path: p("b.md"),
        text: "書きかけ".into(),
    }];
    let r = indexes.search(&vault, args("ディスク", unsaved)).unwrap();
    assert_eq!(table(&r).len(), 1);
    assert_eq!(r.notes[0].path.0, "a.md");
}

// ───────────── テスト用の差し込み口（検索の本体の始まり） ─────────────

thread_local! {
    /// [`search_notes`] が語を分けた後、ノートを調べ始める前に呼ぶ関数（このスレッドだけ）
    static SEARCH_HOOK: std::cell::RefCell<Option<Box<dyn FnMut()>>> =
        const { std::cell::RefCell::new(None) };
}

/// 差し込み口を呼ぶ（製品コードの `search_notes` からテストのときだけ呼ばれる）
pub(super) fn run_search_hook() {
    SEARCH_HOOK.with(|hook| {
        if let Some(f) = hook.borrow_mut().as_mut() {
            f();
        }
    });
}

#[test]
fn search_does_not_hold_the_lock_while_searching() {
    // 実際の Indexes::search の検索中（写し取りの後）に、別のスレッドが書き込みのロックを取れることを
    // タイムアウト付きで確かめる。検索がロックを持ったままなら、書き込みは取れずに時間切れになる
    let tv = TempVault::new("lock");
    tv.write("a.md", "語");
    let (vault, indexes) = tv.open_indexed();
    let acquired = std::rc::Rc::new(std::cell::Cell::new(None::<bool>));
    let seen = std::rc::Rc::clone(&acquired);
    let writer_side = indexes.clone();
    SEARCH_HOOK.with(|hook| {
        *hook.borrow_mut() = Some(Box::new(move || {
            let (tx, rx) = std::sync::mpsc::channel();
            let w = writer_side.clone();
            std::thread::spawn(move || {
                let guard = w.write();
                let _ = tx.send(());
                drop(guard);
            });
            seen.set(Some(
                rx.recv_timeout(std::time::Duration::from_secs(5)).is_ok(),
            ));
        }));
    });
    let r = indexes.search(&vault, args("語", vec![]));
    SEARCH_HOOK.with(|hook| *hook.borrow_mut() = None);
    assert_eq!(r.unwrap().notes.len(), 1);
    assert_eq!(
        acquired.get(),
        Some(true),
        "検索中に書き込みのロックが取れなかった（差し込み口が呼ばれなかったなら None）"
    );
}

#[test]
fn indexes_search_rejects_invalid_unsaved_paths() {
    let tv = TempVault::new("paths");
    tv.write("a.md", "needle");
    let (vault, indexes) = tv.open_indexed();
    let cases = [
        ("../outside.md", PathViolation::OutsideVault),
        ("a/../../outside.md", PathViolation::OutsideVault),
        ("C:/Windows/x.md", PathViolation::OutsideVault),
        ("/abs.md", PathViolation::OutsideVault),
        (".obsidian/private.md", PathViolation::ObsidianFolder),
        ("CON.md", PathViolation::InvalidName),
        ("a?.md", PathViolation::InvalidName),
        ("", PathViolation::VaultRoot),
    ];
    for (path, violation) in cases {
        for query in ["needle", ""] {
            let unsaved = vec![
                UnsavedNote {
                    path: p("a.md"),
                    text: "needle".into(),
                },
                UnsavedNote {
                    path: p(path),
                    text: "needle".into(),
                },
            ];
            assert_eq!(
                indexes.search(&vault, args(query, unsaved)),
                Err(IpcError::InvalidPath {
                    path: path.into(),
                    violation,
                }),
                "{path:?} / 検索語 {query:?}"
            );
        }
    }
    // 作成中でもパスの違反を先に返す（モックと同じ順）
    let building = Indexes::default();
    building.begin(Arc::clone(&vault));
    let unsaved = vec![UnsavedNote {
        path: p("../x.md"),
        text: String::new(),
    }];
    assert!(matches!(
        building.search(&vault, args("a", unsaved)),
        Err(IpcError::InvalidPath { .. })
    ));
    // 正しいパスは正規化して照合する（`./`・重なった `/`）
    let unsaved = vec![UnsavedNote {
        path: p("./a.md"),
        text: "書きかけ".into(),
    }];
    let r = indexes.search(&vault, args("書きかけ", unsaved)).unwrap();
    assert_eq!(r.notes.len(), 1);
    assert_eq!(r.notes[0].path.0, "a.md");
}

// ───────────── 5,000 件の試験 Vault（リリースビルドで実行） ─────────────

/// 5 KB 前後の本文（日本語と英語を混ぜる）
fn sample_note(i: usize) -> String {
    let words = [
        "会議",
        "議事録",
        "プロジェクト",
        "ｶﾀｶﾅ",
        "検索",
        "メモ",
        "Markdown",
        "Rust",
        "TypeScript",
        "ＡＢＣ",
        "設計",
        "実装",
        "テスト",
        "リリース",
        "editor",
        "Obsidian",
        "タグ",
        "リンク",
    ];
    let mut s = format!("---\ntags: [t{}]\n---\n# ノート {i}\n\n", i % 50);
    let mut k = i;
    while s.len() < 5 * 1024 {
        k = k.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        let w = words[(k >> 8) % words.len()];
        s.push_str(w);
        s.push_str(if (k >> 4).is_multiple_of(9) {
            "。\n"
        } else {
            " "
        });
        if (k >> 3).is_multiple_of(97) {
            s.push_str(&format!("[[ノート {}]] ", (k >> 10) % 5000));
        }
    }
    if i % 1000 == 7 {
        s.push_str("\nまれな語 zyxwv\n");
    }
    s
}

#[test]
#[ignore = "5,000 件の試験 Vault での計測。リリースビルドで実行する"]
fn search_5000_notes_within_one_second() {
    let tv = TempVault::new("perf");
    for i in 0..5000 {
        tv.write(&format!("d{}/n{i:04}.md", i % 20), &sample_note(i));
    }
    let (vault, indexes) = tv.open_indexed();
    let total: usize = indexes
        .read(&vault, |index| index.notes().map(|n| n.text.len()).sum())
        .unwrap();
    println!("ノート 5000 件、本文の合計 {} バイト", total);
    assert_eq!(indexes.read(&vault, Index::note_count).unwrap(), 5000);
    // 未保存の本文（開いているタブ 10 件）
    let unsaved: Vec<UnsavedNote> = (0..10)
        .map(|i| UnsavedNote {
            path: p(&format!("d{}/n{i:04}.md", i % 20)),
            text: format!("{}\n未保存の語", sample_note(i)),
        })
        .collect();
    // 境界の表は最初の検索で作る（その時間も 1 回目に含める）
    let queries = [
        ("ほぼ全件に一致（上限 200 で打ち切り）", "会議"),
        ("全角・半角の違う語", "ｶﾀｶﾅ abc"),
        ("複数語の AND", "議事録 プロジェクト rust"),
        ("まれな語", "まれな語 ZYXWV"),
        ("どれにも一致しない", "存在しない語"),
        ("未保存の本文だけにある語", "未保存の語"),
    ];
    let mut worst = std::time::Duration::ZERO;
    for (label, q) in queries {
        let start = std::time::Instant::now();
        let r = indexes.search(&vault, args(q, unsaved.clone())).unwrap();
        let took = start.elapsed();
        worst = worst.max(took);
        let lines: usize = r.notes.iter().map(|n| n.matches.len()).sum();
        println!(
            "{label}（{q}）：{:.1} ミリ秒、ノート {} 件、行 {lines} 件、打ち切り {}",
            took.as_secs_f64() * 1000.0,
            r.notes.len(),
            r.truncated
        );
    }
    // ロックを持つ時間（本文の写し取り）
    let start = std::time::Instant::now();
    let snap = indexes
        .read(&vault, |index| snapshot(index, unsaved.clone()))
        .unwrap();
    println!(
        "読み取りロックを持つ時間（写し取り）：{:.1} ミリ秒（{} 件）",
        start.elapsed().as_secs_f64() * 1000.0,
        snap.len()
    );
    assert!(
        worst < std::time::Duration::from_secs(1),
        "最も遅い検索 {worst:?} が 1 秒を超えた"
    );
}
