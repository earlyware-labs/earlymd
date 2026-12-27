//! 変更と索引の連携（B4）のテスト。
//!
//! ファイルはすべてテスト用の一時フォルダ（`%TEMP%\earlymd-b4-test-*`）の中に作り、終わったら消す。
//! ごみ箱へは実際には送らない（同じ一時フォルダの中の `bin` へ移す）。
//!
//! - **結合テスト**（Windows だけ）：製品と同じつなぎ方（`open_and_scan_with`・`install_linked`・
//!   [`IndexedSink`]）で実際の監視と索引を動かし、製品のコマンドの本体（保存・作成・名前変更・移動・削除）と
//!   外部の変更・監視のあふれのそれぞれの後で、次の 3 つが一致することを確かめる（完了条件）。
//!   - ファイル一覧：届いたイベント（`vault-changed`・`vault-rescan`）を当てはめた一覧（画面のツリーに当たる）
//!   - ディスク：実際の走査の結果
//!   - 索引：ディスクから作り直した索引と、ファイル・本文（検索の対象）・指紋・タグ一覧・ノート名・
//!     全ファイルのバックリンクが同じ
//! - **単体のテスト**：変更の当てはめ方、作成中に届いた変更、ロックの外での読み取り（照会・保存・Vault の
//!   切り替えを待たせない）、読んでいる間の書き換えの検知、同じパスの更新のまとめ。

use super::*;
use crate::diag_log::DiagSink;
use crate::fs_ops::disk_fingerprint;
use crate::index::{build, IndexSink};
use crate::ipc::commands::{LinkSource, NoteName, TagEntry};
use crate::ipc::events::{ChangeOrigin, IndexReadyPayload};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::Instant;

// ───────────── 準備 ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// テスト用の一時フォルダ。中に `vault`（Vault）と `bin`（ごみ箱の代わり）を作る。落とすと全体を消す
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
            "earlymd-b4-test-{}-{}-{nanos}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(base.join("vault")).unwrap();
        std::fs::create_dir_all(base.join("bin")).unwrap();
        Sandbox { base }
    }

    fn root(&self) -> String {
        self.base.join("vault").to_str().unwrap().to_string()
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.base.join("vault").join(rel)
    }

    /// Vault の中にファイルを書く（親フォルダも作る）
    fn write(&self, rel: &str, text: &str) {
        let path = self.path(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    /// 監視なしで開く（単体のテスト用）
    fn vault(&self, session: u64) -> Arc<Vault> {
        let mut vault = Vault::open(&self.root()).unwrap();
        vault.set_session_for_test(session);
        Arc::new(vault)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

fn p(s: &str) -> VaultPath {
    VaultPath(s.into())
}

fn created(path: &str, kind: EntryKind, origin: ChangeOrigin) -> VaultChange {
    VaultChange::Created {
        path: p(path),
        kind,
        origin,
        created: None,
        modified: None,
    }
}

fn removed(path: &str, kind: EntryKind) -> VaultChange {
    VaultChange::Removed {
        path: p(path),
        kind,
        origin: ChangeOrigin::External,
    }
}

fn renamed(from: &str, to: &str, kind: EntryKind) -> VaultChange {
    VaultChange::Renamed {
        from: p(from),
        to: p(to),
        kind,
        origin: ChangeOrigin::External,
    }
}

fn modified(path: &str, fingerprint: Fingerprint) -> VaultChange {
    VaultChange::Modified {
        path: p(path),
        fingerprint,
        origin: ChangeOrigin::External,
        created: None,
    }
}

/// 索引の中身のうち、画面から見えるものすべて（比べるための写し）
#[derive(Debug, PartialEq)]
struct Snapshot {
    /// ファイル（綴りのまま）と、ノートなら本文（検索の対象）と指紋
    files: BTreeMap<String, Option<(String, Fingerprint)>>,
    tags: Vec<TagEntry>,
    names: Vec<NoteName>,
    /// バックリンクのあるファイルと、そのリンク元
    backlinks: BTreeMap<String, Vec<LinkSource>>,
}

fn snapshot(index: &Index) -> Snapshot {
    let files: BTreeMap<String, Option<(String, Fingerprint)>> = index
        .files_under(None)
        .into_iter()
        .map(|(path, _)| {
            let note = index
                .note(&path)
                .map(|n| (n.text.clone(), n.fingerprint.clone()));
            (path.0, note)
        })
        .collect();
    let backlinks = files
        .keys()
        .map(|path| (path.clone(), index.backlinks(&p(path))))
        .filter(|(_, sources)| !sources.is_empty())
        .collect();
    Snapshot {
        files,
        tags: index.tags(),
        names: index.note_names(),
        backlinks,
    }
}

fn file_set(index: &Index) -> BTreeSet<String> {
    index
        .files_under(None)
        .into_iter()
        .map(|(path, _)| path.0)
        .collect()
}

/// ディスクから作り直した索引の写し
fn fresh(vault: &Vault) -> Snapshot {
    snapshot(&build(vault, &vault.scan().unwrap().entries))
}

fn live(indexes: &Indexes, vault: &Vault) -> Snapshot {
    indexes.read(vault, snapshot).unwrap()
}

fn tags_of(indexes: &Indexes, vault: &Vault) -> Vec<String> {
    indexes
        .read(vault, Index::tags)
        .unwrap()
        .into_iter()
        .map(|t| t.tag)
        .collect()
}

fn backlink_sources(indexes: &Indexes, vault: &Vault, target: &str) -> Vec<String> {
    indexes
        .read(vault, |index| index.backlinks(&p(target)))
        .unwrap()
        .into_iter()
        .map(|s| s.path.0)
        .collect()
}

fn has_file(indexes: &Indexes, vault: &Vault, path: &str) -> bool {
    indexes.read(vault, |i| i.has_file(&p(path))).unwrap()
}

fn fingerprint_of(sb: &Sandbox, rel: &str) -> Fingerprint {
    disk_fingerprint(&sb.path(rel)).unwrap().unwrap()
}

struct ReadySink(mpsc::Sender<IndexReadyPayload>);

impl IndexSink for ReadySink {
    fn ready(&self, payload: IndexReadyPayload) {
        let _ = self.0.send(payload);
    }
}

/// 使える索引（`entries` から作ったもの）を用意する
fn ready_indexes(vault: &Arc<Vault>) -> Indexes {
    let indexes = Indexes::default();
    indexes.begin(Arc::clone(vault));
    let (tx, _rx) = mpsc::channel();
    let index = build(vault, &vault.scan().unwrap().entries);
    indexes.finish(vault, index, &ReadySink(tx));
    indexes
}

/// `f` が `limit` の間に終わること（終わらなければ、待たされている）
fn within<T: Send + 'static>(limit: Duration, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(limit).expect("時間内に終わらなかった")
}

// ───────────── 変更の当てはめ方（単体） ─────────────

/// 作成・変更・削除を、ディスクの内容で当てはめる。同じパスは 1 回だけ読む
#[test]
fn changes_are_applied_from_disk() {
    let sb = Sandbox::new();
    sb.write("a.md", "#old");
    sb.write("gone.md", "[[a]]");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);
    assert_eq!(backlink_sources(&indexes, &vault, "a.md"), ["gone.md"]);

    sb.write("a.md", "#new");
    sb.write("b.md", "[[a]]");
    sb.write("pic.png", "x");
    std::fs::create_dir(sb.path("dir")).unwrap();
    std::fs::remove_file(sb.path("gone.md")).unwrap();
    let fp = fingerprint_of(&sb, "a.md");
    NOTE_READS.with(|n| n.set(0));
    indexes.apply_changes(
        1,
        &[
            created("b.md", EntryKind::Note, ChangeOrigin::External),
            modified("a.md", fp.clone()),
            modified("a.md", fp.clone()),
            modified("b.md", fingerprint_of(&sb, "b.md")),
            created("pic.png", EntryKind::File, ChangeOrigin::External),
            created("dir", EntryKind::Folder, ChangeOrigin::External),
            removed("gone.md", EntryKind::Note),
            // 無いファイルの作成・変更は何もしない（削除の知らせが後から届く）
            created("never.md", EntryKind::Note, ChangeOrigin::External),
        ],
    );
    assert_eq!(
        NOTE_READS.with(|n| n.get()),
        2,
        "同じパスは 1 回だけ読む（a.md と b.md）"
    );
    assert_eq!(live(&indexes, &vault), fresh(&vault));
    assert_eq!(tags_of(&indexes, &vault), ["new"]);
    assert_eq!(backlink_sources(&indexes, &vault, "a.md"), ["b.md"]);

    // 索引がもうその指紋なら読まない（コマンドが先に当てはめた変更が、後からイベントで届いたとき）
    NOTE_READS.with(|n| n.set(0));
    indexes.apply_changes(1, &[modified("a.md", fp)]);
    assert_eq!(NOTE_READS.with(|n| n.get()), 0);
}

/// 名前変更は索引の中で移し（読み直さない）、移動先をディスクと照合する（移動の前後の書き換えを拾う）
#[test]
fn rename_moves_entries_and_verifies_target() {
    let sb = Sandbox::new();
    sb.write("a/x.md", "[m](./y.md) #old");
    sb.write("a/y.md", "");
    sb.write("a/pic.png", "x");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);

    // 外部で：フォルダを移し、移した後に 1 件を書き換え、1 件を足した（その変更の知らせは届いていない）
    std::fs::rename(sb.path("a"), sb.path("b")).unwrap();
    sb.write("b/x.md", "[m](./y.md) #changed-after-move");
    sb.write("b/z.md", "[[y]]");
    NOTE_READS.with(|n| n.set(0));
    indexes.apply_changes(1, &[renamed("a", "b", EntryKind::Folder)]);
    assert_eq!(live(&indexes, &vault), fresh(&vault));
    assert_eq!(tags_of(&indexes, &vault), ["changed-after-move"]);
    assert_eq!(
        backlink_sources(&indexes, &vault, "b/y.md"),
        ["b/x.md", "b/z.md"],
        "相対パスのリンクは移動先で解決し直す"
    );

    // 同じ知らせがもう一度届いても変わらない（コマンドが先に当てはめた後のイベント）
    indexes.apply_changes(1, &[renamed("a", "b", EntryKind::Folder)]);
    assert_eq!(live(&indexes, &vault), fresh(&vault));

    // 大文字・小文字だけの変更
    std::fs::rename(sb.path("b/y.md"), sb.path("b/Y.md")).unwrap();
    indexes.apply_changes(1, &[renamed("b/y.md", "b/Y.md", EntryKind::Note)]);
    assert_eq!(live(&indexes, &vault), fresh(&vault));
    assert!(live(&indexes, &vault).files.contains_key("b/Y.md"));
}

/// 古い知らせ（削除・名前変更の後に、同じ名前で作り直されている）で、今あるファイルを索引から失わない
#[test]
fn stale_changes_do_not_drop_existing_files() {
    let sb = Sandbox::new();
    sb.write("a.md", "#one");
    sb.write("f/x.md", "#two");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);

    // 削除の知らせが届いたが、もう作り直されている
    sb.write("a.md", "#recreated");
    indexes.apply_changes(
        1,
        &[
            removed("a.md", EntryKind::Note),
            removed("f", EntryKind::Folder),
        ],
    );
    assert_eq!(live(&indexes, &vault), fresh(&vault));
    assert_eq!(tags_of(&indexes, &vault), ["recreated", "two"]);

    // 名前変更の知らせが届いたが、移動元と同じ名前のノートがもうある
    std::fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    sb.write("a.md", "#again");
    indexes.apply_changes(1, &[renamed("a.md", "b.md", EntryKind::Note)]);
    assert_eq!(live(&indexes, &vault), fresh(&vault));
}

/// 再走査の終わりに、渡された一覧と索引を照合して直す（無いものを外し、増えたもの・変わったものを読む）
#[test]
fn rescan_finished_reconciles_index_with_entries() {
    let sb = Sandbox::new();
    sb.write("keep.md", "#keep");
    sb.write("change.md", "#before");
    sb.write("gone.md", "#gone");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);

    // 知らせが失われた（あふれ）間に起きた変更
    sb.write("change.md", "#after-the-overflow");
    sb.write("new/added.md", "[[keep]]");
    std::fs::remove_file(sb.path("gone.md")).unwrap();
    indexes.rescan_started(1);
    assert_eq!(indexes.check_link_update(&vault), Err(IpcError::Rescanning));
    assert!(!indexes.is_accurate(&vault));
    // 照会は再走査中も答える
    assert!(indexes.read(&vault, Index::tags).is_ok());

    indexes.rescan_finished(1, &vault.scan().unwrap().entries);
    assert_eq!(indexes.check_link_update(&vault), Ok(()));
    assert!(indexes.is_accurate(&vault));
    assert_eq!(live(&indexes, &vault), fresh(&vault));
    assert_eq!(
        backlink_sources(&indexes, &vault, "keep.md"),
        ["new/added.md"]
    );

    // 別の Vault の番号の知らせは当てはめない
    indexes.rescan_started(2);
    assert_eq!(indexes.check_link_update(&vault), Ok(()));
}

/// 索引の作成中に届いた変更・保存・再走査は覚えておき、作成が終わったときに当てはめる
#[test]
fn updates_during_build_are_applied_before_ready() {
    let sb = Sandbox::new();
    sb.write("a.md", "#a");
    sb.write("b.md", "[[a]]");
    sb.write("old/n.md", "");
    let vault = sb.vault(1);
    let indexes = Indexes::default();
    indexes.begin(Arc::clone(&vault));
    assert_eq!(
        indexes.check_link_update(&vault),
        Err(IpcError::IndexNotReady)
    );
    // 作成（走査の時点の内容を読んだ）の後に、変更が届く
    let index = build(&vault, &vault.scan().unwrap().entries);
    sb.write("a.md", "#saved");
    indexes.note_saved(&vault, &p("a.md"), "#saved", &fingerprint_of(&sb, "a.md"));
    sb.write("c.md", "[[a]]");
    std::fs::remove_file(sb.path("b.md")).unwrap();
    std::fs::rename(sb.path("old"), sb.path("new")).unwrap();
    indexes.apply_changes(
        1,
        &[created("c.md", EntryKind::Note, ChangeOrigin::External)],
    );
    indexes.apply_changes(
        1,
        &[
            removed("b.md", EntryKind::Note),
            renamed("old", "new", EntryKind::Folder),
        ],
    );
    sb.write("late.md", "#late");
    indexes.rescan_started(1);
    indexes.rescan_finished(1, &vault.scan().unwrap().entries);
    assert_eq!(
        indexes.read(&vault, Index::tags),
        Err(IpcError::IndexNotReady)
    );

    let (tx, rx) = mpsc::channel();
    indexes.finish(&vault, index, &ReadySink(tx));
    assert_eq!(
        rx.try_recv(),
        Ok(IndexReadyPayload {
            session: 1,
            note_count: 4
        })
    );
    assert_eq!(live(&indexes, &vault), fresh(&vault));
    assert_eq!(backlink_sources(&indexes, &vault, "a.md"), ["c.md"]);
    assert_eq!(indexes.check_link_update(&vault), Ok(()));
}

/// 読み直すパスの一覧から、重複と、親が一覧にあるパスを除く
#[test]
fn refresh_merges_duplicate_and_nested_paths() {
    let paths = [
        p("dir/a.md"),
        p("x.md"),
        p("dir"),
        p("DIR/sub/b.md"),
        p("X.md"),
        p("dirx/c.md"),
    ];
    let merged: Vec<String> = distinct_roots(&paths).into_iter().map(|p| p.0).collect();
    assert_eq!(merged, ["x.md", "dir", "dirx/c.md"]);
}

// ───────────── ロック ─────────────

/// 別のスレッドで `update` を始め、ディスクを読み終えて反映する直前で止める。
/// 返した送り口に送ると先へ進み、受け口で終わりを待てる
fn paused_update(update: impl FnOnce() + Send + 'static) -> (mpsc::Sender<()>, mpsc::Receiver<()>) {
    let (loaded_tx, loaded_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let (done_tx, done_rx) = mpsc::channel();
    std::thread::spawn(move || {
        AFTER_LOAD.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                let _ = loaded_tx.send(());
                let _ = release_rx.recv_timeout(Duration::from_secs(30));
            }));
        });
        update();
        let _ = done_tx.send(());
    });
    loaded_rx
        .recv_timeout(Duration::from_secs(30))
        .expect("読み取りが終わらない");
    (release_tx, done_rx)
}

/// 更新がディスクを読んでいる間も、照会・保存・リンクの書き換えの可否・Vault の切り替えは待たされない。
/// 切り替えた後に読み終えた内容は、新しい Vault の索引に反映しない
#[test]
fn readers_savers_and_vault_switch_do_not_wait_for_disk_reads() {
    let sb = Sandbox::new();
    sb.write("a.md", "#a");
    sb.write("dir/b.md", "#b");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);

    sb.write("dir/b.md", "#b2");
    let (release, done) = {
        let (indexes, vault) = (indexes.clone(), Arc::clone(&vault));
        paused_update(move || indexes.refresh(&vault, &[p("dir")]))
    };
    let limit = Duration::from_secs(5);
    // 照会
    let tags = {
        let (indexes, vault) = (indexes.clone(), Arc::clone(&vault));
        within(limit, move || tags_of(&indexes, &vault))
    };
    assert_eq!(tags, ["a", "b"], "読んでいる間は、前の内容で答える");
    // 保存
    {
        let (indexes, vault) = (indexes.clone(), Arc::clone(&vault));
        let fp = fingerprint_of(&sb, "a.md");
        within(limit, move || {
            indexes.note_saved(&vault, &p("a.md"), "#saved", &fp);
            assert_eq!(indexes.check_link_update(&vault), Ok(()));
        });
    }
    assert_eq!(tags_of(&indexes, &vault), ["b", "saved"]);
    // Vault の切り替え
    let other = Sandbox::new();
    other.write("dir/other.md", "#other");
    let second = other.vault(2);
    {
        let (indexes, second) = (indexes.clone(), Arc::clone(&second));
        within(limit, move || indexes.begin(second));
    }
    let index = build(&second, &second.scan().unwrap().entries);
    let (tx, _rx) = mpsc::channel();
    indexes.finish(&second, index, &ReadySink(tx));

    // 前の Vault の更新が読み終えても、今の Vault の索引は変わらない
    release.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(live(&indexes, &second), fresh(&second));
    assert_eq!(
        indexes.read(&vault, Index::tags),
        Err(IpcError::IndexNotReady)
    );
}

/// 読んでいる間に同じパスが保存されたら、読んだ（古い）内容で保存した内容を上書きしない
#[test]
fn stale_read_does_not_overwrite_newer_save() {
    let sb = Sandbox::new();
    sb.write("a.md", "#old");
    sb.write("other.md", "#other");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);

    // 監視の通知で a.md を読んだ（外部が書いた内容）ところで止まる
    sb.write("a.md", "#external");
    let (release, done) = {
        let indexes = indexes.clone();
        let fp = fingerprint_of(&sb, "a.md");
        paused_update(move || {
            indexes.apply_changes(1, &[modified("a.md", fp)]);
        })
    };
    // その間に保存された
    sb.write("a.md", "#saved");
    indexes.note_saved(&vault, &p("a.md"), "#saved", &fingerprint_of(&sb, "a.md"));
    // 関係の無いパスの書き換えは、読み直しの理由にならない
    indexes.note_saved(
        &vault,
        &p("other.md"),
        "#other",
        &fingerprint_of(&sb, "other.md"),
    );
    release.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(tags_of(&indexes, &vault), ["other", "saved"]);
    assert_eq!(live(&indexes, &vault), fresh(&vault));
}

/// 配下ごとの読み直しの間に、配下のノートが保存された場合も同じ
#[test]
fn stale_tree_read_does_not_overwrite_newer_save() {
    let sb = Sandbox::new();
    sb.write("dir/a.md", "#old");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);
    let (release, done) = {
        let (indexes, vault) = (indexes.clone(), Arc::clone(&vault));
        paused_update(move || indexes.refresh(&vault, &[p("dir")]))
    };
    sb.write("dir/a.md", "#saved");
    indexes.note_saved(
        &vault,
        &p("dir/a.md"),
        "#saved",
        &fingerprint_of(&sb, "dir/a.md"),
    );
    release.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(tags_of(&indexes, &vault), ["saved"]);
}

// ───────────── 読めなかったノート（未解決の更新） ─────────────

/// 条件が成り立つまで待つ（成り立たなければ失敗）
#[track_caller]
fn eventually(what: &str, check: impl Fn() -> bool) {
    let limit = Instant::now() + Duration::from_secs(30);
    while !check() {
        assert!(Instant::now() < limit, "{what}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// ほかのアプリが排他的に開いている状態にする（返したハンドルを落とすと解ける）
#[cfg(windows)]
fn lock_exclusively(sb: &Sandbox, rel: &str) -> std::fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path(rel))
        .unwrap()
}

/// 再走査の最後の照合でノートを読めなかったら、読めるまで正確とせず、リンクの書き換えも受け付けない。
/// ロックが解けたら、通知が無くても回復する
#[cfg(windows)]
#[test]
fn locked_note_at_rescan_stays_unresolved_until_readable() {
    let sb = Sandbox::new();
    sb.write("a.md", "#old");
    sb.write("b.md", "[[a]]");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);
    assert!(indexes.is_accurate(&vault));

    sb.write("a.md", "#new-longer [[b]]");
    let held = lock_exclusively(&sb, "a.md");
    indexes.rescan_started(1);
    indexes.rescan_finished(1, &vault.scan().unwrap().entries);
    // 前の内容を残したまま、正確でないと答える
    assert_eq!(tags_of(&indexes, &vault), ["old"]);
    assert!(!indexes.is_accurate(&vault));
    assert_eq!(
        indexes.check_link_update(&vault),
        Err(IpcError::Rescanning),
        "照合が終わるまで、再走査中と同じ理由で断る"
    );
    // 読めないままなら、待っても変わらない
    std::thread::sleep(Duration::from_millis(700));
    assert!(!indexes.is_accurate(&vault));
    assert_eq!(tags_of(&indexes, &vault), ["old"]);

    drop(held);
    eventually("ロックが解けたら回復する", || {
        indexes.is_accurate(&vault)
    });
    assert_eq!(tags_of(&indexes, &vault), ["new-longer"]);
    assert_eq!(backlink_sources(&indexes, &vault, "b.md"), ["a.md"]);
    assert_eq!(indexes.check_link_update(&vault), Ok(()));
    assert_eq!(live(&indexes, &vault), fresh(&vault));
}

/// 通常の変更の当てはめで読めなかったノートも、後の通知が無くても読み直す。保存されたら未解決から外れる
#[cfg(windows)]
#[test]
fn locked_note_on_change_is_retried_without_notifications() {
    let sb = Sandbox::new();
    sb.write("a.md", "#old");
    sb.write("b.md", "#b");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);

    sb.write("a.md", "#external");
    sb.write("b.md", "#b-external");
    let held_a = lock_exclusively(&sb, "a.md");
    let held_b = lock_exclusively(&sb, "b.md");
    indexes.apply_changes(
        1,
        &[
            modified("a.md", fingerprint_of_locked(&vault, "a.md")),
            modified("b.md", fingerprint_of_locked(&vault, "b.md")),
        ],
    );
    assert_eq!(tags_of(&indexes, &vault), ["b", "old"]);
    assert_eq!(indexes.check_link_update(&vault), Err(IpcError::Rescanning));
    // b.md は読めないままだが、アプリが保存した（内容が分かった）ので未解決から外れる
    drop(held_b);
    sb.write("b.md", "#b-saved");
    indexes.note_saved(&vault, &p("b.md"), "#b-saved", &fingerprint_of(&sb, "b.md"));
    drop(held_a);
    eventually("ロックが解けたら回復する", || {
        indexes.is_accurate(&vault)
    });
    assert_eq!(tags_of(&indexes, &vault), ["b-saved", "external"]);
    assert_eq!(live(&indexes, &vault), fresh(&vault));
}

/// 読めないファイルの指紋の代わり（内容は問わない。索引の指紋と違えばよい）
#[cfg(windows)]
fn fingerprint_of_locked(_vault: &Vault, rel: &str) -> Fingerprint {
    Fingerprint {
        modified: "1".into(),
        size: 1,
        sha256: format!("locked-{rel}"),
    }
}

/// 別の Vault に切り替わったら、前の Vault の未解決の更新は捨てる（新しい索引に当てはめない）
#[cfg(windows)]
#[test]
fn unresolved_updates_are_dropped_when_the_vault_changes() {
    let sb = Sandbox::new();
    sb.write("a.md", "#old");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);
    sb.write("a.md", "#changed");
    let held = lock_exclusively(&sb, "a.md");
    indexes.refresh(&vault, &[p("a.md")]);
    assert!(!indexes.is_accurate(&vault));

    // 同じ名前のノートを持つ別の Vault に切り替える
    let other = Sandbox::new();
    other.write("a.md", "#other");
    let second = other.vault(2);
    indexes.begin(Arc::clone(&second));
    let (tx, _rx) = mpsc::channel();
    indexes.finish(
        &second,
        build(&second, &second.scan().unwrap().entries),
        &ReadySink(tx),
    );
    assert!(indexes.is_accurate(&second), "未解決の更新は引き継がない");
    drop(held);
    std::thread::sleep(Duration::from_millis(900));
    assert_eq!(tags_of(&indexes, &second), ["other"]);
    assert_eq!(live(&indexes, &second), fresh(&second));
}

/// 読み直しが「もう無い」と読んだ後に、同じパスが作り直されて読めなかった（新しく未解決になった）ら、
/// 古い「片付いた」で新しい未解決を消さない
#[cfg(windows)]
#[test]
fn stale_settled_retry_does_not_clear_a_newer_unresolved_update() {
    let sb = Sandbox::new();
    sb.write("a.md", "#old");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);
    // 読み直しはテストが自分で動かす（順序を決めるため、裏のスレッドは始めない）
    NO_RETRY_THREAD.with(|flag| flag.set(true));

    // a.md が未解決になり、その後で削除された
    sb.write("a.md", "#second");
    let held = lock_exclusively(&sb, "a.md");
    indexes.refresh(&vault, &[p("a.md")]);
    assert!(!indexes.is_accurate(&vault));
    drop(held);
    std::fs::remove_file(sb.path("a.md")).unwrap();

    // 読み直しが「もう無い」と読んだところで止まる
    let (release, done) = {
        let indexes = indexes.clone();
        paused_update(move || {
            indexes.sync(1, Work::Retry);
        })
    };
    // その間に、同じパスが新しい内容で作り直され、ロックされたまま読み直された（読めない）
    sb.write("a.md", "#third-newest");
    let held = lock_exclusively(&sb, "a.md");
    indexes.refresh(&vault, &[p("a.md")]);
    assert!(!indexes.is_accurate(&vault));

    // 古い読み直しの反映を再開しても、新しい未解決は残る
    release.send(()).unwrap();
    done.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(tags_of(&indexes, &vault), ["old"]);
    assert!(
        !indexes.is_accurate(&vault),
        "古い内容のまま、正確と答えない"
    );
    assert_eq!(indexes.check_link_update(&vault), Err(IpcError::Rescanning));

    // ロックが解ければ、読み直しで回復する
    drop(held);
    indexes.sync(1, Work::Retry);
    assert!(indexes.is_accurate(&vault));
    assert_eq!(tags_of(&indexes, &vault), ["third-newest"]);
    assert_eq!(live(&indexes, &vault), fresh(&vault));
}

/// フォルダの読み直しで、読めないノートの前の内容を残す（無いと確かめたものだけを外す）
#[cfg(windows)]
#[test]
fn folder_reload_keeps_previous_content_of_locked_note() {
    let sb = Sandbox::new();
    sb.write("dir/locked.md", "#known [[other]]");
    sb.write("dir/other.md", "#other");
    sb.write("dir/gone.md", "#gone");
    let vault = sb.vault(1);
    let indexes = ready_indexes(&vault);

    sb.write("dir/locked.md", "#rewritten-while-locked");
    sb.write("dir/added.md", "#added");
    std::fs::remove_file(sb.path("dir/gone.md")).unwrap();
    let held = lock_exclusively(&sb, "dir/locked.md");
    indexes.refresh(&vault, &[p("dir")]);
    assert_eq!(
        tags_of(&indexes, &vault),
        ["added", "known", "other"],
        "読めないノートの前の内容は残り、無くなったノートだけが外れる"
    );
    assert_eq!(
        backlink_sources(&indexes, &vault, "dir/other.md"),
        ["dir/locked.md"]
    );
    assert!(!indexes.is_accurate(&vault));

    drop(held);
    eventually("ロックが解けたら回復する", || {
        indexes.is_accurate(&vault)
    });
    assert_eq!(live(&indexes, &vault), fresh(&vault));
}

/// 初回の索引の作成中に保存されたノートが、その後にロックされていても、`index-ready` の時点で
/// 保存した内容が索引に入っている（ディスクを読み直さない）
#[cfg(windows)]
#[test]
fn save_during_build_survives_a_locked_note() {
    let sb = Sandbox::new();
    sb.write("a.md", "#before-build");
    sb.write("b.md", "#b");
    let vault = sb.vault(1);
    let indexes = Indexes::default();
    indexes.begin(Arc::clone(&vault));
    // 作成が前の内容を読んだ後に、保存され、ほかのアプリがロックした
    let index = build(&vault, &vault.scan().unwrap().entries);
    sb.write("a.md", "#saved [[b]]");
    indexes.note_saved(
        &vault,
        &p("a.md"),
        "#saved [[b]]",
        &fingerprint_of(&sb, "a.md"),
    );
    // 作成中のフォルダの読み直し（ロックされたノートを含む）も、前の内容を失わない
    sb.write("b.md", "#b-changed");
    indexes.refresh(&vault, &[p("b.md")]);
    let _held_a = lock_exclusively(&sb, "a.md");
    let held_b = lock_exclusively(&sb, "b.md");
    let (tx, rx) = mpsc::channel();
    indexes.finish(&vault, index, &ReadySink(tx));
    assert_eq!(rx.try_recv().map(|ready| ready.note_count), Ok(2));
    assert_eq!(tags_of(&indexes, &vault), ["b", "saved"]);
    assert_eq!(backlink_sources(&indexes, &vault, "b.md"), ["a.md"]);
    // 読めなかった b.md は未解決。ロックが解けたら回復する
    assert!(!indexes.is_accurate(&vault));
    drop(held_b);
    eventually("ロックが解けたら回復する", || {
        indexes.is_accurate(&vault)
    });
    assert_eq!(tags_of(&indexes, &vault), ["b-changed", "saved"]);
}

/// O2：索引の更新は、読んだノートの指紋を返す（監視が写しの未計算の SHA-256 を埋める）。作成中に届いた変更は
/// 覚えておくだけで空を返し、作成を終えるときに当てはめて読んだ指紋を返す
#[test]
fn index_updates_return_the_notes_read() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let vault = sb.vault(1);
    let entries = vault.scan().unwrap().entries;
    let indexes = Indexes::default();
    indexes.begin(Arc::clone(&vault));
    let index = build(&vault, &entries);
    sb.write("new.md", "new");
    let during = indexes.apply_changes(
        1,
        &[created("new.md", EntryKind::Note, ChangeOrigin::External)],
    );
    assert!(during.is_empty());
    let (tx, _rx) = mpsc::channel();
    let read = indexes.finish_with(&vault, index, HashSet::new(), &ReadySink(tx));
    assert_eq!(read, vec![(p("new.md"), fingerprint_of(&sb, "new.md"))]);

    sb.write("b.md", "b");
    sb.write("pic.png", "picture");
    let read = indexes.apply_changes(
        1,
        &[
            created("b.md", EntryKind::Note, ChangeOrigin::External),
            created("pic.png", EntryKind::File, ChangeOrigin::External),
        ],
    );
    assert_eq!(read, vec![(p("b.md"), fingerprint_of(&sb, "b.md"))]);
}

// ───────────── 結合テスト（実際の監視・索引・コマンドの本体） ─────────────

#[cfg(windows)]
mod linked {
    use super::*;
    use crate::fs_ops::entries::{create_folder_watched, rename_entry_linked};
    use crate::fs_ops::trash::{
        trash_entry_watched, BinInfo, BinSettings, PostReport, RealFs, RecycleRun, Recycler,
        TrashEnv,
    };
    use crate::fs_ops::{create_note_watched, read_note_in, save_note_watched};
    use crate::ipc::commands::{RenameEntryArgs, SaveNoteArgs, SaveOutcome, TrashOutcome};
    use crate::vault::CurrentVault;
    use crate::watcher::{Gap, Options, WatchSession, Watchers};
    use std::path::Path;

    /// 届いたイベント
    #[derive(Debug, Clone)]
    enum Event {
        Changed(Vec<VaultChange>),
        Rescan(VaultRescanPayload),
    }

    /// 届いたイベントと、届いた時点の索引の様子
    #[derive(Debug, Clone)]
    struct Seen {
        event: Event,
        /// その時点の索引のファイル（索引が使えるとき）
        files: Option<BTreeSet<String>>,
        /// その時点で、リンクの書き換えを受け付けられたか
        link_update: Option<Result<(), IpcError>>,
    }

    type Probe = Arc<Mutex<Option<(Indexes, Arc<Vault>)>>>;

    /// 画面の代わりにイベントを受け取り、記録する
    #[derive(Clone, Default)]
    struct Recorder {
        seen: Arc<Mutex<Vec<Seen>>>,
        sessions: Arc<Mutex<Vec<u64>>>,
        probe: Probe,
    }

    impl Recorder {
        fn record(&self, event: Event) {
            let (files, link_update) = match self.probe.lock().unwrap().as_ref() {
                Some((indexes, vault)) => (
                    indexes.read(vault, file_set).ok(),
                    Some(indexes.check_link_update(vault)),
                ),
                None => (None, None),
            };
            self.seen.lock().unwrap().push(Seen {
                event,
                files,
                link_update,
            });
        }

        fn seen(&self) -> Vec<Seen> {
            self.seen.lock().unwrap().clone()
        }

        /// 届いたイベントに付いていた Vault の番号
        fn sessions(&self) -> Vec<u64> {
            self.sessions.lock().unwrap().clone()
        }

        /// 届いた変更（日時は null にする。TS1 の前のテストは日時によらずに比べる）
        fn changes(&self) -> Vec<VaultChange> {
            self.seen()
                .into_iter()
                .filter_map(|s| match s.event {
                    Event::Changed(list) => Some(list),
                    Event::Rescan(_) => None,
                })
                .flatten()
                .map(VaultChange::without_times)
                .collect()
        }
    }

    impl EventSink for Recorder {
        fn changed(&self, payload: VaultChangedPayload) {
            self.sessions.lock().unwrap().push(payload.session);
            self.record(Event::Changed(payload.changes));
        }

        fn rescan(&self, payload: VaultRescanPayload) {
            self.record(Event::Rescan(payload));
        }
    }

    /// 届いたイベントを当てはめたファイル一覧（画面のツリーに当たる）。キー → 綴りと種類
    #[derive(Debug, Clone, PartialEq)]
    struct Model(BTreeMap<String, (String, EntryKind)>);

    impl Model {
        fn new(entries: &[FileEntry]) -> Model {
            Model(
                entries
                    .iter()
                    .map(|e| (e.path.key(), (e.path.0.clone(), e.kind)))
                    .collect(),
            )
        }

        fn under(&self, path: &VaultPath) -> Vec<String> {
            let k = path.key();
            let prefix = format!("{k}/");
            self.0
                .keys()
                .filter(|key| **key == k || key.starts_with(&prefix))
                .cloned()
                .collect()
        }

        fn apply(&mut self, event: &Event) {
            let changes = match event {
                Event::Changed(changes) => changes,
                Event::Rescan(VaultRescanPayload::Finished { entries, .. }) => {
                    *self = Model::new(entries);
                    return;
                }
                Event::Rescan(_) => return,
            };
            for change in changes {
                match change {
                    VaultChange::Created { path, kind, .. } => {
                        self.0.insert(path.key(), (path.0.clone(), *kind));
                    }
                    VaultChange::Modified { .. } => {}
                    VaultChange::Removed { path, .. } => {
                        for key in self.under(path) {
                            self.0.remove(&key);
                        }
                    }
                    VaultChange::Renamed { from, to, kind, .. } => {
                        let depth = from.0.split('/').count();
                        for key in self.under(from) {
                            let Some((spelled, old_kind)) = self.0.remove(&key) else {
                                continue;
                            };
                            let rest: Vec<&str> = spelled.split('/').skip(depth).collect();
                            let (new, kind) = if rest.is_empty() {
                                (to.0.clone(), *kind)
                            } else {
                                (format!("{}/{}", to.0, rest.join("/")), old_kind)
                            };
                            self.0.insert(p(&new).key(), (new, kind));
                        }
                    }
                }
            }
        }

        /// フォルダ以外の項目（索引のファイルと比べる）
        fn files(&self) -> BTreeSet<String> {
            self.0
                .values()
                .filter(|(_, kind)| *kind != EntryKind::Folder)
                .map(|(path, _)| path.clone())
                .collect()
        }
    }

    /// 製品と同じつなぎ方で開いた Vault（監視・索引・画面の代わりの記録）
    struct Linked {
        sb: Sandbox,
        vault: Arc<Vault>,
        watchers: Watchers,
        indexes: Indexes,
        recorder: Recorder,
        /// 開いたときの一覧（`open_vault` の `entries`）
        initial: Vec<FileEntry>,
        /// 自分の保存で作ったファイル（`save_note` は通知しないので、画面が自分で一覧に足す）
        saved_new: Vec<FileEntry>,
    }

    impl Linked {
        /// `open_vault` と同じ手順で開き、索引ができるまで待つ
        fn open(sb: Sandbox) -> Linked {
            Linked::open_as(sb, false)
        }

        /// 監視の開始に失敗させて開く（Vault は開く。外部の変更は届かない）
        fn open_unwatched(sb: Sandbox) -> Linked {
            Linked::open_as(sb, true)
        }

        fn open_as(sb: Sandbox, fail_watch: bool) -> Linked {
            let indexes = Indexes::default();
            let recorder = Recorder::default();
            let sink: Box<dyn EventSink> = Box::new(IndexedSink::new(
                Box::new(recorder.clone()),
                indexes.clone(),
            ));
            crate::vault::FAIL_WATCH_START.with(|f| f.set(fail_watch));
            let opened = crate::vault::open_and_scan_with(&sb.root(), Some(sink)).unwrap();
            crate::vault::FAIL_WATCH_START.with(|f| f.set(false));
            let current = CurrentVault::default();
            let watchers = Watchers::default();
            let (tx, rx) = mpsc::channel();
            let result = crate::vault::install_linked(
                opened,
                &current,
                &watchers,
                &indexes,
                Box::new(ReadySink(tx)),
            );
            let vault = current.get().unwrap();
            let ready = rx.recv_timeout(Duration::from_secs(30)).unwrap();
            assert_eq!(ready.session, vault.info().session);
            Linked::assemble(sb, vault, watchers, indexes, recorder, result.entries)
        }

        /// 読み取りの設定を変えて開く（あふれを起こす）。手順は `install_linked` と同じ
        fn open_with(sb: Sandbox, options: Options) -> Linked {
            let indexes = Indexes::default();
            let recorder = Recorder::default();
            let sink: Box<dyn EventSink> = Box::new(IndexedSink::new(
                Box::new(recorder.clone()),
                indexes.clone(),
            ));
            let vault = sb.vault(900_000 + COUNTER.fetch_add(1, Ordering::SeqCst) as u64);
            let session = WatchSession::start_with(Arc::clone(&vault), sink, options).unwrap();
            let entries = vault.scan().unwrap().entries;
            session.prepare(&entries);
            let watchers = Watchers::default();
            indexes.begin(Arc::clone(&vault));
            watchers.switch(Some(session), &entries);
            let (tx, rx) = mpsc::channel();
            indexes.build_in_background(
                Arc::clone(&vault),
                entries.clone(),
                Box::new(ReadySink(tx)),
                Some(Watchers::clone_handle(&watchers)),
            );
            rx.recv_timeout(Duration::from_secs(30)).unwrap();
            Linked::assemble(sb, vault, watchers, indexes, recorder, entries)
        }

        fn assemble(
            sb: Sandbox,
            vault: Arc<Vault>,
            watchers: Watchers,
            indexes: Indexes,
            recorder: Recorder,
            initial: Vec<FileEntry>,
        ) -> Linked {
            *recorder.probe.lock().unwrap() = Some((indexes.clone(), Arc::clone(&vault)));
            Linked {
                sb,
                vault,
                watchers,
                indexes,
                recorder,
                initial,
                saved_new: Vec::new(),
            }
        }

        /// 届いたイベントを当てはめた一覧
        fn model(&self) -> Model {
            let mut model = Model::new(&self.initial);
            for seen in self.recorder.seen() {
                model.apply(&seen.event);
            }
            for entry in &self.saved_new {
                model
                    .0
                    .insert(entry.path.key(), (entry.path.0.clone(), entry.kind));
            }
            model
        }

        /// ファイル一覧（イベントを当てはめたもの）・ディスク・索引が一致するまで待つ。一致しなければ失敗
        #[track_caller]
        fn consistent(&self, what: &str) {
            let limit = Instant::now() + Duration::from_secs(30);
            loop {
                let disk = Model::new(&self.vault.scan().unwrap().entries);
                let model = self.model();
                let index = live(&self.indexes, &self.vault);
                let expected = fresh(&self.vault);
                let settled = self.indexes.is_accurate(&self.vault);
                if settled && model == disk && index == expected {
                    return;
                }
                if Instant::now() >= limit {
                    assert!(settled, "{what}: 再走査が終わらない");
                    assert_eq!(model, disk, "{what}: ファイル一覧がディスクと違う");
                    assert_eq!(index, expected, "{what}: 索引がディスクと違う");
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        /// [`Linked::consistent`] に加えて、監視が落ち着くまで待つ：イベントが 1 秒届かず、再走査中でなく、索引が
        /// リンクの書き換えを受け付ける状態が続く（再走査は違いが無ければ何も送らずに長くかかることがある）
        #[track_caller]
        fn idle(&self, what: &str) {
            let limit = Instant::now() + Duration::from_secs(120);
            loop {
                self.consistent(what);
                let before = self.recorder.seen().len();
                std::thread::sleep(Duration::from_millis(1000));
                if self.recorder.seen().len() == before
                    && !self.watchers.is_rescanning()
                    && self.indexes.is_accurate(&self.vault)
                {
                    return;
                }
                assert!(Instant::now() < limit, "{what}: 監視が落ち着かない");
            }
        }

        /// どのイベントが届いた時点でも、索引のファイルが、そこまでのイベントを当てはめた一覧と同じだった
        /// （索引を先に更新してから画面へ送る）
        #[track_caller]
        fn events_matched_index(&self, what: &str) {
            let mut model = Model::new(&self.initial);
            for seen in self.recorder.seen() {
                model.apply(&seen.event);
                if let Some(files) = &seen.files {
                    assert_eq!(
                        &model.files(),
                        files,
                        "{what}: {:?} が届いた時点の索引が、ファイル一覧と違う",
                        seen.event
                    );
                }
            }
        }

        fn save(&self, path: &str, text: &str, expected: Option<Fingerprint>) -> Fingerprint {
            let args = SaveNoteArgs {
                path: p(path),
                text: text.into(),
                bom: false,
                expected,
            };
            let op = self.watchers.begin(&self.vault, &[p(path)]);
            assert!(op.is_some());
            match save_note_watched(&self.vault, &args, op, &self.indexes).unwrap() {
                SaveOutcome::Saved { fingerprint, .. } => fingerprint,
                other => panic!("{other:?}"),
            }
        }

        fn create_note(&self, path: &str) -> VaultPath {
            let op = self.watchers.begin(&self.vault, &[p(path)]);
            create_note_watched(&self.vault, &p(path), op).unwrap()
        }

        fn create_folder(&self, path: &str) {
            let op = self.watchers.begin(&self.vault, &[p(path)]);
            create_folder_watched(&self.vault, &p(path), op).unwrap();
        }

        fn rename(&self, from: &str, to: &str, update_links: bool) -> Result<(), IpcError> {
            let args = RenameEntryArgs {
                from: p(from),
                to: p(to),
                update_links,
                open_notes: Vec::new(),
            };
            rename_entry_linked(&self.vault, &args, &self.watchers, &self.indexes).map(|_| ())
        }

        /// ごみ箱へ送る（の代わりに一時フォルダの中の `bin` へ移す）。`keep` は、送れずに残る直下の名前
        fn trash(&self, path: &str, keep: &[&str]) -> TrashOutcome {
            let recycler = MoveToBin {
                bin: self.sb.base.join("bin"),
                keep: keep.iter().map(|s| s.to_string()).collect(),
            };
            let env = TrashEnv {
                fs: &RealFs,
                bin: &LocalBin,
                recycler: &recycler,
                log: &NoLog,
            };
            trash_entry_watched(&self.vault, &p(path), &self.watchers, &env).unwrap()
        }

        fn tags(&self) -> Vec<String> {
            tags_of(&self.indexes, &self.vault)
        }

        fn backlinks(&self, target: &str) -> Vec<String> {
            backlink_sources(&self.indexes, &self.vault, target)
        }

        fn has(&self, path: &str) -> bool {
            has_file(&self.indexes, &self.vault, path)
        }
    }

    const S_OK: i32 = 0;
    const S_DONE: i32 = 0x0027_0008;
    const NOT_HANDLED: i32 = 0x0027_0003;
    const SHARING_SRC: i32 = 0x8027_0027_u32 as i32;

    /// ローカルドライブの普通のごみ箱の設定
    struct LocalBin;

    impl BinSettings for LocalBin {
        fn bin_info(&self, _target: &Path) -> BinInfo {
            BinInfo {
                volume_guid: Some("{00000000-0000-0000-0000-000000000000}".into()),
                max_capacity_mb: Some(100),
                nuke_on_delete: Some(0),
                volume_total: Some(500_000 * 1024 * 1024),
                ..BinInfo::default()
            }
        }
    }

    struct NoLog;

    impl DiagSink for NoLog {
        fn append(&self, _line: &str) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// ごみ箱の代わりに、同じ一時フォルダの中の `bin` へ移す（実際のごみ箱には送らない）。
    /// `keep` が空なら対象ごと移す。あれば、対象（フォルダ）の直下のうち `keep` 以外を移す（部分成功）
    struct MoveToBin {
        bin: PathBuf,
        keep: Vec<String>,
    }

    impl MoveToBin {
        fn dest(&self) -> PathBuf {
            self.bin
                .join(format!("item-{}", COUNTER.fetch_add(1, Ordering::SeqCst)))
        }
    }

    impl Recycler for MoveToBin {
        fn recycle(&self, target: &Path) -> Result<RecycleRun, i32> {
            let sandbox = std::fs::canonicalize(self.bin.parent().unwrap()).unwrap();
            assert!(
                target.starts_with(&sandbox),
                "一時フォルダの外: {}",
                target.display()
            );
            let post = |path: &Path, hr: i32, recycled_to: bool, is_target: bool| PostReport {
                path: Some(path.to_path_buf()),
                hr,
                recycled_to,
                is_target,
            };
            if self.keep.is_empty() {
                std::fs::rename(target, self.dest()).unwrap();
                return Ok(RecycleRun {
                    perform_hr: S_OK,
                    any_aborted: Some(false),
                    posts: vec![post(target, S_DONE, true, true)],
                    vetoed: 0,
                });
            }
            let mut posts = vec![post(target, NOT_HANDLED, false, true)];
            for item in std::fs::read_dir(target).unwrap() {
                let item = item.unwrap();
                let name = item.file_name().to_string_lossy().into_owned();
                if self.keep.contains(&name) {
                    posts.push(post(&item.path(), SHARING_SRC, false, false));
                } else {
                    std::fs::rename(item.path(), self.dest()).unwrap();
                    posts.push(post(&item.path(), S_DONE, true, false));
                }
            }
            Ok(RecycleRun {
                perform_hr: S_OK,
                any_aborted: Some(true),
                posts,
                vetoed: 0,
            })
        }
    }

    /// 保存：戻った時点で索引が保存した内容になり、画面へは通知しない
    #[test]
    fn save_updates_index_without_notification() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[b]] #old");
        sb.write("b.md", "");
        let linked = Linked::open(sb);
        linked.consistent("開いた直後");
        assert_eq!(linked.backlinks("b.md"), ["a.md"]);

        let fp = fingerprint_of(&linked.sb, "a.md");
        let fp = linked.save("a.md", "#new\r\n[[c]]", Some(fp));
        assert_eq!(linked.tags(), ["new"], "保存が戻った時点で索引に入っている");
        assert!(linked.backlinks("b.md").is_empty());
        linked.consistent("保存");

        // 続けて保存する（前の保存が返した指紋を基準にする）
        linked.save("a.md", "#newer [[b]]", Some(fp));
        assert_eq!(linked.tags(), ["newer"]);
        assert_eq!(linked.backlinks("b.md"), ["a.md"]);
        linked.consistent("続けて保存");

        // 新しいファイルとして保存（expected: null）
        let mut linked = linked;
        linked.save("c.md", "[[b]] #c", None);
        assert!(linked.has("c.md"));
        assert_eq!(linked.backlinks("b.md"), ["a.md", "c.md"]);
        linked.saved_new.push(FileEntry {
            path: p("c.md"),
            kind: EntryKind::Note,
            created: None,
            modified: None,
        });
        linked.consistent("新しいファイルとして保存");
        // 自分の保存は通知しない（8.5）
        std::thread::sleep(Duration::from_millis(600));
        assert!(
            linked.recorder.seen().is_empty(),
            "{:?}",
            linked.recorder.seen()
        );
        linked.consistent("保存の後");
    }

    /// 保存の直後に外部で書き換えられたら、索引は外部の内容になり、外部変更として通知する
    #[test]
    fn external_write_after_save_wins_in_index() {
        let sb = Sandbox::new();
        sb.write("a.md", "#old");
        let linked = Linked::open(sb);
        let fp = fingerprint_of(&linked.sb, "a.md");
        linked.save("a.md", "#mine", Some(fp));
        linked.sb.write("a.md", "#external");
        linked.consistent("保存の直後の外部の書き換え");
        assert_eq!(linked.tags(), ["external"]);
        assert!(linked.recorder.changes().iter().any(|c| matches!(
            c,
            VaultChange::Modified { path, origin: ChangeOrigin::External, .. } if path.0 == "a.md"
        )));
    }

    /// 作成：戻った時点で索引に入り、`created`（app）を通知する
    #[test]
    fn create_note_and_folder_update_index_and_notify() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[new]] [x](dir/in.md)");
        let linked = Linked::open(sb);
        assert!(linked.backlinks("new.md").is_empty());

        assert_eq!(linked.create_note("new").0, "new.md");
        assert!(linked.has("new.md"), "作成が戻った時点で索引に入っている");
        assert_eq!(linked.backlinks("new.md"), ["a.md"]);
        linked.consistent("ノートの作成");

        linked.create_folder("dir");
        linked.consistent("フォルダの作成");
        linked.create_note("dir/in.md");
        assert_eq!(linked.backlinks("dir/in.md"), ["a.md"]);
        linked.consistent("フォルダの中のノートの作成");

        assert_eq!(
            linked.recorder.changes(),
            vec![
                created("new.md", EntryKind::Note, ChangeOrigin::App),
                created("dir", EntryKind::Folder, ChangeOrigin::App),
                created("dir/in.md", EntryKind::Note, ChangeOrigin::App),
            ]
        );
        linked.events_matched_index("作成");
    }

    /// 名前変更・移動：戻った時点で索引が移っていて、`renamed`（app）を通知する
    #[test]
    fn rename_and_move_update_index_and_notify() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[target]] [x](sub/n.md)");
        sb.write("target.md", "#target");
        sb.write("sub/n.md", "[rel](./m.md) #n");
        sb.write("sub/m.md", "");
        sb.write("sub/pic.png", "x");
        std::fs::create_dir(sb.path("moved")).unwrap();
        let linked = Linked::open(sb);
        assert_eq!(linked.backlinks("target.md"), ["a.md"]);

        // ノートの名前変更
        linked.rename("target.md", "renamed.md", false).unwrap();
        assert!(linked.has("renamed.md") && !linked.has("target.md"));
        assert!(linked.backlinks("renamed.md").is_empty());
        assert_eq!(linked.tags(), ["n", "target"]);
        linked.consistent("ノートの名前変更");

        // フォルダの移動（配下のノート・添付も移り、相対パスのリンクは移動先で解決し直す）
        linked.rename("sub", "moved/sub2", false).unwrap();
        assert!(linked.has("moved/sub2/pic.png") && !linked.has("sub/n.md"));
        assert_eq!(linked.backlinks("moved/sub2/m.md"), ["moved/sub2/n.md"]);
        assert!(linked.backlinks("moved/sub2/n.md").is_empty());
        linked.consistent("フォルダの移動");

        // 大文字・小文字だけの変更
        linked.rename("a.md", "A.md", false).unwrap();
        linked.consistent("大文字・小文字だけの変更");
        assert!(live(&linked.indexes, &linked.vault)
            .files
            .contains_key("A.md"));

        // 元に戻すと、リンクも元どおり解決する
        linked.rename("renamed.md", "target.md", false).unwrap();
        assert_eq!(linked.backlinks("target.md"), ["A.md"]);
        linked.consistent("元の名前に戻す");
        linked.events_matched_index("名前変更・移動");
        let changes = linked.recorder.changes();
        assert!(
            changes.iter().all(|c| matches!(
                c,
                VaultChange::Renamed {
                    origin: ChangeOrigin::App,
                    ..
                }
            )),
            "{changes:#?}"
        );
    }

    /// 監視が前の名前変更の記録を照合している最中（「書き換え中か」を確かめてから、ディスクを読む前）に、
    /// 同じパスを元の名前に戻しても、自分の名前変更を外部の削除として送らない。どのイベントが届いた時点でも
    /// 索引とファイル一覧が一致し、届く変更は `renamed`（app）だけ
    #[test]
    fn rename_back_while_the_watcher_reconciles_the_same_path() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[target]]");
        sb.write("target.md", "#target");
        let linked = Linked::open(sb);
        // 1 回目の名前変更の記録を照合するとき、renamed.md を読む直前に、元の名前に戻す名前変更を
        // コマンドと同じく別のスレッドで行い、終わるまで待つ
        let (tx, rx) = mpsc::channel();
        let (vault, watchers, indexes) = (
            Arc::clone(&linked.vault),
            Watchers::clone_handle(&linked.watchers),
            linked.indexes.clone(),
        );
        let mut tx = Some(tx);
        linked.watchers.set_gap_hook(Some(Box::new(move |gap, rel| {
            if gap != Gap::Reconcile || rel != "renamed.md" {
                return;
            }
            let Some(tx) = tx.take() else {
                return;
            };
            let (vault, watchers, indexes) = (
                Arc::clone(&vault),
                Watchers::clone_handle(&watchers),
                indexes.clone(),
            );
            let back = std::thread::spawn(move || {
                let args = RenameEntryArgs {
                    from: p("renamed.md"),
                    to: p("target.md"),
                    update_links: false,
                    open_notes: Vec::new(),
                };
                rename_entry_linked(&vault, &args, &watchers, &indexes).map(|_| ())
            });
            let _ = tx.send(back.join().map_err(|_| "名前を戻すスレッドが止まった"));
        })));
        linked.rename("target.md", "renamed.md", false).unwrap();
        let back = rx
            .recv_timeout(Duration::from_secs(30))
            .expect("照合が renamed.md を読まなかった");
        back.unwrap().unwrap();
        linked.watchers.set_gap_hook(None);
        linked.consistent("元の名前に戻す");
        assert_eq!(linked.backlinks("target.md"), ["a.md"]);
        linked.events_matched_index("照合の最中に名前を戻す");
        let changes = linked.recorder.changes();
        assert!(
            changes.iter().all(|c| matches!(
                c,
                VaultChange::Renamed {
                    origin: ChangeOrigin::App,
                    ..
                }
            )),
            "{changes:#?}"
        );
    }

    /// 削除と部分削除：戻った時点で、実際に無くなった項目だけが索引から外れている
    #[test]
    fn trash_and_partial_trash_update_index_and_notify() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[n]] [[x]] [[locked]]");
        sb.write("n.md", "#n");
        sb.write("f/gone.md", "#gone");
        sb.write("f/locked.md", "#locked");
        sb.write("f/sub/x.md", "#x");
        sb.write("g/y.md", "#y");
        let linked = Linked::open(sb);
        assert_eq!(linked.backlinks("n.md"), ["a.md"]);

        // ノートの削除
        assert_eq!(linked.trash("n.md", &[]), TrashOutcome::Trashed);
        assert!(!linked.has("n.md"), "削除が戻った時点で索引から外れている");
        assert_eq!(linked.tags(), ["gone", "locked", "x", "y"]);
        linked.consistent("ノートの削除");

        // フォルダの削除
        assert_eq!(linked.trash("g", &[]), TrashOutcome::Trashed);
        assert!(!linked.has("g/y.md"));
        linked.consistent("フォルダの削除");

        // 部分削除：一部だけごみ箱へ送れた
        let outcome = linked.trash("f", &["locked.md"]);
        assert_eq!(
            outcome,
            TrashOutcome::Partial {
                remaining: vec![p("f/locked.md")]
            }
        );
        assert!(linked.has("f/locked.md"));
        assert!(!linked.has("f/gone.md") && !linked.has("f/sub/x.md"));
        assert_eq!(linked.tags(), ["locked"]);
        assert_eq!(linked.backlinks("f/locked.md"), ["a.md"]);
        linked.consistent("部分削除");
        linked.events_matched_index("削除");
        assert!(linked.recorder.changes().iter().all(|c| matches!(
            c,
            VaultChange::Removed {
                origin: ChangeOrigin::App,
                ..
            }
        )));
    }

    /// 外部変更：通知が届いた時点で、索引はその変更を含んでいる
    #[test]
    fn external_changes_update_index_before_notification() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[ext]] #a");
        sb.write("dir/b.md", "#b");
        let linked = Linked::open(sb);
        let sb = &linked.sb;

        sb.write("ext.md", "[[a]] #ext");
        linked.consistent("外部の作成");
        assert_eq!(linked.backlinks("ext.md"), ["a.md"]);
        assert_eq!(linked.backlinks("a.md"), ["ext.md"]);

        sb.write("a.md", "#changed");
        linked.consistent("外部の変更");
        assert_eq!(linked.tags(), ["b", "changed", "ext"]);

        std::fs::rename(sb.path("ext.md"), sb.path("dir/ext2.md")).unwrap();
        linked.consistent("外部の移動");
        assert!(linked.has("dir/ext2.md") && !linked.has("ext.md"));

        std::fs::rename(sb.path("dir"), sb.path("dir-renamed")).unwrap();
        linked.consistent("外部のフォルダの名前変更");

        sb.write("copied/sub/c1.md", "#c1");
        sb.write("copied/sub/c2.md", "[[c1]]");
        sb.write("copied/pic.png", "x");
        linked.consistent("外部のフォルダの追加");
        assert_eq!(linked.backlinks("copied/sub/c1.md"), ["copied/sub/c2.md"]);

        std::fs::remove_file(sb.path("a.md")).unwrap();
        linked.consistent("外部の削除");
        std::fs::remove_dir_all(sb.path("copied")).unwrap();
        linked.consistent("外部のフォルダの削除");
        assert_eq!(linked.tags(), ["b", "ext"]);

        linked.events_matched_index("外部変更");
        assert!(linked.recorder.changes().iter().all(|c| matches!(
            c,
            VaultChange::Created {
                origin: ChangeOrigin::External,
                ..
            } | VaultChange::Modified {
                origin: ChangeOrigin::External,
                ..
            } | VaultChange::Removed {
                origin: ChangeOrigin::External,
                ..
            } | VaultChange::Renamed {
                origin: ChangeOrigin::External,
                ..
            }
        )));
    }

    /// アプリの操作と外部変更を続けて行っても一致する
    #[test]
    fn mixed_operations_stay_consistent() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[b]]");
        sb.write("b.md", "#b");
        let linked = Linked::open(sb);
        let sb = &linked.sb;

        linked.create_folder("work");
        linked.create_note("work/todo");
        let fp = fingerprint_of(sb, "work/todo.md");
        linked.save("work/todo.md", "#todo [[b]] [[a]]", Some(fp));
        sb.write("work/ext.md", "[[todo]]");
        linked.consistent("作成・保存・外部の作成");
        linked.rename("work", "done", false).unwrap();
        sb.write("b.md", "#b2 [[todo]]");
        linked.consistent("移動・外部の変更");
        assert_eq!(linked.backlinks("done/todo.md"), ["b.md", "done/ext.md"]);

        assert_eq!(linked.trash("done", &[]), TrashOutcome::Trashed);
        linked.rename("a.md", "c.md", false).unwrap();
        sb.write("a.md", "#recreated");
        linked.consistent("削除・名前変更・外部の作成");
        assert_eq!(linked.tags(), ["b2", "recreated"]);
    }

    /// アプリのフォルダ移動の直前（監視が通知をまとめている 200 ミリ秒の間）に、そのフォルダの中で外部の
    /// 変更があっても、移動先のパスで画面に届く（監視が、移動の後に移動先の配下を照合する）
    fn external_change_right_before_app_folder_move(change: impl FnOnce(&Sandbox), what: &str) {
        let sb = Sandbox::new();
        sb.write("work/todo.md", "#todo");
        sb.write("work/gone.md", "[[todo]] #gone");
        sb.write("work/pic.png", "picture");
        let linked = Linked::open(sb);
        change(&linked.sb);
        linked.rename("work", "done", false).unwrap();
        linked.consistent(what);
        // renamed（app）が先で、補う変更は移動先のパスの external
        let changes = linked.recorder.changes();
        assert_eq!(
            changes.first(),
            Some(&VaultChange::Renamed {
                from: p("work"),
                to: p("done"),
                kind: EntryKind::Folder,
                origin: ChangeOrigin::App,
            }),
            "{what}: {changes:?}"
        );
        for change in &changes[1..] {
            let (path, origin) = match change {
                VaultChange::Created { path, origin, .. }
                | VaultChange::Modified { path, origin, .. }
                | VaultChange::Removed { path, origin, .. } => (path, origin),
                VaultChange::Renamed { .. } => panic!("{what}: {changes:?}"),
            };
            assert!(path.0.starts_with("done/"), "{what}: {changes:?}");
            assert_eq!(*origin, ChangeOrigin::External, "{what}: {changes:?}");
        }
        // 同じ変更を重ねて送らない
        let mut seen = std::collections::HashSet::new();
        for change in &changes {
            assert!(seen.insert(format!("{change:?}")), "{what}: {changes:?}");
        }
        // 索引は、移動が戻った時点で移動先をディスクと照合済み（補う変更が画面に届くより先に含んでいる）
    }

    #[test]
    fn external_create_right_before_app_folder_move_reaches_file_list() {
        external_change_right_before_app_folder_move(
            |sb| sb.write("work/ext.md", "[[todo]]"),
            "直前の外部の作成",
        );
    }

    #[test]
    fn external_delete_right_before_app_folder_move_reaches_file_list() {
        external_change_right_before_app_folder_move(
            |sb| std::fs::remove_file(sb.path("work/gone.md")).unwrap(),
            "直前の外部の削除",
        );
    }

    #[test]
    fn external_folder_added_right_before_app_folder_move_reaches_file_list() {
        external_change_right_before_app_folder_move(
            |sb| {
                sb.write("work/sub/deep/n.md", "[[todo]] #deep");
                sb.write("work/sub/m.md", "");
            },
            "直前の外部のフォルダの追加",
        );
    }

    #[test]
    fn external_attachment_changes_right_before_app_folder_move_reach_file_list() {
        external_change_right_before_app_folder_move(
            |sb| {
                sb.write("work/new.png", "new picture");
                sb.write("work/pic.png", "changed picture (longer)");
                sb.write("work/todo.md", "#todo #rewritten");
            },
            "直前の外部の添付の追加・書き換えとノートの書き換え",
        );
    }

    /// 監視を始められなかった Vault でも、アプリの操作（作成・移動・削除・保存）は索引と通知（app）に届く
    #[test]
    fn app_operations_reach_index_and_screen_without_a_watcher() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[new]] [[x]]");
        sb.write("f/x.md", "#x");
        sb.write("f/keep.md", "#keep");
        let linked = Linked::open_unwatched(sb);
        assert!(!linked.watchers.is_rescanning());
        linked.consistent("開いた直後");

        assert_eq!(linked.create_note("new").0, "new.md");
        assert!(linked.has("new.md"));
        assert_eq!(linked.backlinks("new.md"), ["a.md"]);
        linked.create_folder("dir");
        linked.consistent("作成");

        linked.rename("f", "dir/g", false).unwrap();
        assert!(linked.has("dir/g/x.md") && !linked.has("f/x.md"));
        linked.rename("new.md", "dir/moved.md", false).unwrap();
        linked.consistent("移動");

        assert_eq!(
            linked.trash("dir/g", &["keep.md"]),
            TrashOutcome::Partial {
                remaining: vec![p("dir/g/keep.md")]
            }
        );
        assert!(!linked.has("dir/g/x.md") && linked.has("dir/g/keep.md"));
        assert_eq!(linked.trash("dir/moved.md", &[]), TrashOutcome::Trashed);
        linked.consistent("削除・部分削除");

        let fp = fingerprint_of(&linked.sb, "a.md");
        linked.save("a.md", "#saved [[keep]]", Some(fp));
        assert_eq!(linked.tags(), ["keep", "saved"]);
        linked.consistent("保存");

        let changes = linked.recorder.changes();
        assert_eq!(
            changes,
            vec![
                created("new.md", EntryKind::Note, ChangeOrigin::App),
                created("dir", EntryKind::Folder, ChangeOrigin::App),
                VaultChange::Renamed {
                    from: p("f"),
                    to: p("dir/g"),
                    kind: EntryKind::Folder,
                    origin: ChangeOrigin::App,
                },
                VaultChange::Renamed {
                    from: p("new.md"),
                    to: p("dir/moved.md"),
                    kind: EntryKind::Note,
                    origin: ChangeOrigin::App,
                },
                VaultChange::Removed {
                    path: p("dir/g/x.md"),
                    kind: EntryKind::Note,
                    origin: ChangeOrigin::App,
                },
                VaultChange::Removed {
                    path: p("dir/moved.md"),
                    kind: EntryKind::Note,
                    origin: ChangeOrigin::App,
                },
            ]
        );
        linked.events_matched_index("監視なし");
        // どのイベントにも、その Vault の番号が付いている
        let session = linked.vault.info().session;
        assert!(linked.recorder.sessions().iter().all(|s| *s == session));
    }

    /// 監視の無い Vault から別の Vault に切り替わった後は、前の Vault の操作の結果を、新しい Vault の索引・
    /// 画面へ送らない（「同じ Vault で監視なし」と「別の Vault に切り替わった」を区別する）
    #[test]
    fn stale_vault_operation_does_not_reach_the_new_vault() {
        let old = Sandbox::new();
        old.write("a.md", "");
        let old = Linked::open_unwatched(old);
        // コマンドが前の Vault を取り出した後に、同じ監視・索引で次の Vault（これも監視なし）に切り替わる
        let new_sb = Sandbox::new();
        new_sb.write("b.md", "#b");
        crate::vault::FAIL_WATCH_START.with(|f| f.set(true));
        let sink: Box<dyn EventSink> = Box::new(IndexedSink::new(
            Box::new(old.recorder.clone()),
            old.indexes.clone(),
        ));
        let opened = crate::vault::open_and_scan_with(&new_sb.root(), Some(sink)).unwrap();
        crate::vault::FAIL_WATCH_START.with(|f| f.set(false));
        let current = CurrentVault::default();
        let (tx, rx) = mpsc::channel();
        crate::vault::install_linked(
            opened,
            &current,
            &old.watchers,
            &old.indexes,
            Box::new(ReadySink(tx)),
        );
        rx.recv_timeout(Duration::from_secs(30)).unwrap();
        let new_vault = current.get().unwrap();

        // 前の Vault の操作：ファイルは作られるが、どこにも知らせない
        let op = old.watchers.begin(&old.vault, &[p("late.md")]);
        assert!(op.is_none(), "別の Vault に切り替わった後は None");
        create_note_watched(&old.vault, &p("late.md"), op).unwrap();
        assert!(old.sb.path("late.md").exists());
        assert!(old.recorder.seen().is_empty());
        assert_eq!(live(&old.indexes, &new_vault), fresh(&new_vault));
        assert!(!has_file(&old.indexes, &new_vault, "late.md"));
        // 今の Vault の操作は届く
        let op = old.watchers.begin(&new_vault, &[p("made.md")]);
        create_note_watched(&new_vault, &p("made.md"), op).unwrap();
        assert!(has_file(&old.indexes, &new_vault, "made.md"));
        assert_eq!(old.recorder.sessions(), [new_vault.info().session]);
    }

    /// 再走査中（`vault-rescan` の started〜finished）は、リンクも書き換える名前変更を受け付けない
    #[test]
    fn rename_with_links_is_refused_while_rescanning() {
        let sb = Sandbox::new();
        sb.write("a.md", "[[b]]");
        sb.write("b.md", "");
        let linked = Linked::open(sb);
        let session = linked.vault.info().session;

        linked.indexes.rescan_started(session);
        assert_eq!(
            linked.rename("b.md", "c.md", true),
            Err(IpcError::Rescanning)
        );
        assert!(linked.sb.path("b.md").exists(), "何も移動しない");
        assert!(linked.has("b.md"));
        // リンクを書き換えない名前変更は、再走査中でも受け付ける
        linked.rename("a.md", "a2.md", false).unwrap();

        linked
            .indexes
            .rescan_finished(session, &linked.vault.scan().unwrap().entries);
        linked.rename("b.md", "c.md", true).unwrap();
        assert!(linked.has("c.md") && !linked.has("b.md"));
        linked.consistent("再走査の後の名前変更");

        // 索引の作成中は indexNotReady（何も移動しない）
        linked.indexes.begin(Arc::clone(&linked.vault));
        assert_eq!(
            linked.rename("c.md", "d.md", true),
            Err(IpcError::IndexNotReady)
        );
        assert!(linked.sb.path("c.md").exists());
    }

    /// 監視のあふれ（再走査）：大量の変更で通知があふれても、再走査の後は一致する。
    /// 再走査中は索引の側からも「リンクの書き換えを受け付けない」と答える
    #[test]
    fn overflow_rescan_keeps_index_consistent() {
        let sb = Sandbox::new();
        for d in 0..4 {
            for n in 0..10 {
                sb.write(
                    &format!("old/d{d}/n{n}.md"),
                    &format!("[[n{}]] #old/d{d}", (n + 1) % 10),
                );
            }
        }
        let linked = Linked::open_with(
            sb,
            Options {
                buffer_bytes: 1024,
                read_delay: Duration::from_millis(30),
                ..Options::default()
            },
        );
        linked.consistent("開いた直後");
        let sb = &linked.sb;

        // 大量の追加・変更・削除・移動
        for d in 0..8 {
            for n in 0..40 {
                sb.write(
                    &format!("new/d{d}/note-with-a-long-name-{n}.md"),
                    &format!("[[n{n}]] #new/d{d}"),
                );
            }
        }
        for n in 0..10 {
            sb.write(&format!("old/d0/n{n}.md"), &format!("#rewritten/n{n}"));
        }
        std::fs::remove_dir_all(sb.path("old/d1")).unwrap();
        std::fs::rename(sb.path("old/d2"), sb.path("new/moved")).unwrap();

        // 一致した後にも、読み取りが遅れて受け取ったあふれで次の再走査が始まることがある（その間はリンクの書き換えを
        // `rescanning` で断るのが仕様）。監視が落ち着くまで待ってから確かめる（2026-11-26、不安定だった原因）
        linked.idle("あふれの後");
        let seen = linked.recorder.seen();
        let started = seen
            .iter()
            .filter(|s| matches!(s.event, Event::Rescan(VaultRescanPayload::Started { .. })));
        let finished: Vec<&Seen> = seen
            .iter()
            .filter(|s| matches!(s.event, Event::Rescan(VaultRescanPayload::Finished { .. })))
            .collect();
        let started: Vec<&Seen> = started.collect();
        assert!(!started.is_empty(), "あふれが起きて再走査した");
        assert!(!finished.is_empty());
        for s in started {
            assert_eq!(
                s.link_update,
                Some(Err(IpcError::Rescanning)),
                "started が届いた時点で、索引は再走査中と答える"
            );
        }
        // 最後の finished が届いた時点で、索引は一覧と照合済みで、リンクの書き換えを受け付ける
        let last = finished.last().unwrap();
        assert_eq!(last.link_update, Some(Ok(())));
        let Event::Rescan(VaultRescanPayload::Finished { entries, .. }) = &last.event else {
            unreachable!()
        };
        assert_eq!(
            last.files.as_ref(),
            Some(&Model::new(entries).files()),
            "finished が届いた時点の索引のファイルは、その一覧と同じ"
        );
        // 再走査中に届いたイベントの時点では、リンクの書き換えを受け付けない
        let mut rescanning = false;
        for s in &seen {
            match &s.event {
                Event::Rescan(VaultRescanPayload::Started { .. }) => rescanning = true,
                Event::Rescan(VaultRescanPayload::Finished { .. }) => rescanning = false,
                Event::Changed(_) if rescanning => {
                    assert_eq!(s.link_update, Some(Err(IpcError::Rescanning)));
                }
                Event::Changed(_) => {}
            }
        }

        // 再走査の後の操作も一致する
        linked.rename("new/moved", "back", true).unwrap();
        linked.create_note("back/added");
        linked.consistent("再走査の後の操作");
    }

    /// 同じ大きさで書き換え、更新日時を元に戻す（`text` が元と同じなら、通知だけが起きる）
    fn rewrite_keeping_time(sb: &Sandbox, rel: &str, text: &str) {
        let time = std::fs::metadata(sb.path(rel)).unwrap().modified().unwrap();
        sb.write(rel, text);
        std::fs::OpenOptions::new()
            .write(true)
            .open(sb.path(rel))
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(time))
            .unwrap();
    }

    /// O2：`open_vault` と同じ手順で開くと、索引の作成で読んだ指紋で監視の写しの SHA-256 が埋まる。
    /// 埋まった後は、内容の変わらない通知を `modified` にせず、大きさ・更新日時を保った書き換えは見つける。
    /// `save_note` の競合の判定（3 つすべてを比べる）は変わらない
    #[test]
    fn index_build_fills_the_watcher_snapshot_and_conflicts_are_unchanged() {
        let sb = Sandbox::new();
        sb.write("quiet.md", "変わらない");
        sb.write("sneaky.md", "aaaa");
        sb.write("conflict.md", "bbbb");
        sb.write("sentinel.md", "s");
        let linked = Linked::open(sb);
        let sb = &linked.sb;
        // タブで開いた（read_note の指紋が保存の基準）
        let base = read_note_in(&linked.vault, &p("conflict.md"))
            .unwrap()
            .fingerprint;

        rewrite_keeping_time(sb, "quiet.md", "変わらない");
        rewrite_keeping_time(sb, "sneaky.md", "zzzz");
        rewrite_keeping_time(sb, "conflict.md", "cccc");
        sb.write("sentinel.md", "sentinel を書き換えた");
        let expected: Vec<VaultChange> = ["sneaky.md", "conflict.md", "sentinel.md"]
            .iter()
            .map(|rel| modified(rel, fingerprint_of(sb, rel)))
            .collect();
        eventually("外部の書き換えが届く", || {
            let changes = linked.recorder.changes();
            expected.iter().all(|c| changes.contains(c))
        });
        // 少し待っても、内容の変わらない quiet.md は届かない（写しの SHA-256 は索引が埋めた）
        std::thread::sleep(Duration::from_millis(600));
        let changes = linked.recorder.changes();
        assert!(
            !changes
                .iter()
                .any(|c| matches!(c, VaultChange::Modified { path, .. } if path.0 == "quiet.md")),
            "{changes:?}"
        );

        // 大きさ・更新日時が同じでも、内容が違えば save_note は競合を返す（判定は変わらない）
        let args = SaveNoteArgs {
            path: p("conflict.md"),
            text: "タブの編集".into(),
            bom: false,
            expected: Some(base.clone()),
        };
        let op = linked.watchers.begin(&linked.vault, &[p("conflict.md")]);
        let outcome = save_note_watched(&linked.vault, &args, op, &linked.indexes).unwrap();
        assert!(
            matches!(outcome, SaveOutcome::Conflict { .. }),
            "{outcome:?}"
        );
        assert_eq!(
            std::fs::read_to_string(sb.path("conflict.md")).unwrap(),
            "cccc",
            "競合のときは書かない"
        );
        linked.consistent("O2 の写し");
    }

    /// O2：開いた後に外部で作られたノートも、索引の更新が読んだ指紋で監視の写しが埋まる（`created` は届く）。
    /// 埋まった後は内容の変わらない通知を送らない。`save_note` の競合の判定は変わらない
    #[test]
    fn created_notes_are_filled_by_the_index_update_and_conflicts_are_unchanged() {
        let sb = Sandbox::new();
        sb.write("keep.md", "keep");
        let linked = Linked::open(sb);
        let sb = &linked.sb;
        // OneDrive が届けるときと同じく、書き終えたファイルを Vault の外で用意し、フォルダごと移し入れる
        // （Vault の中では 1 件の追加の記録になり、書き込みの後続の記録は無い）
        let staging = sb.base.join("staging").join("届いた");
        std::fs::create_dir_all(&staging).unwrap();
        for i in 0..30 {
            std::fs::write(
                staging.join(format!("n{i}.md")),
                format!("ほかの PC のノート {i}"),
            )
            .unwrap();
        }
        std::fs::rename(&staging, sb.path("届いた")).unwrap();
        eventually("作成が届き、索引に入る", || {
            let changes = linked.recorder.changes();
            (0..30).all(|i| {
                let rel = format!("届いた/n{i}.md");
                changes.contains(&created(&rel, EntryKind::Note, ChangeOrigin::External))
                    && has_file(&linked.indexes, &linked.vault, &rel)
            })
        });
        linked.consistent("外部の作成");
        // 作成を索引に当てはめたときに読んだ指紋で写しが埋まっている（監視は読んでいない）
        std::thread::sleep(Duration::from_millis(600));
        let spurious: Vec<VaultChange> = linked
            .recorder
            .changes()
            .into_iter()
            .filter(|c| matches!(c, VaultChange::Modified { .. }))
            .collect();
        assert!(spurious.is_empty(), "{spurious:?}");
        let base = read_note_in(&linked.vault, &p("届いた/n1.md"))
            .unwrap()
            .fingerprint;

        let count_before = linked.recorder.changes().len();
        rewrite_keeping_time(sb, "届いた/n0.md", "ほかの PC のノート 0");
        rewrite_keeping_time(sb, "届いた/n1.md", "ほかの PC のノートX1");
        sb.write("keep.md", "keep を書き換えた");
        let expected = [
            modified("届いた/n1.md", fingerprint_of(sb, "届いた/n1.md")),
            modified("keep.md", fingerprint_of(sb, "keep.md")),
        ];
        eventually("外部の書き換えが届く", || {
            let changes = linked.recorder.changes();
            expected.iter().all(|c| changes.contains(c))
        });
        std::thread::sleep(Duration::from_millis(600));
        let after: Vec<VaultChange> = linked.recorder.changes()[count_before..].to_vec();
        assert!(
            !after.iter().any(
                |c| matches!(c, VaultChange::Modified { path, .. } if path.0 == "届いた/n0.md")
            ),
            "内容の変わらない n0.md は届かない：{after:?}"
        );

        let args = SaveNoteArgs {
            path: p("届いた/n1.md"),
            text: "タブの編集".into(),
            bom: false,
            expected: Some(base),
        };
        let op = linked.watchers.begin(&linked.vault, &[p("届いた/n1.md")]);
        let outcome = save_note_watched(&linked.vault, &args, op, &linked.indexes).unwrap();
        assert!(
            matches!(outcome, SaveOutcome::Conflict { .. }),
            "{outcome:?}"
        );
        linked.consistent("O2 の作成の写し");
    }

    /// 初めの索引の作成が終わる前（作成は走査の時点の内容を読み終え、まだ当てはめて
    /// いない）にノートをタブで開いて編集し、変更の通知（同じ指紋・違う指紋）が届く。届いた順と指紋、索引・ディスク、
    /// 保存の競合の判定を照合する。タブ（画面）の動き（同じ指紋なら読み込み直さない・違えば競合として尋ねる）は
    /// 画面の保存の管理のテストが受け持つ。ここでは画面が受け取る通知と、保存の応答（Rust 側の範囲）を確かめる
    #[test]
    fn editing_while_the_initial_index_is_built() {
        let sb = Sandbox::new();
        sb.write("open.md", "#v1");
        sb.write("other.md", "#other");
        let indexes = Indexes::default();
        let recorder = Recorder::default();
        let sink: Box<dyn EventSink> = Box::new(IndexedSink::new(
            Box::new(recorder.clone()),
            indexes.clone(),
        ));
        let vault = sb.vault(900_000 + COUNTER.fetch_add(1, Ordering::SeqCst) as u64);
        let session =
            WatchSession::start_with(Arc::clone(&vault), sink, Options::default()).unwrap();
        let entries = vault.scan().unwrap().entries;
        session.prepare(&entries);
        let watchers = Watchers::default();
        indexes.begin(Arc::clone(&vault));
        watchers.switch(Some(session), &entries);
        let linked = Linked::assemble(sb, vault, watchers, indexes, recorder, entries.clone());
        let (sb, vault) = (&linked.sb, &linked.vault);
        // 初めの索引の作成：走査の時点の内容を読んだが、まだ終えていない（止めている）
        let built = build(vault, &entries);
        let built_read = vec![(p("open.md"), fingerprint_of(sb, "open.md"))];
        assert_eq!(
            linked.indexes.read(vault, Index::tags),
            Err(IpcError::IndexNotReady)
        );

        // タブで開く（read_note の指紋が保存の基準）。編集は画面の中だけ（未保存）
        let base = read_note_in(vault, &p("open.md")).unwrap().fingerprint;
        let tab_text = "#v1 #編集中";

        // 1. 同じ指紋の通知：内容も大きさも更新日時も変わらない書き込み。写しの SHA-256 は未計算なので、監視は
        //    指紋を求めて `modified` を送る（安全側）。指紋はタブの基準と同じ（画面は読み込み直さない）
        rewrite_keeping_time(sb, "open.md", "#v1");
        eventually("同じ指紋の通知が届く", || {
            linked
                .recorder
                .changes()
                .contains(&modified("open.md", base.clone()))
        });
        // 2. 違う指紋の通知：ほかの PC の版が同期で届いた
        sb.write("open.md", "#v2");
        let external = fingerprint_of(sb, "open.md");
        assert_ne!(external, base);
        eventually("違う指紋の通知が届く", || {
            linked
                .recorder
                .changes()
                .contains(&modified("open.md", external.clone()))
        });
        let order: Vec<Fingerprint> = linked
            .recorder
            .changes()
            .into_iter()
            .filter_map(|c| match c {
                VaultChange::Modified {
                    path, fingerprint, ..
                } if path.0 == "open.md" => Some(fingerprint),
                _ => None,
            })
            .collect();
        assert_eq!(order, [base.clone(), external.clone()], "届いた順と指紋");
        assert_eq!(
            linked.indexes.read(vault, Index::tags),
            Err(IpcError::IndexNotReady),
            "作成中は索引を使えない（通知は画面へ届く）"
        );

        // 3. タブの保存（基準は開いたときの指紋）：ディスクが違うので競合。書かない
        let args = SaveNoteArgs {
            path: p("open.md"),
            text: tab_text.into(),
            bom: false,
            expected: Some(base.clone()),
        };
        let op = linked.watchers.begin(vault, &[p("open.md")]);
        let outcome = save_note_watched(vault, &args, op, &linked.indexes).unwrap();
        assert_eq!(
            outcome,
            SaveOutcome::Conflict {
                disk: external.clone()
            }
        );
        assert_eq!(std::fs::read_to_string(sb.path("open.md")).unwrap(), "#v2");

        // 4. 作成を終える。作成が読んだ古い指紋は監視の写しに採られず（通知で照合済み）、作成中に届いた変更を
        //    当てはめた索引はディスクの内容（タブの未保存の編集ではない）になる
        linked.watchers.fill(vault, built_read);
        let (tx, rx) = mpsc::channel();
        let read = linked
            .indexes
            .finish_with(vault, built, HashSet::new(), &ReadySink(tx));
        linked.watchers.fill(vault, read);
        rx.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(linked.tags(), ["other", "v2"]);
        linked.consistent("作成を終えた後");

        // 5. 画面が「自分の内容で上書き」を選ぶ（基準をディスクの指紋にして保存し直す）：保存でき、索引も保存した
        //    内容になる。この後の外部の書き換えは、同じ大きさ・更新日時でも見つかる
        let saved = linked.save("open.md", tab_text, Some(external));
        assert_eq!(linked.tags(), ["other", "v1", "編集中"]);
        rewrite_keeping_time(sb, "open.md", "#v1 #外部書");
        let sneaky = fingerprint_of(sb, "open.md");
        assert_ne!(sneaky, saved);
        eventually(
            "保存の後の、大きさ・更新日時を保った書き換えが届く",
            || {
                linked
                    .recorder
                    .changes()
                    .contains(&modified("open.md", sneaky.clone()))
            },
        );
        linked.consistent("保存の後の外部の書き換え");
    }
}
