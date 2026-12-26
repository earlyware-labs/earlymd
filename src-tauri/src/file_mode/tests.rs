//! ファイルモードのテスト（実装計画 FM1 の完了条件 1・2・4〜10・12a・12b）

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::commands::*;
use super::dialog::Dialogs;
use super::*;
use crate::ipc::events::FileChangedPayload;
use crate::ipc::file_mode::*;
use crate::ipc::types::Fingerprint;
use crate::ipc::IpcError;

// ───────────── 準備 ─────────────

/// テスト用の一時フォルダ。テストが終われば（落ちても）消す
struct TempDir(PathBuf);

impl std::ops::Deref for TempDir {
    type Target = PathBuf;
    fn deref(&self) -> &PathBuf {
        &self.0
    }
}

impl AsRef<Path> for TempDir {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        // ジャンクション・シンボリックリンクは、たどらずにリンクだけを消す（std の remove_dir_all の規則）
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn temp_dir(tag: &str) -> TempDir {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or_default();
    let dir =
        std::env::temp_dir().join(format!("earlymd-fm1-{tag}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).expect("一時フォルダを作れる");
    // 実体のパス（8.3 形式の短い名前を解いたもの）
    TempDir(
        fs::canonicalize(&dir)
            .map(|p| PathBuf::from(check::display_of(&p).expect("表示できる")))
            .expect("正規化できる"),
    )
}

fn s(p: &Path) -> String {
    p.to_str().expect("UTF-8").to_string()
}

#[derive(Default)]
struct Calls {
    file_window: usize,
    main_window: usize,
    focus_file: usize,
    focus_main: usize,
    file_notified: usize,
    vault_notified: usize,
    membership: usize,
}

/// 呼ばれた操作を数える
#[derive(Default, Clone)]
struct MockShell {
    calls: Arc<Mutex<Calls>>,
    events: Arc<Mutex<Vec<FileChangedPayload>>>,
}

struct MockEmitter(Arc<Mutex<Vec<FileChangedPayload>>>);

impl Emitter for MockEmitter {
    fn file_changed(&self, payload: FileChangedPayload) {
        self.0.lock().expect("lock").push(payload);
    }
}

impl WindowShell for MockShell {
    fn ensure_file_window(&self, fm: &FileMode) {
        let mut c = self.calls.lock().expect("lock");
        if c.file_window == 0 {
            fm.window_created();
        }
        c.file_window += 1;
    }
    fn ensure_main_window(&self) {
        self.calls.lock().expect("lock").main_window += 1;
    }
    fn focus_file(&self) {
        self.calls.lock().expect("lock").focus_file += 1;
    }
    fn focus_main(&self) {
        self.calls.lock().expect("lock").focus_main += 1;
    }
    fn notify_file_requests(&self) {
        self.calls.lock().expect("lock").file_notified += 1;
    }
    fn notify_vault_requests(&self) {
        self.calls.lock().expect("lock").vault_notified += 1;
    }
    fn notify_membership(&self) {
        self.calls.lock().expect("lock").membership += 1;
    }
    fn emitter(&self) -> Arc<dyn Emitter> {
        Arc::new(MockEmitter(Arc::clone(&self.events)))
    }
}

impl MockShell {
    fn events(&self) -> Vec<FileChangedPayload> {
        self.events.lock().expect("lock").clone()
    }
}

/// 選ぶパスを決めておくダイアログ
struct MockDialogs {
    open: Option<Vec<String>>,
    save: Option<String>,
}

impl Dialogs for MockDialogs {
    fn pick_open(
        &self,
        _: Option<isize>,
        _: Option<&Path>,
    ) -> Result<Option<Vec<String>>, IpcError> {
        Ok(self.open.clone())
    }
    fn pick_save(
        &self,
        _: Option<isize>,
        _: Option<&Path>,
        _: &str,
    ) -> Result<Option<String>, IpcError> {
        Ok(self.save.clone())
    }
}

fn vault_at(dir: &Path, session: u64) -> Arc<Vault> {
    let mut v = Vault::open(&s(dir)).expect("Vault を開ける");
    v.set_session_for_test(session);
    Arc::new(v)
}

fn open_in_file_mode(fm: &FileMode, shell: &MockShell, path: &Path) -> FilePath {
    let (routed, problems) = fm.route(&[s(path)], None, shell);
    assert!(problems.is_empty(), "{problems:?}");
    match routed.as_slice() {
        [Routed::FileMode(p)] => p.clone(),
        other => panic!("ファイルモードにならない: {other:?}"),
    }
}

fn open_tabs(reqs: &FileWindowRequests) -> Vec<String> {
    reqs.requests
        .iter()
        .filter_map(|r| match r {
            FileWindowRequest::OpenTab { path, .. } => Some(path.0.clone()),
            _ => None,
        })
        .collect()
}

// ───────────── 1：パスの確かめ ─────────────

#[test]
fn openable_files_are_checked() {
    let dir = temp_dir("check");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    fs::write(dir.join("B.MD"), "x").expect("書ける");
    fs::write(dir.join("c.txt"), "x").expect("書ける");
    fs::create_dir_all(dir.join("folder.md")).expect("作れる");
    fs::create_dir_all(dir.join(".obsidian")).expect("作れる");
    fs::write(dir.join(".obsidian").join("x.md"), "x").expect("書ける");

    let ok = check::check_openable(&s(&dir.join("a.md"))).expect("開ける");
    assert_eq!(ok.display.0, s(&dir.join("a.md")));
    assert_eq!(ok.name, "a.md");
    assert!(
        check::check_openable(&s(&dir.join("B.MD"))).is_ok(),
        "大文字の拡張子も開ける"
    );
    use OpenProblemReason::*;
    assert_eq!(
        check::check_openable(&s(&dir.join("c.txt"))),
        Err(NotMarkdown)
    );
    assert_eq!(
        check::check_openable(&s(&dir.join("none.md"))),
        Err(NotFound)
    );
    assert_eq!(
        check::check_openable(&s(&dir.join("folder.md"))),
        Err(IsFolder)
    );
    assert_eq!(
        check::check_openable(&s(&dir.join(".obsidian").join("x.md"))),
        Err(ObsidianFolder)
    );
    assert_eq!(check::check_openable("relative.md"), Err(InvalidPath));
    assert_eq!(
        check::check_openable(r"\\.\PhysicalDrive0\a.md"),
        Err(InvalidPath)
    );
    assert_eq!(
        check::check_openable(r"\\?\GLOBALROOT\Device\a.md"),
        Err(InvalidPath)
    );
    assert_eq!(check::check_openable("C:\\a\0.md"), Err(InvalidPath));
    // \\?\C:\… は普通の形に直る
    let verbatim = format!(r"\\?\{}", s(&dir.join("a.md")));
    assert_eq!(
        check::check_openable(&verbatim).expect("開ける").display,
        ok.display
    );
    // 大文字・小文字の違う綴りは同じファイル（実体の綴りになる）
    let upper = s(&dir.join("A.MD"));
    assert_eq!(
        check::check_openable(&upper).expect("開ける").display.key(),
        ok.display.key()
    );
}

#[cfg(windows)]
#[test]
fn obsidian_via_junction_is_refused() {
    let dir = temp_dir("junction");
    fs::create_dir_all(dir.join(".obsidian")).expect("作れる");
    fs::write(dir.join(".obsidian").join("x.md"), "x").expect("書ける");
    let link = dir.join("plain");
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J", &s(&link), &s(&dir.join(".obsidian"))])
        .output()
        .expect("mklink");
    assert!(status.status.success(), "{status:?}");
    assert_eq!(
        check::check_openable(&s(&link.join("x.md"))),
        Err(OpenProblemReason::ObsidianFolder)
    );
}

// ───────────── 2：振り分け ─────────────

#[test]
fn launch_without_vault_opens_in_file_mode() {
    let dir = temp_dir("route-novault");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let path = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let reqs = fm.take_file_requests(None);
    assert_eq!(open_tabs(&reqs), vec![path.0.clone()]);
    assert_eq!(reqs.session, 1);
    let c = shell.calls.lock().expect("lock");
    assert!(c.file_window >= 1 && c.focus_file >= 1 && c.file_notified >= 1);
    assert_eq!(c.main_window, 0, "Vault のウィンドウを作らない");
}

#[test]
fn note_in_current_vault_goes_to_vault_window() {
    let dir = temp_dir("route-vault");
    fs::create_dir_all(dir.join("sub")).expect("作れる");
    fs::create_dir_all(dir.join(".hidden")).expect("作れる");
    fs::write(dir.join("sub").join("n.md"), "x").expect("書ける");
    fs::write(dir.join(".hidden").join("h.md"), "x").expect("書ける");
    let vault = vault_at(&dir, 7);
    let fm = FileMode::default();
    let shell = MockShell::default();
    let (routed, _) = fm.route(&[s(&dir.join("sub").join("n.md"))], Some(&vault), &shell);
    assert_eq!(routed, [Routed::Vault]);
    let reqs = fm.take_vault_requests();
    match reqs.as_slice() {
        [VaultWindowRequest::OpenNote {
            session,
            path,
            hand_over,
            ..
        }] => {
            assert_eq!(*session, 7);
            assert_eq!(path.0, "sub/n.md");
            assert!(!hand_over);
        }
        other => panic!("{other:?}"),
    }
    assert!(fm.take_file_requests(Some(&vault)).requests.is_empty());
    // `.` で始まるフォルダの中は Vault モードでは開けないのでファイルモード
    let (routed, _) = fm.route(
        &[s(&dir.join(".hidden").join("h.md"))],
        Some(&vault),
        &shell,
    );
    assert!(matches!(routed.as_slice(), [Routed::FileMode(_)]));
    // Vault を開いていなければ（最後の Vault の中でも）ファイルモード
    let fm2 = FileMode::default();
    let (routed, _) = fm2.route(&[s(&dir.join("sub").join("n.md"))], None, &shell);
    assert!(matches!(routed.as_slice(), [Routed::FileMode(_)]));
}

#[test]
fn already_open_file_is_brought_to_front() {
    let dir = temp_dir("route-again");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let first = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let _ = fm.take_file_requests(None);
    // 大文字・小文字の違う綴りで開き直しても登録は増えず、そのタブを前面にする頼みになる
    let again = open_in_file_mode(&fm, &shell, &dir.join("A.MD"));
    assert_eq!(again, first);
    assert_eq!(fm.lock().files.len(), 1);
    assert_eq!(
        open_tabs(&fm.take_file_requests(None)),
        vec![first.0.clone()]
    );
    // 開いた後に Vault を開いても、ファイルモードのタブが先（ファイルモード → Vault の順）
    let vault = vault_at(&dir, 1);
    let (routed, _) = fm.route(&[s(&dir.join("a.md"))], Some(&vault), &shell);
    assert_eq!(routed, [Routed::FileMode(first)]);
    assert!(fm.take_vault_requests().is_empty());
}

#[test]
fn problems_are_reported_per_path() {
    let dir = temp_dir("route-problems");
    fs::write(dir.join("ok.md"), "x").expect("書ける");
    fs::write(dir.join("x.txt"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let (routed, problems) = fm.route(
        &[
            s(&dir.join("ok.md")),
            s(&dir.join("x.txt")),
            s(&dir.join("none.md")),
        ],
        None,
        &shell,
    );
    assert_eq!(routed.len(), 1);
    assert_eq!(
        problems.iter().map(|p| p.reason).collect::<Vec<_>>(),
        [OpenProblemReason::NotMarkdown, OpenProblemReason::NotFound]
    );
    let text = shell::problems_message(&problems);
    assert!(text.contains(".md のファイルではありません") && text.contains("見つかりません"));
}

// ───────────── 4：登録と許す操作 ─────────────

#[test]
fn unregistered_paths_are_refused() {
    let dir = temp_dir("refuse");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    fs::write(dir.join("b.md"), "y").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let b = FilePath(s(&dir.join("b.md")));
    let not_opened = |r: Result<_, IpcError>| {
        matches!(
            r,
            Err(IpcError::InvalidPath {
                violation: crate::ipc::error::PathViolation::NotOpenedFile,
                ..
            })
        )
    };
    // 同じフォルダの別の .md も読めない・書けない
    assert!(not_opened(read_file_in(&fm, &b).map(|_| ())));
    let save = SaveFileArgs {
        path: b.clone(),
        text: "z".into(),
        bom: false,
        expected: None,
    };
    let emitter = shell.emitter();
    assert!(not_opened(save_file_in(&fm, &save, &*emitter).map(|_| ())));
    assert!(not_opened(
        save_file_attachment_in(&fm, &b, "p.png", b"x").map(|_| ())
    ));
    let link = FileLinkArgs {
        from: b.clone(),
        target: "a.md".into(),
    };
    assert!(not_opened(resolve_file_image_in(&fm, &link).map(|_| ())));
    assert!(not_opened(
        open_file_link_in(&fm, &link, None, &shell, &|_| Ok(())).map(|_| ())
    ));
    assert!(not_opened(fm.open_folder_as_vault(&b, &shell)));
    // 閉じた後は使えない
    assert!(read_file_in(&fm, &a).is_ok());
    fm.unregister(&a);
    assert!(not_opened(read_file_in(&fm, &a).map(|_| ())));
    // ウィンドウを閉じると全部消える
    let a2 = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    fm.file_window_destroyed();
    assert!(not_opened(read_file_in(&fm, &a2).map(|_| ())));
}

// ───────────── 5：読み書き ─────────────

#[test]
fn read_and_save_follow_vault_rules() {
    let dir = temp_dir("rw");
    fs::write(dir.join("crlf.md"), b"\xEF\xBB\xBFa\r\nb\nc").expect("書ける");
    fs::write(dir.join("sjis.md"), b"\x82\xa0\x82\xa2").expect("書ける");
    fs::write(dir.join("cr.md"), b"a\rb").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let emitter = shell.emitter();
    let crlf = open_in_file_mode(&fm, &shell, &dir.join("crlf.md"));
    let note = read_file_in(&fm, &crlf).expect("読める");
    assert!(note.bom);
    assert_eq!(note.text, "a\r\nb\nc");
    assert_eq!((note.eol.crlf, note.eol.lf), (1, 1));
    assert!(note.read_only.is_none());
    let sjis = open_in_file_mode(&fm, &shell, &dir.join("sjis.md"));
    assert_eq!(
        read_file_in(&fm, &sjis).expect("読める").read_only,
        Some(crate::ipc::types::ReadOnlyReason::InvalidUtf8)
    );
    let cr = open_in_file_mode(&fm, &shell, &dir.join("cr.md"));
    assert_eq!(
        read_file_in(&fm, &cr).expect("読める").read_only,
        Some(crate::ipc::types::ReadOnlyReason::LoneCr)
    );
    // 保存：BOM と編集箇所以外を保つ（本文は画面が作ったとおりに書く）
    let saved = save_file_in(
        &fm,
        &SaveFileArgs {
            path: crlf.clone(),
            text: "a\r\nB\nc".into(),
            bom: true,
            expected: Some(note.fingerprint.clone()),
        },
        &*emitter,
    )
    .expect("保存できる");
    let SaveFileOutcome::Saved { fingerprint, .. } = saved else {
        panic!("{saved:?}");
    };
    assert_eq!(
        fs::read(dir.join("crlf.md")).expect("読める"),
        b"\xEF\xBB\xBFa\r\nB\nc"
    );
    // 一時ファイル・バックアップは残らない
    let names: Vec<String> = fs::read_dir(&dir)
        .expect("読める")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(names.iter().all(|n| !n.ends_with(".tmp")), "{names:?}");
    // 古い指紋で保存すると競合、消えていれば missing
    let conflict = save_file_in(
        &fm,
        &SaveFileArgs {
            path: crlf.clone(),
            text: "x".into(),
            bom: false,
            expected: Some(note.fingerprint.clone()),
        },
        &*emitter,
    )
    .expect("戻る");
    assert_eq!(
        conflict,
        SaveFileOutcome::Conflict {
            disk: fingerprint.clone()
        }
    );
    fs::remove_file(dir.join("crlf.md")).expect("消せる");
    let missing = save_file_in(
        &fm,
        &SaveFileArgs {
            path: crlf.clone(),
            text: "x".into(),
            bom: false,
            expected: Some(fingerprint),
        },
        &*emitter,
    )
    .expect("戻る");
    assert_eq!(missing, SaveFileOutcome::Missing);
    // 元の場所に作り直す（expected: null）
    let recreated = save_file_in(
        &fm,
        &SaveFileArgs {
            path: crlf.clone(),
            text: "new".into(),
            bom: false,
            expected: None,
        },
        &*emitter,
    )
    .expect("作り直せる");
    assert!(matches!(recreated, SaveFileOutcome::Saved { .. }));
    assert_eq!(
        fs::read_to_string(dir.join("crlf.md")).expect("読める"),
        "new"
    );
}

#[test]
fn leftovers_are_only_for_the_opened_file() {
    let dir = temp_dir("leftovers");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    fs::write(dir.join(".a.md.0123456789abcdef.tmp"), "t").expect("書ける");
    fs::write(dir.join(".a.md.0123456789abcdef.bak.tmp"), "b").expect("書ける");
    fs::write(dir.join(".other.md.0123456789abcdef.tmp"), "o").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let note = read_file_in(&fm, &a).expect("読める");
    let mut names: Vec<String> = note.leftovers.iter().map(|l| l.path.0.clone()).collect();
    names.sort();
    assert_eq!(
        names,
        [
            ".a.md.0123456789abcdef.bak.tmp",
            ".a.md.0123456789abcdef.tmp"
        ]
    );
}

// ───────────── 7a：無くなったファイルの復旧 ─────────────

#[test]
fn missing_file_is_restored_from_backup() {
    let dir = temp_dir("restore");
    fs::write(dir.join(".n.md.0123456789abcdef.bak.tmp"), "last saved").expect("書ける");
    fs::write(dir.join(".n.md.fedcba9876543210.tmp"), "half").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let path = open_in_file_mode(&fm, &shell, &dir.join("n.md"));
    assert_eq!(
        fs::read_to_string(dir.join("n.md")).expect("戻った"),
        "last saved"
    );
    let note = read_file_in(&fm, &path).expect("読める");
    assert_eq!(
        note.restored_from.as_deref(),
        Some(".n.md.0123456789abcdef.bak.tmp")
    );
    assert_eq!(note.leftovers.len(), 1, "一時ファイルは残して知らせる");
    // 2 回目の読み込みでは知らせない
    assert!(read_file_in(&fm, &path)
        .expect("読める")
        .restored_from
        .is_none());
}

#[test]
fn ambiguous_or_failed_restore_does_not_overwrite() {
    let dir = temp_dir("restore-fail");
    let a = dir.join(".m.md.0123456789abcdef.bak.tmp");
    let b = dir.join(".m.md.1123456789abcdef.bak.tmp");
    fs::write(&a, "a").expect("書ける");
    fs::write(&b, "b").expect("書ける");
    let t = std::time::SystemTime::now();
    for p in [&a, &b] {
        fs::File::options()
            .write(true)
            .open(p)
            .and_then(|f| f.set_modified(t))
            .expect("日時を揃えられる");
    }
    // いちばん新しいものが決まらない：戻さない
    assert_eq!(
        restore::restore_missing(&s(&dir.join("m.md"))),
        restore::Restore::Failed
    );
    assert!(!dir.join("m.md").exists());
    let fm = FileMode::default();
    let shell = MockShell::default();
    let (_, problems) = fm.route(&[s(&dir.join("m.md"))], None, &shell);
    assert_eq!(problems[0].reason, OpenProblemReason::BackupNotRestored);
    // 移す間に同じ名前が作られた：上書きしない（移動の失敗として扱う）
    let dir2 = temp_dir("restore-race");
    fs::write(dir2.join(".r.md.0123456789abcdef.bak.tmp"), "bak").expect("書ける");
    let r = restore::restore_missing_with(&s(&dir2.join("r.md")), |from, to| {
        fs::write(to, "created meanwhile")?;
        crate::fs_ops::move_no_replace(from, to)
    });
    assert_eq!(r, restore::Restore::Failed);
    assert_eq!(
        fs::read_to_string(dir2.join("r.md")).expect("読める"),
        "created meanwhile"
    );
    assert!(dir2.join(".r.md.0123456789abcdef.bak.tmp").exists());
}

// ───────────── 6：添付 ─────────────

#[test]
fn attachments_are_images_saved_next_to_the_file() {
    let dir = temp_dir("attach");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let saved = save_file_attachment_in(&fm, &a, "Pasted image 20261201120000.png", b"png")
        .expect("保存できる");
    assert_eq!(saved.name, "Pasted image 20261201120000.png");
    assert_eq!(fs::read(dir.join(&saved.name)).expect("ある"), b"png");
    // 同名は連番（上書きしない）
    let again = save_file_attachment_in(&fm, &a, "Pasted image 20261201120000.png", b"png2")
        .expect("保存できる");
    assert_eq!(again.name, "Pasted image 20261201120000 1.png");
    // 画像以外・拡張子なし・6.4 の名前は作らない
    for bad in ["note.md", "doc.pdf", "run.exe", "noext", "desktop.ini"] {
        assert!(
            matches!(
                save_file_attachment_in(&fm, &a, bad, b"x"),
                Err(IpcError::InvalidPath { .. })
            ),
            "{bad}"
        );
        assert!(!dir.join(bad).exists(), "{bad}");
    }
    // attachments フォルダ（Vault の設定）は使わない
    assert!(!dir.join("attachments").exists());
}

// ───────────── 7：リンクと画像 ─────────────

#[test]
fn links_resolve_relative_to_the_file() {
    let dir = temp_dir("links");
    fs::create_dir_all(dir.join("doc").join("sub")).expect("作れる");
    fs::create_dir_all(dir.join("other")).expect("作れる");
    fs::write(dir.join("doc").join("a.md"), "x").expect("書ける");
    fs::write(dir.join("doc").join("sub").join("b.md"), "x").expect("書ける");
    fs::write(dir.join("other").join("c.md"), "x").expect("書ける");
    fs::write(dir.join("doc").join("資料 1.md"), "x").expect("書ける");
    fs::write(dir.join("doc").join("report.pdf"), "pdf").expect("書ける");
    fs::write(dir.join("doc").join("both.pdf"), "pdf").expect("書ける");
    fs::write(dir.join("doc").join("both.pdf.md"), "note").expect("書ける");
    fs::write(dir.join("doc").join("run.exe"), "exe").expect("書ける");
    fs::write(dir.join("doc").join("noext"), "x").expect("書ける");
    fs::write(dir.join("other").join("up.pdf"), "pdf").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("doc").join("a.md"));
    let _ = fm.take_file_requests(None);
    let opened: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    let rec = Arc::clone(&opened);
    let open = move |p: &Path| {
        rec.lock().expect("lock").push(p.to_path_buf());
        Ok(())
    };
    let link = |t: &str| {
        open_file_link_in(
            &fm,
            &FileLinkArgs {
                from: a.clone(),
                target: t.into(),
            },
            None,
            &shell,
            &open,
        )
        .expect("戻る")
    };
    // 相対パス・`.md` を補う・`..`・URL デコード・見出し
    let opened_in = |o: FileLinkOutcome| match o {
        FileLinkOutcome::OpenedInFileMode { path, heading } => (path.0, heading),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        opened_in(link("sub/b.md")).0,
        s(&dir.join("doc").join("sub").join("b.md"))
    );
    assert_eq!(
        opened_in(link("./sub/b")).0,
        s(&dir.join("doc").join("sub").join("b.md"))
    );
    assert_eq!(
        opened_in(link("../other/c.md")).0,
        s(&dir.join("other").join("c.md"))
    );
    assert_eq!(
        opened_in(link("%E8%B3%87%E6%96%99%201.md")).0,
        s(&dir.join("doc").join("資料 1.md"))
    );
    assert_eq!(
        opened_in(link("sub/b.md#見出し")).1.as_deref(),
        Some("見出し")
    );
    // .pdf.md と .pdf が共存すればノート
    assert_eq!(
        opened_in(link("both.pdf")).0,
        s(&dir.join("doc").join("both.pdf.md"))
    );
    assert_eq!(link("none.md"), FileLinkOutcome::NotFound);
    // 絶対パス・UNC・スキームは解決しない
    for t in [
        r"C:\x.md",
        "/x.md",
        r"\x.md",
        r"\\server\share\x.md",
        "file:///C:/x.md",
        "//server/x.md",
    ] {
        assert_eq!(
            link(t),
            FileLinkOutcome::Unsupported {
                reason: LinkUnsupportedReason::Absolute
            },
            "{t}"
        );
    }
    // 添付：許可リストは既定のアプリ、それ以外は開かない、範囲の外は開かない
    assert_eq!(link("report.pdf"), FileLinkOutcome::AttachmentOpened);
    assert_eq!(link("report%2Epdf"), FileLinkOutcome::AttachmentOpened);
    assert_eq!(
        link("run.exe"),
        FileLinkOutcome::AttachmentUnsupportedType {
            extension: "exe".into()
        }
    );
    assert_eq!(
        link("noext"),
        FileLinkOutcome::AttachmentUnsupportedType {
            extension: "".into()
        }
    );
    assert_eq!(
        link("../other/up.pdf"),
        FileLinkOutcome::Unsupported {
            reason: LinkUnsupportedReason::Outside
        }
    );
    assert_eq!(
        opened.lock().expect("lock").len(),
        2,
        "許可リストの 2 回だけ開いた"
    );
    // 開いた添付は登録しない
    assert!(fm
        .get(&FilePath(s(&dir.join("doc").join("report.pdf"))))
        .is_none());
    // エクスプローラーで場所を開く：範囲の中だけ
    let revealed: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    let r2 = Arc::clone(&revealed);
    let reveal = move |p: &Path| {
        r2.lock().expect("lock").push(p.to_path_buf());
        Ok(())
    };
    let args = |t: &str| FileLinkArgs {
        from: a.clone(),
        target: t.into(),
    };
    assert!(reveal_file_attachment_in(&fm, &args("run.exe"), &reveal).is_ok());
    assert!(reveal_file_attachment_in(&fm, &args("../other/up.pdf"), &reveal).is_err());
    assert_eq!(revealed.lock().expect("lock").len(), 1);
}

#[test]
fn link_into_current_vault_goes_to_vault_window() {
    let dir = temp_dir("link-vault");
    fs::create_dir_all(dir.join("vault")).expect("作れる");
    fs::create_dir_all(dir.join("outside")).expect("作れる");
    fs::write(dir.join("outside").join("a.md"), "x").expect("書ける");
    fs::write(dir.join("vault").join("n.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("outside").join("a.md"));
    let vault = vault_at(&dir.join("vault"), 3);
    let out = open_file_link_in(
        &fm,
        &FileLinkArgs {
            from: a,
            target: "../vault/n.md#h".into(),
        },
        Some(&vault),
        &shell,
        &|_| Ok(()),
    )
    .expect("戻る");
    assert_eq!(out, FileLinkOutcome::OpenedInVault);
    match fm.take_vault_requests().as_slice() {
        [VaultWindowRequest::OpenNote { path, heading, .. }] => {
            assert_eq!(path.0, "n.md");
            assert_eq!(heading.as_deref(), Some("h"));
        }
        other => panic!("{other:?}"),
    }
    assert!(fm
        .get(&FilePath(s(&dir.join("vault").join("n.md"))))
        .is_none());
}

#[test]
fn images_resolve_only_inside_the_folder() {
    let dir = temp_dir("images");
    fs::create_dir_all(dir.join("doc").join("img")).expect("作れる");
    fs::write(dir.join("doc").join("a.md"), "x").expect("書ける");
    fs::write(dir.join("doc").join("img").join("p.png"), "png").expect("書ける");
    fs::write(dir.join("doc").join("q.png"), "png").expect("書ける");
    fs::write(dir.join("up.png"), "png").expect("書ける");
    fs::write(dir.join("doc").join("t.txt"), "t").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("doc").join("a.md"));
    let img = |t: &str| {
        resolve_file_image_in(
            &fm,
            &FileLinkArgs {
                from: a.clone(),
                target: t.into(),
            },
        )
        .expect("戻る")
    };
    assert_eq!(
        img("img/p.png"),
        FileImageResolution::Found {
            path: FilePath(s(&dir.join("doc").join("img").join("p.png")))
        }
    );
    assert!(matches!(img("q.png"), FileImageResolution::Found { .. }));
    assert_eq!(img("../up.png"), FileImageResolution::Outside);
    assert_eq!(img("t.txt"), FileImageResolution::Outside);
    assert_eq!(img("none.png"), FileImageResolution::NotFound);
    assert_eq!(
        img("https://example.com/a.png"),
        FileImageResolution::Outside
    );
    // asset：範囲の中の画像だけ
    assert!(fm
        .asset_path(&dir.join("doc").join("img").join("p.png"))
        .is_some());
    assert!(fm.asset_path(&dir.join("up.png")).is_none());
    assert!(fm
        .asset_path(&dir.join("doc").join("..").join("up.png"))
        .is_none());
    let get = |p: &Path| {
        crate::asset::respond_file(
            &fm,
            &tauri::http::Method::GET,
            &format!("/{}", s(p).replace('\\', "%5C").replace(':', "%3A")),
        )
        .status()
    };
    assert_eq!(
        get(&dir.join("doc").join("q.png")),
        tauri::http::StatusCode::OK
    );
    assert_eq!(get(&dir.join("up.png")), tauri::http::StatusCode::FORBIDDEN);
    assert_eq!(
        get(&dir.join("doc").join("t.txt")),
        tauri::http::StatusCode::FORBIDDEN
    );
    fm.unregister(&a);
    assert_eq!(
        get(&dir.join("doc").join("q.png")),
        tauri::http::StatusCode::FORBIDDEN
    );
}

#[cfg(windows)]
#[test]
fn reparse_points_below_the_folder_are_not_followed() {
    let dir = temp_dir("reparse");
    fs::create_dir_all(dir.join("doc")).expect("作れる");
    fs::create_dir_all(dir.join("elsewhere")).expect("作れる");
    fs::write(dir.join("doc").join("a.md"), "x").expect("書ける");
    fs::write(dir.join("elsewhere").join("p.png"), "png").expect("書ける");
    fs::write(dir.join("elsewhere").join("c.md"), "x").expect("書ける");
    fs::write(dir.join("elsewhere").join("d.pdf"), "x").expect("書ける");
    let junction = dir.join("doc").join("j");
    let out = std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &s(&junction),
            &s(&dir.join("elsewhere")),
        ])
        .output()
        .expect("mklink");
    assert!(out.status.success(), "{out:?}");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("doc").join("a.md"));
    let args = |t: &str| FileLinkArgs {
        from: a.clone(),
        target: t.into(),
    };
    assert_eq!(
        resolve_file_image_in(&fm, &args("j/p.png")).expect("戻る"),
        FileImageResolution::Outside
    );
    let reparse = FileLinkOutcome::Unsupported {
        reason: LinkUnsupportedReason::ReparsePoint,
    };
    assert_eq!(
        open_file_link_in(&fm, &args("j/c.md"), None, &shell, &|_| Ok(())).expect("戻る"),
        reparse
    );
    assert_eq!(
        open_file_link_in(&fm, &args("j/d.pdf"), None, &shell, &|_| Ok(())).expect("戻る"),
        reparse
    );
    assert!(fm.asset_path(&junction.join("p.png")).is_none());
    // UNC を指すジャンクションは作れないので、存在しない共有を指すシンボリックリンク（作れる環境だけ）で、
    // たどらずにすぐ断ることを確かめる（たどれば応答の無い共有を待って時間がかかる）
    let unc_link = dir.join("doc").join("u");
    let made = std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/D",
            &s(&unc_link),
            r"\\earlymd-no-such-host.invalid\share",
        ])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if made {
        let started = std::time::Instant::now();
        assert_eq!(
            resolve_file_image_in(&fm, &args("u/p.png")).expect("戻る"),
            FileImageResolution::Outside
        );
        assert_eq!(
            open_file_link_in(&fm, &args("u/x.md"), None, &shell, &|_| Ok(())).expect("戻る"),
            reparse
        );
        assert!(
            started.elapsed() < Duration::from_millis(500),
            "{:?}",
            started.elapsed()
        );
    } else {
        eprintln!(
            "シンボリックリンクを作れないので UNC の場合を飛ばした（開発者モードか権限が要る）"
        );
    }
}

// ───────────── 9：監視 ─────────────

fn wait_events(shell: &MockShell, n: usize) -> Vec<FileChangedPayload> {
    for _ in 0..60 {
        let e = shell.events();
        if e.len() >= n {
            return e;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    shell.events()
}

#[test]
fn watcher_reports_external_changes_of_opened_files_only() {
    let dir = temp_dir("watch");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    fs::write(dir.join("other.md"), "o").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let note = read_file_in(&fm, &a).expect("読める");
    // 自分の保存は届かない
    let emitter = shell.emitter();
    save_file_in(
        &fm,
        &SaveFileArgs {
            path: a.clone(),
            text: "mine".into(),
            bom: false,
            expected: Some(note.fingerprint),
        },
        &*emitter,
    )
    .expect("保存できる");
    // 同じフォルダのほかのファイルの変更では何も届かない
    fs::write(dir.join("other.md"), "changed").expect("書ける");
    std::thread::sleep(Duration::from_millis(800));
    assert!(shell.events().is_empty(), "{:?}", shell.events());
    // 外部の書き換え → modified
    fs::write(dir.join("a.md"), "external").expect("書ける");
    let events = wait_events(&shell, 1);
    match events.last().map(|e| e.changes.as_slice()) {
        Some([crate::ipc::events::FileChange::Modified { path, fingerprint }]) => {
            assert_eq!(path, &a);
            assert_eq!(fingerprint.size, 8);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(events[0].session, 1);
    // 削除 → removed、同じ名前で戻る → modified
    fs::remove_file(dir.join("a.md")).expect("消せる");
    let events = wait_events(&shell, 2);
    assert!(matches!(
        events.last().map(|e| e.changes.as_slice()),
        Some([crate::ipc::events::FileChange::Removed { .. }])
    ));
    fs::write(dir.join("a.md"), "back").expect("書ける");
    let events = wait_events(&shell, 3);
    assert!(matches!(
        events.last().map(|e| e.changes.as_slice()),
        Some([crate::ipc::events::FileChange::Modified { .. }])
    ));
    // ウィンドウを閉じると監視が止まる
    fm.file_window_destroyed();
    let before = shell.events().len();
    fs::write(dir.join("a.md"), "after close").expect("書ける");
    std::thread::sleep(Duration::from_millis(800));
    assert_eq!(shell.events().len(), before);
}

#[test]
fn overflow_rechecks_registered_files() {
    let dir = temp_dir("overflow");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    read_file_in(&fm, &a).expect("読める");
    // 監視を通さずに書き換え、あふれ（全部調べ直す）を差し込む
    let key = check::path_key(
        &fm.lock()
            .files
            .values()
            .next()
            .expect("ある")
            .scope
            .info()
            .root,
    );
    fm.set_known(
        &a,
        Some(Fingerprint {
            modified: "0".into(),
            size: 0,
            sha256: String::new(),
        }),
    );
    let emitter = shell.emitter();
    fm.folder_changed(&key, None, &*emitter);
    assert!(matches!(
        shell.events().last().map(|e| e.changes.as_slice()),
        Some([crate::ipc::events::FileChange::Modified { .. }])
    ));
}

// ───────────── 10・10a：Vault のウィンドウとの頼み ─────────────

#[test]
fn hand_over_keeps_registration_until_opened() {
    let dir = temp_dir("handover");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let _ = fm.take_file_requests(None);
    let vault = vault_at(&dir, 5);
    assert_eq!(
        fm.take_file_requests(Some(&vault)).in_vault,
        vec![a.clone()]
    );
    // Vault のウィンドウからは、ファイルモードのタブが持つノートを開かない
    assert!(fm.focus_if_open(
        &vault,
        &crate::ipc::types::VaultPath("a.md".into()),
        false,
        &shell
    ));
    let id = fm.hand_over(&a, Some(&vault), &shell).expect("頼める");
    // 引き継ぎ中は登録が残り、持ち主の確かめはこのノートを通す
    assert!(fm.get(&a).is_some());
    assert!(!fm.focus_if_open(
        &vault,
        &crate::ipc::types::VaultPath("a.md".into()),
        true,
        &shell
    ));
    match fm.take_vault_requests().as_slice() {
        [VaultWindowRequest::OpenNote {
            id: got, hand_over, ..
        }] => {
            assert_eq!(*got, id);
            assert!(hand_over);
        }
        other => panic!("{other:?}"),
    }
    fm.report(id, WindowRequestOutcome::Opened, Some(&vault), &shell);
    match fm.take_file_requests(Some(&vault)).requests.as_slice() {
        [FileWindowRequest::HandOverFinished {
            id: got, outcome, ..
        }] => {
            assert_eq!(*got, id);
            assert_eq!(*outcome, WindowRequestOutcome::Opened);
        }
        other => panic!("{other:?}"),
    }
    // 失敗・Vault のウィンドウを閉じた場合も結果が届く
    let id2 = fm.hand_over(&a, Some(&vault), &shell).expect("頼める");
    fm.main_window_destroyed(&shell);
    assert!(matches!(
        fm.take_file_requests(None).requests.as_slice(),
        [FileWindowRequest::HandOverFinished {
            outcome: WindowRequestOutcome::Failed,
            id,
            ..
        }] if *id == id2
    ));
    // Vault の外のファイルは引き継げない
    let other = temp_dir("handover-out");
    fs::write(other.join("o.md"), "x").expect("書ける");
    let o = open_in_file_mode(&fm, &shell, &other.join("o.md"));
    assert!(fm.hand_over(&o, Some(&vault), &shell).is_err());
}

#[test]
fn open_folder_as_vault_starts_hand_over_only_when_opened() {
    let dir = temp_dir("open-folder");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let _ = fm.take_file_requests(None);
    fm.open_folder_as_vault(&a, &shell).expect("頼める");
    assert_eq!(shell.calls.lock().expect("lock").main_window, 1);
    let id = match fm.take_vault_requests().as_slice() {
        [VaultWindowRequest::OpenVault { id, path }] => {
            assert_eq!(path, &s(&dir));
            *id
        }
        other => panic!("{other:?}"),
    };
    // キャンセル：何も積まれない（後で同じフォルダを開いても起きない）
    fm.report(id, WindowRequestOutcome::Cancelled, None, &shell);
    let vault = vault_at(&dir, 1);
    fm.report(id, WindowRequestOutcome::Opened, Some(&vault), &shell);
    assert!(fm.take_file_requests(Some(&vault)).requests.is_empty());
    // 開けた：引き継ぎを始める頼み
    fm.open_folder_as_vault(&a, &shell).expect("頼める");
    let id = match fm.take_vault_requests().as_slice() {
        [VaultWindowRequest::OpenVault { id, .. }] => *id,
        other => panic!("{other:?}"),
    };
    fm.report(id, WindowRequestOutcome::Opened, Some(&vault), &shell);
    assert!(matches!(
        fm.take_file_requests(Some(&vault)).requests.as_slice(),
        [FileWindowRequest::StartHandOver { path }] if *path == a
    ));
}

// ───────────── 12a：ファイルを開く・新規作成 ─────────────

#[test]
fn pick_files_routes_each_choice() {
    let dir = temp_dir("pick");
    fs::create_dir_all(dir.join("vault")).expect("作れる");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    fs::write(dir.join("vault").join("n.md"), "x").expect("書ける");
    fs::write(dir.join("t.txt"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let vault = vault_at(&dir.join("vault"), 2);
    let dialogs = MockDialogs {
        open: Some(vec![
            s(&dir.join("a.md")),
            s(&dir.join("vault").join("n.md")),
            s(&dir.join("t.txt")),
        ]),
        save: None,
    };
    let out = pick_files_to_open_in(
        &fm,
        &PickFromArgs { from: None },
        Some(&vault),
        &dialogs,
        None,
        &shell,
    )
    .expect("戻る");
    match out {
        PickFilesOutcome::Done { problems } => {
            assert_eq!(problems.len(), 1);
            assert_eq!(problems[0].reason, OpenProblemReason::NotMarkdown);
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(
        open_tabs(&fm.take_file_requests(Some(&vault))),
        [s(&dir.join("a.md"))]
    );
    assert_eq!(fm.take_vault_requests().len(), 1);
    let cancel = MockDialogs {
        open: None,
        save: None,
    };
    assert_eq!(
        pick_files_to_open_in(
            &fm,
            &PickFromArgs { from: None },
            None,
            &cancel,
            None,
            &shell
        )
        .expect("戻る"),
        PickFilesOutcome::Cancelled
    );
}

#[test]
fn create_new_file_rules() {
    let dir = temp_dir("create");
    fs::create_dir_all(dir.join("vault")).expect("作れる");
    fs::write(dir.join("exists.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let make = |chosen: &Path, vault: Option<&Arc<Vault>>| {
        create_new_file_in(
            &fm,
            &PickFromArgs { from: None },
            vault,
            &MockDialogs {
                open: None,
                save: Some(s(chosen)),
            },
            None,
            &shell,
        )
    };
    // 0 バイトのファイルを作ってファイルモードで開く。拡張子が無ければ .md を付ける
    let out = make(&dir.join("new"), None).expect("作れる");
    assert_eq!(
        out,
        CreateNewFileOutcome::OpenedInFileMode {
            path: FilePath(s(&dir.join("new.md")))
        }
    );
    assert_eq!(fs::read(dir.join("new.md")).expect("ある"), b"");
    assert!(fm.get(&FilePath(s(&dir.join("new.md")))).is_some());
    // 既にあれば作らない
    assert!(matches!(
        make(&dir.join("exists.md"), None),
        Err(IpcError::AlreadyExists { .. })
    ));
    assert_eq!(
        fs::read_to_string(dir.join("exists.md")).expect("ある"),
        "x"
    );
    // 6.4 の名前・.obsidian は断る
    assert!(make(&dir.join(" space.md"), None).is_err());
    fs::create_dir_all(dir.join(".obsidian")).expect("作れる");
    assert!(make(&dir.join(".obsidian").join("x.md"), None).is_err());
    // 外部で削除されたファイルのタブが持つパスは作らない
    fs::write(dir.join("gone.md"), "kept in tab").expect("書ける");
    let gone = open_in_file_mode(&fm, &shell, &dir.join("gone.md"));
    fs::remove_file(dir.join("gone.md")).expect("消せる");
    let _ = fm.take_file_requests(None);
    assert_eq!(
        make(&dir.join("gone.md"), None).expect("戻る"),
        CreateNewFileOutcome::AlreadyOpen
    );
    assert!(!dir.join("gone.md").exists());
    assert_eq!(
        open_tabs(&fm.take_file_requests(None)),
        vec![gone.0.clone()]
    );
    // 今の Vault の中なら作らず、Vault のウィンドウに作成を頼む
    let vault = vault_at(&dir.join("vault"), 9);
    assert_eq!(
        make(&dir.join("vault").join("v.md"), Some(&vault)).expect("戻る"),
        CreateNewFileOutcome::DelegatedToVault
    );
    assert!(!dir.join("vault").join("v.md").exists());
    match fm.take_vault_requests().as_slice() {
        [VaultWindowRequest::CreateNote { session, path, .. }] => {
            assert_eq!(*session, 9);
            assert_eq!(path.0, "v.md");
        }
        other => panic!("{other:?}"),
    }
    // キャンセル
    let cancel = create_new_file_in(
        &fm,
        &PickFromArgs { from: None },
        None,
        &MockDialogs {
            open: None,
            save: None,
        },
        None,
        &shell,
    )
    .expect("戻る");
    assert_eq!(cancel, CreateNewFileOutcome::Cancelled);
}

#[test]
fn save_as_refuses_paths_inside_current_vault() {
    let dir = temp_dir("saveas");
    fs::create_dir_all(dir.join("vault")).expect("作れる");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let vault = vault_at(&dir.join("vault"), 1);
    let pick = |chosen: &Path| {
        pick_file_save_path_in(
            &fm,
            &PickFileSavePathArgs {
                from: a.clone(),
                suggested_name: "a.md".into(),
            },
            Some(&vault),
            &MockDialogs {
                open: None,
                save: Some(s(chosen)),
            },
            None,
            &shell,
        )
    };
    assert!(pick(&dir.join("vault").join("in.md")).is_err());
    let chosen = pick(&dir.join("copy")).expect("選べる").expect("選んだ");
    assert_eq!(chosen.0, s(&dir.join("copy.md")));
    // 選んだパスは登録され、expected: null で保存できる
    let emitter = shell.emitter();
    let out = save_file_in(
        &fm,
        &SaveFileArgs {
            path: chosen,
            text: "copy".into(),
            bom: false,
            expected: None,
        },
        &*emitter,
    )
    .expect("保存できる");
    assert!(matches!(out, SaveFileOutcome::Saved { .. }));
    assert_eq!(
        fs::read_to_string(dir.join("copy.md")).expect("ある"),
        "copy"
    );
}

// ───────────── 12：状態 ─────────────

#[test]
fn file_mode_state_round_trips_without_touching_settings() {
    let dir = temp_dir("state");
    let store = crate::config::ConfigStore::new(dir.clone());
    assert_eq!(
        store.file_mode_state(),
        crate::config::default_file_mode_state()
    );
    let state = FileModeState {
        version: 1,
        layout: FileModeLayout {
            right_width: 300,
            right_open: false,
        },
    };
    store
        .save_file_mode_state(state.clone())
        .expect("保存できる");
    assert_eq!(
        crate::config::ConfigStore::new(dir.clone()).file_mode_state(),
        state
    );
    assert!(!dir.join("settings.json").exists());
    // 壊れていれば別名で残して既定値
    fs::write(dir.join("file-mode.json"), "{").expect("書ける");
    assert_eq!(
        crate::config::ConfigStore::new(dir.clone()).file_mode_state(),
        crate::config::default_file_mode_state()
    );
    assert!(fs::read_dir(&dir).expect("読める").flatten().any(|e| e
        .file_name()
        .to_string_lossy()
        .starts_with("file-mode.json.broken-")));
    // 知らない項目は無視する
    fs::write(
        dir.join("file-mode.json"),
        r#"{"version":1,"layout":{"rightWidth":250,"rightOpen":true},"openTabs":["x"]}"#,
    )
    .expect("書ける");
    assert_eq!(
        crate::config::ConfigStore::new(dir.to_path_buf())
            .file_mode_state()
            .layout
            .right_width,
        250
    );
}

// ───────────── 範囲・引き継ぎ・読み直しの端のケース ─────────────

thread_local! {
    static RECHECK_HOOK: std::cell::RefCell<Option<Box<dyn Fn()>>> = const { std::cell::RefCell::new(None) };
}

/// recheck が読んだ後、記録に反映する前に呼ぶ（テストで保存を差し込む）
pub(super) fn run_recheck_hook() {
    RECHECK_HOOK.with(|h| {
        if let Some(f) = h.borrow().as_ref() {
            f();
        }
    });
}

/// 読んでから反映するまでの間に保存が成功しても、古い指紋で記録を巻き戻さず、自分の保存を知らせない
#[test]
fn recheck_does_not_roll_back_over_a_save() {
    let dir = temp_dir("gen");
    fs::write(dir.join("a.md"), "A").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    read_file_in(&fm, &a).expect("読める");
    // 外部の書き換え（監視を通さない）→ recheck が読んだ後に、成功する保存を差し込む
    fs::write(dir.join("a.md"), "external").expect("書ける");
    let fm2 = fm.clone();
    let a2 = a.clone();
    let real = dir.join("a.md");
    let saved: std::sync::Arc<std::sync::Mutex<Option<SaveFileOutcome>>> =
        std::sync::Arc::default();
    let slot = std::sync::Arc::clone(&saved);
    let shell2 = shell.clone();
    let once = std::cell::Cell::new(true);
    RECHECK_HOOK.with(|h| {
        *h.borrow_mut() = Some(Box::new(move || {
            if !once.replace(false) {
                return;
            }
            let disk = crate::fs_ops::disk_fingerprint(&real).expect("読める");
            let em = shell2.emitter();
            let out = save_file_in(
                &fm2,
                &SaveFileArgs {
                    path: a2.clone(),
                    text: "mine".into(),
                    bom: false,
                    expected: disk,
                },
                &*em,
            )
            .expect("保存できる");
            *slot.lock().expect("lock") = Some(out);
        }));
    });
    let key = check::path_key(
        &fm.lock()
            .files
            .values()
            .next()
            .expect("ある")
            .scope
            .info()
            .root,
    );
    let emitter = shell.emitter();
    fm.folder_changed(&key, None, &*emitter);
    RECHECK_HOOK.with(|h| *h.borrow_mut() = None);
    let out = saved.lock().expect("lock").clone().expect("保存した");
    let SaveFileOutcome::Saved { fingerprint, .. } = out else {
        panic!("{out:?}");
    };
    assert_eq!(
        fs::read_to_string(dir.join("a.md")).expect("読める"),
        "mine"
    );
    // 読んだ "external" は捨てられ、調べ直しでは自分の保存の指紋と同じなので何も届かない
    assert!(shell.events().is_empty(), "{:?}", shell.events());
    let known = fm.lock().files.values().next().expect("ある").known.clone();
    assert_eq!(known, Known::Present(fingerprint));
}

/// 読んでから反映するまでの間に挟まった保存が競合で失敗しても、外部の変更の知らせを落とさない
#[test]
fn recheck_keeps_external_change_over_a_failed_save() {
    let dir = temp_dir("gen-fail");
    fs::write(dir.join("a.md"), "A").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let note = read_file_in(&fm, &a).expect("読める");
    fs::write(dir.join("a.md"), "external B").expect("書ける");
    let fm2 = fm.clone();
    let a2 = a.clone();
    let shell2 = shell.clone();
    let stale = note.fingerprint.clone();
    let once = std::cell::Cell::new(true);
    RECHECK_HOOK.with(|h| {
        *h.borrow_mut() = Some(Box::new(move || {
            if !once.replace(false) {
                return;
            }
            let em = shell2.emitter();
            let out = save_file_in(
                &fm2,
                &SaveFileArgs {
                    path: a2.clone(),
                    text: "mine".into(),
                    bom: false,
                    expected: Some(stale.clone()),
                },
                &*em,
            )
            .expect("戻る");
            assert!(matches!(out, SaveFileOutcome::Conflict { .. }), "{out:?}");
        }));
    });
    let key = check::path_key(
        &fm.lock()
            .files
            .values()
            .next()
            .expect("ある")
            .scope
            .info()
            .root,
    );
    let emitter = shell.emitter();
    fm.folder_changed(&key, None, &*emitter);
    RECHECK_HOOK.with(|h| *h.borrow_mut() = None);
    // 新しい通知を起こさなくても、調べ直しで B の modified が届く
    assert!(matches!(
        shell.events().last().map(|e| e.changes.as_slice()),
        Some([crate::ipc::events::FileChange::Modified { fingerprint, .. }]) if fingerprint.size == 10
    ));
}

/// 閉じて同じパスを登録し直したとき、前の登録で読み始めた結果を新しい登録に当てはめない
#[test]
fn recheck_ignores_results_of_a_previous_registration() {
    let dir = temp_dir("rereg");
    fs::write(dir.join("a.md"), "A").expect("書ける");
    fs::write(dir.join("b.md"), "B").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let _b = open_in_file_mode(&fm, &shell, &dir.join("b.md"));
    read_file_in(&fm, &a).expect("読める");
    fs::write(dir.join("a.md"), "external").expect("書ける");
    let fm2 = fm.clone();
    let shell2 = shell.clone();
    let path = dir.join("a.md");
    let once = std::cell::Cell::new(true);
    RECHECK_HOOK.with(|h| {
        *h.borrow_mut() = Some(Box::new(move || {
            if !once.replace(false) {
                return;
            }
            // 読んでいる間に閉じて登録し直し、読み込む（新しい登録の記録は今の内容）
            let p = FilePath(s(&path));
            assert!(fm2.unregister(&p));
            let again = open_in_file_mode(&fm2, &shell2, &path);
            read_file_in(&fm2, &again).expect("読める");
        }));
    });
    let key = check::path_key(
        &fm.lock()
            .files
            .values()
            .next()
            .expect("ある")
            .scope
            .info()
            .root,
    );
    let emitter = shell.emitter();
    fm.folder_changed(&key, None, &*emitter);
    RECHECK_HOOK.with(|h| *h.borrow_mut() = None);
    assert!(shell.events().is_empty(), "{:?}", shell.events());
}

/// 登録したファイルの親フォルダをジャンクションに差し替えても、その先を読まない
#[cfg(windows)]
#[test]
fn replaced_parent_folder_is_not_followed() {
    let dir = temp_dir("parent");
    fs::create_dir_all(dir.join("docs")).expect("作れる");
    fs::create_dir_all(dir.join("elsewhere")).expect("作れる");
    fs::write(dir.join("docs").join("a.md"), "mine").expect("書ける");
    fs::write(dir.join("docs").join("p.png"), "png").expect("書ける");
    fs::write(dir.join("elsewhere").join("a.md"), "secret").expect("書ける");
    fs::write(dir.join("elsewhere").join("p.png"), "secret png").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("docs").join("a.md"));
    read_file_in(&fm, &a).expect("読める");
    fm.file_window_destroyed();
    let a = open_in_file_mode(&fm, &shell, &dir.join("docs").join("a.md"));
    read_file_in(&fm, &a).expect("読める");
    let key = check::path_key(
        &fm.lock()
            .files
            .values()
            .next()
            .expect("ある")
            .scope
            .info()
            .root,
    );
    // 親フォルダを別の名前へ移し、同じ名前で範囲の外を指すジャンクションを置く
    fs::rename(dir.join("docs"), dir.join("docs-moved")).expect("移せる");
    let out = std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &s(&dir.join("docs")),
            &s(&dir.join("elsewhere")),
        ])
        .output()
        .expect("mklink");
    assert!(out.status.success(), "{out:?}");
    assert_eq!(
        plain_file_state(&dir.join("docs").join("a.md")),
        PlainState::Replaced
    );
    assert!(matches!(
        read_file_in(&fm, &a),
        Err(IpcError::InvalidPath { .. })
    ));
    // 画像の解決と asset も、差し替えた親フォルダをたどらない
    let image = FileLinkArgs {
        from: a.clone(),
        target: "p.png".into(),
    };
    assert!(matches!(
        resolve_file_image_in(&fm, &image),
        Ok(FileImageResolution::Outside) | Ok(FileImageResolution::NotFound)
    ));
    assert!(fm.asset_path(&dir.join("docs").join("p.png")).is_none());
    let emitter = shell.emitter();
    fm.folder_changed(&key, None, &*emitter);
    // 差し替えた先（secret）は読まず、元のファイルは消えたと知らせる
    match shell.events().last().map(|e| e.changes.as_slice()) {
        Some([crate::ipc::events::FileChange::Removed { .. }]) => {}
        other => panic!("{other:?}"),
    }
    let _ = fs::remove_dir(dir.join("docs"));
}

/// 大文字・小文字の違う綴りで同じフォルダを指す画像・添付は範囲の中として扱う（別の文字のフォルダは外のまま）
#[test]
fn case_different_spelling_of_the_same_folder_is_inside() {
    let dir = temp_dir("case");
    fs::create_dir_all(dir.join("Docs")).expect("作れる");
    fs::write(dir.join("Docs").join("a.md"), "x").expect("書ける");
    fs::write(dir.join("Docs").join("p.png"), "png").expect("書ける");
    fs::write(dir.join("Docs").join("r.pdf"), "pdf").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("Docs").join("a.md"));
    let args = |t: &str| FileLinkArgs {
        from: a.clone(),
        target: t.into(),
    };
    assert!(matches!(
        resolve_file_image_in(&fm, &args("../docs/p.png")).expect("戻る"),
        FileImageResolution::Found { .. }
    ));
    assert_eq!(
        open_file_link_in(&fm, &args("../docs/r.pdf"), None, &shell, &|_| Ok(())).expect("戻る"),
        FileLinkOutcome::AttachmentOpened
    );
}

/// 引き継ぎの頼みを受け取った時点で、そのファイルは引き継ぎ中（持ち主の確かめは Vault のウィンドウに開かせる）
#[test]
fn hand_over_is_marked_before_the_request_is_visible() {
    let dir = temp_dir("handover-atomic");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let vault = vault_at(&dir, 1);
    let id = fm.hand_over(&a, Some(&vault), &shell).expect("頼める");
    let taken = fm.take_vault_requests();
    assert_eq!(taken.len(), 1);
    assert!(!fm.focus_if_open(
        &vault,
        &crate::ipc::types::VaultPath("a.md".into()),
        true,
        &shell
    ));
    fm.report(id, WindowRequestOutcome::Opened, Some(&vault), &shell);
    // 結果の後は引き継ぎ中でない
    assert!(fm.focus_if_open(
        &vault,
        &crate::ipc::types::VaultPath("a.md".into()),
        false,
        &shell
    ));
}

/// `k` と `K`（U+212A、ケルビン記号）の別のフォルダを、範囲の中として扱わない
#[cfg(windows)]
#[test]
fn kelvin_sign_sibling_is_outside() {
    let dir = temp_dir("kelvin");
    let small = dir.join("k");
    let kelvin = dir.join("\u{212A}");
    fs::create_dir_all(&small).expect("作れる");
    if fs::create_dir(&kelvin).is_err() || !kelvin.is_dir() {
        eprintln!("ケルビン記号のフォルダを作れないので飛ばした");
        return;
    }
    fs::write(small.join("a.md"), "x").expect("書ける");
    fs::write(kelvin.join("secret.png"), "png").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &small.join("a.md"));
    assert!(fm.asset_path(&kelvin.join("secret.png")).is_none());
    let res = resolve_file_image_in(
        &fm,
        &FileLinkArgs {
            from: a,
            target: "../%E2%84%AA/secret.png".into(),
        },
    )
    .expect("戻る");
    assert_eq!(res, FileImageResolution::Outside);
}

/// 8.3 形式の短い名前で `.obsidian` の中の画像を表示しない
#[cfg(windows)]
#[test]
fn short_name_of_obsidian_is_refused() {
    use std::os::windows::ffi::OsStrExt;
    let dir = temp_dir("shortname");
    fs::create_dir_all(dir.join(".obsidian")).expect("作れる");
    fs::write(dir.join(".obsidian").join("p.png"), "png").expect("書ける");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let long: Vec<u16> = dir
        .join(".obsidian")
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut buf = vec![0u16; 1024];
    // SAFETY: 入力は NUL 終端、出力は buf の長さまで
    let n = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetShortPathNameW(
            long.as_ptr(),
            buf.as_mut_ptr(),
            1024,
        )
    };
    let short = PathBuf::from(String::from_utf16_lossy(&buf[..n as usize]));
    let short_name = short
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string();
    if n == 0 || short_name.eq_ignore_ascii_case(".obsidian") {
        eprintln!("このボリュームは 8.3 形式の名前を作らないので飛ばした");
        return;
    }
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let res = resolve_file_image_in(
        &fm,
        &FileLinkArgs {
            from: a,
            target: format!("{short_name}/p.png"),
        },
    )
    .expect("戻る");
    // 短い名前は実在の長い名前として認めない（見つからない扱い）。どちらでも表示はしない
    assert!(!matches!(res, FileImageResolution::Found { .. }), "{res:?}");
    assert!(fm
        .asset_path(&dir.join(&short_name).join("p.png"))
        .is_none());
}

/// 登録したファイルの名前をジャンクションに差し替えても、たどって読まない（監視は消えたと知らせ、読み書きは断る）
#[cfg(windows)]
#[test]
fn replaced_by_junction_is_not_followed() {
    let dir = temp_dir("replaced");
    fs::create_dir_all(dir.join("elsewhere")).expect("作れる");
    fs::write(dir.join("a.md"), "x").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    read_file_in(&fm, &a).expect("読める");
    fs::remove_file(dir.join("a.md")).expect("消せる");
    let out = std::process::Command::new("cmd")
        .args([
            "/C",
            "mklink",
            "/J",
            &s(&dir.join("a.md")),
            &s(&dir.join("elsewhere")),
        ])
        .output()
        .expect("mklink");
    assert!(out.status.success(), "{out:?}");
    assert!(matches!(
        read_file_in(&fm, &a),
        Err(IpcError::InvalidPath { .. })
    ));
    let emitter = shell.emitter();
    assert!(matches!(
        save_file_in(
            &fm,
            &SaveFileArgs {
                path: a.clone(),
                text: "y".into(),
                bom: false,
                expected: None
            },
            &*emitter
        ),
        Err(IpcError::InvalidPath { .. })
    ));
    let events = wait_events(&shell, 1);
    assert!(matches!(
        events.last().map(|e| e.changes.as_slice()),
        Some([crate::ipc::events::FileChange::Removed { .. }])
    ));
}

/// 同時に振り分けても、ウィンドウは 1 回だけ作られ、番号が揃う
#[test]
fn concurrent_routing_creates_the_window_once() {
    let dir = temp_dir("concurrent");
    for i in 0..8 {
        fs::write(dir.join(format!("n{i}.md")), "x").expect("書ける");
    }
    let fm = FileMode::default();
    let shell = MockShell::default();
    let handles: Vec<_> = (0..8)
        .map(|i| {
            let fm = fm.clone();
            let shell = shell.clone();
            let p = s(&dir.join(format!("n{i}.md")));
            std::thread::spawn(move || fm.route(&[p], None, &shell))
        })
        .collect();
    for h in handles {
        let (routed, _) = h.join().expect("戻る");
        assert_eq!(routed.len(), 1);
    }
    assert_eq!(fm.session(), 1);
    assert_eq!(fm.take_file_requests(None).requests.len(), 8);
}

/// 新規作成は `.md` 以外の拡張子を断り、登録に無い close は断る
#[test]
fn explicit_other_extension_and_unregistered_close() {
    let dir = temp_dir("ext");
    let fm = FileMode::default();
    let shell = MockShell::default();
    for name in ["memo.txt", "memo.pdf"] {
        let r = create_new_file_in(
            &fm,
            &PickFromArgs { from: None },
            None,
            &MockDialogs {
                open: None,
                save: Some(s(&dir.join(name))),
            },
            None,
            &shell,
        );
        assert!(r.is_err(), "{name}");
        assert!(!dir.join(name).exists() && !dir.join(format!("{name}.md")).exists());
    }
    let ok = create_new_file_in(
        &fm,
        &PickFromArgs { from: None },
        None,
        &MockDialogs {
            open: None,
            save: Some(s(&dir.join("Upper.MD"))),
        },
        None,
        &shell,
    )
    .expect("作れる");
    assert!(matches!(ok, CreateNewFileOutcome::OpenedInFileMode { .. }));
    assert!(!fm.unregister(&FilePath(s(&dir.join("none.md")))));
    assert!(fm.unregister(&FilePath(s(&dir.join("Upper.MD")))));
    assert!(
        !fm.unregister(&FilePath(s(&dir.join("Upper.MD")))),
        "二度目は登録に無い"
    );
}

/// Vault のウィンドウを閉じている間は open_vault を始めさせず、世代が変わったら結果を入れない
#[test]
fn main_gate_tracks_open_and_generation() {
    let gate = crate::vault::MainGate::default();
    // まだ Vault のウィンドウを作っていない：始めさせない
    assert_eq!(gate.open_generation(), None);
    gate.opened();
    let g = gate.open_generation().expect("開いている");
    assert!(gate.enter(g).is_some());
    // 閉じた：始めさせず、始めていたものも入れない
    drop(gate.close());
    assert_eq!(gate.open_generation(), None);
    assert!(gate.enter(g).is_none());
    // 作り直しても、閉じる前に始めたものは入れない
    gate.opened();
    assert!(gate.enter(g).is_none());
    let g2 = gate.open_generation().expect("開いている");
    assert!(gate.enter(g2).is_some());
}

/// 上限以上の回数、失敗する保存が読み込みの後に挟まっても、新しい通知無しで外部の変更が届く
#[test]
fn recheck_reaches_the_latest_state_after_repeated_failed_saves() {
    let dir = temp_dir("gen-many");
    fs::write(dir.join("a.md"), "A").expect("書ける");
    let fm = FileMode::default();
    let shell = MockShell::default();
    let a = open_in_file_mode(&fm, &shell, &dir.join("a.md"));
    let note = read_file_in(&fm, &a).expect("読める");
    fs::write(dir.join("a.md"), "external B").expect("書ける");
    let fm2 = fm.clone();
    let a2 = a.clone();
    let shell2 = shell.clone();
    let stale = note.fingerprint.clone();
    let remaining = std::cell::Cell::new(MAX_RECHECK_DEPTH + 3);
    RECHECK_HOOK.with(|h| {
        *h.borrow_mut() = Some(Box::new(move || {
            if remaining.get() == 0 {
                return;
            }
            remaining.set(remaining.get() - 1);
            let em = shell2.emitter();
            let out = save_file_in(
                &fm2,
                &SaveFileArgs {
                    path: a2.clone(),
                    text: "mine".into(),
                    bom: false,
                    expected: Some(stale.clone()),
                },
                &*em,
            )
            .expect("戻る");
            assert!(matches!(out, SaveFileOutcome::Conflict { .. }), "{out:?}");
        }));
    });
    let key = check::path_key(
        &fm.lock()
            .files
            .values()
            .next()
            .expect("ある")
            .scope
            .info()
            .root,
    );
    let emitter = shell.emitter();
    fm.folder_changed(&key, None, &*emitter);
    RECHECK_HOOK.with(|h| *h.borrow_mut() = None);
    // 後回しにした調べ直し（別のスレッド。フックは無い）で B の modified が届く
    let events = wait_events(&shell, 1);
    assert!(
        matches!(
            events.last().map(|e| e.changes.as_slice()),
            Some([crate::ipc::events::FileChange::Modified { fingerprint, .. }]) if fingerprint.size == 10
        ),
        "{events:?}"
    );
}

/// 実物の共有なしで確かめられる部分：UNC の共有の直下のファイルでは、サーバー名と
/// 共有名は最上位の部分にまとまり、たどって確かめる祖先（共有の中の要素）だけが並ぶ（サーバーへ要素ごとに問い合わせない）
#[test]
fn unc_share_root_is_one_root_component() {
    let (root, parts) =
        link::split_root(Path::new(r"\\server\share\dir\a.md")).expect("分けられる");
    assert_eq!(root, PathBuf::from(r"\\server\share\"));
    assert_eq!(parts, vec!["dir".to_string(), "a.md".to_string()]);
    let (root, parts) = link::split_root(Path::new(r"\\server\share\a.md")).expect("分けられる");
    assert_eq!(root, PathBuf::from(r"\\server\share\"));
    assert_eq!(parts, vec!["a.md".to_string()]);
    // リンクの字面の解決も共有の中に留まり、`..` で共有の最上位より上へは出ない
    let (root, parts) =
        link::lexical_target(Path::new(r"\\server\share\dir"), "img/p.png").expect("解決できる");
    assert_eq!(root, PathBuf::from(r"\\server\share\"));
    assert_eq!(
        parts,
        vec!["dir".to_string(), "img".to_string(), "p.png".to_string()]
    );
    let (root, parts) =
        link::lexical_target(Path::new(r"\\server\share\dir"), "../../x.png").expect("解決できる");
    assert_eq!(root, PathBuf::from(r"\\server\share\"));
    assert_eq!(parts, vec!["x.png".to_string()]);
}
