//! フォルダの作成・名前変更と移動・エクスプローラーで場所を開く（A3）の単体テスト。
//!
//! ファイルはすべてテスト用の一時フォルダ（`%TEMP%\earlymd-a3-entries-*`。既存のものを再利用せず排他的に作る）の
//! 中に作り、終わったら消す。エクスプローラーは開かない（開く処理を差し替える）。

use super::*;
use crate::fs_ops::{read_note_in, save_note_in, NoHooks};
use crate::ipc::commands::{NoteContent, SaveNoteArgs, SaveOutcome};
use crate::ipc::events::{VaultChangedPayload, VaultRescanPayload};
use crate::ipc::types::{FileEntry, OpenNote};
use crate::watcher::{EventSink, WatchSession};
use std::cell::RefCell;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// ───────────── 準備 ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

fn token() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_usize(COUNTER.fetch_add(1, Ordering::SeqCst));
    if let Ok(d) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        hasher.write_u128(d.as_nanos());
    }
    format!("{:016x}", hasher.finish())
}

/// テスト用の一時フォルダ（排他的に作る）。中に `vault` と `outside` を作る。落とすと全体を消す
struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Sandbox {
        for _ in 0..16 {
            let base = std::env::temp_dir().join(format!(
                "earlymd-a3-entries-{}-{}",
                std::process::id(),
                token()
            ));
            match fs::create_dir(&base) {
                Ok(()) => {
                    fs::create_dir(base.join("vault")).unwrap();
                    fs::create_dir(base.join("outside")).unwrap();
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

    fn dir(&self, rel: &str) {
        fs::create_dir(self.path(rel)).unwrap();
    }

    fn file(&self, rel: &str, text: &str) {
        use std::io::Write;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.path(rel))
            .unwrap();
        f.write_all(text.as_bytes()).unwrap();
    }

    fn text(&self, rel: &str) -> String {
        fs::read_to_string(self.path(rel)).unwrap()
    }

    /// フォルダの中の実際の名前（並べ替え済み）
    fn names(&self, rel: &str) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.path(rel))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn vault(&self) -> Arc<Vault> {
        Arc::new(Vault::open(self.base.join("vault").to_str().unwrap()).unwrap())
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

fn rename_args(from: &str, to: &str) -> RenameEntryArgs {
    RenameEntryArgs {
        from: vp(from),
        to: vp(to),
        update_links: false,
        open_notes: Vec::new(),
    }
}

fn violation(result: Result<impl std::fmt::Debug, IpcError>) -> PathViolation {
    match result {
        Err(IpcError::InvalidPath { violation, .. }) => violation,
        other => panic!("invalidPath でない: {other:?}"),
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

fn fingerprint_of(vault: &Vault, rel: &str) -> Fingerprint {
    let NoteContent { fingerprint, .. } = read_note_in(vault, &vp(rel)).unwrap();
    fingerprint
}

// ───────────── create_folder ─────────────

#[test]
fn create_folder_creates() {
    let sb = Sandbox::new();
    sb.dir("a");
    let vault = sb.vault();
    assert_eq!(create_folder_in(&vault, &vp("a/b")).unwrap(), vp("a/b"));
    assert!(sb.path("a/b").is_dir());
    // 親の綴りは実体に揃える
    assert_eq!(create_folder_in(&vault, &vp("A/c")).unwrap(), vp("a/c"));
    assert!(sb.path("a/c").is_dir());
}

#[test]
fn create_folder_errors() {
    let sb = Sandbox::new();
    sb.dir("a");
    sb.file("n.md", "x");
    sb.dir(".obsidian");
    let vault = sb.vault();
    // 既にある（フォルダ・ファイル・大文字小文字違い・最上位）。上書きしない
    for path in ["a", "A", "n.md", ""] {
        assert!(
            matches!(
                create_folder_in(&vault, &vp(path)),
                Err(IpcError::AlreadyExists { .. })
            ),
            "{path}"
        );
    }
    assert_eq!(sb.text("n.md"), "x");
    // 親フォルダが無い
    assert!(matches!(
        create_folder_in(&vault, &vp("missing/b")),
        Err(IpcError::NotFound { .. })
    ));
    // パス検証
    assert_eq!(
        violation(create_folder_in(&vault, &vp(".obsidian/x"))),
        PathViolation::ObsidianFolder
    );
    assert_eq!(
        violation(create_folder_in(&vault, &vp("../outside/x"))),
        PathViolation::OutsideVault
    );
    assert_eq!(
        violation(create_folder_in(&vault, &vp("a/b:c"))),
        PathViolation::InvalidName
    );
    assert_eq!(
        violation(create_folder_in(&vault, &vp("con"))),
        PathViolation::InvalidName
    );
    assert!(sb.names("../outside").is_empty());
}

#[test]
fn create_folder_notifies_app_created() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    let (watchers, recorder) = watched(&vault);
    let op = begin(&watchers, &vault, &[&vp("new")]);
    create_folder_watched(&vault, &vp("new"), op).unwrap();
    assert_eq!(
        recorder.wait_for(1),
        vec![VaultChange::Created {
            path: vp("new"),
            kind: EntryKind::Folder,
            origin: ChangeOrigin::App,
            created: None,
            modified: None,
        }]
    );
}

// ───────────── rename_entry ─────────────

#[test]
fn rename_note_returns_fingerprints() {
    let sb = Sandbox::new();
    sb.dir("d");
    sb.file("a.md", "alpha");
    let vault = sb.vault();
    let before = fingerprint_of(&vault, "a.md");
    let watchers = Watchers::default();
    let result = rename_entry_watched(&vault, &rename_args("a.md", "d/b.md"), &watchers).unwrap();
    assert_eq!(result.link_update, None);
    assert_eq!(result.moved.len(), 1);
    let moved = &result.moved[0];
    assert_eq!(
        (moved.from.0.as_str(), moved.to.0.as_str()),
        ("a.md", "d/b.md")
    );
    assert_eq!(moved.before, before);
    assert_eq!(moved.after, fingerprint_of(&vault, "d/b.md"));
    assert!(!sb.path("a.md").exists());
    assert_eq!(sb.text("d/b.md"), "alpha");
}

/// 移動先が既にあれば上書きしない（どちらも変わらない）
#[test]
fn rename_does_not_overwrite() {
    let sb = Sandbox::new();
    sb.dir("d");
    sb.dir("e");
    sb.file("a.md", "a");
    sb.file("b.md", "b");
    sb.file("d/x.md", "dx");
    let vault = sb.vault();
    let watchers = Watchers::default();
    for (from, to) in [
        ("a.md", "b.md"),
        ("a.md", "B.MD"),
        ("d", "e"),
        ("a.md", "d"),
    ] {
        assert!(
            matches!(
                rename_entry_watched(&vault, &rename_args(from, to), &watchers),
                Err(IpcError::AlreadyExists { .. })
            ),
            "{from} → {to}"
        );
    }
    assert_eq!(sb.text("a.md"), "a");
    assert_eq!(sb.text("b.md"), "b");
    assert_eq!(sb.names("d"), vec!["x.md"]);
    assert!(sb.names("e").is_empty());
}

/// 新しく付ける名前の規則（設計書 6.4。O1）：空白・`~$` で始まる名前のフォルダは作らない。そのような名前への
/// 名前変更もしない。既にあるそのような名前の項目は、名前を変えずに別のフォルダへ移せ、普通の名前に変えられる
#[test]
fn unsyncable_names_on_create_folder_and_rename() {
    let sb = Sandbox::new();
    sb.dir("dest");
    sb.file("a.md", "a");
    sb.file(" 空白.md", "s");
    sb.dir("~$古い");
    let vault = sb.vault();
    let (watchers, _recorder) = watched(&vault);
    // 正規化した後の実際の作成先の名前で調べる・OneDrive・SharePoint で使えない名前
    for path in [
        " f",
        "~$f",
        "dest/ f",
        "~$folder/.",
        "~$folder/",
        "~$folder/子/..",
        "desktop.ini",
        "a_vti_b",
        ".lock",
    ] {
        assert_eq!(
            violation(create_folder_in(&vault, &vp(path))),
            PathViolation::UnsyncableName,
            "{path}"
        );
    }
    for to in [" a.md", "~$a.md", "dest/ a.md"] {
        assert_eq!(
            violation(rename_entry_watched(
                &vault,
                &rename_args("a.md", to),
                &watchers
            )),
            PathViolation::UnsyncableName,
            "{to}"
        );
    }
    assert_eq!(sb.text("a.md"), "a");
    // 既にある名前のまま別のフォルダへ移す
    rename_entry_watched(&vault, &rename_args(" 空白.md", "dest/ 空白.md"), &watchers).unwrap();
    rename_entry_watched(&vault, &rename_args("~$古い", "dest/~$古い"), &watchers).unwrap();
    assert!(sb.names("dest").contains(&" 空白.md".to_string()));
    // 普通の名前に変える
    rename_entry_watched(
        &vault,
        &rename_args("dest/ 空白.md", "dest/空白.md"),
        &watchers,
    )
    .unwrap();
    rename_entry_watched(&vault, &rename_args("dest/~$古い", "dest/古い"), &watchers).unwrap();
    assert_eq!(sb.text("dest/空白.md"), "s");
    assert!(sb.names("dest").contains(&"古い".to_string()));
}

/// 大文字・小文字だけの変更（ファイル・フォルダ）。移動先の最後の名前は受け取った綴りを使う
#[test]
fn rename_case_only() {
    let sb = Sandbox::new();
    sb.dir("folder");
    sb.file("folder/n.md", "n");
    sb.file("note.md", "x");
    let vault = sb.vault();
    let (watchers, recorder) = watched(&vault);

    let result =
        rename_entry_watched(&vault, &rename_args("note.md", "Note.md"), &watchers).unwrap();
    assert_eq!(result.moved.len(), 1);
    assert_eq!(result.moved[0].to.0, "Note.md");
    assert!(sb.names("").contains(&"Note.md".to_string()));
    assert!(!sb.names("").contains(&"note.md".to_string()));

    let result = rename_entry_watched(&vault, &rename_args("folder", "FOLDER"), &watchers).unwrap();
    assert_eq!(
        result
            .moved
            .iter()
            .map(|m| (m.from.0.as_str(), m.to.0.as_str()))
            .collect::<Vec<_>>(),
        vec![("folder/n.md", "FOLDER/n.md")]
    );
    assert!(sb.names("").contains(&"FOLDER".to_string()));

    assert_eq!(
        recorder.wait_for(2),
        vec![
            VaultChange::Renamed {
                from: vp("note.md"),
                to: vp("Note.md"),
                kind: EntryKind::Note,
                origin: ChangeOrigin::App
            },
            VaultChange::Renamed {
                from: vp("folder"),
                to: vp("FOLDER"),
                kind: EntryKind::Folder,
                origin: ChangeOrigin::App
            },
        ]
    );
}

/// 綴りまで同じ名前への変更は何もしない
#[test]
fn rename_to_same_name_is_noop() {
    let sb = Sandbox::new();
    sb.file("a.md", "a");
    let vault = sb.vault();
    let watchers = Watchers::default();
    let result = rename_entry_watched(&vault, &rename_args("a.md", "a.md"), &watchers).unwrap();
    assert!(result.moved.is_empty());
    assert_eq!(sb.text("a.md"), "a");
}

/// フォルダの移動：配下のノートすべて（入れ子を含む）の指紋を返す。除外する名前・ノート以外は含めない
#[test]
fn rename_folder_moves_all_notes() {
    let sb = Sandbox::new();
    sb.dir("src");
    sb.dir("src/sub");
    sb.dir("src/.hidden");
    sb.dir("dest");
    sb.file("src/a.md", "a");
    sb.file("src/sub/b.md", "b");
    sb.file("src/sub/c.MD", "c");
    sb.file("src/image.png", "png");
    sb.file("src/.hidden/h.md", "h");
    let vault = sb.vault();
    let fp_a = fingerprint_of(&vault, "src/a.md");
    let fp_b = fingerprint_of(&vault, "src/sub/b.md");
    let (watchers, recorder) = watched(&vault);
    let result =
        rename_entry_watched(&vault, &rename_args("src", "dest/moved"), &watchers).unwrap();
    let mut moved: Vec<(String, String)> = result
        .moved
        .iter()
        .map(|m| (m.from.0.clone(), m.to.0.clone()))
        .collect();
    moved.sort();
    assert_eq!(
        moved,
        vec![
            ("src/a.md".to_string(), "dest/moved/a.md".to_string()),
            (
                "src/sub/b.md".to_string(),
                "dest/moved/sub/b.md".to_string()
            ),
            (
                "src/sub/c.MD".to_string(),
                "dest/moved/sub/c.MD".to_string()
            ),
        ]
    );
    let get = |from: &str| result.moved.iter().find(|m| m.from.0 == from).unwrap();
    assert_eq!(get("src/a.md").before, fp_a);
    assert_eq!(get("src/sub/b.md").before, fp_b);
    assert_eq!(
        get("src/sub/b.md").after,
        fingerprint_of(&vault, "dest/moved/sub/b.md")
    );
    assert_eq!(sb.text("dest/moved/.hidden/h.md"), "h");
    assert!(!sb.path("src").exists());
    assert_eq!(
        recorder.wait_for(1),
        vec![VaultChange::Renamed {
            from: vp("src"),
            to: vp("dest/moved"),
            kind: EntryKind::Folder,
            origin: ChangeOrigin::App
        }]
    );
}

/// ノート以外への名前変更・ノート以外のファイルの移動
#[test]
fn rename_kinds() {
    let sb = Sandbox::new();
    sb.file("a.md", "a");
    sb.file("p.png", "p");
    let vault = sb.vault();
    let (watchers, recorder) = watched(&vault);
    // ノート → ノート以外：タブのために移動したノートとして返す。種類は移動先の名前で決める
    let result = rename_entry_watched(&vault, &rename_args("a.md", "a.txt"), &watchers).unwrap();
    assert_eq!(result.moved.len(), 1);
    // ノート以外のファイル：移動したノートは無い
    let result = rename_entry_watched(&vault, &rename_args("p.png", "q.png"), &watchers).unwrap();
    assert!(result.moved.is_empty());
    assert_eq!(
        recorder.wait_for(2),
        vec![
            VaultChange::Renamed {
                from: vp("a.md"),
                to: vp("a.txt"),
                kind: EntryKind::File,
                origin: ChangeOrigin::App
            },
            VaultChange::Renamed {
                from: vp("p.png"),
                to: vp("q.png"),
                kind: EntryKind::File,
                origin: ChangeOrigin::App
            },
        ]
    );
}

/// `rename_entry_watched` は `updateLinks` が true でもリンクを書き換えない（書き換えは `rename_entry_linked`。
/// A6 のテストは `fs_ops::relink`）
#[test]
fn rename_entry_watched_does_not_rewrite_links() {
    let sb = Sandbox::new();
    sb.file("a.md", "a");
    sb.file("link.md", "[[a]]");
    let vault = sb.vault();
    let watchers = Watchers::default();
    let args = RenameEntryArgs {
        from: vp("a.md"),
        to: vp("b.md"),
        update_links: true,
        open_notes: vec![OpenNote {
            path: vp("link.md"),
            unsaved_text: None,
        }],
    };
    let result = rename_entry_watched(&vault, &args, &watchers).unwrap();
    assert_eq!(result.link_update, None);
    assert_eq!(sb.text("link.md"), "[[a]]");
}

#[test]
fn rename_path_violations() {
    let sb = Sandbox::new();
    sb.dir("f");
    sb.dir("f/inner");
    sb.dir(".obsidian");
    sb.file(".obsidian/app.json", "{}");
    sb.dir("holder");
    sb.dir("holder/.obsidian");
    sb.file("a.md", "a");
    let vault = sb.vault();
    let watchers = Watchers::default();
    let try_rename =
        |from: &str, to: &str| rename_entry_watched(&vault, &rename_args(from, to), &watchers);
    // 移動元
    assert_eq!(violation(try_rename("", "x")), PathViolation::VaultRoot);
    assert_eq!(
        violation(try_rename(".obsidian", "x")),
        PathViolation::ObsidianFolder
    );
    assert_eq!(
        violation(try_rename(".obsidian/app.json", "x.json")),
        PathViolation::ObsidianFolder
    );
    assert_eq!(
        violation(try_rename("holder", "x")),
        PathViolation::ContainsObsidian
    );
    assert_eq!(
        violation(try_rename("../outside", "x")),
        PathViolation::OutsideVault
    );
    // 移動先
    assert_eq!(violation(try_rename("a.md", "")), PathViolation::VaultRoot);
    assert_eq!(
        violation(try_rename("a.md", ".obsidian/a.md")),
        PathViolation::ObsidianFolder
    );
    assert_eq!(
        violation(try_rename("a.md", "../outside/a.md")),
        PathViolation::OutsideVault
    );
    assert_eq!(
        violation(try_rename("a.md", "a?.md")),
        PathViolation::InvalidName
    );
    // フォルダを自分の配下へ移す（大文字・小文字違いの綴りでも）
    assert_eq!(
        violation(try_rename("f", "f/inner/f")),
        PathViolation::InvalidName
    );
    assert_eq!(
        violation(try_rename("f", "F/x")),
        PathViolation::InvalidName
    );
    // 何も動いていない
    assert!(sb.path("f/inner").is_dir());
    assert!(sb.path("a.md").is_file());
    assert!(sb.path(".obsidian/app.json").is_file());
    assert!(sb.names("../outside").is_empty());
}

#[test]
fn rename_not_found() {
    let sb = Sandbox::new();
    sb.file("a.md", "a");
    let vault = sb.vault();
    let watchers = Watchers::default();
    assert!(matches!(
        rename_entry_watched(&vault, &rename_args("missing.md", "b.md"), &watchers),
        Err(IpcError::NotFound { .. })
    ));
    // 移動先の親フォルダが無い
    assert!(matches!(
        rename_entry_watched(&vault, &rename_args("a.md", "no/b.md"), &watchers),
        Err(IpcError::NotFound { .. })
    ));
    assert!(sb.path("a.md").exists());
}

/// 移動の前に指紋を読めないノートがあれば、何も移動せずにエラーにする
#[cfg(windows)]
#[test]
fn rename_folder_with_locked_note_moves_nothing() {
    use std::os::windows::fs::OpenOptionsExt;
    let sb = Sandbox::new();
    sb.dir("f");
    sb.file("f/a.md", "a");
    sb.file("f/locked.md", "l");
    let vault = sb.vault();
    let watchers = Watchers::default();
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(sb.path("f/locked.md"))
        .unwrap();
    let result = rename_entry_watched(&vault, &rename_args("f", "g"), &watchers);
    assert!(matches!(result, Err(IpcError::InUse { .. })), "{result:?}");
    drop(lock);
    assert!(sb.path("f/a.md").exists());
    assert!(!sb.path("g").exists());
}

// ───────────── reveal_in_explorer ─────────────

#[test]
fn reveal_opens_validated_entry() {
    let sb = Sandbox::new();
    sb.dir("d");
    sb.file("d/n.md", "n");
    sb.dir(".obsidian");
    let vault = sb.vault();
    let opened: RefCell<Vec<PathBuf>> = RefCell::new(Vec::new());
    let open = |p: &Path| -> io::Result<()> {
        opened.borrow_mut().push(p.to_path_buf());
        Ok(())
    };
    reveal_in(&vault, &vp("D/N.md"), &open).unwrap();
    assert_eq!(opened.borrow().len(), 1);
    assert_eq!(
        fs::canonicalize(&opened.borrow()[0]).unwrap(),
        fs::canonicalize(sb.path("d/n.md")).unwrap()
    );
    assert!(matches!(
        reveal_in(&vault, &vp("d/missing.md"), &open),
        Err(IpcError::NotFound { .. })
    ));
    assert_eq!(
        violation(reveal_in(&vault, &vp(".obsidian"), &open)),
        PathViolation::ObsidianFolder
    );
    assert_eq!(
        violation(reveal_in(&vault, &vp("../outside"), &open)),
        PathViolation::OutsideVault
    );
    assert_eq!(opened.borrow().len(), 1);
    let failing = |_: &Path| -> io::Result<()> { Err(io::Error::other("x")) };
    assert!(matches!(
        reveal_in(&vault, &vp("d/n.md"), &failing),
        Err(IpcError::Io { .. })
    ));
}

// ───────────── 移動の途中の外部の書き換え ─────────────

/// 外部の書き換えを差し込む時点
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Stage {
    /// 移動の直前の指紋を読んだ後、移動の前（移動元のパスに書く）
    AfterFingerprints,
    /// 移動した後、移動の直後の指紋を読む前（移動先のパスに書く）
    AfterMove,
}

/// 決めた時点で、外部のアプリの代わりにノートを書き換える（一時フォルダの中だけ）
struct ExternalWrite {
    stage: Stage,
    /// 書き換えるファイル（移動前・移動後）
    before_path: PathBuf,
    after_path: PathBuf,
    text: &'static str,
    done: bool,
}

impl ExternalWrite {
    fn write(&mut self, path: PathBuf) {
        fs::write(path, self.text).unwrap();
        self.done = true;
    }
}

impl RenameHooks for ExternalWrite {
    fn after_fingerprints(&mut self, _plan: &RenamePlan) {
        if self.stage == Stage::AfterFingerprints {
            self.write(self.before_path.clone());
        }
    }

    fn after_move(&mut self, _plan: &RenamePlan) {
        if self.stage == Stage::AfterMove {
            self.write(self.after_path.clone());
        }
    }
}

/// 実際の監視（ReadDirectoryChangesW）を今の監視にする
fn really_watched(vault: &Arc<Vault>) -> (Watchers, Recorder) {
    let recorder = Recorder::default();
    let session = WatchSession::start(Arc::clone(vault), Box::new(recorder.clone())).unwrap();
    let entries: Vec<FileEntry> = vault.scan().unwrap().entries;
    session.prepare(&entries);
    let watchers = Watchers::default();
    watchers.switch(Some(session), &entries);
    (watchers, recorder)
}

/// 画面のタブの付け替えの規則（IPC 契約 3.5、`src/lib/ipc/fingerprint.ts` の `fingerprintAfterMove`）
fn fingerprint_after_move(base: &Fingerprint, moved: &MovedNote) -> Fingerprint {
    if *base == moved.before {
        moved.after.clone()
    } else {
        base.clone()
    }
}

/// 移動の途中で外部が書き換えたら：付け替えた基準での保存は競合になり、外部の内容を失わない。
/// 外部の書き換えは監視から `modified`（external）として届く
fn external_write_during_move_is_not_lost(stage: Stage, folder: bool) {
    let sb = Sandbox::new();
    let (from, to, note_before, note_after) = if folder {
        sb.dir("f");
        sb.dir("f/sub");
        sb.file("f/other.md", "other");
        sb.file("f/sub/a.md", "mine-A");
        ("f", "g", "f/sub/a.md", "g/sub/a.md")
    } else {
        sb.file("a.md", "mine-A");
        ("a.md", "b.md", "a.md", "b.md")
    };
    let vault = sb.vault();
    // タブで開いている：保存の基準は読み込んだときの指紋（内容 A）
    let base = fingerprint_of(&vault, note_before);
    let (watchers, recorder) = really_watched(&vault);
    let mut hooks = ExternalWrite {
        stage,
        before_path: sb.path(note_before),
        after_path: sb.path(note_after),
        text: "external-B (longer)",
        done: false,
    };
    let result =
        rename_entry_watched_with(&vault, &rename_args(from, to), &watchers, &mut hooks).unwrap();
    assert!(hooks.done);
    let moved = result
        .moved
        .iter()
        .find(|m| m.to.0 == note_after)
        .expect("移動したノートに入っている");
    let disk = fingerprint_of(&vault, note_after);
    assert_eq!(moved.before, base, "{stage:?}");
    assert_ne!(
        moved.after, disk,
        "外部の内容を次の保存の基準にしない（{stage:?}）"
    );
    assert_eq!(moved.after.modified, "", "{stage:?}");

    // タブを付け替えて保存する → 競合。外部の内容は残る
    let new_base = fingerprint_after_move(&base, moved);
    let outcome = save_note_in(
        &vault,
        &SaveNoteArgs {
            path: vp(note_after),
            text: "mine-A edited".into(),
            bom: false,
            expected: Some(new_base),
        },
        &mut NoHooks,
    )
    .unwrap();
    assert!(
        matches!(outcome, SaveOutcome::Conflict { .. }),
        "{stage:?}: {outcome:?}"
    );
    assert_eq!(sb.text(note_after), "external-B (longer)");

    // 監視：アプリの名前変更の後に、外部の書き換えが modified（external）で届く
    let limit = Instant::now() + Duration::from_secs(15);
    let wanted = VaultChange::Modified {
        path: vp(note_after),
        fingerprint: disk.clone(),
        origin: ChangeOrigin::External,
        created: None,
    };
    loop {
        let changes = recorder.0.lock().unwrap().clone();
        if changes.contains(&wanted) {
            assert!(changes.contains(&VaultChange::Renamed {
                from: vp(from),
                to: vp(to),
                kind: if folder {
                    EntryKind::Folder
                } else {
                    EntryKind::Note
                },
                origin: ChangeOrigin::App
            }));
            break;
        }
        assert!(
            Instant::now() < limit,
            "{stage:?}: 外部の書き換えが通知されない: {changes:?}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }

    // 同じ外部の書き換えを重ねて通知しない（監視の照合の基準は、知らせた外部の内容の指紋。
    // タブの保存の基準 `moved.after`（移動前の内容）とは別に持つ。保留していた通知が処理されるまで待つ）
    std::thread::sleep(Duration::from_millis(1000));
    let changes = recorder.0.lock().unwrap().clone();
    let external: Vec<&VaultChange> = changes
        .iter()
        .filter(|c| {
            matches!(
                c,
                VaultChange::Modified { path, origin: ChangeOrigin::External, .. }
                    if path.0 == note_after
            )
        })
        .collect();
    assert_eq!(external, vec![&wanted], "{stage:?}: {changes:?}");
}

#[test]
fn external_write_after_fingerprints_single_note() {
    external_write_during_move_is_not_lost(Stage::AfterFingerprints, false);
}

#[test]
fn external_write_after_move_single_note() {
    external_write_during_move_is_not_lost(Stage::AfterMove, false);
}

#[test]
fn external_write_after_fingerprints_in_folder() {
    external_write_during_move_is_not_lost(Stage::AfterFingerprints, true);
}

#[test]
fn external_write_after_move_in_folder() {
    external_write_during_move_is_not_lost(Stage::AfterMove, true);
}

/// 移動の途中で外部の書き換えが無ければ、移動の直後の指紋をそのまま基準にできる（保存は成功する）
#[test]
fn unchanged_note_keeps_after_fingerprint() {
    let sb = Sandbox::new();
    sb.file("a.md", "mine-A");
    let vault = sb.vault();
    let base = fingerprint_of(&vault, "a.md");
    let watchers = Watchers::default();
    let result = rename_entry_watched(&vault, &rename_args("a.md", "b.md"), &watchers).unwrap();
    let moved = &result.moved[0];
    assert_eq!(moved.after, fingerprint_of(&vault, "b.md"));
    let outcome = save_note_in(
        &vault,
        &SaveNoteArgs {
            path: vp("b.md"),
            text: "mine-A edited".into(),
            bom: false,
            expected: Some(fingerprint_after_move(&base, moved)),
        },
        &mut NoHooks,
    )
    .unwrap();
    assert!(matches!(outcome, SaveOutcome::Saved { .. }), "{outcome:?}");
}
