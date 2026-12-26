//! OneDrive の同期フォルダに置いた Vault の確認（O1）
//!
//! 実物の OneDrive が要るので、ふだんの `cargo test` では動かない（`#[ignore]`）。動かすときは、OneDrive の同期
//! フォルダの中の試験用のフォルダを環境変数 `EARLYMD_ONEDRIVE_TEST_DIR` に指定して、`src-tauri` で次を実行する：
//!
//! ```text
//! cargo test onedrive_ -- --ignored --nocapture --test-threads=1
//! ```
//!
//! 結果の数え方：合格したテストは `RESULT: PASS <名前>` を出す。同期が期限までに済まない
//! （OneDrive・ネットワークの遅れ）ときは `UNDETERMINED（ネットワークのため未判定）` で、前提が成り立たない
//! （環境変数が無い・ファイルが前提の状態にならない）ときは `PRECONDITION（前提の不成立）` で、テストを止める
//! （cargo の表示は FAILED になるが、不合格とは数えず未判定として扱う。合格にも数えない）。それ以外の FAILED が不合格。
//!
//! 各テストは、そのフォルダの下に自分用のフォルダを作り、OneDrive の同期が済むのを待ってから
//! `attrib +U -P`（「空き容量を増やす」。管理者権限は要らない）でファイルをクラウドだけ（プレースホルダー）にして調べる。
//! 試験の中身はクラウドに上がる。作ったフォルダはテストの最後に消す（ごみ箱のテストで送ったものは、Windows の
//! ごみ箱に残る。名前を出力する）。

#![cfg(windows)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use windows_sys::Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW};

use crate::diag_log::DiagSink;
use crate::fs_ops::entries::rename_entry_watched;
use crate::fs_ops::shell::{ShellRecycler, SystemBin};
use crate::fs_ops::trash::{trash_entry_watched, RealFs, TrashEnv};
use crate::fs_ops::{find_leftovers, read_note_in, restore_orphan_backups, save_note_in, NoHooks};
use crate::ipc::commands::{
    RenameEntryArgs, SaveNoteArgs, SaveOutcome, TrashBlockReason, TrashOutcome,
};
use crate::ipc::events::{VaultChange, VaultChangedPayload, VaultRescanPayload};
use crate::ipc::types::{EntryKind, VaultPath};
use crate::vault::{open_and_scan_with, PathUse, Vault};
use crate::watcher::{EventSink, Watchers};

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
/// 再解析タグの「名前の代替」の印（シンボリックリンク・ジャンクションに付く。OneDrive のクラウドファイルには付かない）
/// クラウドファイルの再解析タグ（`IO_REPARSE_TAG_CLOUD_1`〜`_F` は 12〜15 ビット目だけが違う）
const IO_REPARSE_TAG_CLOUD: u32 = 0x9000_001A;
const REPARSE_TAG_NAME_SURROGATE: u32 = 0x2000_0000;

fn vp(s: &str) -> VaultPath {
    VaultPath(s.into())
}

/// 試験用のフォルダ。環境変数が無い・フォルダでなければ、前提の不成立としてテストを止める（合格にしない）
fn test_root() -> PathBuf {
    let Some(dir) = std::env::var_os("EARLYMD_ONEDRIVE_TEST_DIR") else {
        precondition("環境変数 EARLYMD_ONEDRIVE_TEST_DIR（OneDrive の中の試験用のフォルダ）が無い")
    };
    let dir = PathBuf::from(dir);
    if !dir.is_dir() {
        precondition(&format!(
            "EARLYMD_ONEDRIVE_TEST_DIR がフォルダでない: {}",
            dir.display()
        ));
    }
    dir
}

/// 前提が成り立たないので止める（合格にも不合格にも数えない。モジュールの説明）
fn precondition(what: &str) -> ! {
    panic!("PRECONDITION（前提の不成立）: {what}");
}

/// 合格の印（数えるため）
fn passed(name: &str) {
    println!("RESULT: PASS {name}");
}

/// 属性と、FindFirstFileW が返す再解析タグ（再解析ポイントでなければ None）。中身は読まない
fn attrs_and_tag(path: &Path) -> (u32, Option<u32>) {
    let wide: Vec<u16> = path.as_os_str().encode_wide_nul();
    // SAFETY: wide は NUL 終端。data は FindFirstFileW が書く
    unsafe {
        let mut data: WIN32_FIND_DATAW = std::mem::zeroed();
        let h = FindFirstFileW(wide.as_ptr(), &mut data);
        assert!(
            h as isize != -1,
            "FindFirstFileW に失敗: {}",
            path.display()
        );
        FindClose(h);
        let tag =
            (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0).then_some(data.dwReserved0);
        (data.dwFileAttributes, tag)
    }
}

trait EncodeWideNul {
    fn encode_wide_nul(&self) -> Vec<u16>;
}
impl EncodeWideNul for std::ffi::OsStr {
    fn encode_wide_nul(&self) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        self.encode_wide().chain(std::iter::once(0)).collect()
    }
}

/// クラウドだけ（中身がローカルに無い）か。プレースホルダーを隠すモード（ふつうのプロセスの既定）でも
/// `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS` は見える
fn is_cloud_only(path: &Path) -> bool {
    attrs_and_tag(path).0 & FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS != 0
}

// プレースホルダーの見せ方（ntdll。Windows 10 1803 以降）。ふつうのプロセスの既定は「隠す」（再解析ポイントの
// 属性とタグを見せない）。テストのスレッドだけを「見せる」に切り替えて、同期の状態と、見せた場合の扱いを調べる
const PHCM_DISGUISE_PLACEHOLDER: i8 = 1;
const PHCM_EXPOSE_PLACEHOLDERS: i8 = 2;
#[link(name = "ntdll")]
extern "system" {
    fn RtlSetThreadPlaceholderCompatibilityMode(mode: i8) -> i8;
    fn RtlQueryProcessPlaceholderCompatibilityMode() -> i8;
}

/// このスレッドのプレースホルダーの見せ方を変え、前の値を返す
fn set_thread_mode(mode: i8) -> i8 {
    // SAFETY: 引数は文書化された値。戻り値は前の値（失敗なら負）
    unsafe { RtlSetThreadPlaceholderCompatibilityMode(mode) }
}

/// プレースホルダーを見せるモードで f を実行する
fn exposed<T>(f: impl FnOnce() -> T) -> T {
    let prev = set_thread_mode(PHCM_EXPOSE_PLACEHOLDERS);
    let out = f();
    if prev >= 0 {
        set_thread_mode(prev);
    } else {
        set_thread_mode(PHCM_DISGUISE_PLACEHOLDER);
    }
    out
}

/// 期限まで cond を調べる。期限までに真にならなければ false（ネットワークのための遅れとして扱い、不合格にしない）
fn wait_until(limit: Duration, mut cond: impl FnMut() -> bool) -> bool {
    let end = Instant::now() + limit;
    while !cond() {
        if Instant::now() >= end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(1000));
    }
    true
}

/// 同期を待つ期限（ネットワークが不安定でも足りるよう長くする）
const SYNC_LIMIT: Duration = Duration::from_secs(900);

/// OneDrive がファイルを同期済み（クラウドファイルの再解析ポイント）にするまで待つ。期限切れなら false
fn wait_synced(path: &Path) -> bool {
    wait_until(SYNC_LIMIT, || {
        exposed(
            || matches!(attrs_and_tag(path).1, Some(tag) if tag & 0xFFFF_0FFF == IO_REPARSE_TAG_CLOUD),
        )
    })
}

/// `attrib +U -P`（空き容量を増やす）でクラウドだけにし、そうなるまで待つ。期限切れなら false
fn dehydrate(path: &Path) -> bool {
    let status = Command::new("attrib")
        .args(["+U", "-P"])
        .arg(path)
        .status()
        .expect("attrib を起動できない");
    assert!(status.success());
    !path.is_file() || wait_until(SYNC_LIMIT, || is_cloud_only(path))
}

/// 同期を待ちきれなかったので止める（OneDrive・ネットワークの遅れ。合格にも不合格にも数えない。モジュールの説明）
fn undetermined(what: &str) -> ! {
    panic!("UNDETERMINED（ネットワークのため未判定）: {what}");
}

/// 試験の Vault：local.md（ローカル）、cloud.md・cloudfolder/inner.md・attachments/pic.png（クラウドだけ）
struct Fixture {
    dir: PathBuf,
}

impl Fixture {
    fn new(name: &str) -> Fixture {
        let root = test_root();
        let dir = root.join(format!("{name}-{}", crate::fs_ops::random_token()));
        fs::create_dir_all(dir.join("cloudfolder")).unwrap();
        fs::create_dir_all(dir.join("attachments")).unwrap();
        fs::write(
            dir.join("local.md"),
            "# local\n[[cloud]] #tag1\n![[pic.png]]\n",
        )
        .unwrap();
        fs::write(
            dir.join("cloud.md"),
            "# cloud\nクラウドだけ uniqueword1 #tag2\n",
        )
        .unwrap();
        fs::write(
            dir.join("cloudfolder").join("inner.md"),
            "# inner\nuniqueword3 [[local]]\n",
        )
        .unwrap();
        fs::write(
            dir.join("attachments").join("pic.png"),
            b"\x89PNG\r\n\x1a\n-test-",
        )
        .unwrap();
        let f = Fixture { dir };
        // SAFETY: 引数なし
        println!("プロセスの既定の見せ方: {}", unsafe {
            RtlQueryProcessPlaceholderCompatibilityMode()
        });
        let t = Instant::now();
        for rel in [
            "local.md",
            "cloud.md",
            "cloudfolder/inner.md",
            "attachments/pic.png",
        ] {
            if !wait_synced(&f.abs(rel)) {
                undetermined(&format!(
                    "{rel} が {SYNC_LIMIT:?} 以内に同期済みにならない（{name}）"
                ));
            }
        }
        println!("同期済みになるまで: {:?}", t.elapsed());
        for rel in ["cloud.md", "cloudfolder/inner.md", "attachments/pic.png"] {
            if !dehydrate(&f.abs(rel)) {
                undetermined(&format!("{rel} がクラウドだけにならない（{name}）"));
            }
        }
        f
    }

    fn abs(&self, rel: &str) -> PathBuf {
        rel.split('/').fold(self.dir.clone(), |acc, p| acc.join(p))
    }

    fn vault(&self) -> Vault {
        Vault::open(self.dir.to_str().unwrap()).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.dir) {
            println!("試験のフォルダを消せなかった: {}: {e}", self.dir.display());
        }
    }
}

/// 1. クラウドだけのファイルを、A1 のパス検証・走査・残ったファイルの探索が、拒否も取り込み（ハイドレート）も
///    しないこと。ふつうのプロセスの既定（プレースホルダーを隠す。earlymd.exe も同じ）と、見せるモードの両方で調べる。
///    見せるモードでは再解析タグが名前の代替でなく、std がリンクと見なさないことも確かめる
#[test]
#[ignore = "実物の OneDrive が要る（EARLYMD_ONEDRIVE_TEST_DIR）"]
fn onedrive_placeholders_pass_path_validation_without_hydration() {
    let f = Fixture::new("o1-validate");
    check_validation(&f, false);
    exposed(|| check_validation(&f, true));
    passed("onedrive_placeholders_pass_path_validation_without_hydration");
}

fn check_validation(f: &Fixture, exposed_mode: bool) {
    println!(
        "── プレースホルダーを{}モード ──",
        if exposed_mode {
            "見せる"
        } else {
            "隠す（既定）"
        }
    );
    for rel in [
        "local.md",
        "cloud.md",
        "cloudfolder",
        "cloudfolder/inner.md",
        "attachments/pic.png",
    ] {
        let p = f.abs(rel);
        let (attrs, tag) = attrs_and_tag(&p);
        println!("{rel}: 属性 0x{attrs:08X} タグ {tag:08X?}");
        if exposed_mode {
            let tag = tag.expect("見せるモードでは同期済みの項目は再解析ポイント");
            assert_eq!(
                tag & REPARSE_TAG_NAME_SURROGATE,
                0,
                "{rel}: 名前の代替の印が付いている"
            );
        } else {
            assert_eq!(tag, None, "{rel}: 隠すモードなのに再解析ポイントに見える");
        }
        let meta = fs::symlink_metadata(&p).unwrap();
        assert!(
            !meta.file_type().is_symlink(),
            "{rel}: std がリンクと見なした"
        );
    }
    // read_dir の種類（走査が使う）
    for item in fs::read_dir(&f.dir).unwrap() {
        let item = item.unwrap();
        let kind = item.file_type().unwrap();
        assert!(
            !kind.is_symlink(),
            "{:?}: read_dir の種類がリンク",
            item.file_name()
        );
    }

    let vault = f.vault();
    let scan = vault.scan().unwrap();
    let mut paths: Vec<_> = scan
        .entries
        .iter()
        .map(|e| (e.path.0.clone(), e.kind))
        .collect();
    paths.sort_by(|a, b| a.0.cmp(&b.0));
    println!("走査: {paths:?}");
    for (rel, kind) in [
        ("cloud.md", EntryKind::Note),
        ("cloudfolder", EntryKind::Folder),
        ("cloudfolder/inner.md", EntryKind::Note),
        ("attachments/pic.png", EntryKind::File),
        ("local.md", EntryKind::Note),
    ] {
        assert!(
            paths.iter().any(|(p, k)| p == rel && *k == kind),
            "走査に {rel} が無い"
        );
    }
    assert!(scan.unreadable.is_empty());
    for rel in [
        "cloud.md",
        "cloudfolder",
        "cloudfolder/inner.md",
        "attachments/pic.png",
    ] {
        for usage in [PathUse::Access, PathUse::Relocate] {
            let r = vault
                .resolve(&vp(rel), usage)
                .unwrap_or_else(|e| panic!("{rel} {usage:?} を拒否した: {e:?}"));
            assert!(r.exists);
            assert_eq!(r.rel.0, rel);
            assert_eq!(r.entry, r.real, "{rel}: リンクとして扱われた");
        }
    }
    assert!(find_leftovers(&vault).is_empty());
    assert!(restore_orphan_backups(&vault).is_empty());
    for rel in ["cloud.md", "cloudfolder/inner.md", "attachments/pic.png"] {
        assert!(
            is_cloud_only(&f.abs(rel)),
            "{rel}: 検証・走査で取り込まれた（ハイドレートされた）"
        );
    }
}

/// 届いた `vault-changed` を記録する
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

/// 2. Vault を開く（監視の写しを作る。O2 から内容を読まない）・索引を作ると、クラウドだけのノートを取り込むか
///    （添付は取り込まないか）。
///    取り込みにかかった時間を出す
#[test]
#[ignore = "実物の OneDrive が要る（EARLYMD_ONEDRIVE_TEST_DIR）"]
fn onedrive_open_and_index_hydrate_cloud_only_notes() {
    let f = Fixture::new("o1-index");
    // 監視つきで開く（製品の open_vault と同じ。O2 から、監視の写しはノートの内容を読まない）
    let t = Instant::now();
    let opened =
        open_and_scan_with(f.dir.to_str().unwrap(), Some(Box::new(Recorder::default()))).unwrap();
    println!("監視つきで開く: {:?}", t.elapsed());
    let after_open: Vec<_> = ["cloud.md", "cloudfolder/inner.md", "attachments/pic.png"]
        .iter()
        .map(|rel| (*rel, is_cloud_only(&f.abs(rel))))
        .collect();
    println!("開いた後もクラウドだけか: {after_open:?}");
    assert!(
        is_cloud_only(&f.abs("cloud.md")) && is_cloud_only(&f.abs("cloudfolder/inner.md")),
        "開いただけでノートを取り込んだ（O2 では、取り込むのは索引の作成だけ）"
    );
    assert!(
        is_cloud_only(&f.abs("attachments/pic.png")),
        "添付まで取り込んだ"
    );
    drop(opened);

    // もう一度クラウドだけにして、索引だけを作る
    for rel in ["cloud.md", "cloudfolder/inner.md"] {
        if !dehydrate(&f.abs(rel)) {
            undetermined("索引の前にクラウドだけに戻せない");
        }
    }
    let vault = f.vault();
    let entries = vault.scan().unwrap().entries;
    let t = Instant::now();
    let index = crate::index::build(&vault, &entries);
    println!(
        "索引を作る: {:?}（ノート {} 件）",
        t.elapsed(),
        index.note_count()
    );
    assert_eq!(index.note_count(), 3);
    assert!(index
        .note(&vp("cloud.md"))
        .is_some_and(|n| n.text.contains("uniqueword1")));
    assert!(
        !is_cloud_only(&f.abs("cloud.md")),
        "索引はクラウドだけのノートを取り込む（読む）"
    );
    assert!(
        is_cloud_only(&f.abs("attachments/pic.png")),
        "索引が添付まで取り込んだ"
    );
    passed("onedrive_open_and_index_hydrate_cloud_only_notes");
}

/// 3. クラウドだけのノートを読む・保存する、クラウドだけのフォルダ・ファイルの名前を変える・移動する
#[test]
#[ignore = "実物の OneDrive が要る（EARLYMD_ONEDRIVE_TEST_DIR）"]
fn onedrive_read_save_rename_move_cloud_only() {
    let f = Fixture::new("o1-ops");
    let vault = f.vault();
    let note = read_note_in(&vault, &vp("cloud.md")).unwrap();
    assert!(note.text.contains("uniqueword1"));
    assert!(note.read_only.is_none());

    // 読んだ後にまたクラウドだけにしても、指紋（更新日時・大きさ・内容）は変わらない
    if !dehydrate(&f.abs("cloud.md")) {
        undetermined("保存の前にクラウドだけに戻せない");
    }
    let args = SaveNoteArgs {
        path: vp("cloud.md"),
        text: format!("{}追記\n", note.text),
        bom: note.bom,
        expected: Some(note.fingerprint.clone()),
    };
    let outcome = save_note_in(&vault, &args, &mut NoHooks).unwrap();
    assert!(
        matches!(outcome, SaveOutcome::Saved { .. }),
        "クラウドだけのノートを保存できない: {outcome:?}"
    );
    assert_eq!(fs::read_to_string(f.abs("cloud.md")).unwrap(), args.text);
    let names: Vec<_> = fs::read_dir(&f.dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert!(
        !names.iter().any(|n| n.to_string_lossy().starts_with('.')),
        "一時ファイル・バックアップが残った: {names:?}"
    );

    let watchers = Watchers::default();
    let rename = |from: &str, to: &str| {
        rename_entry_watched(
            &vault,
            &RenameEntryArgs {
                from: vp(from),
                to: vp(to),
                update_links: false,
                open_notes: Vec::new(),
            },
            &watchers,
        )
    };
    // 名前変更・移動は、移動するノートの指紋（SHA-256）を移動の前後に読む（タブの付け替えのため）ので、
    // クラウドだけのノートは取り込まれる（記録だけ）。ノート以外のファイルは読まない
    rename("cloudfolder/inner.md", "cloudfolder/inner2.md").unwrap();
    println!(
        "クラウドだけのノートの名前変更の後、クラウドだけか: {}",
        is_cloud_only(&f.abs("cloudfolder/inner2.md"))
    );
    // クラウドだけのファイルの移動（取り込まない）
    rename("attachments/pic.png", "cloudfolder/pic2.png").unwrap();
    assert!(
        is_cloud_only(&f.abs("cloudfolder/pic2.png")),
        "移動で添付を取り込んだ"
    );
    // フォルダの名前変更
    rename("cloudfolder", "renamed").unwrap();
    assert!(
        is_cloud_only(&f.abs("renamed/pic2.png")),
        "フォルダの名前変更で添付を取り込んだ"
    );
    assert_eq!(
        fs::read_to_string(f.abs("renamed/inner2.md")).unwrap(),
        "# inner
uniqueword3 [[local]]
"
    );
    passed("onedrive_read_save_rename_move_cloud_only");
}

/// 何も記録しない診断ログ
struct NoLog;
impl DiagSink for NoLog {
    fn append(&self, line: &str) -> std::io::Result<()> {
        println!("診断ログ: {line}");
        Ok(())
    }
}

/// 4. 本物の Windows のごみ箱へ送る。固定のケース：
///    `deep/a/b/pic.png`（クラウドだけの画像。深い階層）と、その兄弟・親の兄弟のローカルのノート（`deep/a/local.md`・
///    `deep/sibling.md`）、`single/cloud.md`（クラウドだけのノート）と `single/local.md`（ローカル）。
///    前提の属性を確かめてから実行し、`deep` と `single/cloud.md` は送らずに中止する（`cloudOnly`）ことと、中止の後に
///    全パス・ローカルのバイト列が変わらず、クラウドだけのファイルが取り込まれていないことを照合する。
///    `single/local.md` は Windows のごみ箱に入る（送った名前を出力する。ごみ箱から消さない）
#[test]
#[ignore = "実物の OneDrive と本物のごみ箱を使う（EARLYMD_ONEDRIVE_TEST_DIR）"]
fn onedrive_trash_cloud_only_and_local() {
    let root = test_root();
    let dir = root.join(format!("o1-trash-{}", crate::fs_ops::random_token()));
    let guard = Cleanup(dir.clone());
    let abs = |rel: &str| rel.split('/').fold(dir.clone(), |acc, p| acc.join(p));
    let files: [(&str, &[u8]); 5] = [
        ("deep/a/b/pic.png", b"\x89PNG\r\n\x1a\n-deep-"),
        ("deep/a/local.md", b"# local in a\n"),
        ("deep/sibling.md", b"# sibling\n"),
        ("single/cloud.md", b"# cloud note\n"),
        ("single/local.md", b"# local note\n"),
    ];
    for (rel, bytes) in files {
        fs::create_dir_all(abs(rel).parent().unwrap()).unwrap();
        fs::write(abs(rel), bytes).unwrap();
    }
    for (rel, _) in files {
        if !wait_synced(&abs(rel)) {
            undetermined(&format!("{rel} が {SYNC_LIMIT:?} 以内に同期済みにならない"));
        }
    }
    for rel in ["deep/a/b/pic.png", "single/cloud.md"] {
        if !dehydrate(&abs(rel)) {
            undetermined(&format!("{rel} がクラウドだけにならない"));
        }
    }
    // 前提：クラウドだけのもの・ローカルのものが、その状態であること
    for (rel, cloud) in [
        ("deep/a/b/pic.png", true),
        ("single/cloud.md", true),
        ("deep/a/local.md", false),
        ("deep/sibling.md", false),
        ("single/local.md", false),
    ] {
        if is_cloud_only(&abs(rel)) != cloud {
            precondition(&format!("{rel} がクラウドだけ={cloud} の状態でない"));
        }
    }
    let local_bytes = |rel: &str| fs::read(abs(rel)).unwrap();
    let before_paths = all_paths(&dir);
    let before_bytes: Vec<Vec<u8>> = ["deep/a/local.md", "deep/sibling.md", "single/local.md"]
        .iter()
        .map(|r| local_bytes(r))
        .collect();

    let vault = Vault::open(dir.to_str().unwrap()).unwrap();
    let watchers = Watchers::default();
    let env = TrashEnv {
        fs: &RealFs,
        bin: &SystemBin,
        recycler: &ShellRecycler,
        log: &NoLog,
    };
    for (rel, expected) in [
        ("deep", "deep/a/b/pic.png"),
        ("single/cloud.md", "single/cloud.md"),
    ] {
        let outcome = trash_entry_watched(&vault, &vp(rel), &watchers, &env).unwrap();
        println!("ごみ箱へ送る: {rel} → {outcome:?}");
        assert_eq!(
            outcome,
            TrashOutcome::NotTrashed {
                reason: TrashBlockReason::CloudOnly {
                    items: vec![vp(expected)]
                }
            },
            "{rel}"
        );
    }
    // 中止の後：全パスが同じ、ローカルのバイト列が同じ、クラウドだけのファイルは取り込まれていない
    assert_eq!(all_paths(&dir), before_paths, "中止したのにパスが変わった");
    for (rel, bytes) in ["deep/a/local.md", "deep/sibling.md", "single/local.md"]
        .iter()
        .zip(&before_bytes)
    {
        assert_eq!(&local_bytes(rel), bytes, "{rel}");
    }
    assert!(is_cloud_only(&abs("deep/a/b/pic.png")));
    assert!(is_cloud_only(&abs("single/cloud.md")));

    // ローカルのノートは Windows のごみ箱に入る
    let outcome = trash_entry_watched(&vault, &vp("single/local.md"), &watchers, &env).unwrap();
    println!(
        "ごみ箱へ送った: {} → {outcome:?}",
        abs("single/local.md").display()
    );
    assert_eq!(outcome, TrashOutcome::Trashed);
    assert!(!abs("single/local.md").exists());
    drop(guard);
    passed("onedrive_trash_cloud_only_and_local");
}

/// フォルダの配下のすべてのパス（相対。並べ替え済み）。中身は読まない（取り込まない）
fn all_paths(dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut pending = vec![dir.to_path_buf()];
    while let Some(d) = pending.pop() {
        for item in fs::read_dir(&d).unwrap() {
            let item = item.unwrap();
            let path = item.path();
            out.push(
                path.strip_prefix(dir)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/"),
            );
            if item.file_type().unwrap().is_dir() {
                pending.push(path);
            }
        }
    }
    out.sort();
    out
}

/// 試験のフォルダを最後に消す
struct Cleanup(PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.0) {
            println!("試験のフォルダを消せなかった: {}: {e}", self.0.display());
        }
    }
}

/// 5. 大きいノート（30 MB）を書いた直後、OneDrive がアップロードしている間に保存を繰り返す（O1 の追加。
///    電波が安定しているときに行う）。OneDrive がファイルを掴んで保存が使用中で失敗しても、次の保存で
///    保存でき、最後に保存した内容がディスクに残ること。結果（成功・失敗の回数と種類、排他で開けなかった回数）を出す
#[test]
#[ignore = "実物の OneDrive が要る（EARLYMD_ONEDRIVE_TEST_DIR）。30 MB を何度か上げる"]
fn onedrive_save_during_upload() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = test_root();
    let dir = root.join(format!("o1-upload-{}", crate::fs_ops::random_token()));
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join("big.md");
    let line =
        "大きいノートの行。OneDrive のアップロード中に保存を繰り返す試験。0123456789abcdefghij\n";
    let mut text = line.repeat(30 * 1024 * 1024 / line.len());
    fs::write(&path, &text).unwrap();
    let vault = Vault::open(dir.to_str().unwrap()).unwrap();
    let mut expected = read_note_in(&vault, &vp("big.md")).unwrap().fingerprint;

    let start = Instant::now();
    let mut log: Vec<String> = Vec::new();
    let (mut saved, mut failed, mut busy_opens) = (0u32, 0u32, 0u32);
    let mut synced_at: Option<Duration> = None;
    let mut i = 0u32;
    // 同期済みになってから 3 回保存するか、10 分たつまで続ける
    let mut after_synced = 0u32;
    while start.elapsed() < Duration::from_secs(600) && after_synced < 3 {
        i += 1;
        // OneDrive などがファイルを開いているか（共有なしで開けるか）
        match fs::OpenOptions::new().read(true).share_mode(0).open(&path) {
            Ok(_) => {}
            Err(e) if e.raw_os_error() == Some(32) => busy_opens += 1,
            Err(e) => log.push(format!("排他で開けない（{e}）")),
        }
        let synced = exposed(
            || matches!(attrs_and_tag(&path).1, Some(tag) if tag & 0xFFFF_0FFF == IO_REPARSE_TAG_CLOUD),
        );
        if synced && synced_at.is_none() {
            synced_at = Some(start.elapsed());
        }
        if synced_at.is_some() {
            after_synced += 1;
        }
        let candidate = format!("{text}追記 {i}\n");
        let args = SaveNoteArgs {
            path: vp("big.md"),
            text: candidate.clone(),
            bom: false,
            expected: Some(expected.clone()),
        };
        let t = Instant::now();
        match save_note_in(&vault, &args, &mut NoHooks) {
            Ok(SaveOutcome::Saved { fingerprint, .. }) => {
                saved += 1;
                expected = fingerprint;
                text = candidate;
                log.push(format!(
                    "{:>6.1}s 保存 {i}（{:?}）同期済み={synced}",
                    start.elapsed().as_secs_f32(),
                    t.elapsed()
                ));
            }
            Ok(other) => panic!("想定外の結果: {other:?}"),
            Err(e) => {
                failed += 1;
                let name = format!("{e:?}");
                log.push(format!(
                    "{:>6.1}s 失敗 {i}: {}",
                    start.elapsed().as_secs_f32(),
                    name.chars().take(160).collect::<String>()
                ));
            }
        }
        // 画面の自動の再試行（5 秒）より短い間隔で繰り返す
        std::thread::sleep(Duration::from_secs(2));
    }
    for l in &log {
        println!("{l}");
    }
    println!(
        "保存 {saved} 回・失敗 {failed} 回・共有なしで開けなかった {busy_opens} 回（{i} 回中）。同期済みになったのは {synced_at:?}"
    );
    let names: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        text,
        "最後に保存した内容がディスクに無い"
    );
    assert!(
        names.iter().all(|n| !n.to_string_lossy().starts_with('.')),
        "一時ファイル・バックアップが残った: {names:?}"
    );
    // 観測できた範囲だけを言う：保存がすべて成功したこと・保存の前の観測で共有違反が
    // 無かったこと。アップロードとの重なり（OneDrive がいつ送っていたか）はこのテストでは分からない
    println!(
        "観測：保存 {saved} 回・失敗 {failed} 回、保存の前の観測で共有なしで開けなかった {busy_opens} 回。同期済みを観測した時刻: {synced_at:?}（アップロードとの重なりは未判定）"
    );
    assert_eq!(failed, 0, "保存に失敗した回がある（全件の成功を求める）");
    assert_eq!(saved, i, "保存の回数が試行の回数と合わない");
    passed("onedrive_save_during_upload");
    // 後始末：同期を待ってから消す（済まなければ消さずに残す。結果の判定には使わない）
    if wait_synced(&path) {
        fs::remove_dir_all(&dir).unwrap();
    } else {
        println!(
            "後始末：同期が終わらないので消さずに残した: {}",
            dir.display()
        );
    }
}

// ───────────── O2：開いた後に届いたクラウドだけのノート ─────────────

/// O2 の試験のフォルダ（`vault`・`staging`）。落とすときに、同期が済む（どのファイルもクラウドファイルの
/// 再解析ポイントになる）のを待ってから消す
struct O2Dir {
    dir: PathBuf,
}

impl Drop for O2Dir {
    fn drop(&mut self) {
        let files: Vec<PathBuf> = walk_files(&self.dir);
        let t = Instant::now();
        let settled = files.iter().all(|f| !f.exists() || wait_synced(f));
        println!(
            "消す前の同期の確認: {settled}（{} 件、{:?}）",
            files.len(),
            t.elapsed()
        );
        if !settled {
            println!("同期が済まないので消さずに残す: {}", self.dir.display());
            return;
        }
        if let Err(e) = fs::remove_dir_all(&self.dir) {
            println!("試験のフォルダを消せなかった: {}: {e}", self.dir.display());
        }
    }
}

/// フォルダの中のファイル（配下を含む）
fn walk_files(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(read) = fs::read_dir(dir) else {
        return out;
    };
    for entry in read.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk_files(&path));
        } else {
            out.push(path);
        }
    }
    out
}

/// `index-ready` を知らせる
struct ReadyTx(std::sync::mpsc::Sender<u32>);

impl crate::index::IndexSink for ReadyTx {
    fn ready(&self, payload: crate::ipc::events::IndexReadyPayload) {
        let _ = self.0.send(payload.note_count);
    }
}

/// 5. 開いている Vault に、クラウドだけのノート 100 件のフォルダが届いた（ほかの PC で作ったノートが同期されて
///    きたときと同じ形：Vault の外で同期済み・クラウドだけにしたフォルダを、Vault の中へ移す）。
///    監視は止まらずに `created` を送り、索引にも入る。その後の外部の変更も届く。監視のスレッドが 1 件ずつ取り込む
///    （O2 より前）ことはない。取り込みにかかった時間と、取り込まれた件数を出す。
///    合格の条件は、100 件の `created`・索引に 100 件が入ること・その後の外部の作成と書き換えが届くことで、
///    合格すると `RESULT: PASS` を出す。取り込まれた件数と余分な `modified` の件数は
///    観測として出すだけで、合格の条件にしない（索引は内容を読むので取り込みは起きるが、OneDrive が後でクラウドだけに
///    戻すかは OneDrive の都合で、この試験では決めない）
#[test]
#[ignore = "実物の OneDrive が要る（EARLYMD_ONEDRIVE_TEST_DIR）"]
fn onedrive_cloud_only_notes_arriving_after_open_are_reported() {
    const COUNT: usize = 100;
    let root = test_root();
    let base = O2Dir {
        dir: root.join(format!("o2-arrive-{}", crate::fs_ops::random_token())),
    };
    let vault_dir = base.dir.join("vault");
    let staging = base.dir.join("staging").join("届いた");
    fs::create_dir_all(&vault_dir).unwrap();
    fs::create_dir_all(&staging).unwrap();
    fs::write(vault_dir.join("keep.md"), "# keep\n").unwrap();
    for i in 0..COUNT {
        fs::write(
            staging.join(format!("n{i:03}.md")),
            format!("# ノート {i}\nほかの PC で書いた O2word{i} [[keep]]\n"),
        )
        .unwrap();
    }
    let t = Instant::now();
    for i in 0..COUNT {
        if !wait_synced(&staging.join(format!("n{i:03}.md"))) {
            undetermined("届けるノートが同期済みにならない");
        }
    }
    println!("届けるノートが同期済みになるまで: {:?}", t.elapsed());
    let status = Command::new("attrib")
        .args(["+U", "-P"])
        .arg(staging.join("*"))
        .args(["/S", "/D"])
        .status()
        .expect("attrib を起動できない");
    assert!(status.success());
    let note = |i: usize| staging.join(format!("n{i:03}.md"));
    if !wait_until(SYNC_LIMIT, || (0..COUNT).all(|i| is_cloud_only(&note(i)))) {
        undetermined("届けるノートがクラウドだけにならない");
    }

    // open_vault と同じ手順で開く（索引の更新を画面より先に行う送り先。索引ができるまで待つ）
    let indexes = crate::index::Indexes::default();
    let recorder = Recorder::default();
    let sink: Box<dyn EventSink> = Box::new(crate::index::sync::IndexedSink::new(
        Box::new(recorder.clone()),
        indexes.clone(),
    ));
    let opened = open_and_scan_with(vault_dir.to_str().unwrap(), Some(sink)).unwrap();
    let current = crate::vault::CurrentVault::default();
    let watchers = Watchers::default();
    let (tx, rx) = std::sync::mpsc::channel();
    crate::vault::install_linked(opened, &current, &watchers, &indexes, Box::new(ReadyTx(tx)));
    rx.recv_timeout(Duration::from_secs(60)).unwrap();
    let vault = current.get().unwrap();

    // クラウドだけのフォルダを Vault に移し入れる
    let t = Instant::now();
    fs::rename(&staging, vault_dir.join("届いた")).unwrap();
    let rel = |i: usize| format!("届いた/n{i:03}.md");
    let created = |changes: &[VaultChange], r: &str| {
        changes.iter().any(|c| {
            matches!(c, VaultChange::Created { path, kind: EntryKind::Note, .. } if path.0 == r)
        })
    };
    let all_created = wait_until(Duration::from_secs(300), || {
        let changes = recorder.0.lock().unwrap().clone();
        (0..COUNT).all(|i| created(&changes, &rel(i)))
    });
    let created_at = t.elapsed();
    assert!(all_created, "100 件の created が届かない");
    let indexed = (0..COUNT).all(|i| {
        indexes
            .read(&vault, |index| index.has_file(&vp(&rel(i))))
            .unwrap_or(false)
    });
    let hydrated = (0..COUNT)
        .filter(|i| !is_cloud_only(&vault_dir.join("届いた").join(format!("n{i:03}.md"))))
        .count();
    println!(
        "移し入れてから created が 100 件そろうまで: {created_at:?}。索引に入った: {indexed}。取り込まれた: {hydrated} 件（観測。合格の条件にしない）"
    );
    assert!(indexed);

    // 監視は止まっていない：その後の外部の作成・書き換えも届く
    let t = Instant::now();
    fs::write(vault_dir.join("after.md"), "after").unwrap();
    fs::write(vault_dir.join("keep.md"), "# keep を書き換えた\n").unwrap();
    let after = wait_until(Duration::from_secs(30), || {
        let changes = recorder.0.lock().unwrap().clone();
        created(&changes, "after.md")
            && changes
                .iter()
                .any(|c| matches!(c, VaultChange::Modified { path, .. } if path.0 == "keep.md"))
    });
    println!("その後の外部の変更が届くまで: {:?}", t.elapsed());
    assert!(after, "その後の外部の変更が届かない");
    let spurious = recorder
        .0
        .lock()
        .unwrap()
        .iter()
        .filter(
            |c| matches!(c, VaultChange::Modified { path, .. } if path.0.starts_with("届いた/")),
        )
        .count();
    println!(
        "届いたノートへの modified（内容は変わっていない。安全側の余分な通知）: {spurious} 件（観測。合格の条件にしない）"
    );
    watchers.switch(None, &[]);
    passed("onedrive_cloud_only_notes_arriving_after_open_are_reported");
}

/// TS1（ファイルツリーの並び順。設計書 12.5）：Vault を開く（走査・監視の写し）ときに、クラウドだけのファイルの更新日時・
/// 作成日時を、ファイルを取り込まずに一覧（`FileEntry`）に入れる。値は属性で読める実際の日時と同じ
#[test]
#[ignore = "実物の OneDrive が要る（EARLYMD_ONEDRIVE_TEST_DIR）"]
fn onedrive_scan_times_do_not_hydrate_cloud_only_files() {
    use std::os::windows::fs::MetadataExt;
    let f = Fixture::new("ts1-times");
    let cloud = ["cloud.md", "cloudfolder/inner.md", "attachments/pic.png"];
    // 属性だけを読む（fs::metadata は内容を読まない。O2 の監視の写しと同じ）。読んだ後もクラウドだけのまま
    let expected: Vec<(String, Option<String>, Option<String>)> = cloud
        .iter()
        .map(|rel| {
            let m = fs::metadata(f.abs(rel)).unwrap();
            (
                rel.to_string(),
                Some(m.last_write_time().to_string()),
                Some(m.creation_time().to_string()),
            )
        })
        .collect();
    if !cloud.iter().all(|rel| is_cloud_only(&f.abs(rel))) {
        precondition("属性を読んだだけでクラウドだけでなくなった");
    }
    let t = Instant::now();
    let opened =
        open_and_scan_with(f.dir.to_str().unwrap(), Some(Box::new(Recorder::default()))).unwrap();
    println!("監視つきで開く: {:?}", t.elapsed());
    let still: Vec<_> = cloud
        .iter()
        .map(|rel| (*rel, is_cloud_only(&f.abs(rel))))
        .collect();
    println!("開いた後もクラウドだけか: {still:?}");
    assert!(
        still.iter().all(|(_, c)| *c),
        "開いただけで（日時を取るために）取り込んだ: {still:?}"
    );
    let entries = f.vault().scan().unwrap().entries;
    for (rel, modified, created) in &expected {
        let e = entries.iter().find(|e| e.path.0 == *rel).unwrap();
        assert_eq!((&e.modified, &e.created), (modified, created), "{rel}");
    }
    assert!(
        cloud.iter().all(|rel| is_cloud_only(&f.abs(rel))),
        "走査で取り込んだ"
    );
    drop(opened);
    passed("onedrive_scan_times_do_not_hydrate_cloud_only_files");
}
