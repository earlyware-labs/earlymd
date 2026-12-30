//! Vault の監視（A4、設計書 8.5）のテスト。
//!
//! ファイルはすべてテスト用の一時フォルダ（`%TEMP%\earlymd-a4-test-*`）の中に作り、終わったら消す。
//!
//! - **処理役のテスト**：処理役（`Worker`）をスレッドなしで作り、知らせと時刻（`handle`・`tick`）を
//!   テストが与えて動かす。集約の境界・再走査の順序・走査中の通知・走査の失敗・書き換え中の保留を、
//!   実時間やマシンの速さによらず確かめる。走査の途中の出来事は差し込み口（`scan_hook`）で起こす。
//! - **実際の監視のテスト**（Windows だけ）：`ReadDirectoryChangesW` を使い、最後に一覧が一致することを見る。
//!
//! 画面のファイル一覧は、届いたイベントを当てはめた一覧（`Model`）で表し、実際の走査の結果と比べる
//! （完了条件「大量のファイルのコピーで通知があふれても、ファイル一覧が実際と一致する」）。

use super::*;
use crate::fs_ops::{create_note_in, create_note_watched, read_note_in, save_note_watched};
use crate::ipc::commands::{SaveNoteArgs, SaveOutcome};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU32, AtomicUsize};

// ───────────── 準備 ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// テスト用の一時フォルダ。中に `vault`（Vault）と `outside`（Vault の外）を作る。落とすと全体を消す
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
            "earlymd-a4-test-{}-{}-{nanos}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(base.join("vault")).unwrap();
        fs::create_dir_all(base.join("outside")).unwrap();
        Sandbox { base }
    }

    fn dir(&self) -> PathBuf {
        self.base.join("vault")
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.dir().join(rel)
    }

    /// Vault の中にファイルを書く（親フォルダも作る）
    fn write(&self, rel: &str, text: &str) {
        let path = self.path(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn vault(&self) -> Arc<Vault> {
        Arc::new(Vault::open(self.dir().to_str().unwrap()).unwrap())
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn vp(s: &str) -> VaultPath {
    VaultPath(s.into())
}

/// 届いたイベント
#[derive(Debug, Clone)]
enum Event {
    Changed(Vec<VaultChange>),
    Rescan(VaultRescanPayload),
}

/// 届いたイベントを、付いていた Vault の番号とともに記録する
#[derive(Clone, Default)]
struct Recorder(Arc<Mutex<Vec<(u64, Event)>>>);

impl EventSink for Recorder {
    fn changed(&self, payload: VaultChangedPayload) {
        lock(&self.0).push((payload.session, Event::Changed(payload.changes)));
    }

    fn rescan(&self, payload: VaultRescanPayload) {
        let session = match &payload {
            VaultRescanPayload::Started { session, .. }
            | VaultRescanPayload::Finished { session, .. } => *session,
        };
        lock(&self.0).push((session, Event::Rescan(payload)));
    }
}

/// 索引の更新（`IndexedSink`）の代わり：記録したうえで、作成・変更されたノートを読み、その指紋を返す
/// （製品では、索引が `created`・`modified` のノートを読み、その指紋で写しの未計算の SHA-256 が埋まる。O2）
struct IndexLike {
    recorder: Recorder,
    vault: Arc<Vault>,
}

impl EventSink for IndexLike {
    fn changed(&self, payload: VaultChangedPayload) {
        self.changed_and_read(payload);
    }

    fn rescan(&self, payload: VaultRescanPayload) {
        self.recorder.rescan(payload);
    }

    fn changed_and_read(&self, payload: VaultChangedPayload) -> Vec<(VaultPath, Fingerprint)> {
        let read = payload
            .changes
            .iter()
            .filter_map(|c| match c {
                VaultChange::Created {
                    path,
                    kind: EntryKind::Note,
                    ..
                }
                | VaultChange::Modified { path, .. } => read_note_in(&self.vault, path)
                    .ok()
                    .map(|n| (path.clone(), n.fingerprint)),
                _ => None,
            })
            .collect();
        self.recorder.changed(payload);
        read
    }
}

impl Recorder {
    /// 届いたイベントに付いていた Vault の番号（届いた順）
    fn sessions(&self) -> Vec<u64> {
        lock(&self.0).iter().map(|(s, _)| *s).collect()
    }

    /// 届いたイベント（`vault-changed` の日時は null にする。TS1 の前のテストは日時によらずに比べる）
    fn events(&self) -> Vec<Event> {
        self.timed_events()
            .into_iter()
            .map(|e| match e {
                Event::Changed(list) => {
                    Event::Changed(list.into_iter().map(VaultChange::without_times).collect())
                }
                other => other,
            })
            .collect()
    }

    /// 届いたイベント（日時つき。TS1）
    fn timed_events(&self) -> Vec<Event> {
        lock(&self.0).iter().map(|(_, e)| e.clone()).collect()
    }

    /// `vault-changed` の変更を届いた順に並べたもの（日時は null にする。日時は `timed_changes` で確かめる）
    fn changes(&self) -> Vec<VaultChange> {
        self.timed_changes()
            .into_iter()
            .map(VaultChange::without_times)
            .collect()
    }

    /// `vault-changed` の変更を届いた順に並べたもの（日時つき。TS1）
    fn timed_changes(&self) -> Vec<VaultChange> {
        self.timed_events()
            .into_iter()
            .filter_map(|e| match e {
                Event::Changed(list) => Some(list),
                Event::Rescan(_) => None,
            })
            .flatten()
            .collect()
    }

    fn count(&self) -> usize {
        lock(&self.0).len()
    }

    fn clear(&self) {
        lock(&self.0).clear();
    }

    fn finished(&self) -> usize {
        self.events()
            .iter()
            .filter(|e| matches!(e, Event::Rescan(VaultRescanPayload::Finished { .. })))
            .count()
    }

    /// 新しいイベントが `quiet` の間届かなくなるまで待つ（実際の監視のテスト用）
    fn settle(&self, quiet: Duration) {
        let mut last = self.count();
        let mut since = Instant::now();
        let limit = Instant::now() + Duration::from_secs(60);
        while Instant::now() < limit {
            std::thread::sleep(Duration::from_millis(50));
            let now = self.count();
            if now != last {
                last = now;
                since = Instant::now();
            } else if since.elapsed() >= quiet {
                return;
            }
        }
        panic!("イベントが止まらない");
    }
}

/// 条件が成り立つまで待つ（成り立てば true。実際の監視のテスト用）
fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) -> bool {
    let limit = Instant::now() + timeout;
    loop {
        if condition() {
            return true;
        }
        if Instant::now() >= limit {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 画面のファイル一覧（`open_vault` の一覧に、届いたイベントを当てはめたもの）
#[derive(Debug, Clone, PartialEq, Eq)]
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

    fn remove_tree(&mut self, path: &VaultPath) {
        let k = path.key();
        let prefix = format!("{k}/");
        self.0
            .retain(|key, _| *key != k && !key.starts_with(&prefix));
    }

    fn apply(&mut self, event: &Event) {
        match event {
            Event::Changed(list) => {
                for change in list {
                    match change {
                        VaultChange::Created { path, kind, .. } => {
                            self.0.insert(path.key(), (path.0.clone(), *kind));
                        }
                        VaultChange::Removed { path, .. } => self.remove_tree(path),
                        VaultChange::Renamed { from, to, .. } => {
                            let k = from.key();
                            let prefix = format!("{k}/");
                            let depth = from.0.split('/').count();
                            let moved: Vec<(String, EntryKind)> = self
                                .0
                                .iter()
                                .filter(|(key, _)| **key == k || key.starts_with(&prefix))
                                .map(|(_, (p, kind))| {
                                    let rest: Vec<&str> = p.split('/').skip(depth).collect();
                                    let new = if rest.is_empty() {
                                        to.0.clone()
                                    } else {
                                        format!("{}/{}", to.0, rest.join("/"))
                                    };
                                    (new, *kind)
                                })
                                .collect();
                            self.remove_tree(from);
                            for (p, kind) in moved {
                                self.0.insert(vp(&p).key(), (p, kind));
                            }
                        }
                        VaultChange::Modified { .. } => {}
                    }
                }
            }
            Event::Rescan(VaultRescanPayload::Finished { entries, .. }) => {
                *self = Model::new(entries)
            }
            Event::Rescan(VaultRescanPayload::Started { .. }) => {}
        }
    }

    /// 最初の一覧に、記録したイベントをすべて当てはめたもの
    fn replay(initial: &[FileEntry], recorder: &Recorder) -> Model {
        let mut model = Model::new(initial);
        for event in recorder.events() {
            model.apply(&event);
        }
        model
    }
}

/// 実際の Vault の一覧（A1 の走査）
fn actual(vault: &Vault) -> Model {
    Model::new(&vault.scan().unwrap().entries)
}

fn disk_fp(sb: &Sandbox, rel: &str) -> Fingerprint {
    disk_fingerprint(&sb.path(rel)).unwrap().unwrap()
}

fn has_created(changes: &[VaultChange], rel: &str, kind: EntryKind, origin: ChangeOrigin) -> bool {
    changes.iter().any(|c| {
        matches!(c, VaultChange::Created { path, kind: k, origin: o, .. }
            if path.0 == rel && *k == kind && *o == origin)
    })
}

/// 変更が触れているパス
fn paths_of(change: &VaultChange) -> Vec<String> {
    match change {
        VaultChange::Created { path, .. }
        | VaultChange::Modified { path, .. }
        | VaultChange::Removed { path, .. } => vec![path.0.clone()],
        VaultChange::Renamed { from, to, .. } => vec![from.0.clone(), to.0.clone()],
    }
}

fn change(action: Action, rel: &str) -> Raw {
    Raw::Changes(vec![RawChange {
        action,
        rel: rel.into(),
    }])
}

const LONG: Duration = Duration::from_secs(30);

/// これから書き換える（`WatchSession::begin` と同じ。`shared` の印を付け、終わりを `tx` へ送る操作を返す）
fn begin_op(shared: &Shared, tx: &Sender<Msg>, paths: &[&str]) -> Operation {
    let keys: Vec<String> = paths.iter().map(|p| key(p)).collect();
    let mut busy = lock(&shared.busy);
    for k in &keys {
        *busy.entry(k.clone()).or_default() += 1;
    }
    Operation {
        tx: Some(tx.clone()),
        keys,
        finished: false,
        notify: None,
    }
}

// ───────────── 処理役をテストが動かす ─────────────

/// テストが知らせと時刻を与えて動かす処理役
struct Driven {
    worker: Worker,
    /// 処理役の受け口へ送る（読み取り・操作の結果の代わり）
    tx: Sender<Msg>,
    recorder: Recorder,
    vault: Arc<Vault>,
    /// テストの時刻の起点
    t0: Instant,
}

impl Driven {
    /// 写しを受け取る前の処理役（Vault の番号は 42）
    fn new(sb: &Sandbox) -> Driven {
        let mut vault = Vault::open(sb.dir().to_str().unwrap()).unwrap();
        vault.set_session_for_test(42);
        let vault = Arc::new(vault);
        let recorder = Recorder::default();
        let (tx, rx) = mpsc::channel();
        let worker = Worker::new(
            Arc::clone(&vault),
            Arc::new(IndexLike {
                recorder: recorder.clone(),
                vault: Arc::clone(&vault),
            }),
            Arc::new(Shared::default()),
            rx,
        );
        Driven {
            worker,
            tx,
            recorder,
            vault,
            t0: Instant::now(),
        }
    }

    /// 今の Vault の走査の結果から作った写しを受け取り、索引の作成がノートの指紋を埋めた後の処理役
    /// （開いた後の普段の状態。O2 より前の、写しが初めから指紋を持っていた状態と同じ）
    fn installed(sb: &Sandbox) -> Driven {
        let mut d = Driven::unfilled(sb);
        let read = d.note_fingerprints();
        assert!(d.worker.handle(Msg::Fill(read), d.t0));
        d
    }

    /// 写しを受け取った直後（ノートの SHA-256 が未計算。索引の作成が終わる前）の処理役
    fn unfilled(sb: &Sandbox) -> Driven {
        let mut d = Driven::new(sb);
        let snapshot = snapshot_of(&d.vault, &d.vault.scan().unwrap().entries);
        d.worker.handle(Msg::Install(snapshot), d.t0);
        d
    }

    /// 今のディスクのノートの指紋（索引の作成が読むものと同じ）
    fn note_fingerprints(&self) -> Vec<(VaultPath, Fingerprint)> {
        self.vault
            .scan()
            .unwrap()
            .entries
            .into_iter()
            .filter(|e| e.kind == EntryKind::Note)
            .map(|e| {
                let fp = read_note_in(&self.vault, &e.path).unwrap().fingerprint;
                (e.path, fp)
            })
            .collect()
    }

    /// 写しのそのパスの指紋（未計算なら None）
    fn snapshot_fp(&self, rel: &str) -> Option<Fingerprint> {
        self.worker
            .snapshot
            .get(&key(rel))
            .unwrap()
            .fingerprint
            .clone()
    }

    fn at(&self, ms: u64) -> Instant {
        self.t0 + Duration::from_millis(ms)
    }

    /// 時刻 `ms` に知らせを 1 つ渡す
    fn send(&mut self, raw: Raw, ms: u64) {
        let now = self.at(ms);
        assert!(self.worker.handle(Msg::Raw(raw), now));
    }

    /// 受け口に届いている知らせ（操作の結果など）を時刻 `ms` にすべて処理する
    fn pump(&mut self, ms: u64) {
        let now = self.at(ms);
        while let Some(msg) = self
            .worker
            .backlog
            .pop_front()
            .or_else(|| self.worker.rx.try_recv().ok())
        {
            assert!(self.worker.handle(msg, now));
        }
    }

    /// 時刻を `ms` に進める（その時刻までの処理をする）
    fn tick(&mut self, ms: u64) {
        let now = self.at(ms);
        self.worker.tick(now);
    }

    /// これから書き換える（`WatchSession::begin` と同じ）
    fn begin(&self, paths: &[&str]) -> Operation {
        begin_op(&self.worker.shared, &self.tx, paths)
    }

    /// 照合の `at` の場所で、`rel` を読む直前に、一度だけ `action` を行う（処理役のスレッドで。[`Gap`]）。
    /// 行ったかを返す
    fn gap_once(
        &self,
        at: Gap,
        rel: &str,
        action: impl FnOnce() + Send + 'static,
    ) -> Arc<AtomicBool> {
        let fired = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&fired);
        let want = key(rel);
        let mut action = Some(action);
        *lock(&self.worker.shared.gap_hook) = Some(Box::new(move |gap, path| {
            if gap == at && key(path) == want {
                if let Some(action) = action.take() {
                    action();
                    flag.store(true, Ordering::SeqCst);
                }
            }
        }));
        fired
    }

    /// アプリの名前変更を、コマンドと同じ順（書き換え中の印を付け、ファイルを動かし、変更を知らせる）で行う手順。
    /// 製品の名前変更（`rename_planned`）と同じく、移動した後のノートの指紋を照合の基準として渡す
    fn app_rename(&self, sb: &Sandbox, from: &str, to: &str) -> impl FnOnce() + Send + 'static {
        let shared = Arc::clone(&self.worker.shared);
        let tx = self.tx.clone();
        let (src, dst) = (sb.path(from), sb.path(to));
        let (from, to) = (vp(from), vp(to));
        move || {
            let op = begin_op(&shared, &tx, &[&from.0, &to.0]);
            fs::rename(src, &dst).unwrap();
            let written = disk_fingerprint(&dst).unwrap().unwrap();
            op.app_changes(
                vec![VaultChange::Renamed {
                    from,
                    to: to.clone(),
                    kind: EntryKind::Note,
                    origin: ChangeOrigin::App,
                }],
                vec![(to, written)],
            );
        }
    }

    fn rescanning(&self) -> bool {
        self.worker.shared.rescanning.load(Ordering::SeqCst)
    }
}

// ───────────── 記録の解釈 ─────────────

/// `FILE_NOTIFY_INFORMATION` の並びを解釈する（区切りを `/` に、不正な名前・未知の種類は飛ばす）
#[test]
fn parse_notify_reads_records() {
    fn record(action: u32, name: &[u16], last: bool) -> Vec<u8> {
        let mut bytes = Vec::new();
        let name_bytes: Vec<u8> = name.iter().flat_map(|u| u.to_ne_bytes()).collect();
        let len = 12 + name_bytes.len();
        let padded = len.div_ceil(4) * 4;
        let next = if last { 0 } else { padded as u32 };
        bytes.extend(next.to_ne_bytes());
        bytes.extend(action.to_ne_bytes());
        bytes.extend((name_bytes.len() as u32).to_ne_bytes());
        bytes.extend(name_bytes);
        bytes.resize(padded, 0);
        bytes
    }
    let utf16 = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
    let mut bytes = record(4, &utf16(r"フォルダ\古い.md"), false);
    bytes.extend(record(5, &utf16(r"フォルダ\新しい.md"), false));
    bytes.extend(record(99, &utf16("unknown.md"), false));
    bytes.extend(record(1, &[0xD800], false)); // 対になっていないサロゲート
    bytes.extend(record(2, &utf16("消えた.md"), true));
    assert_eq!(
        parse_notify(&bytes),
        vec![
            RawChange {
                action: Action::RenamedOld,
                rel: "フォルダ/古い.md".into()
            },
            RawChange {
                action: Action::RenamedNew,
                rel: "フォルダ/新しい.md".into()
            },
            RawChange {
                action: Action::Removed,
                rel: "消えた.md".into()
            },
        ]
    );
    // 途中で切れていても止まる
    assert_eq!(parse_notify(&bytes[..10]), vec![]);
}

/// 失敗が続いたときの待ち時間は倍にしていき、上限で止まる
#[test]
fn backoff_doubles_up_to_the_limit() {
    let base = Duration::from_secs(1);
    assert_eq!(backoff(base, 1), Duration::from_secs(1));
    assert_eq!(backoff(base, 2), Duration::from_secs(2));
    assert_eq!(backoff(base, 3), Duration::from_secs(4));
    assert_eq!(backoff(base, 10), MAX_BACKOFF);
    assert_eq!(backoff(base, u32::MAX), MAX_BACKOFF);
}

// ───────────── 処理役（時刻をテストが与える） ─────────────

/// 通知は最初の記録から 200 ミリ秒まとめてから処理する（境界をテストの時刻で確かめる）
#[test]
fn notifications_are_batched_for_200ms() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    sb.write("a.md", "a");
    sb.write("b.md", "b");
    sb.write("c.md", "c");
    d.send(change(Action::Added, "a.md"), 0);
    d.send(change(Action::Modified, "a.md"), 50);
    d.send(change(Action::Added, "b.md"), 150);
    d.tick(199);
    assert_eq!(d.recorder.count(), 0, "200 ミリ秒たつまで送らない");
    d.tick(200);
    let events = d.recorder.events();
    assert_eq!(events.len(), 1, "{events:?}");
    let changes = d.recorder.changes();
    assert_eq!(changes.len(), 2, "{changes:?}");
    assert!(has_created(
        &changes,
        "a.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));
    assert!(has_created(
        &changes,
        "b.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));

    // 次の記録からまた 200 ミリ秒
    d.send(change(Action::Added, "c.md"), 300);
    d.tick(499);
    assert_eq!(d.recorder.count(), 1);
    d.tick(500);
    assert_eq!(d.recorder.count(), 2);
    assert!(has_created(
        &d.recorder.changes(),
        "c.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));
}

/// あふれたら Vault 全体を走査し直し、指紋で照合した差分を送ってから finished を送る。エラーでも同じ
#[test]
fn overflow_rescans_and_reports_differences() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    sb.write("b.md", "b");
    sb.write("same.md", "same");
    sb.write("dir/c.md", "c");
    sb.write("dir/deep/d.md", "d");
    let mut d = Driven::installed(&sb);

    // 監視の記録を受け取らないまま、ディスクを変える
    fs::remove_file(sb.path("a.md")).unwrap();
    sb.write("b.md", "b を書き換えた");
    sb.write("new.md", "new");
    fs::remove_dir_all(sb.path("dir")).unwrap();
    sb.write("e/f.md", "f");
    d.send(Raw::Overflow, 0);
    d.tick(199);
    assert_eq!(d.recorder.count(), 0);
    d.tick(200);

    let events = d.recorder.events();
    assert_eq!(events.len(), 3, "{events:?}");
    assert!(matches!(
        &events[0],
        Event::Rescan(VaultRescanPayload::Started {
            reason: RescanReason::Overflow,
            ..
        })
    ));
    let Event::Changed(changes) = &events[1] else {
        panic!("差分が finished より前に届く: {events:?}");
    };
    let Event::Rescan(VaultRescanPayload::Finished { entries, .. }) = &events[2] else {
        panic!("{events:?}");
    };
    let ext = ChangeOrigin::External;
    assert!(changes.contains(&VaultChange::Removed {
        path: vp("a.md"),
        kind: EntryKind::Note,
        origin: ext
    }));
    // フォルダごと消えたものは、フォルダ 1 件にまとめる
    assert!(changes.contains(&VaultChange::Removed {
        path: vp("dir"),
        kind: EntryKind::Folder,
        origin: ext
    }));
    assert!(!changes
        .iter()
        .any(|c| paths_of(c).iter().any(|p| p.starts_with("dir/"))));
    assert!(changes.contains(&VaultChange::Modified {
        path: vp("b.md"),
        fingerprint: disk_fp(&sb, "b.md"),
        origin: ext,
        created: None,
    }));
    assert!(has_created(changes, "new.md", EntryKind::Note, ext));
    // 親を先に送る
    let e = changes.iter().position(|c| paths_of(c) == ["e"]).unwrap();
    let f = changes
        .iter()
        .position(|c| paths_of(c) == ["e/f.md"])
        .unwrap();
    assert!(e < f);
    // 変わっていないものは送らない
    assert!(!changes.iter().any(|c| paths_of(c) == ["same.md"]));
    assert_eq!(changes.len(), 6, "{changes:?}");
    assert_eq!(Model::new(entries), actual(&d.vault));
    assert!(!d.rescanning());

    // 監視のエラーでも走査し直す（変わっていなければ差分は無い）
    d.recorder.clear();
    d.send(Raw::Error("壊れた".into()), 1000);
    d.tick(1200);
    let events = d.recorder.events();
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(matches!(
        &events[0],
        Event::Rescan(VaultRescanPayload::Started {
            reason: RescanReason::WatcherError { message },
            ..
        }) if message == "壊れた"
    ));
    assert!(matches!(
        &events[1],
        Event::Rescan(VaultRescanPayload::Finished { .. })
    ));
}

/// 写しを受け取る前に届いた記録は、受け取った後に当てはめる（初回の走査中の通知）
#[test]
fn records_before_install_are_applied_after_the_scan() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::new(&sb);
    let entries = d.vault.scan().unwrap().entries;
    let snapshot = snapshot_of(&d.vault, &entries);
    // 走査の後、写しを渡す前に変わった
    sb.write("late.md", "late");
    fs::remove_file(sb.path("a.md")).unwrap();
    d.send(change(Action::Added, "late.md"), 0);
    d.send(change(Action::Removed, "a.md"), 10);
    d.tick(1000);
    assert_eq!(d.recorder.count(), 0, "写しを受け取る前は送らない");

    assert!(d.worker.handle(Msg::Install(snapshot), d.at(1100)));
    d.tick(1100);
    let changes = d.recorder.changes();
    let ext = ChangeOrigin::External;
    assert!(has_created(&changes, "late.md", EntryKind::Note, ext));
    assert!(changes.contains(&VaultChange::Removed {
        path: vp("a.md"),
        kind: EntryKind::Note,
        origin: ext
    }));
    assert_eq!(Model::replay(&entries, &d.recorder), actual(&d.vault));
}

/// 書き換え中のパスの記録は、書き換えが終わるまで保留し、記録した指紋と同じなら送らない
#[test]
fn records_for_paths_being_written_wait_for_the_operation() {
    let sb = Sandbox::new();
    sb.write("n.md", "old");
    let mut d = Driven::installed(&sb);

    let op = d.begin(&["n.md"]);
    sb.write("n.md", "自分が書いた");
    d.send(change(Action::Modified, "n.md"), 0);
    d.tick(200);
    d.tick(400);
    assert_eq!(d.recorder.count(), 0, "書き換え中は保留する");
    op.saved(&vp("n.md"), &disk_fp(&sb, "n.md"));
    d.pump(500);
    d.tick(700);
    assert_eq!(d.recorder.count(), 0, "記録した指紋と同じなら送らない");

    // 失敗した（落とした）操作は保留を解くだけ。外部の変更は送る
    let op = d.begin(&["n.md"]);
    sb.write("n.md", "外部が書いた内容");
    d.send(change(Action::Modified, "n.md"), 1000);
    d.tick(1200);
    assert_eq!(d.recorder.count(), 0);
    drop(op);
    d.pump(1300);
    d.tick(1500);
    assert_eq!(
        d.recorder.changes(),
        vec![VaultChange::Modified {
            path: vp("n.md"),
            fingerprint: disk_fp(&sb, "n.md"),
            origin: ChangeOrigin::External,
            created: None,
        }]
    );
}

// ───────────── 再走査・指紋・Vault の切り替え・除外の端のケース ─────────────

/// 再走査中に記録が届いた既存のフォルダは、後当てで配下全体を照合し直す
/// （あふれで子の追加・削除の記録を失い、親の記録だけが走査中に届いた場合）
#[test]
fn rescan_replays_the_whole_subtree_of_a_touched_folder() {
    let sb = Sandbox::new();
    sb.write("dir/old.md", "old");
    sb.write("dir/gone.md", "gone");
    let mut d = Driven::installed(&sb);
    sb.write("dir/lost.md", "new"); // この追加の記録はあふれで失われた
    fs::remove_file(sb.path("dir/gone.md")).unwrap(); // この削除の記録も失われた
                                                      // 走査の途中で、親フォルダの記録だけが届く
    let tx = d.tx.clone();
    d.worker.scan_hook = Some(Box::new(move || {
        let _ = tx.send(Msg::Raw(change(Action::Modified, "dir")));
        false
    }));
    d.send(Raw::Overflow, 0);
    d.tick(200);

    assert!(d.worker.snapshot.contains_key("dir/lost.md"));
    assert!(!d.worker.snapshot.contains_key("dir/gone.md"));
    let events = d.recorder.events();
    let Some(Event::Rescan(VaultRescanPayload::Finished { entries, .. })) = events.last() else {
        panic!("{events:?}");
    };
    // 後当ての差分は finished より前に送り、finished の一覧は実際と一致する
    let changes = d.recorder.changes();
    let ext = ChangeOrigin::External;
    assert!(has_created(&changes, "dir/lost.md", EntryKind::Note, ext));
    assert!(changes.contains(&VaultChange::Removed {
        path: vp("dir/gone.md"),
        kind: EntryKind::Note,
        origin: ext
    }));
    assert_eq!(Model::new(entries), actual(&d.vault));
    assert!(!d.rescanning());
}

/// 更新日時と大きさが同じでも、指紋（SHA-256）が違えば外部の変更として送る
/// （自分の保存の後と、開いた時点のノートの両方。再走査でも同じ）
#[test]
fn same_size_and_time_but_different_content_is_reported() {
    /// 同じ大きさで書き換え、更新日時を元に戻す
    fn sneaky_write(sb: &Sandbox, rel: &str, text: &str) {
        let before = disk_fp(sb, rel);
        let time = fs::metadata(sb.path(rel)).unwrap().modified().unwrap();
        sb.write(rel, text);
        fs::OpenOptions::new()
            .write(true)
            .open(sb.path(rel))
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(time))
            .unwrap();
        let after = disk_fp(sb, rel);
        assert_eq!(
            (after.modified.clone(), after.size),
            (before.modified, before.size)
        );
        assert_ne!(after.sha256, before.sha256);
    }

    let sb = Sandbox::new();
    sb.write("own.md", "self");
    sb.write("open.md", "aaaa");
    let mut d = Driven::installed(&sb);
    // 自分の保存として指紋を記録した後
    d.worker
        .record_fingerprint(&vp("own.md"), disk_fp(&sb, "own.md"), &mut Out::default());
    sneaky_write(&sb, "own.md", "evil");
    // 開いた時点からあるノート
    sneaky_write(&sb, "open.md", "bbbb");
    d.send(change(Action::Modified, "own.md"), 0);
    d.send(change(Action::Modified, "open.md"), 0);
    d.tick(200);
    let changes = d.recorder.changes();
    for rel in ["own.md", "open.md"] {
        assert!(
            changes.contains(&VaultChange::Modified {
                path: vp(rel),
                fingerprint: disk_fp(&sb, rel),
                origin: ChangeOrigin::External,
                created: None,
            }),
            "{rel}: {changes:?}"
        );
    }

    // 再走査でも指紋で照合する
    d.recorder.clear();
    sneaky_write(&sb, "open.md", "cccc");
    d.send(Raw::Overflow, 1000);
    d.tick(1200);
    assert!(d.recorder.changes().contains(&VaultChange::Modified {
        path: vp("open.md"),
        fingerprint: disk_fp(&sb, "open.md"),
        origin: ChangeOrigin::External,
        created: None,
    }));
}

/// 切り替えの前に取り出した Vault の操作は、切り替えた後の監視に知らせない
/// （同じ Recorder を共有していても、前の Vault の結果は届かない）
#[test]
fn operations_on_a_previous_vault_never_reach_the_new_watcher() {
    let old = Sandbox::new();
    let new = Sandbox::new();
    let recorder = Recorder::default();
    let watchers = Watchers::default();

    let old_vault = old.vault();
    let old_session =
        WatchSession::start_detached(Arc::clone(&old_vault), Box::new(recorder.clone())).unwrap();
    watchers.switch(Some(old_session), &old_vault.scan().unwrap().entries);
    // コマンドが前の Vault を取り出し、操作を始めた（その後に切り替わる）
    let early = watchers.begin(&old_vault, &[vp("early.md")]);
    assert!(early.is_some());

    let new_vault = new.vault();
    let new_session =
        WatchSession::start_detached(Arc::clone(&new_vault), Box::new(recorder.clone())).unwrap();
    watchers.switch(Some(new_session), &new_vault.scan().unwrap().entries);

    // 切り替えた後に始めようとした前の Vault の操作は、監視に知らせない
    let late = watchers.begin(&old_vault, &[vp("n.md")]);
    assert!(late.is_none());
    create_note_watched(&old_vault, &vp("n.md"), late).unwrap();
    // 切り替えの前に始めた操作の結果は、止めた前の監視にしか行かない
    create_note_watched(&old_vault, &vp("early.md"), early).unwrap();
    // 新しい Vault の操作は届く
    let probe = watchers.begin(&new_vault, &[vp("probe.md")]);
    assert!(probe.is_some());
    create_note_watched(&new_vault, &vp("probe.md"), probe).unwrap();
    assert!(wait_until(LONG, || recorder.count() == 1));
    std::thread::sleep(BATCH * 2);
    assert_eq!(
        recorder.changes(),
        vec![VaultChange::Created {
            path: vp("probe.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
            created: None,
            modified: None,
        }]
    );
}

/// 作成の直後（操作の結果を処理する前）に外部が書き換えたら、`modified`（external）を送る。
/// アプリによる名前変更の後の外部の書き換えも同じ
#[test]
fn external_write_right_after_an_app_change_is_reported() {
    let sb = Sandbox::new();
    sb.write("m.md", "m");
    let mut d = Driven::installed(&sb);

    // create_note：作った時点の指紋を結果に持つ
    let op = d.begin(&["n.md"]);
    create_note_watched(&d.vault, &vp("n"), Some(op)).unwrap();
    sb.write("n.md", "external content"); // 結果を処理する前に外部が書き換えた
    d.send(change(Action::Modified, "n.md"), 0);
    d.pump(10);
    d.tick(200);
    let changes = d.recorder.changes();
    assert_eq!(
        changes,
        vec![
            VaultChange::Created {
                path: vp("n.md"),
                kind: EntryKind::Note,
                origin: ChangeOrigin::App,
                created: None,
                modified: None,
            },
            VaultChange::Modified {
                path: vp("n.md"),
                fingerprint: disk_fp(&sb, "n.md"),
                origin: ChangeOrigin::External,
                created: None,
            }
        ],
        "{changes:?}"
    );

    // 書いた時点の指紋を渡さない作成も、取りこぼさない側に倒す
    d.recorder.clear();
    create_note_in(&d.vault, &vp("o.md")).unwrap();
    sb.write("o.md", "external");
    d.worker.finish(
        vec![],
        Applied::App(
            vec![VaultChange::Created {
                path: vp("o.md"),
                kind: EntryKind::Note,
                origin: ChangeOrigin::App,
                created: None,
                modified: None,
            }],
            vec![],
        ),
    );
    d.send(change(Action::Modified, "o.md"), 1000);
    d.tick(1200);
    assert!(d
        .recorder
        .changes()
        .iter()
        .any(|c| matches!(c, VaultChange::Modified { path, .. } if path.0 == "o.md")));

    // 名前変更：移す前の内容の基準を持っていき、外部の書き換えを見つける
    d.recorder.clear();
    let op = d.begin(&["m.md", "moved.md"]);
    fs::rename(sb.path("m.md"), sb.path("moved.md")).unwrap();
    sb.write("moved.md", "外部が書き換えた");
    op.app_changes(
        vec![VaultChange::Renamed {
            from: vp("m.md"),
            to: vp("moved.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
        }],
        vec![],
    );
    d.send(change(Action::Modified, "moved.md"), 2000);
    d.pump(2010);
    d.tick(2200);
    let changes = d.recorder.changes();
    assert!(changes.contains(&VaultChange::Renamed {
        from: vp("m.md"),
        to: vp("moved.md"),
        kind: EntryKind::Note,
        origin: ChangeOrigin::App
    }));
    assert!(changes.contains(&VaultChange::Modified {
        path: vp("moved.md"),
        fingerprint: disk_fp(&sb, "moved.md"),
        origin: ChangeOrigin::External,
        created: None,
    }));
}

/// 走査の途中に届いた削除・内容の変更は、finished より前に送る。finished の一覧は実際と一致する
#[test]
fn changes_during_the_rescan_are_sent_before_finished() {
    let sb = Sandbox::new();
    sb.write("gone.md", "gone");
    sb.write("mod.md", "before");
    let mut d = Driven::installed(&sb);
    let tx = d.tx.clone();
    let gone = sb.path("gone.md");
    let modified = sb.path("mod.md");
    // 走査が終わった直後（照合の前）に外部が変え、その記録が届く
    d.worker.scan_hook = Some(Box::new(move || {
        fs::remove_file(&gone).unwrap();
        fs::write(&modified, "after the scan").unwrap();
        let _ = tx.send(Msg::Raw(Raw::Changes(vec![
            RawChange {
                action: Action::Removed,
                rel: "gone.md".into(),
            },
            RawChange {
                action: Action::Modified,
                rel: "mod.md".into(),
            },
        ])));
        false
    }));
    d.send(Raw::Overflow, 0);
    d.tick(200);

    let events = d.recorder.events();
    let finished = events
        .iter()
        .position(|e| matches!(e, Event::Rescan(VaultRescanPayload::Finished { .. })))
        .unwrap_or_else(|| panic!("{events:?}"));
    let before: Vec<VaultChange> = events[..finished]
        .iter()
        .filter_map(|e| match e {
            Event::Changed(list) => Some(list.clone()),
            Event::Rescan(_) => None,
        })
        .flatten()
        .collect();
    let ext = ChangeOrigin::External;
    assert!(before.contains(&VaultChange::Removed {
        path: vp("gone.md"),
        kind: EntryKind::Note,
        origin: ext
    }));
    assert!(before.contains(&VaultChange::Modified {
        path: vp("mod.md"),
        fingerprint: disk_fp(&sb, "mod.md"),
        origin: ext,
        created: None,
    }));
    let Event::Rescan(VaultRescanPayload::Finished { entries, .. }) = &events[finished] else {
        unreachable!()
    };
    assert_eq!(Model::new(entries), actual(&d.vault));

    // 受け口に残った記録を後で処理しても、何も増えない（同じ変更を二度送らない）
    let count = d.recorder.count();
    d.pump(300);
    d.tick(500);
    assert_eq!(d.recorder.count(), count, "{:?}", d.recorder.events());
}

/// 走査に失敗したら finished を送らず再走査中のまま、待ち時間の後に走査し直す
#[test]
fn failed_rescan_is_retried_without_finishing() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    let failures = Arc::new(AtomicU32::new(2));
    let left = Arc::clone(&failures);
    d.worker.scan_hook = Some(Box::new(move || {
        left.try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_ok()
    }));
    sb.write("b.md", "b");
    d.send(Raw::Overflow, 0);
    d.tick(200); // 1 回目の失敗：1 秒待つ
    assert_eq!(d.recorder.count(), 1, "started だけ");
    assert!(d.rescanning());
    d.tick(1199);
    assert_eq!(d.recorder.finished(), 0);
    d.tick(1200); // 2 回目の失敗：2 秒待つ
    assert_eq!(d.recorder.finished(), 0);
    assert!(d.rescanning());
    // 待っている間に届いた記録で早く走査し直さない
    d.send(change(Action::Added, "b.md"), 1500);
    d.tick(1700);
    assert_eq!(d.recorder.finished(), 0);
    d.tick(3200); // 成功
    assert_eq!(d.recorder.finished(), 1);
    assert!(!d.rescanning());
    assert!(has_created(
        &d.recorder.changes(),
        "b.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));
    let started = d
        .recorder
        .events()
        .iter()
        .filter(|e| matches!(e, Event::Rescan(VaultRescanPayload::Started { .. })))
        .count();
    assert_eq!(started, 1, "やり直しで started を重ねない");
}

/// 書き換え中の操作で保留したものが片付くまで finished を送らない
#[test]
fn rescan_waits_for_pending_operations_before_finishing() {
    let sb = Sandbox::new();
    sb.write("n.md", "old");
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["n.md"]);
    sb.write("n.md", "自分の保存");
    d.send(Raw::Overflow, 0);
    d.tick(200);
    assert!(d.rescanning());
    assert_eq!(d.recorder.finished(), 0, "保存の結果を待つ");
    d.tick(400);
    assert_eq!(d.recorder.finished(), 0);
    op.saved(&vp("n.md"), &disk_fp(&sb, "n.md"));
    d.pump(450);
    d.tick(650);
    assert_eq!(d.recorder.finished(), 1);
    assert!(!d.rescanning());
    assert!(
        d.recorder.changes().is_empty(),
        "自分の保存は送らない: {:?}",
        d.recorder.events()
    );
}

/// アプリのコマンドが知らせた変更にも除外の規則を当てる（写しにも通知にも入れない）
#[test]
fn app_changes_follow_the_exclusion_rules() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    create_note_in(&d.vault, &vp(".hidden.md")).unwrap();
    fs::create_dir_all(sb.path(".private")).unwrap();
    create_note_in(&d.vault, &vp(".private/n.md")).unwrap();
    let app = ChangeOrigin::App;
    d.worker.finish(
        vec![],
        Applied::App(
            vec![
                VaultChange::Created {
                    path: vp(".hidden.md"),
                    kind: EntryKind::Note,
                    origin: app,
                    created: None,
                    modified: None,
                },
                VaultChange::Created {
                    path: vp(".private/n.md"),
                    kind: EntryKind::Note,
                    origin: app,
                    created: None,
                    modified: None,
                },
            ],
            vec![],
        ),
    );
    assert!(d.recorder.changes().is_empty(), "{:?}", d.recorder.events());
    assert!(d.worker.snapshot.is_empty());

    // 除外する名前との間の名前変更は、作成・削除として送る
    fs::rename(sb.path(".hidden.md"), sb.path("shown.md")).unwrap();
    d.worker.finish(
        vec![],
        Applied::App(
            vec![VaultChange::Renamed {
                from: vp(".hidden.md"),
                to: vp("shown.md"),
                kind: EntryKind::Note,
                origin: app,
            }],
            vec![],
        ),
    );
    assert!(d.worker.snapshot.contains_key("shown.md"));
    fs::rename(sb.path("shown.md"), sb.path(".again.md")).unwrap();
    d.worker.finish(
        vec![],
        Applied::App(
            vec![VaultChange::Renamed {
                from: vp("shown.md"),
                to: vp(".again.md"),
                kind: EntryKind::Note,
                origin: app,
            }],
            vec![],
        ),
    );
    assert_eq!(
        d.recorder.changes(),
        vec![
            VaultChange::Created {
                path: vp("shown.md"),
                kind: EntryKind::Note,
                origin: app,
                created: None,
                modified: None,
            },
            VaultChange::Removed {
                path: vp("shown.md"),
                kind: EntryKind::Note,
                origin: app
            }
        ]
    );
    assert!(d.worker.snapshot.is_empty());
}

/// 処理役の側：読めないファイルは調べ直しの上限を超えても、ゆっくり調べ直し続ける
#[cfg(windows)]
#[test]
fn unreadable_files_keep_being_rechecked() {
    use std::io::{Seek, Write};
    use std::os::windows::fs::OpenOptionsExt;

    let sb = Sandbox::new();
    sb.write("locked.md", "old");
    let mut d = Driven::installed(&sb);
    // 共有なしで開いて、指紋を求められないようにする。書き換えはこのハンドルから行う
    let mut locked = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(sb.path("locked.md"))
        .unwrap();
    locked.seek(std::io::SeekFrom::Start(0)).unwrap();
    locked.write_all(b"new content").unwrap();
    d.send(change(Action::Modified, "locked.md"), 0);
    let mut ms = 0;
    for _ in 0..=MAX_RETRIES + 1 {
        ms += 200;
        d.tick(ms);
    }
    assert!(d.recorder.changes().is_empty());
    assert!(d.worker.stale.contains_key("locked.md"));
    drop(locked);
    // ゆっくり調べ直す時刻（実時間から決まるので、その時刻まで進める）
    let later = d.worker.stale_at.unwrap().duration_since(d.t0).as_millis() as u64;
    d.tick(later);
    d.tick(later + 200);
    assert!(d.recorder.changes().contains(&VaultChange::Modified {
        path: vp("locked.md"),
        fingerprint: disk_fp(&sb, "locked.md"),
        origin: ChangeOrigin::External,
        created: None,
    }));
    assert!(d.worker.stale.is_empty());
}

// ───────────── Vault の番号（IPC 契約 1.1） ─────────────

/// 監視が送るすべてのイベント（vault-changed・vault-rescan の started・finished）に Vault の番号が付く
#[test]
fn every_event_carries_the_vault_session() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    sb.write("b.md", "b");
    d.send(change(Action::Added, "b.md"), 0);
    d.tick(200);
    sb.write("c.md", "c");
    d.send(Raw::Overflow, 300);
    d.tick(500);
    // アプリのコマンドによる変更も
    let op = d.begin(&["made.md"]);
    create_note_watched(&d.vault, &vp("made"), Some(op)).unwrap();
    d.pump(600);
    let events = d.recorder.events();
    assert!(matches!(events[0], Event::Changed(_)));
    assert!(matches!(
        events[1],
        Event::Rescan(VaultRescanPayload::Started { .. })
    ));
    assert!(matches!(events[2], Event::Changed(_)));
    assert!(matches!(
        events[3],
        Event::Rescan(VaultRescanPayload::Finished { .. })
    ));
    assert!(matches!(events[4], Event::Changed(_)));
    assert_eq!(d.recorder.sessions(), vec![42; 5], "{events:?}");
}

/// open_vault と同じ順で開き直すと、新しい Vault の番号が振られた後（監視の切り替えの前）に前の監視が
/// 送るイベントは前の番号のまま。切り替えた後は新しい番号のイベントだけが届き、戻り値の番号と一致する
#[cfg(windows)]
#[test]
fn old_watcher_keeps_its_session_after_a_new_vault_is_opened() {
    let first = Sandbox::new();
    let second = Sandbox::new();
    let recorder = Recorder::default();
    let current = crate::vault::CurrentVault::default();
    let watchers = Watchers::default();
    let open = |sb: &Sandbox| {
        crate::vault::open_and_scan_with(
            sb.dir().to_str().unwrap(),
            Some(Box::new(recorder.clone())),
        )
        .unwrap()
    };

    let result1 = crate::vault::install_watched(open(&first), &current, &watchers);
    let s1 = result1.vault.session;
    assert_eq!(current.get().unwrap().info().session, s1);
    first.write("one.md", "1");
    assert!(wait_until(LONG, || recorder.count() == 1));

    // 2 つ目を開いた（番号を振り、監視を始めた）が、まだ切り替えていない：前の監視は前の番号で送る
    let opened2 = open(&second);
    first.write("two.md", "2");
    assert!(wait_until(LONG, || has_created(
        &recorder.changes(),
        "two.md",
        EntryKind::Note,
        ChangeOrigin::External
    )));
    let result2 = crate::vault::install_watched(opened2, &current, &watchers);
    let s2 = result2.vault.session;
    assert!(s2 > s1);
    assert_eq!(current.get().unwrap().info().session, s2);
    assert_eq!(recorder.sessions(), vec![s1, s1]);

    // 切り替えた後：前の Vault の変更は届かず、新しい Vault の変更は新しい番号で届く
    first.write("three.md", "3");
    second.write("four.md", "4");
    assert!(wait_until(LONG, || has_created(
        &recorder.changes(),
        "four.md",
        EntryKind::Note,
        ChangeOrigin::External
    )));
    std::thread::sleep(BATCH * 3);
    assert_eq!(recorder.sessions(), vec![s1, s1, s2]);
    assert!(!has_created(
        &recorder.changes(),
        "three.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));

    // 新しい Vault のアプリの変更も新しい番号
    let vault2 = current.get().unwrap();
    let op = watchers.begin(&vault2, &[vp("made.md")]);
    create_note_watched(&vault2, &vp("made"), op).unwrap();
    assert!(wait_until(LONG, || recorder.count() == 4));
    assert_eq!(recorder.sessions(), vec![s1, s1, s2, s2]);
}

// ───────────── 実際の監視（Windows） ─────────────

/// 監視つきで開く（`open_vault` と同じ順：監視を始めてから走査し、走査の結果を監視に渡す）
#[cfg(windows)]
fn open_watched(
    sb: &Sandbox,
    options: Options,
) -> (Arc<Vault>, Watchers, Recorder, Vec<FileEntry>) {
    let vault = sb.vault();
    let recorder = Recorder::default();
    let session =
        WatchSession::start_with(Arc::clone(&vault), Box::new(recorder.clone()), options).unwrap();
    let entries = vault.scan().unwrap().entries;
    session.prepare(&entries);
    let watchers = Watchers::default();
    watchers.switch(Some(session), &entries);
    (vault, watchers, recorder, entries)
}

/// 監視が落ち着くまで待つ：イベントが 1 秒届かず、かつ再走査中でない（再走査は違いが無ければ何も送らずに長く
/// かかることがあるので、イベントが止まっただけでは終わったと言えない）
#[cfg(windows)]
fn settle_idle(watchers: &Watchers, recorder: &Recorder) {
    let limit = Instant::now() + Duration::from_secs(120);
    loop {
        recorder.settle(Duration::from_millis(1000));
        if !watchers.is_rescanning() {
            return;
        }
        let left = limit.saturating_duration_since(Instant::now());
        assert!(
            wait_until(left, || !watchers.is_rescanning()),
            "再走査が終わらない"
        );
    }
}

/// 外部の作成・変更・名前変更・移動・削除を、vault-changed（external）で送る
#[cfg(windows)]
#[test]
fn reports_external_changes() {
    let sb = Sandbox::new();
    sb.write("keep.md", "keep");
    sb.write("old.md", "old");
    sb.write("folder/inner.md", "inner");
    let (vault, _watchers, recorder, entries) = open_watched(&sb, Options::default());
    let ext = ChangeOrigin::External;

    sb.write("new.md", "new");
    assert!(wait_until(LONG, || has_created(
        &recorder.changes(),
        "new.md",
        EntryKind::Note,
        ext
    )));

    sb.write("keep.md", "keep を書き換えた");
    assert!(wait_until(LONG, || recorder.changes().iter().any(
        |c| matches!(
            c,
            VaultChange::Modified { path, fingerprint, origin: ChangeOrigin::External, .. }
                if path.0 == "keep.md" && *fingerprint == disk_fp(&sb, "keep.md")
        )
    )));

    fs::rename(sb.path("old.md"), sb.path("renamed.md")).unwrap();
    let renamed = VaultChange::Renamed {
        from: vp("old.md"),
        to: vp("renamed.md"),
        kind: EntryKind::Note,
        origin: ext,
    };
    assert!(wait_until(LONG, || recorder.changes().contains(&renamed)));

    // 大文字・小文字だけの名前変更は綴りを変える
    fs::rename(sb.path("renamed.md"), sb.path("Renamed.md")).unwrap();
    assert!(wait_until(LONG, || recorder.changes().iter().any(
        |c| matches!(
            c,
            VaultChange::Renamed { from, to, .. } if from.0 == "renamed.md" && to.0 == "Renamed.md"
        )
    )));

    fs::rename(sb.path("folder"), sb.path("folder2")).unwrap();
    let moved = VaultChange::Renamed {
        from: vp("folder"),
        to: vp("folder2"),
        kind: EntryKind::Folder,
        origin: ext,
    };
    assert!(wait_until(LONG, || recorder.changes().contains(&moved)));

    // Vault の外から中身ごと移されたフォルダ（記録はフォルダの追加だけ）は、配下も送る
    let outside = sb.base.join("outside/copied");
    fs::create_dir_all(outside.join("sub")).unwrap();
    fs::write(outside.join("one.md"), "1").unwrap();
    fs::write(outside.join("sub/two.png"), "2").unwrap();
    fs::rename(&outside, sb.path("copied")).unwrap();
    assert!(wait_until(LONG, || {
        let changes = recorder.changes();
        has_created(&changes, "copied", EntryKind::Folder, ext)
            && has_created(&changes, "copied/one.md", EntryKind::Note, ext)
            && has_created(&changes, "copied/sub", EntryKind::Folder, ext)
            && has_created(&changes, "copied/sub/two.png", EntryKind::File, ext)
    }));

    fs::remove_dir_all(sb.path("folder2")).unwrap();
    let gone = VaultChange::Removed {
        path: vp("folder2"),
        kind: EntryKind::Folder,
        origin: ext,
    };
    assert!(wait_until(LONG, || recorder.changes().contains(&gone)));

    recorder.settle(Duration::from_millis(600));
    let changes = recorder.changes();
    assert!(changes.iter().all(|c| matches!(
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
    // フォルダの削除は 1 件（配下は個別に送らない）
    assert!(!changes.iter().any(|c| matches!(
        c,
        VaultChange::Removed { path, .. } if path.0.starts_with("folder2/")
    )));
    assert_eq!(Model::replay(&entries, &recorder), actual(&vault));
}

/// `.` で始まる名前（`.obsidian`・`.git`・一時ファイル・バックアップ）の変更は送らない
#[cfg(windows)]
#[test]
fn excluded_names_are_not_reported() {
    let sb = Sandbox::new();
    let (vault, _watchers, recorder, entries) = open_watched(&sb, Options::default());
    sb.write(".hidden.md", "x");
    sb.write(".obsidian/app.json", "{}");
    sb.write(".git/HEAD", "ref");
    sb.write(".trash/x.md", "x");
    sb.write("sub/.n.md.0123456789abcdef.tmp", "tmp");
    sb.write("sub/.n.md.0123456789abcdef.bak", "bak");
    fs::rename(
        sb.path("sub/.n.md.0123456789abcdef.bak"),
        sb.path(".trash/moved.bak"),
    )
    .unwrap();
    sb.write("visible.md", "v");
    assert!(wait_until(LONG, || has_created(
        &recorder.changes(),
        "visible.md",
        EntryKind::Note,
        ChangeOrigin::External
    )));
    recorder.settle(Duration::from_millis(600));
    for change in recorder.changes() {
        for path in paths_of(&change) {
            assert!(!is_excluded_rel(&path), "{change:?}");
        }
    }
    assert_eq!(Model::replay(&entries, &recorder), actual(&vault));
}

/// 自分の保存（save_note）は送らない。保存の後の外部の変更は送る。作成は app で 1 回だけ送る
#[cfg(windows)]
#[test]
fn own_saves_are_not_reported() {
    let sb = Sandbox::new();
    sb.write("note.md", "v0");
    let recorder = Recorder::default();
    let opened = crate::vault::open_and_scan_with(
        sb.dir().to_str().unwrap(),
        Some(Box::new(recorder.clone())),
    )
    .unwrap();
    let current = crate::vault::CurrentVault::default();
    let watchers = Watchers::default();
    let result = crate::vault::install_watched(opened, &current, &watchers);
    let vault = current.get().unwrap();

    let mut fp = read_note_in(&vault, &vp("note.md")).unwrap().fingerprint;
    for i in 1..=5 {
        let args = SaveNoteArgs {
            path: vp("note.md"),
            text: format!("v{i} {}", "x".repeat(i * 10)),
            bom: false,
            expected: Some(fp.clone()),
        };
        let op = watchers.begin(&vault, &[vp("note.md")]);
        assert!(op.is_some());
        match save_note_watched(&vault, &args, op, &crate::index::Indexes::default()).unwrap() {
            SaveOutcome::Saved { fingerprint, .. } => fp = fingerprint,
            other => panic!("{other:?}"),
        }
    }
    // 新しいファイルとして保存（expected: null）も送らない
    let args = SaveNoteArgs {
        path: vp("別名.md"),
        text: "copy".into(),
        bom: true,
        expected: None,
    };
    let op = watchers.begin(&vault, &[vp("別名.md")]);
    assert!(matches!(
        save_note_watched(&vault, &args, op, &crate::index::Indexes::default()).unwrap(),
        SaveOutcome::Saved { .. }
    ));
    recorder.settle(Duration::from_millis(800));
    assert_eq!(recorder.events().len(), 0, "{:?}", recorder.events());

    // 外部の変更は送る
    sb.write("note.md", "外部で書き換えた");
    assert!(wait_until(LONG, || recorder.changes()
        == vec![VaultChange::Modified {
            path: vp("note.md"),
            fingerprint: disk_fp(&sb, "note.md"),
            origin: ChangeOrigin::External,
            created: None,
        }]));

    // 作成は app で 1 回だけ（監視から external で重ねて送らない）
    recorder.clear();
    let op = watchers.begin(&vault, &[vp("made.md")]);
    let made = create_note_watched(&vault, &vp("made"), op).unwrap();
    assert_eq!(made.0, "made.md");
    recorder.settle(Duration::from_millis(800));
    assert_eq!(
        recorder.changes(),
        vec![VaultChange::Created {
            path: vp("made.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
            created: None,
            modified: None,
        }]
    );

    // ファイル一覧は、保存で作ったノート（画面は save_note の戻り値で知る）を除いて一致する
    let mut model = Model::new(&result.entries);
    for event in recorder.events() {
        model.apply(&event);
    }
    model
        .0
        .insert(vp("別名.md").key(), ("別名.md".into(), EntryKind::Note));
    model
        .0
        .insert(vp("made.md").key(), ("made.md".into(), EntryKind::Note));
    assert_eq!(model, actual(&vault));
}

/// 監視を止めたら（別の Vault を開いた・閉じた）、以降のイベントは届かない
#[cfg(windows)]
#[test]
fn stopped_watcher_sends_nothing() {
    let first = Sandbox::new();
    let second = Sandbox::new();
    let (_vault, watchers, recorder, _entries) = open_watched(&first, Options::default());
    first.write("a.md", "a");
    assert!(wait_until(LONG, || recorder.count() == 1));

    // 別の Vault の監視に切り替える
    let vault2 = second.vault();
    let recorder2 = Recorder::default();
    let session2 = WatchSession::start(Arc::clone(&vault2), Box::new(recorder2.clone())).unwrap();
    watchers.switch(Some(session2), &vault2.scan().unwrap().entries);
    first.write("b.md", "b");
    second.write("c.md", "c");
    assert!(wait_until(LONG, || has_created(
        &recorder2.changes(),
        "c.md",
        EntryKind::Note,
        ChangeOrigin::External
    )));
    std::thread::sleep(BATCH * 3);
    assert_eq!(recorder.count(), 1, "前の Vault のイベントは届かない");

    // 閉じる
    watchers.switch(None, &[]);
    assert!(watchers.begin(&vault2, &[vp("x.md")]).is_none());
    second.write("d.md", "d");
    std::thread::sleep(BATCH * 3);
    assert_eq!(recorder2.changes().len(), 1);
}

/// 読み取りを始められない・出し直せないときは、開き直して走査し直し、その後の変更も届く
#[cfg(windows)]
#[test]
fn reading_restarts_after_failures() {
    let sb = Sandbox::new();
    let failures = Arc::new(AtomicU32::new(3));
    let options = Options {
        restart_delay: Duration::from_millis(20),
        fail_issues: Some(Arc::clone(&failures)),
        ..Options::default()
    };
    // 最初の読み取りから 3 回続けて失敗する（監視を始められない状態から始まる）
    let (vault, watchers, recorder, entries) = open_watched(&sb, options);
    sb.write("during.md", "監視が止まっている間に作った");
    let restarted = |recorder: &Recorder| {
        recorder
            .events()
            .iter()
            .filter(|e| {
                matches!(e, Event::Rescan(VaultRescanPayload::Started {
                    reason: RescanReason::WatcherError { message },
                    ..
                }) if message == "監視を再開した")
            })
            .count()
    };
    assert!(wait_until(LONG, || restarted(&recorder) >= 1
        && !watchers.is_rescanning()
        && Model::replay(&entries, &recorder) == actual(&vault)));

    // 動いている途中で、読み取りを出し直せなくなる（「続けられない」と「再開した」は同じ集約に入りうるので、
    // 理由の文言は問わず、エラーによる再走査が終わることを見る）
    let errors = |recorder: &Recorder| {
        recorder
            .events()
            .iter()
            .filter(|e| {
                matches!(
                    e,
                    Event::Rescan(VaultRescanPayload::Started {
                        reason: RescanReason::WatcherError { .. },
                        ..
                    })
                )
            })
            .count()
    };
    let before = errors(&recorder);
    failures.store(1, Ordering::SeqCst);
    sb.write("trigger.md", "これの記録を受け取った後の出し直しが失敗する");
    assert!(wait_until(LONG, || errors(&recorder) > before
        && failures.load(Ordering::SeqCst) == 0
        && !watchers.is_rescanning()));
    // 開き直すまで（20 ミリ秒から）待ってから、監視が届くことを確かめる
    std::thread::sleep(Duration::from_millis(500));
    assert!(wait_until(LONG, || !watchers.is_rescanning()));
    sb.write("after.md", "再開した後に作った");
    assert!(wait_until(LONG, || has_created(
        &recorder.changes(),
        "after.md",
        EntryKind::Note,
        ChangeOrigin::External
    )));
    recorder.settle(Duration::from_millis(600));
    assert_eq!(Model::replay(&entries, &recorder), actual(&vault));
}

/// 完了条件：大量のファイルのコピーで通知があふれても、ファイル一覧が実際と一致する（統合テスト）。
///
/// 監視のバッファを小さくし、1 回読むごとに待たせて、あふれやすくする（あふれの処理そのものは、上の
/// 処理役のテストで時刻を与えて確かめている）。コピーと同時に、開いた時点からあるファイルの書き換え・削除・
/// フォルダの名前変更も行い、最後に一覧と内容（最後の `modified` の指紋）が実際と一致することだけを見る
#[cfg(windows)]
#[test]
fn mass_copy_keeps_the_file_list_in_sync() {
    let sb = Sandbox::new();
    for i in 0..100 {
        sb.write(&format!("base/n{i:03}.md"), &format!("base {i}"));
    }
    sb.write("tree/keep.md", "keep");
    // コピー元（Vault の外）
    let source = sb.base.join("outside/source");
    for d in 0..10 {
        fs::create_dir_all(source.join(format!("d{d}"))).unwrap();
        for i in 0..150 {
            fs::write(
                source.join(format!("d{d}/copied-file-with-long-name-{i:04}.md")),
                format!("{d}-{i}"),
            )
            .unwrap();
        }
    }
    let options = Options {
        buffer_bytes: 1024,
        read_delay: Duration::from_millis(30),
        ..Options::default()
    };
    let (vault, watchers, recorder, entries) = open_watched(&sb, options);

    // 大量のコピー（エクスプローラーのコピーと同じく、1 つずつ作って書く）
    for d in 0..10 {
        let dest = sb.path(&format!("copied/d{d}"));
        fs::create_dir_all(&dest).unwrap();
        for item in fs::read_dir(source.join(format!("d{d}"))).unwrap() {
            let item = item.unwrap();
            fs::copy(item.path(), dest.join(item.file_name())).unwrap();
        }
        if d == 5 {
            // コピーの途中で、開いた時点からあるファイルを書き換え・削除し、フォルダの名前を変える
            for i in 0..50 {
                sb.write(
                    &format!("base/n{i:03}.md"),
                    &format!("updated {i} {}", "z".repeat(i)),
                );
            }
            for i in 50..80 {
                fs::remove_file(sb.path(&format!("base/n{i:03}.md"))).unwrap();
            }
            fs::rename(sb.path("tree"), sb.path("tree-renamed")).unwrap();
        }
    }

    let synced = wait_until(Duration::from_secs(120), || {
        !watchers.is_rescanning() && Model::replay(&entries, &recorder) == actual(&vault)
    });
    // 一覧が一致した後にも、読み取りが遅れて受け取ったあふれで再走査が始まることがあり、再走査は違いが無ければ
    // 何も送らずに 1 秒以上かかることがある（全ノートの指紋を求める）。イベントが止まったことだけでなく、
    // 再走査中でないことも確かめてから数える（2026-11-26、不安定だった原因）
    settle_idle(&watchers, &recorder);
    assert!(synced, "ファイル一覧が実際と一致しない");
    assert_eq!(Model::replay(&entries, &recorder), actual(&vault));
    assert_eq!(actual(&vault).0.len(), 1 + 70 + 1 + 1 + 1 + 10 + 1500);

    // 再走査があれば started と finished は対になる
    let started = recorder
        .events()
        .iter()
        .filter(|e| matches!(e, Event::Rescan(VaultRescanPayload::Started { .. })))
        .count();
    assert_eq!(started, recorder.finished());

    // 書き換えたファイルには、最後の内容の指紋の modified（external）が届いている
    for i in 0..50 {
        let rel = format!("base/n{i:03}.md");
        let last = recorder.changes().into_iter().rev().find_map(|c| match c {
            VaultChange::Modified {
                path, fingerprint, ..
            } if path.0 == rel => Some(fingerprint),
            _ => None,
        });
        assert_eq!(last, Some(disk_fp(&sb, &rel)), "{rel}");
    }
}

// ───────────── 読めないフォルダと、親子の整合の端のケース ─────────────

/// 走査の中の、`finished` より前に届いた変更
fn changes_before_finished(events: &[Event]) -> Vec<VaultChange> {
    let end = events
        .iter()
        .position(|e| matches!(e, Event::Rescan(VaultRescanPayload::Finished { .. })))
        .unwrap_or(events.len());
    events[..end]
        .iter()
        .filter_map(|e| match e {
            Event::Changed(list) => Some(list.clone()),
            Event::Rescan(_) => None,
        })
        .flatten()
        .collect()
}

/// 再走査で中身を読めなかったフォルダの既存のノートを消したことにせず、読めるようになったら
/// 新しい記録が無くても照合し直す。照合しきるまで finished を送らない
#[cfg(windows)]
#[test]
fn unreadable_subfolder_recovers_without_a_new_notification() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    let sb = Sandbox::new();
    sb.write("dir/keep.md", "keep");
    let mut d = Driven::installed(&sb);
    // フォルダを共有なしで開いて、中身を読めなくする
    let held = fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(sb.path("dir"))
        .unwrap();
    let scan = d.vault.scan().unwrap();
    assert!(scan.unreadable.contains(&vp("dir")), "{scan:?}");
    // 読めない間に中身が増えた（その記録はあふれで失われた）
    let added = {
        drop(held);
        sb.write("dir/added.md", "added");
        fs::OpenOptions::new()
            .access_mode(FILE_LIST_DIRECTORY)
            .share_mode(0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(sb.path("dir"))
            .unwrap()
    };
    d.send(Raw::Overflow, 0);
    let mut ms = 0;
    for _ in 0..=MAX_RETRIES + 2 {
        ms += 200;
        d.tick(ms);
    }
    let events = d.recorder.events();
    assert!(d.worker.snapshot.contains_key("dir/keep.md"));
    assert!(
        !d.recorder
            .changes()
            .iter()
            .any(|c| matches!(c, VaultChange::Removed { .. })),
        "読めないフォルダの中身を消したことにしない: {events:?}"
    );
    assert_eq!(
        d.recorder.finished(),
        0,
        "照合しきるまで finished を送らない"
    );
    assert!(d.rescanning());

    // 読めるようになった：新しい記録が無くても、ゆっくり調べ直す時刻に照合し直して終える
    drop(added);
    d.tick(60_000);
    d.tick(60_200);
    let events = d.recorder.events();
    assert_eq!(d.recorder.finished(), 1, "{events:?}");
    assert!(!d.rescanning());
    assert!(has_created(
        &changes_before_finished(&events),
        "dir/added.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));
    let Some(Event::Rescan(VaultRescanPayload::Finished { entries, .. })) = events.last() else {
        panic!("{events:?}");
    };
    assert_eq!(Model::new(entries), actual(&d.vault));
}

/// 配下の走査：追加されたフォルダの中に読めないフォルダがあっても、読めるようになったら取り込む
#[cfg(windows)]
#[test]
fn unreadable_folder_inside_an_added_folder_is_picked_up_later() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    sb.write("new/inner/n.md", "n");
    let held = fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(sb.path("new/inner"))
        .unwrap();
    d.send(change(Action::Added, "new"), 0);
    d.tick(200);
    assert!(d.worker.snapshot.contains_key("new/inner"));
    assert!(!d.worker.snapshot.contains_key("new/inner/n.md"));
    drop(held);
    d.tick(400);
    assert!(has_created(
        &d.recorder.changes(),
        "new/inner/n.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));
    assert_eq!(Model::replay(&[], &d.recorder), actual(&d.vault));
}

/// 再走査の一覧から親が消えていても、配下に書き換え中の子があれば親を消さずに後で照合する。
/// 子の保存の結果が届いた後も親は写しにあり、finished の一覧は実際と一致する（親子の整合）
#[test]
fn rescan_keeps_the_parent_of_a_busy_child() {
    let sb = Sandbox::new();
    sb.write("dir/n.md", "old");
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["dir/n.md"]);
    fs::remove_dir_all(sb.path("dir")).unwrap();
    let dir = sb.path("dir");
    let tx = d.tx.clone();
    let vault = Arc::clone(&d.vault);
    let mut pending = Some(op);
    // 走査（親が無い一覧）の直後に、親が作り直され、子が保存され、子の記録だけが届く
    d.worker.scan_hook = Some(Box::new(move || {
        fs::create_dir_all(&dir).unwrap();
        let outcome = save_note_watched(
            &vault,
            &SaveNoteArgs {
                path: vp("dir/n.md"),
                text: "saved".into(),
                bom: false,
                expected: None,
            },
            pending.take(),
            &crate::index::Indexes::default(),
        )
        .unwrap();
        assert!(matches!(outcome, SaveOutcome::Saved { .. }));
        tx.send(Msg::Raw(change(Action::Modified, "dir/n.md")))
            .unwrap();
        false
    }));
    d.send(Raw::Overflow, 0);
    d.tick(200);
    d.pump(250);
    d.tick(450);
    d.tick(650);

    assert!(d.worker.snapshot.contains_key("dir"));
    assert!(d.worker.snapshot.contains_key("dir/n.md"));
    let events = d.recorder.events();
    let Some(Event::Rescan(VaultRescanPayload::Finished { entries, .. })) = events.last() else {
        panic!("{events:?}");
    };
    assert_eq!(Model::new(entries), actual(&d.vault));
    assert!(d.worker.orphans().is_empty());
    // 画面の一覧（イベントを当てはめたもの）も親子がそろう
    let initial = vec![
        FileEntry {
            path: vp("dir"),
            kind: EntryKind::Folder,
            created: None,
            modified: None,
        },
        FileEntry {
            path: vp("dir/n.md"),
            kind: EntryKind::Note,
            created: None,
            modified: None,
        },
    ];
    assert_eq!(Model::replay(&initial, &d.recorder), actual(&d.vault));
}

/// 写しへの追加：親が写しから欠けた状態で子の保存の結果が届いたら、親を戻して送る
#[test]
fn saved_child_restores_its_missing_parent() {
    let sb = Sandbox::new();
    sb.write("dir/n.md", "old");
    let mut d = Driven::installed(&sb);
    // 写しから親子を消した状態（親の削除を送った後に親が作り直された）
    d.worker.remove_tree("dir");
    d.worker.finish(
        vec![],
        Applied::Saved(vp("dir/n.md"), disk_fp(&sb, "dir/n.md")),
    );
    assert!(d.worker.snapshot.contains_key("dir"));
    assert!(d.worker.snapshot.contains_key("dir/n.md"));
    assert!(d.worker.orphans().is_empty());
    assert!(has_created(
        &d.recorder.changes(),
        "dir",
        EntryKind::Folder,
        ChangeOrigin::External
    ));
}

/// 再走査で内容を照合できない（読めない）ノートがある間は、調べ直しの上限を超えても finished を
/// 送らず再走査中のまま。読めるようになったら `modified` を送ってから finished を送る
#[cfg(windows)]
#[test]
fn rescan_does_not_finish_before_a_locked_note_is_compared() {
    use std::io::{Seek, Write};
    use std::os::windows::fs::OpenOptionsExt;

    let sb = Sandbox::new();
    sb.write("locked.md", "old");
    let mut d = Driven::installed(&sb);
    let mut held = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(sb.path("locked.md"))
        .unwrap();
    held.seek(std::io::SeekFrom::Start(0)).unwrap();
    held.write_all(b"external change").unwrap();
    d.send(Raw::Overflow, 0);
    let mut ms = 0;
    for _ in 0..=MAX_RETRIES + 2 {
        ms += 200;
        d.tick(ms);
    }
    let premature = d.recorder.finished();
    let active = d.rescanning();
    drop(held);
    assert_eq!(premature, 0, "{:?}", d.recorder.events());
    assert!(active);

    d.tick(60_000);
    d.tick(60_200);
    let events = d.recorder.events();
    assert_eq!(d.recorder.finished(), 1, "{events:?}");
    assert!(!d.rescanning());
    assert!(
        changes_before_finished(&events).contains(&VaultChange::Modified {
            path: vp("locked.md"),
            fingerprint: disk_fp(&sb, "locked.md"),
            origin: ChangeOrigin::External,
            created: None,
        })
    );
}

// ───────────── 未解決のフォルダが後で変わるときの端のケース ─────────────

/// 読めないフォルダが調べ直しの上限を超えた後に、どう変わるか
#[cfg(windows)]
#[derive(Debug, Clone, Copy)]
enum AfterLimit {
    Deleted,
    Renamed,
    ReplacedByFile,
}

/// 調べ直しの上限を超えた（再走査の未解決になった）フォルダが、その後に削除・名前変更・
/// ファイルへの置き換えをされても、再走査は終わる。写しは実際と一致し、finished は 1 回だけ届き、
/// 再走査中でなくなる
#[cfg(windows)]
fn unreadable_folder_then(change_kind: AfterLimit) {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    let sb = Sandbox::new();
    sb.write("dir/keep.md", "keep");
    sb.write("dir/sub/deep.md", "deep");
    let mut d = Driven::installed(&sb);
    let held = fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(sb.path("dir"))
        .unwrap();
    d.send(Raw::Overflow, 0);
    let mut ms = 0;
    for _ in 0..=MAX_RETRIES + 1 {
        ms += 200;
        d.tick(ms);
    }
    assert_eq!(d.recorder.finished(), 0);
    assert!(d.rescanning());
    assert!(d.worker.stale.contains_key(&Worker::tree_key("dir")));
    drop(held);

    match change_kind {
        AfterLimit::Deleted => {
            fs::remove_dir_all(sb.path("dir")).unwrap();
            d.send(change(Action::Removed, "dir"), 10_000);
        }
        AfterLimit::Renamed => {
            fs::rename(sb.path("dir"), sb.path("moved")).unwrap();
            d.send(change(Action::RenamedOld, "dir"), 10_000);
            d.send(change(Action::RenamedNew, "moved"), 10_000);
        }
        AfterLimit::ReplacedByFile => {
            fs::remove_dir_all(sb.path("dir")).unwrap();
            sb.write("dir", "now a file");
            d.send(change(Action::Modified, "dir"), 10_000);
        }
    }
    d.tick(10_200);
    d.tick(60_000);
    d.tick(60_200);
    sb.write("later.md", "later");
    d.send(change(Action::Added, "later.md"), 70_000);
    d.tick(70_200);

    let state = format!(
        "{change_kind:?}: unresolved={:?} stale={:?} events={:?}",
        d.worker.rescan.as_ref().map(|r| &r.unresolved),
        d.worker.stale,
        d.recorder.events()
    );
    assert!(d.worker.snapshot.contains_key("later.md"), "{state}");
    assert_eq!(d.recorder.finished(), 1, "{state}");
    assert!(!d.rescanning(), "{state}");
    assert!(d.worker.stale.is_empty(), "{state}");
    let snapshot: Vec<FileEntry> = d
        .worker
        .snapshot
        .values()
        .map(|e| FileEntry {
            path: e.path.clone(),
            kind: e.kind,
            created: None,
            modified: None,
        })
        .collect();
    assert_eq!(Model::new(&snapshot), actual(&d.vault), "{state}");
    // 画面の一覧（イベントを当てはめたもの）も実際と一致する
    let initial = vec![
        FileEntry {
            path: vp("dir"),
            kind: EntryKind::Folder,
            created: None,
            modified: None,
        },
        FileEntry {
            path: vp("dir/keep.md"),
            kind: EntryKind::Note,
            created: None,
            modified: None,
        },
        FileEntry {
            path: vp("dir/sub"),
            kind: EntryKind::Folder,
            created: None,
            modified: None,
        },
        FileEntry {
            path: vp("dir/sub/deep.md"),
            kind: EntryKind::Note,
            created: None,
            modified: None,
        },
    ];
    assert_eq!(
        Model::replay(&initial, &d.recorder),
        actual(&d.vault),
        "{state}"
    );
}

#[cfg(windows)]
#[test]
fn unresolved_folder_that_is_deleted_lets_the_rescan_finish() {
    unreadable_folder_then(AfterLimit::Deleted);
}

#[cfg(windows)]
#[test]
fn unresolved_folder_that_is_renamed_lets_the_rescan_finish() {
    unreadable_folder_then(AfterLimit::Renamed);
}

#[cfg(windows)]
#[test]
fn unresolved_folder_replaced_by_a_file_lets_the_rescan_finish() {
    unreadable_folder_then(AfterLimit::ReplacedByFile);
}

/// 確かめられないときは解決しない：未解決のフォルダが無くなっても、書き換え中で確かめられない
/// 間は解決済みにせず finished を送らない。書き換えが終わって確かめられたら終える
#[cfg(windows)]
#[test]
fn unresolved_folder_is_not_settled_while_it_cannot_be_checked() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    let sb = Sandbox::new();
    sb.write("dir/keep.md", "keep");
    let mut d = Driven::installed(&sb);
    let held = fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(sb.path("dir"))
        .unwrap();
    d.send(Raw::Overflow, 0);
    let mut ms = 0;
    for _ in 0..=MAX_RETRIES + 1 {
        ms += 200;
        d.tick(ms);
    }
    drop(held);
    // フォルダを書き換え中（アプリの操作）の間に消える
    let op = d.begin(&["dir"]);
    fs::remove_dir_all(sb.path("dir")).unwrap();
    d.send(change(Action::Removed, "dir"), 10_000);
    d.tick(10_200);
    d.tick(60_000);
    d.tick(60_200);
    assert_eq!(d.recorder.finished(), 0, "{:?}", d.recorder.events());
    assert!(d.rescanning());
    drop(op);
    d.pump(61_000);
    d.tick(61_200);
    d.tick(61_400);
    assert_eq!(d.recorder.finished(), 1, "{:?}", d.recorder.events());
    assert!(!d.rescanning());
    assert!(!d.worker.snapshot.contains_key("dir"));
    assert!(!d.worker.snapshot.contains_key("dir/keep.md"));
}

// ───────────── 読めない子を持つフォルダの移動 ─────────────

/// 配下に読めない（上限を超えた）ノートがあるフォルダを移す・名前を変える
#[cfg(windows)]
fn move_with_locked_descendant(app: bool, case_only: bool) {
    use std::io::{Seek, Write};
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_DELETE;

    let open_locked = |path: PathBuf| {
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(FILE_SHARE_DELETE)
            .open(path)
            .unwrap()
    };
    let sb = Sandbox::new();
    sb.write("dir/sub/n.md", "old");
    let mut d = Driven::installed(&sb);
    let mut held = open_locked(sb.path("dir/sub/n.md"));
    held.seek(std::io::SeekFrom::Start(0)).unwrap();
    held.write_all(b"external change").unwrap();
    d.send(Raw::Overflow, 0);
    for i in 1..=MAX_RETRIES + 2 {
        d.tick(u64::from(i) * 200);
    }
    assert_eq!(d.recorder.finished(), 0);
    assert!(d.worker.stale.contains_key("dir/sub/n.md"));
    // 名前変更を当てはめる間は、ゆっくりの調べ直しを先の時刻にしておく
    d.worker.stale_at = Some(d.at(u64::from(MAX_RETRIES + 2) * 200) + STALE_INTERVAL);
    let dest = if case_only { "DIR" } else { "moved" };
    drop(held);
    fs::rename(sb.path("dir"), sb.path(dest)).unwrap();
    let held = open_locked(sb.path(&format!("{dest}/sub/n.md")));
    if app {
        assert!(d.worker.handle(
            Msg::Finish {
                keys: vec![],
                applied: Applied::App(
                    vec![VaultChange::Renamed {
                        from: vp("dir"),
                        to: vp(dest),
                        kind: EntryKind::Folder,
                        origin: ChangeOrigin::App,
                    }],
                    vec![],
                ),
            },
            d.at(5800),
        ));
    } else {
        d.send(change(Action::RenamedOld, "dir"), 5800);
        d.send(change(Action::RenamedNew, dest), 5800);
    }
    d.tick(6000);
    // 読めないものが残っていても、ほかの変更は処理する
    sb.write("healthy.md", "healthy");
    d.send(change(Action::Added, "healthy.md"), 6200);
    d.tick(6400);
    assert!(d.worker.snapshot.contains_key("healthy.md"));
    assert_eq!(
        d.recorder.finished(),
        0,
        "読めない子が残っている間は finished を送らない: {:?}",
        d.recorder.events()
    );
    assert!(d.rescanning());

    drop(held);
    d.tick(60_000);
    d.tick(60_200);
    let events = d.recorder.events();
    assert_eq!(d.recorder.finished(), 1, "{events:?}");
    assert!(!d.rescanning());
    let rel = format!("{dest}/sub/n.md");
    assert!(
        changes_before_finished(&events).contains(&VaultChange::Modified {
            path: vp(&rel),
            fingerprint: disk_fp(&sb, &rel),
            origin: ChangeOrigin::External,
            created: None,
        }),
        "{events:?}"
    );
    let snapshot: Vec<FileEntry> = d
        .worker
        .snapshot
        .values()
        .map(|e| FileEntry {
            path: e.path.clone(),
            kind: e.kind,
            created: None,
            modified: None,
        })
        .collect();
    assert_eq!(Model::new(&snapshot), actual(&d.vault));
}

/// アプリによる大文字・小文字だけの名前変更（移動元と移動先のキーが同じ）の後も、読めない子の
/// 未解決と調べ直しの回数を保ち、読めるまで finished を送らない。解除後の modified は finished より先に届く
#[cfg(windows)]
#[test]
fn app_case_only_rename_keeps_an_unreadable_descendant_pending() {
    move_with_locked_descendant(true, true);
}

/// 外部による大文字・小文字だけの名前変更でも同じ
#[cfg(windows)]
#[test]
fn external_case_only_rename_keeps_an_unreadable_descendant_pending() {
    move_with_locked_descendant(false, true);
}

/// 別の名前への移動（アプリ・外部）でも、読めない子の未解決は移動先に移る
#[cfg(windows)]
#[test]
fn move_keeps_an_unreadable_descendant_pending() {
    move_with_locked_descendant(true, false);
    move_with_locked_descendant(false, false);
}

/// アプリのフォルダ移動の後に、移動先の配下を照合する：移動の直前の外部の作成・削除（移動元のパスで届いた
/// 通知からは拾えない）を、`renamed`（app）の後に、移動先のパスで送る。内容の同じファイルは送らない。
/// 照合で内容を読むのは、移動したノート 1 件につき 1 回（重さの目安。添付は更新日時と大きさで比べる）
#[test]
fn app_folder_move_reconciles_the_destination() {
    let sb = Sandbox::new();
    sb.write("work/a.md", "a");
    sb.write("work/sub/b.md", "b");
    sb.write("work/gone.md", "gone");
    sb.write("work/pic.png", "picture");
    let mut d = Driven::installed(&sb);
    // 外部の作成・削除の通知が届いた（まだまとめている）ところで、アプリがフォルダを移動した
    sb.write("work/ext.md", "ext");
    sb.write("work/added/n.md", "n");
    fs::remove_file(sb.path("work/gone.md")).unwrap();
    d.send(change(Action::Added, "work/ext.md"), 0);
    d.send(change(Action::Added, "work/added"), 0);
    d.send(change(Action::Removed, "work/gone.md"), 0);
    fs::rename(sb.path("work"), sb.path("done")).unwrap();
    d.worker.fingerprint_reads = 0;
    let renamed = VaultChange::Renamed {
        from: vp("work"),
        to: vp("done"),
        kind: EntryKind::Folder,
        origin: ChangeOrigin::App,
    };
    assert!(d.worker.handle(
        Msg::Finish {
            keys: vec![],
            applied: Applied::App(vec![renamed.clone()], vec![]),
        },
        d.at(50),
    ));
    d.tick(200);
    d.tick(400);
    d.tick(600);
    let changes = d.recorder.changes();
    assert_eq!(changes.first(), Some(&renamed), "{changes:?}");
    let mut rest: Vec<String> = changes[1..].iter().map(|c| format!("{c:?}")).collect();
    rest.sort();
    let external = |c: VaultChange| format!("{c:?}");
    let mut expected = vec![
        external(VaultChange::Removed {
            path: vp("done/gone.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::External,
        }),
        external(VaultChange::Created {
            path: vp("done/ext.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::External,
            created: None,
            modified: None,
        }),
        external(VaultChange::Created {
            path: vp("done/added"),
            kind: EntryKind::Folder,
            origin: ChangeOrigin::External,
            created: None,
            modified: None,
        }),
        external(VaultChange::Created {
            path: vp("done/added/n.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::External,
            created: None,
            modified: None,
        }),
    ];
    expected.sort();
    assert_eq!(rest, expected);
    assert_eq!(
        d.worker.fingerprint_reads, 2,
        "移動したノート（a.md・sub/b.md）を 1 回ずつ読む"
    );
    // 写しは実際の一覧と同じ
    let mut model = Model::new(&[]);
    for entry in d.worker.snapshot.values() {
        model
            .0
            .insert(entry.path.key(), (entry.path.0.clone(), entry.kind));
    }
    assert_eq!(model, Model::new(&d.vault.scan().unwrap().entries));
    // もう一度照合しても何も送らない
    d.recorder.clear();
    d.tick(1000);
    assert_eq!(d.recorder.count(), 0);
}

// ───────────── O2：初めの写しは内容を読まない ─────────────

/// 同じ大きさで書き換え、更新日時を元に戻す（`same_size_and_time_but_different_content_is_reported` と同じ）。
/// `text` が元と同じなら、内容も更新日時・大きさも変わらない（通知だけが起きる）
fn rewrite_keeping_time(sb: &Sandbox, rel: &str, text: &str) {
    let time = fs::metadata(sb.path(rel)).unwrap().modified().unwrap();
    sb.write(rel, text);
    fs::OpenOptions::new()
        .write(true)
        .open(sb.path(rel))
        .unwrap()
        .set_times(fs::FileTimes::new().set_modified(time))
        .unwrap();
}

/// 初めの写しはノートの内容を読まない：ほかのプロセスが共有なしで開いていて読めないノートでも、
/// 更新日時と大きさだけで写しに入り、SHA-256 は未計算になる（O2 より前は読もうとして基準が空になった）
#[cfg(windows)]
#[test]
fn initial_snapshot_does_not_read_note_contents() {
    use std::os::windows::fs::OpenOptionsExt;

    let sb = Sandbox::new();
    sb.write("locked.md", "読めないノート");
    sb.write("plain.md", "ふつうのノート");
    sb.write("pic.png", "picture");
    let vault = sb.vault();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path("locked.md"))
        .unwrap();
    // 内容を読もうとすれば失敗する状態
    assert!(disk_fingerprint(&sb.path("locked.md")).is_err());

    let snapshot = snapshot_of(&vault, &vault.scan().unwrap().entries);
    drop(held);
    for rel in ["locked.md", "plain.md", "pic.png"] {
        let entry = snapshot.get(&key(rel)).unwrap();
        let meta = fs::metadata(sb.path(rel)).unwrap();
        assert_eq!(entry.meta, Some(meta_of(&meta)), "{rel}");
        assert_eq!(entry.fingerprint, None, "{rel}：SHA-256 は未計算");
    }

    // `open_vault` と同じ手順（監視の開始・走査・写しの作成）でも、読めないノートで止まらずに開ける
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path("locked.md"))
        .unwrap();
    let recorder = Recorder::default();
    let opened = crate::vault::open_and_scan_with(
        sb.dir().to_str().unwrap(),
        Some(Box::new(recorder.clone())),
    )
    .unwrap();
    let watchers = Watchers::default();
    let result =
        crate::vault::install_watched(opened, &crate::vault::CurrentVault::default(), &watchers);
    drop(held);
    assert_eq!(result.entries.len(), 3);
}

/// 未計算のノートに通知が来たら、大きさ・更新日時が同じでも（内容が同じでも）`modified` を送る（安全側）。
/// 一度求めた後は指紋で比べるので、変わっていなければ送らない
#[test]
fn uncomputed_note_is_reported_even_if_size_and_time_match() {
    let sb = Sandbox::new();
    sb.write("same.md", "same");
    sb.write("sneaky.md", "aaaa");
    sb.write("pic.png", "picture");
    let mut d = Driven::unfilled(&sb);
    assert_eq!(d.snapshot_fp("same.md"), None);

    // 内容・大きさ・更新日時が変わらない通知と、大きさ・更新日時を保った書き換え
    rewrite_keeping_time(&sb, "same.md", "same");
    rewrite_keeping_time(&sb, "sneaky.md", "bbbb");
    d.send(change(Action::Modified, "same.md"), 0);
    d.send(change(Action::Modified, "sneaky.md"), 0);
    d.send(change(Action::Modified, "pic.png"), 0);
    d.worker.fingerprint_reads = 0;
    d.tick(200);
    let changes = d.recorder.changes();
    for rel in ["same.md", "sneaky.md"] {
        assert!(
            changes.contains(&VaultChange::Modified {
                path: vp(rel),
                fingerprint: disk_fp(&sb, rel),
                origin: ChangeOrigin::External,
                created: None,
            }),
            "{rel}: {changes:?}"
        );
        assert_eq!(d.snapshot_fp(rel), Some(disk_fp(&sb, rel)), "{rel}");
    }
    // 添付は従来どおり更新日時・大きさで比べる（読まない・送らない）
    assert_eq!(changes.len(), 2, "{changes:?}");
    assert_eq!(d.worker.fingerprint_reads, 2);

    // 求めた後は、変わっていなければ送らない
    d.recorder.clear();
    rewrite_keeping_time(&sb, "same.md", "same");
    d.send(change(Action::Modified, "same.md"), 1000);
    d.tick(1200);
    assert_eq!(d.recorder.count(), 0, "{:?}", d.recorder.events());
}

/// 再走査（あふれ）でも、未計算のノートは指紋を求めて `modified` を送る。添付は送らない
#[test]
fn rescan_reports_uncomputed_notes() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    sb.write("dir/b.md", "b");
    sb.write("pic.png", "picture");
    let mut d = Driven::unfilled(&sb);
    d.send(Raw::Overflow, 0);
    d.tick(200);
    let changes = d.recorder.changes();
    let mut paths: Vec<String> = changes.iter().flat_map(paths_of).collect();
    paths.sort();
    assert_eq!(paths, ["a.md", "dir/b.md"], "{changes:?}");
    assert_eq!(d.recorder.finished(), 1);
    assert_eq!(d.snapshot_fp("a.md"), Some(disk_fp(&sb, "a.md")));
}

/// 索引の作成が読んだ指紋で、未計算の SHA-256 が埋まる。埋まった後は、変わっていないノートの通知を送らず、
/// 大きさ・更新日時を保った書き換えは見つける（O2 より前と同じ照合）
#[test]
fn index_fill_sets_the_hash() {
    let sb = Sandbox::new();
    sb.write("a.md", "aaaa");
    sb.write("b.md", "b");
    sb.write("pic.png", "picture");
    let mut d = Driven::unfilled(&sb);
    let read = d.note_fingerprints();
    let mut with_file = read.clone();
    // ノート以外の指紋は使わない（添付は更新日時・大きさで比べたまま）
    with_file.push((vp("pic.png"), disk_fp(&sb, "pic.png")));
    assert!(d.worker.handle(Msg::Fill(with_file), d.at(0)));
    assert_eq!(d.snapshot_fp("a.md"), Some(disk_fp(&sb, "a.md")));
    assert_eq!(d.snapshot_fp("b.md"), Some(disk_fp(&sb, "b.md")));
    assert_eq!(d.snapshot_fp("pic.png"), None);

    rewrite_keeping_time(&sb, "b.md", "b");
    rewrite_keeping_time(&sb, "a.md", "zzzz");
    d.send(change(Action::Modified, "b.md"), 0);
    d.send(change(Action::Modified, "a.md"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        vec![VaultChange::Modified {
            path: vp("a.md"),
            fingerprint: disk_fp(&sb, "a.md"),
            origin: ChangeOrigin::External,
            created: None,
        }]
    );

    // 求め済みの指紋は、後から届いた（古い）索引の指紋で上書きしない
    let current = d.snapshot_fp("a.md");
    assert!(d.worker.handle(Msg::Fill(read), d.at(300)));
    assert_eq!(d.snapshot_fp("a.md"), current);
}

/// 索引が読む前に変わったかもしれないノートは埋めない（未計算のまま、通知で `modified` を送る）：
/// 写しの更新日時・大きさと索引の指紋が違う／そのパスの通知がまとめている途中／書き換え中
#[test]
fn fill_is_skipped_when_the_note_may_have_changed() {
    let sb = Sandbox::new();
    sb.write("changed.md", "old");
    sb.write("notified.md", "n");
    sb.write("busy.md", "busy");
    sb.write("dir/under.md", "u");
    sb.write("ok.md", "ok");
    let mut d = Driven::unfilled(&sb);

    // 写しを作った後、索引が読む前に書き換えられた（大きさが変わる）
    sb.write("changed.md", "書き換えた内容");
    // 通知がまとめている途中（フォルダの通知は配下も含む）
    d.send(change(Action::Modified, "notified.md"), 0);
    d.send(change(Action::Modified, "dir"), 0);
    // 書き換え中
    let op = d.begin(&["busy.md"]);
    let read = d.note_fingerprints();
    assert!(d.worker.handle(Msg::Fill(read), d.at(10)));
    for rel in ["changed.md", "notified.md", "busy.md", "dir/under.md"] {
        assert_eq!(d.snapshot_fp(rel), None, "{rel}：未計算のまま");
    }
    assert_eq!(d.snapshot_fp("ok.md"), Some(disk_fp(&sb, "ok.md")));
    drop(op);

    // 変更の通知が来たら送る
    d.send(change(Action::Modified, "changed.md"), 50);
    d.pump(50);
    d.tick(200);
    let changes = d.recorder.changes();
    for rel in ["changed.md", "notified.md"] {
        assert!(
            changes.contains(&VaultChange::Modified {
                path: vp(rel),
                fingerprint: disk_fp(&sb, rel),
                origin: ChangeOrigin::External,
                created: None,
            }),
            "{rel}: {changes:?}"
        );
    }
}

/// あふれ・監視のエラーが処理待ち（まとめている途中・受信済みでまだ処理していない）に
/// ある間と、走査し直している間は、索引の指紋で埋めない。大きさ・更新日時を保ったまま本文が変わり、その個別の通知が
/// あふれで失われても、再走査が `modified`（新しい指紋）を送る（タブが古い本文のまま残らない）
#[test]
fn fill_is_skipped_while_an_overflow_or_error_is_pending() {
    #[derive(Debug, Clone, Copy)]
    enum Where {
        BatchOverflow,
        BatchError,
        QueuedOverflow,
        QueuedError,
        Rescanning,
    }
    for place in [
        Where::BatchOverflow,
        Where::BatchError,
        Where::QueuedOverflow,
        Where::QueuedError,
        Where::Rescanning,
    ] {
        let sb = Sandbox::new();
        sb.write("open.md", "old!");
        sb.write("other.md", "o");
        let mut d = Driven::unfilled(&sb);
        // タブが開いた本文（古い指紋）
        let opened = disk_fp(&sb, "open.md");
        // 同じ大きさ・同じ更新日時で本文が変わり、その個別の通知はあふれで失われた
        rewrite_keeping_time(&sb, "open.md", "new!");
        match place {
            Where::BatchOverflow => d.send(Raw::Overflow, 0),
            Where::BatchError => d.send(Raw::Error("監視を再開した".into()), 0),
            Where::QueuedOverflow => d.tx.send(Msg::Raw(Raw::Overflow)).unwrap(),
            Where::QueuedError => {
                d.tx.send(Msg::Raw(Raw::Error("監視のエラー".into())))
                    .unwrap()
            }
            Where::Rescanning => {
                d.worker.rescan = Some(Rescan {
                    scanned: false,
                    failures: 0,
                    retry_at: None,
                    unresolved: HashSet::new(),
                });
            }
        }
        // 索引の作成は新しい本文を読んだ
        let read = d.note_fingerprints();
        assert!(d.worker.handle(Msg::Fill(read), d.at(10)));
        for rel in ["open.md", "other.md"] {
            assert_eq!(d.snapshot_fp(rel), None, "{place:?} {rel}：未計算のまま");
        }
        if matches!(place, Where::Rescanning) {
            // 走査し直す最中だった：テストでは改めてあふれを届けて再走査させる
            d.worker.rescan = None;
            d.send(Raw::Overflow, 20);
        }
        d.pump(20);
        d.tick(400);
        d.tick(800);
        let changes = d.recorder.changes();
        let new_fp = disk_fp(&sb, "open.md");
        assert_ne!(new_fp, opened);
        assert!(
            changes.contains(&VaultChange::Modified {
                path: vp("open.md"),
                fingerprint: new_fp.clone(),
                origin: ChangeOrigin::External,
                created: None,
            }),
            "{place:?}: {changes:?}"
        );
        assert_eq!(
            d.snapshot_fp("open.md"),
            Some(new_fp),
            "{place:?}：再走査が求めた指紋"
        );
    }
}

/// 読めずに調べ直しているノートは埋めない
#[cfg(windows)]
#[test]
fn fill_is_skipped_while_the_note_is_being_retried() {
    use std::os::windows::fs::OpenOptionsExt;

    let sb = Sandbox::new();
    sb.write("locked.md", "old");
    let mut d = Driven::unfilled(&sb);
    let read = d.note_fingerprints();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path("locked.md"))
        .unwrap();
    d.send(change(Action::Modified, "locked.md"), 0);
    d.tick(200);
    assert!(d.worker.retries.contains_key(&key("locked.md")));
    assert!(d.worker.handle(Msg::Fill(read), d.at(210)));
    assert_eq!(d.snapshot_fp("locked.md"), None);
    drop(held);
    d.tick(400);
    assert!(d.recorder.changes().contains(&VaultChange::Modified {
        path: vp("locked.md"),
        fingerprint: disk_fp(&sb, "locked.md"),
        origin: ChangeOrigin::External,
        created: None,
    }));
}

/// 別の Vault の索引の指紋は、今の監視に渡らない（`Watchers::fill` は Vault を確かめる）
#[cfg(windows)]
#[test]
fn fill_for_another_vault_is_ignored() {
    let old = Sandbox::new();
    let new = Sandbox::new();
    old.write("n.md", "same");
    new.write("n.md", "same");
    let old_vault = old.vault();
    let (_vault, watchers, recorder, _) = open_watched(&new, Options::default());
    let fp = read_note_in(&old_vault, &vp("n.md")).unwrap().fingerprint;
    watchers.fill(&old_vault, vec![(vp("n.md"), fp)]);
    // 新しい Vault の n.md は未計算のまま：内容の同じ通知でも modified が届く
    rewrite_keeping_time(&new, "n.md", "same");
    assert!(wait_until(LONG, || recorder.changes()
        == vec![VaultChange::Modified {
            path: vp("n.md"),
            fingerprint: disk_fp(&new, "n.md"),
            origin: ChangeOrigin::External,
            created: None,
        }]));
}

// ───────────── O2（追加）：開いた後に見つけたノートも内容を読まない ─────────────

/// 外部で作られたノートは、監視が内容を読まずに写しに入れ（更新日時・大きさだけ）、`created` を送る。
/// 内容を読めない（ほかのプロセスが共有なしで開いている）ノートでも `created` は届き、写しの SHA-256 は未計算の
/// まま（索引も読めなかった）。その後の通知では、大きさ・更新日時が同じでも `modified` を送る（安全側）
#[cfg(windows)]
#[test]
fn created_note_is_added_without_reading_its_contents() {
    use std::os::windows::fs::OpenOptionsExt;

    let sb = Sandbox::new();
    sb.write("old.md", "old");
    let mut d = Driven::installed(&sb);
    sb.write("dir/new.md", "クラウドだけで届いたノート");
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path("dir/new.md"))
        .unwrap();
    d.send(change(Action::Added, "dir"), 0);
    d.send(change(Action::Added, "dir/new.md"), 0);
    d.tick(200);
    drop(held);
    let ext = ChangeOrigin::External;
    let changes = d.recorder.changes();
    assert!(
        has_created(&changes, "dir", EntryKind::Folder, ext),
        "{changes:?}"
    );
    assert!(
        has_created(&changes, "dir/new.md", EntryKind::Note, ext),
        "{changes:?}"
    );
    let entry = d.worker.snapshot.get(&key("dir/new.md")).unwrap().clone();
    assert_eq!(
        entry.meta,
        Some(meta_of(&fs::metadata(sb.path("dir/new.md")).unwrap()))
    );
    assert_eq!(entry.fingerprint, None, "監視は読まず、索引も読めなかった");

    d.recorder.clear();
    rewrite_keeping_time(&sb, "dir/new.md", "クラウドだけで届いたノート");
    d.send(change(Action::Modified, "dir/new.md"), 1000);
    d.tick(1200);
    assert_eq!(
        d.recorder.changes(),
        vec![VaultChange::Modified {
            path: vp("dir/new.md"),
            fingerprint: disk_fp(&sb, "dir/new.md"),
            origin: ext,
            created: None,
        }]
    );
}

/// 外部で作られたノートの SHA-256 は、`created` を索引に当てはめるときに読んだ指紋で埋まる。
/// 埋まった後は、内容の変わらない通知を送らず、大きさ・更新日時を保った書き換えは見つける
#[test]
fn created_note_is_filled_by_the_index_update() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    sb.write("new.md", "aaaa");
    sb.write("pic.png", "picture");
    d.send(change(Action::Added, "new.md"), 0);
    d.send(change(Action::Added, "pic.png"), 0);
    d.tick(200);
    let ext = ChangeOrigin::External;
    let changes = d.recorder.changes();
    assert!(has_created(&changes, "new.md", EntryKind::Note, ext));
    assert!(has_created(&changes, "pic.png", EntryKind::File, ext));
    assert_eq!(d.snapshot_fp("new.md"), Some(disk_fp(&sb, "new.md")));
    assert_eq!(
        d.snapshot_fp("pic.png"),
        None,
        "添付は更新日時・大きさで比べる"
    );

    d.recorder.clear();
    rewrite_keeping_time(&sb, "new.md", "aaaa");
    d.send(change(Action::Modified, "new.md"), 1000);
    d.tick(1200);
    assert_eq!(d.recorder.count(), 0, "{:?}", d.recorder.events());
    rewrite_keeping_time(&sb, "new.md", "bbbb");
    d.send(change(Action::Modified, "new.md"), 2000);
    d.tick(2200);
    assert_eq!(
        d.recorder.changes(),
        vec![VaultChange::Modified {
            path: vp("new.md"),
            fingerprint: disk_fp(&sb, "new.md"),
            origin: ext,
            created: None,
        }]
    );
}

/// 索引の更新が届かない送り先（監視だけ）でも、作成は `created` で届き、写しは未計算のまま（安全側）
#[test]
fn created_note_without_index_stays_uncomputed() {
    let sb = Sandbox::new();
    let mut vault = Vault::open(sb.dir().to_str().unwrap()).unwrap();
    vault.set_session_for_test(7);
    let vault = Arc::new(vault);
    let recorder = Recorder::default();
    let (_tx, rx) = mpsc::channel();
    let mut worker = Worker::new(
        Arc::clone(&vault),
        Arc::new(recorder.clone()),
        Arc::new(Shared::default()),
        rx,
    );
    let t0 = Instant::now();
    worker.handle(
        Msg::Install(snapshot_of(&vault, &vault.scan().unwrap().entries)),
        t0,
    );
    sb.write("new.md", "new");
    worker.handle(Msg::Raw(change(Action::Added, "new.md")), t0);
    worker.tick(t0 + Duration::from_millis(200));
    assert!(has_created(
        &recorder.changes(),
        "new.md",
        EntryKind::Note,
        ChangeOrigin::External
    ));
    let entry = worker.snapshot.get(&key("new.md")).unwrap();
    assert!(entry.meta.is_some());
    assert_eq!(entry.fingerprint, None);
}

/// 再走査で増えたノートも、内容を読まずに写しに入れ、`created` を索引に当てはめるときの指紋で埋まる
#[test]
fn notes_added_by_a_rescan_are_filled_by_the_index_update() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    for i in 0..20 {
        sb.write(&format!("many/n{i}.md"), &format!("note {i}"));
    }
    d.send(Raw::Overflow, 0);
    d.tick(200);
    assert_eq!(d.recorder.finished(), 1);
    let changes = d.recorder.changes();
    for i in 0..20 {
        let rel = format!("many/n{i}.md");
        assert!(
            has_created(&changes, &rel, EntryKind::Note, ChangeOrigin::External),
            "{rel}"
        );
        assert_eq!(d.snapshot_fp(&rel), Some(disk_fp(&sb, &rel)), "{rel}");
    }
    // もう一度走査し直しても、何も送らない（すべて埋まっている）
    d.recorder.clear();
    d.send(Raw::Overflow, 1000);
    d.tick(1200);
    assert_eq!(d.recorder.changes(), vec![]);
}

// ───────────── 日時（TS1。設計書 12.5、IPC 契約 1.7） ─────────────

fn set_created(sb: &Sandbox, rel: &str, secs: u64) {
    use std::os::windows::fs::FileTimesExt;
    let at = std::time::UNIX_EPOCH + Duration::from_secs(secs);
    let f = fs::OpenOptions::new()
        .write(true)
        .open(sb.path(rel))
        .unwrap();
    f.set_times(fs::FileTimes::new().set_created(at)).unwrap();
}

fn times_text(sb: &Sandbox, rel: &str) -> (Option<String>, Option<String>) {
    use std::os::windows::fs::MetadataExt;
    let meta = fs::metadata(sb.path(rel)).unwrap();
    (
        Some(meta.last_write_time().to_string()),
        Some(meta.creation_time().to_string()),
    )
}

/// 外部の作成（追加されたフォルダの中身を含む）の `created` に、ファイルの実際の日時が付く。フォルダは null
#[test]
fn external_created_carries_file_times() {
    let sb = Sandbox::new();
    sb.write("m.md", "m");
    let mut d = Driven::installed(&sb);
    sb.write("dir/n.md", "n");
    sb.write("pic.png", "p");
    d.send(change(Action::Added, "dir"), 0);
    d.send(change(Action::Added, "pic.png"), 0);
    d.tick(200);
    let changes = d.recorder.timed_changes();
    let times = |rel: &str| {
        changes.iter().find_map(|c| match c {
            VaultChange::Created {
                path,
                modified,
                created,
                ..
            } if path.0 == rel => Some((modified.clone(), created.clone())),
            _ => None,
        })
    };
    assert_eq!(times("dir"), Some((None, None)), "{changes:?}");
    assert_eq!(
        times("dir/n.md"),
        Some(times_text(&sb, "dir/n.md")),
        "{changes:?}"
    );
    assert_eq!(
        times("pic.png"),
        Some(times_text(&sb, "pic.png")),
        "{changes:?}"
    );
}

/// アプリの作成（`create_note`）の `created` に実際の日時が付く
#[test]
fn app_created_note_carries_file_times() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["n.md"]);
    create_note_watched(&d.vault, &vp("n"), Some(op)).unwrap();
    d.pump(10);
    d.tick(200);
    let changes = d.recorder.timed_changes();
    let (modified, created) = times_text(&sb, "n.md");
    assert_eq!(
        changes,
        vec![VaultChange::Created {
            path: vp("n.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
            modified,
            created,
        }]
    );
}

/// 指紋が計算済みのファイルで、今の通知が来て作成日時だけが違えば、同じ指紋のまま `modified` で実際の作成日時を送る
#[test]
fn creation_time_only_change_is_sent_with_the_same_fingerprint() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    set_created(&sb, "a.md", 978_307_200);
    d.send(change(Action::Modified, "a.md"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.timed_changes(),
        vec![VaultChange::Modified {
            path: vp("a.md"),
            fingerprint: disk_fp(&sb, "a.md"),
            origin: ChangeOrigin::External,
            created: times_text(&sb, "a.md").1,
        }]
    );
    // 同じ作成日時のままなら、もう送らない
    d.send(change(Action::Modified, "a.md"), 1000);
    d.tick(1200);
    assert_eq!(d.recorder.timed_changes().len(), 1);
}

/// 外部のアプリが同じパスのファイルを別のファイルで置き換えたら、`modified` で実際の作成日時が届く
#[test]
fn replaced_file_reports_its_creation_time() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    set_created(&sb, "a.md", 978_307_200);
    let mut d = Driven::installed(&sb);
    sb.write("other.tmp.md", "replaced");
    fs::rename(sb.path("other.tmp.md"), sb.path("a.md")).unwrap();
    d.send(change(Action::Modified, "a.md"), 0);
    d.tick(200);
    let changes = d.recorder.timed_changes();
    assert!(
        changes.contains(&VaultChange::Modified {
            path: vp("a.md"),
            fingerprint: disk_fp(&sb, "a.md"),
            origin: ChangeOrigin::External,
            created: times_text(&sb, "a.md").1,
        }),
        "{changes:?}"
    );
}

/// 指紋が未計算のファイル（添付）は、作成日時だけが変わっても内容を読まない（TS1 の前より読み込みを増やさない）。
/// 写しの作成日時は新しくなり、再走査の `finished` の一覧で画面に届く。再走査は写しにあった項目の日時も新しくする
#[test]
fn creation_time_of_an_unhashed_file_is_not_read_and_reaches_the_rescan() {
    let sb = Sandbox::new();
    sb.write("pic.png", "picture");
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    set_created(&sb, "pic.png", 978_307_200);
    d.worker.fingerprint_reads = 0;
    d.send(change(Action::Modified, "pic.png"), 0);
    d.tick(200);
    assert_eq!(d.worker.fingerprint_reads, 0);
    assert!(d.recorder.timed_changes().is_empty());

    set_created(&sb, "a.md", 1_009_843_200);
    d.send(Raw::Overflow, 1000);
    d.tick(1200);
    let events = d.recorder.timed_events();
    let entries = events
        .iter()
        .find_map(|e| match e {
            Event::Rescan(VaultRescanPayload::Finished { entries, .. }) => Some(entries.clone()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("finished が無い: {events:?}"));
    for rel in ["pic.png", "a.md"] {
        let e = entries.iter().find(|e| e.path.0 == rel).unwrap();
        assert_eq!(
            (e.modified.clone(), e.created.clone()),
            times_text(&sb, rel),
            "{rel}"
        );
    }
}

// ───────────── 照合の読み取りと、アプリの操作の重なり（WR1） ─────────────
//
// 照合は「書き換え中か」を確かめてからディスクを読む。その間にアプリの操作が始まる形を、差し込み口（`Gap`）で
// 決まった形に起こす。差し込み口は処理役のスレッドで、確かめた後・読む直前に呼ばれる

/// 照合が「書き換え中か」を確かめてから読むまでの間に、アプリが同じパスの名前変更を始めて終えても、
/// 自分の名前変更を外部の削除として送らない。届くのは `renamed`（app）だけ
#[test]
fn app_rename_between_the_busy_check_and_the_read_is_not_reported_as_removed() {
    let sb = Sandbox::new();
    sb.write("renamed.md", "#target");
    let mut d = Driven::installed(&sb);
    // 前の操作の記録が、まとめている途中にある
    d.send(change(Action::Modified, "renamed.md"), 0);
    let fired = d.gap_once(
        Gap::Reconcile,
        "renamed.md",
        d.app_rename(&sb, "renamed.md", "target.md"),
    );
    d.tick(200);
    assert!(fired.load(Ordering::SeqCst));
    // 名前変更の終わりと、その記録が届く
    d.pump(210);
    d.send(
        Raw::Changes(vec![
            RawChange {
                action: Action::RenamedOld,
                rel: "renamed.md".into(),
            },
            RawChange {
                action: Action::RenamedNew,
                rel: "target.md".into(),
            },
        ]),
        220,
    );
    d.tick(400);
    d.tick(600);
    assert_eq!(
        d.recorder.changes(),
        vec![VaultChange::Renamed {
            from: vp("renamed.md"),
            to: vp("target.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
        }]
    );
    assert!(d.worker.snapshot.contains_key("target.md"));
    assert!(!d.worker.snapshot.contains_key("renamed.md"));
    assert!(d.worker.batch.is_empty());
}

/// 内容の指紋を読む直前に、アプリが同じノートの名前変更を始めて終えても、外部の削除として送らない。
/// 届くのは `renamed`（app）と、名前変更の前に外部が書き換えた内容の `modified`（external。移動先のパス）
#[test]
fn app_rename_before_the_fingerprint_read_is_not_reported_as_removed() {
    let sb = Sandbox::new();
    sb.write("n.md", "前の内容");
    let mut d = Driven::installed(&sb);
    sb.write("n.md", "外部が書き換えた内容");
    d.send(change(Action::Modified, "n.md"), 0);
    let fired = d.gap_once(Gap::Fingerprint, "n.md", d.app_rename(&sb, "n.md", "m.md"));
    d.tick(200);
    assert!(fired.load(Ordering::SeqCst));
    d.pump(210);
    d.send(
        Raw::Changes(vec![
            RawChange {
                action: Action::RenamedOld,
                rel: "n.md".into(),
            },
            RawChange {
                action: Action::RenamedNew,
                rel: "m.md".into(),
            },
        ]),
        220,
    );
    d.tick(400);
    d.tick(600);
    assert_eq!(
        d.recorder.changes(),
        renamed_then_edited(disk_fp(&sb, "m.md"), "n.md", "m.md")
    );
    assert!(d.worker.snapshot.contains_key("m.md"));
    assert!(!d.worker.snapshot.contains_key("n.md"));
}

/// 照合が読む直前に、アプリが同じノートに書き換え中の印だけを付け（名前変更の始まり）、照合の後に名前を
/// 変えても、ファイルがまだ同じパスにあれば、読めた外部の書き換えを捨てずに `modified`（external）で送る。
/// 移動の後の指紋が照合の基準になるので、ここで捨てると外部の書き換えが届かなくなる
#[test]
fn external_edit_read_while_an_app_rename_is_starting_is_reported() {
    for at in [Gap::Reconcile, Gap::Fingerprint] {
        let sb = Sandbox::new();
        sb.write("n.md", "前の内容");
        let mut d = Driven::installed(&sb);
        sb.write("n.md", "外部が書き換えた内容");
        let edited = disk_fp(&sb, "n.md");
        d.send(change(Action::Modified, "n.md"), 0);
        let op = start_rename_at(&d, at, "n.md", "m.md");
        d.tick(200);
        let op = lock(&op).take().expect("照合が読む直前に印を付ける");
        finish_note_rename(&sb, op, "n.md", "m.md");
        d.pump(210);
        d.send(renamed_pair("n.md", "m.md"), 220);
        d.tick(400);
        d.tick(600);
        assert_eq!(
            d.recorder.changes(),
            edited_then_renamed(edited, "n.md", "m.md"),
            "{at:?}"
        );
        assert!(d.worker.batch.is_empty(), "{at:?}");
    }
}

/// 内容の指紋がまだ無いノートを、外部が同じ大きさ・同じ更新日時のまま書き換えても、上と同じく送る
/// （更新日時と大きさだけで「同じ」としない。O2）
#[cfg(windows)]
#[test]
fn unhashed_note_edited_in_place_while_an_app_rename_is_starting_is_reported() {
    let sb = Sandbox::new();
    sb.write("n.md", "前の内容");
    let mut d = Driven::unfilled(&sb);
    rewrite_keeping_time(&sb, "n.md", "後の内容");
    let edited = disk_fp(&sb, "n.md");
    d.send(change(Action::Modified, "n.md"), 0);
    let op = start_rename_at(&d, Gap::Fingerprint, "n.md", "m.md");
    d.tick(200);
    let op = lock(&op).take().expect("照合が読む直前に印を付ける");
    finish_note_rename(&sb, op, "n.md", "m.md");
    d.pump(210);
    d.send(renamed_pair("n.md", "m.md"), 220);
    d.tick(400);
    d.tick(600);
    assert_eq!(
        d.recorder.changes(),
        edited_then_renamed(edited, "n.md", "m.md")
    );
}

/// 照合の `at` の場所で `from` を読む直前に、アプリの名前変更 `from` → `to` の書き換え中の印だけを付ける
/// 差し込み口を置く。印を付けた操作は、差し込み口が動いた後に、返す入れ物に入る
fn start_rename_at(d: &Driven, at: Gap, from: &str, to: &str) -> Arc<Mutex<Option<Operation>>> {
    let op = Arc::new(Mutex::new(None));
    let started = Arc::clone(&op);
    let (shared, tx) = (Arc::clone(&d.worker.shared), d.tx.clone());
    let paths = [from.to_string(), to.to_string()];
    d.gap_once(at, from, move || {
        let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
        *lock(&started) = Some(begin_op(&shared, &tx, &paths));
    });
    op
}

/// 印を付けたノートの名前変更を、製品と同じ順（ファイルを動かし、移動の後の指紋とともに知らせる）で終える
fn finish_note_rename(sb: &Sandbox, op: Operation, from: &str, to: &str) {
    fs::rename(sb.path(from), sb.path(to)).unwrap();
    op.app_changes(
        vec![VaultChange::Renamed {
            from: vp(from),
            to: vp(to),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
        }],
        vec![(vp(to), disk_fp(sb, to))],
    );
}

/// 名前変更の記録（旧名と新名の組）
fn renamed_pair(from: &str, to: &str) -> Raw {
    Raw::Changes(vec![
        RawChange {
            action: Action::RenamedOld,
            rel: from.into(),
        },
        RawChange {
            action: Action::RenamedNew,
            rel: to.into(),
        },
    ])
}

/// 移動元の外部の書き換え（指紋 `edited`）の後に、アプリの名前変更 `from` → `to` が届く、という変更の並び
/// （日時を除く）
fn edited_then_renamed(edited: Fingerprint, from: &str, to: &str) -> Vec<VaultChange> {
    vec![
        VaultChange::Modified {
            path: vp(from),
            fingerprint: edited,
            origin: ChangeOrigin::External,
            created: None,
        },
        VaultChange::Renamed {
            from: vp(from),
            to: vp(to),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
        },
    ]
}

/// アプリの名前変更 `from` → `to` の後に、それが追い越した外部の書き換え（指紋 `edited`）が移動先のパスで届く、
/// という変更の並び（日時を除く）
fn renamed_then_edited(edited: Fingerprint, from: &str, to: &str) -> Vec<VaultChange> {
    vec![
        VaultChange::Renamed {
            from: vp(from),
            to: vp(to),
            kind: EntryKind::Note,
            origin: ChangeOrigin::App,
        },
        VaultChange::Modified {
            path: vp(to),
            fingerprint: edited,
            origin: ChangeOrigin::External,
            created: None,
        },
    ]
}

/// 外部の書き換えの照合の前に、アプリがそのノートの名前を変えても、書き換えは移動先のパスの `modified` で
/// 1 回だけ届く。外部が先に綴りを変えていても同じ（WX3）
#[test]
fn external_edit_overtaken_by_an_app_rename_is_reported_once() {
    for current in ["n.md", "N.md"] {
        let sb = Sandbox::new();
        sb.write("n.md", "前の内容");
        let mut d = Driven::installed(&sb);
        if current != "n.md" {
            fs::rename(sb.path("n.md"), sb.path(current)).unwrap();
            d.send(renamed_pair("n.md", current), 0);
        }
        sb.write(current, "外部が書き換えた内容");
        d.send(change(Action::Modified, current), 0);
        d.app_rename(&sb, current, "m.md")();
        d.pump(50);
        let expected = renamed_then_edited(disk_fp(&sb, "m.md"), current, "m.md");
        // 1 回の `vault-changed` に、この順で入る
        assert!(
            matches!(d.recorder.events().as_slice(), [Event::Changed(list)] if *list == expected),
            "{current}: {:?}",
            d.recorder.events()
        );
        // まとめていた書き換えの記録と、アプリの名前変更の記録を照合しても、重ねて送らない
        d.send(renamed_pair(current, "m.md"), 60);
        d.tick(200);
        d.tick(400);
        assert_eq!(d.recorder.changes(), expected, "{current}");
        assert!(d.worker.batch.is_empty(), "{current}");
        assert_eq!(Model::new(&snapshot_entries(&d)), actual(&d.vault));
    }
}

/// 外部が別のファイルで置き換えていれば、作成日時も移動先の値で届き、後の照合で重ねて送らない（WX3）
#[cfg(windows)]
#[test]
fn external_replacement_overtaken_by_an_app_rename_carries_its_creation_time() {
    let sb = Sandbox::new();
    sb.write("n.md", "前の内容");
    set_created(&sb, "n.md", 978_307_200);
    let mut d = Driven::installed(&sb);
    fs::write(sb.base.join("outside/new.md"), "置き換えた内容").unwrap();
    fs::rename(sb.base.join("outside/new.md"), sb.path("n.md")).unwrap();
    d.send(change(Action::Modified, "n.md"), 0);
    d.app_rename(&sb, "n.md", "m.md")();
    d.pump(50);
    d.send(renamed_pair("n.md", "m.md"), 60);
    d.tick(200);
    d.tick(400);
    let modified: Vec<VaultChange> = d
        .recorder
        .timed_changes()
        .into_iter()
        .filter(|c| matches!(c, VaultChange::Modified { .. }))
        .collect();
    assert_eq!(
        modified,
        vec![VaultChange::Modified {
            path: vp("m.md"),
            fingerprint: disk_fp(&sb, "m.md"),
            origin: ChangeOrigin::External,
            created: times_text(&sb, "m.md").1,
        }]
    );
}

/// 指紋が未計算のノートでも、名前変更が追い越した書き換えを送る：大きさと更新日時を保った書き換えは、旧名の記録が
/// 照合を待っていれば送る。記録がまだ無くても、大きさか更新日時が違えば送る。どちらでもなければ送らない（WX3）
#[test]
fn app_rename_of_an_uncomputed_note_reports_only_an_overtaken_edit() {
    for (text, notified) in [
        (Some("後の内容"), true),
        (Some("大きさの違う内容"), false),
        (None, false),
    ] {
        let sb = Sandbox::new();
        sb.write("n.md", "前の内容");
        let mut d = Driven::unfilled(&sb);
        if let Some(text) = text {
            rewrite_keeping_time(&sb, "n.md", text);
        }
        if notified {
            d.send(change(Action::Modified, "n.md"), 0);
        }
        d.app_rename(&sb, "n.md", "m.md")();
        d.pump(50);
        d.send(renamed_pair("n.md", "m.md"), 60);
        d.tick(260);
        let mut expected = renamed_then_edited(disk_fp(&sb, "m.md"), "n.md", "m.md");
        if text.is_none() {
            expected.truncate(1);
        }
        assert_eq!(d.recorder.changes(), expected, "{text:?}");
    }
}

/// コマンドが移動の途中の書き換えとして知らせた内容は重ねて送らない。移動の後の内容を読めなかった（更新日時が
/// 空の指紋）ときは、その指紋を送らず、移動先の照合がディスクの内容を 1 回送る（WX3）
#[test]
fn app_rename_does_not_repeat_or_invent_an_external_edit() {
    for told in [true, false] {
        let sb = Sandbox::new();
        sb.write("n.md", "前の内容");
        let mut d = Driven::installed(&sb);
        let op = d.begin(&["n.md", "m.md"]);
        sb.write("n.md", "外部が書き換えた内容");
        fs::rename(sb.path("n.md"), sb.path("m.md")).unwrap();
        let fp = disk_fp(&sb, "m.md");
        let expected = renamed_then_edited(fp.clone(), "n.md", "m.md");
        if told {
            op.app_changes(expected.clone(), vec![(vp("m.md"), fp)]);
        } else {
            let unread = Fingerprint {
                modified: String::new(),
                ..fp
            };
            op.app_changes(vec![expected[0].clone()], vec![(vp("m.md"), unread)]);
        }
        d.pump(50);
        assert_eq!(
            d.recorder.changes().len(),
            if told { 2 } else { 1 },
            "{told}"
        );
        d.send(renamed_pair("n.md", "m.md"), 60);
        d.tick(260);
        assert_eq!(d.recorder.changes(), expected, "{told}");
    }
}

/// アプリの名前変更の最中に、外部で別のファイルが消えても、その削除は `removed`（external）で届く
#[test]
fn external_removal_of_another_file_during_an_app_rename_is_reported() {
    let sb = Sandbox::new();
    sb.write("renamed.md", "#target");
    sb.write("other.md", "other");
    let mut d = Driven::installed(&sb);
    d.send(change(Action::Modified, "renamed.md"), 0);
    let shared = Arc::clone(&d.worker.shared);
    let tx = d.tx.clone();
    let (src, dst, other) = (
        sb.path("renamed.md"),
        sb.path("target.md"),
        sb.path("other.md"),
    );
    let fired = d.gap_once(Gap::Reconcile, "renamed.md", move || {
        // アプリの名前変更の順（印を付け、ファイルを動かし、変更を知らせる）の途中、印を付けて動かした後、
        // 知らせる前に、外部が別のファイルを消し、その記録が処理役に届く
        let op = begin_op(&shared, &tx, &["renamed.md", "target.md"]);
        fs::rename(src, &dst).unwrap();
        let written = disk_fingerprint(&dst).unwrap().unwrap();
        fs::remove_file(other).unwrap();
        tx.send(Msg::Raw(change(Action::Removed, "other.md")))
            .unwrap();
        op.app_changes(
            vec![VaultChange::Renamed {
                from: vp("renamed.md"),
                to: vp("target.md"),
                kind: EntryKind::Note,
                origin: ChangeOrigin::App,
            }],
            vec![(vp("target.md"), written)],
        );
    });
    d.tick(200);
    assert!(fired.load(Ordering::SeqCst));
    d.pump(210);
    d.send(
        Raw::Changes(vec![
            RawChange {
                action: Action::RenamedOld,
                rel: "renamed.md".into(),
            },
            RawChange {
                action: Action::RenamedNew,
                rel: "target.md".into(),
            },
        ]),
        220,
    );
    d.tick(400);
    d.tick(600);
    assert_eq!(
        d.recorder.changes(),
        vec![
            VaultChange::Renamed {
                from: vp("renamed.md"),
                to: vp("target.md"),
                kind: EntryKind::Note,
                origin: ChangeOrigin::App,
            },
            VaultChange::Removed {
                path: vp("other.md"),
                kind: EntryKind::Note,
                origin: ChangeOrigin::External,
            },
        ]
    );
    assert_eq!(Model::new(&snapshot_entries(&d)), actual(&d.vault));
}

/// 読んでいる間にアプリの操作が始まったので後回しにした照合は、操作が終わった後にもう一度行う。
/// 外部の本当の削除は、そのときに `removed`（external）で届く（操作が何も変えずに終わった場合）
#[test]
fn deferred_reconcile_runs_again_and_reports_the_external_removal() {
    let sb = Sandbox::new();
    sb.write("x.md", "x");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("x.md")).unwrap();
    d.send(change(Action::Removed, "x.md"), 0);
    // 読む直前に、アプリが x.md の保存を始める（まだ終わらない）
    let shared = Arc::clone(&d.worker.shared);
    let tx = d.tx.clone();
    let held: Arc<Mutex<Option<Operation>>> = Arc::default();
    let slot = Arc::clone(&held);
    let fired = d.gap_once(Gap::Reconcile, "x.md", move || {
        *lock(&slot) = Some(begin_op(&shared, &tx, &["x.md"]));
    });
    d.tick(200);
    assert!(fired.load(Ordering::SeqCst));
    assert!(d.recorder.changes().is_empty(), "書き換え中は送らない");
    // 保存は失敗して何も変えずに終わる
    drop(lock(&held).take());
    d.pump(300);
    d.tick(400);
    assert_eq!(
        d.recorder.changes(),
        vec![VaultChange::Removed {
            path: vp("x.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::External,
        }]
    );
    assert!(!d.worker.snapshot.contains_key("x.md"));
    assert!(d.worker.batch.is_empty());
}

/// 外部の名前変更の記録を照合している間にアプリの操作が新名で始まっても、外部の名前変更は取りこぼさない
/// （後回しにして、操作が終わった後に `renamed`（external）を 1 回送る）
#[test]
fn external_rename_deferred_by_an_app_operation_is_reported_once() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    d.send(
        Raw::Changes(vec![
            RawChange {
                action: Action::RenamedOld,
                rel: "a.md".into(),
            },
            RawChange {
                action: Action::RenamedNew,
                rel: "b.md".into(),
            },
        ]),
        0,
    );
    let shared = Arc::clone(&d.worker.shared);
    let tx = d.tx.clone();
    let held: Arc<Mutex<Option<Operation>>> = Arc::default();
    let slot = Arc::clone(&held);
    let fired = d.gap_once(Gap::Rename, "b.md", move || {
        *lock(&slot) = Some(begin_op(&shared, &tx, &["b.md"]));
    });
    d.tick(200);
    assert!(fired.load(Ordering::SeqCst));
    assert!(d.recorder.changes().is_empty(), "書き換え中は送らない");
    drop(lock(&held).take());
    d.pump(300);
    d.tick(400);
    d.tick(600);
    let changes = d.recorder.changes();
    assert_eq!(
        changes,
        vec![VaultChange::Renamed {
            from: vp("a.md"),
            to: vp("b.md"),
            kind: EntryKind::Note,
            origin: ChangeOrigin::External,
        }]
    );
}

/// 写しの一覧（項目の比較用）
fn snapshot_entries(d: &Driven) -> Vec<FileEntry> {
    d.worker.snapshot.values().map(listed).collect()
}

/// 写しに無い親フォルダを読む直前に、外部がそのフォルダを消し、アプリが同じ名前のフォルダを作っても、
/// アプリが作ったフォルダを外部の作成として送らない。届くのは `created`（app）だけ
#[test]
fn app_folder_created_while_the_parent_is_read_is_not_reported_as_external() {
    let sb = Sandbox::new();
    sb.write("keep.md", "k");
    let mut d = Driven::installed(&sb);
    // 外部がフォルダ P とその中のノートを作り、子の記録だけが先に届く
    sb.write("P/x.md", "x");
    d.send(change(Action::Added, "P/x.md"), 0);
    let shared = Arc::clone(&d.worker.shared);
    let tx = d.tx.clone();
    let dir = sb.path("P");
    let fired = d.gap_once(Gap::Parent, "P", move || {
        fs::remove_dir_all(&dir).unwrap();
        let op = begin_op(&shared, &tx, &["P"]);
        fs::create_dir(&dir).unwrap();
        op.app_changes(
            vec![VaultChange::Created {
                path: vp("P"),
                kind: EntryKind::Folder,
                origin: ChangeOrigin::App,
                modified: None,
                created: None,
            }],
            vec![],
        );
    });
    d.tick(200);
    assert!(fired.load(Ordering::SeqCst));
    d.pump(210);
    d.tick(400);
    d.tick(600);
    assert_eq!(
        d.recorder.changes(),
        vec![VaultChange::Created {
            path: vp("P"),
            kind: EntryKind::Folder,
            origin: ChangeOrigin::App,
            modified: None,
            created: None,
        }]
    );
    assert_eq!(Model::new(&snapshot_entries(&d)), actual(&d.vault));
    assert!(d.worker.batch.is_empty());
}

// ───────────── 処理の列の決まり（WQ1。設計書 8.5.1） ─────────────
//
// 列に入る順・取り出す順・調べ直しの待ち・後回しの単位を、1 つずつ固める。変更を取りこぼすと分かっている形は
// ここでは固めない（設計書 8.5.1 の制限）

/// 処理の列の中身（比べられる文にする）
fn ops_text(ops: &[Op]) -> Vec<String> {
    ops.iter().map(|op| format!("{op:?}")).collect()
}

/// 記録をまとめて 1 つの知らせにする
fn records(list: &[(Action, &str)]) -> Raw {
    Raw::Changes(
        list.iter()
            .map(|(action, rel)| RawChange {
                action: *action,
                rel: (*rel).into(),
            })
            .collect(),
    )
}

/// ゆっくりの調べ直しの中身（順は決まっていないので並べ替える）
fn ops_text_of_stale(d: &Driven) -> Vec<String> {
    let mut list: Vec<String> = d
        .worker
        .stale
        .values()
        .map(|op| format!("{op:?}"))
        .collect();
    list.sort();
    list
}

/// 再走査の未解決のキー（並べ替える）
fn unresolved(d: &Driven) -> Vec<String> {
    let rescan = d.worker.rescan.as_ref().unwrap();
    let mut keys: Vec<String> = rescan.unresolved.iter().cloned().collect();
    keys.sort();
    keys
}

/// 走査を終えた再走査の途中にして、未解決のキーを入れる
fn set_unresolved(d: &mut Driven, keys: &[&str]) {
    d.worker.rescan = Some(Rescan {
        scanned: true,
        failures: 0,
        retry_at: None,
        unresolved: keys.iter().map(|k| (*k).to_string()).collect(),
    });
}

/// 照合がパスを読んだ順（`Gap::Reconcile`・`Gap::Rename`）を記録する
fn log_reads(d: &Driven) -> Arc<Mutex<Vec<String>>> {
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let out = Arc::clone(&log);
    *lock(&d.worker.shared.gap_hook) = Some(Box::new(move |at, rel| {
        if matches!(at, Gap::Reconcile | Gap::Rename) {
            lock(&out).push(format!("{at:?} {rel}"));
        }
    }));
    log
}

fn ext_created(rel: &str, kind: EntryKind) -> VaultChange {
    VaultChange::Created {
        path: vp(rel),
        kind,
        origin: ChangeOrigin::External,
        modified: None,
        created: None,
    }
}

fn ext_removed(rel: &str, kind: EntryKind) -> VaultChange {
    VaultChange::Removed {
        path: vp(rel),
        kind,
        origin: ChangeOrigin::External,
    }
}

fn ext_modified(sb: &Sandbox, rel: &str) -> VaultChange {
    VaultChange::Modified {
        path: vp(rel),
        fingerprint: disk_fp(sb, rel),
        origin: ChangeOrigin::External,
        created: None,
    }
}

fn renamed(from: &str, to: &str, kind: EntryKind, origin: ChangeOrigin) -> VaultChange {
    VaultChange::Renamed {
        from: vp(from),
        to: vp(to),
        kind,
        origin,
    }
}

/// 記録は届いた順に列に入る。旧名の次の記録が新名なら（知らせが分かれていても）組にし、違えば旧名を
/// その記録の前に単独で入れる。まとめ終えるときに残った旧名は、列の最後に単独で入れる
#[test]
fn queue_pairs_only_adjacent_rename_records() {
    let mut batch = Batch::default();
    batch.add(records(&[
        (Action::Added, "a.md"),
        (Action::RenamedOld, "b.md"),
    ]));
    batch.add(records(&[
        (Action::RenamedNew, "c.md"),    // 直前の旧名と組になる
        (Action::RenamedOld, "d.md"),    // 次が新名でないので単独
        (Action::Modified, "e.md"),      //
        (Action::RenamedNew, "f.md"),    // 旧名が無いので単独
        (Action::RenamedOld, "g.md"),    // 次も旧名なので単独
        (Action::RenamedOld, "last.md"), // 対が来ない
    ]));
    batch.ops.push(Op::Path("stale.md".into()));
    assert_eq!(
        ops_text(&batch.take_ops()),
        [
            r#"Path("a.md")"#,
            r#"Rename("b.md", "c.md")"#,
            r#"Path("d.md")"#,
            r#"Path("e.md")"#,
            r#"Path("f.md")"#,
            r#"Path("g.md")"#,
            r#"Path("stale.md")"#,
            r#"Path("last.md")"#,
        ]
    );
    assert!(batch.is_empty());
}

/// 1 回のまとめにあふれとエラーの両方があれば、理由は最初のエラーにする。取り出すとどちらも消える
#[test]
fn queue_alarm_prefers_the_first_error() {
    let mut batch = Batch::default();
    batch.add(Raw::Overflow);
    batch.add(Raw::Error("1".into()));
    batch.add(Raw::Error("2".into()));
    assert!(matches!(
        batch.take_alarm(),
        Some(RescanReason::WatcherError { message }) if message == "1"
    ));
    assert!(batch.take_alarm().is_none());
    assert!(batch.is_empty());
}

/// 受信済みの知らせ → 時刻になった処理 → 受け口の知らせ、の順に処理する
#[test]
fn queue_backlog_then_timer_then_channel() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    sb.write("backlog.md", "1");
    sb.write("channel.md", "2");
    d.worker
        .backlog
        .push_back(Msg::Raw(change(Action::Added, "backlog.md")));
    d.tx.send(Msg::Raw(change(Action::Added, "channel.md")))
        .unwrap();
    d.tx.send(Msg::Stop).unwrap();
    d.worker.deadline = Some(Instant::now());
    let recorder = d.recorder.clone();
    d.worker.run();
    assert_eq!(
        recorder.changes(),
        [ext_created("backlog.md", EntryKind::Note)],
        "受け口の記録は、時刻になったまとめに入らない"
    );
}

/// 同じパスの単独の照合は 1 回にまとめる。間に名前変更があれば、その後でもう一度照合する
#[test]
fn queue_same_path_is_reconciled_once_until_a_rename() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    sb.write("b.md", "b");
    let mut d = Driven::installed(&sb);
    let reads = log_reads(&d);
    d.send(
        records(&[
            (Action::Modified, "a.md"),
            (Action::Modified, "b.md"),
            (Action::Modified, "A.md"),
            (Action::RenamedOld, "x.md"),
            (Action::RenamedNew, "y.md"),
            (Action::Modified, "a.md"),
        ]),
        0,
    );
    d.tick(200);
    assert_eq!(
        *lock(&reads),
        [
            "Reconcile a.md",
            "Reconcile b.md",
            "Rename y.md",
            "Reconcile x.md",
            "Reconcile y.md",
            "Reconcile a.md",
        ]
    );
}

/// 後回しにした処理は、次のまとめの先頭に入る（後から届いた記録より先に照合する）
#[test]
fn queue_deferred_ops_run_before_later_records() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    sb.write("z.md", "z");
    let mut d = Driven::installed(&sb);
    let reads = log_reads(&d);
    let op = d.begin(&["z.md"]);
    d.send(change(Action::Modified, "z.md"), 0);
    d.tick(200);
    assert_eq!(ops_text(&d.worker.batch.ops), [r#"Path("z.md")"#]);
    assert_eq!(
        d.worker.deadline,
        Some(d.at(400)),
        "200 ミリ秒後に照合し直す"
    );
    drop(op);
    d.pump(250);
    d.send(change(Action::Modified, "a.md"), 300);
    d.tick(399);
    assert!(lock(&reads).is_empty());
    d.tick(400);
    assert_eq!(*lock(&reads), ["Reconcile z.md", "Reconcile a.md"]);
}

/// ゆっくりの調べ直しは、時刻になるとすべて列の最後に入り、まとめの 200 ミリ秒を待たずに処理する
#[test]
fn queue_stale_ops_run_last_and_cut_the_batch_short() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    let reads = log_reads(&d);
    for rel in ["slow1.md", "slow2.md"] {
        d.worker.stale.insert(rel.into(), Op::Path(rel.into()));
    }
    d.worker.stale_at = Some(d.at(100));
    d.send(change(Action::Modified, "new.md"), 50);
    d.tick(99);
    assert!(lock(&reads).is_empty());
    d.tick(100);
    let mut reads = lock(&reads).clone();
    assert_eq!(reads.remove(0), "Reconcile new.md");
    reads.sort(); // ゆっくりの調べ直しどうしの順は決まっていない
    assert_eq!(reads, ["Reconcile slow1.md", "Reconcile slow2.md"]);
    assert!(d.worker.stale.is_empty());
    assert_eq!(d.worker.stale_at, None);
}

/// 読めないファイルは、25 回目の失敗までは 200 ミリ秒ごと、26 回目からは 5 秒ごとに調べ直す。
/// ゆっくりの調べ直しでまた失敗したら、200 ミリ秒ごとには戻らない
#[cfg(windows)]
#[test]
fn queue_retry_moves_to_the_slow_interval_after_the_limit() {
    use std::os::windows::fs::OpenOptionsExt;

    let sb = Sandbox::new();
    sb.write("locked.md", "old");
    let mut d = Driven::installed(&sb);
    let _held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path("locked.md"))
        .unwrap();
    d.send(change(Action::Modified, "locked.md"), 0);
    for n in 1..=u64::from(MAX_RETRIES) {
        d.tick(n * 200 - 1);
        assert_eq!(d.worker.fingerprint_reads as u64, n - 1);
        d.tick(n * 200);
        assert_eq!(d.worker.fingerprint_reads as u64, n);
        assert_eq!(ops_text(&d.worker.batch.ops), [r#"Path("locked.md")"#]);
        assert!(d.worker.stale.is_empty());
    }
    let before = Instant::now();
    d.tick(u64::from(MAX_RETRIES + 1) * 200);
    let after = Instant::now();
    assert!(d.worker.batch.is_empty());
    assert_eq!(d.worker.deadline, None);
    assert!(d.worker.stale.contains_key("locked.md"));
    let at = d.worker.stale_at.unwrap();
    assert!(before + STALE_INTERVAL <= at && at <= after + STALE_INTERVAL);

    // 5 秒ごとの調べ直しでまた失敗した
    d.worker.tick(at);
    assert_eq!(d.worker.fingerprint_reads as u32, MAX_RETRIES + 2);
    assert!(d.worker.batch.is_empty());
    assert!(d.worker.stale.contains_key("locked.md"));
    assert!(d.worker.stale_at.is_some());
}

/// 待ちの長さと回数は、設計書 8.5.1 に書いた値である（ほかの試験は定数を使うので、値そのものはここで固める）
#[test]
fn queue_waits_have_the_documented_values() {
    assert_eq!(BATCH, Duration::from_millis(200));
    assert_eq!(MAX_RETRIES, 25);
    assert_eq!(STALE_INTERVAL, Duration::from_secs(5));
    assert_eq!(MAX_BACKOFF, Duration::from_secs(30));
    let sb = Sandbox::new();
    let d = Driven::new(&sb);
    assert_eq!(d.worker.window, Duration::from_millis(200));
    assert_eq!(d.worker.rescan_delay, Duration::from_secs(1));
}

/// 処理役は、まとめの時刻とゆっくりの調べ直しの時刻の早い方に起きる。片方しか無ければ、その時刻に起きる
#[test]
fn queue_wakes_at_the_earlier_of_the_two_times() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    let (early, late) = (Some(d.at(100)), Some(d.at(250)));
    for (deadline, stale_at, wake) in [
        (None, None, None),
        (late, None, late),
        (None, late, late),
        (late, early, early),
        (early, late, early),
    ] {
        d.worker.deadline = deadline;
        d.worker.stale_at = stale_at;
        assert_eq!(d.worker.next_wake(), wake, "{deadline:?} {stale_at:?}");
    }
}

/// ゆっくりの調べ直しに入ったパスとその配下には、まとめが空でも、索引が読んだ指紋を使わない
#[test]
fn queue_fill_skips_the_paths_waiting_for_the_slow_retry() {
    let sb = Sandbox::new();
    for rel in ["dir/under.md", "ok.md", "slow.md"] {
        sb.write(rel, rel);
    }
    let mut d = Driven::unfilled(&sb);
    for (k, op) in [
        (key("slow.md"), Op::Path("slow.md".into())),
        (Worker::tree_key("dir"), Op::Tree("dir".into())),
    ] {
        d.worker.retries.insert(k.clone(), MAX_RETRIES + 1);
        d.worker.stale.insert(k, op);
    }
    d.worker.stale_at = Some(d.at(5000));
    assert!(d.worker.batch.ops.is_empty());
    let read = d.note_fingerprints();
    assert!(d.worker.handle(Msg::Fill(read), d.at(10)));
    assert_eq!(d.snapshot_fp("slow.md"), None);
    assert_eq!(d.snapshot_fp("dir/under.md"), None);
    assert_eq!(d.snapshot_fp("ok.md"), Some(disk_fp(&sb, "ok.md")));
}

/// 部分木の照合をはさんだ同じパスの単独の照合は、まとめずにもう一度行う
#[test]
fn queue_same_path_is_reconciled_again_after_a_tree() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    let reads = log_reads(&d);
    d.worker.apply_ops(vec![
        Op::Path("a.md".into()),
        Op::Tree("b".into()),
        Op::Path("a.md".into()),
    ]);
    assert_eq!(
        *lock(&reads),
        ["Reconcile a.md", "Reconcile b", "Reconcile a.md"]
    );
}

/// ゆっくりの調べ直しの時刻は、最初の 1 件で決まる。後から入ったものは時刻を延ばさない
#[test]
fn queue_slow_interval_starts_with_the_first_stale_op() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    let first = d.at(1234);
    d.worker.stale_at = Some(first);
    d.worker.retries.insert("b.md".into(), MAX_RETRIES);
    let mut out = Out::default();
    d.worker
        .retry("b.md", &io::Error::other("読めない"), &mut out);
    assert!(out.deferred.is_empty());
    assert!(d.worker.stale.contains_key("b.md"));
    assert_eq!(d.worker.stale_at, Some(first));
}

/// 書き換え中の処理は、受け取った単位（単独・組・部分木）のまま後回しにする。書き換え中とみなすのは、印の
/// 付いたパスとその配下で、印の付いたパスの親は照合する
#[test]
fn queue_busy_ops_are_deferred_as_they_are() {
    let sb = Sandbox::new();
    sb.write("d/x.md", "x");
    sb.write("p/c.md", "c");
    let mut d = Driven::installed(&sb);
    let reads = log_reads(&d);
    let _op = d.begin(&["d", "p/c.md"]);
    let ops = vec![
        Op::Path("d/x.md".into()),
        Op::Tree("d".into()),
        Op::Rename("d/x.md".into(), "y.md".into()),
        Op::Rename("z.md".into(), "d/z.md".into()),
        Op::Path("p".into()),
    ];
    let mut expected = ops_text(&ops);
    expected.pop();
    let deferred = d.worker.apply_ops(ops);
    assert_eq!(ops_text(&deferred), expected);
    assert_eq!(*lock(&reads), ["Reconcile p"]);
    assert_eq!(d.recorder.count(), 0);
}

/// 旧名を読んでいる間に旧名の操作が始まっても、組のまま後回しにする
#[test]
fn queue_rename_marked_while_reading_stays_a_pair() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    let (shared, tx) = (Arc::clone(&d.worker.shared), d.tx.clone());
    let held: Arc<Mutex<Option<Operation>>> = Arc::default();
    let slot = Arc::clone(&held);
    d.gap_once(Gap::Rename, "b.md", move || {
        *lock(&slot) = Some(begin_op(&shared, &tx, &["a.md"]));
    });
    let deferred = d
        .worker
        .apply_ops(vec![Op::Rename("a.md".into(), "b.md".into())]);
    assert!(lock(&held).is_some());
    assert_eq!(ops_text(&deferred), [r#"Rename("a.md", "b.md")"#]);
    assert_eq!(d.recorder.count(), 0);
}

/// 追加されたフォルダの中に書き換え中の子があれば、その子だけを単独で後回しにし、ほかは送る
#[test]
fn queue_busy_child_of_an_added_folder_is_deferred_alone() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    sb.write("new/busy.md", "b");
    sb.write("new/free.md", "f");
    let _op = d.begin(&["new/busy.md"]);
    let deferred = d.worker.apply_ops(vec![Op::Path("new".into())]);
    assert_eq!(ops_text(&deferred), [r#"Path("new/busy.md")"#]);
    assert_eq!(
        d.recorder.changes(),
        [
            ext_created("new", EntryKind::Folder),
            ext_created("new/free.md", EntryKind::Note),
        ]
    );
}

/// 印は操作の数だけ重なり、最後の操作の終わりを処理役が**処理する**まで外れない
#[test]
fn queue_marks_last_until_every_finish_is_processed() {
    let sb = Sandbox::new();
    sb.write("n.md", "n");
    let mut d = Driven::installed(&sb);
    let first = d.begin(&["n.md"]);
    let second = d.begin(&["n.md"]);
    fs::remove_file(sb.path("n.md")).unwrap();
    d.send(change(Action::Removed, "n.md"), 0);
    drop(first);
    d.pump(100);
    d.tick(200);
    assert_eq!(d.recorder.count(), 0, "2 つ目の操作が残っている");
    drop(second);
    d.tick(400);
    assert_eq!(d.recorder.count(), 0, "終わりが届いただけでは外れない");
    d.pump(500);
    d.tick(600);
    assert_eq!(d.recorder.changes(), [ext_removed("n.md", EntryKind::Note)]);
}

/// 組を名前変更として送れないときは、旧名、新名の順に単独で照合する
#[test]
fn queue_broken_pair_reconciles_old_then_new() {
    use EntryKind::{File, Folder, Note};
    /// 場合の名前・ディスクの変え方・旧名・新名・期待する変更
    type Case = (
        &'static str,
        fn(&Sandbox),
        &'static str,
        &'static str,
        fn(&Sandbox) -> Vec<VaultChange>,
    );
    let cases: [Case; 6] = [
        (
            "旧名が写しに無い",
            |sb| sb.write("b.md", "b"),
            "unknown.md",
            "b.md",
            |_| vec![ext_created("b.md", Note)],
        ),
        (
            "新名がディスクに無い",
            |sb| fs::remove_file(sb.path("a.md")).unwrap(),
            "a.md",
            "b.md",
            |_| vec![ext_removed("a.md", Note)],
        ),
        (
            "旧名がディスクに残っている",
            |sb| sb.write("b.md", "b"),
            "a.md",
            "b.md",
            |_| vec![ext_created("b.md", Note)],
        ),
        (
            "新名が写しにある",
            |sb| fs::rename(sb.path("a.md"), sb.path("taken.md")).unwrap(),
            "a.md",
            "taken.md",
            |sb| vec![ext_removed("a.md", Note), ext_modified(sb, "taken.md")],
        ),
        (
            "新名の親が写しに無い",
            |sb| {
                fs::create_dir(sb.path("new")).unwrap();
                fs::rename(sb.path("a.md"), sb.path("new/b.md")).unwrap();
            },
            "a.md",
            "new/b.md",
            |_| {
                vec![
                    ext_removed("a.md", Note),
                    ext_created("new", Folder),
                    ext_created("new/b.md", Note),
                ]
            },
        ),
        (
            "種類が変わる",
            |sb| fs::rename(sb.path("a.md"), sb.path("a.txt")).unwrap(),
            "a.md",
            "a.txt",
            |_| vec![ext_removed("a.md", Note), ext_created("a.txt", File)],
        ),
    ];
    for (name, act, old, new, expected) in cases {
        let sb = Sandbox::new();
        sb.write("a.md", "a");
        sb.write("taken.md", "taken");
        let mut d = Driven::installed(&sb);
        act(&sb);
        let reads = log_reads(&d);
        d.send(renamed_pair(old, new), 0);
        d.tick(200);
        assert_eq!(d.recorder.changes(), expected(&sb), "{name}");
        assert_eq!(
            *lock(&reads),
            [
                format!("Rename {new}"),
                format!("Reconcile {old}"),
                format!("Reconcile {new}"),
            ],
            "{name}"
        );
        assert_eq!(
            Model::new(&snapshot_entries(&d)),
            actual(&d.vault),
            "{name}"
        );
    }
}

/// 組の片方が除外する名前なら、もう片方だけを単独で照合する。両方なら何もしない
#[test]
fn queue_pair_with_an_excluded_name_reconciles_the_other() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    let reads = log_reads(&d);
    d.send(renamed_pair(".n.md.1.tmp", "n.md"), 0);
    d.send(renamed_pair("m.md", ".m.md.bak"), 0);
    d.send(renamed_pair(".a.tmp", ".b.tmp"), 0);
    d.tick(200);
    assert_eq!(*lock(&reads), ["Reconcile n.md", "Reconcile m.md"]);
}

/// 名前変更を送った後に、ノートなら内容を、フォルダなら配下を、新しいパスで照合する
#[test]
fn queue_rename_is_followed_by_the_contents_of_the_new_path() {
    let ext = ChangeOrigin::External;
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    sb.write("dir/keep.md", "k");
    sb.write("dir/gone.md", "g");
    let mut d = Driven::installed(&sb);
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    sb.write("b.md", "書き換えた");
    fs::rename(sb.path("dir"), sb.path("moved")).unwrap();
    fs::remove_file(sb.path("moved/gone.md")).unwrap();
    sb.write("moved/new.md", "n");
    d.send(renamed_pair("a.md", "b.md"), 0);
    d.send(renamed_pair("dir", "moved"), 0);
    d.send(change(Action::Removed, "moved/gone.md"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("a.md", "b.md", EntryKind::Note, ext),
            ext_modified(&sb, "b.md"),
            renamed("dir", "moved", EntryKind::Folder, ext),
            ext_removed("moved/gone.md", EntryKind::Note),
            ext_created("moved/new.md", EntryKind::Note),
        ]
    );
}

/// アプリの大文字・小文字だけの名前変更を写しに当てた後に、同じ組の記録が届いても、内容だけを照合する
#[test]
fn queue_pair_already_applied_by_the_app_checks_only_the_contents() {
    let sb = Sandbox::new();
    sb.write("n.md", "n");
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["n.md", "N.md"]);
    finish_note_rename(&sb, op, "n.md", "N.md");
    d.pump(0);
    sb.write("N.md", "外部が書いた");
    let reads = log_reads(&d);
    d.send(renamed_pair("n.md", "N.md"), 10);
    d.tick(210);
    assert_eq!(*lock(&reads), ["Rename N.md", "Reconcile N.md"]);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("n.md", "N.md", EntryKind::Note, ChangeOrigin::App),
            ext_modified(&sb, "N.md"),
        ]
    );
}

/// 無くなった項目の親も無くなっていれば、一番上の無くなった親の削除 1 件にまとめる
#[test]
fn queue_removed_child_is_reported_as_its_topmost_missing_parent() {
    let sb = Sandbox::new();
    sb.write("p/q/x.md", "x");
    let mut d = Driven::installed(&sb);
    fs::remove_dir_all(sb.path("p")).unwrap();
    d.send(
        records(&[
            (Action::Removed, "p/q/x.md"),
            (Action::Removed, "p/q"),
            (Action::Removed, "p"),
        ]),
        0,
    );
    d.tick(200);
    assert_eq!(d.recorder.changes(), [ext_removed("p", EntryKind::Folder)]);
}

/// あふれは、まとめの中の処理（後回し・対を待つ旧名・あふれの後に届いた記録を含む）を捨てる。ゆっくりの
/// 調べ直し・回数・未解決・書き換え中の印は残す。走査し直している間のあふれは、`started` を重ねない
#[test]
fn queue_overflow_drops_the_batch_and_keeps_the_rest() {
    let sb = Sandbox::new();
    sb.write("busy.md", "b");
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["busy.md"]);
    d.send(change(Action::Modified, "busy.md"), 0);
    d.tick(200);
    assert_eq!(ops_text(&d.worker.batch.ops), [r#"Path("busy.md")"#]);

    let slow = Op::Path("slow.md".into());
    d.worker.stale.insert("slow.md".into(), slow);
    d.worker.stale_at = Some(d.at(3000));
    d.worker.retries.insert("slow.md".into(), MAX_RETRIES + 1);
    let scans = Arc::new(AtomicU32::new(0));
    let count = Arc::clone(&scans);
    // 1 回目の走査だけ失敗する
    d.worker.scan_hook = Some(Box::new(move || count.fetch_add(1, Ordering::SeqCst) == 0));
    d.send(Raw::Overflow, 300);
    d.send(change(Action::Modified, "after.md"), 310);
    d.send(change(Action::RenamedOld, "old.md"), 320);
    d.tick(400);
    assert_eq!(scans.load(Ordering::SeqCst), 1);
    assert!(d.worker.batch.is_empty(), "{:?}", d.worker.batch.ops);
    assert!(d.worker.stale.contains_key("slow.md"));
    assert_eq!(d.worker.retries.get("slow.md"), Some(&(MAX_RETRIES + 1)));
    assert!(d.worker.busy("busy.md"));

    // 待っている間に、もう一度あふれる
    let rescan = d.worker.rescan.as_mut().unwrap();
    rescan.unresolved.insert("slow.md".into());
    d.send(Raw::Overflow, 500);
    d.tick(1399);
    assert_eq!(scans.load(Ordering::SeqCst), 1, "1 秒の待ちを縮めない");
    d.tick(1400);
    assert_eq!(scans.load(Ordering::SeqCst), 2, "1 秒の待ちを延ばさない");
    let rescan = d.worker.rescan.as_ref().unwrap();
    assert!(rescan.unresolved.contains("slow.md"));
    assert!(d.worker.stale.contains_key("slow.md"));
    // 書き換え中のものは、走査の照合が改めて後回しにする
    assert_eq!(ops_text(&d.worker.batch.ops), [r#"Path("busy.md")"#]);

    drop(op);
    d.pump(1500);
    d.tick(1600);
    assert_eq!(d.recorder.finished(), 0, "未解決が残っている");
    d.tick(3000);
    let events = d.recorder.events();
    assert_eq!(events.len(), 2, "started と finished だけ: {events:?}");
    assert_eq!(d.recorder.finished(), 1);
}

/// 走査に失敗した後の待ちの間に、別の用事で処理役が動いてあふれを取り出しても、待ちは縮まない
#[test]
fn queue_overflow_does_not_shorten_the_wait_after_a_failed_scan() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    let scans = Arc::new(AtomicU32::new(0));
    let count = Arc::clone(&scans);
    d.worker.scan_hook = Some(Box::new(move || count.fetch_add(1, Ordering::SeqCst) == 0));
    d.send(Raw::Overflow, 0);
    d.tick(200);
    d.send(Raw::Overflow, 300);
    // 待ちの間に処理役を動かす（ゆっくりの調べ直しの時刻だけが残り、処理は無い）
    d.worker.stale_at = Some(d.at(600));
    d.tick(600);
    assert!(!d.worker.batch.overflow, "あふれは取り出した");
    assert_eq!(scans.load(Ordering::SeqCst), 1);
    d.tick(1199);
    assert_eq!(scans.load(Ordering::SeqCst), 1);
    d.tick(1200);
    assert_eq!(scans.load(Ordering::SeqCst), 2);
    assert_eq!(d.recorder.finished(), 1);
}

/// 全体の走査の後は、同じ回の中で、前からの処理 → 走査の照合が後回しにしたもの → 走査の間に記録が届いた
/// パスの部分木、の順に照合する。受信済みの記録は消えず、次のまとめでもう一度照合する
#[test]
fn queue_order_after_a_full_scan() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    sb.write("b.md", "b");
    sb.write("c.md", "c");
    sb.write("dir/x.md", "x");
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["b.md", "c.md"]);
    let tx = d.tx.clone();
    let mut first = true;
    d.worker.scan_hook = Some(Box::new(move || {
        if std::mem::take(&mut first) {
            return true;
        }
        let _ = tx.send(Msg::Raw(change(Action::Modified, "dir")));
        false
    }));
    d.send(Raw::Overflow, 0);
    d.tick(200); // 失敗：1 秒待つ
    d.send(change(Action::Modified, "a.md"), 500);
    d.send(change(Action::Modified, "b.md"), 510);
    let scanned = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&scanned);
    *lock(&d.worker.shared.gap_hook) = Some(Box::new(move |at, rel| {
        lock(&seen).push(format!("{at:?} {rel}"));
    }));
    d.tick(1200);
    assert_eq!(
        *lock(&scanned),
        [
            // 走査の照合（a.md・b.md・dir は外す。c.md は書き換え中）は dir/x.md も外すので、何も読まない
            "Reconcile a.md",       // 待っている間に届いた記録
            "Fingerprint a.md",     //
            "Reconcile dir",        // 部分木（受信済みの記録のパスが先）
            "Fingerprint dir/x.md", //
            "Reconcile a.md",       // 部分木（まとめの中のパス）
            "Fingerprint a.md",
        ]
    );
    // 書き換え中で残った処理も同じ順に並ぶ：前からの処理、走査の照合の後回し、部分木
    let left = [r#"Path("b.md")"#, r#"Path("c.md")"#, r#"Tree("b.md")"#];
    assert_eq!(ops_text(&d.worker.batch.ops), left);
    assert_eq!(d.recorder.finished(), 0, "後回しが残っている");
    drop(op);
    d.pump(1250);
    assert_eq!(ops_text(&d.worker.batch.ops[..3]), left);
    assert_eq!(ops_text(&d.worker.batch.ops[3..]), [r#"Path("dir")"#]);
    d.tick(1400);
    assert_eq!(d.recorder.finished(), 1);
}

/// 走査の間に記録が届いたパスの部分木は、受信済みの記録、まとめの処理、対を待つ旧名の順に並べ、同じキーは
/// 最初の綴りの 1 つにまとめる。対を待つ旧名の単独の照合は、その後になる
#[test]
fn queue_touched_paths_after_a_full_scan_are_merged_by_key() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    // 書き換え中にして、並んだ処理がそのまま後回しで残るようにする
    let _op = d.begin(&["a.md", "x.md", "y.md", "old.md"]);
    let tx = d.tx.clone();
    let mut first = true;
    d.worker.scan_hook = Some(Box::new(move || {
        if std::mem::take(&mut first) {
            return true;
        }
        let _ = tx.send(Msg::Raw(change(Action::Modified, "A.md")));
        false
    }));
    d.send(Raw::Overflow, 0);
    d.tick(200); // 失敗：1 秒待つ
    d.send(change(Action::Modified, "a.md"), 500);
    d.send(renamed_pair("x.md", "y.md"), 500);
    d.send(change(Action::RenamedOld, "old.md"), 500);
    d.tick(1200);
    assert_eq!(
        ops_text(&d.worker.batch.ops),
        [
            r#"Path("a.md")"#,
            r#"Rename("x.md", "y.md")"#,
            r#"Tree("A.md")"#,
            r#"Tree("x.md")"#,
            r#"Tree("y.md")"#,
            r#"Tree("old.md")"#,
            r#"Path("old.md")"#,
        ]
    );
}

/// 走査の結果との照合は、無くなったものを浅い順に、増えたものを走査の順（親が先）に送る。書き換え中の項目は
/// 単独で、書き換え中の子を持つ無くなったフォルダは部分木で後回しにする
#[test]
fn queue_diff_order_and_deferral_units() {
    let sb = Sandbox::new();
    for rel in ["a/deep.md", "a/keep.md", "dir/busy.md", "gone.md"] {
        sb.write(rel, rel);
    }
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("a/deep.md")).unwrap();
    fs::remove_file(sb.path("gone.md")).unwrap();
    fs::remove_dir_all(sb.path("dir")).unwrap();
    sb.write("new/x.md", "x");
    sb.write("held.md", "h");
    let _op = d.begin(&["dir/busy.md", "held.md"]);
    let entries = d.vault.scan().unwrap().entries;
    let mut out = Out::default();
    d.worker.diff(None, entries, &HashSet::new(), &mut out);
    let changes: Vec<VaultChange> = out
        .changes
        .into_iter()
        .map(VaultChange::without_times)
        .collect();
    assert_eq!(
        changes,
        [
            ext_removed("gone.md", EntryKind::Note),
            ext_removed("a/deep.md", EntryKind::Note),
            ext_created("new", EntryKind::Folder),
            ext_created("new/x.md", EntryKind::Note),
        ]
    );
    assert_eq!(
        ops_text(&out.deferred),
        [
            r#"Tree("dir")"#,
            r#"Path("dir/busy.md")"#,
            r#"Path("held.md")"#,
        ]
    );
}

/// 走査で無くなったフォルダの配下に、照合から外したパスがあるだけでも（書き換え中の印は無い）、親を消さずに
/// 部分木で後回しにする
#[test]
fn queue_gone_folder_with_an_excluded_child_is_deferred_as_a_tree() {
    let sb = Sandbox::new();
    sb.write("dir/n.md", "n");
    let mut d = Driven::installed(&sb);
    fs::remove_dir_all(sb.path("dir")).unwrap();
    let mut out = Out::default();
    d.worker
        .diff(None, vec![], &HashSet::from([key("dir/n.md")]), &mut out);
    assert!(out.changes.is_empty(), "{:?}", out.changes);
    assert_eq!(ops_text(&out.deferred), [r#"Tree("dir")"#]);
    assert!(d.worker.snapshot.contains_key("dir"));
}

/// 未解決のキーは、フォルダの項目は単独の照合で、ファイルは内容を確かめたときに、フォルダの配下は部分木の
/// 走査ができたときに、それぞれ解ける。フォルダの単独の照合では、配下のキーは解けない
#[test]
fn queue_unresolved_keys_are_settled_by_their_own_check() {
    let sb = Sandbox::new();
    sb.write("dir/x.md", "x");
    let mut d = Driven::installed(&sb);
    let tree = Worker::tree_key("dir");
    d.worker.rescan = Some(Rescan {
        scanned: true,
        failures: 0,
        retry_at: None,
        unresolved: ["dir", "dir/x.md", &tree].map(String::from).into(),
    });
    let left = |d: &Driven| {
        let mut keys: Vec<String> = d
            .worker
            .rescan
            .as_ref()
            .unwrap()
            .unresolved
            .iter()
            .cloned()
            .collect();
        keys.sort();
        keys
    };
    d.worker.apply_ops(vec![Op::Path("dir".into())]);
    assert_eq!(left(&d), [tree.clone(), "dir/x.md".into()]);
    d.worker.apply_ops(vec![Op::Path("dir/x.md".into())]);
    assert_eq!(left(&d), std::slice::from_ref(&tree));
    d.worker.apply_ops(vec![Op::Tree("dir".into())]);
    assert!(left(&d).is_empty());

    // 走査でフォルダが無くなったと確かめたときは、項目・配下のキーがすべて解ける
    let rescan = d.worker.rescan.as_mut().unwrap();
    rescan.unresolved = ["dir", "dir/x.md", &tree].map(String::from).into();
    let mut out = Out::default();
    d.worker.diff(None, vec![], &HashSet::new(), &mut out);
    assert_eq!(out.changes, [ext_removed("dir", EntryKind::Folder)]);
    assert!(left(&d).is_empty());
}

/// 写しに無いファイルの状態を上限を超えて読めず、その後に読めたら、写しに加えたときに未解決のキーが解け、
/// 記録が足されなくても `finished` が 1 回届く。ノートでも添付でも同じで、内容は読まない
#[test]
fn queue_unresolved_new_file_is_settled_when_it_is_added() {
    for (rel, kind) in [("new.md", EntryKind::Note), ("new.png", EntryKind::File)] {
        let sb = Sandbox::new();
        sb.write("a.md", "a");
        let mut d = Driven::installed(&sb);
        let tx = d.tx.clone();
        let path = sb.path(rel);
        d.worker.probe_errors.insert(rel.into());
        // 走査の間に記録が届いたので、走査の照合からは外れる
        d.worker.scan_hook = Some(Box::new(move || {
            fs::write(&path, "new").unwrap();
            let _ = tx.send(Msg::Raw(change(Action::Added, rel)));
            false
        }));
        d.send(Raw::Overflow, 0);
        d.tick(200); // 1 回目の失敗
        d.pump(200);
        let mut ms = 200;
        for _ in 0..MAX_RETRIES {
            ms += 200;
            d.tick(ms);
        }
        assert_eq!(d.worker.retries.get(rel), Some(&(MAX_RETRIES + 1)));
        assert!(d.worker.batch.is_empty());
        assert_eq!(ops_text_of_stale(&d), [format!("Path({rel:?})")]);
        assert_eq!(unresolved(&d), [rel]);
        assert_eq!(d.recorder.finished(), 0);

        d.worker.probe_errors.clear();
        let reads = d.worker.fingerprint_reads;
        let at = d.worker.stale_at.unwrap();
        d.worker.tick(at);
        let events = d.recorder.events();
        assert_eq!(changes_before_finished(&events), [ext_created(rel, kind)]);
        assert_eq!(d.recorder.finished(), 1, "{events:?}");
        assert!(!d.rescanning());
        assert_eq!(d.worker.fingerprint_reads, reads);
        assert!(d.worker.batch.is_empty() && d.worker.stale.is_empty());
        assert_eq!(d.worker.retries.get(rel), Some(&(MAX_RETRIES + 1)));
        d.tick(120_000);
        assert_eq!(d.recorder.count(), events.len());
    }
}

/// 写しに無いファイルを、親が書き換え中なのでファイルごと後回しにしたときは、写しに入っていないのでキーは
/// 解けない。操作の後の照合で親ごと写しに入ったときに解ける。一緒に加わった兄弟の調べ直しは残る
#[test]
fn queue_unresolved_new_file_stays_unresolved_while_its_parent_is_busy() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    sb.write("dir/new.md", "new");
    sb.write("dir/other.md", "other");
    set_unresolved(&mut d, &["dir/new.md", "dir/other.md"]);
    let other = Op::Path("dir/other.md".into());
    d.worker.stale.insert("dir/other.md".into(), other);
    d.worker.stale_at = Some(d.at(5000));
    let held: Arc<Mutex<Option<Operation>>> = Arc::default();
    let (slot, shared, tx) = (
        Arc::clone(&held),
        Arc::clone(&d.worker.shared),
        d.tx.clone(),
    );
    let fired = d.gap_once(Gap::Parent, "dir", move || {
        *lock(&slot) = Some(begin_op(&shared, &tx, &["dir"]));
    });
    let deferred = d.worker.apply_ops(vec![Op::Path("dir/new.md".into())]);
    assert!(fired.load(Ordering::SeqCst));
    assert_eq!(ops_text(&deferred), [r#"Path("dir/new.md")"#]);
    assert_eq!(unresolved(&d), ["dir/new.md", "dir/other.md"]);

    drop(lock(&held).take());
    d.pump(0);
    assert!(d.worker.apply_ops(deferred).is_empty());
    assert_eq!(
        d.recorder.changes(),
        [
            ext_created("dir", EntryKind::Folder),
            ext_created("dir/new.md", EntryKind::Note),
            ext_created("dir/other.md", EntryKind::Note)
        ]
    );
    assert_eq!(unresolved(&d), ["dir/other.md"]);
    assert_eq!(ops_text_of_stale(&d), [r#"Path("dir/other.md")"#]);
}

/// 届いた名前と実体の名前が違うファイルを写しに加えたとき、解くのは実体の名前のキーである。届いた名前を実際の
/// 名前とする別の項目が写しにあるときに、その項目の未解決のキーを解かない
#[test]
fn queue_added_file_settles_the_key_of_its_real_name() {
    let sb = Sandbox::new();
    sb.write("longna~1.md", "other");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("longna~1.md")).unwrap();
    sb.write("long name.md", "new");
    d.worker
        .probe_aliases
        .insert("longna~1.md".into(), "long name.md".into());
    set_unresolved(&mut d, &["long name.md", "longna~1.md"]);
    let deferred = d.worker.apply_ops(vec![Op::Path("longna~1.md".into())]);
    assert!(deferred.is_empty());
    assert_eq!(
        d.recorder.changes(),
        [ext_created("long name.md", EntryKind::Note)]
    );
    assert_eq!(unresolved(&d), ["longna~1.md"]);
}

/// 写しに無いファイルを加えても、調べ直しの回数は消さない。次に読めなかったときは、続きの回数で 5 秒ごとの
/// 調べ直しに入るので、後から届いた名前変更の組より先に照合されない
#[test]
fn queue_added_file_keeps_its_retry_count() {
    let sb = Sandbox::new();
    let mut d = Driven::installed(&sb);
    sb.write("a.md", "a");
    d.worker.retries.insert("a.md".into(), MAX_RETRIES);
    d.send(change(Action::Added, "a.md"), 0);
    d.tick(200);
    assert_eq!(d.recorder.changes(), [ext_created("a.md", EntryKind::Note)]);
    assert_eq!(d.worker.retries.get("a.md"), Some(&MAX_RETRIES));

    d.worker.probe_errors.insert("a.md".into());
    d.send(change(Action::Modified, "a.md"), 300);
    d.tick(500);
    assert!(d.worker.batch.is_empty());
    assert_eq!(ops_text_of_stale(&d), [r#"Path("a.md")"#]);
    d.worker.probe_errors.clear();
    d.recorder.clear();
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    d.send(renamed_pair("a.md", "b.md"), 600);
    d.tick(800);
    assert_eq!(
        d.recorder.changes()[0],
        renamed("a.md", "b.md", EntryKind::Note, ChangeOrigin::External)
    );
    assert!(!d
        .recorder
        .changes()
        .iter()
        .any(|c| matches!(c, VaultChange::Created { .. } | VaultChange::Removed { .. })));
}

/// 写しに無いファイルを別の記録で先に加えたとき、ゆっくりの調べ直しに残っている処理と、その未解決のキーは
/// 消さない。期限にその処理が照合して、間に起きた消失を送ってからキーが解ける
#[test]
fn queue_added_file_keeps_its_waiting_slow_retry() {
    let sb = Sandbox::new();
    fs::create_dir(sb.path("dir")).unwrap();
    let mut d = Driven::installed(&sb);
    set_unresolved(&mut d, &["dir/x.md"]);
    d.worker.retries.insert("dir/x.md".into(), MAX_RETRIES + 1);
    let slow = Op::Path("dir/x.md".into());
    d.worker.stale.insert("dir/x.md".into(), slow);
    d.worker.stale_at = Some(d.at(5000));
    sb.write("dir/x.md", "x");
    d.send(change(Action::Added, "dir/x.md"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [ext_created("dir/x.md", EntryKind::Note)]
    );
    assert_eq!(ops_text_of_stale(&d), [r#"Path("dir/x.md")"#]);
    assert_eq!(unresolved(&d), ["dir/x.md"]);
    assert_eq!(d.recorder.finished(), 0);

    // 記録が届かないまま消える（フォルダの記録だけが届く。削除の記録ではないので、配下は比べない）
    fs::remove_file(sb.path("dir/x.md")).unwrap();
    d.recorder.clear();
    d.send(change(Action::Modified, "dir"), 1000);
    d.tick(1200);
    assert_eq!(d.recorder.count(), 0);
    d.tick(5000);
    let events = d.recorder.events();
    assert_eq!(
        changes_before_finished(&events),
        [ext_removed("dir/x.md", EntryKind::Note)]
    );
    assert_eq!(d.recorder.finished(), 1);
}

/// 部分木の走査で、配下のフォルダが無くなったと確かめたときも、そのフォルダの項目・配下のキーが解ける。
/// 残っているフォルダのキーは、走査の結果に載っただけでは解けない
#[test]
fn queue_tree_scan_settles_the_keys_of_a_gone_subfolder() {
    let sb = Sandbox::new();
    sb.write("p/sub/x.md", "x");
    sb.write("p/stay/y.md", "y");
    let mut d = Driven::installed(&sb);
    let stay = Worker::tree_key("p/stay");
    d.worker.rescan = Some(Rescan {
        scanned: true,
        failures: 0,
        retry_at: None,
        unresolved: [
            "p/sub",
            "p/sub/x.md",
            &Worker::tree_key("p/sub"),
            stay.as_str(),
        ]
        .map(String::from)
        .into(),
    });
    fs::remove_dir_all(sb.path("p/sub")).unwrap();
    d.worker.apply_ops(vec![Op::Tree("p".into())]);
    assert_eq!(
        d.recorder.changes(),
        [ext_removed("p/sub", EntryKind::Folder)]
    );
    assert_eq!(
        d.worker.rescan.as_ref().unwrap().unresolved,
        HashSet::from([stay])
    );
}

/// フォルダを移したとき、ゆっくりの調べ直しに無い配下のキーは、回数も未解決も移さずに消し、移動先の部分木を積む。
/// 200 ミリ秒ごとに調べ直している途中のキー（回数だけ）と、上限を超えた後にまとめへ移ったキー（回数と未解決）の両方
#[test]
fn queue_move_forgets_short_interval_retries_and_queues_the_destination() {
    let sb = Sandbox::new();
    sb.write("dir/x.md", "x");
    sb.write("dir/y.md", "y");
    let mut d = Driven::installed(&sb);
    d.worker.retries.insert("dir/x.md".into(), 3);
    d.worker.retries.insert("dir/y.md".into(), MAX_RETRIES + 1);
    d.worker.rescan = Some(Rescan {
        scanned: true,
        failures: 0,
        retry_at: None,
        unresolved: ["dir/y.md".to_string()].into(),
    });
    let op = d.begin(&["dir", "moved"]);
    fs::rename(sb.path("dir"), sb.path("moved")).unwrap();
    op.app_changes(
        vec![renamed(
            "dir",
            "moved",
            EntryKind::Folder,
            ChangeOrigin::App,
        )],
        vec![],
    );
    d.pump(0);
    assert!(d.worker.retries.is_empty());
    assert!(d.worker.rescan.as_ref().unwrap().unresolved.is_empty());
    assert_eq!(ops_text(&d.worker.batch.ops), [r#"Tree("moved")"#]);
}

/// 親の無い項目が写しにあれば、`finished` の前にその項目を照合し、親を加えてから終える
#[test]
fn queue_orphans_are_reconciled_before_finished() {
    let sb = Sandbox::new();
    sb.write("dir/n.md", "n");
    let mut d = Driven::installed(&sb);
    d.worker.snapshot.remove("dir");
    d.worker.rescan = Some(Rescan {
        scanned: true,
        failures: 0,
        retry_at: None,
        unresolved: HashSet::new(),
    });
    d.worker.deadline = Some(d.at(200));
    d.tick(200);
    assert_eq!(ops_text(&d.worker.batch.ops), [r#"Path("dir/n.md")"#]);
    assert_eq!(d.recorder.count(), 0);
    d.tick(400);
    let events = d.recorder.events();
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(matches!(&events[0], Event::Changed(list)
        if *list == [ext_created("dir", EntryKind::Folder)]));
    assert!(matches!(
        &events[1],
        Event::Rescan(VaultRescanPayload::Finished { .. })
    ));
}

/// アプリの操作の終わりは、まとめを待たずにすぐ送る（先に届いてまとめている外部の記録より先に届く）。
/// フォルダの移動先の部分木は列の最後に入れる。まとめの時刻は変えない
#[test]
fn queue_finish_is_sent_at_once_and_queues_the_moved_folder_last() {
    let sb = Sandbox::new();
    sb.write("work/a.md", "a");
    sb.write("other.md", "o");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("other.md")).unwrap();
    d.send(change(Action::Removed, "other.md"), 0);
    let op = d.begin(&["work", "done"]);
    fs::rename(sb.path("work"), sb.path("done")).unwrap();
    let app = renamed("work", "done", EntryKind::Folder, ChangeOrigin::App);
    op.app_changes(vec![app.clone()], vec![]);
    d.pump(50);
    assert_eq!(d.recorder.changes(), std::slice::from_ref(&app));
    assert_eq!(
        ops_text(&d.worker.batch.ops),
        [r#"Path("other.md")"#, r#"Tree("done")"#]
    );
    assert_eq!(d.worker.deadline, Some(d.at(200)));
    assert!(!d.worker.busy("done"));
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [app, ext_removed("other.md", EntryKind::Note)]
    );
}

/// 移動の途中でコマンドが見つけた外部の書き換えは、アプリの名前変更の後ろに、同じ 1 回の通知で送る。照合の基準は
/// 知らせた指紋になるので、同じ書き換えの記録では送り直さない
#[test]
fn queue_finish_sends_the_edit_found_while_moving_in_the_same_payload() {
    let sb = Sandbox::new();
    sb.write("n.md", "n");
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["n.md", "m.md"]);
    let before = disk_fp(&sb, "n.md");
    fs::rename(sb.path("n.md"), sb.path("m.md")).unwrap();
    sb.write("m.md", "移動の途中で外部が書いた");
    let list = vec![
        renamed("n.md", "m.md", EntryKind::Note, ChangeOrigin::App),
        ext_modified(&sb, "m.md"),
    ];
    op.app_changes(list.clone(), vec![(vp("m.md"), before)]);
    d.pump(0);
    d.send(change(Action::Modified, "m.md"), 10);
    d.tick(210);
    let events = d.recorder.events();
    assert_eq!(events.len(), 1, "{events:?}");
    assert!(matches!(&events[0], Event::Changed(got) if *got == list));
}

/// 操作の終わりで写しに欠けていた親を加えたら、その追加（外部）を、アプリの変更より前の別の通知で送る
#[test]
fn queue_finish_sends_the_missing_parent_before_the_app_change() {
    let sb = Sandbox::new();
    sb.write("dir/n.md", "n");
    let mut d = Driven::installed(&sb);
    d.worker.snapshot.remove("dir");
    let fingerprint = disk_fp(&sb, "dir/n.md");
    let app = VaultChange::Modified {
        path: vp("dir/n.md"),
        fingerprint: fingerprint.clone(),
        origin: ChangeOrigin::App,
        created: None,
    };
    d.begin(&["dir/n.md"])
        .app_changes(vec![app.clone()], vec![(vp("dir/n.md"), fingerprint)]);
    d.pump(0);
    let events = d.recorder.events();
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(matches!(&events[0], Event::Changed(list)
        if *list == [ext_created("dir", EntryKind::Folder)]));
    assert!(matches!(&events[1], Event::Changed(list) if *list == [app]));
}

// ───────────── 短い名前（8.3 形式）で届く記録（WX2） ─────────────

#[test]
fn short_name_shape() {
    for name in [
        "LONGNA~1.MD",
        "longn~12.md",
        "AB12CD~1",
        "日本語~1.MD",
        "A~1.B",
    ] {
        assert!(looks_like_short_name(name), "{name}");
    }
    for name in [
        "a.md",
        "~$doc.md",
        "note.md~",
        "draft~.md",
        "a~b1.md",
        "LONGNAME~1.MD",
        "LONGNA~1.JSON",
        "LONGNA~1.A.B",
        "",
    ] {
        assert!(!looks_like_short_name(name), "{name}");
    }
}

/// 短い名前のパスで消したノートとフォルダを、長い名前の `removed` で送る。直下に残っている項目は送らない
#[test]
fn short_name_removal_removes_the_long_name() {
    let sb = Sandbox::new();
    sb.write("long name of a note.md", "a");
    sb.write("long name of a folder/x.md", "x");
    sb.write("keep.md", "k");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("long name of a note.md")).unwrap();
    d.send(change(Action::Removed, "LONGNA~1.MD"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [ext_removed("long name of a note.md", EntryKind::Note)]
    );

    d.recorder.clear();
    fs::rename(
        sb.path("long name of a folder"),
        sb.base.join("outside/moved"),
    )
    .unwrap();
    d.send(change(Action::Removed, "LONGNA~2"), 300);
    d.tick(500);
    assert_eq!(
        d.recorder.changes(),
        [ext_removed("long name of a folder", EntryKind::Folder)]
    );
    let left: Vec<&String> = d.worker.snapshot.keys().collect();
    assert_eq!(left, ["keep.md"]);
}

/// 短い名前のパスで名前を変えたノートは、新名の `created` と旧名の `removed` で送る
#[test]
fn short_name_rename_removes_the_long_name() {
    let sb = Sandbox::new();
    sb.write("long name of a note.md", "a");
    let mut d = Driven::installed(&sb);
    fs::rename(sb.path("long name of a note.md"), sb.path("renamed.md")).unwrap();
    d.send(renamed_pair("LONGNA~1.MD", "renamed.md"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            ext_created("renamed.md", EntryKind::Note),
            ext_removed("long name of a note.md", EntryKind::Note)
        ]
    );
}

/// 親フォルダも短い名前で届いたときは、実体のフォルダの直下を比べる
#[test]
fn short_name_of_the_parent_is_resolved() {
    let sb = Sandbox::new();
    sb.write("long folder/x.md", "x");
    sb.write("long folder/keep.md", "k");
    let mut d = Driven::installed(&sb);
    d.worker
        .probe_aliases
        .insert("longfo~1".into(), "long folder".into());
    fs::remove_file(sb.path("long folder/x.md")).unwrap();
    d.send(change(Action::Removed, "LONGFO~1/x.md"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [ext_removed("long folder/x.md", EntryKind::Note)]
    );
}

/// 消えたノートの短い名前を、別のノートが引き継いだときも、消えたノートの `removed` を送る
#[test]
fn short_name_taken_over_by_another_note() {
    let sb = Sandbox::new();
    sb.write("long name one.md", "1");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("long name one.md")).unwrap();
    sb.write("long name two.md", "2");
    d.worker
        .probe_aliases
        .insert("longna~1.md".into(), "long name two.md".into());
    d.send(change(Action::Removed, "LONGNA~1.MD"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            ext_created("long name two.md", EntryKind::Note),
            ext_removed("long name one.md", EntryKind::Note)
        ]
    );
}

/// 短い名前の形でない記録では、親の直下を比べない（写しに無い一時ファイルの記録のたびに走査しない）
#[test]
fn other_names_do_not_compare_the_parent() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("a.md")).unwrap();
    d.send(change(Action::Removed, "x.tmp"), 0);
    d.tick(200);
    assert_eq!(d.recorder.changes(), []);
}

/// 短い名前の記録が、名前変更の組を崩さない。組が同じまとめの後ろにあるとき、受け口に届いているとき、
/// 書き換え中で後回しになったときのどれでも、`renamed` を送る
#[test]
fn short_name_record_keeps_rename_pairs() {
    for place in ["同じまとめ", "受け口", "後回し"] {
        let sb = Sandbox::new();
        sb.write("a.md", "a");
        sb.write("long name of a note.md", "l");
        let mut d = Driven::installed(&sb);
        fs::remove_file(sb.path("long name of a note.md")).unwrap();
        fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
        d.send(change(Action::Removed, "LONGNA~1.MD"), 0);
        let mut op = None;
        match place {
            "受け口" => d.tx.send(Msg::Raw(renamed_pair("a.md", "b.md"))).unwrap(),
            _ => d.send(renamed_pair("a.md", "b.md"), 10),
        }
        if place == "後回し" {
            // 新名だけが書き換え中（旧名は書き換え中でないので、後回しの処理から見分ける）
            op = Some(d.begin(&["b.md"]));
        }
        d.tick(200);
        drop(op);
        d.pump(210);
        d.tick(500);
        let mut changes = d.recorder.changes();
        changes.sort_by_key(paths_of);
        assert_eq!(
            changes,
            [
                renamed("a.md", "b.md", EntryKind::Note, ChangeOrigin::External),
                ext_removed("long name of a note.md", EntryKind::Note)
            ],
            "{place}"
        );
    }
}

/// 親フォルダの変更の記録が受け口に届いていても、消えたノートの照合を省かない（フォルダの `Path` は配下を
/// 調べない）。親フォルダの名前変更が届いていれば、その組に任せて、組を崩さない
#[test]
fn short_name_record_with_a_pending_record_of_the_parent() {
    for parent_renamed in [false, true] {
        let sb = Sandbox::new();
        sb.write("dir/long name of a note.md", "x");
        sb.write("dir/keep.md", "k");
        let mut d = Driven::installed(&sb);
        fs::remove_file(sb.path("dir/long name of a note.md")).unwrap();
        d.send(change(Action::Removed, "dir/LONGNA~1.MD"), 0);
        let pending = if parent_renamed {
            renamed_pair("dir", "new")
        } else {
            change(Action::Modified, "dir")
        };
        d.tx.send(Msg::Raw(pending)).unwrap();
        d.tick(200);
        if parent_renamed {
            // 組に任せる。ディスクの名前変更は、組を照合する前に行う（直下を読んだ直後に起きた形）
            assert_eq!(d.recorder.changes(), []);
            fs::rename(sb.path("dir"), sb.path("new")).unwrap();
        }
        d.pump(210);
        d.tick(500);
        if parent_renamed {
            // 消えたノートの記録は長い名前で届いていないので、配下の照合は 1 回待つ
            d.tick(700);
        }
        let expected = if parent_renamed {
            vec![
                renamed("dir", "new", EntryKind::Folder, ChangeOrigin::External),
                ext_removed("new/long name of a note.md", EntryKind::Note),
            ]
        } else {
            vec![ext_removed("dir/long name of a note.md", EntryKind::Note)]
        };
        assert_eq!(d.recorder.changes(), expected);
    }
}

/// 親フォルダの状態を読めないときは、記録のパスを調べ直し、読めるようになってから違いを送る。調べ直しの上限を
/// 超えても数え続け（ゆっくりの調べ直しに入る）、比べられたら調べ直しと未解決のキーを消す
#[test]
fn short_name_with_an_unreadable_parent_is_retried() {
    let sb = Sandbox::new();
    sb.write("long folder/x.md", "x");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("long folder/x.md")).unwrap();
    d.worker
        .probe_aliases
        .insert("longfo~1".into(), "long folder".into());
    d.worker.probe_errors.insert("longfo~1".into());
    set_unresolved(&mut d, &[]);
    d.worker
        .retries
        .insert("longfo~1/x.md".into(), MAX_RETRIES - 1);
    d.send(change(Action::Removed, "LONGFO~1/x.md"), 0);
    d.tick(200);
    assert_eq!(ops_text(&d.worker.batch.ops), [r#"Path("LONGFO~1/x.md")"#]);
    d.tick(400);
    assert_eq!(ops_text_of_stale(&d), [r#"Path("LONGFO~1/x.md")"#]);
    assert_eq!(unresolved(&d), ["longfo~1/x.md"]);
    assert_eq!(d.recorder.changes(), []);

    d.worker.probe_errors.clear();
    d.send(change(Action::Removed, "LONGFO~1/x.md"), 600);
    d.tick(800);
    assert_eq!(
        d.recorder.changes(),
        [ext_removed("long folder/x.md", EntryKind::Note)]
    );
    assert!(d.worker.retries.is_empty());
    assert!(d.worker.stale.is_empty());
    assert_eq!(d.recorder.finished(), 1);
}

/// 親フォルダを読めずに調べ直す間に、同じフォルダの別のノートの名前が変わっても、組を崩さない
#[test]
fn short_name_retry_keeps_a_later_rename_pair() {
    let sb = Sandbox::new();
    sb.write("dir/long name of a note.md", "x");
    sb.write("dir/a.md", "a");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("dir/long name of a note.md")).unwrap();
    d.worker.probe_errors.insert("dir".into());
    d.send(change(Action::Removed, "dir/LONGNA~1.MD"), 0);
    d.tick(200);
    d.worker.probe_errors.clear();
    fs::rename(sb.path("dir/a.md"), sb.path("dir/b.md")).unwrap();
    d.send(renamed_pair("dir/a.md", "dir/b.md"), 300);
    d.tick(400);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed(
                "dir/a.md",
                "dir/b.md",
                EntryKind::Note,
                ChangeOrigin::External
            ),
            ext_removed("dir/long name of a note.md", EntryKind::Note)
        ]
    );
}

/// 親フォルダの名前変更が受け口にあったので任せた照合は、名前が元に戻っていても、その後でもう一度行う
#[test]
fn short_name_with_a_parent_renamed_back() {
    let sb = Sandbox::new();
    sb.write("dir/long name of a note.md", "x");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("dir/long name of a note.md")).unwrap();
    d.send(change(Action::Removed, "dir/LONGNA~1.MD"), 0);
    d.tx.send(Msg::Raw(renamed_pair("dir", "tmp"))).unwrap();
    d.tx.send(Msg::Raw(renamed_pair("tmp", "dir"))).unwrap();
    d.tick(200);
    assert_eq!(d.recorder.changes(), []);
    d.pump(210);
    d.tick(500);
    assert_eq!(
        d.recorder.changes(),
        [ext_removed("dir/long name of a note.md", EntryKind::Note)]
    );
    assert!(d.worker.batch.is_empty());
}

/// 親フォルダの名前が変わっている間に照合が来て、その後で元の名前に戻ったときも、消えたノートの `removed` を送る。
/// 戻らずに無くなったときは、親フォルダの `removed` だけを送り、調べ直しを終える。調べ直しは回数を数える
#[test]
fn short_name_while_the_parent_is_missing() {
    for back in [true, false] {
        let sb = Sandbox::new();
        sb.write("dir/long name of a note.md", "x");
        let mut d = Driven::installed(&sb);
        fs::remove_file(sb.path("dir/long name of a note.md")).unwrap();
        let away = sb.base.join("outside/away");
        fs::rename(sb.path("dir"), &away).unwrap();
        d.send(change(Action::Removed, "dir/LONGNA~1.MD"), 0);
        d.tick(200);
        assert_eq!(d.recorder.changes(), []);
        assert_eq!(
            ops_text(&d.worker.batch.ops),
            [r#"Path("dir/LONGNA~1.MD")"#]
        );
        assert_eq!(d.worker.retries.get("dir/longna~1.md"), Some(&1));
        if back {
            fs::rename(&away, sb.path("dir")).unwrap();
        }
        d.send(change(Action::Removed, "dir"), 300);
        d.tick(400);
        d.tick(600);
        let expected = if back {
            ext_removed("dir/long name of a note.md", EntryKind::Note)
        } else {
            ext_removed("dir", EntryKind::Folder)
        };
        assert_eq!(d.recorder.changes(), [expected]);
        assert!(d.worker.batch.is_empty());
        assert!(d.worker.retries.is_empty());
    }
}

/// 親フォルダが見つからないまま調べ直しの上限を超えたら、ゆっくりの調べ直しに入る。親が戻ったときも、写しから
/// 消えたときも、調べ直しと未解決のキーが消え、再走査が終わる
#[test]
fn short_name_with_a_long_missing_parent_moves_to_the_slow_retry() {
    for back in [true, false] {
        let sb = Sandbox::new();
        sb.write("dir/long name of a note.md", "x");
        let mut d = Driven::installed(&sb);
        fs::remove_file(sb.path("dir/long name of a note.md")).unwrap();
        let away = sb.base.join("outside/away");
        fs::rename(sb.path("dir"), &away).unwrap();
        set_unresolved(&mut d, &[]);
        d.worker
            .retries
            .insert("dir/longna~1.md".into(), MAX_RETRIES);
        d.send(change(Action::Removed, "dir/LONGNA~1.MD"), 0);
        d.tick(200);
        assert!(d.worker.batch.is_empty());
        assert_eq!(ops_text_of_stale(&d), [r#"Path("dir/LONGNA~1.MD")"#]);
        assert_eq!(unresolved(&d), ["dir/longna~1.md"]);
        assert_eq!(d.recorder.finished(), 0);
        let expected = if back {
            fs::rename(&away, sb.path("dir")).unwrap();
            ext_removed("dir/long name of a note.md", EntryKind::Note)
        } else {
            d.send(change(Action::Removed, "dir"), 300);
            d.tick(500);
            ext_removed("dir", EntryKind::Folder)
        };
        // ゆっくりの調べ直しの時刻は、実際の時計で決まる
        d.worker.stale_at = d.worker.stale_at.map(|_| d.at(5200));
        d.tick(5200);
        assert_eq!(d.recorder.changes(), [expected]);
        assert!(d.worker.batch.is_empty());
        assert!(d.worker.retries.is_empty());
        assert!(d.worker.stale.is_empty());
        assert_eq!(d.recorder.finished(), 1);
    }
}

/// 親フォルダも短い名前で届き、照合のときに見つからなければ、上限まで調べ直す。元の名前に戻れば消えたノートの
/// `removed` を送り、見つからないままなら、ゆっくりの調べ直しに入れずに終える
#[test]
fn short_name_of_a_missing_parent_is_retried_up_to_the_limit() {
    for back in [true, false] {
        let sb = Sandbox::new();
        sb.write("long folder/x.md", "x");
        let mut d = Driven::installed(&sb);
        d.worker
            .probe_aliases
            .insert("longfo~1".into(), "long folder".into());
        fs::remove_file(sb.path("long folder/x.md")).unwrap();
        let away = sb.base.join("outside/away");
        fs::rename(sb.path("long folder"), &away).unwrap();
        set_unresolved(&mut d, &[]);
        d.send(change(Action::Removed, "LONGFO~1/x.md"), 0);
        d.tick(200);
        assert_eq!(ops_text(&d.worker.batch.ops), [r#"Path("LONGFO~1/x.md")"#]);
        assert_eq!(d.worker.retries.get("longfo~1/x.md"), Some(&1));
        assert_eq!(d.recorder.finished(), 0);
        if back {
            fs::rename(&away, sb.path("long folder")).unwrap();
            d.tick(400);
            assert_eq!(
                d.recorder.changes(),
                [ext_removed("long folder/x.md", EntryKind::Note)]
            );
        } else {
            for n in 2..=u64::from(MAX_RETRIES) {
                d.tick(200 * n);
                assert!(!d.worker.batch.is_empty(), "{n} 回目");
            }
            d.tick(200 * (u64::from(MAX_RETRIES) + 1));
            assert_eq!(d.recorder.changes(), []);
        }
        assert!(d.worker.batch.is_empty());
        assert!(d.worker.retries.is_empty());
        assert!(d.worker.stale.is_empty());
        assert_eq!(d.recorder.finished(), 1);
    }
}

/// 親フォルダが同じ名前のファイルに入れ替わったら、直下を比べずに終える。写しにまだフォルダとして残っている間は
/// 調べ直し、親の記録で写しがファイルになったら終える
#[test]
fn short_name_with_a_parent_replaced_by_a_file() {
    for same_batch in [true, false] {
        let sb = Sandbox::new();
        sb.write("dir.md/long name of a note.md", "x");
        let mut d = Driven::installed(&sb);
        fs::remove_dir_all(sb.path("dir.md")).unwrap();
        sb.write("dir.md", "file");
        d.send(change(Action::Removed, "dir.md/LONGNA~1.MD"), 0);
        if !same_batch {
            d.tick(200);
            assert_eq!(d.recorder.changes(), []);
            assert_eq!(d.worker.retries.get("dir.md/longna~1.md"), Some(&1));
        }
        d.send(
            records(&[(Action::Removed, "dir.md"), (Action::Added, "dir.md")]),
            300,
        );
        d.tick(500);
        assert_eq!(
            d.recorder.changes(),
            [
                ext_removed("dir.md", EntryKind::Folder),
                ext_created("dir.md", EntryKind::Note)
            ]
        );
        assert!(d.worker.batch.is_empty());
        assert!(d.worker.retries.is_empty());
        assert!(d.worker.stale.is_empty());
    }
}

/// 短い名前の形が実体の名前であるファイルを写しに加えても、ゆっくりの調べ直しに残っている処理と、その未解決の
/// キーは消さない（[`queue_added_file_keeps_its_waiting_slow_retry`] と同じ決まり）
#[test]
fn short_name_shape_of_a_real_name_keeps_its_waiting_slow_retry() {
    let sb = Sandbox::new();
    fs::create_dir(sb.path("dir")).unwrap();
    let mut d = Driven::installed(&sb);
    set_unresolved(&mut d, &["dir/a~1.md"]);
    d.worker
        .retries
        .insert("dir/a~1.md".into(), MAX_RETRIES + 1);
    let slow = Op::Path("dir/A~1.md".into());
    d.worker.stale.insert("dir/a~1.md".into(), slow);
    d.worker.stale_at = Some(d.at(5000));
    sb.write("dir/A~1.md", "x");
    d.send(change(Action::Added, "dir/A~1.md"), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [ext_created("dir/A~1.md", EntryKind::Note)]
    );
    assert_eq!(ops_text_of_stale(&d), [r#"Path("dir/A~1.md")"#]);
    assert_eq!(unresolved(&d), ["dir/a~1.md"]);
    assert_eq!(d.worker.retries.get("dir/a~1.md"), Some(&(MAX_RETRIES + 1)));
    assert_eq!(d.recorder.finished(), 0);
    d.tick(5000);
    assert!(d.worker.stale.is_empty());
    assert_eq!(d.recorder.finished(), 1);
}

/// 親フォルダの中身を読めないときは、読めるようになってから配下を比べて違いを送る
#[cfg(windows)]
#[test]
fn short_name_with_a_locked_parent_is_retried() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    let sb = Sandbox::new();
    sb.write("dir/long name of a note.md", "x");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("dir/long name of a note.md")).unwrap();
    let held = fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(sb.path("dir"))
        .unwrap();
    d.send(change(Action::Removed, "dir/LONGNA~1.MD"), 0);
    d.tick(200);
    assert_eq!(d.recorder.changes(), []);
    assert_eq!(
        ops_text(&d.worker.batch.ops),
        [r#"Path("dir/LONGNA~1.MD")"#]
    );
    assert!(d.worker.batch.error.is_none());
    drop(held);
    d.tick(400);
    assert_eq!(
        d.recorder.changes(),
        [ext_removed("dir/long name of a note.md", EntryKind::Note)]
    );
    assert!(d.worker.retries.is_empty());
    assert_eq!(d.recorder.finished(), 0);
}

// ───────────── 同じ名前のフォルダが使い直されたとき（WX4） ─────────────

/// フォルダ `rel` をノート保管フォルダの外へ移し、中身が `files` の別のフォルダを同じ名前で移し入れる
fn swap_folder(sb: &Sandbox, rel: &str, files: &[(&str, &str)]) {
    let incoming = sb.base.join("outside/incoming");
    fs::create_dir_all(&incoming).unwrap();
    for (name, text) in files {
        fs::write(incoming.join(name), text).unwrap();
    }
    fs::rename(sb.path(rel), sb.base.join("outside/old")).unwrap();
    fs::rename(incoming, sb.path(rel)).unwrap();
}

/// フォルダを共有なしで開く（持っている間は中身を読めない）
#[cfg(windows)]
fn hold_folder(path: &std::path::Path) -> fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    fs::OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY)
        .share_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .unwrap()
}

/// 写しが、ディスクの一覧と同じか
fn assert_snapshot_is_actual(d: &Driven) {
    assert_eq!(Model::new(&snapshot_entries(d)), actual(&d.vault));
}

/// 本物の監視で、フォルダが同じ名前の別のフォルダに入れ替わると、古い配下の削除と新しい配下の追加が届く
#[cfg(windows)]
#[test]
fn folder_replaced_by_another_of_the_same_name_is_compared() {
    let sb = Sandbox::new();
    sb.write("P/old.md", "old");
    let (vault, watchers, recorder, entries) = open_watched(&sb, Options::default());
    swap_folder(&sb, "P", &[("new.md", "new")]);
    settle_idle(&watchers, &recorder);
    assert_eq!(Model::replay(&entries, &recorder), actual(&vault));
}

/// 削除の記録が届いたフォルダが同じ名前で見つかったら、配下を比べる。同じ名前のノートは内容も比べる
#[test]
fn removed_record_of_a_present_folder_compares_its_contents() {
    let sb = Sandbox::new();
    sb.write("P/old.md", "old");
    sb.write("P/same.md", "before");
    let mut d = Driven::installed(&sb);
    swap_folder(&sb, "P", &[("new.md", "new"), ("same.md", "after")]);
    d.send(
        records(&[
            (Action::Modified, "P"),
            (Action::Removed, "P"),
            (Action::Added, "P"),
        ]),
        0,
    );
    d.tick(200);
    let changes = d.recorder.changes();
    assert_eq!(changes.len(), 3, "{changes:?}");
    assert_eq!(changes[0], ext_removed("P/old.md", EntryKind::Note));
    assert!(changes.contains(&ext_created("P/new.md", EntryKind::Note)));
    assert!(changes.contains(&ext_modified(&sb, "P/same.md")));
    assert_snapshot_is_actual(&d);
    assert!(d.worker.batch.is_empty());
    assert!(d.worker.left.is_empty());
}

/// 削除か旧名の記録が無ければ、フォルダの記録では配下を読まない
#[test]
fn other_records_of_a_folder_do_not_compare_its_contents() {
    let sb = Sandbox::new();
    sb.write("P/a.md", "a");
    let mut d = Driven::installed(&sb);
    d.worker.fingerprint_reads = 0;
    d.send(records(&[(Action::Modified, "P"), (Action::Added, "P")]), 0);
    d.tick(200);
    assert_eq!(d.worker.fingerprint_reads, 0);
    // 削除の記録でも、フォルダが無くなっていれば `removed` 1 件で終わる
    fs::rename(sb.path("P"), sb.base.join("outside/old")).unwrap();
    d.send(change(Action::Removed, "P"), 300);
    d.tick(500);
    assert_eq!(d.recorder.changes(), [ext_removed("P", EntryKind::Folder)]);
    assert!(d.worker.left.is_empty());
}

/// 外へ移したフォルダの名前に、綴りの違う別のフォルダが入ったときも、配下を比べる
#[test]
fn folder_replaced_by_another_in_a_different_case_is_compared() {
    let sb = Sandbox::new();
    sb.write("P/old.md", "old");
    let mut d = Driven::installed(&sb);
    fs::rename(sb.path("P"), sb.base.join("outside/old")).unwrap();
    sb.write("p/new.md", "new");
    d.send(records(&[(Action::Removed, "P"), (Action::Added, "p")]), 0);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("P", "p", EntryKind::Folder, ChangeOrigin::External),
            ext_removed("p/old.md", EntryKind::Note),
            ext_created("p/new.md", EntryKind::Note),
        ]
    );
    assert_snapshot_is_actual(&d);
}

/// 配下の比較は、同じまとめの後ろにある名前変更の組と、受け口に残っている組を崩さない
#[test]
fn comparing_a_replaced_folder_keeps_rename_pairs() {
    for queued in [false, true] {
        let sb = Sandbox::new();
        sb.write("P/a.md", "a");
        sb.write("P/gone.md", "g");
        let mut d = Driven::installed(&sb);
        // P の名前を変えて戻す間に gone.md が消え、その後で a.md の名前が変わった
        fs::remove_file(sb.path("P/gone.md")).unwrap();
        fs::rename(sb.path("P/a.md"), sb.path("P/b.md")).unwrap();
        d.send(renamed_pair("P", "T"), 0);
        d.send(renamed_pair("T", "P"), 0);
        let pair = renamed_pair("P/a.md", "P/b.md");
        if queued {
            d.tx.send(Msg::Raw(pair)).unwrap();
        } else {
            d.send(pair, 10);
        }
        d.tick(200);
        if queued {
            assert_eq!(d.recorder.changes(), []);
            assert_eq!(ops_text(&d.worker.batch.ops), [r#"Replaced("P")"#]);
            d.pump(210);
            d.tick(400);
        }
        assert_eq!(
            d.recorder.changes(),
            [
                renamed("P/a.md", "P/b.md", EntryKind::Note, ChangeOrigin::External),
                ext_removed("P/gone.md", EntryKind::Note),
            ],
            "{queued}"
        );
        assert_snapshot_is_actual(&d);
        assert!(d.worker.batch.is_empty());
    }
}

/// 替わったフォルダの中身を読めないときは、列の処理の後に比べる形のまま調べ直す。上限を超えたらゆっくりの調べ直しに
/// 入り、再走査の途中なら、比べるまで `finished` を送らない
#[cfg(windows)]
#[test]
fn unreadable_replaced_folder_is_compared_later() {
    let sb = Sandbox::new();
    sb.write("P/old.md", "old");
    sb.write("P/a.md", "a");
    let mut d = Driven::installed(&sb);
    swap_folder(&sb, "P", &[("new.md", "new"), ("a.md", "a")]);
    let held = hold_folder(&sb.path("P"));
    set_unresolved(&mut d, &[]);
    d.worker
        .retries
        .insert(Worker::tree_key("P"), MAX_RETRIES - 1);
    d.send(records(&[(Action::Removed, "P"), (Action::Added, "P")]), 0);
    d.tick(200);
    assert_eq!(d.recorder.changes(), []);
    assert_eq!(ops_text(&d.worker.batch.ops), [r#"Replaced("P")"#]);
    d.tick(400);
    assert_eq!(ops_text_of_stale(&d), [r#"Replaced("P")"#]);
    assert_eq!(unresolved(&d), [Worker::tree_key("P")]);
    assert_eq!(d.recorder.finished(), 0);
    // 読めるようになった後の記録で比べる。先に届いた名前変更の組は崩さない
    drop(held);
    fs::rename(sb.path("P/a.md"), sb.path("P/b.md")).unwrap();
    d.send(renamed_pair("P/a.md", "P/b.md"), 500);
    d.send(change(Action::Removed, "P"), 500);
    d.tick(700);
    let changes = d.recorder.changes();
    assert_eq!(
        changes[0],
        renamed("P/a.md", "P/b.md", EntryKind::Note, ChangeOrigin::External)
    );
    assert!(changes.contains(&ext_removed("P/old.md", EntryKind::Note)));
    assert!(changes.contains(&ext_created("P/new.md", EntryKind::Note)));
    assert_snapshot_is_actual(&d);
    assert!(d.worker.retries.is_empty());
    assert!(d.worker.stale.is_empty());
    assert_eq!(d.recorder.finished(), 1);
}

/// ゆっくりの調べ直しに入った比較は、新しい記録が無くても、時刻になって読めれば終わる
#[cfg(windows)]
#[test]
fn slow_retry_compares_the_replaced_folder() {
    let sb = Sandbox::new();
    sb.write("P/old.md", "old");
    let mut d = Driven::installed(&sb);
    swap_folder(&sb, "P", &[("new.md", "new")]);
    let held = hold_folder(&sb.path("P"));
    set_unresolved(&mut d, &[]);
    d.worker.retries.insert(Worker::tree_key("P"), MAX_RETRIES);
    d.send(records(&[(Action::Removed, "P"), (Action::Added, "P")]), 0);
    d.tick(200);
    assert_eq!(ops_text_of_stale(&d), [r#"Replaced("P")"#]);
    assert_eq!(d.recorder.finished(), 0);
    drop(held);
    // 5 秒は、調べ直しに入った実際の時刻から数える
    d.tick(60_000);
    assert_eq!(
        changes_before_finished(&d.recorder.events()),
        [
            ext_removed("P/old.md", EntryKind::Note),
            ext_created("P/new.md", EntryKind::Note),
        ]
    );
    assert_snapshot_is_actual(&d);
    assert!(d.worker.retries.is_empty());
    assert!(d.worker.stale.is_empty());
    assert_eq!(d.recorder.finished(), 1);
}

/// 替わったフォルダの中に、読めない子フォルダがあるとき。写しに無い子・写しではファイルだった子・写しにある子・
/// 綴りだけが違う子のどれも、読めるようになれば配下まで一覧に合う
#[cfg(windows)]
#[test]
fn unreadable_child_of_a_replaced_folder_is_compared_later() {
    for old_child in [
        None,
        Some("P/sub"),
        Some("P/sub/old.md"),
        Some("P/Sub/old.md"),
    ] {
        let sb = Sandbox::new();
        sb.write("P/keep.md", "k");
        if let Some(rel) = old_child {
            sb.write(rel, "old");
        }
        let mut d = Driven::installed(&sb);
        let entries = d.vault.scan().unwrap().entries;
        swap_folder(&sb, "P", &[("new.md", "new")]);
        sb.write("P/sub/n.md", "n");
        let held = hold_folder(&sb.path("P/sub"));
        d.send(records(&[(Action::Removed, "P"), (Action::Added, "P")]), 0);
        d.tick(200);
        let changes = d.recorder.changes();
        assert!(changes.contains(&ext_removed("P/keep.md", EntryKind::Note)));
        assert!(changes.contains(&ext_created("P/new.md", EntryKind::Note)));
        assert!(!d.worker.batch.is_empty(), "{old_child:?}");
        drop(held);
        d.tick(400);
        assert_snapshot_is_actual(&d);
        assert_eq!(Model::replay(&entries, &d.recorder), actual(&d.vault));
        assert!(d.worker.batch.is_empty(), "{old_child:?}");
        assert!(d.worker.retries.is_empty(), "{old_child:?}");
    }
}

/// 外部で消えたフォルダと同じ名前でアプリがフォルダを作ると、古い配下の `removed`（外部）を、アプリの `created` の
/// 前に送る。照合がフォルダを読む直前にアプリが作ったとき（差し込み口）も、古い配下は残らない
#[test]
fn app_folder_with_the_name_of_a_removed_folder_drops_the_old_contents() {
    for in_gap in [false, true] {
        let sb = Sandbox::new();
        sb.write("P/x.md", "x");
        sb.write("P/sub/y.md", "y");
        let mut d = Driven::installed(&sb);
        fs::rename(sb.path("P"), sb.base.join("outside/old")).unwrap();
        let app = VaultChange::Created {
            path: vp("P"),
            kind: EntryKind::Folder,
            origin: ChangeOrigin::App,
            modified: None,
            created: None,
        };
        let create = {
            let (shared, tx) = (Arc::clone(&d.worker.shared), d.tx.clone());
            let (dir, app) = (sb.path("P"), app.clone());
            move || {
                let op = begin_op(&shared, &tx, &["P"]);
                fs::create_dir(dir).unwrap();
                op.app_changes(vec![app], vec![]);
            }
        };
        d.send(change(Action::Removed, "P"), 0);
        if in_gap {
            let fired = d.gap_once(Gap::Reconcile, "P", create);
            d.tick(200);
            assert!(fired.load(Ordering::SeqCst));
            assert_eq!(d.recorder.changes(), []);
            d.pump(210);
        } else {
            create();
            d.pump(50);
        }
        let expected = [
            ext_removed("P/sub", EntryKind::Folder),
            ext_removed("P/x.md", EntryKind::Note),
            app,
        ];
        assert_eq!(d.recorder.changes(), expected, "{in_gap}");
        d.send(change(Action::Added, "P"), 220);
        d.tick(500);
        assert_eq!(d.recorder.changes(), expected, "{in_gap}");
        assert_snapshot_is_actual(&d);
        assert!(d.worker.batch.is_empty());
    }
}

/// 外部で消えたフォルダの名前へアプリがノートを動かしたときも同じ。移動先そのものの `removed` は送らない
/// （画面のタブがもう移動先に付け替わっていると、消失として扱われる）
#[test]
fn app_move_onto_the_name_of_a_removed_folder_drops_the_old_contents() {
    let sb = Sandbox::new();
    sb.write("P.md/x.md", "x");
    sb.write("q.md", "q");
    let mut d = Driven::installed(&sb);
    fs::rename(sb.path("P.md"), sb.base.join("outside/old")).unwrap();
    d.send(change(Action::Removed, "P.md"), 0);
    d.app_rename(&sb, "q.md", "P.md")();
    d.pump(50);
    d.send(renamed_pair("q.md", "P.md"), 60);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            ext_removed("P.md/x.md", EntryKind::Note),
            renamed("q.md", "P.md", EntryKind::Note, ChangeOrigin::App),
        ]
    );
    assert_snapshot_is_actual(&d);
}

/// 外部で消えたフォルダの名前へアプリがフォルダを動かしたときは、移動先の照合が古い配下を消す。動かした項目と同じ
/// パスの `removed` は送らない（画面のタブがもう移動先に付け替わっていると、消失として扱われる）
#[test]
fn app_folder_move_onto_the_name_of_a_removed_folder_keeps_the_moved_paths() {
    let sb = Sandbox::new();
    sb.write("A/x.md", "a");
    sb.write("B/x.md", "b");
    sb.write("B/old.md", "old");
    let mut d = Driven::installed(&sb);
    fs::rename(sb.path("B"), sb.base.join("outside/old")).unwrap();
    d.send(change(Action::Removed, "B"), 0);
    let op = d.begin(&["A", "B"]);
    fs::rename(sb.path("A"), sb.path("B")).unwrap();
    let app = renamed("A", "B", EntryKind::Folder, ChangeOrigin::App);
    op.app_changes(vec![app.clone()], vec![]);
    d.pump(50);
    d.send(renamed_pair("A", "B"), 60);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [app, ext_removed("B/old.md", EntryKind::Note)]
    );
    assert_snapshot_is_actual(&d);
}

/// アプリの、大文字と小文字だけのフォルダの名前変更では、配下を消さない
#[test]
fn app_case_only_folder_rename_keeps_the_contents() {
    let sb = Sandbox::new();
    sb.write("work/a.md", "a");
    let mut d = Driven::installed(&sb);
    let op = d.begin(&["work", "Work"]);
    fs::rename(sb.path("work"), sb.path("Work")).unwrap();
    let app = renamed("work", "Work", EntryKind::Folder, ChangeOrigin::App);
    op.app_changes(vec![app.clone()], vec![]);
    d.pump(10);
    d.send(renamed_pair("work", "Work"), 20);
    d.tick(300);
    assert_eq!(d.recorder.changes(), [app]);
    assert_snapshot_is_actual(&d);
}

// ───────────── 未解決のキーを解く処理が無くなったとき（WX5） ─────────────

/// ゆっくりの調べ直しの時刻に、あふれの印が付いていると、まとめに移した処理が捨てられる。読めるようになって
/// いれば、もう一度調べ直して、記録が足されなくても `finished` が 1 回届く（形 A）
#[cfg(windows)]
#[test]
fn unresolved_folder_dropped_by_an_overflow_is_retried() {
    let sb = Sandbox::new();
    sb.write("D/a.md", "a");
    let mut d = Driven::installed(&sb);
    let held = hold_folder(&sb.path("D"));
    let tree = Worker::tree_key("D");
    d.worker.retries.insert(tree.clone(), MAX_RETRIES);
    d.send(Raw::Overflow, 0);
    d.tick(200);
    assert_eq!(unresolved(&d), std::slice::from_ref(&tree));
    assert_eq!(ops_text_of_stale(&d), [r#"Tree("D")"#]);

    // 期限の前に読めるようになり、期限の直前にあふれる
    drop(held);
    let at = d.worker.stale_at.unwrap();
    assert!(d.worker.handle(Msg::Raw(Raw::Overflow), at));
    let from = Instant::now();
    d.worker.tick(at);
    assert_eq!(unresolved(&d), [tree]);
    assert_eq!(ops_text_of_stale(&d), [r#"Replaced("D")"#]);
    let again = d.worker.stale_at.unwrap();
    // 5 秒は、入れ直した時から数える
    assert!(from + STALE_INTERVAL <= again && again <= Instant::now() + STALE_INTERVAL);
    assert_eq!(d.recorder.finished(), 0);

    d.worker.tick(again);
    assert_eq!(d.recorder.finished(), 1);
    assert!(!d.rescanning());
    assert_snapshot_is_actual(&d);
    assert!(d.worker.stale.is_empty() && d.worker.retries.is_empty());
    assert_eq!(d.worker.next_wake(), None);
}

/// 再走査の途中で、ゆっくりの調べ直しの子フォルダと、親フォルダの比較が同じ回に入り、親が先に子の配下まで
/// 比べても、子のキーを調べ直して `finished` が届く（形 B）
#[test]
fn unresolved_child_compared_with_its_parent_is_retried() {
    let sb = Sandbox::new();
    sb.write("P/sub/a.md", "a");
    let mut d = Driven::installed(&sb);
    let tree = Worker::tree_key("P/sub");
    set_unresolved(&mut d, &[&tree]);
    d.worker
        .stale
        .insert(tree.clone(), Op::Replaced("P/sub".into()));
    d.worker.stale_at = Some(d.at(300));
    d.send(
        records(&[(Action::Removed, "P"), (Action::Added, "P")]),
        200,
    );
    d.tick(300);
    assert_eq!(unresolved(&d), [tree]);
    assert_eq!(ops_text_of_stale(&d), [r#"Replaced("P/sub")"#]);
    assert_eq!(d.recorder.finished(), 0);
    let at = d.worker.stale_at.unwrap();
    d.worker.tick(at);
    assert_eq!(d.recorder.finished(), 1);
    assert_eq!(d.recorder.changes(), []);
}

/// 解く処理の無いキーは、項目が写しにあってもなくても、ディスクにあってもなくても、1 回の調べ直しで解ける。
/// 写しに無い項目がディスクにあれば、一覧に加わる
#[test]
fn every_kind_of_unresolved_key_is_retried() {
    let sb = Sandbox::new();
    sb.write("Dir/Note.md", "n");
    sb.write("gone.md", "g");
    sb.write("gone/x.md", "x");
    let snapshot = Driven::installed(&sb).worker.snapshot;
    fs::remove_file(sb.path("gone.md")).unwrap();
    fs::rename(sb.path("gone"), sb.base.join("outside/gone")).unwrap();
    sb.write("New/child.md", "c");
    let trees = ["Dir", "gone", "New", "never"].map(Worker::tree_key);
    let mut keys = vec!["dir", "dir/note.md", "gone.md", "new/child.md", "never.md"];
    keys.extend(trees.iter().map(String::as_str));
    for k in keys {
        let mut one = Driven::installed(&sb);
        one.worker.snapshot = snapshot.clone();
        set_unresolved(&mut one, &[k]);
        one.worker.deadline = Some(one.at(0));
        one.tick(0);
        assert_eq!(unresolved(&one), [k]);
        assert_eq!(one.worker.stale.len(), 1, "{k:?}");
        let at = one.worker.stale_at.unwrap();
        one.worker.tick(at);
        assert_eq!(one.recorder.finished(), 1, "{k:?}");
        assert_eq!(one.worker.next_wake(), None, "{k:?}");
        if k.starts_with("new") {
            assert!(one.worker.snapshot.contains_key("new/child.md"), "{k:?}");
        }
    }
}

/// もう待っている処理と、その時刻は変えない。処理の無いキーは、同じ時刻に一緒に調べる
#[test]
fn reserving_unresolved_keys_keeps_the_waiting_retry() {
    let sb = Sandbox::new();
    sb.write("D/a.md", "a");
    sb.write("b.md", "b");
    let mut d = Driven::installed(&sb);
    let tree = Worker::tree_key("D");
    set_unresolved(&mut d, &[&tree, "b.md"]);
    // 作り直すと `Replaced("D")` になるので、上書きすれば分かる
    d.worker.stale.insert(tree, Op::Tree("D".into()));
    d.worker.stale_at = Some(d.at(700));
    d.worker.deadline = Some(d.at(0));
    d.tick(0);
    assert_eq!(d.worker.stale_at, Some(d.at(700)));
    assert_eq!(ops_text_of_stale(&d), [r#"Path("b.md")"#, r#"Tree("D")"#]);
    assert_eq!(d.worker.deadline, None);
    d.tick(700);
    assert_eq!(d.recorder.finished(), 1);
}

/// 調べ直してもまだ読めなければ、`finished` を送らずに、5 秒ごとの調べ直しを続ける
#[test]
fn reserved_key_waits_until_it_can_be_read() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    set_unresolved(&mut d, &["a.md"]);
    d.worker.retries.insert("a.md".into(), MAX_RETRIES + 1);
    d.worker.probe_errors.insert("a.md".into());
    d.worker.deadline = Some(d.at(0));
    d.tick(0);
    let at = d.worker.stale_at.unwrap();
    d.worker.tick(at);
    assert_eq!(ops_text_of_stale(&d), [r#"Path("a.md")"#]);
    assert_eq!(d.recorder.finished(), 0);
    d.worker.probe_errors.clear();
    let at = d.worker.stale_at.unwrap();
    d.worker.tick(at);
    assert_eq!(d.recorder.finished(), 1);
}

// ───────────── 名前変更が removed と created に分かれないこと（WX6） ─────────────

/// 照合の前の一覧に、届いた通知を当てはめると、ディスクの一覧になる
fn assert_replay_is_actual(entries: &[FileEntry], d: &Driven) {
    assert_eq!(Model::replay(entries, &d.recorder), actual(&d.vault));
    assert_snapshot_is_actual(d);
}

/// ノートを書き換えた記録と名前を変えた記録が同じまとめに入っても、`renamed` を送る。内容が変わっていれば、
/// 新名の `modified` が続く
#[test]
fn edit_then_rename_in_one_batch_is_a_rename() {
    for edited in [true, false] {
        let sb = Sandbox::new();
        sb.write("a.md", "v0");
        let mut d = Driven::installed(&sb);
        let entries = snapshot_entries(&d);
        if edited {
            sb.write("a.md", "v1-external-edit");
        }
        fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
        d.send(change(Action::Modified, "a.md"), 0);
        d.send(renamed_pair("a.md", "b.md"), 10);
        d.tick(200);
        let mut expected = vec![renamed(
            "a.md",
            "b.md",
            EntryKind::Note,
            ChangeOrigin::External,
        )];
        if edited {
            expected.push(ext_modified(&sb, "b.md"));
        }
        assert_eq!(d.recorder.changes(), expected, "{edited}");
        assert_replay_is_actual(&entries, &d);
        assert!(d.worker.batch.is_empty());
    }
}

/// フォルダの名前を変えた記録と、中のノートの名前を変えた記録が同じまとめに入っても、どちらも `renamed` を送る
#[test]
fn folder_rename_then_child_rename_in_one_batch_are_renames() {
    for edited in [true, false] {
        let sb = Sandbox::new();
        sb.write("D/a.md", "a");
        sb.write("D/gone.md", "g");
        let mut d = Driven::installed(&sb);
        let entries = snapshot_entries(&d);
        fs::rename(sb.path("D"), sb.path("E")).unwrap();
        fs::remove_file(sb.path("E/gone.md")).unwrap();
        fs::rename(sb.path("E/a.md"), sb.path("E/f.md")).unwrap();
        if edited {
            sb.write("E/f.md", "edited");
        }
        d.send(renamed_pair("D", "E"), 0);
        d.send(change(Action::Removed, "E/gone.md"), 5);
        d.send(renamed_pair("E/a.md", "E/f.md"), 10);
        d.tick(200);
        let mut expected = vec![
            renamed("D", "E", EntryKind::Folder, ChangeOrigin::External),
            ext_removed("E/gone.md", EntryKind::Note),
            renamed("E/a.md", "E/f.md", EntryKind::Note, ChangeOrigin::External),
        ];
        if edited {
            expected.push(ext_modified(&sb, "E/f.md"));
        }
        assert_eq!(d.recorder.changes(), expected, "{edited}");
        assert_replay_is_actual(&entries, &d);
    }
}

/// 中のノートを書き換えた記録と、フォルダの名前を変えた記録が同じまとめに入っても、フォルダの `renamed` を送る。
/// 配下の追加・削除・書き換えは、新しいパスで届く
#[test]
fn child_edit_then_folder_rename_in_one_batch_is_a_rename() {
    let sb = Sandbox::new();
    sb.write("D/x.md", "v0");
    sb.write("D/gone.md", "g");
    sb.write("D/sub/keep.md", "k");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    sb.write("D/x.md", "v1-external-edit");
    sb.write("D/new.md", "n");
    fs::remove_file(sb.path("D/gone.md")).unwrap();
    fs::rename(sb.path("D"), sb.path("E")).unwrap();
    d.send(change(Action::Modified, "D/x.md"), 0);
    d.send(change(Action::Added, "D/new.md"), 5);
    d.send(change(Action::Removed, "D/gone.md"), 5);
    d.send(renamed_pair("D", "E"), 10);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("D", "E", EntryKind::Folder, ChangeOrigin::External),
            ext_removed("E/gone.md", EntryKind::Note),
            ext_created("E/new.md", EntryKind::Note),
            ext_modified(&sb, "E/x.md"),
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// 中のノートの書き換え、フォルダの名前変更、中のノートの名前変更が同じまとめに続いても、どちらも `renamed` を送る
#[test]
fn child_edit_folder_rename_and_child_rename_in_one_batch() {
    let sb = Sandbox::new();
    sb.write("D/x.md", "v0");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    sb.write("D/x.md", "v1-external-edit");
    fs::rename(sb.path("D"), sb.path("E")).unwrap();
    fs::rename(sb.path("E/x.md"), sb.path("E/y.md")).unwrap();
    d.send(change(Action::Modified, "D/x.md"), 0);
    d.send(renamed_pair("D", "E"), 10);
    d.send(renamed_pair("E/x.md", "E/y.md"), 20);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("D", "E", EntryKind::Folder, ChangeOrigin::External),
            renamed("E/x.md", "E/y.md", EntryKind::Note, ChangeOrigin::External),
            ext_modified(&sb, "E/y.md"),
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// 新しいフォルダの照合が新名を先に加えても、組にする。フォルダの `created` は `renamed` より前に残る
#[test]
fn rename_into_a_new_folder_after_an_edit_is_a_rename() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    fs::create_dir(sb.path("D")).unwrap();
    fs::rename(sb.path("a.md"), sb.path("D/a.md")).unwrap();
    d.send(change(Action::Modified, "a.md"), 0);
    d.send(change(Action::Added, "D"), 10);
    d.send(renamed_pair("a.md", "D/a.md"), 20);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            ext_created("D", EntryKind::Folder),
            renamed("a.md", "D/a.md", EntryKind::Note, ChangeOrigin::External),
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// 前からある名前へ上書きする名前変更は、書き換えの記録が前にあっても無くても `renamed` にしない
#[test]
fn edit_then_rename_onto_a_known_note_is_not_a_rename() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    sb.write("b.md", "b");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    d.send(change(Action::Modified, "a.md"), 0);
    d.send(renamed_pair("a.md", "b.md"), 10);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            ext_removed("a.md", EntryKind::Note),
            ext_modified(&sb, "b.md")
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// 旧名の `removed` が、親フォルダの `removed` にまとまっていれば、組にしない（親だけを取り消せない）
#[test]
fn rename_out_of_a_removed_folder_stays_split() {
    let sb = Sandbox::new();
    sb.write("D/x.md", "x");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    fs::rename(sb.path("D/x.md"), sb.path("out.md")).unwrap();
    fs::remove_dir(sb.path("D")).unwrap();
    d.send(change(Action::Modified, "D/x.md"), 0);
    d.send(renamed_pair("D/x.md", "out.md"), 10);
    d.send(change(Action::Removed, "D"), 20);
    d.tick(200);
    assert_eq!(
        d.recorder.changes(),
        [
            ext_removed("D", EntryKind::Folder),
            ext_created("out.md", EntryKind::Note)
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// 書き換え中で組を後回しにしたら、同じ回の後ろにある、旧名・新名・その配下の `Path` も後回しにする。
/// ほかのパスは待たせない
#[test]
fn records_after_a_deferred_pair_wait_for_it() {
    for (busy, folder) in [("a", false), ("b", false), ("a", true), ("b", true)] {
        let sb = Sandbox::new();
        let kind = if folder {
            sb.write("a/x.md", "v0");
            EntryKind::Folder
        } else {
            sb.write("a", "v0");
            EntryKind::File
        };
        sb.write("other.md", "o");
        let mut d = Driven::installed(&sb);
        let entries = snapshot_entries(&d);
        fs::rename(sb.path("a"), sb.path("b")).unwrap();
        let edited = if folder { "b/x.md" } else { "b" };
        sb.write(edited, "v1-external-edit");
        sb.write("other.md", "o-edited");
        let op = d.begin(&[busy]);
        d.send(renamed_pair("a", "b"), 0);
        d.send(change(Action::Modified, "a"), 10);
        d.send(change(Action::Modified, edited), 10);
        d.send(change(Action::Modified, "other.md"), 20);
        d.tick(200);
        assert_eq!(d.recorder.changes(), [ext_modified(&sb, "other.md")]);
        drop(op);
        d.pump(210);
        d.recorder.clear();
        d.tick(400);
        assert_eq!(
            d.recorder.changes(),
            [
                renamed("a", "b", kind, ChangeOrigin::External),
                ext_modified(&sb, edited),
            ],
            "{busy} {folder}"
        );
        assert_replay_is_actual(&entries, &d);
        assert!(d.worker.batch.is_empty());
    }
}

/// 書き換えの記録だけが届いた項目が無くなっていれば、名前変更の記録を 1 回だけ待つ。次のまとめに組が届けば
/// `renamed` を、何も届かなければ `removed` を送る
#[test]
fn missing_item_waits_once_for_its_rename_record() {
    for (from, to, note, kind) in [
        ("a.md", "b.md", "a.md", EntryKind::Note),
        ("D", "E", "D/x.md", EntryKind::Folder),
    ] {
        for arrives in [true, false] {
            let sb = Sandbox::new();
            sb.write(note, "v0");
            let mut d = Driven::installed(&sb);
            let entries = snapshot_entries(&d);
            sb.write(note, "v1-external-edit");
            fs::rename(sb.path(from), sb.path(to)).unwrap();
            d.send(change(Action::Modified, note), 0);
            d.tick(200);
            assert_eq!(d.recorder.changes(), [], "{from} {arrives}");
            if arrives {
                d.send(renamed_pair(from, to), 210);
            }
            d.tick(400);
            if arrives {
                assert_eq!(
                    d.recorder.changes(),
                    [
                        renamed(from, to, kind, ChangeOrigin::External),
                        ext_modified(&sb, &note.replacen(from, to, 1)),
                    ]
                );
                assert_replay_is_actual(&entries, &d);
            } else {
                assert_eq!(d.recorder.changes(), [ext_removed(from, kind)]);
            }
            assert!(d.worker.batch.is_empty());
        }
    }
}

/// 待っている間に書き換えの記録がまた届いても、もう一度は待たない
#[test]
fn another_edit_record_does_not_extend_the_wait() {
    let sb = Sandbox::new();
    sb.write("a.md", "a");
    let mut d = Driven::installed(&sb);
    fs::remove_file(sb.path("a.md")).unwrap();
    d.send(change(Action::Modified, "a.md"), 0);
    d.tick(200);
    assert_eq!(d.recorder.changes(), []);
    d.send(change(Action::Modified, "a.md"), 210);
    d.tick(400);
    assert_eq!(d.recorder.changes(), [ext_removed("a.md", EntryKind::Note)]);
    assert!(d.worker.batch.is_empty());
}

/// 名前を変えたフォルダの子が、走査の後、内容を読む前に名前を変えても、組が届くのを待つ
#[test]
fn child_renamed_between_the_scan_and_the_read_is_a_rename() {
    let sb = Sandbox::new();
    sb.write("D/a.md", "a");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    fs::rename(sb.path("D"), sb.path("E")).unwrap();
    let (from, to) = (sb.path("E/a.md"), sb.path("E/f.md"));
    d.gap_once(Gap::Fingerprint, "E/a.md", move || {
        fs::rename(from, to).unwrap();
    });
    d.send(renamed_pair("D", "E"), 0);
    d.tick(200);
    d.send(renamed_pair("E/a.md", "E/f.md"), 210);
    d.tick(400);
    let ext = ChangeOrigin::External;
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("D", "E", EntryKind::Folder, ext),
            renamed("E/a.md", "E/f.md", EntryKind::Note, ext),
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// フォルダの名前を変えた後、無くなった子の記録がまだ届いていなければ、配下の照合を 1 回だけ待つ
#[test]
fn renamed_folder_waits_once_for_the_records_of_its_children() {
    for arrives in [true, false] {
        let sb = Sandbox::new();
        sb.write("D/a.md", "a");
        let mut d = Driven::installed(&sb);
        let entries = snapshot_entries(&d);
        fs::rename(sb.path("D"), sb.path("E")).unwrap();
        fs::rename(sb.path("E/a.md"), sb.path("E/f.md")).unwrap();
        let ext = ChangeOrigin::External;
        let mut expected = vec![renamed("D", "E", EntryKind::Folder, ext)];
        d.send(renamed_pair("D", "E"), 0);
        d.tick(200);
        assert_eq!(d.recorder.changes(), expected);
        if arrives {
            d.send(renamed_pair("E/a.md", "E/f.md"), 210);
            expected.push(renamed("E/a.md", "E/f.md", EntryKind::Note, ext));
        } else {
            expected.push(ext_removed("E/a.md", EntryKind::Note));
            expected.push(ext_created("E/f.md", EntryKind::Note));
        }
        d.tick(400);
        assert_eq!(d.recorder.changes(), expected, "{arrives}");
        assert_replay_is_actual(&entries, &d);
        assert!(d.worker.batch.is_empty());
    }
}

/// フォルダの綴りだけを変えたときも、フォルダ自身の旧名の記録を、子の記録とは数えない
#[test]
fn case_only_renamed_folder_waits_for_the_records_of_its_children() {
    for vanishes in [false, true] {
        let sb = Sandbox::new();
        sb.write("Dir/a.md", "a");
        let mut d = Driven::installed(&sb);
        let entries = snapshot_entries(&d);
        fs::rename(sb.path("Dir"), sb.path("dir")).unwrap();
        let (from, to) = (sb.path("dir/a.md"), sb.path("dir/b.md"));
        if vanishes {
            d.gap_once(Gap::Fingerprint, "dir/a.md", move || {
                fs::rename(from, to).unwrap();
            });
        } else {
            fs::rename(from, to).unwrap();
        }
        d.send(renamed_pair("Dir", "dir"), 0);
        d.tick(200);
        d.send(renamed_pair("dir/a.md", "dir/b.md"), 210);
        d.tick(400);
        let ext = ChangeOrigin::External;
        assert_eq!(
            d.recorder.changes(),
            [
                renamed("Dir", "dir", EntryKind::Folder, ext),
                renamed("dir/a.md", "dir/b.md", EntryKind::Note, ext),
            ],
            "{vanishes}"
        );
        assert_replay_is_actual(&entries, &d);
    }
}

/// 組を戻せるかは、旧名と新名の、上と配下の変更だけで決まる。名前の頭が同じだけの項目の変更は関係しない
#[test]
fn split_pair_looks_only_at_changes_above_and_below_the_pair() {
    let folder = |path: &str| ext_created(path, EntryKind::Folder);
    let note = |path: &str| ext_created(path, EntryKind::Note);
    let split = |changes: Vec<VaultChange>, added: bool| {
        let mut out = Out::default();
        out.gone.insert("p/a".into(), Vec::new());
        for change in changes {
            out.push(change);
        }
        out.split_pair("p/a", "q/b", added)
    };
    let gone = || ext_removed("p/a", EntryKind::Folder);
    // 旧名の後ろに、頭が同じだけの項目（`/` の前と後ろの文字）の変更がある
    let near_names = vec![gone(), note("p/a-x.md"), note("p/a.md"), note("p/a0.md")];
    assert_eq!(split(near_names, false), Some(HashSet::from([0])));
    // 旧名の配下か上の変更があれば戻さない
    assert_eq!(split(vec![gone(), note("p/a/x/y.md")], false), None);
    assert_eq!(split(vec![gone(), folder("p")], false), None);
    // 新名は、配下の追加ごと取り除く
    let added = vec![
        folder("q/b"),
        note("q/b/x/y.md"),
        note("q/b0.md"),
        gone(),
        note("q/b/z.md"),
    ];
    assert_eq!(split(added, true), Some(HashSet::from([0, 1, 3, 4])));
    // 新名の配下に、追加と書き換えのほかの変更があれば戻さない
    let left = ext_removed("q/b/x.md", EntryKind::Note);
    assert_eq!(split(vec![folder("q/b"), left, gone()], true), None);
}

/// 前の処理が旧名を消した後で、組が書き換え中になって後回しになっても、`removed` を送らず、次の回に `renamed` を送る
#[test]
fn split_pair_is_restored_when_it_is_deferred() {
    let sb = Sandbox::new();
    sb.write("a.md", "v0");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    sb.write("a.md", "v1-external-edit");
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    let op = Arc::new(Mutex::new(None));
    let started = Arc::clone(&op);
    let (shared, tx) = (Arc::clone(&d.worker.shared), d.tx.clone());
    d.gap_once(Gap::Rename, "b.md", move || {
        *lock(&started) = Some(begin_op(&shared, &tx, &["a.md"]));
    });
    d.send(change(Action::Modified, "a.md"), 0);
    d.send(renamed_pair("a.md", "b.md"), 10);
    d.tick(200);
    assert_eq!(d.recorder.changes(), []);
    drop(lock(&op).take());
    d.pump(210);
    d.tick(400);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("a.md", "b.md", EntryKind::Note, ChangeOrigin::External),
            ext_modified(&sb, "b.md"),
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// 旧名を調べている間に名前が変わり、新名の実体が見つかっても、新名を先に加えず、組が届くのを待つ
#[test]
fn item_renamed_while_it_is_probed_waits_for_its_rename_record() {
    let sb = Sandbox::new();
    sb.write("a.md", "v0");
    let mut d = Driven::installed(&sb);
    let entries = snapshot_entries(&d);
    sb.write("a.md", "v1-external-edit");
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    d.worker.probe_aliases.insert("a.md".into(), "b.md".into());
    d.send(change(Action::Modified, "a.md"), 0);
    d.tick(200);
    assert_eq!(d.recorder.changes(), []);
    d.worker.probe_aliases.clear();
    d.send(renamed_pair("a.md", "b.md"), 210);
    d.tick(400);
    assert_eq!(
        d.recorder.changes(),
        [
            renamed("a.md", "b.md", EntryKind::Note, ChangeOrigin::External),
            ext_modified(&sb, "b.md"),
        ]
    );
    assert_replay_is_actual(&entries, &d);
}

/// 本物の監視で、書き換えと名前変更を続けて行っても、名前変更が `renamed` で届く
#[cfg(windows)]
#[test]
fn renames_next_to_other_changes_are_reported_as_renames() {
    let sb = Sandbox::new();
    sb.write("a.md", "v0");
    sb.write("D/a.md", "a");
    sb.write("F/x.md", "v0");
    let (vault, watchers, recorder, entries) = open_watched(&sb, Options::default());
    sb.write("a.md", "v1-external-edit");
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    fs::rename(sb.path("D"), sb.path("E")).unwrap();
    fs::rename(sb.path("E/a.md"), sb.path("E/f.md")).unwrap();
    sb.write("F/x.md", "v1-external-edit");
    fs::rename(sb.path("F"), sb.path("G")).unwrap();
    settle_idle(&watchers, &recorder);
    let changes = recorder.changes();
    for (from, to, kind) in [
        ("a.md", "b.md", EntryKind::Note),
        ("D", "E", EntryKind::Folder),
        ("E/a.md", "E/f.md", EntryKind::Note),
        ("F", "G", EntryKind::Folder),
    ] {
        assert!(
            changes.contains(&renamed(from, to, kind, ChangeOrigin::External)),
            "{from} -> {to}: {changes:?}"
        );
    }
    assert_eq!(Model::replay(&entries, &recorder), actual(&vault));
}

// WX1F：本物の監視での再現の試験（どれも `#[ignore]`）
#[cfg(windows)]
pub(super) mod repro;
