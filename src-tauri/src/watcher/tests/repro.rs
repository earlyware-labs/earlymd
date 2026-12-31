//! WX1F：監視の取りこぼしの形を、本物のファイル操作で起こしてみる試験。
//!
//! どれも `#[ignore]` で、ふだんの試験には入らない。流し方：
//!
//! ```text
//! cargo test repro_ -- --ignored --nocapture --test-threads=1
//! ```
//!
//! - 監視は製品と同じつなぎ方で動かす（`ReadDirectoryChangesW` の読み取り → 処理役）。読み取りの設定も
//!   製品の既定のまま使う（`repro_storm_small_buffer` だけは、バッファを小さくする）。
//! - 順を強制する差し込み口（`Gap`・`scan_hook`・`inject` での記録の送り込み）は、再現には使わない。
//!   `inject` を使うのは、試行が落ち着いた後に写しを調べるときだけである（[`Rig::snapshot_diff`]）。
//! - 外部の変更は、試験のスレッドが `std::fs` で本物のディスクに行う。アプリの操作は、コマンドと同じ関数
//!   （`rename_entry_watched`・`create_folder_watched`・`save_note_watched`）を呼ぶ。
//! - 1 つの形につき、決めた遅れで同じ手順を繰り返し、起きた回数を数える。上限は 200 回か 10 分である。
//!   回数は環境変数 `WX1F_N`、並べて流すスレッドの数は `WX1F_THREADS`（既定 4）で変えられる。
//! - 起きたかどうかは、届いた `vault-changed` を当てはめた一覧と、ディスクを走査した一覧を比べて決める。
//!   名前変更が分かれる形は、`renamed` が届いたかで決める。書き換えが届かない形は、ディスクの内容と同じ
//!   指紋の `modified` が届いたかで決める。
//! - 処理役が受けた記録は、同じフォルダにもう 1 つ読み取りを開いて記録する。記録の中身と順は処理役のものと
//!   同じだが、1 回の読み取りに入る記録の区切りは違うことがある。
//!
//! フォルダとファイルは、すべて `%TEMP%\earlymd-a4-test-*` の下に作る。

use super::*;
use crate::fs_ops::entries::{create_folder_watched, rename_entry_watched};
use crate::ipc::commands::RenameEntryArgs;

pub(in crate::watcher) mod rescan;

// ───────────── 準備 ─────────────

/// 時刻（マイクロ秒）つきの出来事の記録
type Log = Arc<Mutex<Vec<(u128, String)>>>;

fn brief(change: &VaultChange) -> String {
    let origin = |o: &ChangeOrigin| match o {
        ChangeOrigin::App => "app",
        ChangeOrigin::External => "external",
    };
    match change {
        VaultChange::Created {
            path, origin: o, ..
        } => format!("created({}) {}", origin(o), path.0),
        VaultChange::Modified {
            path,
            fingerprint,
            origin: o,
            ..
        } => format!(
            "modified({}) {} sha={}",
            origin(o),
            path.0,
            &fingerprint.sha256[..8]
        ),
        VaultChange::Removed {
            path, origin: o, ..
        } => format!("removed({}) {}", origin(o), path.0),
        VaultChange::Renamed {
            from,
            to,
            origin: o,
            ..
        } => format!("renamed({}) {} -> {}", origin(o), from.0, to.0),
    }
}

/// 届いたイベントを時刻つきで記録し、索引の代わりにノートを読む（[`IndexLike`]）
struct TimedSink {
    inner: IndexLike,
    log: Log,
    t0: Instant,
}

impl TimedSink {
    fn note(&self, text: String) {
        lock(&self.log).push((self.t0.elapsed().as_micros(), text));
    }
}

impl EventSink for TimedSink {
    fn changed(&self, payload: VaultChangedPayload) {
        self.changed_and_read(payload);
    }

    fn rescan(&self, payload: VaultRescanPayload) {
        self.note(match &payload {
            VaultRescanPayload::Started { reason, .. } => format!("再走査 started {reason:?}"),
            VaultRescanPayload::Finished { entries, .. } => {
                format!("再走査 finished（{} 件）", entries.len())
            }
        });
        self.inner.rescan(payload);
    }

    fn changed_and_read(&self, payload: VaultChangedPayload) -> Vec<(VaultPath, Fingerprint)> {
        let list: Vec<String> = payload.changes.iter().map(brief).collect();
        if list.len() <= 8 {
            self.note(format!("通知 [{}]", list.join(", ")));
        } else {
            self.note(format!("通知 [{} 件]", list.len()));
        }
        self.inner.changed_and_read(payload)
    }
}

/// 本物の監視つきで開いた Vault と、記録
struct Rig {
    // 落とす順：監視 → もう 1 つの読み取り → フォルダ
    watchers: Watchers,
    _tap: Option<backend::Backend>,
    vault: Arc<Vault>,
    recorder: Recorder,
    entries: Vec<FileEntry>,
    log: Log,
    t0: Instant,
    /// 操作を始めた時点（記録の何番目からを書き出すか、届いたイベントの何番目からを見るか）
    act_log: usize,
    act_event: usize,
    act_at: u128,
    sb: Sandbox,
}

impl Rig {
    fn open(sb: Sandbox) -> Rig {
        Rig::open_with(sb, Options::default(), true)
    }

    /// `open_vault` と同じ順で開く：監視を始めてから走査し、走査の結果を監視に渡す
    fn open_with(sb: Sandbox, options: Options, tap: bool) -> Rig {
        let vault = sb.vault();
        let recorder = Recorder::default();
        let log = Log::default();
        let t0 = Instant::now();
        let sink = TimedSink {
            inner: IndexLike {
                recorder: recorder.clone(),
                vault: Arc::clone(&vault),
            },
            log: Arc::clone(&log),
            t0,
        };
        let session =
            WatchSession::start_with(Arc::clone(&vault), Box::new(sink), options).unwrap();
        let tap = tap.then(|| {
            let (tx, rx) = mpsc::channel();
            let backend = backend::Backend::start(vault.root(), tx, Options::default()).unwrap();
            let log = Arc::clone(&log);
            std::thread::spawn(move || {
                while let Ok(msg) = rx.recv() {
                    let Msg::Raw(raw) = msg else { continue };
                    let text = match raw {
                        Raw::Changes(list) => {
                            let items: Vec<String> = list
                                .iter()
                                .map(|c| format!("{:?} {}", c.action, c.rel))
                                .collect();
                            format!("記録 [{}]", items.join(", "))
                        }
                        Raw::Overflow => "記録 あふれ".to_string(),
                        Raw::Error(message) => format!("記録 エラー {message}"),
                    };
                    lock(&log).push((t0.elapsed().as_micros(), text));
                }
            });
            backend
        });
        let entries = vault.scan().unwrap().entries;
        session.prepare(&entries);
        let watchers = Watchers::default();
        watchers.switch(Some(session), &entries);
        Rig {
            watchers,
            _tap: tap,
            vault,
            recorder,
            entries,
            log,
            t0,
            act_log: 0,
            act_event: 0,
            act_at: 0,
            sb,
        }
    }

    fn mark(&self, text: &str) {
        lock(&self.log).push((self.t0.elapsed().as_micros(), format!("操作 {text}")));
    }

    /// ここから後を、試行の記録として書き出す
    fn act(&mut self) {
        self.act_log = lock(&self.log).len();
        self.act_event = self.recorder.count();
        self.act_at = self.t0.elapsed().as_micros();
    }

    /// 監視が落ち着くまで待つ（イベントが 600 ミリ秒届かず、再走査中でもない）
    fn idle(&self) {
        loop {
            self.recorder.settle(Duration::from_millis(600));
            if !self.watchers.is_rescanning() {
                return;
            }
            assert!(
                wait_until(Duration::from_secs(120), || !self.watchers.is_rescanning()),
                "再走査が終わらない"
            );
        }
    }

    /// 画面の一覧（届いたイベントを当てはめたもの）が、ディスクの一覧と同じか
    fn list_matches(&self) -> bool {
        Model::replay(&self.entries, &self.recorder) == actual(&self.vault)
    }

    /// 操作を始めた後に届いた変更
    fn changes(&self) -> Vec<VaultChange> {
        self.recorder
            .events()
            .into_iter()
            .skip(self.act_event)
            .filter_map(|e| match e {
                Event::Changed(list) => Some(list),
                Event::Rescan(_) => None,
            })
            .flatten()
            .collect()
    }

    fn has_renamed(&self, from: &str, to: &str) -> bool {
        self.changes().iter().any(|c| {
            matches!(c, VaultChange::Renamed { from: f, to: t, .. } if f.0 == from && t.0 == to)
        })
    }

    /// 操作を始めた後に、ディスクの `rel` と同じ内容の `modified` か `created` 以外の知らせが届いたか。
    /// 見るのは `modified` の指紋だけである（パスは、名前を変える前でも後でもよい）
    fn has_modified_as_on_disk(&self, rel: &str) -> bool {
        let disk = disk_fp(&self.sb, rel);
        self.changes().iter().any(|c| {
            matches!(c, VaultChange::Modified { fingerprint, .. }
                if fingerprint.sha256 == disk.sha256 && fingerprint.size == disk.size)
        })
    }

    /// 写しとディスクの違い。落ち着いた後に全体の走査を起こし、その走査が送った一覧の変更を返す
    /// （`modified` は除く。指紋が未計算のノートは、走査のたびに `modified` を送るからである）。
    /// 再現の後で写しを調べるためだけに使う
    fn snapshot_diff(&self) -> Vec<String> {
        let from = self.recorder.count();
        let finished = self.recorder.finished();
        if let Some(Current::Watched(session)) = lock(&self.watchers.0).as_ref() {
            session.inject(Raw::Overflow);
        }
        if !wait_until(Duration::from_secs(60), || {
            self.recorder.finished() > finished
        }) {
            return vec!["（走査が終わらなかった）".to_string()];
        }
        self.recorder
            .events()
            .into_iter()
            .skip(from)
            .filter_map(|e| match e {
                Event::Changed(list) => Some(list),
                Event::Rescan(_) => None,
            })
            .flatten()
            .filter(|c| !matches!(c, VaultChange::Modified { .. }))
            .map(|c| brief(&c))
            .collect()
    }

    /// 操作を始めてからの記録（時刻は操作を始めた時からのミリ秒）
    fn dump(&self, keep: impl Fn(&str) -> bool) -> String {
        let mut lines: Vec<(u128, String)> = lock(&self.log)
            .iter()
            .skip(self.act_log)
            .filter(|(_, text)| keep(text))
            .cloned()
            .collect();
        lines.sort_by_key(|(at, _)| *at);
        lines
            .into_iter()
            .map(|(at, text)| {
                let ms = at.saturating_sub(self.act_at) as f64 / 1000.0;
                format!("    +{ms:8.1} ms  {text}\n")
            })
            .collect()
    }

    /// Vault の外へ移す（監視に届く記録は、移したものの削除 1 件だけになる）
    fn move_out(&self, rel: &str, name: &str) {
        fs::rename(self.sb.path(rel), self.sb.base.join("outside").join(name)).unwrap();
    }

    /// Vault の外から移し入れる（届く記録は、移したものの追加 1 件だけになる）
    fn move_in(&self, name: &str, rel: &str) {
        fs::rename(self.sb.base.join("outside").join(name), self.sb.path(rel)).unwrap();
    }

    /// アプリの名前変更（`rename_entry` のコマンドと同じ関数。リンクは書き換えない）
    fn app_rename(&self, from: &str, to: &str) -> String {
        let args = RenameEntryArgs {
            from: vp(from),
            to: vp(to),
            update_links: false,
            open_notes: Vec::new(),
        };
        let result = rename_entry_watched(&self.vault, &args, &self.watchers);
        let text = match &result {
            Ok(_) => "成功".to_string(),
            Err(err) => {
                APP_FAILURES.fetch_add(1, Ordering::SeqCst);
                format!("失敗 {err:?}")
            }
        };
        self.mark(&format!("アプリの名前変更 {from} -> {to}：{text}"));
        text
    }

    /// コマンドと同じく、実体の綴りで書き換え中の印を付ける
    fn app_begin(&self, rel: &str) -> Option<Operation> {
        let path = vp(rel);
        let rel = self
            .vault
            .resolve(&path, PathUse::Access)
            .map_or(path, |r| r.rel);
        self.watchers.begin(&self.vault, &[rel])
    }

    /// アプリのフォルダの作成（`create_folder` のコマンドと同じ手順）
    fn app_create_folder(&self, rel: &str) {
        let op = self.app_begin(rel);
        let result = create_folder_watched(&self.vault, &vp(rel), op);
        if result.is_err() {
            APP_FAILURES.fetch_add(1, Ordering::SeqCst);
        }
        self.mark(&format!("アプリのフォルダの作成 {rel}：{result:?}"));
    }

    /// アプリの保存（`save_note` のコマンドと同じ手順）
    fn app_save(&self, rel: &str, text: &str, expected: Option<Fingerprint>) {
        let args = SaveNoteArgs {
            path: vp(rel),
            text: text.to_string(),
            bom: false,
            expected,
        };
        let op = self.app_begin(rel);
        let result = save_note_watched(&self.vault, &args, op, &crate::index::Indexes::default());
        let text = match &result {
            Ok(SaveOutcome::Saved { .. }) => "保存した".to_string(),
            Ok(_) => "保存しなかった（競合など）".to_string(),
            Err(err) => {
                APP_FAILURES.fetch_add(1, Ordering::SeqCst);
                format!("失敗 {err:?}")
            }
        };
        self.mark(&format!("アプリの保存 {rel}：{text}"));
    }
}

fn sleep_us(us: u64) {
    if us > 0 {
        std::thread::sleep(Duration::from_micros(us));
    }
}

fn env_number(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

/// 1 回の試行の条件
struct Trial {
    /// まとめて数える単位（遅れの表示）
    label: String,
    delay_us: u64,
}

/// 1 回の試行の結果
struct Outcome {
    hit: bool,
    /// 起きたことの要点（一覧の違い、写しの違いなど）
    note: String,
    log: String,
}

/// 今の形で失敗したアプリの操作の数。失敗した回は形の前提を満たさないので、回数と一緒に書き出す
/// （保存しなかった（競合など）回は、それを試す形があるので数えない。試験は 1 つずつ流す）
static APP_FAILURES: AtomicUsize = AtomicUsize::new(0);

/// 決めた遅れを、合わせて `WX1F_N` 回（既定 200 回）になるように順に並べる
fn spread(delays_ms: &[u64]) -> Vec<Trial> {
    let total = env_number("WX1F_N", 200);
    (0..total)
        .map(|i| {
            let ms = delays_ms[i % delays_ms.len()];
            Trial {
                label: format!("{ms} ms"),
                delay_us: ms * 1000,
            }
        })
        .collect()
}

/// `from_us` から `to_us` までを等しい間隔で `WX1F_N` 回に分ける（まとめの境目に当てる形のため）
fn sweep(from_us: u64, to_us: u64) -> Vec<Trial> {
    let total = env_number("WX1F_N", 200) as u64;
    (0..total)
        .map(|i| Trial {
            label: format!("{}〜{} ms", from_us / 1000, to_us / 1000),
            delay_us: from_us + (to_us - from_us) * i / total.max(1),
        })
        .collect()
}

/// 試行を並べて流し、遅れごとの回数と、起きた回・起きなかった回の記録を 1 つずつ書き出す
fn run_trials(
    name: &str,
    trials: Vec<Trial>,
    threads: usize,
    run: impl Fn(&Trial) -> Outcome + Sync,
) {
    let started = Instant::now();
    let limit = started + Duration::from_secs(600);
    let next = AtomicUsize::new(0);
    APP_FAILURES.store(0, Ordering::SeqCst);
    let results: Mutex<Vec<(usize, Outcome)>> = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::SeqCst);
                if i >= trials.len() || Instant::now() >= limit {
                    break;
                }
                let outcome = run(&trials[i]);
                lock(&results).push((i, outcome));
            });
        }
    });
    let mut results = results.into_inner().unwrap_or_else(PoisonError::into_inner);
    results.sort_by_key(|(i, _)| *i);
    let mut labels: Vec<String> = Vec::new();
    for (i, _) in &results {
        if !labels.contains(&trials[*i].label) {
            labels.push(trials[*i].label.clone());
        }
    }
    println!("\n## {name}");
    let (mut all, mut all_hits) = (0, 0);
    for label in &labels {
        let of_label: Vec<&(usize, Outcome)> = results
            .iter()
            .filter(|(i, _)| trials[*i].label == *label)
            .collect();
        let hits = of_label.iter().filter(|(_, o)| o.hit).count();
        all += of_label.len();
        all_hits += hits;
        println!("遅れ {label}: {hits}/{} 回", of_label.len());
    }
    println!(
        "合計: {all_hits}/{all} 回（{:.0} 秒、{threads} スレッド）",
        started.elapsed().as_secs_f64()
    );
    println!(
        "アプリの操作の失敗: {} 回",
        APP_FAILURES.load(Ordering::SeqCst)
    );
    let hit_delays: Vec<String> = results
        .iter()
        .filter(|(_, o)| o.hit)
        .map(|(i, _)| format!("{:.1}", trials[*i].delay_us as f64 / 1000.0))
        .collect();
    if !hit_delays.is_empty() && labels.len() == 1 {
        println!("起きた回の遅れ（ms）: {}", hit_delays.join(" "));
    }
    for label in &labels {
        if let Some((i, o)) = results
            .iter()
            .find(|(i, o)| o.hit && trials[*i].label == *label)
        {
            println!(
                "起きた回の例（遅れ {:.1} ms）: {}\n{}",
                trials[*i].delay_us as f64 / 1000.0,
                o.note,
                o.log
            );
        }
    }
    if let Some((i, o)) = results.iter().find(|(_, o)| !o.hit) {
        println!(
            "起きなかった回の例（遅れ {:.1} ms）: {}\n{}",
            trials[*i].delay_us as f64 / 1000.0,
            o.note,
            o.log
        );
    }
}

fn threads() -> usize {
    env_number("WX1F_THREADS", 4)
}

fn all(_: &str) -> bool {
    true
}

/// 一覧の違いで決める試行の終わり方
fn finish_by_list(rig: &Rig) -> Outcome {
    rig.idle();
    let hit = !rig.list_matches();
    let note = if hit {
        format!(
            "一覧がディスクと違う。写しとディスクの違い（走査が直したもの）: {:?}",
            rig.snapshot_diff()
        )
    } else {
        "一覧はディスクと同じ".to_string()
    };
    Outcome {
        hit,
        note,
        log: rig.dump(all),
    }
}

// ───────────── 外部の操作だけの形 ─────────────

/// 形 5：フォルダを Vault の外へ移し、同じ名前の別のフォルダを外から移し入れる
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_swap_folder_with_another_of_the_same_name() {
    run_trials(
        "形 5：フォルダが同じ名前の別のフォルダに入れ替わる（外部の操作だけ）",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("P/old.md", "old");
            fs::create_dir_all(sb.base.join("outside/incoming")).unwrap();
            fs::write(sb.base.join("outside/incoming/new.md"), "new").unwrap();
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：P を Vault の外へ移す");
            rig.move_out("P", "old-P");
            sleep_us(trial.delay_us);
            rig.mark("外部：別のフォルダを P として移し入れる");
            rig.move_in("incoming", "P");
            finish_by_list(&rig)
        },
    );
}

/// 名前変更が `removed` と `created` に分かれたか、一覧がディスクと違うかで決める試行の終わり方
fn finish_by_rename(rig: &Rig, from: &str, to: &str) -> Outcome {
    rig.idle();
    let split = !rig.has_renamed(from, to);
    let matches = rig.list_matches();
    let hit = split || !matches;
    let list = if matches {
        "一覧はディスクと同じ"
    } else {
        "一覧がディスクと違う"
    };
    let note = if split {
        format!("renamed {from} -> {to} が届かない。{list}")
    } else {
        format!("renamed {from} -> {to} が届いた。{list}")
    };
    Outcome {
        hit,
        note,
        log: rig.dump(all),
    }
}

/// ノートを書き換えた直後に、そのノートの名前を変える
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_edit_then_rename_note() {
    run_trials(
        "組を前の処理が崩す：ノートを書き換えた直後に名前を変える（外部の操作だけ）",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("a.md", "v0");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：a.md を書き換える");
            rig.sb.write("a.md", "v1-external-edit");
            sleep_us(trial.delay_us);
            rig.mark("外部：a.md -> b.md");
            fs::rename(rig.sb.path("a.md"), rig.sb.path("b.md")).unwrap();
            finish_by_rename(&rig, "a.md", "b.md")
        },
    );
}

/// フォルダの名前を変えた直後に、その中のノートの名前を変える
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_rename_folder_then_child() {
    run_trials(
        "組を前の処理が崩す：フォルダの名前を変えた直後に中のノートの名前を変える（外部の操作だけ）",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/a.md", "a");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：D -> E");
            fs::rename(rig.sb.path("D"), rig.sb.path("E")).unwrap();
            sleep_us(trial.delay_us);
            rig.mark("外部：E/a.md -> E/f.md");
            fs::rename(rig.sb.path("E/a.md"), rig.sb.path("E/f.md")).unwrap();
            finish_by_rename(&rig, "E/a.md", "E/f.md")
        },
    );
}

/// `D/a.md` のある Vault で外部の操作をしたときに届く `vault-changed` の列を、数えて書き出す。
///
/// - 列は 1 行の JSON で、外側の配列の 1 つが 1 回の `vault-changed` の `changes` である。更新日時は回ごとに
///   違うので、数えるときは `T` に置き換える。作成日時は、記録役（`Recorder::events`）が空にしている。
/// - 画面の側の試験（`src/lib/editor/save/manager.test.ts`）は、この列を保存管理に渡す。
/// - `computed` が真なら、操作の前に写しの指紋を計算済みにする（索引がノートを読み終えた後にあたる）。
/// - `hit` には、`modified` を除いた変更を、届いた順に渡す
fn count_events(
    name: &str,
    computed: bool,
    act: impl Fn(&Rig, u64) + Sync,
    hit: impl Fn(&[VaultChange]) -> bool + Sync,
) {
    let sequences: Mutex<std::collections::BTreeMap<String, usize>> = Mutex::default();
    run_trials(
        name,
        spread(&[0, 50, 150, 300, 1000, 3000]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/a.md", "v0");
            let mut rig = Rig::open(sb);
            if computed {
                warm(&rig, "D/a.md");
            }
            rig.act();
            act(&rig, trial.delay_us);
            rig.idle();
            let mut events: Vec<Vec<VaultChange>> = rig
                .recorder
                .events()
                .into_iter()
                .skip(rig.act_event)
                .filter_map(|e| match e {
                    Event::Changed(list) => Some(list),
                    Event::Rescan(_) => None,
                })
                .collect();
            let note = serde_json::to_string(&events).unwrap();
            for change in events.iter_mut().flatten() {
                if let VaultChange::Modified { fingerprint, .. } = change {
                    fingerprint.modified = "T".to_string();
                }
            }
            let key = format!(
                "遅れ {}: {}",
                trial.label,
                serde_json::to_string(&events).unwrap()
            );
            *lock(&sequences).entry(key).or_default() += 1;
            let mut others = events.concat();
            others.retain(|c| !matches!(c, VaultChange::Modified { .. }));
            Outcome {
                hit: hit(&others),
                note,
                log: rig.dump(all),
            }
        },
    );
    println!("届いた列と回数：");
    for (key, count) in lock(&sequences).iter() {
        println!("{count} 回  {key}");
    }
}

/// フォルダの名前を変え、続けて中のノートの名前を変える
fn rename_folder_then_child(rig: &Rig, delay_us: u64) {
    rig.mark("外部：D -> E");
    fs::rename(rig.sb.path("D"), rig.sb.path("E")).unwrap();
    sleep_us(delay_us);
    rig.mark("外部：E/a.md -> E/f.md");
    fs::rename(rig.sb.path("E/a.md"), rig.sb.path("E/f.md")).unwrap();
}

/// 2 つの `renamed` がこの順に届いた列と違うか
fn is_not_two_renames(others: &[VaultChange]) -> bool {
    others
        != [
            renamed("D", "E", EntryKind::Folder, ChangeOrigin::External),
            renamed("E/a.md", "E/f.md", EntryKind::Note, ChangeOrigin::External),
        ]
}

/// 索引がノートを読み終えた後（写しの指紋が計算済み）の列。「起きた」は、2 つの `renamed` と違う回である
#[test]
#[ignore = "WX7：本物の監視で通知の列を記録する"]
fn repro_events_of_folder_rename_then_child_rename() {
    count_events(
        "通知の列：フォルダの名前を変え、続けて中のノートの名前を変える（指紋が計算済み。外部の操作だけ）",
        true,
        rename_folder_then_child,
        is_not_two_renames,
    );
}

/// 索引がノートを読む前（写しの指紋が未計算）の列。「起きた」は、2 つの `renamed` と違う回である
#[test]
#[ignore = "WX7：本物の監視で通知の列を記録する"]
fn repro_events_of_folder_rename_then_uncomputed_child_rename() {
    count_events(
        "通知の列：フォルダの名前を変え、続けて中のノートの名前を変える（指紋が未計算。外部の操作だけ）",
        false,
        rename_folder_then_child,
        is_not_two_renames,
    );
}

/// フォルダの名前を変えた後、中のノートを消し、同じ名前の別のノートを作って、その名前を変える。
/// 「起きた」は、移動先の `removed` が届いた後に、同じ名前からの `renamed` が届いた回である
/// （帯の移動先をパスだけで追うと、別のノートの名前を示す）
#[test]
#[ignore = "WX7：本物の監視で通知の列を記録する"]
fn repro_events_of_moved_note_replaced_by_another_then_renamed() {
    count_events(
        "通知の列：名前が変わったフォルダの中のノートを別のノートに入れ替え、その名前を変える（外部の操作だけ）",
        true,
        |rig, delay_us| {
            rig.mark("外部：D -> E");
            fs::rename(rig.sb.path("D"), rig.sb.path("E")).unwrap();
            sleep_us(delay_us);
            rig.mark("外部：E/a.md を消す");
            fs::remove_file(rig.sb.path("E/a.md")).unwrap();
            sleep_us(delay_us);
            rig.mark("外部：別のノートを E/a.md に作る");
            rig.sb.write("E/a.md", "another");
            sleep_us(delay_us);
            rig.mark("外部：E/a.md -> E/f.md");
            fs::rename(rig.sb.path("E/a.md"), rig.sb.path("E/f.md")).unwrap();
        },
        |others| {
            let removed = others
                .iter()
                .position(|c| matches!(c, VaultChange::Removed { path, .. } if path.0 == "E/a.md"));
            let renamed = others.iter().position(
                |c| matches!(c, VaultChange::Renamed { from, .. } if from.0 == "E/a.md"),
            );
            matches!((removed, renamed), (Some(a), Some(b)) if a < b)
        },
    );
}

/// フォルダの名前を変えた後、外部が中のノートを消し、その通知が届く前にアプリが `put` で同じ名前の別のノートを
/// 置く。その後に外部が名前を変える。「起きた」は、`E/a.md` の `removed` が届かずに、`E/a.md` からの
/// `renamed` が届いた回である
fn count_events_of_app_replacing_a_moved_note(name: &str, put: impl Fn(&Rig) + Sync) {
    count_events(
        name,
        true,
        |rig, delay_us| {
            rig.mark("外部：b.md を作る");
            rig.sb.write("b.md", "another");
            sleep_us(1_000_000);
            rig.mark("外部：D -> E");
            fs::rename(rig.sb.path("D"), rig.sb.path("E")).unwrap();
            sleep_us(delay_us);
            rig.mark("外部：E/a.md を消す");
            fs::remove_file(rig.sb.path("E/a.md")).unwrap();
            put(rig);
            sleep_us(delay_us);
            rig.mark("外部：E/a.md -> E/f.md");
            fs::rename(rig.sb.path("E/a.md"), rig.sb.path("E/f.md")).unwrap();
        },
        |others| {
            let removed = others
                .iter()
                .any(|c| matches!(c, VaultChange::Removed { path, .. } if path.0 == "E/a.md"));
            let renamed = others
                .iter()
                .any(|c| matches!(c, VaultChange::Renamed { from, .. } if from.0 == "E/a.md"));
            renamed && !removed
        },
    );
}

/// アプリが、別のノートを名前変更で置く
#[test]
#[ignore = "WX7：本物の監視で通知の列を記録する"]
fn repro_events_of_app_move_onto_a_removed_moved_note_then_renamed() {
    count_events_of_app_replacing_a_moved_note(
        "通知の列：名前が変わったフォルダの中で消えたノートの名前へ、アプリが別のノートを動かし、外部がその名前を変える",
        |rig| {
            rig.app_rename("b.md", "E/a.md");
        },
    );
}

/// アプリが、新しいノートの保存で置く
#[test]
#[ignore = "WX7：本物の監視で通知の列を記録する"]
fn repro_events_of_app_save_onto_a_removed_moved_note_then_renamed() {
    count_events_of_app_replacing_a_moved_note(
        "通知の列：名前が変わったフォルダの中で消えたノートの名前で、アプリが別のノートを保存し、外部がその名前を変える",
        |rig| rig.app_save("E/a.md", "another", None),
    );
}

/// WX8 の列を数える。「起きた」は、`modified` を除いた変更が `expected` と同じ順で届いた回である
fn count_expected_events(
    name: &str,
    computed: bool,
    act: impl Fn(&Rig, u64) + Sync,
    expected: &[VaultChange],
) {
    count_events(name, computed, act, |others| others == expected);
}

/// 外部で名前を変える
fn external_rename(rig: &Rig, from: &str, to: &str) {
    rig.mark(&format!("外部：{from} -> {to}"));
    fs::rename(rig.sb.path(from), rig.sb.path(to)).unwrap();
}

/// 外部でノートを消す
fn external_remove(rig: &Rig, rel: &str) {
    rig.mark(&format!("外部：{rel} を消す"));
    fs::remove_file(rig.sb.path(rel)).unwrap();
}

/// 外部のノートの名前変更の通知
fn note_renamed(from: &str, to: &str) -> VaultChange {
    renamed(from, to, EntryKind::Note, ChangeOrigin::External)
}

/// 外部のフォルダの名前変更の通知
fn folder_renamed(from: &str, to: &str) -> VaultChange {
    renamed(from, to, EntryKind::Folder, ChangeOrigin::External)
}

/// 外部で項目が無くなった通知
fn external_removed(rel: &str, kind: EntryKind) -> VaultChange {
    VaultChange::Removed {
        path: vp(rel),
        kind,
        origin: ChangeOrigin::External,
    }
}

/// 中のノートの名前を変え、続けてフォルダの名前を変える
fn rename_child_then_folder(rig: &Rig, delay_us: u64) {
    external_rename(rig, "D/a.md", "D/f.md");
    sleep_us(delay_us);
    external_rename(rig, "D", "E");
}

/// 写しの指紋が計算済みの列
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_child_rename_then_folder_rename() {
    count_expected_events(
        "通知の列：中のノートの名前を変え、続けてフォルダの名前を変える（指紋が計算済み。外部の操作だけ）",
        true,
        rename_child_then_folder,
        &[note_renamed("D/a.md", "D/f.md"), folder_renamed("D", "E")],
    );
}

/// 写しの指紋が未計算の列
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_uncomputed_child_rename_then_folder_rename() {
    count_expected_events(
        "通知の列：中のノートの名前を変え、続けてフォルダの名前を変える（指紋が未計算。外部の操作だけ）",
        false,
        rename_child_then_folder,
        &[note_renamed("D/a.md", "D/f.md"), folder_renamed("D", "E")],
    );
}

/// ノートを別のファイルへ退け、同じ名前で新しい内容を置く保存（退避つきの保存）の直後に、フォルダの名前を変える。
/// ノートは `E/a.md` にある。退けたファイルの方を移動先として示さないことを、画面の側の試験で確かめる
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_save_with_backup_then_folder_rename() {
    count_events(
        "通知の列：退避つきの保存でノートを置き換え、続けてフォルダの名前を変える（外部の操作だけ）",
        true,
        |rig, delay_us| {
            rig.mark("外部：D/a.tmp.md を作る");
            rig.sb.write("D/a.tmp.md", "v1-external-edit");
            external_rename(rig, "D/a.md", "D/a.bak.md");
            external_rename(rig, "D/a.tmp.md", "D/a.md");
            sleep_us(delay_us);
            external_rename(rig, "D", "E");
        },
        |others| {
            let position = |change: &VaultChange| others.iter().position(|c| c == change);
            let away = position(&note_renamed("D/a.md", "D/a.bak.md"));
            let folder = position(&folder_renamed("D", "E"));
            matches!((away, folder), (Some(a), Some(b)) if a < b)
        },
    );
}

/// 移動先の名前が、消失の選択を表示している間に変わる。1 つ目の名前変更の 2 秒後に、アプリが元の名前へ保存しようとして
/// 消失を見つける（画面はここで選択を出す）
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_rename_while_the_missing_dialog_is_shown() {
    count_expected_events(
        "通知の列：ノートの名前が変わり、アプリの保存が消失で終わった後に、もう一度名前が変わる",
        true,
        |rig, delay_us| {
            let expected = disk_fp(&rig.sb, "D/a.md");
            external_rename(rig, "D/a.md", "D/f.md");
            sleep_us(2_000_000);
            rig.app_save("D/a.md", "mine", Some(expected));
            sleep_us(delay_us);
            external_rename(rig, "D/f.md", "D/g.md");
        },
        &[
            note_renamed("D/a.md", "D/f.md"),
            note_renamed("D/f.md", "D/g.md"),
        ],
    );
}

/// ノートの名前が変わった後に、そのノートが消える
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_note_rename_then_removal() {
    count_expected_events(
        "通知の列：ノートの名前を変え、続けて消す（外部の操作だけ）",
        true,
        |rig, delay_us| {
            external_rename(rig, "D/a.md", "D/f.md");
            sleep_us(delay_us);
            external_remove(rig, "D/f.md");
        },
        &[
            note_renamed("D/a.md", "D/f.md"),
            external_removed("D/f.md", EntryKind::Note),
        ],
    );
}

/// フォルダの名前が変わった後に、中のノートが消える
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_folder_rename_then_child_removal() {
    count_expected_events(
        "通知の列：フォルダの名前を変え、続けて中のノートを消す（外部の操作だけ）",
        true,
        |rig, delay_us| {
            external_rename(rig, "D", "E");
            sleep_us(delay_us);
            external_remove(rig, "E/a.md");
        },
        &[
            folder_renamed("D", "E"),
            external_removed("E/a.md", EntryKind::Note),
        ],
    );
}

/// 中のノートが無くなった後に、フォルダの名前が変わる（WX10）。ノートは `E/a.md` に無い。
/// 「起きた」は、`removed D/a.md` の後に `renamed D → E` が届いた回である
fn count_events_of_child_removal_then_folder_rename(
    name: &str,
    computed: bool,
    remove: impl Fn(&Rig) + Sync,
) {
    count_expected_events(
        name,
        computed,
        |rig, delay_us| {
            remove(rig);
            sleep_us(delay_us);
            external_rename(rig, "D", "E");
        },
        &[
            external_removed("D/a.md", EntryKind::Note),
            folder_renamed("D", "E"),
        ],
    );
}

/// 写しの指紋が計算済みの列
#[test]
#[ignore = "WX10：本物の監視で通知の列を記録する"]
fn repro_events_of_child_removal_then_folder_rename() {
    count_events_of_child_removal_then_folder_rename(
        "通知の列：中のノートを消し、続けてフォルダの名前を変える（指紋が計算済み。外部の操作だけ）",
        true,
        |rig| external_remove(rig, "D/a.md"),
    );
}

/// 写しの指紋が未計算の列
#[test]
#[ignore = "WX10：本物の監視で通知の列を記録する"]
fn repro_events_of_uncomputed_child_removal_then_folder_rename() {
    count_events_of_child_removal_then_folder_rename(
        "通知の列：中のノートを消し、続けてフォルダの名前を変える（指紋が未計算。外部の操作だけ）",
        false,
        |rig| external_remove(rig, "D/a.md"),
    );
}

/// ノートを Vault の外へ移す列（ごみ箱へ送るときも、記録は同じになる）
#[test]
#[ignore = "WX10：本物の監視で通知の列を記録する"]
fn repro_events_of_child_taken_out_then_folder_rename() {
    count_events_of_child_removal_then_folder_rename(
        "通知の列：中のノートを Vault の外へ移し、続けてフォルダの名前を変える（外部の操作だけ）",
        true,
        |rig| {
            fs::create_dir_all(rig.sb.base.join("outside")).unwrap();
            rig.mark("外部：D/a.md を Vault の外へ移す");
            rig.move_out("D/a.md", "a.md");
        },
    );
}

/// フォルダの名前が変わった後に、そのフォルダが Vault の外へ移る（ごみ箱へ送るときも、記録は同じになる）
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_folder_rename_then_folder_removal() {
    count_expected_events(
        "通知の列：フォルダの名前を変え、続けてそのフォルダを Vault の外へ移す（外部の操作だけ）",
        true,
        |rig, delay_us| {
            fs::create_dir_all(rig.sb.base.join("outside")).unwrap();
            external_rename(rig, "D", "E");
            sleep_us(delay_us);
            rig.mark("外部：E を Vault の外へ移す");
            rig.move_out("E", "E");
        },
        &[
            folder_renamed("D", "E"),
            external_removed("E", EntryKind::Folder),
        ],
    );
}

/// フォルダの名前が変わった後に、中のノートが消え、同じ名前で作り直される（同期の道具が消してから作る場合など）。
/// 「起きた」は、`removed` の後に、同じ名前の `created` が届いた回である
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_folder_rename_then_child_recreated() {
    count_events(
        "通知の列：フォルダの名前を変え、続けて中のノートを消して同じ名前で作り直す（外部の操作だけ）",
        true,
        |rig, delay_us| {
            external_rename(rig, "D", "E");
            sleep_us(delay_us);
            external_remove(rig, "E/a.md");
            sleep_us(delay_us);
            rig.mark("外部：E/a.md を作り直す");
            rig.sb.write("E/a.md", "v0");
        },
        |others| {
            let removed = external_removed("E/a.md", EntryKind::Note);
            let gone = others.iter().position(|c| *c == removed);
            let back = others
                .iter()
                .position(|c| matches!(c, VaultChange::Created { path, .. } if path.0 == "E/a.md"));
            matches!((gone, back), (Some(a), Some(b)) if a < b)
        },
    );
}

/// 移動先のノートが消えた後に、同じ名前のフォルダができる（ノートが戻ったのではない）
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_moved_note_replaced_by_a_folder() {
    count_events(
        "通知の列：名前が変わったフォルダの中のノートを消し、同じ名前のフォルダを作る（外部の操作だけ）",
        true,
        |rig, delay_us| {
            external_rename(rig, "D", "E");
            sleep_us(delay_us);
            external_remove(rig, "E/a.md");
            sleep_us(delay_us);
            rig.mark("外部：フォルダ E/a.md を作る");
            fs::create_dir(rig.sb.path("E/a.md")).unwrap();
        },
        |others| {
            let removed = external_removed("E/a.md", EntryKind::Note);
            let gone = others.iter().position(|c| *c == removed);
            let back = others.iter().position(|c| {
                matches!(c, VaultChange::Created { path, kind: EntryKind::Folder, .. } if path.0 == "E/a.md")
            });
            matches!((gone, back), (Some(a), Some(b)) if a < b)
        },
    );
}

/// 移動先のフォルダが無くなった後に、同じ名前のノートが入った別のフォルダが、名前変更でそこに入る
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_moved_folder_replaced_by_another_folder() {
    count_events(
        "通知の列：名前が変わったフォルダを Vault の外へ移し、同じ名前のノートのある別のフォルダをその名前にする（外部の操作だけ）",
        true,
        |rig, delay_us| {
            rig.mark("外部：X/a.md を作る");
            rig.sb.write("X/a.md", "another");
            fs::create_dir_all(rig.sb.base.join("outside")).unwrap();
            sleep_us(1_000_000);
            external_rename(rig, "D", "E");
            sleep_us(delay_us);
            rig.mark("外部：E を Vault の外へ移す");
            rig.move_out("E", "E");
            sleep_us(delay_us);
            external_rename(rig, "X", "E");
        },
        |others| {
            let position = |change: &VaultChange| others.iter().position(|c| c == change);
            let gone = position(&external_removed("E", EntryKind::Folder));
            let back = position(&folder_renamed("X", "E"));
            matches!((gone, back), (Some(a), Some(b)) if a < b)
        },
    );
}

/// 名前が変わったノートの入ったフォルダを、Vault の外へ移して、戻す
#[test]
#[ignore = "WX8：本物の監視で通知の列を記録する"]
fn repro_events_of_moved_note_folder_taken_out_and_back() {
    count_events(
        "通知の列：ノートの名前を変え、そのフォルダを Vault の外へ移して戻す（外部の操作だけ）",
        true,
        |rig, delay_us| {
            external_rename(rig, "D/a.md", "D/f.md");
            sleep_us(delay_us);
            rig.mark("外部：D を Vault の外へ移す");
            rig.move_out("D", "D");
            sleep_us(delay_us);
            rig.mark("外部：D を Vault に戻す");
            rig.move_in("D", "D");
        },
        |others| {
            let away = note_renamed("D/a.md", "D/f.md");
            let away = others.iter().position(|c| *c == away);
            let gone = external_removed("D", EntryKind::Folder);
            let gone = others.iter().position(|c| *c == gone);
            let back = others
                .iter()
                .position(|c| matches!(c, VaultChange::Created { path, .. } if path.0 == "D/f.md"));
            matches!((away, gone, back), (Some(a), Some(b), Some(c)) if a < b && b < c)
        },
    );
}

/// 元のパス `D/a.md` にノートが現れ、その通知を受けて画面が読む前後に、フォルダの名前が変わる。
/// `prepare` で前の操作をし、`appear` で `D/a.md` にノートを置く。`shown` は、現れたことを示す通知である。
/// 読み取りは、画面と同じく通知を受けてすぐ始める（IPC の往復の時間は含まない）。
/// 「起きた」は、通知を受けて読んだのに、フォルダの名前がもう変わっていて読めず、フォルダの `renamed` がその後に
/// 届いた回である
fn count_reads_while_the_folder_is_renamed(
    name: &str,
    prepare: impl Fn(&Rig) + Sync,
    appear: impl Fn(&Rig) + Sync,
    shown: impl Fn(&VaultChange) -> bool + Sync,
) {
    run_trials(name, sweep(195_000, 235_000), threads(), |trial| {
        let sb = Sandbox::new();
        sb.write("D/a.md", "v0");
        let mut rig = Rig::open(sb);
        warm(&rig, "D/a.md");
        rig.act();
        prepare(&rig);
        appear(&rig);
        let delay = trial.delay_us;
        let has_shown = |rig: &Rig| rig.changes().iter().any(&shown);
        let mut read = String::from("通知が届かない");
        let mut absent = false;
        std::thread::scope(|scope| {
            scope.spawn(|| {
                sleep_us(delay);
                rescan::move_path(rig.sb.path("D"), rig.sb.path("E"));
                rig.mark("外部：D -> E（済み）");
            });
            let until = Instant::now() + Duration::from_secs(3);
            while Instant::now() < until && !has_shown(&rig) {
                sleep_us(200);
            }
            if has_shown(&rig) {
                let result = crate::fs_ops::read_note_in(&rig.vault, &vp("D/a.md"));
                absent = matches!(result, Err(crate::ipc::IpcError::NotFound { .. }));
                read = match result {
                    Ok(_) => "読めた".to_string(),
                    Err(err) => format!("{err:?}"),
                };
                rig.mark(&format!("画面にあたる読み取り D/a.md：{read}"));
            }
        });
        rig.idle();
        let changes = rig.changes();
        let back = changes.iter().position(&shown);
        let moved = folder_renamed("D", "E");
        let moved = changes.iter().position(|c| *c == moved);
        Outcome {
            hit: absent && matches!((back, moved), (Some(a), Some(b)) if a < b),
            note: read,
            log: rig.dump(all),
        }
    });
}

/// ノートの名前が変わって、元に戻る
#[test]
#[ignore = "WX8：本物の監視で再現を試す"]
fn repro_note_renamed_back_and_read_while_the_folder_is_renamed() {
    count_reads_while_the_folder_is_renamed(
        "元の名前に戻った通知を受けてノートを読む時刻の前後に、フォルダの名前を変える（外部の操作だけ）",
        |rig| {
            external_rename(rig, "D/a.md", "D/f.md");
            sleep_us(1_000_000);
        },
        |rig| external_rename(rig, "D/f.md", "D/a.md"),
        |c| *c == note_renamed("D/f.md", "D/a.md"),
    );
}

/// 移動先のノートが消えて作り直されてから、元の名前に戻る
#[test]
#[ignore = "WX8：本物の監視で再現を試す"]
fn repro_recreated_note_renamed_back_and_read_while_the_folder_is_renamed() {
    count_reads_while_the_folder_is_renamed(
        "作り直された移動先が元の名前に戻り、その通知を受けてノートを読む時刻の前後に、フォルダの名前を変える（外部の操作だけ）",
        |rig| {
            external_rename(rig, "D/a.md", "D/f.md");
            sleep_us(1_000_000);
            external_remove(rig, "D/f.md");
            sleep_us(1_000_000);
            rig.mark("外部：D/f.md を作り直す");
            rig.sb.write("D/f.md", "recreated");
            sleep_us(1_000_000);
        },
        |rig| external_rename(rig, "D/f.md", "D/a.md"),
        |c| *c == note_renamed("D/f.md", "D/a.md"),
    );
}

/// ノートの名前が変わった後、元の名前で別のノートが作られる
#[test]
#[ignore = "WX8：本物の監視で再現を試す"]
fn repro_note_created_at_the_old_name_and_read_while_the_folder_is_renamed() {
    count_reads_while_the_folder_is_renamed(
        "元の名前で作られた通知を受けてノートを読む時刻の前後に、フォルダの名前を変える（外部の操作だけ）",
        |rig| {
            external_rename(rig, "D/a.md", "D/f.md");
            sleep_us(1_000_000);
        },
        |rig| {
            rig.mark("外部：D/a.md を作る");
            rig.sb.write("D/a.md", "another");
        },
        |c| matches!(c, VaultChange::Created { path, .. } if path.0 == "D/a.md"),
    );
}

/// 外部でノートを消し、`removed` が届くまで待つ
fn remove_and_wait(rig: &Rig, rel: &str) {
    external_remove(rig, rel);
    let removed = external_removed(rel, EntryKind::Note);
    assert!(wait_until(Duration::from_secs(5), || rig
        .changes()
        .contains(&removed)));
    sleep_us(1_000_000);
}

/// ノートが消えた後、元の名前で作り直される（WX10。画面が読む前にフォルダの名前が変わっても、
/// 作り直されたノートの移動先を示すことを、画面の側の試験で確かめる）
#[test]
#[ignore = "WX10：本物の監視で再現を試す"]
fn repro_removed_note_recreated_and_read_while_the_folder_is_renamed() {
    count_reads_while_the_folder_is_renamed(
        "消えたノートが作り直された通知を受けてノートを読む時刻の前後に、フォルダの名前を変える（外部の操作だけ）",
        |rig| remove_and_wait(rig, "D/a.md"),
        |rig| {
            rig.mark("外部：D/a.md を作り直す");
            rig.sb.write("D/a.md", "recreated");
        },
        |c| matches!(c, VaultChange::Created { path, .. } if path.0 == "D/a.md"),
    );
}

/// ノートが消えた後、フォルダの名前が変わって戻り、ノートが元の名前で作り直される（WX10）
#[test]
#[ignore = "WX10：本物の監視で再現を試す"]
fn repro_removed_note_recreated_after_the_folder_came_back_and_read_while_it_is_renamed() {
    count_reads_while_the_folder_is_renamed(
        "ノートが消え、フォルダの名前が変わって戻り、作り直されたノートを読む時刻の前後に、またフォルダの名前を変える（外部の操作だけ）",
        |rig| {
            remove_and_wait(rig, "D/a.md");
            external_rename(rig, "D", "G");
            sleep_us(1_000_000);
            external_rename(rig, "G", "D");
            sleep_us(1_000_000);
        },
        |rig| {
            rig.mark("外部：D/a.md を作り直す");
            rig.sb.write("D/a.md", "recreated");
        },
        |c| matches!(c, VaultChange::Created { path, .. } if path.0 == "D/a.md"),
    );
}

/// フォルダの中のノートを書き換えた直後に、フォルダの名前を変える
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_edit_child_then_rename_folder() {
    run_trials(
        "組を前の処理が崩す：中のノートを書き換えた直後にフォルダの名前を変える（外部の操作だけ）",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/x.md", "v0");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：D/x.md を書き換える");
            rig.sb.write("D/x.md", "v1-external-edit");
            sleep_us(trial.delay_us);
            rig.mark("外部：D -> E");
            rescan::move_path(rig.sb.path("D"), rig.sb.path("E"));
            finish_by_rename(&rig, "D", "E")
        },
    );
}

/// 組の境目：別のファイルの書き換えでまとめを始め、まとめの時刻（200 ミリ秒）の前後に名前を変える
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_rename_at_the_batch_boundary() {
    run_trials(
        "組の境目：まとめの時刻の前後に名前を変える（外部の操作だけ）",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("a.md", "a");
            sb.write("t.md", "t");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：t.md を書き換える（まとめが始まる）");
            rig.sb.write("t.md", "t-edited");
            sleep_us(trial.delay_us);
            rig.mark("外部：a.md -> b.md");
            fs::rename(rig.sb.path("a.md"), rig.sb.path("b.md")).unwrap();
            finish_by_rename(&rig, "a.md", "b.md")
        },
    );
}

/// 書き換えの記録が照合される時刻の前後に、そのノートの名前を変える。名前変更の記録は、書き換えの照合より後に届く
/// ことがある
#[test]
#[ignore = "WX6：本物の監視で再現を試す"]
fn repro_edit_then_rename_note_at_the_batch_boundary() {
    run_trials(
        "組の境目：ノートを書き換え、その照合の時刻の前後に名前を変える（外部の操作だけ）",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("a.md", "v0");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：a.md を書き換える");
            rig.sb.write("a.md", "v1-external-edit");
            sleep_us(trial.delay_us);
            rig.mark("外部：a.md -> b.md");
            fs::rename(rig.sb.path("a.md"), rig.sb.path("b.md")).unwrap();
            finish_by_rename(&rig, "a.md", "b.md")
        },
    );
}

/// フォルダの名前変更が照合される時刻の前後に、中のノートの名前を変える
#[test]
#[ignore = "WX6：本物の監視で再現を試す"]
fn repro_rename_folder_then_child_at_the_batch_boundary() {
    run_trials(
        "組の境目：フォルダの名前を変え、その照合の時刻の前後に中のノートの名前を変える（外部の操作だけ）",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/a.md", "v0");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：D -> E");
            fs::rename(rig.sb.path("D"), rig.sb.path("E")).unwrap();
            sleep_us(trial.delay_us);
            rig.mark("外部：E/a.md -> E/f.md");
            fs::rename(rig.sb.path("E/a.md"), rig.sb.path("E/f.md")).unwrap();
            finish_by_rename(&rig, "E/a.md", "E/f.md")
        },
    );
}

/// 中のノートの書き換えが照合される時刻の前後に、フォルダの名前を変える
#[test]
#[ignore = "WX6：本物の監視で再現を試す"]
fn repro_edit_child_then_rename_folder_at_the_batch_boundary() {
    run_trials(
        "組の境目：中のノートを書き換え、その照合の時刻の前後にフォルダの名前を変える（外部の操作だけ）",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/x.md", "v0");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：D/x.md を書き換える");
            rig.sb.write("D/x.md", "v1-external-edit");
            sleep_us(trial.delay_us);
            rig.mark("外部：D -> E");
            rescan::move_path(rig.sb.path("D"), rig.sb.path("E"));
            finish_by_rename(&rig, "D", "E")
        },
    );
}

// ───────────── アプリの操作が関わる形 ─────────────

/// ファイルを外部で 1 回書き換え、`modified` が届くのを待つ（写しの指紋を計算済みにする）
fn warm(rig: &Rig, rel: &str) {
    rig.sb.write(rel, "v0-warm");
    assert!(
        wait_until(LONG, || rig.recorder.changes().iter().any(
            |c| matches!(c, VaultChange::Modified { path, .. } if path.0 == rel)
        )),
        "準備の書き換えが届かない"
    );
    rig.idle();
}

/// 形 3・形 1c・添付：外部の書き換えの後、照合の前に、アプリがそのファイルの名前を変える
fn edit_then_app_rename(trial: &Trial, ext: &str, case_change: bool) -> Outcome {
    let sb = Sandbox::new();
    let (n, upper, m) = (format!("n.{ext}"), format!("N.{ext}"), format!("m.{ext}"));
    sb.write(&n, "v0");
    let mut rig = Rig::open(sb);
    warm(&rig, &n);
    rig.act();
    let current = if case_change {
        rig.mark("外部：綴りだけを変える");
        fs::rename(rig.sb.path(&n), rig.sb.path(&upper)).unwrap();
        upper
    } else {
        n
    };
    rig.mark("外部：書き換える");
    rig.sb.write(&current, "v1-external-edit");
    sleep_us(trial.delay_us);
    let result = rig.app_rename(&current, &m);
    rig.idle();
    if result != "成功" {
        return Outcome {
            hit: false,
            note: format!("アプリの名前変更が{result}"),
            log: rig.dump(all),
        };
    }
    let hit = !rig.has_modified_as_on_disk(&m);
    let list = if rig.list_matches() {
        "一覧はディスクと同じ"
    } else {
        "一覧もディスクと違う"
    };
    let note = if hit {
        format!("外部の書き換えの modified が届かない。{list}")
    } else {
        format!("外部の書き換えの modified が届いた。{list}")
    };
    Outcome {
        hit,
        note,
        log: rig.dump(all),
    }
}

#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_external_edit_then_app_rename() {
    run_trials(
        "形 3：外部の書き換えの後、照合の前にアプリがノートの名前を変える",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| edit_then_app_rename(trial, "md", false),
    );
}

#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_external_case_change_and_edit_then_app_rename() {
    run_trials(
        "形 1c：外部が綴りを変えて書き換えたノートを、照合の前にアプリが名前変更する",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| edit_then_app_rename(trial, "md", true),
    );
}

#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_external_edit_then_app_rename_of_an_attachment() {
    run_trials(
        "添付の名前変更の前の書き換え：外部の書き換えの後、照合の前にアプリが添付の名前を変える",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| edit_then_app_rename(trial, "png", false),
    );
}

/// 指紋が未計算のノートを、外部が大きさと更新日時を保って書き換えた直後に、アプリが名前を変える。更新日時と大きさでは
/// 違いが分からないので、旧名の記録が、アプリの操作の終わりより先に処理役へ届いているかで決まる
#[test]
#[ignore = "WX3：本物の監視で再現を試す"]
fn repro_external_edit_keeping_time_of_an_uncomputed_note_then_app_rename() {
    run_trials(
        "未計算のノートを、外部が大きさと更新日時を保って書き換えた直後に、アプリが名前を変える",
        spread(&[0]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("n.md", "aaaa");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：大きさと更新日時を保って書き換える");
            rewrite_keeping_time(&rig.sb, "n.md", "bbbb");
            sleep_us(trial.delay_us);
            let result = rig.app_rename("n.md", "m.md");
            rig.idle();
            let hit = result == "成功" && !rig.has_modified_as_on_disk("m.md");
            Outcome {
                hit,
                note: format!("アプリの名前変更：{result}"),
                log: rig.dump(all),
            }
        },
    );
}

/// 形 1a：外部で消えたフォルダの名前へ、アプリがノートを動かす
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_app_move_onto_the_name_of_a_removed_folder() {
    run_trials(
        "形 1a：外部で消えたフォルダの名前へ、照合の前にアプリがノートを動かす",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("P.md/x.md", "x");
            sb.write("q.md", "q");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：フォルダ P.md を Vault の外へ移す");
            rig.move_out("P.md", "old-P");
            sleep_us(trial.delay_us);
            rig.app_rename("q.md", "P.md");
            finish_by_list(&rig)
        },
    );
}

/// 形 1b：外部で消えたフォルダと同じ名前で、アプリがフォルダを作る
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_app_create_folder_with_the_name_of_a_removed_folder() {
    run_trials(
        "形 1b：外部で消えたフォルダと同じ名前で、照合の前にアプリがフォルダを作る",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("P/x.md", "x");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：フォルダ P を Vault の外へ移す");
            rig.move_out("P", "old-P");
            sleep_us(trial.delay_us);
            rig.app_create_folder("P");
            finish_by_list(&rig)
        },
    );
}

/// 新しいファイルを作る保存：外部で消えたフォルダと同じ名前で、アプリがノートを保存する
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_app_save_new_note_with_the_name_of_a_removed_folder() {
    run_trials(
        "新しいファイルを作る保存：外部で消えたフォルダと同じ名前で、照合の前にアプリが保存する",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("P.md/x.md", "x");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：フォルダ P.md を Vault の外へ移す");
            rig.move_out("P.md", "old-P");
            sleep_us(trial.delay_us);
            rig.app_save("P.md", "new note", None);
            // 保存は `vault-changed` を送らない（画面が自分で一覧に足す）ので、届いたイベントの一覧では
            // 決められない。写しとディスクの違いで決める
            rig.idle();
            let diff = rig.snapshot_diff();
            Outcome {
                hit: !diff.is_empty(),
                note: format!("写しとディスクの違い（走査が直したもの）: {diff:?}"),
                log: rig.dump(all),
            }
        },
    );
}

/// 形 2：外部の名前変更と書き換えの照合の時刻に、アプリが旧名のノートを保存しようとする
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_app_save_of_the_old_name_at_the_batch_time() {
    run_trials(
        "形 2：外部の名前変更の照合の時刻に、アプリが旧名のノートを保存しようとする",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("a.md", "v0");
            let mut rig = Rig::open(sb);
            let expected = disk_fp(&rig.sb, "a.md");
            rig.act();
            rig.mark("外部：a.md -> b.md");
            fs::rename(rig.sb.path("a.md"), rig.sb.path("b.md")).unwrap();
            rig.mark("外部：b.md を書き換える");
            rig.sb.write("b.md", "v1-external-edit");
            sleep_us(trial.delay_us);
            rig.app_save("a.md", "typed in the tab", Some(expected));
            finish_by_rename(&rig, "a.md", "b.md")
        },
    );
}

/// ノートを書き換えてすぐに名前を変え、その照合の時刻に、アプリが旧名のノートを保存しようとする
#[test]
#[ignore = "WX6：本物の監視で再現を試す"]
fn repro_app_save_of_the_old_name_after_an_edit_and_a_rename() {
    run_trials(
        "書き換えと名前変更の照合の時刻に、アプリが旧名のノートを保存しようとする",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("a.md", "v0");
            let mut rig = Rig::open(sb);
            let expected = disk_fp(&rig.sb, "a.md");
            rig.act();
            rig.mark("外部：a.md を書き換え、a.md -> b.md");
            rig.sb.write("a.md", "v1-external-edit");
            fs::rename(rig.sb.path("a.md"), rig.sb.path("b.md")).unwrap();
            sleep_us(trial.delay_us);
            rig.app_save("a.md", "typed in the tab", Some(expected));
            finish_by_rename(&rig, "a.md", "b.md")
        },
    );
}

/// フォルダの大文字と小文字だけを変え、その照合の時刻の前後に、中のノートの名前を変える
#[test]
#[ignore = "WX6：本物の監視で再現を試す"]
fn repro_case_only_folder_rename_then_child_at_the_batch_boundary() {
    run_trials(
        "フォルダの綴りだけを変え、その照合の時刻の前後に中のノートの名前を変える",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("Dir/a.md", "v0");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：Dir -> dir");
            fs::rename(rig.sb.path("Dir"), rig.sb.path("dir")).unwrap();
            sleep_us(trial.delay_us);
            rig.mark("外部：dir/a.md -> dir/b.md");
            fs::rename(rig.sb.path("dir/a.md"), rig.sb.path("dir/b.md")).unwrap();
            finish_by_rename(&rig, "dir/a.md", "dir/b.md")
        },
    );
}

/// 移動の途中の置き換え：アプリの名前変更とほぼ同時に、外部がそのノートを別のファイルで置き換える
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_external_replace_during_app_rename() {
    run_trials(
        "移動の途中の置き換えの作成日時：アプリの名前変更とほぼ同時に、外部がノートを置き換える",
        sweep(0, 3_000),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("n.md", "v0");
            fs::write(sb.base.join("outside/replacement.md"), "v1-replaced").unwrap();
            let mut rig = Rig::open(sb);
            warm(&rig, "n.md");
            rig.act();
            let delay = trial.delay_us;
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    sleep_us(delay);
                    rig.mark("外部：n.md を別のファイルで置き換える");
                    let _ = fs::rename(
                        rig.sb.base.join("outside/replacement.md"),
                        rig.sb.path("n.md"),
                    );
                });
                sleep_us(1_500);
                rig.app_rename("n.md", "m.md");
            });
            rig.idle();
            // 同じパスに、同じ指紋の modified が 2 回以上届いたか
            let mut seen: Vec<(String, String)> = Vec::new();
            let mut twice = false;
            for change in rig.changes() {
                if let VaultChange::Modified {
                    path, fingerprint, ..
                } = change
                {
                    let item = (path.0, fingerprint.sha256);
                    twice |= seen.contains(&item);
                    seen.push(item);
                }
            }
            let list = if rig.list_matches() {
                "一覧はディスクと同じ"
            } else {
                "一覧がディスクと違う"
            };
            Outcome {
                hit: twice || !rig.list_matches(),
                note: format!("同じ指紋の modified が重なったか：{twice}。{list}"),
                log: rig.dump(all),
            }
        },
    );
}

// ───────────── あふれと、読めないフォルダ ─────────────

/// 読み取りの設定が製品の既定のままで、大量の作成であふれが起きるか（再走査が始まった回数を数える）
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_overflow_with_default_options() {
    let rounds = env_number("WX1F_STORMS", 5);
    println!("\n## あふれ：製品の既定の設定で、4 本のスレッドが 3 秒間ファイルを作り続ける");
    for round in 0..rounds {
        let sb = Sandbox::new();
        let rig = Rig::open_with(sb, Options::default(), false);
        let stop = AtomicBool::new(false);
        let made = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for t in 0..4 {
                let (rig, stop, made) = (&rig, &stop, &made);
                scope.spawn(move || {
                    let dir = rig.sb.path(&format!("copied/t{t}"));
                    fs::create_dir_all(&dir).unwrap();
                    let mut i = 0;
                    while !stop.load(Ordering::SeqCst) {
                        fs::write(
                            dir.join(format!("copied-file-with-long-name-{i:06}.md")),
                            "x",
                        )
                        .unwrap();
                        i += 1;
                    }
                    made.fetch_add(i, Ordering::SeqCst);
                });
            }
            std::thread::sleep(Duration::from_secs(3));
            stop.store(true, Ordering::SeqCst);
        });
        // 作成の照合には時間がかかる。イベントが途切れても終わりとはみなさず、一覧が合うまで待つ
        let waited = Instant::now();
        let matched = wait_until(Duration::from_secs(180), || {
            std::thread::sleep(Duration::from_millis(500));
            !rig.watchers.is_rescanning() && rig.list_matches()
        });
        let waited = waited.elapsed().as_secs_f64();
        let started = lock(&rig.log)
            .iter()
            .filter(|(_, text)| text.starts_with("再走査 started"))
            .count();
        println!(
            "{} 回目：作ったファイル {} 個、再走査 {} 回、書き込みの後 {waited:.0} 秒で一覧がディスクと{}",
            round + 1,
            made.load(Ordering::SeqCst),
            started,
            if matched { "同じになった" } else { "同じにならない" }
        );
    }
}

/// 形 4 の仲間：あふれが続く間に、フォルダを共有なしで開いて読めなくし、途中で放す。
/// 書き込みが終わった後に、再走査が終わるかを見る
fn storm_with_held_folder(options: Options, pace_us: u64) -> Outcome {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    let sb = Sandbox::new();
    for i in 0..5 {
        sb.write(&format!("held/k{i}.md"), "keep");
    }
    let mut rig = Rig::open_with(sb, options, false);
    rig.act();
    let stop = AtomicBool::new(false);
    let made = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        let (rig, stop, made) = (&rig, &stop, &made);
        scope.spawn(move || {
            let mut i = 0;
            while !stop.load(Ordering::SeqCst) {
                let dir = rig.sb.path(&format!("copied/d{}", i / 500));
                if i % 500 == 0 {
                    fs::create_dir_all(&dir).unwrap();
                }
                fs::write(
                    dir.join(format!("copied-file-with-long-name-{i:06}.md")),
                    "x",
                )
                .unwrap();
                i += 1;
                sleep_us(pace_us);
            }
            made.store(i, Ordering::SeqCst);
        });
        std::thread::sleep(Duration::from_secs(1));
        rig.mark("外部：フォルダ held を共有なしで開く（中身を読めなくする）");
        let held = fs::OpenOptions::new()
            .access_mode(FILE_LIST_DIRECTORY)
            .share_mode(0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(rig.sb.path("held"))
            .unwrap();
        std::thread::sleep(Duration::from_secs(12));
        drop(held);
        rig.mark("外部：フォルダ held を放す");
        std::thread::sleep(Duration::from_secs(9));
        stop.store(true, Ordering::SeqCst);
    });
    rig.mark("外部：書き込みを終える");
    let done = wait_until(Duration::from_secs(45), || {
        std::thread::sleep(Duration::from_millis(500));
        !rig.watchers.is_rescanning()
    });
    let count = |head: &str| {
        lock(&rig.log)
            .iter()
            .filter(|(_, text)| text.starts_with(head))
            .count()
    };
    let note = format!(
        "作ったファイル {} 個、started {} 回、finished {} 回、書き込みの後 45 秒で再走査が{}",
        made.load(Ordering::SeqCst),
        count("再走査 started"),
        count("再走査 finished"),
        if done {
            "終わった"
        } else {
            "終わらない"
        }
    );
    Outcome {
        hit: !done,
        note,
        log: rig.dump(|text| !text.starts_with("通知")),
    }
}

/// 読み取りの設定は製品の既定のまま
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_storm_default_buffer() {
    let trials = (0..env_number("WX1F_STORMS", 5))
        .map(|_| Trial {
            label: "既定のバッファ（64 KiB）".into(),
            delay_us: 0,
        })
        .collect();
    run_trials(
        "形 4 の仲間：書き込みが続く間に、読めないフォルダが読めるようになる（製品の既定の設定）",
        trials,
        1,
        |_| storm_with_held_folder(Options::default(), 0),
    );
}

/// 読み取りのバッファを 1 KiB にし、1 回読むごとに 30 ミリ秒待たせて、あふれを続けて起こす。
/// 設定を変えているので、本物の再現には数えない
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_storm_small_buffer() {
    let trials = (0..env_number("WX1F_STORMS", 5))
        .map(|_| Trial {
            label: "バッファ 1 KiB、読み取りごとに 30 ms 待つ".into(),
            delay_us: 0,
        })
        .collect();
    run_trials(
        "形 4 の仲間：あふれが続く間に、読めないフォルダが読めるようになる（読み取りの設定を変えた）",
        trials,
        1,
        |_| {
            let options = Options {
                buffer_bytes: 1024,
                read_delay: Duration::from_millis(30),
                ..Options::default()
            };
            storm_with_held_folder(options, 3_000)
        },
    );
}

// ───────────── 短い名前 ─────────────

/// ファイルの短い名前（8.3 形式）。求められなければ空
fn short_name(path: &std::path::Path) -> String {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut buf = vec![0u16; 1024];
    // SAFETY: `wide` は 0 で終わり、`buf` の長さを渡している
    let len = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    let full = String::from_utf16_lossy(&buf[..(len as usize).min(buf.len())]);
    full.rsplit(['\\', '/'])
        .next()
        .unwrap_or_default()
        .to_string()
}

/// 短い名前（8.3 形式）のパスで、外部がノートを消すか、名前を変えるか、Vault の外へ移す
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_operations_through_a_short_name() {
    let total = env_number("WX1F_N", 200);
    let kinds = ["消す", "名前を変える", "Vault の外へ移す", "書き換える"];
    let trials = (0..total)
        .map(|i| Trial {
            label: kinds[i % kinds.len()].to_string(),
            delay_us: 0,
        })
        .collect();
    run_trials(
        "短い名前：短い名前のパスで、外部がノートを操作する",
        trials,
        threads(),
        |trial| {
            let long = "long name of a note.md";
            let sb = Sandbox::new();
            sb.write(long, "v0");
            let mut rig = Rig::open(sb);
            let short = short_name(&rig.sb.path(long));
            // 短い名前が作られないドライブでは試せない。「起きなかった」に数えず、試験を落とす
            assert!(
                !short.is_empty() && !short.eq_ignore_ascii_case(long),
                "このドライブでは短い名前が作られない"
            );
            rig.act();
            rig.mark(&format!("外部：短い名前 {short} のパスで{}", trial.label));
            let via = rig.sb.path(&short);
            match trial.label.as_str() {
                "消す" => fs::remove_file(via).unwrap(),
                "名前を変える" => fs::rename(via, rig.sb.path("renamed.md")).unwrap(),
                "Vault の外へ移す" => {
                    fs::rename(via, rig.sb.base.join("outside/moved.md")).unwrap()
                }
                _ => fs::write(via, "v1-through-the-short-name").unwrap(),
            }
            if trial.label == "書き換える" {
                rig.idle();
                let hit = !rig.has_modified_as_on_disk(long);
                return Outcome {
                    hit,
                    note: format!("書き換えの modified が届いたか：{}", !hit),
                    log: rig.dump(all),
                };
            }
            finish_by_list(&rig)
        },
    );
}

/// まとめの時刻の前後に、フォルダの中のノートを短い名前のパスで消し、同じフォルダに別のノートを作る。
/// フォルダ自身の変更の記録が、次のまとめに残ることがある（WX2 で追加）
#[test]
#[ignore = "WX2：本物の監視で再現を試す"]
fn repro_short_name_removal_in_a_folder_at_the_batch_boundary() {
    run_trials(
        "短い名前：まとめの時刻の前後に、フォルダの中のノートを短い名前のパスで消す",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let long = "dir/long name of a note.md";
            let sb = Sandbox::new();
            sb.write(long, "v0");
            sb.write("t.md", "t");
            let mut rig = Rig::open(sb);
            let short = short_name(&rig.sb.path(long));
            assert!(short.contains('~'), "このドライブでは短い名前が作られない");
            rig.act();
            rig.mark("外部：t.md を書き換える（まとめが始まる）");
            rig.sb.write("t.md", "t-edited");
            sleep_us(trial.delay_us);
            rig.mark(&format!("外部：短い名前 dir/{short} のパスで消す"));
            fs::remove_file(rig.sb.path(&format!("dir/{short}"))).unwrap();
            rig.mark("外部：dir/z.md を作る");
            rig.sb.write("dir/z.md", "z");
            finish_by_list(&rig)
        },
    );
}

/// まとめの時刻の前後に、フォルダの中のノートを短い名前のパスで消し、フォルダの名前を変えてすぐに戻す（WX2 で追加）
#[test]
#[ignore = "WX2：本物の監視で再現を試す"]
fn repro_short_name_removal_then_folder_renamed_back() {
    run_trials(
        "短い名前：まとめの時刻の前後に、短い名前のパスで消し、親フォルダの名前を変えて戻す",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let long = "dir/long name of a note.md";
            let sb = Sandbox::new();
            sb.write(long, "v0");
            sb.write("t.md", "t");
            let mut rig = Rig::open(sb);
            let short = short_name(&rig.sb.path(long));
            assert!(short.contains('~'), "このドライブでは短い名前が作られない");
            rig.act();
            rig.mark("外部：t.md を書き換える（まとめが始まる）");
            rig.sb.write("t.md", "t-edited");
            sleep_us(trial.delay_us);
            rig.mark(&format!("外部：短い名前 dir/{short} のパスで消す"));
            fs::remove_file(rig.sb.path(&format!("dir/{short}"))).unwrap();
            for (from, to) in [("dir", "tmp"), ("tmp", "dir")] {
                rig.mark(&format!("外部：{from} -> {to}"));
                // 処理役がフォルダを読んでいる間は名前を変えられないことがあるので、できるまで繰り返す
                assert!(
                    wait_until(LONG, || fs::rename(rig.sb.path(from), rig.sb.path(to))
                        .is_ok()),
                    "フォルダの名前を変えられない"
                );
            }
            finish_by_list(&rig)
        },
    );
}

/// 上と同じ操作で、親フォルダも短い名前のパスで指す（WX2 で追加）
#[test]
#[ignore = "WX2：本物の監視で再現を試す"]
fn repro_short_name_removal_through_a_short_folder_name_then_renamed_back() {
    run_trials(
        "短い名前：まとめの時刻の前後に、親フォルダも短い名前のパスで消し、親フォルダの名前を変えて戻す",
        sweep(190_000, 215_000),
        threads(),
        |trial| {
            let folder = "long name of a folder";
            let sb = Sandbox::new();
            sb.write(&format!("{folder}/x.md"), "v0");
            sb.write(&format!("{folder}/keep.md"), "v0");
            sb.write("t.md", "t");
            let mut rig = Rig::open(sb);
            let short = short_name(&rig.sb.path(folder));
            assert!(short.contains('~'), "このドライブでは短い名前が作られない");
            rig.act();
            rig.mark("外部：t.md を書き換える（まとめが始まる）");
            rig.sb.write("t.md", "t-edited");
            sleep_us(trial.delay_us);
            rig.mark(&format!("外部：短い名前 {short}/x.md のパスで消す"));
            fs::remove_file(rig.sb.path(&format!("{short}/x.md"))).unwrap();
            for (from, to) in [(folder, "tmp"), ("tmp", folder)] {
                rig.mark(&format!("外部：{from} -> {to}"));
                // 処理役がフォルダを読んでいる間は名前を変えられないことがあるので、できるまで繰り返す
                assert!(
                    wait_until(LONG, || fs::rename(rig.sb.path(from), rig.sb.path(to))
                        .is_ok()),
                    "フォルダの名前を変えられない"
                );
            }
            finish_by_list(&rig)
        },
    );
}

/// 短い名前のパスで消した後、親フォルダを 300 ミリ秒の間だけ共有なしで開いて中身を読めなくし、放した直後に
/// 同じフォルダの別のノートの名前を変える（WX2 で追加）
#[test]
#[ignore = "WX2：本物の監視で再現を試す"]
fn repro_short_name_removal_in_a_locked_folder_then_rename() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    run_trials(
        "短い名前：親フォルダを読めない間に照合が来て、放した直後に別のノートの名前を変える",
        spread(&[300]),
        threads(),
        |trial| {
            let long = "dir/long name of a note.md";
            let sb = Sandbox::new();
            sb.write(long, "v0");
            sb.write("dir/a.md", "a");
            let mut rig = Rig::open(sb);
            let short = short_name(&rig.sb.path(long));
            assert!(short.contains('~'), "このドライブでは短い名前が作られない");
            rig.act();
            rig.mark(&format!("外部：短い名前 dir/{short} のパスで消す"));
            fs::remove_file(rig.sb.path(&format!("dir/{short}"))).unwrap();
            rig.mark("外部：dir を共有なしで開く");
            let held = fs::OpenOptions::new()
                .access_mode(FILE_LIST_DIRECTORY)
                .share_mode(0)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(rig.sb.path("dir"))
                .unwrap();
            sleep_us(trial.delay_us);
            drop(held);
            rig.mark("外部：dir を放し、dir/a.md -> dir/b.md");
            fs::rename(rig.sb.path("dir/a.md"), rig.sb.path("dir/b.md")).unwrap();
            finish_by_rename(&rig, "dir/a.md", "dir/b.md")
        },
    );
}

/// フォルダの中のノートを外部が書き換えた後、照合の前に、アプリがフォルダの名前を変える
#[test]
#[ignore = "WX1F：本物の監視で再現を試す"]
fn repro_external_edit_of_a_child_then_app_rename_of_the_folder() {
    run_trials(
        "フォルダを移したときの中のノート：外部の書き換えの後、照合の前にアプリがフォルダの名前を変える",
        spread(&[0, 50, 150, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/x.md", "v0");
            let mut rig = Rig::open(sb);
            warm(&rig, "D/x.md");
            rig.act();
            rig.mark("外部：D/x.md を書き換える");
            rig.sb.write("D/x.md", "v1-external-edit");
            sleep_us(trial.delay_us);
            let result = rig.app_rename("D", "E");
            rig.idle();
            let hit = result == "成功" && !rig.has_modified_as_on_disk("E/x.md");
            let list = if rig.list_matches() {
                "一覧はディスクと同じ"
            } else {
                "一覧がディスクと違う"
            };
            Outcome {
                hit: hit || !rig.list_matches(),
                note: format!("名前変更は{result}。外部の書き換えの modified が届いたか：{}。{list}", !hit),
                log: rig.dump(all),
            }
        },
    );
}

/// フォルダの名前を変えてすぐに戻し、その直後に中のノートの名前を変える（WX4 で追加。フォルダの配下を比べる
/// 直しが、後ろの名前変更の組を崩さないかを確かめる）
#[test]
#[ignore = "WX4：本物の監視で再現を試す"]
fn repro_folder_renamed_back_then_child_renamed() {
    run_trials(
        "フォルダの名前を変えて戻した後に、中のノートの名前を変える（外部の操作だけ）",
        spread(&[0, 50, 150, 200, 300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/a.md", "a");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：D -> T -> D");
            fs::rename(rig.sb.path("D"), rig.sb.path("T")).unwrap();
            fs::rename(rig.sb.path("T"), rig.sb.path("D")).unwrap();
            sleep_us(trial.delay_us);
            rig.mark("外部：D/a.md -> D/b.md");
            fs::rename(rig.sb.path("D/a.md"), rig.sb.path("D/b.md")).unwrap();
            finish_by_rename(&rig, "D/a.md", "D/b.md")
        },
    );
}

/// フォルダの名前を変えて戻した後、そのフォルダを 300 ミリ秒の間だけ共有なしで開いて中身を読めなくし、放した
/// 直後に中のノートの名前を変える（WX4 で追加）
#[test]
#[ignore = "WX4：本物の監視で再現を試す"]
fn repro_folder_renamed_back_and_locked_then_child_renamed() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
    };

    run_trials(
        "名前を変えて戻したフォルダを読めない間に照合が来て、放した直後に中のノートの名前を変える",
        spread(&[300]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("D/a.md", "a");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：D -> T -> D");
            fs::rename(rig.sb.path("D"), rig.sb.path("T")).unwrap();
            fs::rename(rig.sb.path("T"), rig.sb.path("D")).unwrap();
            rig.mark("外部：D を共有なしで開く");
            let held = fs::OpenOptions::new()
                .access_mode(FILE_LIST_DIRECTORY)
                .share_mode(0)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(rig.sb.path("D"))
                .unwrap();
            sleep_us(trial.delay_us);
            drop(held);
            rig.mark("外部：D を放し、D/a.md -> D/b.md");
            fs::rename(rig.sb.path("D/a.md"), rig.sb.path("D/b.md")).unwrap();
            finish_by_rename(&rig, "D/a.md", "D/b.md")
        },
    );
}

/// 外部で消えたフォルダの名前へ、アプリが、同じ名前のノートを持つフォルダを動かす（WX4 で追加）。動かしたノートの
/// パスの `removed`（external）が届くと、もう付け替わったタブが消失として扱われるので、届いたら「起きた」とする
#[test]
#[ignore = "WX4：本物の監視で再現を試す"]
fn repro_app_folder_move_onto_the_name_of_a_removed_folder() {
    run_trials(
        "外部で消えたフォルダの名前へ、照合の前にアプリがフォルダを動かす（動かしたノートの removed が届くか）",
        spread(&[0, 10, 50, 150]),
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("A/x.md", "a");
            sb.write("B/x.md", "b");
            let mut rig = Rig::open(sb);
            rig.act();
            rig.mark("外部：フォルダ B を Vault の外へ移す");
            rig.move_out("B", "old-B");
            sleep_us(trial.delay_us);
            rig.app_rename("A", "B");
            rig.idle();
            let gone = rig.changes().iter().any(|c| {
                matches!(c, VaultChange::Removed { path, origin: ChangeOrigin::External, .. }
                    if path.0 == "B/x.md")
            });
            Outcome {
                hit: gone || !rig.list_matches(),
                note: format!("動かしたノートの removed が届いたか：{gone}"),
                log: rig.dump(all),
            }
        },
    );
}

/// 再走査の途中で、ゆっくりの調べ直しに入った子フォルダの比較と、親フォルダの比較が同じまとめに入ると、
/// `finished` が届かなくなるか（WX4 で追加）。読み取りの設定は製品の既定のままで、再走査は、
/// 4 本のスレッドの書き込みであふれが起きたときだけ始まる。始まった回数も書き出す
#[test]
#[ignore = "WX4：本物の監視で再現を試す"]
fn repro_parent_compared_with_a_slow_child_during_a_rescan() {
    let trials = (0..env_number("WX1F_STORMS", 5) * 4)
        .map(|i| {
            let before = [10, 50, 100, 150][i % 4];
            Trial {
                label: format!("期限の {before} ms 前"),
                // 1 回目の照合（200 ミリ秒後）から 25 回調べ直した後、5 秒で期限になる
                delay_us: (200 + 25 * 200 + 5000 - before) * 1000,
            }
        })
        .collect();
    let rescans = AtomicUsize::new(0);
    run_trials(
        "再走査の途中：ゆっくりの調べ直しの子フォルダと、親フォルダの比較が同じまとめに入る",
        trials,
        threads(),
        |trial| {
            let sb = Sandbox::new();
            sb.write("P/sub/old.md", "old");
            sb.write("held/k.md", "k");
            fs::create_dir_all(sb.base.join("outside/incoming/sub")).unwrap();
            fs::write(sb.base.join("outside/incoming/sub/new.md"), "new").unwrap();
            for t in 0..4 {
                fs::create_dir_all(sb.path(&format!("copied/t{t}"))).unwrap();
            }
            let mut rig = Rig::open_with(sb, Options::default(), false);
            rig.act();
            let other = hold_folder(&rig.sb.path("held"));
            let until = Instant::now() + Duration::from_millis(500);
            std::thread::scope(|scope| {
                for t in 0..4 {
                    let dir = rig.sb.path(&format!("copied/t{t}"));
                    scope.spawn(move || {
                        let mut i = 0;
                        while Instant::now() < until {
                            fs::write(dir.join(format!("copied-file-{i:06}.md")), "x").unwrap();
                            i += 1;
                        }
                    });
                }
            });
            rig.recorder.settle(Duration::from_millis(1500));
            let rescanning = rig.watchers.is_rescanning();
            if rescanning {
                rescans.fetch_add(1, Ordering::SeqCst);
            }
            rig.mark("外部：P を入れ替え、P/sub を共有なしで開く");
            rig.move_out("P", "old-P");
            rig.move_in("incoming", "P");
            let held = hold_folder(&rig.sb.path("P/sub"));
            sleep_us(trial.delay_us);
            drop(held);
            rig.mark("外部：P/sub を放し、P -> T -> P");
            fs::rename(rig.sb.path("P"), rig.sb.path("T")).unwrap();
            fs::rename(rig.sb.path("T"), rig.sb.path("P")).unwrap();
            drop(other);
            let done = wait_until(Duration::from_secs(20), || {
                std::thread::sleep(Duration::from_millis(200));
                !rig.watchers.is_rescanning() && rig.list_matches()
            });
            Outcome {
                hit: !done,
                note: format!("再走査の途中だったか：{rescanning}。20 秒で片付いたか：{done}"),
                log: rig.dump(|text| !text.starts_with("通知")),
            }
        },
    );
    println!("再走査が始まった回: {} 回", rescans.load(Ordering::SeqCst));
}
