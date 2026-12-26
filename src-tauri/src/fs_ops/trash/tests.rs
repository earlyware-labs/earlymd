//! ごみ箱への削除（設計書 8.6、S1 の判定方法）の単体テスト。
//!
//! **実際にごみ箱へ送らない。** ごみ箱へ送る操作（`Recycler`）・ごみ箱の設定（`BinSettings`）・ファイルシステムの
//! 読み取り（`FsRead`）を偽物に差し替え、`PostDeleteItem` の報告と操作後の実在の組み合わせから判定を確かめる。
//! 偽のファイルシステムのパス（`C:\v\...`）は実在しなくてよく、実際のファイルには触れない。
//!
//! 実際のファイルを使うテスト（パス検証・監視との連携・実際の大きさの計測）は、テスト用の一時フォルダ
//! （`%TEMP%\earlymd-a3-trash-*`。既存のものを再利用せず排他的に作る）の中だけで行い、ごみ箱の代わりに
//! 同じ一時フォルダの中の `bin` へ移す偽物を使う。ごみ箱の設定を読むテストは読み取りだけ。

use super::*;
use crate::diag_log::DiagSink;
use crate::ipc::events::VaultChangedPayload;
use crate::ipc::events::VaultRescanPayload;
use crate::ipc::types::FileEntry;
use crate::watcher::{EventSink, WatchSession};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// ───────────── HRESULT ─────────────

const S_OK: i32 = 0;
/// COPYENGINE_S_DONT_PROCESS_CHILDREN（ごみ箱へ送れたときに実際に観察した値）
const S_DONE: i32 = 0x0027_0008;
const NOT_HANDLED: i32 = COPYENGINE_S_NOT_HANDLED;
const IGNORED: i32 = COPYENGINE_S_USER_IGNORED;
const SHARING_SRC: i32 = COPYENGINE_E_SHARING_VIOLATION_SRC;
const SHARING_DEST: i32 = COPYENGINE_E_SHARING_VIOLATION_DEST;
const E_ABORT: i32 = 0x8000_4004_u32 as i32;
const E_FAIL: i32 = 0x8000_4005_u32 as i32;
const MB: u64 = 1024 * 1024;

// ───────────── 偽のファイルシステム ─────────────

#[derive(Debug, Clone, Copy)]
enum Node {
    Dir,
    File(u64),
    Link,
}

/// 偽のファイルシステムへの変更（再検証の始めに差し込む。O1）
type FsChange = Box<dyn FnOnce(&FakeFs)>;

/// 偽のファイルシステム（パスは実在しなくてよい）。エラーは Windows のエラー番号で起こす
#[derive(Default)]
struct FakeFs {
    nodes: RefCell<BTreeMap<PathBuf, Node>>,
    /// `node` が返すエラー
    node_errors: RefCell<HashMap<PathBuf, i32>>,
    /// `children` 自体が返すエラー
    list_errors: RefCell<HashMap<PathBuf, i32>>,
    /// `children` の途中の項目が返すエラー
    entry_errors: RefCell<HashMap<PathBuf, i32>>,
    /// クラウドだけのファイル（O1）
    cloud: RefCell<Vec<PathBuf>>,
    /// 項目の日時（差し替えの真似。無ければ (0, 0)。O1）
    times: RefCell<HashMap<PathBuf, (u64, u64)>>,
    /// 項目の実体の ID（同じ大きさ・日時の別の項目への差し替えの真似。無ければ (1, 0)）
    ids: RefCell<HashMap<PathBuf, FileIdentity>>,
    /// `state` が呼ばれた回数（パスごと）
    visits: RefCell<HashMap<PathBuf, u32>>,
    /// このパスの `state` が 2 回目に呼ばれる直前（＝再検証の始め）に 1 回だけ実行する変更（O1）
    on_second_visit: RefCell<Option<(PathBuf, FsChange)>>,
}

fn p(s: &str) -> PathBuf {
    PathBuf::from(s)
}

impl FakeFs {
    fn with(nodes: &[(&str, Node)]) -> FakeFs {
        let fs = FakeFs::default();
        for (path, node) in nodes {
            fs.nodes.borrow_mut().insert(p(path), *node);
        }
        fs
    }

    /// 配下ごと消す（ごみ箱へ送れた・完全削除されたことにする）
    fn remove(&self, path: &str) {
        let base = p(path);
        self.nodes
            .borrow_mut()
            .retain(|k, _| !(k == &base || k.starts_with(&base)));
    }

    fn fail_node(&self, path: &str, code: i32) {
        self.node_errors.borrow_mut().insert(p(path), code);
    }

    fn fail_list(&self, path: &str, code: i32) {
        self.list_errors.borrow_mut().insert(p(path), code);
    }

    fn fail_entry(&self, dir: &str, code: i32) {
        self.entry_errors.borrow_mut().insert(p(dir), code);
    }
}

impl FsRead for FakeFs {
    fn node(&self, path: &Path) -> io::Result<NodeKind> {
        if let Some(code) = self.node_errors.borrow().get(path) {
            return Err(io::Error::from_raw_os_error(*code));
        }
        match self.nodes.borrow().get(path) {
            Some(Node::Dir) => Ok(NodeKind::Dir),
            Some(Node::File(size)) => Ok(NodeKind::File { size: *size }),
            Some(Node::Link) => Ok(NodeKind::Link),
            None => {
                let parent_exists = path
                    .parent()
                    .is_some_and(|parent| self.nodes.borrow().contains_key(parent));
                // 親が無ければ ERROR_PATH_NOT_FOUND、親があれば ERROR_FILE_NOT_FOUND（Windows と同じ）
                Err(io::Error::from_raw_os_error(if parent_exists {
                    2
                } else {
                    3
                }))
            }
        }
    }

    fn children(&self, dir: &Path) -> io::Result<Vec<io::Result<PathBuf>>> {
        if let Some(code) = self.list_errors.borrow().get(dir) {
            return Err(io::Error::from_raw_os_error(*code));
        }
        let mut out: Vec<io::Result<PathBuf>> = self
            .nodes
            .borrow()
            .keys()
            .filter(|k| k.parent() == Some(dir))
            .cloned()
            .map(Ok)
            .collect();
        if let Some(code) = self.entry_errors.borrow().get(dir) {
            out.push(Err(io::Error::from_raw_os_error(*code)));
        }
        Ok(out)
    }

    fn state(&self, path: &Path) -> io::Result<NodeState> {
        let visits = {
            let mut v = self.visits.borrow_mut();
            let n = v.entry(path.to_path_buf()).or_insert(0);
            *n += 1;
            *n
        };
        if visits == 2 {
            let hook = {
                let mut slot = self.on_second_visit.borrow_mut();
                match slot.as_ref() {
                    Some((p, _)) if p == path => slot.take(),
                    _ => None,
                }
            };
            if let Some((_, f)) = hook {
                f(self);
            }
        }
        let kind = self.node(path)?;
        Ok(NodeState {
            kind,
            cloud_only: self.cloud.borrow().iter().any(|c| c == path),
            times: Some(self.times.borrow().get(path).copied().unwrap_or((0, 0))),
            id: Some(self.ids.borrow().get(path).copied().unwrap_or((1, [0; 16]))),
        })
    }
}

impl FakeFs {
    /// 対象（`path`）の再検証の始めに、`f` で偽のファイルシステムを変える
    fn change_before_recheck(&self, path: &str, f: impl FnOnce(&FakeFs) + 'static) {
        *self.on_second_visit.borrow_mut() = Some((p(path), Box::new(f)));
    }
}

/// 偽のごみ箱の設定。読まれた回数を数える
struct FakeBin {
    info: BinInfo,
    reads: Cell<usize>,
}

impl FakeBin {
    fn new(info: BinInfo) -> FakeBin {
        FakeBin {
            info,
            reads: Cell::new(0),
        }
    }
}

impl BinSettings for FakeBin {
    fn bin_info(&self, _target: &Path) -> BinInfo {
        self.reads.set(self.reads.get() + 1);
        self.info.clone()
    }
}

/// ローカルドライブの普通の設定（上限 `max_mb` MB）
fn local(max_mb: u32) -> BinInfo {
    BinInfo {
        volume_guid: Some("{00000000-0000-0000-0000-000000000000}".into()),
        max_capacity_mb: Some(max_mb),
        nuke_on_delete: Some(0),
        volume_total: Some(500_000 * MB),
        ..BinInfo::default()
    }
}

/// 決めた記録を返し、偽のファイルシステムから決めた項目を消す（実際には何も消さない）
struct ScriptedRecycler<'a> {
    fs: &'a FakeFs,
    remove: Vec<&'a str>,
    run: Result<RecycleRun, i32>,
    calls: Cell<usize>,
}

impl<'a> ScriptedRecycler<'a> {
    fn new(fs: &'a FakeFs, remove: Vec<&'a str>, run: Result<RecycleRun, i32>) -> Self {
        ScriptedRecycler {
            fs,
            remove,
            run,
            calls: Cell::new(0),
        }
    }
}

impl Recycler for ScriptedRecycler<'_> {
    fn recycle(&self, _target: &Path) -> Result<RecycleRun, i32> {
        self.calls.set(self.calls.get() + 1);
        for path in &self.remove {
            self.fs.remove(path);
        }
        self.run.clone()
    }
}

fn post(path: &str, hr: i32, recycled_to: bool, is_target: bool) -> PostReport {
    PostReport {
        path: Some(p(path)),
        hr,
        recycled_to,
        is_target,
    }
}

fn run(perform_hr: i32, aborted: bool, posts: Vec<PostReport>) -> RecycleRun {
    RecycleRun {
        perform_hr,
        any_aborted: Some(aborted),
        posts,
        vetoed: 0,
    }
}

fn vp(s: &str) -> VaultPath {
    VaultPath(s.into())
}

fn removed(path: &str, kind: EntryKind) -> VaultChange {
    VaultChange::Removed {
        path: vp(path),
        kind,
        origin: ChangeOrigin::App,
    }
}

/// 偽物で `trash_target` を実行する（対象は `C:\v\` の下の `rel`）
fn trash_with(
    fs: &FakeFs,
    bin: &FakeBin,
    recycler: &ScriptedRecycler<'_>,
    rel: &str,
) -> TrashResult {
    trash_logged(fs, bin, recycler, rel, &MemoryLog::default())
}

/// 診断ログの出力先を指定して `trash_target` を実行する
fn trash_logged(
    fs: &FakeFs,
    bin: &FakeBin,
    recycler: &ScriptedRecycler<'_>,
    rel: &str,
    log: &dyn DiagSink,
) -> TrashResult {
    let env = TrashEnv {
        fs,
        bin,
        recycler,
        log,
    };
    let abs = rel.split('/').fold(p(r"C:\v"), |acc, part| acc.join(part));
    trash_target(&abs, &vp(rel), &env)
}

/// 診断ログを記録するだけの出力先
#[derive(Default)]
struct MemoryLog(Mutex<Vec<String>>);

impl DiagSink for MemoryLog {
    fn append(&self, line: &str) -> io::Result<()> {
        self.0.lock().unwrap().push(line.to_string());
        Ok(())
    }
}

impl MemoryLog {
    fn lines(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
}

/// 書き込みに必ず失敗する出力先（ディスクがいっぱい・場所が無いなど）
struct FailingLog;

impl DiagSink for FailingLog {
    fn append(&self, _line: &str) -> io::Result<()> {
        Err(io::Error::other("書けない"))
    }
}

/// 対象 `C:\v\n.md`（1 KB）だけの偽のファイルシステム
fn single_file() -> FakeFs {
    FakeFs::with(&[(r"C:\v", Node::Dir), (r"C:\v\n.md", Node::File(1024))])
}

/// 対象 `C:\v\f`（中に a.md・locked.md・sub\c.md）の偽のファイルシステム
fn folder() -> FakeFs {
    FakeFs::with(&[
        (r"C:\v", Node::Dir),
        (r"C:\v\f", Node::Dir),
        (r"C:\v\f\a.md", Node::File(10)),
        (r"C:\v\f\locked.md", Node::File(10)),
        (r"C:\v\f\sub", Node::Dir),
        (r"C:\v\f\sub\c.md", Node::File(10)),
    ])
}

// ───────────── hrDelete の分類・実在確認・項目の状態 ─────────────

#[test]
fn classify_hr_distinguishes_kinds() {
    assert_eq!(classify_hr(S_OK), PostKind::Completed);
    // 成功値は S_OK だけではない
    assert_eq!(classify_hr(S_DONE), PostKind::Completed);
    assert_eq!(classify_hr(NOT_HANDLED), PostKind::NotHandled);
    assert_eq!(classify_hr(IGNORED), PostKind::Skipped);
    assert_eq!(classify_hr(SHARING_SRC), PostKind::Failed);
    assert_eq!(classify_hr(E_ABORT), PostKind::Failed);
}

/// 「無い」と言えるのはファイル・パスが見つからないエラーのときだけ。それ以外は確認不能
#[test]
fn existence_only_not_found_codes_mean_gone() {
    let fs = FakeFs::with(&[(r"C:\v", Node::Dir)]);
    assert_eq!(existence(&fs, &p(r"C:\v")), Existence::Exists);
    assert_eq!(existence(&fs, &p(r"C:\v\x")), Existence::NotFound); // 2
    assert_eq!(existence(&fs, &p(r"C:\v\x\y")), Existence::NotFound); // 3
                                                                      // アクセス拒否・共有違反・ネットワークパスが無い・ネットワーク名が無効・接続切れ・ネットワークが無い
    for code in [5, 32, 53, 64, 67, 1231] {
        fs.fail_node(r"C:\v\e", code);
        assert!(
            matches!(existence(&fs, &p(r"C:\v\e")), Existence::Unknown(_)),
            "{code} は確認不能"
        );
    }
}

/// 実際のファイルシステムでも、無いパスは「無い」、あるパスは「ある」（読み取りだけ）
#[test]
fn real_fs_existence() {
    let dir = std::env::temp_dir();
    assert_eq!(existence(&RealFs, &dir), Existence::Exists);
    let missing = dir.join(format!(
        "earlymd-a3-missing-{}-{}",
        std::process::id(),
        token()
    ));
    assert_eq!(existence(&RealFs, &missing), Existence::NotFound);
    assert_eq!(
        existence(&RealFs, &missing.join("child")),
        Existence::NotFound
    );
}

#[test]
fn item_status_table() {
    use Existence::{Exists, NotFound};
    let unknown = Existence::Unknown("アクセス拒否".into());
    // 確認不能
    assert!(matches!(
        item_status(PostKind::Completed, true, &unknown),
        ItemStatus::Unknown(_)
    ));
    // ある＋処理を終えた → 不明（処理済みなのに残っている）
    assert!(matches!(
        item_status(PostKind::Completed, true, &Exists),
        ItemStatus::Unknown(_)
    ));
    // ある＋それ以外 → 残っている
    for kind in [PostKind::NotHandled, PostKind::Skipped, PostKind::Failed] {
        assert_eq!(item_status(kind, false, &Exists), ItemStatus::Remaining);
    }
    // 無い＋処理を終えた・処理途中＋ごみ箱側の項目あり → ごみ箱へ送れた
    for kind in [PostKind::Completed, PostKind::NotHandled] {
        assert_eq!(item_status(kind, true, &NotFound), ItemStatus::Recycled);
        // ごみ箱側の項目が無い → 完全削除された
        assert_eq!(
            item_status(kind, false, &NotFound),
            ItemStatus::PermanentlyDeleted
        );
    }
    // 無い＋失敗・スキップ → 不明（失敗なのに消えている）
    for kind in [PostKind::Skipped, PostKind::Failed] {
        assert!(matches!(
            item_status(kind, true, &NotFound),
            ItemStatus::Unknown(_)
        ));
    }
}

// ───────────── 事前チェック ─────────────

#[test]
fn limit_from_settings() {
    assert_eq!(recycle_limit(&local(100)), Ok(100 * MB));
    // ポリシーの割合（ドライブの容量の %）が小さければそちら
    let mut info = local(100_000);
    info.volume_total = Some(1000 * MB);
    info.policy_size_percent = Some(5);
    assert_eq!(recycle_limit(&info), Ok(50 * MB));
    // 割合があっても MaxCapacity の方が小さければそちら
    info.max_capacity_mb = Some(10);
    assert_eq!(recycle_limit(&info), Ok(10 * MB));
}

#[test]
fn limit_unavailable_stops() {
    // ボリュームを特定できない（ネットワークドライブ・subst）
    let mut info = local(100);
    info.volume_guid = None;
    assert_eq!(recycle_limit(&info), Err(TrashBlockReason::VolumeUnknown));
    // ごみ箱を使わない設定
    let mut info = local(100);
    info.nuke_on_delete = Some(1);
    assert_eq!(
        recycle_limit(&info),
        Err(TrashBlockReason::RecycleBinDisabled)
    );
    let mut info = local(100);
    info.policy_no_recycle = Some(1);
    assert_eq!(
        recycle_limit(&info),
        Err(TrashBlockReason::RecycleBinDisabled)
    );
    // 上限が求められない（小さく見積もらない）
    let mut info = local(100);
    info.max_capacity_mb = None;
    assert!(matches!(
        recycle_limit(&info),
        Err(TrashBlockReason::SizeUnknown { .. })
    ));
    let mut info = local(100);
    info.errors.push("レジストリを読めない".into());
    assert!(matches!(
        recycle_limit(&info),
        Err(TrashBlockReason::SizeUnknown { .. })
    ));
    let mut info = local(100);
    info.policy_size_percent = Some(5);
    info.volume_total = None;
    assert!(matches!(
        recycle_limit(&info),
        Err(TrashBlockReason::SizeUnknown { .. })
    ));
}

fn measured(size: u64) -> Result<Measured, String> {
    Ok(Measured {
        size,
        items: Vec::new(),
    })
}

#[test]
fn precheck_compares_size_with_limit() {
    // ちょうど上限は通す
    assert!(precheck(&local(100), || measured(100 * MB)).is_ok());
    assert_eq!(
        precheck(&local(100), || measured(100 * MB + 1)).map(|m| m.size),
        Err(TrashBlockReason::TooLarge {
            size: 100 * MB + 1,
            limit: 100 * MB
        })
    );
    // S1 の 6：この PC の C: の上限（26,414 MB）を 64 GiB のファイルが超える
    assert_eq!(
        precheck(&local(26_414), || measured(64 * 1024 * MB)).map(|m| m.size),
        Err(TrashBlockReason::TooLarge {
            size: 64 * 1024 * MB,
            limit: 27_697_086_464
        })
    );
    // 大きさを求められない
    assert!(matches!(
        precheck(&local(100), || Err("アクセス拒否".into())),
        Err(TrashBlockReason::SizeUnknown { .. })
    ));
}

/// 上限が求められなければ、大きさを数えずに中止する
#[test]
fn precheck_does_not_measure_without_limit() {
    let mut info = local(100);
    info.volume_guid = None;
    let mut measured_called = false;
    let result = precheck(&info, || {
        measured_called = true;
        measured(0)
    });
    assert_eq!(result.map(|m| m.size), Err(TrashBlockReason::VolumeUnknown));
    assert!(!measured_called);
}

// ───────────── 大きさの計測（S1 の注意 4） ─────────────

/// 入れ子になったフォルダの中身を漏れなく合計し、親を子より先に並べる
#[test]
fn measure_sums_nested_folders() {
    let fs = FakeFs::with(&[
        (r"C:\v", Node::Dir),
        (r"C:\v\f", Node::Dir),
        (r"C:\v\f\a.md", Node::File(1)),
        (r"C:\v\f\b.png", Node::File(20)),
        (r"C:\v\f\s", Node::Dir),
        (r"C:\v\f\s\t", Node::Dir),
        (r"C:\v\f\s\t\c.md", Node::File(300)),
        (r"C:\v\f\s\d.md", Node::File(4000)),
    ]);
    let m = measure(&fs, &p(r"C:\v\f"), &vp("f")).unwrap();
    assert_eq!(m.size, 4321);
    let rels: Vec<&str> = m.items.iter().map(|i| i.rel.0.as_str()).collect();
    assert_eq!(rels.len(), 7);
    assert_eq!(rels[0], "f");
    for (i, item) in m.items.iter().enumerate() {
        if let Some((parent, _)) = item.rel.0.rsplit_once('/') {
            let at = rels.iter().position(|r| *r == parent).unwrap();
            assert!(at < i, "{} の親が後にある", item.rel.0);
        }
    }
    let kind = |rel: &str| m.items.iter().find(|i| i.rel.0 == rel).unwrap().kind;
    assert_eq!(kind("f/s/t"), EntryKind::Folder);
    assert_eq!(kind("f/s/t/c.md"), EntryKind::Note);
    assert_eq!(kind("f/b.png"), EntryKind::File);
}

/// 途中の項目でメタデータの取得や列挙に失敗したら、飛ばさずにエラーにする
#[test]
fn measure_fails_on_unreadable_items() {
    let fs = folder();
    fs.fail_node(r"C:\v\f\sub\c.md", 5);
    assert!(measure(&fs, &p(r"C:\v\f"), &vp("f")).is_err());

    let fs = folder();
    fs.fail_list(r"C:\v\f\sub", 5);
    assert!(measure(&fs, &p(r"C:\v\f"), &vp("f")).is_err());

    let fs = folder();
    fs.fail_entry(r"C:\v\f", 1231);
    assert!(measure(&fs, &p(r"C:\v\f"), &vp("f")).is_err());

    // 対象そのものが読めない
    let fs = folder();
    fs.fail_node(r"C:\v\f", 5);
    assert!(measure(&fs, &p(r"C:\v\f"), &vp("f")).is_err());
}

/// シンボリックリンク・ジャンクションは先をたどらず、大きさに数えない
#[test]
fn measure_does_not_follow_links() {
    let fs = FakeFs::with(&[
        (r"C:\v", Node::Dir),
        (r"C:\v\f", Node::Dir),
        (r"C:\v\f\a.md", Node::File(5)),
        (r"C:\v\f\junction", Node::Link),
        // リンクの「中」に見える項目があっても数えない（偽のファイルシステムでは列挙できてしまう形にする）
        (r"C:\v\f\junction\huge.bin", Node::File(u64::MAX)),
        (r"C:\v\f\file-link.md", Node::Link),
    ]);
    let m = measure(&fs, &p(r"C:\v\f"), &vp("f")).unwrap();
    assert_eq!(m.size, 5);
    assert!(!m.items.iter().any(|i| i.rel.0.contains("huge")));
    // リンクそのものは項目として持つ（無くなったら知らせる）
    assert!(m.items.iter().any(|i| i.rel.0 == "f/junction"));
    // 対象そのものがリンクなら 0
    let m = measure(&fs, &p(r"C:\v\f\junction"), &vp("f/junction")).unwrap();
    assert_eq!(m.size, 0);
}

/// 合計が u64 を超えても、あふれずに上限に張り付く（結果は「上限超え」）
#[test]
fn measure_saturates() {
    let fs = FakeFs::with(&[
        (r"C:\v", Node::Dir),
        (r"C:\v\f", Node::Dir),
        (r"C:\v\f\a", Node::File(u64::MAX)),
        (r"C:\v\f\b", Node::File(u64::MAX - 1)),
        (r"C:\v\f\c", Node::File(7)),
    ]);
    let m = measure(&fs, &p(r"C:\v\f"), &vp("f")).unwrap();
    assert_eq!(m.size, u64::MAX);
    let bin = FakeBin::new(local(u32::MAX));
    let recycler = ScriptedRecycler::new(&fs, vec![], Ok(run(S_OK, false, vec![])));
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert!(matches!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::TooLarge { size: u64::MAX, .. }
        }
    ));
    assert_eq!(recycler.calls.get(), 0);
}

// ───────────── 事前チェックで中止（ごみ箱へ送る操作を呼ばない） ─────────────

#[test]
fn blocked_by_precheck_never_calls_recycler() {
    let cases: Vec<(BinInfo, TrashBlockReason)> = vec![
        (
            BinInfo {
                volume_guid: None,
                ..local(100)
            },
            TrashBlockReason::VolumeUnknown,
        ),
        (
            BinInfo {
                nuke_on_delete: Some(1),
                ..local(100)
            },
            TrashBlockReason::RecycleBinDisabled,
        ),
        (
            BinInfo {
                policy_no_recycle: Some(1),
                ..local(100)
            },
            TrashBlockReason::RecycleBinDisabled,
        ),
        (
            local(0),
            TrashBlockReason::TooLarge {
                size: 1024,
                limit: 0,
            },
        ),
    ];
    for (info, expected) in cases {
        let fs = single_file();
        let bin = FakeBin::new(info);
        let recycler = ScriptedRecycler::new(&fs, vec![r"C:\v\n.md"], Ok(run(S_OK, false, vec![])));
        let result = trash_with(&fs, &bin, &recycler, "n.md");
        assert_eq!(
            result.outcome,
            TrashOutcome::NotTrashed { reason: expected }
        );
        assert!(result.changes.is_empty());
        assert_eq!(recycler.calls.get(), 0, "ごみ箱へ送る操作を呼ばない");
        assert!(fs.nodes.borrow().contains_key(&p(r"C:\v\n.md")));
    }
    // 大きさを数える途中で読めない項目があった
    let fs = folder();
    fs.fail_node(r"C:\v\f\sub\c.md", 5);
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(&fs, vec![r"C:\v\f"], Ok(run(S_OK, false, vec![])));
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert!(matches!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::SizeUnknown { .. }
        }
    ));
    assert_eq!(recycler.calls.get(), 0);
}

/// クラウドだけのファイル（OneDrive のファイル オンデマンド）は、Shell がごみ箱に入れずに消すので、
/// 対象そのものでもフォルダの中でも、ごみ箱へ送る操作を呼ばずに中止する（O1、F-05）
#[test]
fn cloud_only_files_are_not_recycled() {
    for (target, cloud) in [("n.md", r"C:\v\n.md"), ("f", r"C:\v\f\sub\c.md")] {
        let fs = if target == "f" {
            folder()
        } else {
            single_file()
        };
        fs.cloud.borrow_mut().push(p(cloud));
        let bin = FakeBin::new(local(100));
        let recycler = ScriptedRecycler::new(&fs, vec![r"C:\v"], Ok(run(S_OK, false, vec![])));
        let result = trash_with(&fs, &bin, &recycler, target);
        let expected = if target == "f" { "f/sub/c.md" } else { "n.md" };
        assert_eq!(
            result.outcome,
            TrashOutcome::NotTrashed {
                reason: TrashBlockReason::CloudOnly {
                    items: vec![vp(expected)]
                }
            },
            "{target}"
        );
        assert!(result.changes.is_empty());
        assert_eq!(recycler.calls.get(), 0, "ごみ箱へ送る操作を呼ばない");
    }
}

/// 配下の項目の状態（種類・属性）を読めない・見つからないときは、操作全体を中止する
/// （ごみ箱へ送る操作も変更の通知もしない）。最初の計測でも、Shell に渡す直前の再検証でも
#[test]
fn unreadable_state_aborts_everything() {
    for (code, at_recheck) in [(5, false), (2, false), (5, true), (2, true)] {
        let fs = folder();
        if at_recheck {
            fs.change_before_recheck(r"C:\v\f", move |fs| fs.fail_node(r"C:\v\f\sub\c.md", code));
        } else {
            fs.fail_node(r"C:\v\f\sub\c.md", code);
        }
        let bin = FakeBin::new(local(100));
        let recycler = ScriptedRecycler::new(&fs, vec![r"C:\v\f"], Ok(run(S_OK, false, vec![])));
        let result = trash_with(&fs, &bin, &recycler, "f");
        assert!(
            matches!(
                result.outcome,
                TrashOutcome::NotTrashed {
                    reason: TrashBlockReason::SizeUnknown { .. }
                }
            ),
            "{code} {at_recheck}: {:?}",
            result.outcome
        );
        assert!(result.changes.is_empty(), "変更の通知をしない");
        assert_eq!(recycler.calls.get(), 0, "ごみ箱へ送る操作を呼ばない");
        assert!(fs.nodes.borrow().contains_key(&p(r"C:\v\f\a.md")));
    }
}

/// 最初の計測の後、Shell に渡す直前の再検証で、配下に深い子が加わっていた・既存の子が
/// クラウドだけに変わっていた・差し替わっていた・消えていたら、全体を中止する（兄弟も含めて何も消さない）
#[test]
fn changes_after_measure_abort_everything() {
    let cases: Vec<(&str, FsChange, TrashBlockReason)> =
        vec![
        (
            "深い子が加わった",
            Box::new(|fs: &FakeFs| {
                fs.nodes
                    .borrow_mut()
                    .insert(p(r"C:\v\f\sub\deep"), Node::Dir);
                fs.nodes
                    .borrow_mut()
                    .insert(p(r"C:\v\f\sub\deep\new.png"), Node::File(5));
            }),
            TrashBlockReason::ChangedDuringCheck {
                path: vp("f/sub/deep"),
            },
        ),
        (
            "既存の子がクラウドだけに変わった",
            Box::new(|fs: &FakeFs| fs.cloud.borrow_mut().push(p(r"C:\v\f\sub\c.md"))),
            TrashBlockReason::CloudOnly {
                items: vec![vp("f/sub/c.md")],
            },
        ),
        (
            "既存の子が差し替わった（日時が違う）",
            Box::new(|fs: &FakeFs| {
                fs.times.borrow_mut().insert(p(r"C:\v\f\a.md"), (1, 1));
            }),
            TrashBlockReason::ChangedDuringCheck { path: vp("f/a.md") },
        ),
        (
            "既存の子が、種類・大きさ・日時の同じ別の項目に差し替わった（実体の ID だけが違う）",
            Box::new(|fs: &FakeFs| {
                fs.ids.borrow_mut().insert(p(r"C:\v\f\sub\c.md"), (1, [7; 16]));
            }),
            TrashBlockReason::ChangedDuringCheck {
                path: vp("f/sub/c.md"),
            },
        ),
        (
            "既存の子が消えた",
            Box::new(|fs: &FakeFs| fs.remove(r"C:\v\f\locked.md")),
            TrashBlockReason::ChangedDuringCheck {
                path: vp("f/locked.md"),
            },
        ),
    ];
    for (label, change, expected) in cases {
        let fs = folder();
        fs.change_before_recheck(r"C:\v\f", change);
        let before: Vec<PathBuf> = fs.nodes.borrow().keys().cloned().collect();
        let bin = FakeBin::new(local(100));
        let recycler = ScriptedRecycler::new(&fs, vec![r"C:\v\f"], Ok(run(S_OK, false, vec![])));
        let result = trash_with(&fs, &bin, &recycler, "f");
        assert_eq!(
            result.outcome,
            TrashOutcome::NotTrashed { reason: expected },
            "{label}"
        );
        assert!(result.changes.is_empty(), "{label}");
        assert_eq!(
            recycler.calls.get(),
            0,
            "{label}: ごみ箱へ送る操作を呼ばない"
        );
        // 兄弟を含め、最初にあった項目は（消えた 1 件を除いて）すべて残っている
        for path in before {
            if label == "既存の子が消えた" && path == p(r"C:\v\f\locked.md") {
                continue;
            }
            assert!(fs.nodes.borrow().contains_key(&path), "{label}: {path:?}");
        }
    }
}

/// クラウドだけの判定は `RECALL_ON_DATA_ACCESS` だけで決め、`0x00040000`
/// （ハンドルから取った値では `FILE_ATTRIBUTE_EA`）では決めない。通常・拡張属性つき・取り込み済み（プレースホルダーを
/// 見せる・隠すモード）・未取り込み（同）を同じ判定関数で確かめる（値は O1 の記録 1.1 の実測）
#[test]
fn cloud_only_attribute_rule() {
    let cases = [
        ("通常のファイル", 0x0000_0020, false),
        (
            "拡張属性つきのローカルのファイル（FILE_ATTRIBUTE_EA）",
            0x0004_0020,
            false,
        ),
        ("同期済み・取り込み済み（見せるモード）", 0x0000_0420, false),
        ("同期済み・取り込み済み（隠すモード）", 0x0000_0020, false),
        ("同期済みのフォルダ（UNPINNED）", 0x0010_0031, false),
        ("未取り込み（見せるモード）", 0x0050_1620, true),
        ("未取り込み（隠すモード）", 0x0050_0020, true),
    ];
    for (label, attrs, expected) in cases {
        assert_eq!(is_cloud_only_attributes(attrs), expected, "{label}");
    }
    // 実物のローカルのファイル・フォルダは、実際の取得でもクラウドだけでない
    let dir =
        std::env::temp_dir().join(format!("earlymd-o1-attr-{}", crate::fs_ops::random_token()));
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("a.md"), "a").unwrap();
    for path in [dir.clone(), dir.join("a.md")] {
        let state = RealFs.state(&path).unwrap();
        assert!(!state.cloud_only, "{path:?}");
        assert!(state.times.is_some());
        assert!(state.id.is_some(), "製品の読み取りは実体の ID を必ず埋める");
    }
    fs::remove_dir_all(&dir).unwrap();
}

/// 実物のファイルで、同じ大きさ・同じ作成日時・更新日時の別のファイルに置き換えると、
/// 種類・属性・日時は同じで実体の ID だけが違う（再検証の比較で差し替えとして見つかる）
#[cfg(windows)]
#[test]
fn replacement_with_same_size_and_times_differs_only_by_id() {
    use std::os::windows::fs::FileTimesExt;
    let dir = std::env::temp_dir().join(format!("earlymd-o1-id-{}", crate::fs_ops::random_token()));
    fs::create_dir_all(&dir).unwrap();
    let a = dir.join("a.md");
    let b = dir.join("b.md");
    fs::write(&a, "1234").unwrap();
    fs::write(&b, "abcd").unwrap();
    let created = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
    let modified = created + std::time::Duration::from_secs(60);
    for path in [&a, &b] {
        let file = fs::OpenOptions::new().write(true).open(path).unwrap();
        file.set_times(
            fs::FileTimes::new()
                .set_created(created)
                .set_modified(modified),
        )
        .unwrap();
    }
    let before = RealFs.state(&a).unwrap();
    fs::remove_file(&a).unwrap();
    fs::rename(&b, &a).unwrap();
    let after = RealFs.state(&a).unwrap();
    assert_eq!(before.kind, after.kind);
    assert_eq!(before.cloud_only, after.cloud_only);
    assert_eq!(before.times, after.times);
    assert_ne!(before.id, after.id);
    assert_ne!(before, after);
    fs::remove_dir_all(&dir).unwrap();
}

// ───────────── 判定（S1 の「全体の判定」） ─────────────

/// 通常のファイル（S1 の 1）：ごみ箱へ送れた
#[test]
fn file_recycled() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\v\n.md", S_DONE, true, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert_eq!(result.outcome, TrashOutcome::Trashed);
    assert_eq!(result.changes, vec![removed("n.md", EntryKind::Note)]);
    assert_eq!(bin.reads.get(), 1);
}

/// 通常のフォルダ（S1 の 2）：ごみ箱へ送れた。通知はフォルダ 1 件だけ（配下も含む）
#[test]
fn folder_recycled() {
    let fs = folder();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f"],
        Ok(run(S_OK, false, vec![post(r"C:\v\f", S_DONE, true, true)])),
    );
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert_eq!(result.outcome, TrashOutcome::Trashed);
    assert_eq!(result.changes, vec![removed("f", EntryKind::Folder)]);
}

/// 長いパス（S1 の 5）：報告されたパスが 8.3 形式の短い名前でも、対象かどうかは `is_target` で決まる
#[test]
fn short_name_report_is_matched_by_shell_item() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\V\N~1.MD", S_DONE, true, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert_eq!(result.outcome, TrashOutcome::Trashed);
}

/// ほかのアプリが使用中のファイル（S1 の 3）：PerformOperations は S_OK だが中止あり → 失敗（使用中）
#[test]
fn locked_file_is_not_trashed() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![],
        Ok(run(
            S_OK,
            true,
            vec![post(r"C:\v\n.md", SHARING_SRC, false, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert_eq!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::InUse
        }
    );
    assert!(result.changes.is_empty());
}

/// ロックされたファイルを含むフォルダ（S1 の 4）：フォルダ全体が失敗し、何も消えない
#[test]
fn locked_inside_folder_is_not_trashed() {
    let fs = folder();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![],
        Ok(run(
            S_OK,
            true,
            vec![post(r"C:\v\f", SHARING_DEST, false, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert_eq!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::InUse
        }
    );
    assert!(result.changes.is_empty());
}

/// ごみ箱を使えない場所（S1 の 7・8 の guard）：PreDeleteItem で中止 → 何も消えず「ごみ箱へ送れない」
#[test]
fn vetoed_in_pre_delete_is_not_recyclable() {
    let fs = folder();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![],
        Ok(RecycleRun {
            perform_hr: E_ABORT,
            any_aborted: Some(false),
            posts: vec![post(r"C:\v\f", E_ABORT, false, true)],
            vetoed: 1,
        }),
    );
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert_eq!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::NotRecyclable
        }
    );
    assert!(result.changes.is_empty());
}

/// その他の失敗は HRESULT を 16 進で返す
#[test]
fn other_failure_reports_code() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![],
        Ok(run(
            S_OK,
            true,
            vec![post(r"C:\v\n.md", E_FAIL, false, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert_eq!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::Failed {
                code: "0x80004005".into()
            }
        }
    );
}

/// PerformOperations の前の失敗（COM・項目を作れないなど）：何も消していない
#[test]
fn failure_before_perform_is_not_trashed() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(&fs, vec![], Err(E_FAIL));
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert_eq!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::Failed {
                code: "0x80004005".into()
            }
        }
    );
    let recycler = ScriptedRecycler::new(&fs, vec![], Err(HR_SHARING_VIOLATION));
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert_eq!(
        result.outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::InUse
        }
    );
}

/// ごみ箱を使えない場所での完全削除（S1 の 7・8 の plain。対策をすり抜けた場合の検知）：
/// どの値も成功を示すが、ごみ箱側の項目が無い → 完全削除された
#[test]
fn success_without_recycle_item_is_permanent_delete() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\v\n.md", S_DONE, false, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert_eq!(
        result.outcome,
        TrashOutcome::PermanentlyDeleted {
            deleted: vec![vp("n.md")],
            remaining: vec![]
        }
    );
    // 無くなったことはファイル一覧に反映する
    assert_eq!(result.changes, vec![removed("n.md", EntryKind::Note)]);
}

/// 回帰テスト：S1 の 7e（UNC のロックを含むフォルダ、8.6 の方式そのまま）。親フォルダは処理途中
/// （COPYENGINE_S_NOT_HANDLED）で残っているので完全削除に数えない。部分的な完全削除と残った項目を示す
#[test]
fn regression_7e_partial_permanent_delete() {
    let fs = folder();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f\a.md", r"C:\v\f\sub"],
        Ok(run(
            S_OK,
            true,
            vec![
                post(r"C:\v\f", NOT_HANDLED, false, true),
                post(r"C:\v\f\a.md", S_DONE, false, false),
                post(r"C:\v\f\locked.md", SHARING_SRC, false, false),
                post(r"C:\v\f\sub", NOT_HANDLED, false, false),
                post(r"C:\v\f\sub\c.md", S_DONE, false, false),
            ],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert_eq!(
        result.outcome,
        TrashOutcome::PermanentlyDeleted {
            deleted: vec![vp("f/a.md"), vp("f/sub"), vp("f/sub/c.md")],
            remaining: vec![vp("f/locked.md")]
        }
    );
    // 一番上の無くなった項目だけを知らせる（sub/c.md は sub に含まれる）
    let mut changes = result.changes.clone();
    changes.sort_by_key(|c| format!("{c:?}"));
    assert_eq!(
        changes,
        vec![
            removed("f/a.md", EntryKind::Note),
            removed("f/sub", EntryKind::Folder)
        ]
    );
}

/// 部分成功：対象が残っていて、ごみ箱へ送れた項目がある
#[test]
fn partial_success_lists_remaining() {
    let fs = folder();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f\a.md", r"C:\v\f\sub"],
        Ok(run(
            S_OK,
            true,
            vec![
                post(r"C:\v\f", NOT_HANDLED, false, true),
                post(r"C:\v\f\a.md", S_DONE, true, false),
                post(r"C:\v\f\locked.md", SHARING_SRC, false, false),
                post(r"C:\v\f\sub", S_DONE, true, false),
            ],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert_eq!(
        result.outcome,
        TrashOutcome::Partial {
            remaining: vec![vp("f/locked.md")]
        }
    );
    let mut changes = result.changes.clone();
    changes.sort_by_key(|c| format!("{c:?}"));
    assert_eq!(
        changes,
        vec![
            removed("f/a.md", EntryKind::Note),
            removed("f/sub", EntryKind::Folder)
        ]
    );
}

/// 部分成功で配下が何も残っていなければ、残った項目は対象のフォルダそのもの
#[test]
fn partial_success_with_only_folder_left() {
    let fs = FakeFs::with(&[
        (r"C:\v", Node::Dir),
        (r"C:\v\f", Node::Dir),
        (r"C:\v\f\a.md", Node::File(1)),
    ]);
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f\a.md"],
        Ok(run(
            S_OK,
            true,
            vec![
                post(r"C:\v\f", IGNORED, false, true),
                post(r"C:\v\f\a.md", S_DONE, true, false),
            ],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert_eq!(
        result.outcome,
        TrashOutcome::Partial {
            remaining: vec![vp("f")]
        }
    );
    assert_eq!(result.changes, vec![removed("f/a.md", EntryKind::Note)]);
}

/// 確認不能：対象の実在を確かめられない（成功と扱わない）。確かめられた分は通知する
#[test]
fn unknown_when_target_existence_unknown() {
    let fs = folder();
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f\a.md"],
        Ok(run(
            S_OK,
            false,
            vec![
                post(r"C:\v\f", S_DONE, true, true),
                post(r"C:\v\f\a.md", S_DONE, true, false),
            ],
        )),
    );
    // 操作の後で対象が読めなくなった（ネットワーク切断など）
    let env_fs = &fs;
    let measured = measure(env_fs, &p(r"C:\v\f"), &vp("f")).unwrap();
    let run = recycler.recycle(&p(r"C:\v\f")).unwrap();
    fs.fail_node(r"C:\v\f", 1231);
    let result = judge(&fs, &p(r"C:\v\f"), &vp("f"), &measured.items, &run);
    assert!(matches!(result.outcome, TrashOutcome::Unknown { .. }));
    assert_eq!(result.changes, vec![removed("f/a.md", EntryKind::Note)]);
}

/// 確認不能：報告された項目の実在を確かめられない、または項目のパスが取れない
#[test]
fn unknown_when_item_existence_unknown() {
    let fs = single_file();
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\v\n.md", S_DONE, true, true)],
        )),
    );
    let measured = measure(&fs, &p(r"C:\v\n.md"), &vp("n.md")).unwrap();
    let run = recycler.recycle(&p(r"C:\v\n.md")).unwrap();
    fs.fail_node(r"C:\v\n.md", 5);
    let result = judge(&fs, &p(r"C:\v\n.md"), &vp("n.md"), &measured.items, &run);
    assert!(matches!(result.outcome, TrashOutcome::Unknown { .. }));
    // 確かめられないものは無くなったとして知らせない
    assert!(result.changes.is_empty());

    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run_with_post(PostReport {
            path: None,
            hr: S_DONE,
            recycled_to: true,
            is_target: true,
        })),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert!(matches!(result.outcome, TrashOutcome::Unknown { .. }));
    assert_eq!(result.changes, vec![removed("n.md", EntryKind::Note)]);
}

fn run_with_post(post: PostReport) -> RecycleRun {
    run(S_OK, false, vec![post])
}

/// 確認不能：処理済みと報告されたのに残っている／失敗と報告されたのに消えている
#[test]
fn unknown_when_report_contradicts_existence() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\v\n.md", S_DONE, true, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert!(matches!(result.outcome, TrashOutcome::Unknown { .. }));
    assert!(result.changes.is_empty());

    let fs = single_file();
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            true,
            vec![post(r"C:\v\n.md", SHARING_SRC, false, true)],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "n.md");
    assert!(matches!(result.outcome, TrashOutcome::Unknown { .. }));
    assert_eq!(result.changes, vec![removed("n.md", EntryKind::Note)]);
}

/// 確認不能：残った項目を列挙できない（エラーを捨てずに記録する）
#[test]
fn unknown_when_remaining_cannot_be_listed() {
    let fs = folder();
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f\a.md"],
        Ok(run(
            S_OK,
            true,
            vec![
                post(r"C:\v\f", NOT_HANDLED, false, true),
                post(r"C:\v\f\a.md", S_DONE, true, false),
                post(r"C:\v\f\locked.md", SHARING_SRC, false, false),
            ],
        )),
    );
    let measured = measure(&fs, &p(r"C:\v\f"), &vp("f")).unwrap();
    let run = recycler.recycle(&p(r"C:\v\f")).unwrap();
    fs.fail_list(r"C:\v\f\sub", 5);
    let result = judge(&fs, &p(r"C:\v\f"), &vp("f"), &measured.items, &run);
    assert!(
        matches!(result.outcome, TrashOutcome::Unknown { .. }),
        "部分成功と言わない: {:?}",
        result.outcome
    );

    // 列挙の途中の項目のエラーも同じ
    let fs = folder();
    let recycler = ScriptedRecycler::new(&fs, vec![r"C:\v\f\a.md"], Ok(run_partial()));
    let measured = measure(&fs, &p(r"C:\v\f"), &vp("f")).unwrap();
    let run = recycler.recycle(&p(r"C:\v\f")).unwrap();
    fs.fail_entry(r"C:\v\f", 5);
    let result = judge(&fs, &p(r"C:\v\f"), &vp("f"), &measured.items, &run);
    assert!(matches!(result.outcome, TrashOutcome::Unknown { .. }));
}

fn run_partial() -> RecycleRun {
    run(
        S_OK,
        true,
        vec![
            post(r"C:\v\f", NOT_HANDLED, false, true),
            post(r"C:\v\f\a.md", S_DONE, true, false),
        ],
    )
}

/// 対象は消えたが、ごみ箱へ送れたことを確かめられない → 確認不能（成功と扱わない）
#[test]
fn gone_without_clean_result_is_unknown() {
    let recycled = || post(r"C:\v\n.md", S_DONE, true, true);
    let cases = vec![
        // PerformOperations が失敗を返した
        run(E_FAIL, false, vec![recycled()]),
        // 中止があった
        run(S_OK, true, vec![recycled()]),
        // GetAnyOperationsAborted が取れなかった
        RecycleRun {
            perform_hr: S_OK,
            any_aborted: None,
            posts: vec![recycled()],
            vetoed: 0,
        },
        // 対象の報告が無い
        run(S_OK, false, vec![]),
        // 報告はあるが対象と結び付かない
        run(S_OK, false, vec![post(r"C:\v\n.md", S_DONE, true, false)]),
    ];
    for case in cases {
        let fs = single_file();
        let bin = FakeBin::new(local(100));
        let recycler = ScriptedRecycler::new(&fs, vec![r"C:\v\n.md"], Ok(case.clone()));
        let result = trash_with(&fs, &bin, &recycler, "n.md");
        assert!(
            matches!(result.outcome, TrashOutcome::Unknown { .. }),
            "{case:?} → {:?}",
            result.outcome
        );
        assert_eq!(result.changes, vec![removed("n.md", EntryKind::Note)]);
    }
}

/// 完全削除の検知が最優先：ほかに確認不能があっても完全削除を知らせる
#[test]
fn permanent_delete_takes_priority() {
    let fs = folder();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f\a.md"],
        Ok(run(
            S_OK,
            true,
            vec![
                post(r"C:\v\f", NOT_HANDLED, false, true),
                post(r"C:\v\f\a.md", S_DONE, false, false),
                PostReport {
                    path: None,
                    hr: S_DONE,
                    recycled_to: true,
                    is_target: false,
                },
            ],
        )),
    );
    let result = trash_with(&fs, &bin, &recycler, "f");
    assert!(matches!(
        result.outcome,
        TrashOutcome::PermanentlyDeleted { ref deleted, .. } if *deleted == vec![vp("f/a.md")]
    ));
}

/// 完全削除と報告された項目のパスを対象の配下として対応づけられなければ、対象そのものとして報告する
#[test]
fn unmatched_permanent_delete_reports_target() {
    let before = vec![TreeItem {
        abs: p(r"C:\v\f"),
        rel: vp("f"),
        kind: EntryKind::Folder,
        state: NodeState {
            kind: NodeKind::Dir,
            cloud_only: false,
            times: None,
            id: None,
        },
    }];
    assert_eq!(
        rel_of_reported(Some(&p(r"C:\V\F\A.MD")), &p(r"C:\v\f"), &vp("f"), &before),
        vp("f/A.MD")
    );
    assert_eq!(
        rel_of_reported(Some(&p(r"\\?\C:\v\f\x")), &p(r"C:\v\f"), &vp("f"), &before),
        vp("f/x")
    );
    // 8.3 形式の短い名前の親など
    assert_eq!(
        rel_of_reported(
            Some(&p(r"C:\LONGFO~1\a.md")),
            &p(r"C:\v\f"),
            &vp("f"),
            &before
        ),
        vp("f")
    );
    assert_eq!(
        rel_of_reported(None, &p(r"C:\v\f"), &vp("f"), &before),
        vp("f")
    );
}

// ───────────── 実際のファイルを使うテスト（一時フォルダの中だけ） ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// 推測しにくい名前の一部
fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_usize(COUNTER.fetch_add(1, Ordering::SeqCst));
    if let Ok(d) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        hasher.write_u128(d.as_nanos());
    }
    format!("{:016x}", hasher.finish())
}

/// テスト用の一時フォルダ。既存のものを再利用せず、排他的に作る（`create_dir` は既にあれば失敗する）。
/// 中に `vault`（Vault）と `bin`（ごみ箱の代わり。Vault の外）を作る。落とすと全体を消す
struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Sandbox {
        for _ in 0..16 {
            let base = std::env::temp_dir().join(format!(
                "earlymd-a3-trash-{}-{}",
                std::process::id(),
                token()
            ));
            match fs::create_dir(&base) {
                Ok(()) => {
                    fs::create_dir(base.join("vault")).unwrap();
                    fs::create_dir(base.join("bin")).unwrap();
                    return Sandbox { base };
                }
                Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(err) => panic!("一時フォルダを作れない: {err}"),
            }
        }
        panic!("一時フォルダの名前が重なり続けた");
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.base.join("vault").join(rel)
    }

    /// フォルダを作る（既にあれば失敗）
    fn dir(&self, rel: &str) {
        fs::create_dir(self.path(rel)).unwrap();
    }

    /// ファイルを作る（既にあれば失敗）
    fn file(&self, rel: &str, bytes: &[u8]) {
        use std::io::Write;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.path(rel))
            .unwrap();
        f.write_all(bytes).unwrap();
    }

    fn vault(&self) -> Arc<Vault> {
        Arc::new(Vault::open(self.base.join("vault").to_str().unwrap()).unwrap())
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // remove_dir_all はリンクを辿らずにリンクそのものを消す
        let _ = fs::remove_dir_all(&self.base);
    }
}

/// ごみ箱の代わりに、同じ一時フォルダの中の `bin` へ移す（実際のごみ箱には送らない）。
/// 自分が作った一時フォルダの中のパスだけを受け付ける
struct MoveToBin {
    sandbox: PathBuf,
    calls: Cell<usize>,
}

impl Recycler for MoveToBin {
    fn recycle(&self, target: &Path) -> Result<RecycleRun, i32> {
        self.calls.set(self.calls.get() + 1);
        let base = fs::canonicalize(&self.sandbox).unwrap();
        assert!(
            target.starts_with(&base),
            "一時フォルダの外: {}",
            target.display()
        );
        let dest = base.join("bin").join(token());
        fs::rename(target, &dest).unwrap();
        Ok(run(
            S_OK,
            false,
            vec![post(target.to_str().unwrap(), S_DONE, true, true)],
        ))
    }
}

/// 届いた `vault-changed` の変更を記録する
#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<VaultChange>>>);

impl EventSink for Recorder {
    fn changed(&self, payload: VaultChangedPayload) {
        self.0
            .lock()
            .unwrap()
            .extend(payload.changes.into_iter().map(VaultChange::without_times));
    }

    fn rescan(&self, _payload: VaultRescanPayload) {}
}

impl Recorder {
    fn wait_for(&self, count: usize) -> Vec<VaultChange> {
        let limit = Instant::now() + Duration::from_secs(10);
        while Instant::now() < limit {
            let got = self.0.lock().unwrap().clone();
            if got.len() >= count {
                return got;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        self.0.lock().unwrap().clone()
    }
}

/// 読み取りなしの監視（処理役だけ）を今の監視にする
fn watched(vault: &Arc<Vault>) -> (Watchers, Recorder) {
    let recorder = Recorder::default();
    let session =
        WatchSession::start_detached(Arc::clone(vault), Box::new(recorder.clone())).unwrap();
    let entries: Vec<FileEntry> = vault.scan().unwrap().entries;
    let watchers = Watchers::default();
    watchers.switch(Some(session), &entries);
    (watchers, recorder)
}

/// 実際の Vault で：検証を通し、ごみ箱へ送り（の代わりに移し）、`removed`（app）を監視から送る
#[test]
fn trash_entry_in_vault_notifies_app_removed() {
    let sb = Sandbox::new();
    sb.dir("f");
    sb.file("f/a.md", b"a");
    sb.file("n.md", b"n");
    let vault = sb.vault();
    let (watchers, recorder) = watched(&vault);
    let bin = FakeBin::new(local(100));
    let recycler = MoveToBin {
        sandbox: sb.base.clone(),
        calls: Cell::new(0),
    };
    let env = TrashEnv {
        fs: &RealFs,
        bin: &bin,
        recycler: &recycler,
        log: &MemoryLog::default(),
    };
    // 大文字・小文字を区別せずに受け付け、実体の綴りで知らせる
    let outcome = trash_entry_watched(&vault, &vp("F"), &watchers, &env).unwrap();
    assert_eq!(outcome, TrashOutcome::Trashed);
    assert!(!sb.path("f").exists());
    assert_eq!(recorder.wait_for(1), vec![removed("f", EntryKind::Folder)]);
    let outcome = trash_entry_watched(&vault, &vp("n.md"), &watchers, &env).unwrap();
    assert_eq!(outcome, TrashOutcome::Trashed);
    assert_eq!(
        recorder.wait_for(2),
        vec![
            removed("f", EntryKind::Folder),
            removed("n.md", EntryKind::Note)
        ]
    );
    assert_eq!(recycler.calls.get(), 2);
}

/// パス検証（Relocate）：最上位・`.obsidian`・`.obsidian` を含むフォルダ・Vault の外・無いもの
#[test]
fn trash_entry_rejects_invalid_targets() {
    use crate::ipc::error::PathViolation;
    let sb = Sandbox::new();
    sb.dir(".obsidian");
    sb.file(".obsidian/app.json", b"{}");
    sb.dir("holder");
    sb.dir("holder/.obsidian");
    let vault = sb.vault();
    let watchers = Watchers::default();
    let bin = FakeBin::new(local(100));
    let recycler = MoveToBin {
        sandbox: sb.base.clone(),
        calls: Cell::new(0),
    };
    let env = TrashEnv {
        fs: &RealFs,
        bin: &bin,
        recycler: &recycler,
        log: &MemoryLog::default(),
    };
    let violation = |path: &str| match trash_entry_watched(&vault, &vp(path), &watchers, &env) {
        Err(IpcError::InvalidPath { violation, .. }) => Some(violation),
        other => panic!("{path}: {other:?}"),
    };
    assert_eq!(violation(""), Some(PathViolation::VaultRoot));
    assert_eq!(violation("."), Some(PathViolation::VaultRoot));
    assert_eq!(violation(".obsidian"), Some(PathViolation::ObsidianFolder));
    assert_eq!(
        violation(".obsidian/app.json"),
        Some(PathViolation::ObsidianFolder)
    );
    assert_eq!(violation("holder"), Some(PathViolation::ContainsObsidian));
    assert_eq!(violation("../bin"), Some(PathViolation::OutsideVault));
    assert!(matches!(
        trash_entry_watched(&vault, &vp("missing.md"), &watchers, &env),
        Err(IpcError::NotFound { .. })
    ));
    assert_eq!(recycler.calls.get(), 0);
    assert_eq!(bin.reads.get(), 0);
    assert!(sb.path(".obsidian/app.json").exists());
}

/// 事前チェックで中止したら何も変えず、通知もしない
#[test]
fn trash_entry_blocked_changes_nothing() {
    let sb = Sandbox::new();
    sb.file("n.md", b"n");
    let vault = sb.vault();
    let (watchers, recorder) = watched(&vault);
    let bin = FakeBin::new(BinInfo {
        volume_guid: None,
        ..local(100)
    });
    let recycler = MoveToBin {
        sandbox: sb.base.clone(),
        calls: Cell::new(0),
    };
    let env = TrashEnv {
        fs: &RealFs,
        bin: &bin,
        recycler: &recycler,
        log: &MemoryLog::default(),
    };
    let outcome = trash_entry_watched(&vault, &vp("n.md"), &watchers, &env).unwrap();
    assert_eq!(
        outcome,
        TrashOutcome::NotTrashed {
            reason: TrashBlockReason::VolumeUnknown
        }
    );
    assert!(sb.path("n.md").exists());
    assert_eq!(recycler.calls.get(), 0);
    std::thread::sleep(Duration::from_millis(300));
    assert!(recorder.0.lock().unwrap().is_empty());
}

/// 実際のファイルシステムでの計測：入れ子の合計。ジャンクションの先はたどらない
#[cfg(windows)]
#[test]
fn real_measure_skips_junctions() {
    let sb = Sandbox::new();
    sb.dir("f");
    sb.dir("f/s");
    sb.file("f/a.md", &[0u8; 10]);
    sb.file("f/s/b.md", &[0u8; 200]);
    // Vault の外の大きなファイルをジャンクションで指す（権限は要らない）
    let outside = sb.base.join("bin").join("big");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("big.bin"), vec![0u8; 100_000]).unwrap();
    let out = std::process::Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(sb.path("f").join("j"))
        .arg(&outside)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "ジャンクションを作れない: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let m = measure(&RealFs, &sb.path("f"), &vp("f")).unwrap();
    assert_eq!(m.size, 210);
    assert!(m.items.iter().any(|i| i.rel.0 == "f/j"));
    assert!(!m.items.iter().any(|i| i.rel.0.contains("big")));
}

/// 実際のごみ箱の設定を読む（読み取りだけ。何も変えない）：一時フォルダのドライブはローカルなので、
/// ボリュームを特定でき、`\\?\` の付いたパスでも読める
#[cfg(windows)]
#[test]
fn system_bin_reads_local_drive() {
    let sb = Sandbox::new();
    sb.file("n.md", b"n");
    let vault = sb.vault();
    let target = vault.root().join("n.md");
    assert!(target.to_string_lossy().starts_with(r"\\?\"));
    let info = SystemBin.bin_info(&target);
    assert!(info.volume_guid.is_some(), "{info:?}");
    assert!(info.errors.is_empty(), "{info:?}");
}

#[test]
fn plain_path_strips_verbatim_prefix() {
    assert_eq!(plain_path(&p(r"\\?\C:\v\a.md")), p(r"C:\v\a.md"));
    assert_eq!(
        plain_path(&p(r"\\?\UNC\server\share\a.md")),
        p(r"\\server\share\a.md")
    );
    assert_eq!(plain_path(&p(r"C:\v")), p(r"C:\v"));
}

// ───────────── 完全削除の診断ログ ─────────────

/// 完全削除を検知したら、対象・完全に削除された項目・残った項目を診断ログに 1 行で残す
#[test]
fn permanent_delete_is_logged() {
    let fs = folder();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\f\a.md", r"C:\v\f\sub"],
        Ok(run(
            S_OK,
            true,
            vec![
                post(r"C:\v\f", NOT_HANDLED, false, true),
                post(r"C:\v\f\a.md", S_DONE, false, false),
                post(r"C:\v\f\locked.md", SHARING_SRC, false, false),
                post(r"C:\v\f\sub", NOT_HANDLED, false, false),
                post(r"C:\v\f\sub\c.md", S_DONE, false, false),
            ],
        )),
    );
    let log = MemoryLog::default();
    let result = trash_logged(&fs, &bin, &recycler, "f", &log);
    assert!(matches!(
        result.outcome,
        TrashOutcome::PermanentlyDeleted { .. }
    ));
    let lines = log.lines();
    assert_eq!(lines.len(), 1, "{lines:?}");
    let line = &lines[0];
    assert!(line.contains(r#"対象 "f""#), "{line}");
    assert!(
        line.contains(r#"完全に削除された項目 ["f/a.md", "f/sub", "f/sub/c.md"]"#),
        "{line}"
    );
    assert!(line.contains(r#"残った項目 ["f/locked.md"]"#), "{line}");
    // 先頭に日時が付く（record が付ける）
    #[cfg(windows)]
    assert_eq!(line.as_bytes()[4], b'-', "{line}");
}

/// 診断ログに書けなくても、応答（permanentlyDeleted）と通知（removed）は失わない
#[test]
fn permanent_delete_survives_log_failure() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\v\n.md", S_DONE, false, true)],
        )),
    );
    let result = trash_logged(&fs, &bin, &recycler, "n.md", &FailingLog);
    assert_eq!(
        result.outcome,
        TrashOutcome::PermanentlyDeleted {
            deleted: vec![vp("n.md")],
            remaining: vec![]
        }
    );
    assert_eq!(result.changes, vec![removed("n.md", EntryKind::Note)]);
}

/// 完全削除でなければ診断ログに書かない
#[test]
fn other_outcomes_are_not_logged() {
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\v\n.md", S_DONE, true, true)],
        )),
    );
    let log = MemoryLog::default();
    assert_eq!(
        trash_logged(&fs, &bin, &recycler, "n.md", &log).outcome,
        TrashOutcome::Trashed
    );
    let blocked = FakeBin::new(BinInfo {
        volume_guid: None,
        ..local(100)
    });
    let fs = single_file();
    let recycler = ScriptedRecycler::new(&fs, vec![], Ok(run(S_OK, false, vec![])));
    trash_logged(&fs, &blocked, &recycler, "n.md", &log);
    assert!(log.lines().is_empty());
}

/// 実際のファイルの診断ログ（一時フォルダの中）に、完全削除の検知が追記される
#[test]
fn permanent_delete_is_written_to_log_file() {
    let sb = Sandbox::new();
    let log = crate::diag_log::DiagLog::new(sb.base.join("logs"));
    let fs = single_file();
    let bin = FakeBin::new(local(100));
    let recycler = ScriptedRecycler::new(
        &fs,
        vec![r"C:\v\n.md"],
        Ok(run(
            S_OK,
            false,
            vec![post(r"C:\v\n.md", S_DONE, false, true)],
        )),
    );
    trash_logged(&fs, &bin, &recycler, "n.md", &log);
    let text = fs::read_to_string(sb.base.join("logs").join("diagnostics.log")).unwrap();
    assert_eq!(text.lines().count(), 1);
    assert!(text.contains(r#"対象 "n.md""#), "{text}");
}

// ───────────── PreDeleteItem の判定（S1 の判定方法の手順 2） ─────────────

/// S1 で実測した値：0x0202・0x0002（ごみ箱を使えない場所）は中止して件数を増やし、0x0282 は許可する
#[test]
fn pre_delete_decision_with_observed_flags() {
    let mut vetoed = 0;
    assert!(!pre_delete_allows(0x0202, &mut vetoed));
    assert_eq!(vetoed, 1);
    assert!(!pre_delete_allows(0x0002, &mut vetoed));
    assert_eq!(vetoed, 2);
    assert!(pre_delete_allows(0x0282, &mut vetoed));
    assert_eq!(vetoed, 2);
}

/// 判定は TSF_DELETE_RECYCLE_IF_POSSIBLE（0x80）だけで決まり、ほかのビットに依存しない
#[test]
fn pre_delete_decision_ignores_other_bits() {
    let mut vetoed = 0;
    let mut expected = 0;
    // 各ビット 1 つだけ・すべてのビット・S1 の値
    let mut patterns: Vec<u32> = (0..32).map(|bit| 1u32 << bit).collect();
    patterns.extend([0, u32::MAX, 0x0202, 0x0002, 0x0282, 0xFFFF_FF7F]);
    for other in patterns {
        let without = other & !TSF_DELETE_RECYCLE_IF_POSSIBLE;
        let with = other | TSF_DELETE_RECYCLE_IF_POSSIBLE;
        assert!(pre_delete_allows(with, &mut vetoed), "{with:#x}");
        assert_eq!(vetoed, expected, "{with:#x} は中止しない");
        assert!(!pre_delete_allows(without, &mut vetoed), "{without:#x}");
        expected += 1;
        assert_eq!(vetoed, expected, "{without:#x} は中止を数える");
    }
}

/// 製品のコールバックが使う関数：中止なら E_ABORT を返し、件数を記録する（COM も実際の削除も使わない）
#[cfg(windows)]
#[test]
fn pre_delete_callback_returns_e_abort() {
    use crate::fs_ops::shell::pre_delete;
    let vetoed = RefCell::new(0usize);
    let denied = pre_delete(0x0202, &vetoed).unwrap_err();
    assert_eq!(denied.code().0, E_ABORT);
    assert_eq!(*vetoed.borrow(), 1);
    assert!(pre_delete(0x0282, &vetoed).is_ok());
    assert_eq!(*vetoed.borrow(), 1);
    assert!(pre_delete(0x0002, &vetoed).is_err());
    assert_eq!(*vetoed.borrow(), 2);
}
