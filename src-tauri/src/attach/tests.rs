//! 添付ファイルの保存・既定のアプリで開く・外部 URL を開く（C4）の単体テスト。
//!
//! ファイルはすべてテスト用の一時フォルダ（`%TEMP%\earlymd-c4-attach-*`。既存のものを再利用せず排他的に作る）の
//! 中に作り、終わったら消す。既定のアプリ・ブラウザは起動しない（開く処理を差し替えて、呼ばれたかを記録する）。

use super::*;
use crate::ipc::events::{VaultChangedPayload, VaultRescanPayload};
use crate::ipc::types::FileEntry;
use crate::watcher::{EventSink, WatchSession};
use std::cell::RefCell;
use std::path::PathBuf;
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
                "earlymd-c4-attach-{}-{}",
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
        fs::create_dir_all(self.path(rel)).unwrap();
    }

    fn file(&self, rel: &str, bytes: &[u8]) {
        let path = self.path(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn bytes(&self, rel: &str) -> Vec<u8> {
        fs::read(self.path(rel)).unwrap()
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

    fn vault(&self) -> Arc<Vault> {
        Arc::new(Vault::open(self.base.join("vault").to_str().unwrap()).unwrap())
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // remove_dir_all はリンクを辿らずにリンクそのものを消す
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn vp(s: &str) -> VaultPath {
    VaultPath(s.into())
}

/// 添付フォルダの設定値で保存する
fn save(vault: &Vault, folder: &str, name: &str, bytes: &[u8]) -> Result<VaultPath, IpcError> {
    let plan = plan_folder(vault, folder)?;
    save_attachment_in(vault, &plan, name, bytes).map(|s| s.path)
}

/// ジャンクションを作る（権限は要らない）。作れなければテストを失敗させる
fn junction(link: &Path, target: &Path) {
    let out = std::process::Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(link)
        .arg(target)
        .output()
        .expect("mklink を実行できる");
    assert!(
        out.status.success(),
        "ジャンクションを作れない：{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

/// 開く処理の差し替え：呼ばれたパス・URL を記録し、実際には何も起動しない
#[derive(Default)]
struct Launcher {
    files: RefCell<Vec<PathBuf>>,
    urls: RefCell<Vec<String>>,
}

impl Launcher {
    fn open_file(&self) -> impl Fn(&Path) -> io::Result<()> + '_ {
        |p: &Path| {
            self.files.borrow_mut().push(p.to_path_buf());
            Ok(())
        }
    }

    fn open_url(&self) -> impl Fn(&str) -> io::Result<()> + '_ {
        |u: &str| {
            self.urls.borrow_mut().push(u.to_string());
            Ok(())
        }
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

// ───────────── save_attachment：名前の付け方・連番・上書きしない ─────────────

#[test]
fn save_creates_folder_and_file() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    let path = save(
        &vault,
        "attachments",
        "Pasted image 20261115123456.png",
        b"PNG1",
    )
    .unwrap();
    assert_eq!(path, vp("attachments/Pasted image 20261115123456.png"));
    assert_eq!(
        sb.bytes("attachments/Pasted image 20261115123456.png"),
        b"PNG1"
    );
    // 一時ファイルが残っていない
    assert_eq!(
        sb.names("attachments"),
        vec!["Pasted image 20261115123456.png"]
    );
}

/// 新しく付ける名前の規則（設計書 6.4。O1）：元の名前が空白・`~$` で始まる添付は、その先頭を取り除いた名前で保存する。
/// 取り除くと名前が残らないものは保存しない。そのような名前の添付フォルダは作らない
#[test]
fn save_strips_unsyncable_prefix() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    assert_eq!(
        save(&vault, "attachments", " 図.png", b"a").unwrap(),
        vp("attachments/図.png")
    );
    assert_eq!(
        save(&vault, "attachments", "~$資料.pdf", b"b").unwrap(),
        vp("attachments/資料.pdf")
    );
    // 繰り返し・組み合わせも取り除き、同名があれば連番
    assert_eq!(
        save(&vault, "attachments", " ~$ ~$図.png", b"c").unwrap(),
        vp("attachments/図 1.png")
    );
    // 途中の空白・`~$` はそのまま
    assert_eq!(
        save(&vault, "attachments", "a ~$b.png", b"d").unwrap(),
        vp("attachments/a ~$b.png")
    );
    assert!(matches!(
        save(&vault, "attachments", " ~$", b"e"),
        Err(IpcError::InvalidPath { .. })
    ));
    assert_eq!(
        sb.names("attachments"),
        vec!["a ~$b.png", "図 1.png", "図.png", "資料.pdf"]
    );
    // 添付フォルダの設定値で、新しく作るフォルダの名前が空白で始まるなら作らない
    assert!(matches!(
        save(&vault, " 添付", "x.png", b"f"),
        Err(IpcError::InvalidSettings { .. })
    ));
    assert!(!sb.path(" 添付").exists());
    // OneDrive・SharePoint で使えない名前の添付は保存しない
    // 拒むときの path は受け取った元の名前のまま（先頭を取り除く前）
    for name in ["desktop.ini", "a_vti_.png", " ~$desktop.ini"] {
        assert_eq!(
            save(&vault, "attachments", name, b"g").map(|_| ()),
            Err(IpcError::InvalidPath {
                path: name.into(),
                violation: PathViolation::UnsyncableName,
            }),
            "{name}"
        );
    }
}

/// 添付フォルダの新しく作るすべての要素を、何かを作る前に調べる。最初・途中・最後の要素で拒んでも
/// 新しいフォルダは 1 つも残らない。既にある同名のフォルダは使える
#[test]
fn attachment_folder_is_checked_before_creating_anything() {
    let sb = Sandbox::new();
    sb.file("既存/~$古い/a.png", b"x");
    let vault = sb.vault();
    for folder in [
        "~$添付/画像",
        "新規/~$添付",
        "新規/中/ 末尾",
        "新規/desktop.ini",
    ] {
        assert!(
            matches!(
                save(&vault, folder, "x.png", b"f"),
                Err(IpcError::InvalidSettings { .. })
            ),
            "{folder}"
        );
    }
    assert!(!sb.path("~$添付").exists());
    assert!(!sb.path("新規").exists());
    // 既にある名前のフォルダは（新しく作らないので）そのまま使える
    assert_eq!(
        save(&vault, "既存/~$古い", "y.png", b"y").unwrap(),
        vp("既存/~$古い/y.png")
    );
    // 既にあるフォルダの下に新しく作る要素だけを調べる
    assert!(matches!(
        save(&vault, "既存/~$古い/ 新", "z.png", b"z"),
        Err(IpcError::InvalidSettings { .. })
    ));
    assert!(!sb.path("既存/~$古い/ 新").exists());
}

#[test]
fn save_numbers_duplicates_without_overwriting() {
    let sb = Sandbox::new();
    sb.file("attachments/image.png", b"old");
    let vault = sb.vault();
    assert_eq!(
        save(&vault, "attachments", "image.png", b"new1").unwrap(),
        vp("attachments/image 1.png")
    );
    assert_eq!(
        save(&vault, "attachments", "image.png", b"new2").unwrap(),
        vp("attachments/image 2.png")
    );
    // 大文字・小文字だけ違う名前も同名として扱う（NTFS は区別しない）
    assert_eq!(
        save(&vault, "attachments", "IMAGE.PNG", b"new3").unwrap(),
        vp("attachments/IMAGE 3.PNG")
    );
    // 既存のファイルは上書きしない
    assert_eq!(sb.bytes("attachments/image.png"), b"old");
    assert_eq!(sb.bytes("attachments/image 1.png"), b"new1");
    assert_eq!(sb.bytes("attachments/image 2.png"), b"new2");
    assert_eq!(
        sb.names("attachments"),
        vec!["IMAGE 3.PNG", "image 1.png", "image 2.png", "image.png"]
    );
}

#[test]
fn save_skips_names_shadowed_by_md_note() {
    let sb = Sandbox::new();
    // `a.png.md` があると `![[attachments/a.png]]` はノートに解決されるので、`a.png` を使わない
    sb.file("attachments/a.png.md", b"note");
    // 大文字・小文字だけ違う `.MD` も同じ（次の番号の候補も飛ばす）
    sb.file("attachments/A 1.PNG.MD", b"note");
    let vault = sb.vault();
    assert_eq!(
        save(&vault, "attachments", "a.png", b"img").unwrap(),
        vp("attachments/a 2.png")
    );
    assert!(!sb.path("attachments/a.png").exists());
    // `.md` で終わる名前は `.md.md` を気にしない
    sb.file("attachments/x.md.md", b"note");
    assert_eq!(
        save(&vault, "attachments", "x.md", b"n").unwrap(),
        vp("attachments/x.md")
    );
    // 最上位でも同じ
    sb.file("b.pdf.md", b"note");
    assert_eq!(save(&vault, "", "b.pdf", b"p").unwrap(), vp("b 1.pdf"));
}

/// 保存した添付を、Vault を走査して作った索引（B2 の Index）で解決すると、保存先だけが返ること
fn assert_resolves(vault: &Vault, saved: &VaultPath) {
    use crate::ipc::commands::ResolveLinkArgs;
    use crate::ipc::types::LinkKind;
    let scan = vault.scan().unwrap();
    let index = crate::index::build(vault, &scan.entries);
    // D6 が挿入する形：Vault の最上位からのパスの Wiki リンク（`![[...]]`）
    let r = index.resolve_link(&ResolveLinkArgs {
        target: saved.0.clone(),
        kind: LinkKind::Wiki,
        source: vp("note.md"),
    });
    assert_eq!(r.candidates, vec![saved.clone()], "{}", saved.0);
}

fn assert_linkable_name(saved: &VaultPath) {
    let name = saved.0.rsplit('/').next().unwrap_or_default();
    assert!(
        utf16_len(name) <= MAX_LINKABLE_ATTACHMENT_UTF16,
        "{} 単位：{name}",
        utf16_len(name)
    );
}

#[test]
fn long_names_shadowed_by_md_still_resolve() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    // 251・252 単位の元の名前 ＋ 大文字の `.MD` のノート（254・255 単位）
    for len in [251usize, 252] {
        let name = format!("{}.png", "a".repeat(len - 4));
        let folder = format!("f{len}");
        sb.file(&format!("{folder}/{name}.MD"), b"note");
        let saved = save(&vault, &folder, &name, b"img").unwrap();
        assert_eq!(saved, vp(&format!("{folder}/{} 1.png", "a".repeat(246))));
        assert_linkable_name(&saved);
        assert_resolves(&vault, &saved);
    }
}

#[test]
fn long_names_with_carried_sequence_resolve() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    // 番号の桁上がり：1〜9 番を、添付そのもの・`.md` 付きのノートで交互に埋める
    let name = format!("{}.pdf", "b".repeat(248));
    sb.file(&format!("attachments/{name}.md"), b"note");
    for n in 1..=9 {
        let candidate = format!("{} {n}.pdf", "b".repeat(246));
        if n % 2 == 0 {
            sb.file(&format!("attachments/{candidate}"), b"old");
        } else {
            sb.file(&format!("attachments/{candidate}.MD"), b"note");
        }
    }
    let saved = save(&vault, "attachments", &name, b"new").unwrap();
    assert_eq!(
        saved,
        vp(&format!("attachments/{} 10.pdf", "b".repeat(245)))
    );
    assert_linkable_name(&saved);
    assert_resolves(&vault, &saved);
    // 既存のファイルは上書きしていない
    assert_eq!(
        sb.bytes(&format!("attachments/{} 2.pdf", "b".repeat(246))),
        b"old"
    );
}

#[test]
fn long_surrogate_names_resolve() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    // サロゲートペア（1 文字 2 単位）：124 文字 ＋ `.png` ＝ 252 単位。`.md` のノートがあると番号が要り、切り詰める
    let name = format!("{}.png", "😀".repeat(124));
    sb.file(&format!("{name}.md"), b"note");
    let saved = save(&vault, "", &name, b"img").unwrap();
    assert_eq!(saved, vp(&format!("{} 1.png", "😀".repeat(123))));
    assert_linkable_name(&saved);
    assert_resolves(&vault, &saved);
    // 奇数の余り（サロゲートペアの途中）では切らない：253 単位の元の名前（"x" ＋ 124 文字 ＋ `.png`）
    let odd = format!("x{}.png", "😀".repeat(124));
    let saved = save(&vault, "", &odd, b"img2").unwrap();
    assert_eq!(saved, vp(&format!("x{}.png", "😀".repeat(123))));
    assert_linkable_name(&saved);
    assert_resolves(&vault, &saved);
}

#[test]
fn truncated_candidates_are_rechecked_for_both_collisions() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    // 255 単位の元の名前は、番号が無くても 252 単位に切り詰める。切り詰めた名前が既にある（大文字違い）、
    // 1 番の切り詰めた名前には `.md` のノートがある → どちらも飛ばして 2 番
    let name = format!("{}.jpg", "c".repeat(251));
    sb.file(&format!("{}.JPG", "C".repeat(248)), b"old");
    sb.file(&format!("{} 1.jpg.md", "c".repeat(246)), b"note");
    let saved = save(&vault, "", &name, b"new").unwrap();
    assert_eq!(saved, vp(&format!("{} 2.jpg", "c".repeat(246))));
    assert_linkable_name(&saved);
    assert_resolves(&vault, &saved);
    assert_eq!(sb.bytes(&format!("{}.JPG", "C".repeat(248))), b"old");
    // 拡張子の無い長い名前：切り詰めた末尾の空白を除く（255 単位 → 252 単位で切ると末尾が空白になる）
    let bare = format!("{} eee", "d".repeat(251));
    let saved = save(&vault, "", &bare, b"bare").unwrap();
    assert_eq!(saved, vp(&"d".repeat(251)));
    assert_resolves(&vault, &saved);
}

#[test]
fn attachment_name_rules() {
    // 短い名前は今までどおり
    assert_eq!(attachment_name("image.png", 0), "image.png");
    assert_eq!(attachment_name("image.png", 3), "image 3.png");
    // `.md` で終わらない名前は 252 単位まで、`.md` で終わる名前は 255 単位まで
    for n in [0u32, 1, 9, 10, 99, 100, 10_000] {
        let png = attachment_name(&format!("{}.png", "x".repeat(251)), n);
        assert!(utf16_len(&png) <= 252 && png.ends_with(".png"), "{png}");
        let md = attachment_name(&format!("{}.md", "x".repeat(252)), n);
        assert!(utf16_len(&md) <= 255 && md.ends_with(".md"), "{md}");
    }
    assert_eq!(
        utf16_len(&attachment_name(&format!("{}.md", "x".repeat(252)), 0)),
        255
    );
}

#[test]
fn save_skips_gaps_and_existing_folders() {
    let sb = Sandbox::new();
    sb.file("a/x.pdf", b"0");
    // 連番の名前のフォルダがあっても上書き・中への保存をしない
    sb.dir("a/x 1.pdf");
    sb.file("a/x 2.pdf", b"2");
    let vault = sb.vault();
    assert_eq!(save(&vault, "a", "x.pdf", b"3").unwrap(), vp("a/x 3.pdf"));
    assert_eq!(sb.bytes("a/x 2.pdf"), b"2");
    assert!(sb.path("a/x 1.pdf").is_dir());
}

#[test]
fn numbered_name_rules() {
    assert_eq!(numbered_name("image.png", 0), "image.png");
    assert_eq!(numbered_name("image.png", 1), "image 1.png");
    assert_eq!(numbered_name("a.b.png", 2), "a.b 2.png");
    assert_eq!(numbered_name("README", 3), "README 3");
    assert_eq!(numbered_name(".png", 1), " 1.png");
    // 長い名前は拡張子と番号を残して前を切る（255 UTF-16 単位以内）
    let long = format!("{}.png", "あ".repeat(251));
    assert_eq!(utf16_len(&long), 255);
    let n = numbered_name(&long, 12);
    assert_eq!(utf16_len(&n), 255);
    assert!(n.ends_with(" 12.png"), "{n}");
    // サロゲートペアの途中で切らない
    let emoji = format!("{}.png", "😀".repeat(125));
    let n = numbered_name(&emoji, 1);
    assert!(utf16_len(&n) <= 255);
    assert!(n.ends_with(" 1.png"));
}

#[test]
fn save_long_name_is_numbered_within_limit() {
    let sb = Sandbox::new();
    // `.md` で終わらない名前は 252 単位まで（`.md` を付けた名前が 255 を超えるとリンク解決できないため）
    let long = format!("{}.png", "x".repeat(251));
    let fitted = format!("{}.png", "x".repeat(248));
    let vault = sb.vault();
    assert_eq!(save(&vault, "", &long, b"1").unwrap(), vp(&fitted));
    let second = save(&vault, "", &long, b"2").unwrap();
    assert_eq!(second, vp(&format!("{} 1.png", "x".repeat(246))));
    assert_eq!(utf16_len(&second.0), 252);
    assert_eq!(sb.bytes(&fitted), b"1");
    // `.md` で終わる名前は 255 単位のまま
    let note = format!("{}.md", "y".repeat(252));
    assert_eq!(save(&vault, "", &note, b"3").unwrap(), vp(&note));
}

#[test]
fn save_to_vault_root_and_nested_folder() {
    let sb = Sandbox::new();
    sb.dir("Files");
    let vault = sb.vault();
    // 空文字列は Vault の最上位
    assert_eq!(save(&vault, "", "a.png", b"r").unwrap(), vp("a.png"));
    // 設定の綴り・区切りによらず、実体の綴りで返す。無い途中のフォルダも作る
    assert_eq!(
        save(&vault, "files\\img/./sub/", "b.png", b"n").unwrap(),
        vp("Files/img/sub/b.png")
    );
    assert_eq!(sb.bytes("Files/img/sub/b.png"), b"n");
}

#[test]
fn save_rejects_invalid_folder_setting() {
    let sb = Sandbox::new();
    sb.dir(".obsidian");
    sb.file("note.md", b"x");
    junction(&sb.path("out"), &sb.base.join("outside"));
    let vault = sb.vault();
    for folder in [
        "../outside",
        ".obsidian",
        ".obsidian/attachments",
        "C:/Windows",
        "a:b",
        "out",
        "out/sub",
        "note.md",
        "note.md/sub",
    ] {
        assert!(
            matches!(
                save(&vault, folder, "x.png", b"1"),
                Err(IpcError::InvalidSettings { .. })
            ),
            "{folder}"
        );
    }
    // Vault の外にも `.obsidian` にも何も作っていない
    assert!(sb.names("../outside").is_empty());
    assert!(sb.names(".obsidian").is_empty());
    assert_eq!(sb.bytes("note.md"), b"x");
}

#[test]
fn save_rejects_invalid_file_name() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    for name in [
        "",
        ".",
        "..",
        "../x.png",
        "a/b.png",
        "a\\b.png",
        "x.png:evil",
        "x.png.",
        "x.png ",
        "con.png",
        "a<b.png",
        ".obsidian",
    ] {
        assert!(
            matches!(
                save(&vault, "attachments", name, b"1"),
                Err(IpcError::InvalidPath { .. })
            ),
            "{name:?}"
        );
    }
    // 何も作っていない（フォルダも作らない）
    assert!(!sb.path("attachments").exists());
    assert!(sb.names("../outside").is_empty());
}

#[test]
fn header_is_percent_decoded() {
    let name = "図 1+%.png";
    // encodeURIComponent("図 1+%.png")
    let encoded = "%E5%9B%B3%201%2B%25.png";
    assert_eq!(
        attachment_args(Some(encoded.as_bytes())).unwrap().file_name,
        name
    );
    assert!(matches!(
        attachment_args(None),
        Err(IpcError::Internal { .. })
    ));
    for bad in ["%E5%9B", "%zz", "%4"] {
        assert!(
            matches!(
                attachment_args(Some(bad.as_bytes())),
                Err(IpcError::Internal { .. })
            ),
            "{bad}"
        );
    }
}

#[test]
fn save_notifies_app_created() {
    let sb = Sandbox::new();
    let vault = sb.vault();
    let (watchers, recorder) = watched(&vault);
    let plan = plan_folder(&vault, "att/img").unwrap();
    // 作る一番上のフォルダを監視に知らせる
    assert_eq!(plan.watch, vp("att"));
    let op = watchers.begin(&vault, std::slice::from_ref(&plan.watch));
    let path = save_attachment_watched(&vault, &plan, "p.png", b"1", op).unwrap();
    assert_eq!(path, vp("att/img/p.png"));
    assert_eq!(
        recorder.wait_for(3),
        vec![
            VaultChange::Created {
                path: vp("att"),
                kind: EntryKind::Folder,
                origin: ChangeOrigin::App,
                created: None,
                modified: None,
            },
            VaultChange::Created {
                path: vp("att/img"),
                kind: EntryKind::Folder,
                origin: ChangeOrigin::App,
                created: None,
                modified: None,
            },
            VaultChange::Created {
                path: vp("att/img/p.png"),
                kind: EntryKind::File,
                origin: ChangeOrigin::App,
                created: None,
                modified: None,
            },
        ]
    );
    // フォルダがあれば、添付フォルダそのものを知らせる
    assert_eq!(plan_folder(&vault, "att/img").unwrap().watch, vp("att/img"));
}

// ───────────── open_attachment：拡張子の許可リスト ─────────────

#[test]
fn open_allows_listed_extensions() {
    let sb = Sandbox::new();
    let names = [
        "a.pdf", "a.txt", "a.csv", "a.docx", "a.xlsx", "a.pptx", "a.png", "a.jpg", "a.jpeg",
        "a.gif", "a.webp", "a.bmp", "a.svg", "a.mp3", "a.wav", "a.mp4", "B.PDF", "c.Jpeg",
        "d.e.pdf",
    ];
    for name in names {
        sb.file(&format!("files/{name}"), b"x");
    }
    let vault = sb.vault();
    let launcher = Launcher::default();
    for name in names {
        assert_eq!(
            open_attachment_in(&vault, &vp(&format!("files/{name}")), &launcher.open_file())
                .unwrap(),
            OpenAttachmentOutcome::Opened,
            "{name}"
        );
    }
    let opened = launcher.files.borrow();
    assert_eq!(opened.len(), names.len());
    // 開くのは検証した実体のパスを、Shell に渡す形（`\\?\` を外した形）にしたもの。通常のパスとして
    // 開き直しても同じ内容（同じファイル）になる
    let plain_root = crate::fs_ops::shell::plain_path(vault.root());
    for p in opened.iter() {
        assert!(p.starts_with(&plain_root), "{}", p.display());
        assert!(!p.to_string_lossy().starts_with(r"\\?\"), "{}", p.display());
        assert_eq!(fs::read(p).unwrap(), b"x");
    }
}

#[test]
fn open_refuses_unlisted_extensions() {
    let sb = Sandbox::new();
    let names = [
        // 実行形式・スクリプト
        "a.exe",
        "a.com",
        "a.bat",
        "a.cmd",
        "a.ps1",
        "a.vbs",
        "a.js",
        "a.jse",
        "a.wsf",
        "a.msi",
        "a.scr",
        "a.hta",
        "a.cpl",
        "a.jar",
        "a.reg",
        "a.dll", // ショートカット・移動
        "a.lnk",
        "a.url",
        "a.website",
        "a.library-ms",
        "a.searchConnector-ms",
        // マクロ付き Office・HTML など
        "a.docm",
        "a.xlsm",
        "a.pptm",
        "a.html",
        "a.htm",
        "a.mht",
        "a.xml",
        "a.md",
        "a.zip",
        "a.iso", // 拡張子が無い・許可の拡張子の後ろに別の拡張子
        "noext",
        "a.pdf.exe",
        "a.png.lnk", // 似ているが違う（全角・余計な文字）
        "a.ｐｄｆ",
        "a.pdfx",
        "a.p df",
        "a.pdf_",
    ];
    for name in names {
        sb.file(&format!("files/{name}"), b"x");
    }
    let vault = sb.vault();
    let launcher = Launcher::default();
    for name in names {
        let outcome =
            open_attachment_in(&vault, &vp(&format!("files/{name}")), &launcher.open_file())
                .unwrap();
        assert!(
            matches!(outcome, OpenAttachmentOutcome::UnsupportedType { .. }),
            "{name}: {outcome:?}"
        );
    }
    assert_eq!(
        open_attachment_in(&vault, &vp("files/a.EXE"), &launcher.open_file()).unwrap(),
        OpenAttachmentOutcome::UnsupportedType {
            extension: "exe".into()
        }
    );
    assert_eq!(
        open_attachment_in(&vault, &vp("files/noext"), &launcher.open_file()).unwrap(),
        OpenAttachmentOutcome::UnsupportedType {
            extension: String::new()
        }
    );
    assert!(launcher.files.borrow().is_empty(), "何も開いていない");
}

#[test]
fn open_blocks_name_tricks() {
    let sb = Sandbox::new();
    sb.file("files/a.exe", b"MZ");
    sb.file("files/a.pdf", b"%PDF");
    let vault = sb.vault();
    let launcher = Launcher::default();
    // 末尾の `.`・空白、代替データストリーム、予約名、`.obsidian`、Vault の外はパス検証で拒否する
    for path in [
        "files/a.exe.",
        "files/a.exe ",
        "files/a.pdf.",
        "files/a.pdf ",
        "files/a.pdf::$DATA",
        "files/a.exe:x.pdf",
        "files/a.pdf:evil.exe",
        "files/con.pdf",
        "files/a.exe\u{0}.pdf",
        ".obsidian/a.pdf",
        "../outside/a.pdf",
        "C:/Windows/notepad.exe",
    ] {
        assert!(
            matches!(
                open_attachment_in(&vault, &vp(path), &launcher.open_file()),
                Err(IpcError::InvalidPath { .. })
            ),
            "{path:?}"
        );
    }
    // 無いファイル
    assert!(matches!(
        open_attachment_in(&vault, &vp("files/none.pdf"), &launcher.open_file()),
        Err(IpcError::NotFound { .. })
    ));
    assert!(launcher.files.borrow().is_empty(), "何も開いていない");
}

#[test]
fn open_refuses_folders() {
    let sb = Sandbox::new();
    sb.dir("docs.pdf");
    sb.dir("target");
    junction(&sb.path("link.pdf"), &sb.path("target"));
    let vault = sb.vault();
    let launcher = Launcher::default();
    for path in ["docs.pdf", "link.pdf", ""] {
        assert_eq!(
            open_attachment_in(&vault, &vp(path), &launcher.open_file()).unwrap(),
            OpenAttachmentOutcome::UnsupportedType {
                extension: String::new()
            },
            "{path:?}"
        );
    }
    assert!(launcher.files.borrow().is_empty(), "何も開いていない");
}

#[test]
fn extension_check_is_exact() {
    for ok in ["pdf", "PDF", "Pdf", "mp4", "JPEG"] {
        assert!(is_openable_extension(ok), "{ok}");
    }
    // `ı`（U+0131）・`ſ`（U+017F）など、Unicode の大文字・小文字の変換で ASCII に重なる文字も許さない
    for bad in [
        "",
        "exe",
        "pdf ",
        " pdf",
        "pdf.",
        ".pdf",
        "pdf\u{0}",
        "ｐｄｆ",
        "pdf\u{200b}",
        "tıff",
        "ſvg",
        "docm",
        "htm",
    ] {
        assert!(!is_openable_extension(bad), "{bad:?}");
    }
}

/// `.pdf` という名前のシンボリックリンクで `.exe` を開かせない（作るのに開発者モードか管理者が必要）
#[test]
#[ignore]
fn open_refuses_link_to_unlisted_file() {
    let sb = Sandbox::new();
    sb.file("a.exe", b"MZ");
    sb.file("real.pdf", b"%PDF");
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(sb.path("a.exe"), sb.path("doc.pdf"))
            .expect("シンボリックリンクを作れる（開発者モードか管理者が必要）");
        std::os::windows::fs::symlink_file(sb.path("real.pdf"), sb.path("pdf.exe"))
            .expect("シンボリックリンクを作れる");
        std::os::windows::fs::symlink_file(sb.path("real.pdf"), sb.path("ok.pdf"))
            .expect("シンボリックリンクを作れる");
    }
    let vault = sb.vault();
    let launcher = Launcher::default();
    for path in ["doc.pdf", "pdf.exe"] {
        assert!(
            matches!(
                open_attachment_in(&vault, &vp(path), &launcher.open_file()).unwrap(),
                OpenAttachmentOutcome::UnsupportedType { .. }
            ),
            "{path}"
        );
    }
    assert!(launcher.files.borrow().is_empty());
    // 両方とも許可リストなら、実体のパスを開く
    assert_eq!(
        open_attachment_in(&vault, &vp("ok.pdf"), &launcher.open_file()).unwrap(),
        OpenAttachmentOutcome::Opened
    );
    assert_eq!(
        launcher.files.borrow().as_slice(),
        &[crate::fs_ops::shell::plain_path(
            &fs::canonicalize(sb.path("real.pdf")).unwrap()
        )]
    );
}

#[test]
fn open_reports_launch_failure() {
    let sb = Sandbox::new();
    sb.file("a.pdf", b"%PDF");
    let vault = sb.vault();
    let failing = |_: &Path| -> io::Result<()> { Err(io::Error::other("関連付けが無い")) };
    assert!(matches!(
        open_attachment_in(&vault, &vp("a.pdf"), &failing),
        Err(IpcError::Io { .. })
    ));
}

// ───────────── open_external：http・https だけ ─────────────

#[test]
fn external_allows_http_and_https() {
    let launcher = Launcher::default();
    let cases = [
        ("https://example.com/", "https://example.com/"),
        ("http://example.com/a?b=c#d", "http://example.com/a?b=c#d"),
        ("HTTPS://Example.COM", "https://example.com/"),
        ("  https://example.com/x  ", "https://example.com/x"),
        // 日本語・空白・引用符は百分率符号化して渡す（コマンドラインの引数を分けさせない）
        (
            "https://example.com/日本 \"q\"",
            "https://example.com/%E6%97%A5%E6%9C%AC%20%22q%22",
        ),
        ("https://例え.jp/", "https://xn--r8jz45g.jp/"),
        // 資格情報付きの URL は設計書どおりスキームだけで判定する（拒否しない）
        (
            "https://user:pass@example.com/",
            "https://user:pass@example.com/",
        ),
    ];
    for (raw, _) in cases {
        open_external_with(raw, &launcher.open_url()).unwrap();
    }
    let expected: Vec<String> = cases.iter().map(|(_, e)| e.to_string()).collect();
    assert_eq!(*launcher.urls.borrow(), expected);
}

#[test]
fn external_refuses_other_schemes() {
    let launcher = Launcher::default();
    for raw in [
        "javascript:alert(1)",
        "JavaScript:alert(1)",
        " javascript:alert(1)",
        "java\tscript:alert(1)",
        "\u{0}javascript:alert(1)",
        "vbscript:msgbox(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///C:/Windows/System32/calc.exe",
        "file://server/share/x.exe",
        "ftp://example.com/",
        "mailto:a@example.com",
        "ms-settings:",
        "ms-msdt:/id",
        "search-ms:query=x",
        "shell:startup",
        "about:blank",
        "blob:https://example.com/x",
        "http2://example.com/",
        "https+evil://example.com/",
        "C:\\Windows\\System32\\calc.exe",
        "\\\\server\\share\\x.exe",
        "//example.com/",
        "/relative/path",
        "example.com",
        "note.md",
        "",
        "   ",
        "http://",
        "https://",
        "https://exa mple.com/",
        "https://[::1",
    ] {
        assert!(
            matches!(
                open_external_with(raw, &launcher.open_url()),
                Err(IpcError::ForbiddenUrl { ref url }) if url == raw
            ),
            "{raw:?}"
        );
    }
    assert!(launcher.urls.borrow().is_empty(), "何も開いていない");
}

#[test]
fn external_reports_launch_failure() {
    let failing = |_: &str| -> io::Result<()> { Err(io::Error::other("ブラウザが無い")) };
    assert!(matches!(
        open_external_with("https://example.com/", &failing),
        Err(IpcError::Io { .. })
    ));
}

// ───────────── Shell に渡す形・検証の後の差し替え・一時ファイルの後始末 ─────────────

/// 一時フォルダの実体のパス（`\\?\` 付き。末尾の `.` などを含む名前を作るのに使う）
fn verbatim(sb: &Sandbox, rel: &str) -> PathBuf {
    let mut path = fs::canonicalize(&sb.base).unwrap();
    for part in rel.split('/') {
        path.push(part);
    }
    path
}

fn is_invalid(result: Result<OpenAttachmentOutcome, IpcError>, expected: PathViolation) -> bool {
    matches!(result, Err(IpcError::InvalidPath { violation, .. }) if violation == expected)
}

#[test]
fn shell_path_rules() {
    let ok = |s: &str| handle::shell_path(Path::new(s)).map(|p| p.to_string_lossy().into_owned());
    assert_eq!(ok(r"\\?\C:\v\a.pdf").as_deref(), Some(r"C:\v\a.pdf"));
    assert_eq!(
        ok(r"\\?\UNC\srv\share\v\a.pdf").as_deref(),
        Some(r"\\srv\share\v\a.pdf")
    );
    for bad in [
        // 通常のパスでは末尾の `.`・空白が落ちて、別のフォルダを指す
        r"\\?\C:\v.\a.pdf",
        r"\\?\C:\v \a.pdf",
        r"\\?\C:\v\docs..\a.pdf",
        r"\\?\C:\v\a.pdf.",
        // 予約名・禁止文字
        r"\\?\C:\CON\a.pdf",
        r"\\?\C:\v\nul.txt\a.pdf",
        r"\\?\C:\v\a?.pdf",
        // ドライブ文字・UNC 以外、ルートだけ
        r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\a.pdf",
        r"\\?\GLOBALROOT\Device\HarddiskVolume1\a.pdf",
        r"\\?\C:\",
    ] {
        assert_eq!(ok(bad), None, "{bad}");
    }
}

/// Vault のルート `docs.` は `\\?\` を外すと `docs`（Vault の外へのジャンクション）になる
#[test]
fn open_rejects_vault_root_changed_by_plain_path() {
    let sb = Sandbox::new();
    let root = verbatim(&sb, "vault/docs.");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("a.pdf"), b"inside").unwrap();
    fs::write(sb.base.join("outside").join("a.pdf"), b"outside").unwrap();
    junction(&sb.path("docs"), &sb.base.join("outside"));
    let vault = Vault::open(root.to_str().unwrap()).unwrap();
    let launcher = Launcher::default();
    assert!(is_invalid(
        open_attachment_in(&vault, &vp("a.pdf"), &launcher.open_file()),
        PathViolation::InvalidName
    ));
    assert!(launcher.files.borrow().is_empty(), "何も開いていない");
}

/// Vault のルートの祖先に、`\\?\` を外すと意味が変わる名前（末尾の空白）がある
#[test]
fn open_rejects_ancestor_changed_by_plain_path() {
    let sb = Sandbox::new();
    let root = verbatim(&sb, "vault/p /v");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("a.pdf"), b"inside").unwrap();
    fs::create_dir_all(sb.base.join("outside").join("v")).unwrap();
    fs::write(sb.base.join("outside").join("v").join("a.pdf"), b"outside").unwrap();
    junction(&sb.path("p"), &sb.base.join("outside"));
    let vault = Vault::open(root.to_str().unwrap()).unwrap();
    let launcher = Launcher::default();
    assert!(is_invalid(
        open_attachment_in(&vault, &vp("a.pdf"), &launcher.open_file()),
        PathViolation::InvalidName
    ));
    assert!(launcher.files.borrow().is_empty(), "何も開いていない");
}

/// 検証の後に親フォルダを Vault の外へのジャンクションに差し替えても、外のファイルを開かない
#[test]
fn open_rechecks_after_parent_swap() {
    let sb = Sandbox::new();
    sb.file("docs/a.pdf", b"inside");
    fs::write(sb.base.join("outside").join("a.pdf"), b"outside").unwrap();
    let vault = sb.vault();
    let launcher = Launcher::default();
    let swap = |_: &Path| {
        fs::rename(sb.path("docs"), sb.path("docs-old")).unwrap();
        junction(&sb.path("docs"), &sb.base.join("outside"));
    };
    assert!(is_invalid(
        open_attachment_with(&vault, &vp("docs/a.pdf"), &launcher.open_file(), &swap),
        PathViolation::OutsideVault
    ));
    assert!(launcher.files.borrow().is_empty(), "何も開いていない");
}

/// Shell への引き渡しの間は、対象のファイルを消せず、親フォルダも差し替えられない
#[test]
fn open_holds_file_until_launched() {
    let sb = Sandbox::new();
    sb.file("docs/a.pdf", b"inside");
    let vault = sb.vault();
    let attempts = RefCell::new(Vec::new());
    let launch = |p: &Path| -> io::Result<()> {
        attempts.borrow_mut().push((
            fs::rename(sb.path("docs"), sb.path("docs-old")).is_ok(),
            fs::remove_file(sb.path("docs/a.pdf")).is_ok(),
            fs::read(p).ok(),
        ));
        Ok(())
    };
    assert_eq!(
        open_attachment_in(&vault, &vp("docs/a.pdf"), &launch).unwrap(),
        OpenAttachmentOutcome::Opened
    );
    assert_eq!(
        attempts.into_inner(),
        vec![(false, false, Some(b"inside".to_vec()))]
    );
    // 引き渡しが終わればハンドルは閉じている
    fs::rename(sb.path("docs"), sb.path("docs-old")).unwrap();
}

/// フォルダの中身（名前と内容。並べ替え済み）
fn contents(dir: &Path) -> Vec<(String, Vec<u8>)> {
    let mut items: Vec<(String, Vec<u8>)> = fs::read_dir(dir)
        .unwrap()
        .map(|e| {
            let e = e.unwrap();
            (
                e.file_name().to_string_lossy().into_owned(),
                fs::read(e.path()).unwrap_or_default(),
            )
        })
        .collect();
    items.sort();
    items
}

/// 一時ファイルを作る直前に添付フォルダを Vault の外へのジャンクションに差し替えても、
/// 外に中身を書かず、外に作ってしまった自分の一時ファイルだけを消して失敗する
#[test]
fn save_rejects_folder_swapped_before_create() {
    let sb = Sandbox::new();
    sb.dir("attachments");
    fs::write(sb.base.join("outside").join("keep.txt"), b"keep").unwrap();
    let vault = sb.vault();
    let plan = plan_folder(&vault, "attachments").unwrap();
    let hook = |step: SaveStep, _: &Path| -> io::Result<()> {
        if step == SaveStep::Create {
            fs::rename(sb.path("attachments"), sb.path("att-old"))?;
            junction(&sb.path("attachments"), &sb.base.join("outside"));
        }
        Ok(())
    };
    assert!(matches!(
        save_attachment_with(&vault, &plan, "image.png", b"SECRET", &hook),
        Err(IpcError::InvalidSettings { .. })
    ));
    assert_eq!(
        contents(&sb.base.join("outside")),
        vec![("keep.txt".to_string(), b"keep".to_vec())]
    );
    assert!(sb.names("att-old").is_empty());
}

/// 書き込みから名前変更まで（一時ファイルを開いている間）は、添付フォルダを差し替えられない
#[test]
fn save_holds_temp_against_folder_swap() {
    let sb = Sandbox::new();
    sb.dir("attachments");
    let vault = sb.vault();
    let plan = plan_folder(&vault, "attachments").unwrap();
    let swapped = RefCell::new(Vec::new());
    let hook = |step: SaveStep, _: &Path| -> io::Result<()> {
        if step != SaveStep::Create {
            swapped
                .borrow_mut()
                .push(fs::rename(sb.path("attachments"), sb.path("att-old")).is_ok());
        }
        Ok(())
    };
    let saved = save_attachment_with(&vault, &plan, "image.png", b"PNG", &hook).unwrap();
    assert_eq!(saved.path, vp("attachments/image.png"));
    assert_eq!(swapped.into_inner(), vec![false, false, false]);
    assert_eq!(sb.bytes("attachments/image.png"), b"PNG");
    assert_eq!(sb.names("attachments"), vec!["image.png"]);
}

/// 一時ファイルの名前が先に使われていたら、触らずに別の乱数の名前で作り直す
#[test]
fn save_retries_temp_name_collision() {
    let sb = Sandbox::new();
    sb.dir("attachments");
    let vault = sb.vault();
    let plan = plan_folder(&vault, "attachments").unwrap();
    let taken = RefCell::new(Vec::new());
    let hook = |step: SaveStep, tmp: &Path| -> io::Result<()> {
        if step == SaveStep::Create && taken.borrow().is_empty() {
            fs::write(tmp, b"foreign")?;
            taken.borrow_mut().push(tmp.to_path_buf());
        }
        Ok(())
    };
    let saved = save_attachment_with(&vault, &plan, "image.png", b"PNG", &hook).unwrap();
    assert_eq!(saved.path, vp("attachments/image.png"));
    let foreign = taken.into_inner().remove(0);
    let foreign_name = foreign.file_name().unwrap().to_string_lossy().into_owned();
    let mut expected = vec![
        (foreign_name, b"foreign".to_vec()),
        ("image.png".to_string(), b"PNG".to_vec()),
    ];
    expected.sort();
    assert_eq!(contents(&sb.path("attachments")), expected);
}

/// 一時ファイルの名前が重なり続けたら、上限で諦める。先にあったファイルはどれも消さない
#[test]
fn save_gives_up_on_persistent_collision() {
    let sb = Sandbox::new();
    sb.dir("attachments");
    let vault = sb.vault();
    let plan = plan_folder(&vault, "attachments").unwrap();
    let hook = |step: SaveStep, tmp: &Path| -> io::Result<()> {
        if step == SaveStep::Create {
            fs::write(tmp, b"foreign")?;
        }
        Ok(())
    };
    assert!(matches!(
        save_attachment_with(&vault, &plan, "image.png", b"PNG", &hook),
        Err(IpcError::Io { .. })
    ));
    let left = contents(&sb.path("attachments"));
    assert_eq!(left.len(), TEMP_ATTEMPTS);
    assert!(left
        .iter()
        .all(|(name, bytes)| name.ends_with(".tmp") && bytes == b"foreign"));
}

/// 一時ファイルを作れなかった（同名以外の失敗）：その名前のファイルがあっても消さない
#[test]
fn save_create_failure_touches_nothing() {
    let sb = Sandbox::new();
    sb.file("attachments/image.png", b"old");
    let vault = sb.vault();
    let plan = plan_folder(&vault, "attachments").unwrap();
    let hook = |step: SaveStep, tmp: &Path| -> io::Result<()> {
        if step == SaveStep::Create {
            fs::write(tmp, b"foreign")?;
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        Ok(())
    };
    assert!(matches!(
        save_attachment_with(&vault, &plan, "image.png", b"PNG", &hook),
        Err(IpcError::AccessDenied { .. })
    ));
    let left = contents(&sb.path("attachments"));
    assert_eq!(left.len(), 2);
    assert!(left.contains(&("image.png".to_string(), b"old".to_vec())));
    assert!(left
        .iter()
        .any(|(name, bytes)| name.ends_with(".tmp") && bytes == b"foreign"));
}

/// 書き込み・書き出し・名前変更で失敗したら、自分の一時ファイルだけを消す（ほかのファイルは残す）
#[test]
fn save_failure_after_create_removes_only_own_temp() {
    for failing in [SaveStep::Write, SaveStep::Flush, SaveStep::Rename] {
        let sb = Sandbox::new();
        sb.file("attachments/image.png", b"old");
        sb.file("attachments/.image.png.0000000000000000.tmp", b"other");
        let before = contents(&sb.path("attachments"));
        let vault = sb.vault();
        let plan = plan_folder(&vault, "attachments").unwrap();
        let hook = |step: SaveStep, _: &Path| -> io::Result<()> {
            if step == failing {
                return Err(io::Error::other("失敗させる"));
            }
            Ok(())
        };
        assert!(
            matches!(
                save_attachment_with(&vault, &plan, "image.png", b"PNG", &hook),
                Err(IpcError::Io { .. })
            ),
            "{failing:?}"
        );
        assert_eq!(contents(&sb.path("attachments")), before, "{failing:?}");
    }
}

/// 名前を変える直前に同名が作られた：上書きせずに次の番号にする（ハンドルでの名前変更も上書きしない）
#[test]
fn save_rename_does_not_overwrite_racing_file() {
    let sb = Sandbox::new();
    sb.dir("attachments");
    let vault = sb.vault();
    let plan = plan_folder(&vault, "attachments").unwrap();
    let raced = RefCell::new(false);
    let hook = |step: SaveStep, target: &Path| -> io::Result<()> {
        if step == SaveStep::Rename && !raced.replace(true) {
            fs::write(target, b"racing")?;
        }
        Ok(())
    };
    let saved = save_attachment_with(&vault, &plan, "image.png", b"PNG", &hook).unwrap();
    assert_eq!(saved.path, vp("attachments/image 1.png"));
    assert_eq!(
        contents(&sb.path("attachments")),
        vec![
            ("image 1.png".to_string(), b"PNG".to_vec()),
            ("image.png".to_string(), b"racing".to_vec()),
        ]
    );
}
