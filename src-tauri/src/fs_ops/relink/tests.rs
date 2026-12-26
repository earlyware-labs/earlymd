//! 名前変更・移動時のリンクの一括書き換え（A6）の単体テスト。
//!
//! ファイルはすべてテスト用の一時フォルダ（`%TEMP%\earlymd-a6-relink-*`。既存のものを再利用せず排他的に作る）の
//! 中に作り、終わったら消す。監視は OS の通知を読まない処理役だけ（`WatchSession::start_detached`）を使い、
//! 送り先を索引の更新（B4 の `IndexedSink`）で包む（製品と同じつなぎ方）。外部の変更は監視に知られないので、
//! 索引の指紋とディスクが食い違った状態を作れる。

use super::*;
use crate::fs_ops::entries::{rename_entry_linked, rename_entry_linked_with};
use crate::index::sync::IndexedSink;
use crate::index::{backlinks_in, IndexSink};
use crate::ipc::commands::{LinkEdit, OpenNoteEdits, RenameEntryArgs, RenameResult};
use crate::ipc::events::{IndexReadyPayload, VaultChangedPayload, VaultRescanPayload};
use crate::ipc::types::{LineRef, OpenNote};
use crate::watcher::{EventSink, WatchSession};
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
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

/// テスト用の一時フォルダ（排他的に作る）。中に `vault` を作る。落とすと全体を消す
struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Sandbox {
        for _ in 0..16 {
            let base = std::env::temp_dir().join(format!(
                "earlymd-a6-relink-{}-{}",
                std::process::id(),
                token()
            ));
            match fs::create_dir(&base) {
                Ok(()) => {
                    fs::create_dir(base.join("vault")).unwrap();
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

    fn write(&self, rel: &str, bytes: &[u8]) {
        let path = self.path(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn bytes(&self, rel: &str) -> Vec<u8> {
        fs::read(self.path(rel)).unwrap()
    }

    fn text(&self, rel: &str) -> String {
        String::from_utf8(self.bytes(rel)).unwrap()
    }

    /// Vault の中に残った一時ファイル・バックアップ・競合コピー
    fn leftovers(&self) -> Vec<String> {
        let mut found = Vec::new();
        let mut pending = vec![self.path("")];
        while let Some(dir) = pending.pop() {
            for e in fs::read_dir(dir).unwrap() {
                let e = e.unwrap();
                let name = e.file_name().to_string_lossy().into_owned();
                if e.file_type().unwrap().is_dir() {
                    pending.push(e.path());
                } else if name.ends_with(".tmp") || name.ends_with(".bak") || name.contains("(競合")
                {
                    found.push(name);
                }
            }
        }
        found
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

struct ReadySink(mpsc::Sender<IndexReadyPayload>);

impl IndexSink for ReadySink {
    fn ready(&self, payload: IndexReadyPayload) {
        let _ = self.0.send(payload);
    }
}

/// 開いた Vault・作り終えた索引・監視（索引の更新で包んだもの）
struct Env {
    sb: Sandbox,
    vault: Arc<Vault>,
    indexes: Indexes,
    watchers: Watchers,
    recorder: Recorder,
}

impl Env {
    fn open(sb: Sandbox) -> Env {
        let vault = Arc::new(Vault::open(sb.path("").to_str().unwrap()).unwrap());
        let entries = vault.scan().unwrap().entries;
        let indexes = Indexes::default();
        let (tx, rx) = mpsc::channel();
        indexes.start(Arc::clone(&vault), entries.clone(), Box::new(ReadySink(tx)));
        rx.recv_timeout(Duration::from_secs(10)).unwrap();
        let recorder = Recorder::default();
        let sink = IndexedSink::new(Box::new(recorder.clone()), indexes.clone());
        let session = WatchSession::start_detached(Arc::clone(&vault), Box::new(sink)).unwrap();
        let watchers = Watchers::default();
        watchers.switch(Some(session), &entries);
        Env {
            sb,
            vault,
            indexes,
            watchers,
            recorder,
        }
    }

    fn rename(
        &self,
        from: &str,
        to: &str,
        open_notes: Vec<OpenNote>,
    ) -> Result<RenameResult, IpcError> {
        rename_entry_linked(
            &self.vault,
            &rename_args(from, to, open_notes),
            &self.watchers,
            &self.indexes,
        )
    }

    fn rename_with(
        &self,
        from: &str,
        to: &str,
        hooks: &mut dyn RelinkHooks,
    ) -> Result<RenameResult, IpcError> {
        rename_entry_linked_with(
            &self.vault,
            &rename_args(from, to, Vec::new()),
            &self.watchers,
            &self.indexes,
            hooks,
        )
    }

    fn retry(&self, from: &str, to: &str, notes: &[&str]) -> Result<LinkUpdateReport, IpcError> {
        let args = UpdateLinksArgs {
            from: vp(from),
            to: vp(to),
            notes: notes.iter().map(|n| vp(n)).collect(),
            open_notes: Vec::new(),
        };
        update_links_in(
            &self.vault,
            &args,
            &self.watchers,
            &self.indexes,
            &mut NoRelinkHooks,
        )
    }

    fn backlinks(&self, path: &str) -> Vec<String> {
        backlinks_in(&self.vault, &self.indexes, &vp(path))
            .unwrap()
            .into_iter()
            .map(|s| s.path.0)
            .collect()
    }
}

fn rename_args(from: &str, to: &str, open_notes: Vec<OpenNote>) -> RenameEntryArgs {
    RenameEntryArgs {
        from: vp(from),
        to: vp(to),
        update_links: true,
        open_notes,
    }
}

fn report(result: &RenameResult) -> &LinkUpdateReport {
    result.link_update.as_ref().unwrap()
}

fn paths(v: &[VaultPath]) -> Vec<&str> {
    v.iter().map(|p| p.0.as_str()).collect()
}

fn issues(r: &LinkUpdateReport) -> Vec<(&str, LinkUpdateSkipReason)> {
    r.not_updated
        .iter()
        .map(|i| (i.path.0.as_str(), i.reason.clone()))
        .collect()
}

// ───────────── 書き換え ─────────────

/// 閉じているノートは改行コード・BOM を保ってリンクの部分だけ書き換え、開いているノートは書き換えずに編集を返す。
/// 同じノートに複数・同じ行に複数のリンク、見出し・別名・埋め込み・参照形式・相対パスを含める
#[test]
fn rename_rewrites_closed_notes_keeping_eol_and_bom() {
    let sb = Sandbox::new();
    sb.write("b.md", "# B\n".as_bytes());
    sb.write(
        "n.md",
        "\u{feff}前 [[b]] と [[b#見出し|別名]] と [x](b.md)\r\n![[b]]\n\r\n[参照][id]\r\n\r\n[id]: ./b.md\r\n終わり"
            .as_bytes(),
    );
    sb.write("sub/rel.md", "[相対](../b.md)\n[[無関係]]\n".as_bytes());
    sb.write("open.md", "[[b]] を参照\n".as_bytes());
    sb.write("other.md", "[[c]]\n".as_bytes());
    let env = Env::open(sb);
    let before_open = env.sb.bytes("open.md");

    let result = env
        .rename(
            "b.md",
            "フォルダ/新しい名前.md",
            vec![OpenNote {
                path: vp("open.md"),
                unsaved_text: None,
            }],
        )
        .unwrap_err();
    // 移動先のフォルダが無い：何も移動せず、何も書き換えない
    assert!(matches!(result, IpcError::NotFound { .. }), "{result:?}");
    assert!(env.sb.path("b.md").exists());
    assert!(env.sb.text("n.md").contains("[[b]]"));

    fs::create_dir(env.sb.path("フォルダ")).unwrap();
    let result = env
        .rename(
            "b.md",
            "フォルダ/新しい名前.md",
            vec![OpenNote {
                path: vp("open.md"),
                unsaved_text: None,
            }],
        )
        .unwrap();
    assert_eq!(result.moved.len(), 1);
    let r = report(&result);
    assert_eq!(paths(&r.rewritten), ["n.md", "sub/rel.md"]);
    assert!(r.not_updated.is_empty(), "{:?}", r.not_updated);
    assert_eq!(
        env.sb.bytes("n.md"),
        "\u{feff}前 [[新しい名前]] と [[新しい名前#見出し|別名]] と [x](新しい名前.md)\r\n![[新しい名前]]\n\r\n[参照][id]\r\n\r\n[id]: ./フォルダ/新しい名前.md\r\n終わり"
            .as_bytes()
    );
    assert_eq!(
        env.sb.text("sub/rel.md"),
        "[相対](../フォルダ/新しい名前.md)\n[[無関係]]\n"
    );
    // 開いているノートはディスクを書き換えず、画面が当てはめる編集を返す
    assert_eq!(env.sb.bytes("open.md"), before_open);
    assert_eq!(
        r.open_note_edits,
        vec![OpenNoteEdits {
            path: vp("open.md"),
            edits: vec![LinkEdit {
                at: LineRef {
                    line: 1,
                    line_text: "[[b]] を参照".into(),
                },
                original: "[[b]] を参照".into(),
                replacement: "[[新しい名前]] を参照".into(),
            }],
        }]
    );
    assert_eq!(env.sb.text("other.md"), "[[c]]\n");
    assert!(env.sb.leftovers().is_empty(), "{:?}", env.sb.leftovers());

    // 通知：名前変更と、Rust が書き換えたノートの modified（どれも app）
    let changes = env.recorder.wait_for(3);
    assert!(changes.iter().any(|c| matches!(
        c,
        VaultChange::Renamed {
            origin: ChangeOrigin::App,
            ..
        }
    )));
    let mut modified: Vec<&str> = changes
        .iter()
        .filter_map(|c| match c {
            VaultChange::Modified {
                path,
                origin: ChangeOrigin::App,
                ..
            } => Some(path.0.as_str()),
            _ => None,
        })
        .collect();
    modified.sort();
    assert_eq!(modified, ["n.md", "sub/rel.md"]);
    // 索引も書き換えた内容になっている（バックリンクが新しいパスで引ける。開いているノートは画面が書き換えて
    // 保存するまで古いリンクのまま）
    assert_eq!(
        env.backlinks("フォルダ/新しい名前.md"),
        ["n.md", "sub/rel.md"].map(String::from)
    );
}

/// フォルダの移動：外からのリンクと、移動したノートから外への相対パスのリンクを書き換える。
/// フォルダの中どうしのリンクは変えない
#[test]
fn folder_move_rewrites_links_into_and_out_of_the_folder() {
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write(
        "f/c.md",
        "[d](d.md) [d2](./d.md) [[f/d]] [up](../b.md)\n".as_bytes(),
    );
    sb.write("f/d.md", "[c](sub/../c.md)\n".as_bytes());
    sb.write("f/img.png", b"\x89PNG");
    sb.write(
        "n.md",
        "[[f/c]] [x](f/c.md) [[c]] ![](f/img.png)\r\n".as_bytes(),
    );
    let env = Env::open(sb);

    let result = env.rename("f", "g", Vec::new()).unwrap();
    assert_eq!(result.moved.len(), 2);
    let r = report(&result);
    assert_eq!(paths(&r.rewritten), ["g/c.md", "n.md"]);
    assert!(r.not_updated.is_empty(), "{:?}", r.not_updated);
    assert_eq!(
        env.sb.text("g/c.md"),
        "[d](d.md) [d2](./d.md) [[g/d]] [up](../b.md)\n"
    );
    assert_eq!(env.sb.text("g/d.md"), "[c](sub/../c.md)\n");
    assert_eq!(
        env.sb.text("n.md"),
        "[[g/c]] [x](g/c.md) [[c]] ![](g/img.png)\r\n"
    );

    // 深い場所へ移す：移動したノートから外への相対パスが変わる
    fs::create_dir_all(env.sb.path("x/y")).unwrap();
    let r = env.rename("g", "x/y/g", Vec::new()).unwrap();
    assert_eq!(paths(&report(&r).rewritten), ["n.md", "x/y/g/c.md"]);
    assert_eq!(
        env.sb.text("x/y/g/c.md"),
        "[d](d.md) [d2](./d.md) [[x/y/g/d]] [up](../../../b.md)\n"
    );
    assert_eq!(
        env.sb.text("n.md"),
        "[[x/y/g/c]] [x](x/y/g/c.md) [[c]] ![](x/y/g/img.png)\r\n"
    );
}

/// `updateLinks` が false なら書き換えず、`linkUpdate` は null。綴りまで同じ名前への変更は空の結果
#[test]
fn without_update_links_or_same_name_nothing_is_rewritten() {
    let sb = Sandbox::new();
    sb.write("a.md", b"a");
    sb.write("link.md", b"[[a]]");
    let env = Env::open(sb);
    let mut args = rename_args("a.md", "b.md", Vec::new());
    args.update_links = false;
    let result = rename_entry_linked(&env.vault, &args, &env.watchers, &env.indexes).unwrap();
    assert_eq!(result.link_update, None);
    assert_eq!(env.sb.text("link.md"), "[[a]]");

    let result = env.rename("b.md", "b.md", Vec::new()).unwrap();
    assert!(result.moved.is_empty());
    assert_eq!(
        result.link_update,
        Some(LinkUpdateReport {
            rewritten: Vec::new(),
            open_note_edits: Vec::new(),
            not_updated: Vec::new(),
            conflict_copies: Vec::new(),
        })
    );
}

// ───────────── 失敗・スキップ ─────────────

/// 書き換えの途中で `hook` を呼ぶ（最初のノートを書き換える直前に 1 回だけ）
struct OnFirst<F: FnMut()>(Option<F>);

impl<F: FnMut()> RelinkHooks for OnFirst<F> {
    fn before_note(&mut self, _path: &VaultPath) {
        if let Some(mut f) = self.0.take() {
            f();
        }
    }
}

/// 書き換えの途中で外部に変更されたノートは書き換えず `fingerprintMismatch`。外部の内容は失わない。
/// それまで・その後のノートは書き換える。外部の変更を索引が知った後に「もう一度試す」と書き換えられる
#[test]
fn external_change_during_rewrite_is_skipped_and_retry_succeeds() {
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("a.md", b"[[b]]\n");
    sb.write("m.md", b"[[b]]\n");
    sb.write("z.md", b"[[b]]\n");
    let env = Env::open(sb);
    let z = env.sb.path("z.md");
    let mut hooks = OnFirst(Some(|| fs::write(&z, "外部で追記\n[[b]]\n").unwrap()));

    let result = env.rename_with("b.md", "c.md", &mut hooks).unwrap();
    let r = report(&result);
    assert_eq!(paths(&r.rewritten), ["a.md", "m.md"]);
    assert_eq!(
        issues(r),
        [("z.md", LinkUpdateSkipReason::FingerprintMismatch)]
    );
    assert_eq!(env.sb.text("a.md"), "[[c]]\n");
    assert_eq!(env.sb.text("z.md"), "外部で追記\n[[b]]\n");
    assert!(env.sb.leftovers().is_empty());

    // 索引が外部の変更を知る前は、もう一度試しても同じ理由で飛ばす
    let again = env.retry("b.md", "c.md", &["z.md"]).unwrap();
    assert_eq!(
        issues(&again),
        [("z.md", LinkUpdateSkipReason::FingerprintMismatch)]
    );
    // 監視の通知の代わりに索引を読み直させる（B4）。その後は書き換えられ、外部の追記も残る
    env.indexes.refresh(&env.vault, &[vp("z.md")]);
    let again = env.retry("b.md", "c.md", &["z.md"]).unwrap();
    assert_eq!(paths(&again.rewritten), ["z.md"]);
    assert!(again.not_updated.is_empty());
    assert_eq!(env.sb.text("z.md"), "外部で追記\n[[c]]\n");
    // 書き換え済みのノートをもう一度試しても何もしない
    let again = env.retry("b.md", "c.md", &["a.md", "z.md"]).unwrap();
    assert!(again.rewritten.is_empty() && again.not_updated.is_empty());
}

/// ノート `target` の保存で、置き換えの直前（指紋の再確認の後）に外部の内容を書き込む差し込み口
struct ExternalWriteBeforeReplace {
    target: PathBuf,
    content: &'static str,
    done: bool,
}

impl crate::fs_ops::SaveHooks for ExternalWriteBeforeReplace {
    fn before_replace(
        &mut self,
        target: &std::path::Path,
        _tmp: &std::path::Path,
        _bak: &std::path::Path,
    ) {
        if !self.done && target.file_name() == self.target.file_name() {
            self.done = true;
            fs::write(target, self.content).unwrap();
        }
    }
}

impl RelinkHooks for ExternalWriteBeforeReplace {
    fn save_hooks(&mut self) -> Option<&mut dyn crate::fs_ops::SaveHooks> {
        Some(self)
    }
}

/// 置き換えの直前に外部で書き換えられたノート（`savedWithConflictCopy`）は、書き換えたノートとして `rewritten` に
/// 入れ、外部の内容を残した競合コピーのパスを `conflictCopies` で知らせる（Q3 の 4 章の 2。F1）
#[test]
fn conflict_copy_during_rewrite_is_reported() {
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("a.md", b"[[b]]\n");
    sb.write("m.md", b"[[b]] m\n");
    let env = Env::open(sb);
    let mut hooks = ExternalWriteBeforeReplace {
        target: env.sb.path("m.md"),
        content: "外部の内容\n",
        done: false,
    };
    let result = env.rename_with("b.md", "c.md", &mut hooks).unwrap();
    let r = report(&result);
    assert!(hooks.done, "置き換えの直前の差し込みが呼ばれていない");
    assert_eq!(paths(&r.rewritten), ["a.md", "m.md"]);
    assert!(r.not_updated.is_empty(), "{:?}", r.not_updated);
    assert_eq!(r.conflict_copies.len(), 1, "{:?}", r.conflict_copies);
    let c = &r.conflict_copies[0];
    assert_eq!(c.path.0, "m.md");
    assert!(
        c.copy.0.starts_with("m (競合 ") && c.copy.0.ends_with(").md"),
        "{}",
        c.copy.0
    );
    // ノートは書き換えた内容、外部の内容は競合コピーに残る
    assert_eq!(env.sb.text("m.md"), "[[c]] m\n");
    assert_eq!(env.sb.text(&c.copy.0), "外部の内容\n");
    // 競合のないノートは知らせない
    let plain = env.rename("c.md", "d.md", Vec::new()).unwrap();
    assert!(report(&plain).conflict_copies.is_empty());
}

/// 古い版の応答（`conflictCopies` の無いもの）も読める（互換を壊さない追加。F1）
#[test]
fn link_update_report_without_conflict_copies_still_parses() {
    let old = r#"{"rewritten":["a.md"],"openNoteEdits":[],"notUpdated":[]}"#;
    let r: LinkUpdateReport = serde_json::from_str(old).unwrap();
    assert!(r.conflict_copies.is_empty());
    assert_eq!(paths(&r.rewritten), ["a.md"]);
}

/// 移動したノート自身が書き換えの途中で外部に変更された場合も飛ばす（移動後のパスで知らせる）
#[test]
fn moved_note_changed_externally_is_skipped() {
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("sub/n.md", b"[up](../b.md)\n");
    let env = Env::open(sb);
    fs::create_dir(env.sb.path("deep")).unwrap();
    let moved = env.sb.path("deep/sub/n.md");
    let mut hooks = OnFirst(Some(|| fs::write(&moved, "外部\n[up](../b.md)\n").unwrap()));
    let result = env.rename_with("sub", "deep/sub", &mut hooks).unwrap();
    assert_eq!(
        issues(report(&result)),
        [("deep/sub/n.md", LinkUpdateSkipReason::FingerprintMismatch)]
    );
    assert_eq!(env.sb.text("deep/sub/n.md"), "外部\n[up](../b.md)\n");
}

/// ほかのアプリが使用中で読めない・書けないノートは書き換えず、残りは書き換える。元のファイルは変わらず、
/// 一時ファイルも残らない。使い終わった後に「もう一度試す」と書き換えられる
#[cfg(windows)]
#[test]
fn notes_in_use_are_reported_and_can_be_retried() {
    use std::os::windows::fs::OpenOptionsExt;
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("a.md", b"[[b]]\n");
    sb.write("locked.md", b"[[b]]\n");
    sb.write("readonly.md", b"[[b]]\n");
    let env = Env::open(sb);
    // 読むことも許さない
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(env.sb.path("locked.md"))
        .unwrap();
    // 読むことだけ許す（置き換えで失敗する）
    let read_only = fs::OpenOptions::new()
        .read(true)
        .share_mode(1) // FILE_SHARE_READ
        .open(env.sb.path("readonly.md"))
        .unwrap();

    let result = env.rename("b.md", "c.md", Vec::new()).unwrap();
    let r = report(&result);
    assert_eq!(paths(&r.rewritten), ["a.md"]);
    let got = issues(r);
    assert_eq!(got.len(), 2, "{got:?}");
    assert_eq!(got[0], ("locked.md", LinkUpdateSkipReason::InUse));
    assert_eq!(got[1].0, "readonly.md");
    assert!(
        matches!(
            got[1].1,
            LinkUpdateSkipReason::InUse | LinkUpdateSkipReason::Failed { .. }
        ),
        "{got:?}"
    );
    drop(lock);
    drop(read_only);
    assert_eq!(env.sb.text("locked.md"), "[[b]]\n");
    assert_eq!(env.sb.text("readonly.md"), "[[b]]\n");
    assert!(env.sb.leftovers().is_empty(), "{:?}", env.sb.leftovers());

    let again = env
        .retry("b.md", "c.md", &["locked.md", "readonly.md"])
        .unwrap();
    assert_eq!(paths(&again.rewritten), ["locked.md", "readonly.md"]);
    assert_eq!(env.sb.text("locked.md"), "[[c]]\n");
    assert_eq!(env.sb.text("readonly.md"), "[[c]]\n");
}

/// 書き換えの途中で消えたノートは `notFound`。UTF-8 として正しくないノートは書き換えない
#[test]
fn removed_and_invalid_utf8_notes_are_reported() {
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("a.md", b"[[b]]\n");
    sb.write("bad.md", b"[[b]] \xff\n");
    sb.write("gone.md", b"[[b]]\n");
    let env = Env::open(sb);
    let gone = env.sb.path("gone.md");
    let mut hooks = OnFirst(Some(|| fs::remove_file(&gone).unwrap()));
    let result = env.rename_with("b.md", "c.md", &mut hooks).unwrap();
    let r = report(&result);
    assert_eq!(paths(&r.rewritten), ["a.md"]);
    let got = issues(r);
    assert!(
        matches!(got[0], ("bad.md", LinkUpdateSkipReason::Failed { .. })),
        "{got:?}"
    );
    assert_eq!(got[1], ("gone.md", LinkUpdateSkipReason::NotFound));
    assert_eq!(env.sb.bytes("bad.md"), b"[[b]] \xff\n");
}

/// 単独の CR を含む閉じているノートは、開いているとき（読み取り専用）と同じく書き換えない。理由つきで
/// `notUpdated` に入れ、バイト列は変えない（Q1 の 4 章。F1）
#[test]
fn closed_note_with_lone_cr_is_not_rewritten() {
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("a.md", b"[[b]]\n");
    sb.write("mac.md", b"[[b]] mac\rnext\r");
    let env = Env::open(sb);
    let result = env.rename("b.md", "c.md", Vec::new()).unwrap();
    let r = report(&result);
    assert_eq!(paths(&r.rewritten), ["a.md"]);
    assert_eq!(
        issues(r),
        [(
            "mac.md",
            LinkUpdateSkipReason::Failed {
                message: LONE_CR_MESSAGE.into()
            }
        )]
    );
    assert_eq!(env.sb.bytes("mac.md"), b"[[b]] mac\rnext\r");
    assert!(env.sb.leftovers().is_empty());
    // もう一度試しても同じ（書き換えない）
    let again = env.retry("b.md", "c.md", &["mac.md"]).unwrap();
    assert!(again.rewritten.is_empty());
    assert_eq!(env.sb.bytes("mac.md"), b"[[b]] mac\rnext\r");
}

// ───────────── 受け付けない状態 ─────────────

/// 再走査中・索引の作成中は、何も移動せず書き換えもしない（契約のエラー）
#[test]
fn rescanning_or_building_index_refuses_link_updates() {
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("a.md", b"[[b]]\n");
    let env = Env::open(sb);
    let session = env.vault.info().session;

    env.indexes.rescan_started(session);
    assert_eq!(
        env.rename("b.md", "c.md", Vec::new()).unwrap_err(),
        IpcError::Rescanning
    );
    assert_eq!(
        env.retry("b.md", "a.md", &["a.md"]).unwrap_err(),
        IpcError::Rescanning
    );
    assert!(env.sb.path("b.md").exists() && !env.sb.path("c.md").exists());
    assert_eq!(env.sb.text("a.md"), "[[b]]\n");
    // 再走査が終われば受け付ける
    env.indexes
        .rescan_finished(session, &env.vault.scan().unwrap().entries);
    let result = env.rename("b.md", "c.md", Vec::new()).unwrap();
    assert_eq!(paths(&report(&result).rewritten), ["a.md"]);

    // 索引の作成中
    env.indexes.begin(Arc::clone(&env.vault));
    assert_eq!(
        env.rename("c.md", "d.md", Vec::new()).unwrap_err(),
        IpcError::IndexNotReady
    );
    assert_eq!(
        env.retry("b.md", "c.md", &["a.md"]).unwrap_err(),
        IpcError::IndexNotReady
    );
    assert!(env.sb.path("c.md").exists());
    // リンクを書き換えないなら移動できる
    let mut args = rename_args("c.md", "d.md", Vec::new());
    args.update_links = false;
    assert!(rename_entry_linked(&env.vault, &args, &env.watchers, &env.indexes).is_ok());
}

/// `update_links` のパスの検証：移動先が無ければ `notFound`、Vault の外は `invalidPath`
#[test]
fn update_links_validates_paths() {
    let sb = Sandbox::new();
    sb.write("a.md", b"[[b]]\n");
    let env = Env::open(sb);
    assert!(matches!(
        env.retry("b.md", "c.md", &["a.md"]),
        Err(IpcError::NotFound { .. })
    ));
    assert!(matches!(
        env.retry("b.md", "a.md", &["../x.md"]),
        Err(IpcError::InvalidPath { .. })
    ));
    assert!(matches!(
        env.retry("../b.md", "a.md", &["a.md"]),
        Err(IpcError::InvalidPath { .. })
    ));
}

/// 再試行で、移動元のパスに新しく作られた別のノート（タブで開いて未保存の本文がある）を、移動済みのノートと
/// 取り違えない。閉じている移動済みのノートは、索引の本文で書き換える
#[test]
fn retry_with_a_new_note_open_at_the_old_path() {
    let sb = Sandbox::new();
    sb.write("b.md", "[[b]] 自分\n".as_bytes());
    let env = Env::open(sb);
    let c = env.sb.path("c.md");
    // 移動したノート自身の自己リンクの書き換えを、外部の変更で飛ばさせる
    let mut hooks = OnFirst(Some(|| fs::write(&c, "外部\n[[b]] 自分\n").unwrap()));
    let result = env.rename_with("b.md", "c.md", &mut hooks).unwrap();
    assert_eq!(
        issues(report(&result)),
        [("c.md", LinkUpdateSkipReason::FingerprintMismatch)]
    );
    // 移動元に別の b.md ができ、索引もそれを知った
    env.sb.write("b.md", "新しい b\n".as_bytes());
    env.indexes.refresh(&env.vault, &[vp("b.md"), vp("c.md")]);

    let args = UpdateLinksArgs {
        from: vp("b.md"),
        to: vp("c.md"),
        notes: vec![vp("c.md")],
        open_notes: vec![OpenNote {
            path: vp("b.md"),
            unsaved_text: Some("UNRELATED\n".into()),
        }],
    };
    let r = update_links_in(
        &env.vault,
        &args,
        &env.watchers,
        &env.indexes,
        &mut NoRelinkHooks,
    )
    .unwrap();
    assert_eq!(paths(&r.rewritten), ["c.md"]);
    assert!(r.open_note_edits.is_empty() && r.not_updated.is_empty());
    // 新しい b.md があるので、自己リンクは c.md を一意に指す書き方になる
    assert_eq!(env.sb.text("c.md"), "外部\n[[c]] 自分\n");
    assert_eq!(env.sb.text("b.md"), "新しい b\n");
}

// ───────────── Q3：データ保全試験 ─────────────

/// 読み取り専用属性を付けたノートは置き換えに失敗する（ReplaceFileW）。一括書き換えの途中でそのノートだけを飛ばし、
/// 前後のノートは書き換え、開いているノート（未保存の内容あり）はディスクを書き換えずにエディタの編集として返す。
/// 飛ばしたノートは元のまま・属性もそのまま・一時ファイルも残らない。属性を外して「もう一度試す」と書き換わる
/// （設計書 11.4 の 4・5、15 章のデータ保全試験）
#[cfg(windows)]
#[test]
fn q3_read_only_note_in_the_middle_is_skipped_open_note_untouched() {
    let set_read_only = |path: &std::path::Path, on: bool| {
        let mut perm = fs::metadata(path).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perm.set_readonly(on);
        fs::set_permissions(path, perm).unwrap();
    };
    let sb = Sandbox::new();
    sb.write("b.md", b"");
    sb.write("a.md", b"[[b]]\n");
    sb.write("m.md", b"[[b]] m\r\n");
    sb.write("open.md", b"[[b]] disk\n");
    sb.write("z.md", b"[[b]] z\n");
    let env = Env::open(sb);
    let m = env.sb.path("m.md");
    set_read_only(&m, true);

    let unsaved = "[[b]] disk\n未保存の入力\n".to_string();
    let result = env
        .rename(
            "b.md",
            "c.md",
            vec![OpenNote {
                path: vp("open.md"),
                unsaved_text: Some(unsaved),
            }],
        )
        .unwrap();
    let r = report(&result);
    assert_eq!(paths(&r.rewritten), ["a.md", "z.md"]);
    let got = issues(r);
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(got[0].0, "m.md");
    assert!(
        matches!(
            got[0].1,
            LinkUpdateSkipReason::Failed { .. } | LinkUpdateSkipReason::InUse
        ),
        "{got:?}"
    );
    assert_eq!(env.sb.text("a.md"), "[[c]]\n");
    assert_eq!(env.sb.text("z.md"), "[[c]] z\n");
    assert_eq!(env.sb.text("m.md"), "[[b]] m\r\n");
    assert!(fs::metadata(&m).unwrap().permissions().readonly());
    // 開いているノートはディスクを書き換えず、未保存の本文に当てる編集を返す
    assert_eq!(env.sb.text("open.md"), "[[b]] disk\n");
    assert_eq!(r.open_note_edits.len(), 1, "{:?}", r.open_note_edits);
    assert_eq!(r.open_note_edits[0].path, vp("open.md"));
    assert!(env.sb.leftovers().is_empty(), "{:?}", env.sb.leftovers());

    set_read_only(&m, false);
    let again = env.retry("b.md", "c.md", &["m.md"]).unwrap();
    assert_eq!(paths(&again.rewritten), ["m.md"]);
    assert!(again.not_updated.is_empty());
    assert_eq!(env.sb.text("m.md"), "[[c]] m\r\n");
}
