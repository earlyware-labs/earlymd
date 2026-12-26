//! データ保全試験（実装計画 Q3、設計書 8.3・15 章）の Rust の試験。
//!
//! 1. 保存の各段階（一時ファイルの作成・書き込み・ディスクへの書き出し・置き換え・後始末）の途中での失敗：
//!    差し込み口 [`SaveHooks`]（`write_temp` など）で失敗を起こし、元のファイルが変わらないこと、一時ファイルを
//!    消せない場合は次に開いたときに残ったファイルとして知らせることを確かめる。
//! 2. 置き換えの実際の失敗：ノートに読み取り専用属性を付けて `ReplaceFileW` を失敗させる（I2 の申し送り）。
//! 3. 保存の各段階での**プロセスの強制終了**：このテストの実行ファイル自身を子プロセスとして起動し
//!    （[`crash_child`]。普段は `#[ignore]` で実行しない）、子が指定の段階に来たら親が `TerminateProcess`
//!    （`Child::kill`）で強制終了する。その後、元のファイルか新しいファイルのどちらかが完全に残ること、
//!    残った一時ファイル・バックアップが [`find_leftovers`]（次に Vault を開いたときの通知の元）に出ることを確かめる。
//!    段階を決めない強制終了（保存を繰り返す子をでたらめな時刻に止める）も繰り返す。
//!
//! ファイルはすべて一時フォルダ（`%TEMP%\earlymd-q3-test-*`）の中に作り、終わったら消す。

use super::*;
use crate::fs_ops::tests::{is_bak, is_tmp};
use std::fs::File;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

// ───────────── 準備 ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// テスト用の一時フォルダ。中に `vault` を作る。落とすと全体を消す
struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!(
            "earlymd-q3-test-{}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst),
            random_token()
        ));
        fs::create_dir_all(base.join("vault")).unwrap();
        Sandbox { base }
    }
    fn vault_dir(&self) -> PathBuf {
        self.base.join("vault")
    }
    fn path(&self, rel: &str) -> PathBuf {
        self.vault_dir().join(rel)
    }
    fn write(&self, rel: &str, bytes: &[u8]) {
        fs::write(self.path(rel), bytes).unwrap();
    }
    fn bytes(&self, rel: &str) -> Vec<u8> {
        fs::read(self.path(rel)).unwrap()
    }
    fn open(&self) -> Vault {
        Vault::open(self.vault_dir().to_str().unwrap()).unwrap()
    }
    /// Vault の直下にある、残ったファイルの形の名前（並べ替え済み）
    fn leftover_names(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.vault_dir())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| parse_leftover_name(n).is_some())
            .collect();
        names.sort();
        names
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // 読み取り専用属性が残っていても消せるように外す
        clear_read_only_all(&self.base);
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn clear_read_only_all(dir: &Path) {
    let Ok(items) = fs::read_dir(dir) else {
        return;
    };
    for item in items.flatten() {
        let path = item.path();
        if path.is_dir() {
            clear_read_only_all(&path);
        } else {
            set_read_only(&path, false);
        }
    }
}

fn set_read_only(path: &Path, on: bool) {
    if let Ok(meta) = fs::metadata(path) {
        let mut perm = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(on);
        let _ = fs::set_permissions(path, perm);
    }
}

fn vp(s: &str) -> VaultPath {
    VaultPath(s.into())
}

fn args(path: &str, text: &str, expected: Option<Fingerprint>) -> SaveNoteArgs {
    SaveNoteArgs {
        path: vp(path),
        text: text.into(),
        bom: false,
        expected,
    }
}

/// 共有なしで開いてロックする（閉じるまで他から開けない・消せない）
#[cfg(windows)]
fn lock(path: &Path) -> File {
    fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(path)
        .unwrap()
}

/// 残ったファイルの一覧（次に Vault を開いたときに通知するもの）のパス（並べ替え済み）
fn reported(vault: &Vault) -> Vec<String> {
    let mut found: Vec<String> = find_leftovers(vault)
        .into_iter()
        .map(|f| f.path.0)
        .collect();
    found.sort();
    found
}

/// 一時ファイルの書き込みだけを差し替える差し込み口
struct WriteHook<F: FnMut(&Path, &[u8]) -> io::Result<()>>(F);

impl<F: FnMut(&Path, &[u8]) -> io::Result<()>> SaveHooks for WriteHook<F> {
    fn write_temp(&mut self, tmp: &Path, content: &[u8]) -> io::Result<()> {
        (self.0)(tmp, content)
    }
}

/// 保存の失敗の後、元のファイルがそのままで、同じ指紋で保存し直せることを確かめる
fn assert_original_kept_and_retry(sb: &Sandbox, vault: &Vault, fp: &Fingerprint, old: &[u8]) {
    assert_eq!(sb.bytes("n.md"), old);
    let now = read_note_in(vault, &vp("n.md")).unwrap().fingerprint;
    assert_eq!(&now, fp, "失敗した保存で指紋が変わった");
    let out = save_note_in(vault, &args("n.md", "retry", Some(now)), &mut NoHooks).unwrap();
    assert!(matches!(out, SaveOutcome::Saved { .. }), "{out:?}");
    assert_eq!(sb.bytes("n.md"), b"retry");
}

// ───────────── 1. 各段階の途中での失敗 ─────────────

/// 一時ファイルを作れない（作成で失敗）：元のファイルは変わらず、何も残らず、保存の失敗として返す
#[test]
fn temp_create_fails() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut hooks = WriteHook(|_: &Path, _: &[u8]| Err(io::Error::from_raw_os_error(112))); // ERROR_DISK_FULL
    let err =
        save_note_in(&vault, &args("n.md", "mine", Some(fp.clone())), &mut hooks).unwrap_err();
    assert!(matches!(err, IpcError::SaveFailed { .. }), "{err:?}");
    assert!(sb.leftover_names().is_empty());
    assert_original_kept_and_retry(&sb, &vault, &fp, b"old");
}

/// 一時ファイルの書き込みの途中で失敗（前半だけ書けた）：書きかけの一時ファイルを消し、元のファイルは変わらない
#[test]
fn temp_write_fails_midway() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut seen = None;
    let mut hooks = WriteHook(|tmp: &Path, content: &[u8]| {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp)?;
        f.write_all(&content[..content.len() / 2])?;
        seen = Some(tmp.to_path_buf());
        Err(io::Error::from_raw_os_error(112))
    });
    let err = save_note_in(
        &vault,
        &args("n.md", "mine-mine", Some(fp.clone())),
        &mut hooks,
    )
    .unwrap_err();
    assert!(matches!(err, IpcError::SaveFailed { .. }), "{err:?}");
    assert!(!seen.unwrap().exists(), "書きかけの一時ファイルが残った");
    assert!(sb.leftover_names().is_empty());
    assert_original_kept_and_retry(&sb, &vault, &fp, b"old");
}

/// ディスクへの書き出し（FlushFileBuffers）で失敗（全部書けたが書き出せない）：一時ファイルを消し、元は変わらない
#[test]
fn temp_flush_fails() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut hooks = WriteHook(|tmp: &Path, content: &[u8]| {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp)?;
        f.write_all(content)?;
        Err(io::Error::from_raw_os_error(1117)) // ERROR_IO_DEVICE（書き出しの失敗）
    });
    let err =
        save_note_in(&vault, &args("n.md", "mine", Some(fp.clone())), &mut hooks).unwrap_err();
    assert!(matches!(err, IpcError::SaveFailed { .. }), "{err:?}");
    assert!(sb.leftover_names().is_empty());
    assert_original_kept_and_retry(&sb, &vault, &fp, b"old");
}

/// 書き込みの途中で失敗し、書きかけの一時ファイルも消せない（ほかのプロセスが開いている）：元のファイルは変わらず、
/// 一時ファイルは次に Vault を開いたときに残ったファイルとして知らせる（後始末の失敗）
#[cfg(windows)]
#[test]
fn temp_write_fails_and_temp_cannot_be_removed() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut held = None;
    let err = {
        let mut hooks = WriteHook(|tmp: &Path, content: &[u8]| {
            {
                let mut f = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(tmp)?;
                f.write_all(&content[..content.len() / 2])?;
            }
            held = Some(lock(tmp));
            Err(io::Error::from_raw_os_error(112))
        });
        save_note_in(
            &vault,
            &args("n.md", "mine-mine", Some(fp.clone())),
            &mut hooks,
        )
        .unwrap_err()
    };
    drop(held);
    assert!(matches!(err, IpcError::SaveFailed { .. }), "{err:?}");
    let left = sb.leftover_names();
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(is_tmp(&left[0]));
    assert_eq!(reported(&vault), left);
    assert_eq!(
        find_leftovers(&vault)[0].original,
        Some(vp("n.md")),
        "元のノートを示す"
    );
    assert_original_kept_and_retry(&sb, &vault, &fp, b"old");
    // 残ったファイルは消さない
    assert_eq!(sb.leftover_names(), left);
}

/// 置き換え直前の再確認で外部の変更を見つけたが、一時ファイルを消せない：競合を返し、外部の内容は残り、
/// 一時ファイルは次に開いたときに知らせる
#[cfg(windows)]
#[test]
fn recheck_conflict_and_temp_cannot_be_removed() {
    struct H<'a> {
        target: &'a Path,
        held: Option<File>,
    }
    impl SaveHooks for H<'_> {
        fn after_temp_written(&mut self, _target: &Path, tmp: &Path) {
            fs::write(self.target, b"external").unwrap();
            self.held = Some(lock(tmp));
        }
    }
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let target = sb.path("n.md");
    let mut hooks = H {
        target: &target,
        held: None,
    };
    let out = save_note_in(&vault, &args("n.md", "mine", Some(fp)), &mut hooks).unwrap();
    drop(hooks);
    assert!(matches!(out, SaveOutcome::Conflict { .. }), "{out:?}");
    assert_eq!(sb.bytes("n.md"), b"external");
    let left = sb.leftover_names();
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(fs::read(sb.path(&left[0])).unwrap(), b"mine");
    assert_eq!(reported(&vault), left);
}

// ───────────── 2. 置き換えの実際の失敗（読み取り専用属性） ─────────────

/// ノートに読み取り専用属性があると `ReplaceFileW` が失敗する。元のファイルと属性はそのまま、一時ファイル・
/// バックアップは残らず、保存の失敗（再試行してよい）として返す。属性を外せば同じ指紋で保存できる
#[cfg(windows)]
#[test]
fn replace_fails_with_read_only_attribute() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    set_read_only(&sb.path("n.md"), true);
    let err = save_note_in(
        &vault,
        &args("n.md", "mine", Some(fp.clone())),
        &mut NoHooks,
    )
    .unwrap_err();
    assert!(
        matches!(
            err,
            IpcError::AccessDenied { .. } | IpcError::SaveFailed { .. }
        ),
        "{err:?}"
    );
    assert_eq!(sb.bytes("n.md"), b"old");
    assert!(fs::metadata(sb.path("n.md"))
        .unwrap()
        .permissions()
        .readonly());
    assert!(sb.leftover_names().is_empty(), "{:?}", sb.leftover_names());
    set_read_only(&sb.path("n.md"), false);
    assert_original_kept_and_retry(&sb, &vault, &fp, b"old");
}

// ───────────── 3. プロセスの強制終了 ─────────────

/// 子プロセスへの指示（`<一時フォルダ>|<段階>`）
const CHILD_ENV: &str = "EARLYMD_Q3_CRASH_CHILD";
/// 子が止まる時間（親が強制終了するまでの上限）
const CHILD_PAUSE: Duration = Duration::from_secs(120);
/// 子のテストの名前（libtest の `--exact` に渡す）
const CHILD_TEST: &str = "fs_ops::q3_tests::crash_child";

const OLD: &[u8] = b"# old\r\nlast saved version\r\n";
const EXTERNAL: &[u8] = b"external edit just before replace\n";

/// 新しい内容（書き込みの途中を確かめやすいよう大きくする）
fn new_content() -> String {
    let mut s = String::from("# new\n");
    for i in 0..20_000 {
        s.push_str(&format!("line {i} 新しい内容\n"));
    }
    s
}

/// 子：指定の段階に来たら `ready` を書いて止まる
struct CrashAt {
    base: PathBuf,
    stage: String,
    target: PathBuf,
}

impl CrashAt {
    fn stop_if(&self, stage: &str) {
        if self.stage == stage {
            fs::write(self.base.join("ready"), stage).unwrap();
            std::thread::sleep(CHILD_PAUSE);
            panic!("強制終了されなかった");
        }
    }
}

impl SaveHooks for CrashAt {
    fn write_temp(&mut self, tmp: &Path, content: &[u8]) -> io::Result<()> {
        self.stop_if("create");
        if self.stage != "writing" {
            return write_new_file(tmp, content);
        }
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp)?;
        f.write_all(&content[..content.len() / 2])?;
        f.sync_all()?;
        self.stop_if("writing");
        Ok(())
    }
    fn after_temp_written(&mut self, _target: &Path, _tmp: &Path) {
        self.stop_if("flushed");
        self.stop_if("new-file");
    }
    fn before_replace(&mut self, _target: &Path, _tmp: &Path, _bak: &Path) {
        if self.stage == "conflict-copy" {
            // 再確認と置き換えの間の外部の書き換え
            fs::write(&self.target, EXTERNAL).unwrap();
        }
        self.stop_if("before-replace");
    }
    fn after_replace(&mut self, _target: &Path, _bak: &Path) {
        self.stop_if("after-replace");
    }
    fn before_conflict_copy(&mut self, _bak: &Path) {
        self.stop_if("conflict-copy");
    }
}

/// 版 `k` の内容（先頭と末尾に版の番号。途中で切れていれば見分けられる）
fn version(k: u64) -> Vec<u8> {
    let mut s = format!("v{k}\n");
    for i in 0..4_000 {
        s.push_str(&format!("{k}:{i} 版の本文\n"));
    }
    s.push_str(&format!("end v{k}\n"));
    s.into_bytes()
}

/// 内容が、番号 `max` 以下のどれかの版の先頭部分（書きかけ）か完全な版か。空も書きかけとみなす。
/// 先頭の行（`v<番号>`）が書き終わっていなければ、そこまでが `v` と数字だけであること
fn is_partial_version(bytes: &[u8], max: u64) -> bool {
    let Some(rest) = bytes.strip_prefix(b"v") else {
        return bytes.is_empty();
    };
    let Some(nl) = rest.iter().position(|&b| b == b'\n') else {
        return rest.iter().all(u8::is_ascii_digit);
    };
    let Some(k) = std::str::from_utf8(&rest[..nl])
        .ok()
        .and_then(|s| s.parse::<u64>().ok())
    else {
        return false;
    };
    k <= max && version(k).starts_with(bytes)
}

#[test]
fn partial_version_check() {
    let v3 = version(3);
    assert!(is_partial_version(b"", 3));
    assert!(is_partial_version(b"v", 3));
    assert!(is_partial_version(b"v1", 3));
    assert!(is_partial_version(&v3, 3));
    assert!(is_partial_version(&v3[..v3.len() / 2], 3));
    // 版の途中の文字が違う・版より長い・まだ無い版の番号・形が違うものは書きかけではない
    let mut broken = v3[..100].to_vec();
    broken[50] ^= 1;
    assert!(!is_partial_version(&broken, 3));
    let mut longer = v3.clone();
    longer.push(b'x');
    assert!(!is_partial_version(&longer, 3));
    assert!(!is_partial_version(&version(4)[..20], 3));
    assert!(!is_partial_version(b"x1\n", 3));
    assert!(!is_partial_version(b"v1x", 3));
}

/// 子の 1 回の実行の保存の記録を読んだ結果
#[derive(Debug, PartialEq)]
struct SavedLog {
    /// 最後に保存できた版（改行まで書けた最後の記録。記録が無ければ実行の始めの版）
    last: u64,
    /// 末尾に改行まで書けていない記録がある（記録の書き込みの途中で止まった）
    torn: bool,
}

/// 保存の記録（`<版>\n` の並び）を読む。改行まで書けた記録だけを使い、末尾の書きかけは `torn` で返す。
/// 記録は `start` の次から 1 ずつ増えること。書きかけの末尾は次の版の番号の先頭部分であること
fn read_saved_log(bytes: &[u8], start: u64) -> Result<SavedLog, String> {
    let text = std::str::from_utf8(bytes).map_err(|e| e.to_string())?;
    let (complete, tail) = match text.rfind('\n') {
        Some(i) => (&text[..i], &text[i + 1..]),
        None => ("", text),
    };
    let mut last = start;
    for line in complete.split('\n').filter(|_| !complete.is_empty()) {
        let k: u64 = line.parse().map_err(|_| format!("記録 {line:?}"))?;
        if k != last + 1 {
            return Err(format!("{last} の次が {k}"));
        }
        last = k;
    }
    if !(last + 1).to_string().starts_with(tail) {
        return Err(format!(
            "書きかけの記録 {tail:?} が版 {} の先頭部分でない",
            last + 1
        ));
    }
    Ok(SavedLog {
        last,
        torn: !tail.is_empty(),
    })
}

#[test]
fn saved_log_uses_only_complete_records() {
    let read = |s: &str, start| read_saved_log(s.as_bytes(), start);
    let ok = |last, torn| Ok(SavedLog { last, torn });
    // 記録が無い・番号の途中・番号の直後（改行の前）・改行の直後で止まった場合
    assert_eq!(read("", 5), ok(5, false));
    assert_eq!(read("6\n", 5), ok(6, false));
    assert_eq!(
        read("6\n1", 5),
        Err("書きかけの記録 \"1\" が版 7 の先頭部分でない".into())
    );
    assert_eq!(read("9\n10\n1", 8), ok(10, true));
    assert_eq!(read("9\n10\n11", 8), ok(10, true));
    assert_eq!(read("9\n10\n11\n", 8), ok(11, false));
    assert_eq!(read("6", 5), ok(5, true));
    // 次の子は別のファイルに書くので、書きかけの末尾（"6\n7"）と次の子の記録（"8\n"）はつながらない。
    // 以前の 1 つのファイルへの追記では "6\n78\n" になり、最後の版を 78 と読んでいた
    assert_eq!(read("6\n7", 5), ok(6, true));
    assert_eq!(read("8\n", 7), ok(8, false));
    assert!(read("6\n78\n", 5).is_err());
    // 版が飛ぶ・数でない記録は壊れている
    assert!(read("7\n", 5).is_err());
    assert!(read("x\n", 5).is_err());
}

/// 内容が完全な版なら、その番号
fn parse_version(bytes: &[u8]) -> Option<u64> {
    let text = std::str::from_utf8(bytes).ok()?;
    let k: u64 = text.strip_prefix('v')?.split('\n').next()?.parse().ok()?;
    (version(k) == bytes).then_some(k)
}

/// 子のプロセスの本体。親（`crash_*`）が環境変数を付けて起動したときだけ動く
#[test]
#[ignore = "Q3 の強制終了の試験の子プロセス（crash_at_each_stage・crash_at_random_times から起動する）"]
fn crash_child() {
    let Ok(spec) = std::env::var(CHILD_ENV) else {
        return;
    };
    let (base, stage) = spec.split_once('|').unwrap();
    let base = PathBuf::from(base);
    let vault = Vault::open(base.join("vault").to_str().unwrap()).unwrap();
    if let Some(log_name) = stage.strip_prefix("loop:") {
        // 保存を繰り返す。保存できた版を記録する（親は、記録された最後の版より古い内容が残っていないかを見る）。
        // 記録は子の実行ごとに別のファイル（log_name）に書く。強制終了で記録が途中で切れても、次の子の記録と
        // つながらないようにするため
        let mut current = read_note_in(&vault, &vp("n.md")).unwrap();
        let mut k = parse_version(current.text.as_bytes()).unwrap();
        let mut log = fs::OpenOptions::new()
            .create_new(true)
            .append(true)
            .open(base.join(log_name))
            .unwrap();
        loop {
            k += 1;
            let text = String::from_utf8(version(k)).unwrap();
            let out = save_note_in(
                &vault,
                &args("n.md", &text, Some(current.fingerprint.clone())),
                &mut NoHooks,
            )
            .unwrap();
            let SaveOutcome::Saved { fingerprint, .. } = out else {
                panic!("{out:?}");
            };
            // 1 回の書き込みで番号と改行を書く（それでも途中で切れうるので、親は改行まで書けた記録だけを使う）
            log.write_all(format!("{k}\n").as_bytes()).unwrap();
            log.sync_all().unwrap();
            current.fingerprint = fingerprint;
            if !base.join("ready").exists() {
                fs::write(base.join("ready"), "loop").unwrap();
            }
        }
    }
    let (path, expected) = if stage == "new-file" {
        ("new.md", None)
    } else {
        (
            "n.md",
            Some(read_note_in(&vault, &vp("n.md")).unwrap().fingerprint),
        )
    };
    let mut hooks = CrashAt {
        base: base.clone(),
        stage: stage.to_string(),
        target: base.join("vault").join(path),
    };
    let _ = save_note_in(&vault, &args(path, &new_content(), expected), &mut hooks);
    panic!("段階 {stage} に来なかった");
}

/// 起動した子プロセス。落とすと（テストが途中で失敗しても）強制終了して待つ
struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn spawn_child(sb: &Sandbox, stage: &str) -> ChildGuard {
    let exe = std::env::current_exe().unwrap();
    let child = Command::new(exe)
        .args([
            CHILD_TEST,
            "--exact",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(CHILD_ENV, format!("{}|{stage}", sb.base.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    ChildGuard(child)
}

/// 子が `ready` を書くまで待つ（子が先に終わったら失敗）
fn wait_ready(sb: &Sandbox, child: &mut ChildGuard) {
    let end = Instant::now() + Duration::from_secs(60);
    while !sb.base.join("ready").exists() {
        if let Some(status) = child.0.try_wait().unwrap() {
            panic!("子プロセスが段階に来る前に終わった: {status}");
        }
        assert!(Instant::now() < end, "子プロセスが段階に来ない");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// 強制終了（TerminateProcess）して、終わったことを確かめる
fn kill(mut child: ChildGuard) {
    child.0.kill().unwrap();
    let status = child.0.wait().unwrap();
    assert!(!status.success(), "強制終了で終わっていない: {status}");
}

/// 1 つの段階で強制終了し、残った状態を返す（ノートの内容（無ければ None）と、残ったファイルの名前と内容）
/// 強制終了の後の状態：一時フォルダ、ノートの内容（無ければ None）、残ったファイルの名前と内容
type Crashed = (Sandbox, Option<Vec<u8>>, Vec<(String, Vec<u8>)>);

fn crash_at(stage: &str) -> Crashed {
    let sb = Sandbox::new();
    sb.write("n.md", OLD);
    let mut child = spawn_child(&sb, stage);
    wait_ready(&sb, &mut child);
    kill(child);
    let note = fs::read(sb.path(if stage == "new-file" {
        "new.md"
    } else {
        "n.md"
    }))
    .ok();
    let left = sb
        .leftover_names()
        .into_iter()
        .map(|n| {
            let bytes = sb.bytes(&n);
            (n, bytes)
        })
        .collect();
    (sb, note, left)
}

/// 強制終了の後の共通の確認：残ったファイルがすべて通知の一覧（次に開いたとき）に出て、元のノートを示す。
/// 次の起動で、残ったファイルを消さずにノートを読んで保存し直せる
fn assert_after_crash(sb: &Sandbox, note: &str) {
    let vault = sb.open();
    let names = sb.leftover_names();
    assert_eq!(reported(&vault), names, "残ったファイルがすべて通知される");
    for f in find_leftovers(&vault) {
        assert_eq!(f.original, Some(vp(note)), "{f:?}");
    }
    let expected = read_note_in(&vault, &vp(note)).ok().map(|c| c.fingerprint);
    let out = save_note_in(&vault, &args(note, "after restart", expected), &mut NoHooks).unwrap();
    assert!(matches!(out, SaveOutcome::Saved { .. }), "{out:?}");
    assert_eq!(sb.bytes(note), b"after restart");
    assert_eq!(sb.leftover_names(), names, "残ったファイルを消していない");
}

/// 保存の各段階で強制終了する。どの段階でも、ノートは最後に保存した版（OLD）か新しい版のどちらかが完全に残り、
/// 新しい版の内容か元の版の内容は、ノートか残ったファイルのどちらかに完全な形である
#[test]
fn crash_at_each_stage() {
    let new = new_content().into_bytes();
    let half = new.len() / 2;

    // 一時ファイルを作る前：何も残らない
    let (sb, note, left) = crash_at("create");
    assert_eq!(note.as_deref(), Some(OLD));
    assert!(left.is_empty(), "{left:?}");
    assert_after_crash(&sb, "n.md");

    // 一時ファイルの書き込みの途中：ノートは元のまま。書きかけの一時ファイルが残り、通知される
    let (sb, note, left) = crash_at("writing");
    assert_eq!(note.as_deref(), Some(OLD));
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(is_tmp(&left[0].0));
    assert_eq!(left[0].1, new[..half], "一時ファイルは書いた前半");
    assert_after_crash(&sb, "n.md");

    // 書き終えて書き出した後（置き換え直前の再確認より前）：ノートは元のまま、一時ファイルに新しい版が完全にある
    let (sb, note, left) = crash_at("flushed");
    assert_eq!(note.as_deref(), Some(OLD));
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(is_tmp(&left[0].0));
    assert_eq!(left[0].1, new);
    assert_after_crash(&sb, "n.md");

    // 置き換えの直前：同上
    let (sb, note, left) = crash_at("before-replace");
    assert_eq!(note.as_deref(), Some(OLD));
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left[0].1, new);
    assert_after_crash(&sb, "n.md");

    // 置き換えの直後（後始末の前）：ノートは新しい版、元の版はバックアップに完全に残り、通知される
    let (sb, note, left) = crash_at("after-replace");
    assert_eq!(note.as_deref(), Some(&new[..]));
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(is_bak(&left[0].0));
    assert_eq!(left[0].1, OLD);
    assert_after_crash(&sb, "n.md");

    // 置き換え直前の外部の書き換えを見つけ、競合コピーに改名する前：ノートは新しい版、外部の内容は
    // バックアップに残り、通知される（外部の内容を失わない）
    let (sb, note, left) = crash_at("conflict-copy");
    assert_eq!(note.as_deref(), Some(&new[..]));
    assert_eq!(left.len(), 1, "{left:?}");
    assert!(is_bak(&left[0].0));
    assert_eq!(left[0].1, EXTERNAL);
    assert_after_crash(&sb, "n.md");

    // 新しいノートの保存（上書きしない移動の前）：ノートはまだ無く、一時ファイルに新しい版が完全にある
    let (sb, note, left) = crash_at("new-file");
    assert_eq!(note, None);
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left[0].1, new);
    assert_after_crash(&sb, "new.md");
}

/// 保存を繰り返す子を、段階を決めずにでたらめな時刻で強制終了する（`ReplaceFileW` の途中に当たることもある）。
/// 毎回、ノートが完全な版のどれかであり、最後に保存できたと記録された版より古くないこと（保存が済んだ版を
/// 失わない）、残ったファイルが完全な版か書きかけの一時ファイルで、すべて通知されることを確かめる。
/// `ReplaceFileW` の途中（元のファイルをバックアップ名にした後）で止まった場合は、元の名前のノートが無くなる。
/// そのときは、最後に保存した版がバックアップに、新しい版が一時ファイルに完全な形で残り、通知されることと、
/// 次に Vault を開くとバックアップが元の名前に戻ることを確かめる（設計書 8.3「置き換えの途中で強制終了した場合の
/// 復旧」。F1）
#[test]
fn crash_at_random_times() {
    const ROUNDS: u64 = 30;
    let sb = Sandbox::new();
    sb.write("n.md", &version(0));
    let mut kills_with_leftovers = 0;
    let mut missing_note = 0;
    for round in 0..ROUNDS {
        let _ = fs::remove_file(sb.base.join("ready"));
        // この回の始めのノートの版（前の回の確認・復旧の後なので完全な版）。この回の記録が 1 つも無いときの基準
        let start = parse_version(&sb.bytes("n.md"))
            .unwrap_or_else(|| panic!("{round} 回目：始めのノートが完全な版でない"));
        let log_name = format!("saved-{round}.log");
        let mut child = spawn_child(&sb, &format!("loop:{log_name}"));
        wait_ready(&sb, &mut child);
        // 0〜40 ミリ秒のでたらめな待ち
        let wait = u64::from_str_radix(&random_token()[..4], 16).unwrap() % 40;
        std::thread::sleep(Duration::from_millis(wait));
        kill(child);

        let log = fs::read(sb.base.join(&log_name)).unwrap_or_default();
        let saved = read_saved_log(&log, start)
            .unwrap_or_else(|e| panic!("{round} 回目：記録が壊れている（{e}）：{log:?}"));
        let last_saved = saved.last;
        let Ok(note) = fs::read(sb.path("n.md")) else {
            // 記録の書き込みの途中で止まったなら、次の保存は始まっていない（ノートは置き換わっていない）
            assert!(
                !saved.torn,
                "{round} 回目：記録の途中で止まったのにノートが無い：{log:?}"
            );
            // ReplaceFileW の途中（元のファイルをバックアップ名にした後、一時ファイルを元の名前にする前）で止まった：
            // 元の名前は無いが、最後に保存した版がバックアップに、新しい版が一時ファイルに完全な形で残り、通知される
            let names = sb.leftover_names();
            let versions: Vec<(String, Option<u64>)> = names
                .iter()
                .map(|n| (n.clone(), parse_version(&sb.bytes(n))))
                .collect();
            assert!(
                versions
                    .iter()
                    .any(|(n, v)| is_bak(n) && *v == Some(last_saved)),
                "{round} 回目：ノートが無く、最後に保存できた版 {last_saved} のバックアップも無い：{versions:?}"
            );
            assert!(
                versions
                    .iter()
                    .any(|(n, v)| is_tmp(n) && *v == Some(last_saved + 1)),
                "{round} 回目：新しい版 {} の一時ファイルが無い：{versions:?}",
                last_saved + 1
            );
            assert_eq!(
                reported(&sb.open()),
                names,
                "{round} 回目：残ったファイルがすべて通知される"
            );
            missing_note += 1;
            kills_with_leftovers += 1;
            // 次に Vault を開くと、最後に保存した版のバックアップを元の名前に戻し、新しい版の一時ファイルは残して
            // 知らせる（設計書 8.3「置き換えの途中で強制終了した場合の復旧」。F1）
            let (bak, _) = versions
                .iter()
                .find(|(n, v)| is_bak(n) && *v == Some(last_saved))
                .unwrap()
                .clone();
            let opened =
                crate::vault::open_vault_for_test(sb.vault_dir().to_str().unwrap()).unwrap();
            // 前の回のバックアップが残っていても、更新日時がいちばん新しい（最後に保存した版の）ものを戻す
            assert_eq!(
                opened
                    .restored
                    .iter()
                    .map(|r| r.backup.0.as_str())
                    .collect::<Vec<_>>(),
                [bak.as_str()],
                "{round} 回目：最後に保存した版のバックアップから元の名前に戻す：{versions:?}"
            );
            assert_eq!(
                parse_version(&sb.bytes("n.md")),
                Some(last_saved),
                "{round} 回目：戻したノートは最後に保存できた版"
            );
            let mut left: Vec<String> = opened.leftovers.into_iter().map(|f| f.path.0).collect();
            left.sort();
            let expected: Vec<String> = names.iter().filter(|n| **n != bak).cloned().collect();
            assert_eq!(
                left, expected,
                "{round} 回目：一時ファイル・ほかのバックアップは残して知らせる"
            );
            continue;
        };
        let k = parse_version(&note).unwrap_or_else(|| {
            panic!(
                "{round} 回目：ノートが完全な版でない（{} バイト）",
                note.len()
            )
        });
        // ノートの置き換えと記録の書き込みは一体でない：保存が済んでから記録を書くので、記録の前に止まると
        // ノートは記録の次の版になる。記録の途中で止まった（改行まで書けていない）なら、その版の保存は済んでいる
        if saved.torn {
            assert_eq!(
                k,
                last_saved + 1,
                "{round} 回目：記録の途中で止まったが、ノートがその版でない：{log:?}"
            );
        } else {
            assert!(
                k == last_saved || k == last_saved + 1,
                "{round} 回目：ノートの版 {k}、最後に保存できた版 {last_saved}：{log:?}"
            );
        }
        let names = sb.leftover_names();
        for n in &names {
            let bytes = sb.bytes(n);
            if is_bak(n) {
                assert!(
                    parse_version(&bytes).is_some(),
                    "{round} 回目：バックアップ {n} が完全な版でない"
                );
            } else {
                // 一時ファイルは書きかけでもよい（ノートは置き換わっていない）。ただし、どれかの版の先頭部分
                // （書きかけ）か完全な版で、まだ保存していない版（最後に保存できた版の次）より新しくないこと（F1）
                assert!(
                    is_partial_version(&bytes, last_saved + 1),
                    "{round} 回目：一時ファイル {n} が版の先頭部分でない（{} バイト、先頭 {:?}）",
                    bytes.len(),
                    String::from_utf8_lossy(&bytes[..bytes.len().min(16)])
                );
            }
        }
        if !names.is_empty() {
            kills_with_leftovers += 1;
        }
        let vault = sb.open();
        assert_eq!(
            reported(&vault),
            names,
            "{round} 回目：残ったファイルがすべて通知される"
        );
    }
    eprintln!(
        "強制終了 {ROUNDS} 回のうち、一時ファイル・バックアップが残ったのは {kills_with_leftovers} 回、うちノートの元の名前が無くなった（置き換えの途中）のは {missing_note} 回"
    );
}
