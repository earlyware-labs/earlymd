//! 再走査が終わらない（`finished` が届かない）形の再現の試験（WX1A で書き、WX5 で B を足した）。
//!
//! 読み取りの設定は製品の既定のまま使い、あふれは本物の書き込みで起こす。長いパスの除外フォルダへ続けて書くと、
//! 1 件の記録が大きいので、64 KiB のバッファでもあふれる。記録、処理の順、時刻は差し替えない。処理役の状態は
//! [`Observation`] に書き写すだけで、変えない。
//!
//! 操作を終えてから最長 30 秒待ち、監視を止めるときにまだ再走査の途中なら「起きた」とする。まとめにもゆっくりの
//! 調べ直しにも処理が残っていない「処理が無い」と、処理が残っている「時間切れ」は、分けて書き出す。

use super::*;
use crate::index::{sync::IndexedSink, IndexSink, Indexes};
use crate::ipc::events::IndexReadyPayload;
use crate::vault::CurrentVault;

/// 処理役の状態の写し
#[derive(Default)]
pub(crate) struct Observation {
    log: Vec<String>,
    overflow: usize,
    /// 未解決のキーの数の最大
    peak: usize,
    rescanning: bool,
    unresolved: Vec<String>,
    /// ゆっくりの調べ直しに入っている処理と、次の時刻
    stale: Vec<String>,
    stale_at: Option<Instant>,
    /// まとめかゆっくりの調べ直しに、処理が残っているか
    pending: bool,
    /// 処理を入れ直したキー（入れ直した順。[`Worker::reserve_unresolved`] が書く）
    pub(in crate::watcher) reserved: Vec<String>,
    /// 一度でも未解決になったキー
    seen: HashSet<String>,
    snapshot: Vec<FileEntry>,
}

impl Observation {
    /// 知らせを処理する前に呼ばれる
    pub(crate) fn receive(&mut self, w: &Worker, msg: &Msg) {
        match msg {
            Msg::Raw(Raw::Changes(rows)) => {
                for row in rows.iter().filter(|r| !r.rel.starts_with(".load")) {
                    self.log.push(format!("{:?} {}", row.action, row.rel));
                }
            }
            Msg::Raw(Raw::Overflow) => {
                self.overflow += 1;
                self.log.push("あふれ".into());
            }
            Msg::Raw(Raw::Error(message)) => self.log.push(format!("エラー {message}")),
            Msg::Finish { keys, .. } => self.log.push(format!("操作の終わり {keys:?}")),
            Msg::Stop => {
                self.look(w);
                self.snapshot = w.snapshot.values().map(listed).collect();
            }
            Msg::Install(_) | Msg::Fill(_) => {}
        }
    }

    /// 1 回の照合の後に呼ばれる
    pub(crate) fn flushed(&mut self, w: &Worker) {
        self.look(w);
        self.log.push(format!(
            "照合 -> まとめ {:?} ゆっくり {:?} 未解決 {:?}",
            w.batch.ops, self.stale, self.unresolved
        ));
    }

    fn look(&mut self, w: &Worker) {
        self.rescanning = w.rescan.is_some();
        self.unresolved = w
            .rescan
            .iter()
            .flat_map(|r| r.unresolved.iter().cloned())
            .collect();
        self.unresolved.sort();
        self.seen.extend(self.unresolved.iter().cloned());
        self.peak = self.peak.max(self.unresolved.len());
        self.stale = w.stale.values().map(|op| format!("{op:?}")).collect();
        self.stale_at = w.stale_at;
        self.pending = !w.batch.is_empty() || !w.stale.is_empty();
    }

    /// 解く処理が無いまま、再走査が残っているか
    fn stuck(&self) -> bool {
        self.rescanning && !self.pending
    }
}

struct Ready(Sender<IndexReadyPayload>);

impl IndexSink for Ready {
    fn ready(&self, payload: IndexReadyPayload) {
        let _ = self.0.send(payload);
    }
}

fn pause(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

/// 製品と同じつなぎ方（索引つき）で開いたノート保管フォルダ
struct Opened {
    indexes: Indexes,
    recorder: Recorder,
    watchers: Watchers,
    vault: Arc<Vault>,
    shared: Arc<Shared>,
    initial: Vec<FileEntry>,
}

impl Opened {
    fn new(sb: &Sandbox) -> Opened {
        let indexes = Indexes::default();
        let recorder = Recorder::default();
        let sink = IndexedSink::new(Box::new(recorder.clone()), indexes.clone());
        let opened =
            crate::vault::open_and_scan_with(sb.dir().to_str().unwrap(), Some(Box::new(sink)))
                .unwrap();
        let current = CurrentVault::default();
        let watchers = Watchers::default();
        let (tx, rx) = mpsc::channel();
        let initial = crate::vault::install_linked(
            opened,
            &current,
            &watchers,
            &indexes,
            Box::new(Ready(tx)),
        )
        .entries;
        let vault = current.get().unwrap();
        let shared = match lock(&watchers.0).as_ref() {
            Some(Current::Watched(session)) => Arc::clone(&session.shared),
            _ => panic!("監視を始められない"),
        };
        shared.observation.get_or_init(Default::default);
        rx.recv_timeout(Duration::from_secs(30)).unwrap();
        Opened {
            indexes,
            recorder,
            watchers,
            vault,
            shared,
            initial,
        }
    }

    fn observe<T>(&self, read: impl FnOnce(&Observation) -> T) -> T {
        read(&lock(self.shared.observation.get().unwrap()))
    }

    /// 再走査が終わるか、解く処理が無いまま 1 秒たつまで待つ（最長 30 秒）。監視を止めて、試行の結果を作る
    fn close(&self, extra: &str) -> Outcome {
        let mut stuck_since: Option<Instant> = None;
        wait_until(Duration::from_secs(30), || {
            if self.observe(Observation::stuck) {
                let since = *stuck_since.get_or_insert_with(Instant::now);
                since.elapsed() >= Duration::from_secs(1)
            } else {
                stuck_since = None;
                !self.watchers.is_rescanning()
            }
        });
        // 最後の操作の記録を照合し終えてから止める（まとめは 200 ミリ秒）
        pause(1000);
        self.watchers.switch(None, &[]);
        let starts = self
            .recorder
            .events()
            .iter()
            .filter(|e| matches!(e, Event::Rescan(VaultRescanPayload::Started { .. })))
            .count();
        let disk = actual(&self.vault);
        let listed = Model::replay(&self.initial, &self.recorder) == disk;
        self.observe(|o| Outcome {
            // `started` に見合う `finished` が届いていなければ、起きた
            hit: o.rescanning || starts != self.recorder.finished(),
            note: format!(
                "終わり方：{}、あふれ {}、started {starts}、finished {}、未解決の最大 {}、残り {:?}、処理を入れ直したキー {:?}、写しが合う {}、一覧が合う {listed}{extra}",
                match (starts, o.rescanning, o.pending) {
                    (0, ..) => "再走査が始まらない",
                    (_, false, _) if starts == self.recorder.finished() => "届いた",
                    (_, false, _) => "通知が足りない",
                    (_, true, false) => "処理が無い",
                    (_, true, true) => "時間切れ",
                },
                o.overflow,
                self.recorder.finished(),
                o.peak,
                o.unresolved,
                o.reserved,
                Model::new(&o.snapshot) == disk,
            ),
            log: o.log.iter().map(|line| format!("    {line}\n")).collect(),
        })
    }
}

/// 外部の操作としての移動。監視か索引がその項目を開いている間は断られることがあるので、2 秒までやり直す
pub(super) fn move_path(from: impl AsRef<std::path::Path>, to: impl AsRef<std::path::Path>) {
    let (from, to) = (from.as_ref(), to.as_ref());
    let limit = Instant::now() + Duration::from_secs(2);
    while let Err(err) = fs::rename(from, to) {
        assert!(Instant::now() < limit, "{from:?} を動かせない: {err}");
        pause(1);
    }
}

/// あふれを起こすための、除外される深いフォルダを作る（記録 1 件の大きさはパスの長さで決まる）
fn deep_folder(sb: &Sandbox) -> PathBuf {
    let load = sb
        .path(".load")
        .join(format!("{}/", "s".repeat(120)).repeat(12));
    fs::create_dir_all(&load).unwrap();
    load
}

/// 4 本のスレッドで続けて書く。除外するフォルダでも、読み取りのバッファには記録が入る
fn burst(dir: &std::path::Path) {
    std::thread::scope(|scope| {
        for i in 0..4 {
            let path = dir.join(format!("sync{i}"));
            scope.spawn(move || {
                for j in 0..80 {
                    fs::write(&path, [j]).unwrap();
                }
            });
        }
    });
}

/// 試行ごとの結果の数を書き出す（起きなかった回も、再走査が始まったかが分かるように）
fn note_all(notes: &Mutex<Vec<String>>, trial: &Trial, outcome: Outcome) -> Outcome {
    lock(notes).push(format!(
        "TRY {} {:.1} ms hit={} {}",
        trial.label,
        trial.delay_us as f64 / 1000.0,
        outcome.hit,
        outcome.note
    ));
    outcome
}

/// 形 A の 1 回。`n` で、2 度目のあふれの時刻と、`new` を戻すかが変わる
fn overflow_while_retrying(n: u64) -> Outcome {
    let sb = Sandbox::new();
    let load = deep_folder(&sb);
    sb.write("a.md", "old");
    sb.write("P.md/x.md", "old");
    sb.write("D/old.md", "old");
    sb.write("long-note-for-sync.md", "old");
    let s = Opened::new(&sb);
    let long = short_name(&sb.path("long-note-for-sync.md"));
    let d = hold_folder(&sb.path("D"));
    sb.write(&long, "revised");
    let file = hold_folder(&sb.path(&long));
    move_path(sb.path("a.md"), sb.path("b.md"));
    burst(&load);
    let start = Instant::now();
    pause(155 + n % 61);
    sb.write("P.md/x.md", "child");
    move_path(sb.path("P.md"), sb.base.join("gone"));
    sb.write("P.md", "file");
    sb.write("new/child.md", "new");
    let child = hold_folder(&sb.path("new/child.md"));
    let parent = hold_folder(&sb.path("new"));

    let path = vp("P.md/x.md");
    let op = s.watchers.begin(&s.vault, std::slice::from_ref(&path));
    let args = SaveNoteArgs {
        path,
        text: "draft".into(),
        bom: false,
        expected: None,
    };
    let _ = save_note_watched(&s.vault, &args, op, &s.indexes);
    pause(5500);
    drop((child, parent, file, d));
    let due = Duration::from_millis(9900 + n % 36 * 10);
    std::thread::sleep(due.saturating_sub(start.elapsed()));
    burst(&load);
    move_path(sb.path("new"), sb.base.join("away"));
    for _ in 0..12 {
        move_path(sb.path("D"), sb.base.join("out"));
        pause(2);
        move_path(sb.base.join("out"), sb.path("D"));
        pause(2);
    }
    if n.is_multiple_of(2) {
        move_path(sb.base.join("away"), sb.path("new"));
    }
    pause(950);
    s.close("")
}

/// 形 A：重い負荷の中で、あふれと、読めないノートとフォルダの調べ直しが重なる（外部の操作と、アプリの保存 1 回）
#[test]
#[ignore = "WX5：本物の監視で再現を試す"]
fn repro_rescan_overflow_while_retrying() {
    let trials = (0..env_number("WX1F_N", 200))
        .map(|i| Trial {
            label: if i % 2 == 0 {
                "new を戻す".into()
            } else {
                "new を戻さない".into()
            },
            // 試行の番号を渡す
            delay_us: i as u64,
        })
        .collect();
    let notes = Mutex::default();
    run_trials(
        "形 A：再走査の途中のあふれで、未解決のキーを解く処理が無くなる（製品の既定の設定）",
        trials,
        env_number("WX1F_THREADS", 10),
        |trial| note_all(&notes, trial, overflow_while_retrying(trial.delay_us)),
    );
    println!("{}", lock(&notes).join("\n"));
}

/// 形 B の 1 回。同じ重なりを、期限ごとに `rounds` 回起こす。再走査の途中で、ゆっくりの調べ直しに入った子フォルダを、期限の `before` 前に放し、同時に親の
/// 名前を変えて戻す。期限は [`Observation`] で読む。読むだけで、処理役の時刻は変えない
fn parent_with_slow_child(before: Duration, rounds: usize) -> Outcome {
    let sb = Sandbox::new();
    let load = deep_folder(&sb);
    sb.write("P/sub/old.md", "old");
    sb.write("held/k.md", "k");
    fs::create_dir_all(sb.base.join("outside/incoming/sub")).unwrap();
    fs::write(sb.base.join("outside/incoming/sub/new.md"), "new").unwrap();
    let s = Opened::new(&sb);
    let limit = Duration::from_secs(30);

    // held を読めなくして、再走査を途中のままにする
    let held = hold_folder(&sb.path("held"));
    let started = (0..60).any(|_| {
        burst(&load);
        wait_until(Duration::from_millis(400), || s.watchers.is_rescanning())
    });
    let held_key = Worker::tree_key("held");
    let waiting = started && wait_until(limit, || s.observe(|o| o.unresolved.contains(&held_key)));
    if !waiting {
        drop(held);
        return s.close("、前提：再走査が始まらないか、held が未解決にならない");
    }

    // P を別のフォルダに入れ替え、その子を読めなくする
    move_path(sb.path("P"), sb.base.join("outside/old-P"));
    move_path(sb.base.join("outside/incoming"), sb.path("P"));
    let sub = hold_folder(&sb.path("P/sub"));
    let sub_key = Worker::tree_key("P/sub");
    let slow = wait_until(limit, || {
        s.observe(|o| {
            o.unresolved.contains(&sub_key) && o.stale.iter().any(|op| op == "Replaced(\"P/sub\")")
        })
    });
    if !slow {
        drop((sub, held));
        return s.close("、前提：P/sub の比較がゆっくりの調べ直しに入らない");
    }
    let mut handles = Some((sub, held));
    let mut late = false;
    let mut last = None;
    for _ in 0..rounds {
        // 前の回より後の、余裕のある期限を待つ
        let mut at = None;
        wait_until(Duration::from_secs(12), || {
            at = s.observe(|o| o.stale_at).filter(|t| {
                Some(*t) != last && t.saturating_duration_since(Instant::now()) > before * 2
            });
            at.is_some()
        });
        let Some(at) = at else {
            drop(handles.take());
            return s.close("、前提：次の期限が無い");
        };
        std::thread::sleep((at - before).saturating_duration_since(Instant::now()));
        drop(handles.take());
        move_path(sb.path("P"), sb.path("T"));
        move_path(sb.path("T"), sb.path("P"));
        late |= Instant::now() > at;
        last = Some(at);
    }
    s.close(if late {
        "、前提：操作が期限に遅れた"
    } else {
        "、前提は成り立った"
    })
}

/// 形 B：再走査の途中で、ゆっくりの調べ直しの子フォルダと、親フォルダの比較が同じ回に入る（外部の操作だけ）
#[test]
#[ignore = "WX5：本物の監視で再現を試す"]
fn repro_rescan_parent_compared_with_a_slow_child() {
    let notes = Mutex::default();
    run_trials(
        "形 B：再走査の途中で、ゆっくりの調べ直しの子フォルダと親フォルダを同じ回で比べる（製品の既定の設定）",
        spread(&[10, 50, 100, 150]),
        env_number("WX1F_THREADS", 16),
        |trial| {
            let before = Duration::from_micros(trial.delay_us);
            note_all(&notes, trial, parent_with_slow_child(before, 1))
        },
    );
    let notes = lock(&notes);
    let met = notes
        .iter()
        .filter(|n| n.contains("前提は成り立った"))
        .count();
    println!("前提が成り立った回: {met}");
    println!("{}", notes.join("\n"));
}

/// 形 B の重なりが 3 回続けて起きても、続かなくなれば再走査が終わるか（外部の操作だけ）
#[test]
#[ignore = "WX5：本物の監視で再現を試す"]
fn repro_rescan_parent_compared_with_a_slow_child_repeatedly() {
    let notes = Mutex::default();
    run_trials(
        "形 B の重なりを、期限ごとに 3 回続ける（製品の既定の設定）",
        (0..env_number("WX1F_STORMS", 5) * 4)
            .map(|i| Trial {
                label: "期限の前".into(),
                delay_us: [50, 100][i % 2] * 1000,
            })
            .collect(),
        env_number("WX1F_THREADS", 10),
        |trial| {
            let before = Duration::from_micros(trial.delay_us);
            note_all(&notes, trial, parent_with_slow_child(before, 3))
        },
    );
    println!("{}", lock(&notes).join("\n"));
}

/// 再走査の途中で、フォルダを短い名前のパスで動かして戻し、すぐに読めなくしたとき、短い名前の配下のキーが
/// 未解決に残って再走査が終わらなくなるか（外部の操作だけ。レビューの候補）
#[test]
#[ignore = "WX5：本物の監視で再現を試す"]
fn repro_rescan_folder_moved_through_a_short_name() {
    let notes = Mutex::default();
    let trials = (0..env_number("WX1F_STORMS", 5) * 4)
        .map(|_| Trial {
            label: "短い名前のフォルダ".into(),
            delay_us: 0,
        })
        .collect();
    run_trials(
        "再走査の途中で、フォルダを短い名前のパスで動かして戻す（製品の既定の設定）",
        trials,
        env_number("WX1F_THREADS", 10),
        |trial| {
            let sb = Sandbox::new();
            let load = deep_folder(&sb);
            sb.write("a long folder name/x.md", "x");
            sb.write("held/k.md", "k");
            let s = Opened::new(&sb);
            let long = sb.path("a long folder name");
            let short = short_name(&long);
            let held = hold_folder(&sb.path("held"));
            let started = (0..60).any(|_| {
                burst(&load);
                wait_until(Duration::from_millis(400), || s.watchers.is_rescanning())
            });
            pause(500);
            move_path(sb.path(&short), sb.path("T"));
            move_path(sb.path("T"), &long);
            let folder = hold_folder(&long);
            pause(12_000);
            drop((folder, held));
            let key = Worker::tree_key(&short);
            let outcome = s.close("");
            let seen = s.observe(|o| o.seen.contains(&key));
            let note = format!(
                "{}、短い名前 {short}、再走査が始まった {started}、短い名前の配下のキーが未解決になった {seen}",
                outcome.note
            );
            note_all(&notes, trial, Outcome { note, ..outcome })
        },
    );
    println!("{}", lock(&notes).join("\n"));
}
