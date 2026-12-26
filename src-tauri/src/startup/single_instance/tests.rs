//! 多重起動の防止と引き渡しのテスト（設計書 12.3 の 1・12.6.3）。本物の EarlyMD と重ならない名前を使う

use super::*;
use std::sync::atomic::AtomicU32;
use std::sync::mpsc;
use std::sync::Mutex;

/// テストでの待ち時間（短くして速く終わらせる）
const WAIT: Duration = Duration::from_millis(400);

/// テストごとに別の名前（本物の EarlyMD・旧名の ew-edit の名前と重ならない）
fn test_names() -> InstanceNames {
    static N: AtomicU32 = AtomicU32::new(0);
    let n = N.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    instance_names(
        "S-1-0-0",
        sys::current_session_id(),
        Some(&format!("test-{}-{n}-{nanos}", std::process::id())),
    )
}

fn primary(names: &InstanceNames) -> InstanceLock {
    match decide(names, &[], WAIT, 1) {
        Decision::Primary(lock) => lock,
        other => panic!("最初の起動にならない: {other:?}"),
    }
}

fn collecting_listener(lock: &InstanceLock) -> mpsc::Receiver<Vec<String>> {
    let (tx, rx) = mpsc::channel();
    lock.listen(move |paths| {
        let _ = tx.send(paths);
    })
    .expect("待ち受けを始められる");
    rx
}

#[test]
fn names_are_per_user_and_session() {
    let a = instance_names("S-1-5-21-1-2-3-1001", 1, None);
    assert_eq!(
        a.mutex,
        "Local\\local.earlymd.app.S-1-5-21-1-2-3-1001.instance"
    );
    assert_eq!(
        a.pipe,
        r"\\.\pipe\local.earlymd.app.S-1-5-21-1-2-3-1001.1.open"
    );
    // ユーザー・ログオンセッションが違えば別のパイプ
    assert_ne!(instance_names("S-1-5-21-1-2-3-1002", 1, None), a);
    assert_ne!(instance_names("S-1-5-21-1-2-3-1001", 2, None).pipe, a.pipe);
    // 開発ビルドのデータの差し替えも別の名前
    let dev = instance_names("S-1-5-21-1-2-3-1001", 1, Some("0123abcd"));
    assert_ne!(dev, a);
    assert!(dev.mutex.starts_with("Local\\"));
    // ミューテックスの名前に `\` は Local\ の 1 つだけ
    assert_eq!(dev.mutex.matches('\\').count(), 1);
    // 旧名（ew-edit）とは重ならない
    assert!(!a.pipe.contains("ewedit") && !a.mutex.contains("ewedit"));
}

#[test]
fn current_user_and_logon_have_sids() {
    let sid = sys::current_user_sid().expect("SID を取得できる");
    assert!(sid.starts_with("S-1-"), "{sid}");
    let logon = sys::current_logon_sid().expect("ログオン SID を取得できる");
    assert!(logon.starts_with("S-1-5-5-"), "{logon}");
    let names = app_instance_names().expect("名前を作れる");
    assert!(names.mutex.contains(&sid));
    assert!(names
        .pipe
        .contains(&format!(".{}.", sys::current_session_id())));
}

/// 最初の起動が動いていれば、2 つ目は引き渡して終了し、最初の起動を落とすと次は最初の起動になる
#[test]
fn second_is_handed_off_until_first_is_dropped() {
    let names = test_names();
    let first = primary(&names);
    assert!(matches!(decide(&names, &[], WAIT, 1), Decision::HandedOff));
    assert!(matches!(decide(&names, &[], WAIT, 1), Decision::HandedOff));
    drop(first);
    assert!(matches!(decide(&names, &[], WAIT, 1), Decision::Primary(_)));
}

#[test]
fn different_names_do_not_interfere() {
    let a = primary(&test_names());
    let b = primary(&test_names());
    drop((a, b));
}

/// 2 つ目のパス（無い場合を含む）が最初の起動の処理に順に届く
#[test]
fn secondary_paths_reach_the_primary() {
    let names = test_names();
    let lock = primary(&names);
    let rx = collecting_listener(&lock);
    let paths = vec![
        r"C:\メモ\a.md".to_string(),
        r"\\server\share\b.md".to_string(),
    ];
    assert!(matches!(
        decide(&names, &paths, WAIT, 1),
        Decision::HandedOff
    ));
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).expect("届く"),
        paths
    );
    assert!(matches!(decide(&names, &[], WAIT, 1), Decision::HandedOff));
    assert!(rx
        .recv_timeout(Duration::from_secs(5))
        .expect("届く")
        .is_empty());
}

/// 処理役を設定する前（ウィンドウを作る前）に届いた頼みにもすぐ応答し、設定したときに順に処理する
#[test]
fn requests_before_listen_are_answered_and_kept() {
    let names = test_names();
    let lock = primary(&names);
    let a = vec![r"C:\a.md".to_string()];
    let b = vec![r"C:\b.md".to_string()];
    assert!(matches!(decide(&names, &a, WAIT, 1), Decision::HandedOff));
    assert!(matches!(decide(&names, &b, WAIT, 1), Decision::HandedOff));
    let rx = collecting_listener(&lock);
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).expect("1 つ目"), a);
    assert_eq!(rx.recv_timeout(Duration::from_secs(5)).expect("2 つ目"), b);
}

/// 同時に何本も頼んでも、どれも引き渡され、すべてのパスが届く（エクスプローラーで複数を選んで開く場合）
#[test]
fn concurrent_secondaries_are_all_delivered() {
    let names = test_names();
    let lock = primary(&names);
    let rx = collecting_listener(&lock);
    let handles: Vec<_> = (0..6)
        .map(|i| {
            let names = names.clone();
            std::thread::spawn(move || {
                decide(&names, &[format!(r"C:\n{i}.md")], Duration::from_secs(2), 1)
            })
        })
        .collect();
    for h in handles {
        assert!(matches!(h.join().expect("戻る"), Decision::HandedOff));
    }
    let mut got: Vec<String> = (0..6)
        .map(|_| {
            rx.recv_timeout(Duration::from_secs(5))
                .expect("届く")
                .remove(0)
        })
        .collect();
    got.sort();
    let mut want: Vec<String> = (0..6).map(|i| format!(r"C:\n{i}.md")).collect();
    want.sort();
    assert_eq!(got, want);
}

/// 受け口がまだ無い（最初の起動がミューテックスを取った直後）まま期限が過ぎれば、2 つ目は普通に起動する
#[test]
fn no_listener_within_deadline_starts_normally() {
    let names = test_names();
    let _mutex = sys::create_mutex(&names.mutex)
        .expect("作れる")
        .expect("新しく作った");
    let started = Instant::now();
    let decision = decide(&names, &[], WAIT, HANDOFF_ATTEMPTS);
    assert!(matches!(decision, Decision::Unprotected(_)), "{decision:?}");
    assert!(started.elapsed() < WAIT * HANDOFF_ATTEMPTS + Duration::from_secs(2));
}

/// 隙間（ミューテックスの後、受け口を作る前）に頼んでも、期限内に受け口ができれば届く
#[test]
fn request_in_gap_after_mutex_is_delivered() {
    let names = test_names();
    let mutex = sys::create_mutex(&names.mutex)
        .expect("作れる")
        .expect("新しく作った");
    let second = {
        let names = names.clone();
        std::thread::spawn(move || {
            decide(&names, &[r"C:\gap.md".into()], Duration::from_secs(2), 1)
        })
    };
    std::thread::sleep(Duration::from_millis(300));
    let lock = InstanceLock::start(&names, mutex).expect("用意できる");
    let rx = collecting_listener(&lock);
    let decision = second.join().expect("2 つ目が戻る");
    assert!(matches!(decision, Decision::HandedOff), "{decision:?}");
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).expect("届く"),
        [r"C:\gap.md"]
    );
}

/// 偽のミューテックスだけでは起動を止められない
#[test]
fn fake_mutex_does_not_block_startup() {
    let names = test_names();
    let _fake = sys::create_mutex(&names.mutex).expect("作れる");
    let decision = decide(&names, &[], WAIT, 1);
    assert!(matches!(decision, Decision::Unprotected(_)), "{decision:?}");
}

/// パイプの名前を先に作られていれば、最初の起動は受け口を作れず、防止なしで起動する（名前の先取りで止まらない）
#[test]
fn squatted_pipe_does_not_block_startup() {
    let names = test_names();
    let security = sys::PipeSecurity::for_current_logon().expect("作れる");
    let _squatter = sys::create_pipe(&names.pipe, &security, true).expect("先取りできる");
    let decision = decide(&names, &[], WAIT, 1);
    assert!(matches!(decision, Decision::Unprotected(_)), "{decision:?}");
}

/// 偽の受け口（応答しない）を先取りされても、2 つ目は期限で普通に起動する
#[test]
fn silent_listener_does_not_block_startup() {
    let names = test_names();
    let _fake = sys::create_mutex(&names.mutex).expect("作れる");
    let security = sys::PipeSecurity::for_current_logon().expect("作れる");
    let squatter = sys::create_pipe(&names.pipe, &security, true).expect("先取りできる");
    let hold = std::thread::spawn(move || {
        let _ = sys::connect(&squatter);
        std::thread::sleep(Duration::from_secs(3));
    });
    let started = Instant::now();
    let decision = decide(&names, &[], WAIT, 1);
    assert!(matches!(decision, Decision::Unprotected(_)), "{decision:?}");
    assert!(started.elapsed() < WAIT + Duration::from_secs(1));
    drop(hold);
}

/// 頼みの形の確かめ：壊れた JSON・版の違い・大きすぎる頼みは捨て、絶対パスでない・NUL を含む・長すぎるパスは捨てる
#[test]
fn requests_are_validated() {
    assert_eq!(decode_request(b"not json"), None);
    assert_eq!(decode_request(br#"{"v":2,"paths":[]}"#), None);
    assert_eq!(decode_request(br#"{"paths":[]}"#), None);
    assert_eq!(decode_request(br#"{"v":1}"#), None);
    let big = vec![b' '; MAX_REQUEST_BYTES + 1];
    assert_eq!(decode_request(&big), None);
    let long = format!("C:\\{}.md", "a".repeat(MAX_PATH_UTF16));
    let body = serde_json::json!({
        "v": 1,
        "paths": ["C:\\ok.md", "relative.md", "C:\\nul\u{0}.md", long, 5]
    });
    assert_eq!(
        decode_request(body.to_string().as_bytes()),
        Some(vec!["C:\\ok.md".to_string()])
    );
    // 作る側：上限を超える分のパスは入れない
    let many: Vec<String> = (0..2000)
        .map(|i| format!("C:\\{}\\{i}.md", "x".repeat(40)))
        .collect();
    let (body, dropped) = encode_request(&many);
    assert!(body.len() <= MAX_REQUEST_BYTES);
    assert!(!dropped.is_empty());
    assert_eq!(
        decode_request(&body).expect("読める").len() + dropped.len(),
        many.len()
    );
}

/// 大きすぎる頼み・壊れた頼みには応答せず（2 つ目は期限で普通に起動する）、その後の正しい頼みは届く
#[test]
fn malformed_requests_get_no_ack() {
    let names = test_names();
    let lock = primary(&names);
    let rx = collecting_listener(&lock);
    let deadline = Instant::now() + Duration::from_millis(600);
    let reply = sys::send_request(&names.pipe, b"{broken", deadline);
    assert!(reply.map(|r| r != ACK).unwrap_or(true));
    let big = vec![b'x'; MAX_REQUEST_BYTES + 10];
    let reply = sys::send_request(
        &names.pipe,
        &big,
        Instant::now() + Duration::from_millis(600),
    );
    assert!(reply.map(|r| r != ACK).unwrap_or(true));
    assert!(rx.try_recv().is_err(), "壊れた頼みは処理役に渡らない");
    assert!(matches!(
        decide(&names, &[r"C:\after.md".into()], Duration::from_secs(2), 1),
        Decision::HandedOff
    ));
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(5)).expect("届く"),
        [r"C:\after.md"]
    );
}

/// パイプのセキュリティ記述子：ログオン SID だけに許し、`PIPE_REJECT_REMOTE_CLIENTS` を付けて作る
#[test]
fn pipe_is_restricted_to_the_logon_session() {
    let logon = sys::current_logon_sid().expect("ログオン SID");
    // SDDL の形（継承しない DACL に、ログオン SID の全権 1 つだけ）
    assert!(sys::PipeSecurity::for_sid(&logon).is_ok());
    assert!(sys::PipeSecurity::for_sid("not-a-sid").is_err());
    // 作ったパイプに同じログオンセッションの自分はつなげる
    let names = test_names();
    let lock = primary(&names);
    let _rx = collecting_listener(&lock);
    assert!(matches!(decide(&names, &[], WAIT, 1), Decision::HandedOff));
    // 作るときのフラグは関数の中に固定（PIPE_REJECT_REMOTE_CLIENTS）。ソースで確かめる
    let src = include_str!("../single_instance.rs");
    assert!(src.contains("PIPE_REJECT_REMOTE_CLIENTS"));
    assert!(src.contains("FILE_FLAG_FIRST_PIPE_INSTANCE"));
    assert!(src.contains(r#"format!("D:P(A;;GA;;;{sid})")"#));
}

/// ロックを落とすと待ち受けのスレッドが止まり、その後は最初の起動になれる
#[test]
fn dropping_the_lock_stops_listening() {
    let names = test_names();
    let lock = primary(&names);
    lock.listen(|_| {}).expect("待ち受けを始められる");
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        drop(lock);
        let _ = tx.send(());
    });
    rx.recv_timeout(Duration::from_secs(5))
        .expect("待ち受けが止まる");
    assert!(matches!(decide(&names, &[], WAIT, 1), Decision::Primary(_)));
}

/// 保留していた頼みを渡している途中に届いた頼みは、その後に渡す（順を崩さない）
#[test]
fn pending_requests_stay_before_new_ones() {
    let names = test_names();
    let lock = primary(&names);
    assert!(matches!(
        decide(&names, &[r"C:\a.md".into()], WAIT, 1),
        Decision::HandedOff
    ));
    let got = Arc::new(Mutex::new(Vec::<String>::new()));
    let g = Arc::clone(&got);
    let first = Arc::new(AtomicBool::new(true));
    let names2 = names.clone();
    let lock = Arc::new(lock);
    let lock2 = Arc::clone(&lock);
    let t = std::thread::spawn(move || {
        lock2
            .listen(move |paths| {
                if first.swap(false, Ordering::SeqCst) {
                    // 保留の 1 件目を渡している間に、次の 2 つ目の起動が届く
                    let n = names2.clone();
                    std::thread::spawn(move || {
                        decide(&n, &[r"C:\b.md".into()], Duration::from_secs(3), 1)
                    });
                    std::thread::sleep(Duration::from_millis(400));
                }
                g.lock().expect("lock").extend(paths);
            })
            .expect("始められる");
    });
    t.join().expect("戻る");
    for _ in 0..50 {
        if got.lock().expect("lock").len() >= 2 {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(*got.lock().expect("lock"), [r"C:\a.md", r"C:\b.md"]);
}

/// 送れなかったパスの知らせの文言
#[test]
fn dropped_paths_are_reported() {
    assert_eq!(crate::startup::dropped_paths_message(&[]), None);
    let many: Vec<String> = (0..25).map(|i| format!(r"C:\x\{i}.md")).collect();
    let text = crate::startup::dropped_paths_message(&many).expect("ある");
    assert!(text.contains("25 件"));
    assert!(text.contains(r"C:\x\0.md"));
    assert!(text.contains("ほか 5 件"));
}
