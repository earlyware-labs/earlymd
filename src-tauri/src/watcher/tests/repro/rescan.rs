//! 再走査が終わらない（`finished` が届かない）形の再現の試験（WX1A で書き、WX5 で B を足した）。
//!
//! 読み取りの設定は製品の既定のまま使い、あふれは本物の書き込みで起こす。長いパスの除外フォルダへ続けて書くと、
//! 1 件の記録が大きいので、64 KiB のバッファでもあふれる。記録、処理の順、時刻は差し替えない。処理役の状態は
//! [`Observation`] に書き写すだけで、変えない。
//!
//! 終わらないとみなすのは、監視を止めるときに、再走査の途中なのに、まとめにもゆっくりの調べ直しにも処理が
//! 残っていないときである。待ち時間が足りなかっただけの回は含めない。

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

    /// 監視を止めて、試行の結果を作る
    fn close(&self, extra: &str) -> Outcome {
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
            hit: o.stuck(),
            note: format!(
                "あふれ {}、started {starts}、finished {}、未解決の最大 {}、残り {:?}、処理が残っている {}、写しが合う {}、一覧が合う {listed}{extra}",
                o.overflow,
                self.recorder.finished(),
                o.peak,
                o.unresolved,
                o.pending,
                Model::new(&o.snapshot) == disk,
            ),
            log: o.log.iter().map(|line| format!("    {line}\n")).collect(),
        })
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
    fs::rename(sb.path("a.md"), sb.path("b.md")).unwrap();
    burst(&load);
    let start = Instant::now();
    pause(155 + n % 61);
    sb.write("P.md/x.md", "child");
    fs::rename(sb.path("P.md"), sb.base.join("gone")).unwrap();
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
    fs::rename(sb.path("new"), sb.base.join("away")).unwrap();
    for _ in 0..12 {
        fs::rename(sb.path("D"), sb.base.join("out")).unwrap();
        pause(2);
        fs::rename(sb.base.join("out"), sb.path("D")).unwrap();
        pause(2);
    }
    if n.is_multiple_of(2) {
        fs::rename(sb.base.join("away"), sb.path("new")).unwrap();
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

/// 形 B の 1 回。再走査の途中で、ゆっくりの調べ直しに入った子フォルダを、期限の `before` 前に放し、同時に親の
/// 名前を変えて戻す。期限は [`Observation`] で読む。読むだけで、処理役の時刻は変えない
fn parent_with_slow_child(before: Duration) -> Outcome {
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
        return s.close("、前提：再走査が始まらないか、held が未解決にならない");
    }

    // P を別のフォルダに入れ替え、その子を読めなくする
    fs::rename(sb.path("P"), sb.base.join("outside/old-P")).unwrap();
    fs::rename(sb.base.join("outside/incoming"), sb.path("P")).unwrap();
    let sub = hold_folder(&sb.path("P/sub"));
    let sub_key = Worker::tree_key("P/sub");
    let slow = wait_until(limit, || {
        s.observe(|o| {
            o.unresolved.contains(&sub_key) && o.stale.iter().any(|op| op == "Replaced(\"P/sub\")")
        })
    });
    if !slow {
        return s.close("、前提：P/sub の比較がゆっくりの調べ直しに入らない");
    }
    // 期限まで余裕のある回を待つ
    let mut at = None;
    wait_until(limit, || {
        at = s
            .observe(|o| o.stale_at)
            .filter(|t| t.saturating_duration_since(Instant::now()) > before * 2);
        at.is_some()
    });
    let Some(at) = at else {
        return s.close("、前提：期限を読めない");
    };
    std::thread::sleep((at - before).saturating_duration_since(Instant::now()));
    drop((sub, held));
    fs::rename(sb.path("P"), sb.path("T")).unwrap();
    fs::rename(sb.path("T"), sb.path("P")).unwrap();
    let late = Instant::now() > at;
    wait_until(Duration::from_secs(12), || !s.watchers.is_rescanning());
    pause(500);
    s.close(if late {
        "、前提は成り立ったが、操作が期限に遅れた"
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
            note_all(&notes, trial, parent_with_slow_child(before))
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
