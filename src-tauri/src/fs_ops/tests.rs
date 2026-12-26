//! 読み込み（設計書 8.1）・原子的保存（8.3）・競合（8.4）・新規作成・残ったファイルの検出（IPC 契約 3.6）の単体テスト。
//!
//! ファイルはすべてテスト用の一時フォルダ（`%TEMP%\earlymd-a2-test-*`）の中に作り、終わったら消す。
//! 置き換えの失敗は、ファイルを共有なしで開いてロックする方法で再現する。`ReplaceFileW` が
//! 「元のファイルをバックアップ名にした後で失敗する」状態は自然には起こしにくいので、
//! 置き換えを差し替える（`SaveHooks::replace`）方法でその状態を作る。

use super::*;
use crate::ipc::error::PathViolation;
use std::fs::File;

/// パス（`/` 区切り）の最後の名前が、残ったバックアップの名前か（新しい `.bak.tmp`・前の版の `.bak`）
pub(crate) fn is_bak(path: &str) -> bool {
    parse_leftover_name(path.rsplit('/').next().unwrap_or(path)).map(|(k, _)| k)
        == Some(LeftoverKind::Bak)
}

/// パス（`/` 区切り）の最後の名前が、残った一時ファイルの名前か
pub(crate) fn is_tmp(path: &str) -> bool {
    parse_leftover_name(path.rsplit('/').next().unwrap_or(path)).map(|(k, _)| k)
        == Some(LeftoverKind::Tmp)
}
use std::sync::atomic::{AtomicUsize, Ordering};

#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

// ───────────── テスト用の一時フォルダ ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// テスト用の一時フォルダ。中に `vault` を作る。落とすと全体を消す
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
            "earlymd-a2-test-{}-{}-{nanos}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(base.join("vault")).unwrap();
        Sandbox { base }
    }

    fn dir(&self) -> PathBuf {
        self.base.join("vault")
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.dir().join(rel)
    }

    /// Vault の中にファイルを作る（親フォルダも作る）
    fn write(&self, rel: &str, bytes: &[u8]) {
        let path = self.path(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn bytes(&self, rel: &str) -> Vec<u8> {
        fs::read(self.path(rel)).unwrap()
    }

    fn exists(&self, rel: &str) -> bool {
        self.path(rel).exists()
    }

    fn open(&self) -> Vault {
        Vault::open(self.dir().to_str().unwrap()).unwrap()
    }

    /// フォルダの中の名前の一覧（並べ替え済み）
    fn names(&self, rel: &str) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.path(rel))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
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

/// 共有なしで開いてロックする（閉じるまで他から開けない）
#[cfg(windows)]
fn lock(path: &Path) -> File {
    fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(path)
        .unwrap()
}

fn save_args(path: &str, text: &str, bom: bool, expected: Option<Fingerprint>) -> SaveNoteArgs {
    SaveNoteArgs {
        path: vp(path),
        text: text.into(),
        bom,
        expected,
    }
}

/// 引数 1 つの差し込み処理
type Hook1<'a> = Option<Box<dyn FnMut(&Path) + 'a>>;
/// 属性の取得の差し替え
type MetadataHook<'a> = Option<Box<dyn FnMut(&Path) -> io::Result<()> + 'a>>;
/// 引数 2 つの差し込み処理
type Hook2<'a> = Option<Box<dyn FnMut(&Path, &Path) + 'a>>;
/// 引数 3 つの差し込み処理
type Hook3<'a> = Option<Box<dyn FnMut(&Path, &Path, &Path) + 'a>>;
/// 置き換えの差し替え
type ReplaceHook<'a> = Option<Box<dyn FnMut(&Path, &Path, &Path) -> io::Result<()> + 'a>>;

/// 保存の差し込み口を、テストごとの処理で作る
#[derive(Default)]
struct Hooks<'a> {
    after_temp: Hook2<'a>,
    before_replace: Hook3<'a>,
    replace: ReplaceHook<'a>,
    after_replace: Hook2<'a>,
    before_conflict_copy: Hook1<'a>,
    metadata: MetadataHook<'a>,
    /// 一時ファイル・バックアップの名前（確認用）
    seen: Option<(PathBuf, PathBuf)>,
}

impl SaveHooks for Hooks<'_> {
    fn after_temp_written(&mut self, target: &Path, tmp: &Path) {
        if let Some(f) = &mut self.after_temp {
            f(target, tmp);
        }
    }
    fn before_replace(&mut self, target: &Path, tmp: &Path, bak: &Path) {
        self.seen = Some((tmp.to_path_buf(), bak.to_path_buf()));
        if let Some(f) = &mut self.before_replace {
            f(target, tmp, bak);
        }
    }
    fn replace(&mut self, target: &Path, tmp: &Path, bak: &Path) -> io::Result<()> {
        match &mut self.replace {
            Some(f) => f(target, tmp, bak),
            None => replace_file(target, tmp, bak),
        }
    }
    fn after_replace(&mut self, target: &Path, bak: &Path) {
        if let Some(f) = &mut self.after_replace {
            f(target, bak);
        }
    }
    fn before_conflict_copy(&mut self, bak: &Path) {
        if let Some(f) = &mut self.before_conflict_copy {
            f(bak);
        }
    }
    fn metadata(&mut self, path: &Path) -> io::Result<()> {
        match &mut self.metadata {
            Some(f) => f(path),
            None => fs::symlink_metadata(path).map(|_| ()),
        }
    }
}

/// フォルダに一時ファイル・バックアップが残っていない
fn assert_no_temp(sb: &Sandbox, rel_dir: &str) {
    let left: Vec<String> = sb
        .names(rel_dir)
        .into_iter()
        .filter(|n| parse_leftover_name(n).is_some())
        .collect();
    assert!(
        left.is_empty(),
        "一時ファイル・バックアップが残っている: {left:?}"
    );
}

// ───────────── 8.1 読み込み ─────────────

/// BOM は 1 つだけ外し、続く U+FEFF は本文に残す。改行を種類ごとに数える
#[test]
fn decode_bom_and_eols() {
    let d = decode(b"\xEF\xBB\xBF\xEF\xBB\xBFa\r\nb\nc");
    assert!(d.bom);
    assert_eq!(d.text, "\u{FEFF}a\r\nb\nc");
    assert_eq!((d.eol.crlf, d.eol.lf, d.eol.lone_cr), (1, 1, 0));
    assert_eq!(d.read_only, None);

    let d = decode(b"a\nb\n");
    assert!(!d.bom);
    assert_eq!((d.eol.crlf, d.eol.lf, d.eol.lone_cr), (0, 2, 0));

    let d = decode(b"");
    assert!(!d.bom);
    assert_eq!(d.text, "");
    assert_eq!(d.read_only, None);

    let d = decode(BOM);
    assert!(d.bom);
    assert_eq!(d.text, "");
}

/// 単独 CR（途中・末尾・CR の連続）と不正な UTF-8 は読み取り専用。不正なバイトは U+FFFD にする
#[test]
fn decode_read_only_reasons() {
    assert_eq!(decode(b"a\rb").read_only, Some(ReadOnlyReason::LoneCr));
    assert_eq!(decode(b"a\r").read_only, Some(ReadOnlyReason::LoneCr));
    let d = decode(b"a\r\r\nb");
    assert_eq!((d.eol.crlf, d.eol.lone_cr), (1, 1));
    assert_eq!(d.read_only, Some(ReadOnlyReason::LoneCr));

    let d = decode(b"a\xFFb\n");
    assert_eq!(d.read_only, Some(ReadOnlyReason::InvalidUtf8));
    assert_eq!(d.text, "a\u{FFFD}b\n");
    // 不正な UTF-8 と単独 CR の両方なら、UTF-8 の方を理由にする
    let d = decode(b"\xEF\xBB\xBFa\xC3\rb");
    assert!(d.bom);
    assert_eq!(d.read_only, Some(ReadOnlyReason::InvalidUtf8));
    // 日本語（複数バイト）の中に CR・LF のバイトは現れない
    let d = decode("日本語\r\nテスト\n".as_bytes());
    assert_eq!((d.eol.crlf, d.eol.lf, d.eol.lone_cr), (1, 1, 0));
}

/// 読み込み：本文・BOM・改行の数・指紋（大きさ・SHA-256・更新日時）
#[test]
fn read_note_returns_text_and_fingerprint() {
    let sb = Sandbox::new();
    sb.write("仕事/会議.md", b"\xEF\xBB\xBFabc\r\n");
    let vault = sb.open();
    let note = read_note_in(&vault, &vp("仕事/会議.md")).unwrap();
    assert_eq!(note.path, vp("仕事/会議.md"));
    assert_eq!(note.text, "abc\r\n");
    assert!(note.bom);
    assert_eq!(note.eol.crlf, 1);
    assert_eq!(note.read_only, None);
    assert_eq!(note.fingerprint.size, 8);
    assert_eq!(note.fingerprint.sha256, sha256_hex(b"\xEF\xBB\xBFabc\r\n"));
    let meta = fs::metadata(sb.path("仕事/会議.md")).unwrap();
    assert_eq!(note.fingerprint.modified, filetime(&meta).to_string());
    // 既知の値
    assert_eq!(
        sha256_hex(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    // 読み直しても指紋は同じ
    assert_eq!(
        read_note_in(&vault, &vp("仕事/会議.md"))
            .unwrap()
            .fingerprint,
        note.fingerprint
    );
}

/// 読み取り専用で開く（不正な UTF-8・単独 CR）
#[test]
fn read_note_read_only() {
    let sb = Sandbox::new();
    sb.write("bad.md", b"a\xFF");
    sb.write("mac.md", b"a\rb");
    let vault = sb.open();
    let bad = read_note_in(&vault, &vp("bad.md")).unwrap();
    assert_eq!(bad.read_only, Some(ReadOnlyReason::InvalidUtf8));
    assert_eq!(bad.text, "a\u{FFFD}");
    assert_eq!(bad.fingerprint.size, 2);
    let mac = read_note_in(&vault, &vp("mac.md")).unwrap();
    assert_eq!(mac.read_only, Some(ReadOnlyReason::LoneCr));
    assert_eq!(mac.text, "a\rb");
}

/// 読み込みのエラー：無い・フォルダ・.md でない・Vault の外・使用中
#[test]
fn read_note_errors() {
    let sb = Sandbox::new();
    sb.write("a.txt", b"x");
    fs::create_dir_all(sb.path("folder.md")).unwrap();
    sb.write("locked.md", b"x");
    let vault = sb.open();
    assert!(matches!(
        read_note_in(&vault, &vp("none.md")),
        Err(IpcError::NotFound { .. })
    ));
    assert!(matches!(
        read_note_in(&vault, &vp("folder.md")),
        Err(IpcError::WrongKind { .. })
    ));
    assert!(matches!(
        read_note_in(&vault, &vp("a.txt")),
        Err(IpcError::WrongKind { .. })
    ));
    assert!(matches!(
        read_note_in(&vault, &vp("../x.md")),
        Err(IpcError::InvalidPath { .. })
    ));
    #[cfg(windows)]
    {
        let _lock = lock(&sb.path("locked.md"));
        assert!(matches!(
            read_note_in(&vault, &vp("locked.md")),
            Err(IpcError::InUse { .. })
        ));
    }
}

// ───────────── 8.4 保存の前の比較 ─────────────

/// 指紋が一致：保存する。BOM を付け、本文の改行はそのまま。一時ファイル・バックアップは残らない
#[test]
fn save_when_fingerprint_matches() {
    let sb = Sandbox::new();
    sb.write("n.md", b"\xEF\xBB\xBFold\r\n");
    let vault = sb.open();
    let note = read_note_in(&vault, &vp("n.md")).unwrap();
    let out = save_note_in(
        &vault,
        &save_args("n.md", "new\r\nline\n", true, Some(note.fingerprint)),
        &mut NoHooks,
    )
    .unwrap();
    assert_eq!(sb.bytes("n.md"), b"\xEF\xBB\xBFnew\r\nline\n");
    let SaveOutcome::Saved { fingerprint, .. } = out else {
        panic!("saved ではない: {out:?}");
    };
    // 返した指紋は、読み直したときの指紋と同じ（次の保存の基準になる）
    let again = read_note_in(&vault, &vp("n.md")).unwrap();
    assert_eq!(fingerprint, again.fingerprint);
    assert_no_temp(&sb, "");

    // 続けて保存できる（返した指紋で）。BOM なしにもできる
    let out = save_note_in(
        &vault,
        &save_args("n.md", "\u{FEFF}x", false, Some(fingerprint)),
        &mut NoHooks,
    )
    .unwrap();
    assert!(matches!(out, SaveOutcome::Saved { .. }));
    assert_eq!(sb.bytes("n.md"), "\u{FEFF}x".as_bytes());
    assert_no_temp(&sb, "");
}

/// 指紋が違う（外部で変更された）：保存せず conflict。ディスクの指紋を返す
#[test]
fn save_conflict_when_changed() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let note = read_note_in(&vault, &vp("n.md")).unwrap();
    sb.write("n.md", b"external");
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(note.fingerprint)),
        &mut NoHooks,
    )
    .unwrap();
    let disk = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    assert_eq!(out, SaveOutcome::Conflict { disk: disk.clone() });
    assert_eq!(sb.bytes("n.md"), b"external");
    assert_no_temp(&sb, "");

    // 「自分の内容で上書き」：disk を expected にして保存し直す
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(disk)),
        &mut NoHooks,
    )
    .unwrap();
    assert!(matches!(out, SaveOutcome::Saved { .. }));
    assert_eq!(sb.bytes("n.md"), b"mine");
}

/// 内容が同じでも更新日時が違えば conflict（指紋は 3 つすべてで比べる）
#[test]
fn save_conflict_when_only_modified_differs() {
    let sb = Sandbox::new();
    sb.write("n.md", b"same");
    let vault = sb.open();
    let mut fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    fp.modified = "1".into();
    let out = save_note_in(
        &vault,
        &save_args("n.md", "x", false, Some(fp)),
        &mut NoHooks,
    )
    .unwrap();
    assert!(matches!(out, SaveOutcome::Conflict { .. }));
    assert_eq!(sb.bytes("n.md"), b"same");
}

/// ファイルが消えている：保存せず missing。「元の場所に作り直す」は expected: null
#[test]
fn save_missing_then_recreate() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let note = read_note_in(&vault, &vp("n.md")).unwrap();
    fs::remove_file(sb.path("n.md")).unwrap();
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(note.fingerprint)),
        &mut NoHooks,
    )
    .unwrap();
    assert_eq!(out, SaveOutcome::Missing);
    assert!(!sb.exists("n.md"));
    assert_no_temp(&sb, "");

    let out = save_note_in(&vault, &save_args("n.md", "mine", true, None), &mut NoHooks).unwrap();
    let SaveOutcome::Saved { fingerprint, .. } = out else {
        panic!("saved ではない: {out:?}");
    };
    assert_eq!(sb.bytes("n.md"), b"\xEF\xBB\xBFmine");
    assert_eq!(
        fingerprint,
        read_note_in(&vault, &vp("n.md")).unwrap().fingerprint
    );
    assert_no_temp(&sb, "");
}

/// expected が null でファイルがある：上書きせず conflict（大文字・小文字だけ違う名前も同じファイル）
#[test]
fn save_new_does_not_overwrite() {
    let sb = Sandbox::new();
    sb.write("N.md", b"existing");
    let vault = sb.open();
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, None),
        &mut NoHooks,
    )
    .unwrap();
    assert!(matches!(out, SaveOutcome::Conflict { .. }));
    assert_eq!(sb.bytes("N.md"), b"existing");
    assert_no_temp(&sb, "");
}

/// expected が null で、確かめた後・移動の前に同名のファイルが作られた：上書きせず conflict
#[test]
fn save_new_race_does_not_overwrite() {
    let sb = Sandbox::new();
    let vault = sb.open();
    let target = sb.path("n.md");
    let mut hooks = Hooks {
        after_temp: Some(Box::new(|_, _| fs::write(&target, b"racer").unwrap())),
        ..Default::default()
    };
    let out = save_note_in(&vault, &save_args("n.md", "mine", false, None), &mut hooks).unwrap();
    assert!(matches!(out, SaveOutcome::Conflict { .. }));
    assert_eq!(sb.bytes("n.md"), b"racer");
    assert_no_temp(&sb, "");
}

/// 保存のエラー：親フォルダが無い・フォルダ・.md でない・Vault の外
#[test]
fn save_errors() {
    let sb = Sandbox::new();
    fs::create_dir_all(sb.path("dir.md")).unwrap();
    let vault = sb.open();
    assert!(matches!(
        save_note_in(
            &vault,
            &save_args("no/n.md", "x", false, None),
            &mut NoHooks
        ),
        Err(IpcError::NotFound { .. })
    ));
    assert!(matches!(
        save_note_in(&vault, &save_args("dir.md", "x", false, None), &mut NoHooks),
        Err(IpcError::WrongKind { .. })
    ));
    assert!(matches!(
        save_note_in(&vault, &save_args("a.txt", "x", false, None), &mut NoHooks),
        Err(IpcError::WrongKind { .. })
    ));
    assert!(matches!(
        save_note_in(
            &vault,
            &save_args("../a.md", "x", false, None),
            &mut NoHooks
        ),
        Err(IpcError::InvalidPath { .. })
    ));
    assert!(matches!(
        save_note_in(
            &vault,
            &save_args(".obsidian/a.md", "x", false, None),
            &mut NoHooks
        ),
        Err(IpcError::InvalidPath { .. })
    ));
}

// ───────────── 8.3 原子的な保存 ─────────────

/// 手順 1：一時ファイルは同じフォルダの `.<名前>.<乱数>.tmp`、バックアップは `.<名前>.<乱数>.bak.tmp`（O1）。
/// 置き換えの直前には一時ファイルに本文がすべて書かれている
#[test]
fn temp_and_backup_names() {
    let sb = Sandbox::new();
    sb.write("sub/n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("sub/n.md")).unwrap().fingerprint;
    let mut written = None;
    let mut hooks = Hooks {
        before_replace: Some(Box::new(|_, tmp: &Path, _| {
            written = Some(fs::read(tmp).unwrap());
        })),
        ..Default::default()
    };
    save_note_in(
        &vault,
        &save_args("sub/n.md", "new", true, Some(fp)),
        &mut hooks,
    )
    .unwrap();
    let (tmp, bak) = hooks.seen.take().unwrap();
    drop(hooks);
    assert_eq!(written.unwrap(), b"\xEF\xBB\xBFnew");
    let tmp_name = tmp.file_name().unwrap().to_str().unwrap();
    let bak_name = bak.file_name().unwrap().to_str().unwrap();
    assert_eq!(tmp.parent(), bak.parent());
    assert!(tmp.parent().unwrap().ends_with("sub"));
    assert_eq!(
        parse_leftover_name(tmp_name),
        Some((LeftoverKind::Tmp, Some("n.md".into())))
    );
    assert_eq!(
        parse_leftover_name(bak_name),
        Some((LeftoverKind::Bak, Some("n.md".into())))
    );
    assert_no_temp(&sb, "sub");
    // 乱数は呼ぶたびに違う
    assert_ne!(random_token(), random_token());
}

/// 手順 2：一時ファイルを書いた後、置き換えの直前の再確認で外部の変更に気づいたら保存しない
#[test]
fn recheck_before_replace_detects_change() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let target = sb.path("n.md");
    let mut hooks = Hooks {
        after_temp: Some(Box::new(|_, _| fs::write(&target, b"external").unwrap())),
        ..Default::default()
    };
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap();
    assert!(matches!(out, SaveOutcome::Conflict { .. }));
    assert_eq!(sb.bytes("n.md"), b"external");
    assert_no_temp(&sb, "");
}

/// 手順 2：再確認で消えていたら missing
#[test]
fn recheck_before_replace_detects_removal() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let target = sb.path("n.md");
    let mut hooks = Hooks {
        after_temp: Some(Box::new(|_, _| fs::remove_file(&target).unwrap())),
        ..Default::default()
    };
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap();
    assert_eq!(out, SaveOutcome::Missing);
    assert!(!sb.exists("n.md"));
    assert_no_temp(&sb, "");
}

/// 手順 4：再確認と置き換えの間に外部で書き換えられた：保存し、外部の内容を競合コピーに残す
#[test]
fn change_between_recheck_and_replace_keeps_conflict_copy() {
    let sb = Sandbox::new();
    sb.write("仕事/会議.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("仕事/会議.md"))
        .unwrap()
        .fingerprint;
    let target = sb.path("仕事/会議.md");
    let mut hooks = Hooks {
        before_replace: Some(Box::new(|_, _, _| fs::write(&target, b"external").unwrap())),
        ..Default::default()
    };
    let out = save_note_in(
        &vault,
        &save_args("仕事/会議.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap();
    let SaveOutcome::SavedWithConflictCopy {
        fingerprint,
        conflict_copy,
        ..
    } = out
    else {
        panic!("savedWithConflictCopy ではない: {out:?}");
    };
    assert_eq!(sb.bytes("仕事/会議.md"), b"mine");
    assert_eq!(
        fingerprint,
        read_note_in(&vault, &vp("仕事/会議.md"))
            .unwrap()
            .fingerprint
    );
    assert!(
        conflict_copy.0.starts_with("仕事/会議 (競合 "),
        "{conflict_copy:?}"
    );
    assert!(conflict_copy.0.ends_with(").md"));
    assert_eq!(sb.bytes(&conflict_copy.0), b"external");
    assert_no_temp(&sb, "仕事");
}

/// 競合コピーの名前が既にあれば、番号を付けて上書きしない
#[test]
fn conflict_copy_name_collision() {
    let sb = Sandbox::new();
    sb.write("n.md", b"x");
    let dir = sb.path("");
    // 同じ秒に作られた競合コピーがあるとする
    let stamp = local_timestamp();
    fs::write(dir.join(format!("n (競合 {stamp}).md")), b"earlier").unwrap();
    let bak = dir.join(".n.md.0123456789abcdef.bak");
    fs::write(&bak, b"backup").unwrap();
    let copy = keep_as_conflict_copy(&bak, "n.md").unwrap();
    let name = copy.file_name().unwrap().to_str().unwrap().to_string();
    // 秒が変わっていれば 1 番目の名前になる。どちらでも既存のものは上書きしない
    assert!(name.starts_with("n (競合 "), "{name}");
    assert_ne!(name, format!("n (競合 {stamp}).md"));
    assert_eq!(fs::read(&copy).unwrap(), b"backup");
    assert_eq!(
        fs::read(dir.join(format!("n (競合 {stamp}).md"))).unwrap(),
        b"earlier"
    );
    assert!(!bak.exists());
    // .MD の拡張子も外して付け直す
    assert_eq!(strip_note_ext("a.MD"), "a");
    assert_eq!(strip_note_ext("a.txt"), "a.txt");
}

/// 手順 4：バックアップを確かめられない（ロックされている）：消さずに残して saveRecoveryFailed
#[cfg(windows)]
#[test]
fn backup_unreadable_after_replace_is_kept() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut held = None;
    let mut hooks = Hooks {
        after_replace: Some(Box::new(|_, bak: &Path| held = Some(lock(bak)))),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    drop(hooks);
    drop(held);
    let IpcError::SaveRecoveryFailed { leftovers, .. } = err else {
        panic!("saveRecoveryFailed ではない: {err:?}");
    };
    assert_eq!(leftovers.len(), 1);
    assert_eq!(sb.bytes(&leftovers[0].0), b"old");
    assert_eq!(sb.bytes("n.md"), b"mine");
}

/// 手順 5：置き換えの失敗（元のファイルを共有なしで開いてロック）。元のファイルはそのまま、
/// 一時ファイルを消して inUse（保存失敗。再試行してよい）
#[cfg(windows)]
#[test]
fn replace_fails_when_target_locked() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut held = None;
    let mut hooks = Hooks {
        before_replace: Some(Box::new(|target: &Path, _, _| held = Some(lock(target)))),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp.clone())),
        &mut hooks,
    )
    .unwrap_err();
    drop(hooks);
    drop(held);
    assert!(matches!(err, IpcError::InUse { .. }), "{err:?}");
    assert_eq!(sb.bytes("n.md"), b"old");
    assert_no_temp(&sb, "");
    // ロックが外れれば、同じ指紋で保存し直せる
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut NoHooks,
    )
    .unwrap();
    assert!(matches!(out, SaveOutcome::Saved { .. }));
    assert_eq!(sb.bytes("n.md"), b"mine");
}

/// 手順 5：一時ファイルがロックされて置き換えに失敗した場合も、元のファイルは残り、何も失わない
#[cfg(windows)]
#[test]
fn replace_fails_when_temp_locked() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut held = None;
    let mut hooks = Hooks {
        before_replace: Some(Box::new(|_, tmp: &Path, _| held = Some(lock(tmp)))),
        ..Default::default()
    };
    let result = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    );
    drop(hooks);
    drop(held);
    // 元のファイルは残り、使用中として失敗する（再試行してよい）
    assert!(matches!(result, Err(IpcError::InUse { .. })), "{result:?}");
    assert_eq!(sb.bytes("n.md"), b"old");
    // 一時ファイルはロック中で消せないことがある。その場合は次に開いたときに leftovers として知らせる
}

/// 手順 5：元のファイルがバックアップ名になった後で置き換えに失敗した（ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 の状態）：
/// バックアップを元の名前に戻し、一時ファイルを消して saveFailed
#[test]
fn replace_fails_after_backup_restores_original() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut hooks = Hooks {
        replace: Some(Box::new(|target: &Path, _, bak: &Path| {
            fs::rename(target, bak).unwrap();
            Err(io::Error::from_raw_os_error(1177))
        })),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp.clone())),
        &mut hooks,
    )
    .unwrap_err();
    assert!(matches!(err, IpcError::SaveFailed { .. }), "{err:?}");
    assert_eq!(sb.bytes("n.md"), b"old");
    assert_no_temp(&sb, "");
    // 戻した後は同じ指紋（内容と大きさ。改名で更新日時は変わらない）で保存できる
    let again = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    assert_eq!(again, fp);
}

/// 手順 5：バックアップを元の名前に戻せない（バックアップをロック）：一時ファイルもバックアップも消さずに
/// saveRecoveryFailed で示す。ロックが外れた後も残っていて、Vault を開くと leftovers に出る
#[cfg(windows)]
#[test]
fn restore_fails_keeps_temp_and_backup() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let held = std::cell::RefCell::new(None);
    let mut hooks = Hooks {
        replace: Some(Box::new(|target: &Path, _, bak: &Path| {
            fs::rename(target, bak).unwrap();
            *held.borrow_mut() = Some(lock(bak));
            Err(io::Error::from_raw_os_error(1177))
        })),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    drop(hooks);
    drop(held.into_inner());
    let IpcError::SaveRecoveryFailed {
        path, leftovers, ..
    } = err
    else {
        panic!("saveRecoveryFailed ではない: {err:?}");
    };
    assert_eq!(path, vp("n.md"));
    assert_eq!(leftovers.len(), 2, "{leftovers:?}");
    let mut contents: Vec<Vec<u8>> = leftovers.iter().map(|p| sb.bytes(&p.0)).collect();
    contents.sort();
    assert_eq!(contents, vec![b"mine".to_vec(), b"old".to_vec()]);
    assert!(!sb.exists("n.md"));

    // Vault を開き直すと、残ったファイルとして知らせる（削除しない）
    let found = find_leftovers(&vault);
    assert_eq!(found.len(), 2);
    assert!(found.iter().all(|f| f.original == Some(vp("n.md"))));
    assert!(leftovers.iter().all(|p| sb.exists(&p.0)));
}

/// 手順 5：置き換えが失敗し、元の名前に別の内容があり、バックアップもある（状態を判断できない）：何も消さない
#[test]
fn recover_unknown_state_keeps_everything() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut hooks = Hooks {
        replace: Some(Box::new(|target: &Path, _, bak: &Path| {
            fs::rename(target, bak).unwrap();
            fs::write(target, b"someone").unwrap();
            Err(io::Error::from_raw_os_error(1177))
        })),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    let IpcError::SaveRecoveryFailed { leftovers, .. } = err else {
        panic!("saveRecoveryFailed ではない: {err:?}");
    };
    assert_eq!(leftovers.len(), 2);
    assert_eq!(sb.bytes("n.md"), b"someone");
    let mut contents: Vec<Vec<u8>> = leftovers.iter().map(|p| sb.bytes(&p.0)).collect();
    contents.sort();
    assert_eq!(contents, vec![b"mine".to_vec(), b"old".to_vec()]);
}

/// 手順 5：置き換えが失敗と報告されたが、実際には済んでいた：成功として扱う（バックアップの確認へ進む）
#[test]
fn replace_reported_failure_but_done() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut hooks = Hooks {
        replace: Some(Box::new(|target: &Path, tmp: &Path, bak: &Path| {
            fs::rename(target, bak).unwrap();
            fs::rename(tmp, target).unwrap();
            Err(io::Error::other("失敗と報告"))
        })),
        ..Default::default()
    };
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap();
    assert!(matches!(out, SaveOutcome::Saved { .. }), "{out:?}");
    assert_eq!(sb.bytes("n.md"), b"mine");
    assert_no_temp(&sb, "");
}

/// 手順 5：置き換えが失敗し、元のファイルもバックアップも無い（外部で消された）：missing
#[test]
fn replace_fails_when_target_removed() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let target = sb.path("n.md");
    let mut hooks = Hooks {
        before_replace: Some(Box::new(|_, _, _| fs::remove_file(&target).unwrap())),
        ..Default::default()
    };
    let out = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap();
    assert_eq!(out, SaveOutcome::Missing);
    assert!(!sb.exists("n.md"));
    assert_no_temp(&sb, "");
}

// ───────────── 新規作成 ─────────────

/// 空のノートを作る。拡張子が無ければ .md を付ける
#[test]
fn create_note_creates_empty() {
    let sb = Sandbox::new();
    fs::create_dir_all(sb.path("sub")).unwrap();
    let vault = sb.open();
    assert_eq!(
        create_note_in(&vault, &vp("sub/新規")).unwrap(),
        vp("sub/新規.md")
    );
    assert_eq!(sb.bytes("sub/新規.md"), b"");
    assert_eq!(create_note_in(&vault, &vp("a.md")).unwrap(), vp("a.md"));
    assert!(sb.exists("a.md"));
}

/// 既にあれば上書きしない（大文字・小文字だけ違う名前も）。親フォルダが無ければ notFound
#[test]
fn create_note_errors() {
    let sb = Sandbox::new();
    sb.write("A.md", b"keep");
    let vault = sb.open();
    assert!(matches!(
        create_note_in(&vault, &vp("a.md")),
        Err(IpcError::AlreadyExists { .. })
    ));
    assert!(matches!(
        create_note_in(&vault, &vp("A")),
        Err(IpcError::AlreadyExists { .. })
    ));
    assert_eq!(sb.bytes("A.md"), b"keep");
    assert!(matches!(
        create_note_in(&vault, &vp("none/x.md")),
        Err(IpcError::NotFound { .. })
    ));
    assert!(matches!(
        create_note_in(&vault, &vp("../x.md")),
        Err(IpcError::InvalidPath { .. })
    ));
}

/// 新しく付ける名前の規則（設計書 6.4。O1）：空白・`~$` で始まる名前のノートは、作成・別名で保存（expected が null）
/// で作らない（`unsyncableName`）。既にあるそのような名前のノートは、読める・保存できる
#[test]
fn unsyncable_names_are_not_created_but_existing_ones_work() {
    let sb = Sandbox::new();
    sb.write(" 既存.md", b"space\n");
    sb.write("~$既存.md", b"tilde\n");
    let vault = sb.open();
    for name in [" 新しい", " 新しい.md", "~$新しい", "sub/ 中.md"] {
        let err = create_note_in(&vault, &vp(name)).unwrap_err();
        assert!(
            matches!(
                err,
                IpcError::InvalidPath {
                    violation: PathViolation::UnsyncableName,
                    ..
                }
            ),
            "{name}: {err:?}"
        );
    }
    // 正規化した後の実際の作成先の名前で調べる：末尾の `/`・`/.`・`/子/..` を通る作成も拒み、
    // エラーには受け取った引数を出す
    for name in ["~$memo.md/.", "~$memo.md/", "~$memo.md/子/..", "./ 中.md/."] {
        let err =
            save_note_in(&vault, &save_args(name, "x", false, None), &mut NoHooks).unwrap_err();
        assert_eq!(
            err,
            IpcError::InvalidPath {
                path: name.into(),
                violation: PathViolation::UnsyncableName,
            },
            "{name}"
        );
    }
    assert!(!sb.exists("~$memo.md"));
    assert!(leftover_names_in(&sb, "").is_empty());
    // 新しく作るときは一時ファイルを書く前に拒む（一時ファイルの書き込みを数える）
    struct CountTemp(u32);
    impl SaveHooks for CountTemp {
        fn write_temp(&mut self, tmp: &Path, content: &[u8]) -> io::Result<()> {
            self.0 += 1;
            NoHooks.write_temp(tmp, content)
        }
    }
    let mut hooks = CountTemp(0);
    for name in ["~$新規.md", "desktop.ini.md/..", "a_vti_.md"] {
        assert!(
            save_note_in(&vault, &save_args(name, "x", false, None), &mut hooks).is_err(),
            "{name}"
        );
    }
    assert_eq!(hooks.0, 0, "一時ファイルを書かない");
    // OneDrive・SharePoint で使えない名前
    // 拒むときの path は受け取った引数のまま（拡張子を補う前）
    for name in ["a_vti_b", "x/../_VTI_.md", "~$z"] {
        assert_eq!(
            create_note_in(&vault, &vp(name)),
            Err(IpcError::InvalidPath {
                path: name.into(),
                violation: PathViolation::UnsyncableName,
            }),
            "{name}"
        );
    }
    // 途中や末尾の空白・`~$` は構わない
    assert_eq!(
        create_note_in(&vault, &vp("a ~$b")).unwrap(),
        vp("a ~$b.md")
    );
    // 別名で保存・作り直し（expected が null）でも作らない。一時ファイルも残さない
    let err = save_note_in(
        &vault,
        &save_args(" 別名.md", "x", false, None),
        &mut NoHooks,
    )
    .unwrap_err();
    assert!(matches!(
        err,
        IpcError::InvalidPath {
            violation: PathViolation::UnsyncableName,
            ..
        }
    ));
    assert!(!sb.exists(" 別名.md"));
    assert!(leftover_names_in(&sb, "").is_empty());
    // 既にあるものは読める・保存できる
    for name in [" 既存.md", "~$既存.md"] {
        let note = read_note_in(&vault, &vp(name)).unwrap();
        let out = save_note_in(
            &vault,
            &save_args(name, "edited\n", false, Some(note.fingerprint)),
            &mut NoHooks,
        )
        .unwrap();
        assert!(matches!(out, SaveOutcome::Saved { .. }), "{name}");
        assert_eq!(sb.bytes(name), b"edited\n");
    }
}

// ───────────── 残った一時ファイル・バックアップ（3.6） ─────────────

/// 残ったファイルの名前から元のノートを推定する
#[test]
fn leftover_names() {
    assert_eq!(
        parse_leftover_name(".会議.md.0123abcd.tmp"),
        Some((LeftoverKind::Tmp, Some("会議.md".into())))
    );
    assert_eq!(
        parse_leftover_name(".a.b.md.ff.BAK"),
        Some((LeftoverKind::Bak, Some("a.b.md".into())))
    );
    // `.*.tmp` の形だが元の名前を推定できない
    assert_eq!(
        parse_leftover_name(".x.tmp"),
        Some((LeftoverKind::Tmp, None))
    );
    // バックアップ（O1 から `.bak.tmp`。一時ファイルと取り違えない）
    assert_eq!(
        parse_leftover_name(".会議.md.0123456789abcdef.bak.tmp"),
        Some((LeftoverKind::Bak, Some("会議.md".into())))
    );
    assert_eq!(
        parse_leftover_name(".a.b.md.0123456789abcdef.BAK.TMP"),
        Some((LeftoverKind::Bak, Some("a.b.md".into())))
    );
    // 新しい形のバックアップとみなすのは、乱数が生成側の形（16 桁の小文字の 16 進数）のときだけ。
    // 合わないもの（別の用途の一時ファイル）は O1 より前と同じく一時ファイル（自動の復旧で移動しない）
    for other in [
        ".memo.md.autosave.bak.tmp",
        ".a.b.md.ff.bak.tmp",
        ".a.md.0123456789ABCDEF.bak.tmp",
        ".a.md.0123456789abcde.bak.tmp",
        ".a.md.0123456789abcdef0.bak.tmp",
        ".a.md.0123456789abcdeg.bak.tmp",
    ] {
        assert_eq!(
            parse_leftover_name(other),
            Some((LeftoverKind::Tmp, None)),
            "{other}"
        );
    }
    // 名前が `.bak` で終わるファイルの一時ファイルは一時ファイル
    assert_eq!(
        parse_leftover_name(".x.bak.0123abcd.tmp"),
        Some((LeftoverKind::Tmp, None))
    );
    // `.bak.tmp` だけの名前は `.x.tmp` と同じく、元の名前の分からない一時ファイル
    assert_eq!(
        parse_leftover_name(".bak.tmp"),
        Some((LeftoverKind::Tmp, None))
    );
    assert_eq!(parse_leftover_name("会議.md"), None);
    assert_eq!(parse_leftover_name("a.tmp"), None);
    assert_eq!(parse_leftover_name(".tmp"), None);
    assert_eq!(parse_leftover_name(".gitignore"), None);
}

/// Vault を開くと、通常の走査に出ない `.*.tmp`・`.*.bak` を leftovers に入れる。削除しない
#[test]
fn open_vault_reports_leftovers_without_deleting() {
    let sb = Sandbox::new();
    sb.write("n.md", b"x");
    sb.write(".n.md.0123456789abcdef.tmp", b"tmp");
    sb.write("深い/フォルダ/.m.md.aa.bak", b"bak");
    // `.obsidian`（綴りの違いも）の中は保存を許さないので探さない
    sb.write(".obsidian/.c.md.aa.tmp", b"no");
    sb.write("sub/.OBSIDIAN/.c.md.aa.tmp", b"no");
    // `.` で始まるフォルダには保存できるので探す
    sb.write(".private/.d.md.aa.tmp", b"yes");
    sb.write(".private/深い/.e.md.bb.bak", b"yes");
    // バックアップの元のノートがある（元の名前が無いバックアップは、開くときに元に戻す。下の restore_* の試験）
    sb.write("深い/フォルダ/m.md", b"m");
    sb.write(".private/深い/e.md", b"e");
    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    assert!(opened.restored.is_empty());
    let mut found = opened.leftovers;
    found.sort_by(|a, b| a.path.cmp(&b.path));
    assert_eq!(
        found,
        vec![
            LeftoverFile {
                path: vp(".n.md.0123456789abcdef.tmp"),
                kind: LeftoverKind::Tmp,
                original: Some(vp("n.md")),
            },
            LeftoverFile {
                path: vp(".private/.d.md.aa.tmp"),
                kind: LeftoverKind::Tmp,
                original: Some(vp(".private/d.md")),
            },
            LeftoverFile {
                path: vp(".private/深い/.e.md.bb.bak"),
                kind: LeftoverKind::Bak,
                original: Some(vp(".private/深い/e.md")),
            },
            LeftoverFile {
                path: vp("深い/フォルダ/.m.md.aa.bak"),
                kind: LeftoverKind::Bak,
                original: Some(vp("深い/フォルダ/m.md")),
            },
        ]
    );
    // 通常のファイル一覧には出ない
    assert!(opened
        .entries
        .iter()
        .all(|e| !e.path.0.contains(".tmp") && !e.path.0.contains(".bak")));
    // 削除していない
    assert!(sb.exists(".n.md.0123456789abcdef.tmp"));
    assert!(sb.exists("深い/フォルダ/.m.md.aa.bak"));
}

/// 実際の保存が `.` で始まるフォルダに残したファイルも、Vault を開くと見つかる
#[cfg(windows)]
#[test]
fn leftovers_from_failed_save_in_dot_folder() {
    let sb = Sandbox::new();
    sb.write(".private/n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp(".private/n.md"))
        .unwrap()
        .fingerprint;
    let held = std::cell::RefCell::new(None);
    let mut hooks = Hooks {
        replace: Some(Box::new(|target: &Path, _, bak: &Path| {
            fs::rename(target, bak).unwrap();
            *held.borrow_mut() = Some(lock(bak));
            Err(io::Error::from_raw_os_error(1177))
        })),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args(".private/n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    drop(hooks);
    drop(held.into_inner());
    let IpcError::SaveRecoveryFailed { mut leftovers, .. } = err else {
        panic!("saveRecoveryFailed ではない: {err:?}");
    };
    // 元の名前が無く、バックアップが 1 つだけなので、開くとバックアップを元の名前に戻す（設計書 8.3。F1）。
    // 一時ファイルは残し、残ったファイルとして知らせる
    leftovers.sort();
    let (baks, tmps): (Vec<VaultPath>, Vec<VaultPath>) =
        leftovers.into_iter().partition(|p| is_bak(&p.0));
    assert_eq!((baks.len(), tmps.len()), (1, 1));
    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    assert_eq!(
        opened.restored,
        vec![RestoredNote {
            path: vp(".private/n.md"),
            backup: baks[0].clone(),
        }]
    );
    assert_eq!(sb.bytes(".private/n.md"), b"old");
    let found: Vec<VaultPath> = opened.leftovers.iter().map(|f| f.path.clone()).collect();
    assert_eq!(found, tmps);
    assert!(opened
        .leftovers
        .iter()
        .all(|f| f.original == Some(vp(".private/n.md"))));
}

/// ファイルの更新日時を変える
fn set_mtime(sb: &Sandbox, rel: &str, time: std::time::SystemTime) {
    let file = fs::OpenOptions::new()
        .write(true)
        .open(sb.dir().join(rel))
        .unwrap();
    file.set_modified(time).unwrap();
}

/// O1：バックアップの新しい名前（`.<名前>.<乱数>.bak.tmp`）と前の版の名前（`.bak`）のどちらも、残ったファイルとして
/// 見つけ、元のノートが無ければ開くときに戻す。同じノートに両方あれば、名前によらず更新日時の新しい方を戻す。
/// 一時ファイル（`.tmp`）は戻さない
#[test]
fn restore_accepts_new_and_legacy_backup_names() {
    let sb = Sandbox::new();
    let now = std::time::SystemTime::now();
    let older = now - std::time::Duration::from_secs(60);
    // 新しい名前だけ
    sb.write(".a.md.0123456789abcdef.bak.tmp", b"a saved\n");
    sb.write(".a.md.0123456789abcdef.tmp", b"a new\n");
    // 前の版の名前だけ
    sb.write(".b.md.11.bak", b"b saved\n");
    // 両方：新しい名前の方が新しい
    sb.write(".c.md.22.bak", b"c older\n");
    sb.write(".c.md.0000000000000033.bak.tmp", b"c newer\n");
    set_mtime(&sb, ".c.md.22.bak", older);
    set_mtime(&sb, ".c.md.0000000000000033.bak.tmp", now);
    // 両方：前の版の名前の方が新しい
    sb.write(".d.md.0000000000000044.bak.tmp", b"d older\n");
    sb.write(".d.md.55.bak", b"d newer\n");
    set_mtime(&sb, ".d.md.0000000000000044.bak.tmp", older);
    set_mtime(&sb, ".d.md.55.bak", now);

    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    let mut restored = opened.restored.clone();
    restored.sort_by(|x, y| x.path.0.cmp(&y.path.0));
    assert_eq!(
        restored,
        vec![
            RestoredNote {
                path: vp("a.md"),
                backup: vp(".a.md.0123456789abcdef.bak.tmp")
            },
            RestoredNote {
                path: vp("b.md"),
                backup: vp(".b.md.11.bak")
            },
            RestoredNote {
                path: vp("c.md"),
                backup: vp(".c.md.0000000000000033.bak.tmp")
            },
            RestoredNote {
                path: vp("d.md"),
                backup: vp(".d.md.55.bak")
            },
        ]
    );
    assert_eq!(sb.bytes("a.md"), b"a saved\n");
    assert_eq!(sb.bytes("c.md"), b"c newer\n");
    assert_eq!(sb.bytes("d.md"), b"d newer\n");
    // 残ったもの：一時ファイルと、戻さなかった古い方のバックアップ（種類は名前で見分ける）
    let mut left: Vec<(String, LeftoverKind, Option<String>)> = opened
        .leftovers
        .iter()
        .map(|f| {
            (
                f.path.0.clone(),
                f.kind,
                f.original.as_ref().map(|o| o.0.clone()),
            )
        })
        .collect();
    left.sort_by(|x, y| x.0.cmp(&y.0));
    assert_eq!(
        left,
        vec![
            (
                ".a.md.0123456789abcdef.tmp".into(),
                LeftoverKind::Tmp,
                Some("a.md".into())
            ),
            (
                ".c.md.22.bak".into(),
                LeftoverKind::Bak,
                Some("c.md".into())
            ),
            (
                ".d.md.0000000000000044.bak.tmp".into(),
                LeftoverKind::Bak,
                Some("d.md".into())
            ),
        ]
    );
}

/// 名前の長さの境界と別の用途の `.bak.tmp`。
/// - 新しい形（`.bak.tmp`）は元の名前が 229 UTF-16 単位までなら元の名前を推定でき、自動で戻す。230 単位からは
///   切り詰める（印 `~`）ので自動では戻さず、残ったバックアップとして知らせるだけ（内容はバックアップに残る）。
/// - 前の版の `.bak` は 233 単位まで切り詰めずに作られたので、233 単位なら戻す。234 単位は前の版でも切り詰めた。
/// - 乱数が生成側の形でない `.bak.tmp`（別の用途の一時ファイル）は、元のノートが無くても移動しない
#[test]
fn restore_boundaries_and_foreign_bak_tmp() {
    let sb = Sandbox::new();
    let token = "0123456789abcdef";
    let name = |c: &str, units: usize| format!("{}.md", c.repeat(units - 3));
    let n229 = name("a", 229);
    let n230 = name("b", 230);
    let n233 = name("c", 233);
    let n233_new = name("d", 233);
    let n234 = name("e", 234);
    let new_bak = |n: &str| temp_names(n, token).1;
    // 前の版の名前（固定部分 22 単位。超えれば切り詰めて `~`）
    let legacy_bak = |n: &str| {
        if utf16_len(n) + 22 <= 255 {
            format!(".{n}.{token}.bak")
        } else {
            format!(".{}~.{token}.bak", truncate_utf16(n, 255 - 22 - 1))
        }
    };
    let files = [
        (new_bak(&n229), "229 new"),
        (new_bak(&n230), "230 new"),
        (legacy_bak(&n233), "233 legacy"),
        (new_bak(&n233_new), "233 new"),
        (legacy_bak(&n234), "234 legacy"),
        (".memo.md.autosave.bak.tmp".to_string(), "foreign"),
    ];
    for (file, body) in &files {
        assert!(utf16_len(file) <= 255, "{file}");
        sb.write(file, body.as_bytes());
    }
    assert_eq!(utf16_len(&new_bak(&n229)), 255);
    assert!(new_bak(&n230).contains(TRUNCATED_MARK));
    assert_eq!(utf16_len(&legacy_bak(&n233)), 255);
    assert!(legacy_bak(&n234).contains(TRUNCATED_MARK));

    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    let mut restored: Vec<String> = opened.restored.iter().map(|r| r.path.0.clone()).collect();
    restored.sort();
    let mut expected = vec![n229.clone(), n233.clone()];
    expected.sort();
    assert_eq!(restored, expected);
    assert_eq!(sb.bytes(&n229), b"229 new");
    assert_eq!(sb.bytes(&n233), b"233 legacy");
    for n in [&n230, &n233_new, &n234] {
        assert!(!sb.exists(n), "{n}：自動では戻さない");
    }
    assert!(!sb.exists("memo.md"), "別の用途の一時ファイルを移動しない");
    // 戻さなかったものは残ったファイルとして知らせ、内容はそのまま
    let left: Vec<(String, LeftoverKind, Option<String>)> = opened
        .leftovers
        .iter()
        .map(|f| {
            (
                f.path.0.clone(),
                f.kind,
                f.original.as_ref().map(|o| o.0.clone()),
            )
        })
        .collect();
    for (file, kind) in [
        (new_bak(&n230), LeftoverKind::Bak),
        (new_bak(&n233_new), LeftoverKind::Bak),
        (legacy_bak(&n234), LeftoverKind::Bak),
        (".memo.md.autosave.bak.tmp".to_string(), LeftoverKind::Tmp),
    ] {
        assert!(
            left.contains(&(file.clone(), kind, None)),
            "{file}: {left:?}"
        );
    }
    for (file, body) in &files[1..] {
        if file != &legacy_bak(&n233) {
            assert_eq!(sb.bytes(file), body.as_bytes(), "{file}");
        }
    }
}

/// 置き換えの途中の強制終了で元の名前が無くなったノートは、Vault を開くとバックアップから元の名前に戻す
/// （設計書 8.3「置き換えの途中で強制終了した場合の復旧」。Q3 の 4 章の 1。F1）。
/// 同じノートのバックアップが複数なら更新日時がいちばん新しいものを戻す。元のノートがある・いちばん新しいものが
/// 決まらない・元の名前を推定できないものは戻さない。何も削除しない
#[test]
fn restore_orphan_backups_on_open() {
    let sb = Sandbox::new();
    // ReplaceFileW の途中で止まった形：元の名前が無く、バックアップ（最後に保存した版）と一時ファイル（新しい版）
    sb.write(".m.md.0123456789abcdef.bak", b"m old\n");
    sb.write(".m.md.0123456789abcdef.tmp", b"m new\n");
    // フォルダの中・`.` で始まるフォルダの中も
    sb.write("深い/.s.md.11.bak", b"s old\n");
    sb.write(".private/.p.md.22.bak", b"p old\n");
    // 元のノートがある：戻さない
    sb.write("keep.md", b"keep\n");
    sb.write(".keep.md.33.bak", b"keep old\n");
    // 同じノートのバックアップが 2 つ：更新日時がいちばん新しいもの（最後に保存した版）を戻し、ほかは残す
    sb.write(".d.md.44.bak", b"d new\n");
    sb.write(".d.md.55.bak", b"d old\n");
    let now = std::time::SystemTime::now();
    set_mtime(
        &sb,
        ".d.md.44.bak",
        now - std::time::Duration::from_secs(10),
    );
    set_mtime(
        &sb,
        ".d.md.55.bak",
        now - std::time::Duration::from_secs(60),
    );
    // 同じ日時のバックアップが 2 つ（どれが最後か決まらない）：戻さない
    sb.write(".e.md.66.bak", b"e1\n");
    sb.write(".e.md.77.bak", b"e2\n");
    set_mtime(&sb, ".e.md.66.bak", now);
    set_mtime(&sb, ".e.md.77.bak", now);
    // 元の名前を推定できない：戻さない
    sb.write(".x.66.bak", b"x\n");
    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    let mut restored = opened.restored.clone();
    restored.sort_by(|a, b| a.path.cmp(&b.path));
    assert_eq!(
        restored,
        vec![
            RestoredNote {
                path: vp(".private/p.md"),
                backup: vp(".private/.p.md.22.bak"),
            },
            RestoredNote {
                path: vp("d.md"),
                backup: vp(".d.md.44.bak"),
            },
            RestoredNote {
                path: vp("m.md"),
                backup: vp(".m.md.0123456789abcdef.bak"),
            },
            RestoredNote {
                path: vp("深い/s.md"),
                backup: vp("深い/.s.md.11.bak"),
            },
        ]
    );
    // 戻したノートはバックアップの内容。一時ファイル（新しい版）は残す
    assert_eq!(sb.bytes("m.md"), b"m old\n");
    assert_eq!(sb.bytes("深い/s.md"), b"s old\n");
    assert_eq!(sb.bytes(".m.md.0123456789abcdef.tmp"), b"m new\n");
    assert!(!sb.exists(".m.md.0123456789abcdef.bak"));
    // 戻したノートは最初の一覧に入る
    let paths: Vec<&str> = opened.entries.iter().map(|e| e.path.0.as_str()).collect();
    assert!(
        paths.contains(&"m.md") && paths.contains(&"深い/s.md"),
        "{paths:?}"
    );
    // 戻さなかったものと一時ファイルは、残ったファイルとして知らせる（削除しない）
    let mut left: Vec<&str> = opened.leftovers.iter().map(|f| f.path.0.as_str()).collect();
    left.sort_unstable();
    assert_eq!(
        left,
        [
            ".d.md.55.bak",
            ".e.md.66.bak",
            ".e.md.77.bak",
            ".keep.md.33.bak",
            ".m.md.0123456789abcdef.tmp",
            ".x.66.bak"
        ]
    );
    assert_eq!(sb.bytes("keep.md"), b"keep\n");
    assert_eq!(sb.bytes("d.md"), b"d new\n");
    assert!(!sb.exists("e.md"));
    // もう一度開いても何もしない
    let again = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    assert!(again.restored.is_empty());
}

/// Vault の中のすべてのファイルの名前（`/` 区切りの相対パス）とバイト列
fn snapshot(sb: &Sandbox) -> BTreeMap<String, Vec<u8>> {
    let mut out = BTreeMap::new();
    let mut pending = vec![(String::new(), sb.dir())];
    while let Some((rel, dir)) = pending.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().into_string().unwrap();
            let child = if rel.is_empty() {
                name
            } else {
                format!("{rel}/{name}")
            };
            if entry.file_type().unwrap().is_dir() {
                pending.push((child, entry.path()));
            } else {
                out.insert(child, fs::read(entry.path()).unwrap());
            }
        }
    }
    out
}

/// 置き換えの途中で止まった形（元の名前が無い）。バックアップ 2 つ（新しい方が最後に保存した版）と一時ファイル
fn write_orphan(sb: &Sandbox) {
    sb.write(".m.md.01.bak", b"m saved\n");
    sb.write(".m.md.02.bak", b"m older\n");
    sb.write(".m.md.01.tmp", b"m new\n");
    let now = std::time::SystemTime::now();
    set_mtime(sb, ".m.md.01.bak", now - std::time::Duration::from_secs(10));
    set_mtime(sb, ".m.md.02.bak", now - std::time::Duration::from_secs(60));
}

fn leftover_paths(files: &[crate::ipc::types::LeftoverFile]) -> Vec<&str> {
    let mut paths: Vec<&str> = files.iter().map(|f| f.path.0.as_str()).collect();
    paths.sort_unstable();
    paths
}

/// バックアップを戻す前の確認から移動までの間に同名のノートが作られた場合：作られたノートを上書きせず、
/// バックアップ・一時ファイルもそのまま残して知らせる
#[test]
fn restore_does_not_overwrite_note_created_after_check() {
    let sb = Sandbox::new();
    write_orphan(&sb);
    let before = snapshot(&sb);
    let vault = sb.open();
    let mut calls = 0;
    let restored = restore_orphan_backups_with(&vault, |from, to| {
        calls += 1;
        // 確認の後で、ほかのアプリが同じ名前のノートを作る
        fs::write(to, b"created by another app\n")?;
        move_no_replace(from, to)
    });
    assert_eq!(calls, 1);
    assert!(restored.is_empty());
    let mut expected = before.clone();
    expected.insert("m.md".into(), b"created by another app\n".to_vec());
    assert_eq!(snapshot(&sb), expected);
    // 次に開いても戻さず（元の名前がある）、バックアップ・一時ファイルは残ったファイルとして知らせる
    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    assert!(opened.restored.is_empty());
    assert_eq!(
        leftover_paths(&opened.leftovers),
        [".m.md.01.bak", ".m.md.01.tmp", ".m.md.02.bak"]
    );
    assert_eq!(snapshot(&sb), expected);
}

/// 移動先に権限が無いなどで移動に失敗した場合：何も変えずに、バックアップ・一時ファイルを残したファイルとして
/// 知らせる。原因が無くなれば、次に開いたときに戻す
#[test]
fn restore_leaves_everything_when_move_fails() {
    let sb = Sandbox::new();
    write_orphan(&sb);
    let before = snapshot(&sb);
    let vault = sb.open();
    // ERROR_ACCESS_DENIED
    let restored = restore_orphan_backups_with(&vault, |_, _| Err(io::Error::from_raw_os_error(5)));
    assert!(restored.is_empty());
    assert_eq!(snapshot(&sb), before);
    assert_eq!(
        leftover_paths(&find_leftovers(&vault)),
        [".m.md.01.bak", ".m.md.01.tmp", ".m.md.02.bak"]
    );
    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    assert_eq!(
        opened.restored,
        vec![RestoredNote {
            path: vp("m.md"),
            backup: vp(".m.md.01.bak"),
        }]
    );
    assert_eq!(sb.bytes("m.md"), b"m saved\n");
}

/// バックアップがほかのプロセスに排他で開かれていて移動できない場合（実際のロック）：何も変えずに残して知らせる。
/// ロックが外れれば、次に開いたときに戻す
#[cfg(windows)]
#[test]
fn restore_leaves_locked_backup() {
    let sb = Sandbox::new();
    write_orphan(&sb);
    let before = snapshot(&sb);
    // 共有なし（読み取り・書き込み・削除のどれも共有しない）で開く
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path(".m.md.01.bak"))
        .unwrap();
    let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    assert!(opened.restored.is_empty());
    assert!(!sb.exists("m.md"));
    assert_eq!(
        leftover_paths(&opened.leftovers),
        [".m.md.01.bak", ".m.md.01.tmp", ".m.md.02.bak"]
    );
    drop(lock);
    assert_eq!(snapshot(&sb), before);
    let again = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
    assert_eq!(
        again.restored,
        vec![RestoredNote {
            path: vp("m.md"),
            backup: vp(".m.md.01.bak"),
        }]
    );
    assert_eq!(sb.bytes("m.md"), b"m saved\n");
    assert_eq!(
        leftover_paths(&again.leftovers),
        [".m.md.01.tmp", ".m.md.02.bak"]
    );
}

// ───────────── バックアップの照合と削除を同じハンドルで ─────────────

/// フォルダの中の、残ったファイルの形の名前
fn leftover_names_in(sb: &Sandbox, rel_dir: &str) -> Vec<String> {
    sb.names(rel_dir)
        .into_iter()
        .filter(|n| parse_leftover_name(n).is_some())
        .collect()
}

/// 置き換え前から開かれていた外部の書き込みハンドルは、置き換え後にバックアップの実体を指す。
/// そのハンドルが開いている間はバックアップを排他的に開けないので、削除せずに残し、後から書いた内容も失わない
#[cfg(windows)]
#[test]
fn external_handle_writing_to_backup_is_not_lost() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let writer: std::cell::RefCell<Option<File>> = std::cell::RefCell::new(None);
    let mut hooks = Hooks {
        // 再確認の後、置き換えの前に外部が書き込み用に開く（既定の共有：読み取り・書き込み・削除）
        before_replace: Some(Box::new(|target: &Path, _, _| {
            let file = fs::OpenOptions::new().append(true).open(target).unwrap();
            *writer.borrow_mut() = Some(file);
        })),
        // 置き換えの後、照合の前に、そのハンドルで書き込む（バックアップの実体に書かれる）
        after_replace: Some(Box::new(|_, _| {
            writer
                .borrow_mut()
                .as_mut()
                .unwrap()
                .write_all(b"+mid")
                .unwrap();
        })),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    drop(hooks);
    let IpcError::SaveRecoveryFailed { leftovers, .. } = err else {
        panic!("saveRecoveryFailed ではない: {err:?}");
    };
    assert_eq!(leftovers.len(), 1, "{leftovers:?}");
    assert_eq!(
        parse_leftover_name(&leftovers[0].0).map(|(k, _)| k),
        Some(LeftoverKind::Bak)
    );
    // 自分の内容は保存済み。一時ファイルは残らない
    assert_eq!(sb.bytes("n.md"), b"mine");
    assert_eq!(leftover_names_in(&sb, ""), vec![leftovers[0].0.clone()]);
    // 保存の後もハンドルは書き続けられ、その内容はバックアップに残る（消していない）
    {
        let mut file = writer.borrow_mut().take().unwrap();
        file.write_all(b"+late").unwrap();
    }
    assert_eq!(sb.bytes(&leftovers[0].0), b"old+mid+late");
    // 次に開いたときに知らせる
    let found = find_leftovers(&vault);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, leftovers[0]);
    assert_eq!(found[0].original, Some(vp("n.md")));
}

/// 照合の単体：同じ内容なら同じハンドルで削除する。違う・無い・外部が書き込み用に開いている場合は消さない
#[cfg(windows)]
#[test]
fn check_backup_cases() {
    let sb = Sandbox::new();
    let checked = Fingerprint {
        modified: "0".into(),
        size: 3,
        sha256: sha256_hex(b"old"),
    };
    let bak = sb.path(".n.md.aa.bak");

    fs::write(&bak, b"old").unwrap();
    assert!(matches!(check_backup(&bak, &checked), BackupCheck::Removed));
    assert!(!bak.exists());

    fs::write(&bak, b"other").unwrap();
    assert!(matches!(
        check_backup(&bak, &checked),
        BackupCheck::Different
    ));
    assert_eq!(fs::read(&bak).unwrap(), b"other");

    fs::remove_file(&bak).unwrap();
    assert!(matches!(check_backup(&bak, &checked), BackupCheck::Missing));

    // 外部が書き込み用に開いている：内容が同じでも開けないので消さない
    fs::write(&bak, b"old").unwrap();
    let mut writer = fs::OpenOptions::new().append(true).open(&bak).unwrap();
    assert!(matches!(
        check_backup(&bak, &checked),
        BackupCheck::Unverified(_)
    ));
    writer.write_all(b"!").unwrap();
    drop(writer);
    assert_eq!(fs::read(&bak).unwrap(), b"old!");

    // 照合している間（ハンドルを持っている間）は外部が書き込み用に開けない
    fs::write(&bak, b"old").unwrap();
    let held = open_exclusive(&bak).unwrap();
    assert!(fs::OpenOptions::new().append(true).open(&bak).is_err());
    drop(held);
}

// ───────────── 足りなかった分岐 ─────────────

/// 外部の変更を見つけた後、競合コピーへの改名に失敗した（バックアップを共有なしでロック）：
/// バックアップを残して saveRecoveryFailed。自分の内容は保存済みで、競合コピーは作らない
#[cfg(windows)]
#[test]
fn conflict_copy_rename_fails_keeps_backup() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let target = sb.path("n.md");
    let mut held = None;
    let mut hooks = Hooks {
        before_replace: Some(Box::new(|_, _, _| fs::write(&target, b"external").unwrap())),
        before_conflict_copy: Some(Box::new(|bak: &Path| held = Some(lock(bak)))),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    drop(hooks);
    drop(held);
    let IpcError::SaveRecoveryFailed { leftovers, .. } = err else {
        panic!("saveRecoveryFailed ではない: {err:?}");
    };
    assert_eq!(leftovers.len(), 1);
    assert_eq!(sb.bytes(&leftovers[0].0), b"external");
    assert_eq!(sb.bytes("n.md"), b"mine");
    // 一時ファイルは無く、残ったのはバックアップだけ。競合コピーは無い
    assert_eq!(leftover_names_in(&sb, ""), vec![leftovers[0].0.clone()]);
    assert!(
        sb.names("").iter().all(|n| !n.contains("競合")),
        "{:?}",
        sb.names("")
    );
}

/// 復旧：元とバックアップの両方があり、元は確かめた内容のまま、バックアップも同じ内容：
/// 一時ファイルとバックアップを消して保存失敗（元のファイルは変わっていない）
#[test]
fn recover_both_exist_backup_same() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut hooks = Hooks {
        replace: Some(Box::new(|target: &Path, _, bak: &Path| {
            fs::copy(target, bak).unwrap();
            Err(io::Error::other("置き換えの失敗"))
        })),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    assert!(matches!(err, IpcError::SaveFailed { .. }), "{err:?}");
    assert_eq!(sb.bytes("n.md"), b"old");
    assert_eq!(sb.names(""), vec!["n.md".to_string()]);
}

/// 復旧：元とバックアップの両方があり、元は確かめた内容のまま、バックアップは別の内容：
/// 何も消さずに saveRecoveryFailed（一時ファイルとバックアップを leftovers で示す）
#[test]
fn recover_both_exist_backup_different() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let vault = sb.open();
    let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
    let mut hooks = Hooks {
        replace: Some(Box::new(|_, _, bak: &Path| {
            fs::write(bak, b"different").unwrap();
            Err(io::Error::other("置き換えの失敗"))
        })),
        ..Default::default()
    };
    let err = save_note_in(
        &vault,
        &save_args("n.md", "mine", false, Some(fp)),
        &mut hooks,
    )
    .unwrap_err();
    let IpcError::SaveRecoveryFailed { mut leftovers, .. } = err else {
        panic!("saveRecoveryFailed ではない: {err:?}");
    };
    assert_eq!(sb.bytes("n.md"), b"old");
    leftovers.sort_by_key(|p| is_tmp(&p.0));
    assert_eq!(leftovers.len(), 2);
    assert!(is_bak(&leftovers[0].0));
    assert!(
        leftovers[0].0.ends_with(".bak.tmp"),
        "新しい名前のバックアップ"
    );
    assert_eq!(sb.bytes(&leftovers[0].0), b"different");
    assert!(is_tmp(&leftovers[1].0));
    assert_eq!(sb.bytes(&leftovers[1].0), b"mine");
    let mut names = leftover_names_in(&sb, "");
    names.sort();
    let mut expected: Vec<String> = leftovers.iter().map(|p| p.0.clone()).collect();
    expected.sort();
    assert_eq!(names, expected);
}

/// 復旧：属性の取得に失敗して有無を判断できない（元・バックアップ・一時ファイルのそれぞれ）
#[test]
fn recover_presence_unknown() {
    for failing in ["target", "bak", "tmp"] {
        let sb = Sandbox::new();
        sb.write("n.md", b"old");
        let vault = sb.open();
        let fp = read_note_in(&vault, &vp("n.md")).unwrap().fingerprint;
        let names = std::cell::RefCell::new(None::<(PathBuf, PathBuf, PathBuf)>);
        let mut hooks = Hooks {
            // 元のファイルをバックアップ名にした後で失敗した状態
            replace: Some(Box::new(|target: &Path, tmp: &Path, bak: &Path| {
                fs::rename(target, bak).unwrap();
                *names.borrow_mut() =
                    Some((target.to_path_buf(), tmp.to_path_buf(), bak.to_path_buf()));
                Err(io::Error::from_raw_os_error(1177))
            })),
            metadata: Some(Box::new(|path: &Path| {
                let (target, tmp, bak) = names.borrow().clone().unwrap();
                let denied = match failing {
                    "target" => target,
                    "bak" => bak,
                    _ => tmp,
                };
                if path == denied {
                    Err(io::Error::from(io::ErrorKind::PermissionDenied))
                } else {
                    fs::symlink_metadata(path).map(|_| ())
                }
            })),
            ..Default::default()
        };
        let result = save_note_in(
            &vault,
            &save_args("n.md", "mine", false, Some(fp)),
            &mut hooks,
        );
        drop(hooks);
        if failing == "tmp" {
            // 一時ファイルの有無が分からなくても、元が無くバックアップがあるので戻せる
            assert!(
                matches!(result, Err(IpcError::SaveFailed { .. })),
                "{result:?}"
            );
            assert_eq!(sb.bytes("n.md"), b"old");
            assert!(leftover_names_in(&sb, "").is_empty());
        } else {
            // 元かバックアップの有無が分からない：何も消さない
            let Err(IpcError::SaveRecoveryFailed { mut leftovers, .. }) = result else {
                panic!("{failing}: saveRecoveryFailed ではない: {result:?}");
            };
            assert!(!sb.exists("n.md"));
            leftovers.sort_by_key(|p| is_tmp(&p.0));
            assert_eq!(leftovers.len(), 2, "{failing}");
            assert_eq!(sb.bytes(&leftovers[0].0), b"old");
            assert_eq!(sb.bytes(&leftovers[1].0), b"mine");
        }
    }
}

// ───────────── 長い名前 ─────────────

/// 一時ファイル名の長さの境界：元の名前が 229 単位までは切り詰めず、230 単位からは切り詰めて 255 に収める
/// （長い方のバックアップの名前 `.<名前>.<乱数 16 桁>.bak.tmp` で数える。O1）
#[test]
fn temp_names_fit_limit() {
    let token = random_token();
    let fits = format!("{}.md", "a".repeat(226)); // 229
    let (tmp, bak) = temp_names(&fits, &token);
    assert_eq!(utf16_len(&tmp), 251);
    assert_eq!(utf16_len(&bak), 255);
    assert_eq!(
        parse_leftover_name(&tmp),
        Some((LeftoverKind::Tmp, Some(fits.clone())))
    );
    assert_eq!(
        parse_leftover_name(&bak),
        Some((LeftoverKind::Bak, Some(fits.clone())))
    );

    for name in [
        format!("{}.md", "a".repeat(227)), // 230
        format!("{}.md", "a".repeat(252)), // 255
        format!("{}.md", "あ".repeat(252)),
        format!("x{}.md", "𠮷".repeat(125)),
    ] {
        let (tmp, bak) = temp_names(&name, &token);
        assert!(utf16_len(&tmp) <= 255, "{tmp}");
        assert!(utf16_len(&bak) <= 255, "{bak}");
        assert!(tmp.contains(TRUNCATED_MARK));
        // 切り詰めた名前からは元のノートを推定しないが、残ったファイルとしては分かる
        assert_eq!(parse_leftover_name(&tmp), Some((LeftoverKind::Tmp, None)));
        assert_eq!(parse_leftover_name(&bak), Some((LeftoverKind::Bak, None)));
    }
    // サロゲートペアの間では切らない
    assert_eq!(truncate_utf16("x𠮷𠮷", 2), "x");
    assert_eq!(truncate_utf16("x𠮷𠮷", 3), "x𠮷");
}

/// 上限ちょうどの長さ（ASCII・日本語・サロゲートペア）と境界の長さの名前で、作成・読み込み・保存・
/// 競合コピー・残ったファイルの通知までできる
#[cfg(windows)]
#[test]
fn long_names_round_trip() {
    for (label, name) in [
        ("ascii", format!("{}.md", "a".repeat(252))),
        ("japanese", format!("{}.md", "あ".repeat(252))),
        ("surrogate", format!("x{}.md", "𠮷".repeat(125))),
        ("boundary", format!("{}.md", "い".repeat(230))),
        ("boundary+1", format!("{}.md", "い".repeat(231))),
    ] {
        let sb = Sandbox::new();
        let vault = sb.open();
        assert!(utf16_len(&name) <= 255, "{label}");
        // 作成・読み込み
        assert_eq!(
            create_note_in(&vault, &vp(&name)).unwrap(),
            vp(&name),
            "{label}"
        );
        let note = read_note_in(&vault, &vp(&name)).unwrap();
        assert_eq!(note.text, "");
        // 保存
        let out = save_note_in(
            &vault,
            &save_args(&name, "本文\r\n", true, Some(note.fingerprint)),
            &mut NoHooks,
        )
        .unwrap();
        let SaveOutcome::Saved { fingerprint, .. } = out else {
            panic!("{label}: saved ではない: {out:?}");
        };
        assert_eq!(sb.bytes(&name), "\u{FEFF}本文\r\n".as_bytes());
        assert!(leftover_names_in(&sb, "").is_empty(), "{label}");

        // 置き換えの直前に外部で書き換えられた：競合コピーも 255 に収まる
        let target = sb.path(&name);
        let mut hooks = Hooks {
            before_replace: Some(Box::new(|_, _, _| fs::write(&target, b"external").unwrap())),
            ..Default::default()
        };
        let out = save_note_in(
            &vault,
            &save_args(&name, "mine", false, Some(fingerprint)),
            &mut hooks,
        )
        .unwrap();
        drop(hooks);
        let SaveOutcome::SavedWithConflictCopy {
            fingerprint,
            conflict_copy,
            ..
        } = out
        else {
            panic!("{label}: savedWithConflictCopy ではない: {out:?}");
        };
        assert!(utf16_len(&conflict_copy.0) <= 255, "{label}");
        assert!(conflict_copy.0.ends_with(").md"));
        assert!(conflict_copy.0.contains(" (競合 "));
        assert_eq!(sb.bytes(&conflict_copy.0), b"external");
        assert_eq!(sb.bytes(&name), b"mine");
        assert!(leftover_names_in(&sb, "").is_empty(), "{label}");

        // 復旧できない失敗：残ったファイルを通知できる（切り詰めた名前では元のノートを推定しない）
        let held = std::cell::RefCell::new(None);
        let mut hooks = Hooks {
            replace: Some(Box::new(|target: &Path, _, bak: &Path| {
                fs::rename(target, bak).unwrap();
                *held.borrow_mut() = Some(lock(bak));
                Err(io::Error::from_raw_os_error(1177))
            })),
            ..Default::default()
        };
        let err = save_note_in(
            &vault,
            &save_args(&name, "again", false, Some(fingerprint)),
            &mut hooks,
        )
        .unwrap_err();
        drop(hooks);
        drop(held.into_inner());
        let IpcError::SaveRecoveryFailed { leftovers, .. } = err else {
            panic!("{label}: saveRecoveryFailed ではない: {err:?}");
        };
        assert_eq!(leftovers.len(), 2, "{label}");
        let opened = crate::vault::open_vault_for_test(sb.dir().to_str().unwrap()).unwrap();
        let truncated = utf16_len(&name) > 229;
        // 元の名前を推定できれば、開くときにバックアップを元の名前に戻す（設計書 8.3。F1）
        if truncated {
            assert!(opened.restored.is_empty(), "{label}");
            assert_eq!(opened.leftovers.len(), 2, "{label}");
        } else {
            assert_eq!(opened.restored.len(), 1, "{label}");
            assert_eq!(opened.restored[0].path, vp(&name), "{label}");
            assert_eq!(sb.bytes(&name), b"mine", "{label}");
            assert_eq!(opened.leftovers.len(), 1, "{label}");
        }
        for found in &opened.leftovers {
            assert!(leftovers.contains(&found.path), "{label}");
            assert!(utf16_len(&found.path.0) <= 255, "{label}");
            let expected = if truncated { None } else { Some(vp(&name)) };
            assert_eq!(found.original, expected, "{label}");
        }
    }
}

// ───────────── 保存と作成日時（TS1。設計書 12.5、IPC 契約 1.7） ─────────────

fn creation_text(path: &Path) -> String {
    use std::os::windows::fs::MetadataExt;
    fs::metadata(path).unwrap().creation_time().to_string()
}

fn write_time_text(path: &Path) -> String {
    use std::os::windows::fs::MetadataExt;
    fs::metadata(path).unwrap().last_write_time().to_string()
}

/// `ReplaceFileW` の保存は作成日時を保ち、結果の `created` は実際の作成日時、指紋の `modified` は実際の更新日時
#[test]
fn save_keeps_creation_time_and_reports_actual_times() {
    let sb = Sandbox::new();
    sb.write("n.md", b"old");
    let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(978_307_200);
    {
        use std::os::windows::fs::FileTimesExt;
        let f = fs::OpenOptions::new()
            .write(true)
            .open(sb.path("n.md"))
            .unwrap();
        f.set_times(fs::FileTimes::new().set_created(old)).unwrap();
    }
    let before = creation_text(&sb.path("n.md"));
    let vault = sb.open();
    let note = read_note_in(&vault, &vp("n.md")).unwrap();
    let out = save_note_in(
        &vault,
        &save_args("n.md", "new", false, Some(note.fingerprint)),
        &mut NoHooks,
    )
    .unwrap();
    let SaveOutcome::Saved {
        fingerprint,
        created,
    } = out
    else {
        panic!("saved ではない: {out:?}");
    };
    assert_eq!(
        creation_text(&sb.path("n.md")),
        before,
        "保存で作成日時が変わった"
    );
    assert_eq!(created, Some(before));
    assert_eq!(fingerprint.modified, write_time_text(&sb.path("n.md")));
}

/// 別名で保存・作り直し（`expected: null`）の結果の `created` は、実際の作成日時（更新日時で代用しない）。
/// 消した直後に同じ名前で作り直す場合（NTFS のトンネリングで前の作成日時が戻ることがある）も同じ
#[test]
fn save_as_new_reports_actual_creation_time() {
    let sb = Sandbox::new();
    let vault = sb.open();
    let out = save_note_in(&vault, &save_args("new.md", "x", false, None), &mut NoHooks).unwrap();
    let SaveOutcome::Saved { created, .. } = out else {
        panic!("saved ではない: {out:?}");
    };
    assert_eq!(created, Some(creation_text(&sb.path("new.md"))));

    // 作成日時を古くしてから消し、すぐに作り直す
    let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(978_307_200);
    {
        use std::os::windows::fs::FileTimesExt;
        let f = fs::OpenOptions::new()
            .write(true)
            .open(sb.path("new.md"))
            .unwrap();
        f.set_times(fs::FileTimes::new().set_created(old)).unwrap();
    }
    fs::remove_file(sb.path("new.md")).unwrap();
    let out = save_note_in(&vault, &save_args("new.md", "y", false, None), &mut NoHooks).unwrap();
    let SaveOutcome::Saved {
        created,
        fingerprint,
    } = out
    else {
        panic!("saved ではない: {out:?}");
    };
    assert_eq!(created, Some(creation_text(&sb.path("new.md"))));
    assert_eq!(fingerprint.modified, write_time_text(&sb.path("new.md")));
}
