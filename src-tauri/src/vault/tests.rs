//! パス検証（設計書 6.2）と走査の除外（13 章の補足）の単体テスト。
//!
//! ファイルはすべてテスト用の一時フォルダ（`%TEMP%\earlymd-a1-test-*`）の中に作り、終わったら消す。
//! ジャンクションは権限なしで作れるので、作れなければ失敗にする。
//! シンボリックリンクは権限（開発者モードか管理者）が要るので、それを使うテストは `#[ignore]` にしてある
//! （通常の実行では「ignored」と数えられる）。`cargo test vault:: -- --ignored` で明示して走らせ、
//! そのときに作れなければ失敗にする。

use super::*;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

// ───────────── テスト用の一時フォルダ ─────────────

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// テスト用の一時フォルダ。中に `vault`（Vault）と `outside`（Vault の外）を作る。落とすと全体を消す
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
            "earlymd-a1-test-{}-{}-{nanos}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(base.join("vault")).unwrap();
        fs::create_dir_all(base.join("outside")).unwrap();
        fs::write(base.join("outside/secret.md"), "secret").unwrap();
        Sandbox { base }
    }

    fn vault_dir(&self) -> PathBuf {
        self.base.join("vault")
    }

    fn outside(&self) -> PathBuf {
        self.base.join("outside")
    }

    /// Vault の中にファイルを作る（親フォルダも作る）
    fn file(&self, rel: &str) {
        let path = self.vault_dir().join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "x").unwrap();
    }

    /// Vault の中にフォルダを作る
    fn dir(&self, rel: &str) {
        fs::create_dir_all(self.vault_dir().join(rel)).unwrap();
    }

    fn open(&self) -> Vault {
        Vault::open(self.vault_dir().to_str().unwrap()).unwrap()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // remove_dir_all はリンクを辿らずにリンクそのものを消す
        let _ = fs::remove_dir_all(&self.base);
    }
}

/// ジャンクションを作る（権限は要らない）。作れなければテストを失敗させる
fn junction(link: &Path, target: &Path, test: &str) {
    let out = Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(link)
        .arg(target)
        .output();
    match out {
        Ok(o) if o.status.success() => {}
        Ok(o) => panic!(
            "{test}：ジャンクションを作れない：{}",
            String::from_utf8_lossy(&o.stderr)
        ),
        Err(e) => panic!("{test}：ジャンクションを作れない：{e}"),
    }
}

/// シンボリックリンクを作る。作れなければ（権限が無い）テストを失敗させる。
/// これを使うテストは `#[ignore]` にしてあり、`cargo test -- --ignored` で明示したときだけ走る
fn symlink(link: &Path, target: &Path, dir: bool, test: &str) {
    #[cfg(windows)]
    let result = if dir {
        std::os::windows::fs::symlink_dir(target, link)
    } else {
        std::os::windows::fs::symlink_file(target, link)
    };
    #[cfg(not(windows))]
    let result = {
        let _ = dir;
        std::os::unix::fs::symlink(target, link)
    };
    if let Err(e) = result {
        panic!("{test}：シンボリックリンクを作れない（開発者モードか管理者が必要）：{e}");
    }
}

fn vp(s: &str) -> VaultPath {
    VaultPath(s.into())
}

/// 拒否の理由を取り出す（拒否されなければテストを失敗させる）
fn violation(result: Result<ResolvedPath, IpcError>) -> PathViolation {
    match result {
        Err(IpcError::InvalidPath { violation, .. }) => violation,
        other => panic!("invalidPath で拒否されるはず: {other:?}"),
    }
}

fn rel_of(result: Result<ResolvedPath, IpcError>) -> String {
    match result {
        Ok(r) => r.rel.0,
        Err(e) => panic!("通るはず: {e:?}"),
    }
}

use PathUse::{Access, Relocate};
use PathViolation::{ContainsObsidian, InvalidName, ObsidianFolder, OutsideVault, VaultRoot};

// ───────────── 字面の検証（`..`・絶対パス・名前） ─────────────

#[test]
fn rejects_absolute_and_drive_paths() {
    let sb = Sandbox::new();
    let vault = sb.open();
    let outside = sb.outside().join("secret.md");
    let outside = outside.to_str().unwrap();
    for raw in [
        "/a.md",
        "\\a.md",
        "C:/Windows/win.ini",
        "C:\\Windows\\win.ini",
        "c:a.md",
        "\\\\server\\share\\a.md",
        "//server/share/a.md",
        "\\\\?\\C:\\a.md",
        outside,
    ] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                OutsideVault,
                "{raw}"
            );
        }
    }
}

#[test]
fn rejects_dot_dot_escaping_the_vault() {
    let sb = Sandbox::new();
    sb.file("a/b.md");
    let vault = sb.open();
    for raw in [
        "..",
        "../outside/secret.md",
        "a/../../outside/secret.md",
        "a\\..\\..\\outside\\secret.md",
        "a/b.md/../../..",
        "./../vault/a/b.md",
    ] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                OutsideVault,
                "{raw}"
            );
        }
    }
}

#[test]
fn dot_dot_inside_the_vault_is_normalized() {
    let sb = Sandbox::new();
    sb.file("a/b.md");
    sb.file("c.md");
    let vault = sb.open();
    assert_eq!(rel_of(vault.resolve(&vp("a/../c.md"), Access)), "c.md");
    assert_eq!(rel_of(vault.resolve(&vp("./a//b.md"), Access)), "a/b.md");
    assert_eq!(rel_of(vault.resolve(&vp("a\\b.md"), Relocate)), "a/b.md");
}

#[test]
fn rejects_names_windows_cannot_use() {
    let sb = Sandbox::new();
    let vault = sb.open();
    let long = "あ".repeat(256);
    for raw in [
        "a<b.md",
        "a>b.md",
        "a\"b.md",
        "a|b.md",
        "a?.md",
        "a*.md",
        "note.md:secret",
        "note.md::$DATA",
        "dir/x:y/a.md",
        "tab\there.md",
        "CON",
        "con.md",
        "NUL.txt",
        "nul .md",
        "AUX",
        "PRN.md",
        "COM1",
        "lpt9.md",
        "COM¹.md",
        "CONIN$",
        "dir/CON/a.md",
        "trailing.",
        "trailing ",
        "dir./a.md",
        "...",
        long.as_str(),
    ] {
        assert_eq!(
            violation(vault.resolve(&vp(raw), Access)),
            InvalidName,
            "{raw:?}"
        );
    }
    // 使える名前
    let ok_long = "あ".repeat(255);
    for raw in [
        "CONSOLE.md",
        "con2.md",
        "仕事/会議.md",
        "a b.md",
        ".hidden.md",
        "COM10.md",
        ok_long.as_str(),
    ] {
        assert!(vault.resolve(&vp(raw), Access).is_ok(), "{raw}");
    }
}

// ───────────── `.obsidian` と最上位 ─────────────

#[test]
fn rejects_obsidian_folder_and_contents() {
    let sb = Sandbox::new();
    sb.file(".obsidian/app.json");
    sb.file("nested/.obsidian/app.json");
    let vault = sb.open();
    for raw in [
        ".obsidian",
        ".obsidian/app.json",
        ".OBSIDIAN/App.json",
        ".obsidian/new.json",
        ".obsidian/plugins/new/x.js",
        "nested/.obsidian",
        "nested/.obsidian/app.json",
        "other/.obsidian/x.md",
        "a/../.obsidian/app.json",
        ".obsidian\\app.json",
        ".obsidian/../.obsidian",
    ] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                ObsidianFolder,
                "{raw}"
            );
        }
    }
    // `.obsidian` を通り抜けてから戻るだけなら、最終的なパスで判断する（字面の正規化）
    assert_eq!(
        rel_of(vault.resolve(&vp(".obsidian/../a.md"), Access)),
        "a.md"
    );
    // よく似た名前は対象外
    assert!(vault.resolve(&vp(".obsidianx/a.md"), Access).is_ok());
    assert!(vault.resolve(&vp("obsidian/a.md"), Access).is_ok());
}

#[test]
fn vault_root_cannot_be_moved_or_deleted() {
    let sb = Sandbox::new();
    sb.file("a/b.md");
    let vault = sb.open();
    for raw in ["", ".", "./", "a/..", "a/b.md/../.."] {
        assert_eq!(
            violation(vault.resolve(&vp(raw), Relocate)),
            VaultRoot,
            "{raw:?}"
        );
        // 読み込み・添付フォルダの設定値としては最上位を指せる
        let root = vault.resolve(&vp(raw), Access).unwrap();
        assert_eq!(root.rel.0, "");
        assert_eq!(root.real, vault.root());
    }
}

#[test]
fn folders_containing_obsidian_cannot_be_moved_or_deleted() {
    let sb = Sandbox::new();
    sb.file("nested/.obsidian/app.json");
    sb.file("nested/note.md");
    sb.file("deep/x/y/.Obsidian/app.json");
    sb.file("plain/note.md");
    sb.dir("plain/empty");
    let vault = sb.open();
    assert_eq!(
        violation(vault.resolve(&vp("nested"), Relocate)),
        ContainsObsidian
    );
    assert_eq!(
        violation(vault.resolve(&vp("deep"), Relocate)),
        ContainsObsidian
    );
    assert_eq!(
        violation(vault.resolve(&vp("deep/x"), Relocate)),
        ContainsObsidian
    );
    // 中身の読み書き・配下のノートの移動はできる
    assert!(vault.resolve(&vp("nested"), Access).is_ok());
    assert!(vault.resolve(&vp("nested/note.md"), Relocate).is_ok());
    assert!(vault.resolve(&vp("plain"), Relocate).is_ok());
    assert!(vault.resolve(&vp("plain/note.md"), Relocate).is_ok());
}

// ───────────── 解決結果 ─────────────

#[test]
fn resolved_path_uses_actual_spelling() {
    let sb = Sandbox::new();
    sb.file("Folder/Note.md");
    let vault = sb.open();

    let existing = vault.resolve(&vp("folder/note.MD"), Access).unwrap();
    assert_eq!(existing.rel.0, "Folder/Note.md");
    assert!(existing.exists);
    assert_eq!(existing.entry, existing.real);
    assert_eq!(fs::read_to_string(&existing.real).unwrap(), "x");

    // まだ無いファイル：存在する部分は実体の綴り、無い部分は受け取った綴り
    let new = vault.resolve(&vp("FOLDER/New.md"), Access).unwrap();
    assert_eq!(new.rel.0, "Folder/New.md");
    assert!(!new.exists);
    assert!(new.real.starts_with(vault.root()));

    // 途中のフォルダも無い
    let deep = vault.resolve(&vp("x/y/z.md"), Access).unwrap();
    assert_eq!(deep.rel.0, "x/y/z.md");
    assert!(!deep.exists);
    assert_eq!(deep.real, vault.root().join("x").join("y").join("z.md"));
}

#[test]
fn resolve_absolute_checks_the_same_rules() {
    let sb = Sandbox::new();
    sb.file("img/a.png");
    sb.file(".obsidian/app.json");
    let vault = sb.open();

    let inside = sb.vault_dir().join("img").join("a.png");
    assert_eq!(rel_of(vault.resolve_absolute(&inside, Access)), "img/a.png");
    // 正規化した形（\\?\）でも通る
    let canonical = fs::canonicalize(&inside).unwrap();
    assert_eq!(
        rel_of(vault.resolve_absolute(&canonical, Access)),
        "img/a.png"
    );

    let outside = sb.outside().join("secret.md");
    assert_eq!(
        violation(vault.resolve_absolute(&outside, Access)),
        OutsideVault
    );
    let dotdot = sb
        .vault_dir()
        .join("img")
        .join("..")
        .join("..")
        .join("outside")
        .join("secret.md");
    assert_eq!(
        violation(vault.resolve_absolute(&dotdot, Access)),
        OutsideVault
    );
    let obsidian = sb.vault_dir().join(".obsidian").join("app.json");
    assert_eq!(
        violation(vault.resolve_absolute(&obsidian, Access)),
        ObsidianFolder
    );
    assert_eq!(
        violation(vault.resolve_absolute(Path::new("img/a.png"), Access)),
        OutsideVault
    );
    assert_eq!(
        violation(vault.resolve_absolute(&sb.vault_dir(), Relocate)),
        OutsideVault,
        "Vault のフォルダそのものは、その親から見た名前になるので Vault の外"
    );
}

// ───────────── ジャンクション・シンボリックリンク ─────────────

#[test]
fn junction_to_outside_is_rejected() {
    let sb = Sandbox::new();
    sb.dir("box");
    junction(
        &sb.vault_dir().join("jout"),
        &sb.outside(),
        "junction_to_outside",
    );
    junction(
        &sb.vault_dir().join("box").join("jout"),
        &sb.outside(),
        "junction_to_outside",
    );
    let vault = sb.open();
    for raw in [
        "jout",
        "jout/secret.md",
        "jout/new.md",
        "jout/sub/new.md",
        "JOUT/Secret.md",
    ] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                OutsideVault,
                "{raw}"
            );
        }
    }
    // 外を指すジャンクションを含むフォルダは、移動・削除できない
    assert_eq!(violation(vault.resolve(&vp("box"), Relocate)), OutsideVault);
    // 絶対パスで来ても同じ
    let via = sb.vault_dir().join("jout").join("secret.md");
    assert_eq!(
        violation(vault.resolve_absolute(&via, Access)),
        OutsideVault
    );
}

#[test]
fn junction_to_obsidian_is_rejected() {
    let sb = Sandbox::new();
    sb.file(".obsidian/app.json");
    sb.dir("box");
    junction(
        &sb.vault_dir().join("jobs"),
        &sb.vault_dir().join(".obsidian"),
        "junction_to_obsidian",
    );
    junction(
        &sb.vault_dir().join("box").join("jobs"),
        &sb.vault_dir().join(".obsidian"),
        "junction_to_obsidian",
    );
    let vault = sb.open();
    for raw in ["jobs", "jobs/app.json", "jobs/new.json"] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                ObsidianFolder,
                "{raw}"
            );
        }
    }
    assert_eq!(
        violation(vault.resolve(&vp("box"), Relocate)),
        ContainsObsidian
    );
}

#[test]
fn junction_to_vault_root_cannot_be_relocated() {
    let sb = Sandbox::new();
    sb.dir("box");
    junction(
        &sb.vault_dir().join("jroot"),
        &sb.vault_dir(),
        "junction_to_root",
    );
    junction(
        &sb.vault_dir().join("box").join("jroot"),
        &sb.vault_dir(),
        "junction_to_root",
    );
    let vault = sb.open();
    assert_eq!(violation(vault.resolve(&vp("jroot"), Relocate)), VaultRoot);
    assert_eq!(
        violation(vault.resolve(&vp("box"), Relocate)),
        ContainsObsidian
    );
}

#[test]
fn junction_inside_the_vault_is_allowed() {
    let sb = Sandbox::new();
    sb.file("real/n.md");
    junction(
        &sb.vault_dir().join("jin"),
        &sb.vault_dir().join("real"),
        "junction_inside",
    );
    let vault = sb.open();
    // 中身はリンク先の実体のパスになる
    let note = vault.resolve(&vp("jin/n.md"), Access).unwrap();
    assert_eq!(note.rel.0, "real/n.md");
    // リンクそのものを移動・削除の対象にすると、entry はリンクそのもの、real はリンク先
    let link = vault.resolve(&vp("JIN"), Relocate).unwrap();
    assert_eq!(link.rel.0, "jin");
    assert!(link.entry.ends_with("jin"));
    assert_eq!(
        link.real,
        fs::canonicalize(sb.vault_dir().join("real")).unwrap()
    );
}

#[test]
fn dangling_links_are_rejected() {
    let sb = Sandbox::new();
    let gone = sb.base.join("gone");
    fs::create_dir_all(&gone).unwrap();
    junction(&sb.vault_dir().join("dang"), &gone, "dangling_links");
    fs::remove_dir(&gone).unwrap();
    let vault = sb.open();
    for raw in ["dang", "dang/x.md", "dang/a/b.md"] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                OutsideVault,
                "{raw}"
            );
        }
    }
}

#[test]
#[ignore = "シンボリックリンクの作成権限（開発者モードか管理者）が要る。A1 の記録"]
fn symlinks_to_outside_are_rejected() {
    let sb = Sandbox::new();
    let file_link = sb.vault_dir().join("sl.md");
    let dir_link = sb.vault_dir().join("sldir");
    symlink(
        &file_link,
        &sb.outside().join("secret.md"),
        false,
        "symlinks_to_outside",
    );
    symlink(&dir_link, &sb.outside(), true, "symlinks_to_outside");
    // 相対パスのリンク（`..` で外に出る）
    let rel_link = sb.vault_dir().join("rel.md");
    symlink(
        &rel_link,
        Path::new("..\\outside\\secret.md"),
        false,
        "symlinks_to_outside",
    );
    let vault = sb.open();
    for raw in [
        "sl.md",
        "sldir",
        "sldir/secret.md",
        "sldir/new.md",
        "rel.md",
    ] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                OutsideVault,
                "{raw}"
            );
        }
    }
}

#[test]
#[ignore = "シンボリックリンクの作成権限（開発者モードか管理者）が要る。A1 の記録"]
fn symlink_inside_the_vault_is_allowed() {
    let sb = Sandbox::new();
    sb.file("real.md");
    let link = sb.vault_dir().join("alias.md");
    symlink(
        &link,
        &sb.vault_dir().join("real.md"),
        false,
        "symlink_inside",
    );
    let vault = sb.open();
    let read = vault.resolve(&vp("alias.md"), Access).unwrap();
    assert_eq!(read.rel.0, "alias.md");
    assert_eq!(
        read.real,
        fs::canonicalize(sb.vault_dir().join("real.md")).unwrap()
    );
    // 削除の対象はリンクそのもの（リンク先を消さない）
    let del = vault.resolve(&vp("alias.md"), Relocate).unwrap();
    assert!(del.entry.ends_with("alias.md"));
    assert_ne!(del.entry, del.real);
}

/// 8.3 形式の短い名前（`OBSIDI~1`）で `.obsidian` を指されても拒否する
#[cfg(windows)]
#[test]
fn short_names_cannot_reach_obsidian() {
    let sb = Sandbox::new();
    sb.file(".obsidian/app.json");
    let Some(short) = short_name(&sb.vault_dir().join(".obsidian")) else {
        eprintln!("スキップ（short_names）：このドライブでは 8.3 形式の短い名前が作られない");
        return;
    };
    let vault = sb.open();
    for raw in [
        short.clone(),
        format!("{short}/app.json"),
        format!("{short}/new.json"),
    ] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(&raw), usage)),
                ObsidianFolder,
                "{raw}"
            );
        }
    }
}

/// 8.3 形式の短い名前を得る（作られない環境なら None）
#[cfg(windows)]
fn short_name(dir: &Path) -> Option<String> {
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg(format!(
            "(New-Object -ComObject Scripting.FileSystemObject).GetFolder('{}').ShortName",
            dir.display()
        ))
        .output()
        .ok()?;
    let short = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let long = dir.file_name()?.to_str()?;
    (out.status.success() && !short.is_empty() && short != long).then_some(short)
}

// ───────────── 走査（13 章の補足） ─────────────

/// 走査の結果（読めなかったフォルダが無いことも確かめる）を、パスの順に並べる
fn scanned(vault: &Vault) -> Vec<(String, EntryKind)> {
    let result = vault.scan().unwrap();
    assert!(result.unreadable.is_empty(), "{:?}", result.unreadable);
    let mut list: Vec<_> = result
        .entries
        .into_iter()
        .map(|e| (e.path.0, e.kind))
        .collect();
    list.sort_by(|a, b| a.0.cmp(&b.0));
    list
}

#[test]
fn scan_excludes_dot_entries_and_save_files() {
    let sb = Sandbox::new();
    sb.file("a.md");
    sb.file("img.png");
    sb.file("sub/b.MD");
    sb.file("sub/deeper/c.md");
    sb.dir("empty");
    // 除外するもの
    sb.file(".obsidian/app.json");
    sb.file(".git/HEAD");
    sb.file(".trash/old.md");
    sb.file("sub/.hidden/x.md");
    sb.file(".a.md.1a2b3c.tmp");
    sb.file("sub/.b.MD.1a2b3c.BAK");
    sb.file(".dotfile");
    let vault = sb.open();
    assert_eq!(
        scanned(&vault),
        vec![
            ("a.md".to_string(), EntryKind::Note),
            ("empty".to_string(), EntryKind::Folder),
            ("img.png".to_string(), EntryKind::File),
            ("sub".to_string(), EntryKind::Folder),
            ("sub/b.MD".to_string(), EntryKind::Note),
            ("sub/deeper".to_string(), EntryKind::Folder),
            ("sub/deeper/c.md".to_string(), EntryKind::Note),
        ]
    );
}

#[test]
fn scan_does_not_follow_folder_links() {
    let sb = Sandbox::new();
    sb.file("real/n.md");
    sb.file(".obsidian/app.json");
    junction(&sb.vault_dir().join("jout"), &sb.outside(), "scan_links");
    junction(
        &sb.vault_dir().join("jin"),
        &sb.vault_dir().join("real"),
        "scan_links",
    );
    junction(&sb.vault_dir().join("jroot"), &sb.vault_dir(), "scan_links");
    let vault = sb.open();
    assert_eq!(
        scanned(&vault),
        vec![
            ("real".to_string(), EntryKind::Folder),
            ("real/n.md".to_string(), EntryKind::Note),
        ]
    );
}

#[test]
#[ignore = "シンボリックリンクの作成権限（開発者モードか管理者）が要る。A1 の記録"]
fn scan_includes_file_links_only_inside_the_vault() {
    let sb = Sandbox::new();
    sb.file("real.md");
    sb.file(".obsidian/app.json");
    let v = sb.vault_dir();
    symlink(
        &v.join("alias.md"),
        &v.join("real.md"),
        false,
        "scan_file_links",
    );
    symlink(
        &v.join("out.md"),
        &sb.outside().join("secret.md"),
        false,
        "scan_file_links",
    );
    symlink(
        &v.join("conf.json"),
        &v.join(".obsidian").join("app.json"),
        false,
        "scan_file_links",
    );
    let vault = sb.open();
    assert_eq!(
        scanned(&vault),
        vec![
            ("alias.md".to_string(), EntryKind::Note),
            ("real.md".to_string(), EntryKind::Note),
        ]
    );
}

#[test]
fn excluded_names_match_the_scan_rules() {
    assert!(is_excluded_name(".obsidian"));
    assert!(is_excluded_name(".git"));
    assert!(is_excluded_name(".note.md.abc123.tmp"));
    assert!(is_excluded_name(".note.md.abc123.bak"));
    assert!(!is_excluded_name("note.md"));
    assert!(!is_excluded_name("note.tmp"));
    assert!(is_excluded_rel(".obsidian/app.json"));
    assert!(is_excluded_rel("a/.git/HEAD"));
    assert!(is_excluded_rel("a/.b.md.x.tmp"));
    assert!(!is_excluded_rel("a/b.md"));
}

// ───────────── Vault を開く・open_vault ─────────────

#[test]
fn open_rejects_missing_files_and_relative_paths() {
    let sb = Sandbox::new();
    sb.file("a.md");
    let missing = sb.base.join("nope");
    assert!(matches!(
        Vault::open(missing.to_str().unwrap()),
        Err(IpcError::NotFound { .. })
    ));
    let file = sb.vault_dir().join("a.md");
    assert!(matches!(
        Vault::open(file.to_str().unwrap()),
        Err(IpcError::WrongKind { .. })
    ));
    assert!(matches!(
        Vault::open("relative\\dir"),
        Err(IpcError::Io { .. })
    ));
    assert!(matches!(Vault::open(""), Err(IpcError::Io { .. })));
}

#[test]
fn open_reports_display_path_and_name() {
    let sb = Sandbox::new();
    let vault = sb.open();
    let info = vault.info();
    assert_eq!(info.name, "vault");
    assert!(!info.root.starts_with(r"\\?\"), "{}", info.root);
    assert!(Path::new(&info.root).is_absolute());
    assert_eq!(fs::canonicalize(&info.root).unwrap(), vault.root());
}

#[test]
fn open_vault_replaces_the_current_vault() {
    let first = Sandbox::new();
    first.file("one.md");
    let second = Sandbox::new();
    second.file("two.md");
    let current = CurrentVault::default();
    assert!(matches!(current.get(), Err(IpcError::NoVault)));

    let result = install(
        open_and_scan(first.vault_dir().to_str().unwrap()).unwrap(),
        &current,
    );
    assert_eq!(result.entries.len(), 1);
    assert_eq!(result.entries[0].path.0, "one.md");
    assert!(result.leftovers.is_empty());
    assert!(!result.index_ready);
    assert_eq!(
        current.get().unwrap().root(),
        fs::canonicalize(first.vault_dir()).unwrap()
    );

    // 開けなければ今の Vault のまま
    assert!(open_and_scan(first.base.join("nope").to_str().unwrap()).is_err());
    assert_eq!(
        current.get().unwrap().root(),
        fs::canonicalize(first.vault_dir()).unwrap()
    );

    let result = install(
        open_and_scan(second.vault_dir().to_str().unwrap()).unwrap(),
        &current,
    );
    assert_eq!(result.entries[0].path.0, "two.md");
    let vault = current.get().unwrap();
    // 前の Vault のパスは、新しい Vault では外になる
    let old = first.vault_dir().join("one.md");
    assert_eq!(
        violation(vault.resolve_absolute(&old, Access)),
        OutsideVault
    );
}

#[test]
fn open_vault_result_serializes_per_contract() {
    let sb = Sandbox::new();
    sb.file("a.md");
    let current = CurrentVault::default();
    let result = install(
        open_and_scan(sb.vault_dir().to_str().unwrap()).unwrap(),
        &current,
    );
    let json = serde_json::to_value(&result).unwrap();
    assert_eq!(json["vault"]["name"], "vault");
    // 日時は FILETIME の 10 進の文字列（IPC 契約 1.7）
    let modified = json["entries"][0]["modified"].as_str().unwrap().to_string();
    let created = json["entries"][0]["created"].as_str().unwrap().to_string();
    assert!(modified.parse::<u64>().unwrap() > 0 && created.parse::<u64>().unwrap() > 0);
    assert_eq!(
        json["entries"][0],
        serde_json::json!({ "path": "a.md", "kind": "note", "modified": modified, "created": created })
    );
    assert_eq!(json["leftovers"], serde_json::json!([]));
    assert_eq!(json["indexReady"], false);
    assert!(json["vault"]["session"].as_u64().unwrap() >= 1);
}

#[test]
fn open_vault_assigns_a_new_session_each_time() {
    // 同じフォルダを開き直しても、開くたびに番号が増える（イベントの区別に使う。ipc.md 6 章）
    let sb = Sandbox::new();
    let current = CurrentVault::default();
    let dir = sb.vault_dir().to_str().unwrap().to_string();
    let first = install(open_and_scan(&dir).unwrap(), &current);
    let second = install(open_and_scan(&dir).unwrap(), &current);
    assert!(second.vault.session > first.vault.session);
    assert_eq!(current.get().unwrap().info().session, second.vault.session);
}

// ───────────── 名前の比較・`.obsidian`・走査の端のケース ─────────────

/// U+212A（ケルビン記号）。Unicode の小文字化では `k` になるが、NTFS では `k` と別の名前として共存できる
const KELVIN: &str = "\u{212A}";

/// `k`（Vault）と `K`（U+212A、Vault の外）を兄弟フォルダとして作る
fn kelvin_sandbox() -> (Sandbox, PathBuf, PathBuf) {
    let sb = Sandbox::new();
    let vault_dir = sb.base.join("k");
    let outside = sb.base.join(KELVIN);
    fs::create_dir_all(&vault_dir).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.md"), "secret").unwrap();
    // 2 つが本当に別のフォルダとして作られていること（同じなら前提が崩れている）
    fs::write(vault_dir.join("inside.md"), "x").unwrap();
    assert!(
        !outside.join("inside.md").exists(),
        "k と U+212A が同じフォルダとして扱われた"
    );
    (sb, vault_dir, outside)
}

#[test]
fn containment_does_not_confuse_k_and_kelvin_sign() {
    let (_sb, vault_dir, outside) = kelvin_sandbox();
    junction(&vault_dir.join("escape"), &outside, "kelvin");
    fs::create_dir_all(vault_dir.join("box")).unwrap();
    junction(&vault_dir.join("box").join("escape"), &outside, "kelvin");
    let vault = Vault::open(vault_dir.to_str().unwrap()).unwrap();
    // 既存のファイル・まだ無いファイル・フォルダ・リンクそのもの
    for raw in [
        "escape/secret.md",
        "escape/new.md",
        "escape/sub/new.md",
        "escape",
    ] {
        for usage in [Access, Relocate] {
            assert_eq!(
                violation(vault.resolve(&vp(raw), usage)),
                OutsideVault,
                "{raw}"
            );
        }
    }
    // 移動・削除の対象のフォルダの中にあっても拒否する
    assert_eq!(violation(vault.resolve(&vp("box"), Relocate)), OutsideVault);
    // 絶対パスで来ても同じ
    assert_eq!(
        violation(vault.resolve_absolute(&outside.join("secret.md"), Access)),
        OutsideVault
    );
    assert_eq!(
        violation(vault.resolve_absolute(&vault_dir.join("escape").join("secret.md"), Access)),
        OutsideVault
    );
    // 走査にも出ない
    let names: Vec<String> = scanned(&vault).into_iter().map(|(p, _)| p).collect();
    assert_eq!(names, ["box", "inside.md"]);
}

#[test]
fn rel_components_compares_exactly() {
    let root = Path::new(r"\\?\C:\base\k");
    assert_eq!(
        rel_components(root, Path::new(r"\\?\C:\base\k\a\b.md")),
        Some(vec!["a".to_string(), "b.md".to_string()])
    );
    let kelvin = format!(r"\\?\C:\base\{KELVIN}\secret.md");
    assert_eq!(rel_components(root, Path::new(&kelvin)), None);
    assert_eq!(rel_components(root, Path::new(r"\\?\C:\base\K\x.md")), None);
    assert_eq!(rel_components(root, Path::new(r"\\?\C:\base")), None);
}

#[test]
fn link_name_lookup_rejects_ambiguous_case_matches() {
    let sb = Sandbox::new();
    sb.file("real/n.md");
    let v = sb.vault_dir();
    junction(&v.join("k"), &v.join("real"), "link_name");
    // ASCII の大文字・小文字の違いは同じ名前として通る
    let vault = sb.open();
    assert_eq!(rel_of(vault.resolve(&vp("K"), Relocate)), "k");
    // `k` と U+212A のリンクが並ぶと、どちらを指すか決められないので、完全一致でない限り拒否する
    junction(&v.join(KELVIN), &v.join("real"), "link_name");
    assert_eq!(rel_of(vault.resolve(&vp("k"), Relocate)), "k");
    assert_eq!(rel_of(vault.resolve(&vp(KELVIN), Relocate)), KELVIN);
    assert_eq!(violation(vault.resolve(&vp("K"), Relocate)), InvalidName);
}

#[test]
fn obsidian_check_folds_ntfs_case_variants() {
    // NTFS の大文字化で `.OBSIDIAN` になる綴り（ſ → S、ı → I）も `.obsidian` として拒否する
    for name in [
        ".obsidian",
        ".OBSIDIAN",
        ".ob\u{17F}idian",
        ".obs\u{131}dian",
    ] {
        assert!(is_obsidian(name), "{name}");
    }
    assert!(!is_obsidian(".obsidia"));
}

/// Vault を開き、`.obsidian` の中として拒否されることを確かめる
fn assert_open_rejected_as_obsidian(path: &Path) {
    match Vault::open(path.to_str().unwrap()) {
        Err(IpcError::InvalidPath { violation, .. }) => assert_eq!(violation, ObsidianFolder),
        other => panic!(
            "{} は .obsidian の中として拒否されるはず: {other:?}",
            path.display()
        ),
    }
}

#[test]
fn obsidian_folder_cannot_be_opened_as_vault() {
    let sb = Sandbox::new();
    sb.file(".obsidian/app.json");
    sb.file(".obsidian/plugins/p/main.js");
    let v = sb.vault_dir();
    // 直接・配下・大文字の違い
    assert_open_rejected_as_obsidian(&v.join(".obsidian"));
    assert_open_rejected_as_obsidian(&v.join(".obsidian").join("plugins"));
    assert_open_rejected_as_obsidian(&v.join(".obsidian").join("plugins").join("p"));
    assert_open_rejected_as_obsidian(&v.join(".OBSIDIAN"));
    // ジャンクション経由（名前に .obsidian を含まない別名）
    junction(
        &sb.base.join("alias"),
        &v.join(".obsidian"),
        "open_obsidian",
    );
    assert_open_rejected_as_obsidian(&sb.base.join("alias"));
    assert_open_rejected_as_obsidian(&sb.base.join("alias").join("plugins"));
    // Vault そのものは開ける
    assert!(Vault::open(v.to_str().unwrap()).is_ok());
}

#[cfg(windows)]
#[test]
fn obsidian_folder_cannot_be_opened_via_short_name() {
    let sb = Sandbox::new();
    sb.file(".obsidian/app.json");
    let Some(short) = short_name(&sb.vault_dir().join(".obsidian")) else {
        eprintln!("スキップ（open_short_name）：このドライブでは 8.3 形式の短い名前が作られない");
        return;
    };
    assert_open_rejected_as_obsidian(&sb.vault_dir().join(short));
}

#[test]
fn scan_handles_many_sibling_folders() {
    const COUNT: usize = 3000;
    let sb = Sandbox::new();
    for i in 0..COUNT {
        sb.file(&format!("f{i:04}/n.md"));
    }
    let vault = sb.open();
    let list = scanned(&vault);
    assert_eq!(list.len(), COUNT * 2);
    assert_eq!(
        list.iter().filter(|(_, k)| *k == EntryKind::Folder).count(),
        COUNT
    );
    assert!(list.contains(&("f2999/n.md".to_string(), EntryKind::Note)));
}

#[test]
fn scan_handles_deep_folders() {
    // 260 文字（MAX_PATH）を超える深さ
    const DEPTH: usize = 150;
    let sb = Sandbox::new();
    let rel = vec!["dd"; DEPTH].join("/");
    sb.file(&format!("{rel}/deep.md"));
    let vault = sb.open();
    let list = scanned(&vault);
    assert_eq!(list.len(), DEPTH + 1);
    assert!(list.contains(&(format!("{rel}/deep.md"), EntryKind::Note)));
}

/// テストの間だけ、フォルダの一覧の読み取りを全員に禁止する（落とすと戻す）
#[cfg(windows)]
struct DenyList(PathBuf);

#[cfg(windows)]
impl DenyList {
    fn new(dir: &Path) -> Self {
        let out = Command::new("icacls")
            .arg(dir)
            .args(["/deny", "*S-1-1-0:(RD)"])
            .output()
            .unwrap();
        assert!(out.status.success(), "icacls で拒否を設定できない");
        DenyList(dir.to_path_buf())
    }
}

#[cfg(windows)]
impl Drop for DenyList {
    fn drop(&mut self) {
        let _ = Command::new("icacls")
            .arg(&self.0)
            .args(["/remove:d", "*S-1-1-0"])
            .output();
    }
}

#[cfg(windows)]
#[test]
fn scan_reports_unreadable_folders() {
    let sb = Sandbox::new();
    sb.file("ok/a.md");
    sb.file("locked/hidden.md");
    let vault = sb.open();
    let _deny = DenyList::new(&sb.vault_dir().join("locked"));
    let result = vault.scan().unwrap();
    let mut names: Vec<String> = result.entries.into_iter().map(|e| e.path.0).collect();
    names.sort();
    // フォルダ自体は一覧に入り、中身は読めなかったものとして記録される
    assert_eq!(names, ["locked", "ok", "ok/a.md"]);
    assert_eq!(result.unreadable, [vp("locked")]);
}

/// 新しく付ける名前の規則（設計書 6.4。O1）：空白・`~$` で始まる名前は新しい名前として拒むが、既にあるそのような
/// 名前のファイルは、共通の検証（resolve）を通る（開ける・表示できる）
#[test]
fn unsyncable_new_names() {
    use crate::vault::{check_new_name, strip_unsyncable_prefix};
    for bad in [
        " a.md",
        "  a",
        "~$a.md",
        "~$",
        // OneDrive・SharePoint で使えない名前（大文字・小文字を区別しない）
        ".lock",
        ".LOCK",
        "desktop.ini",
        "Desktop.INI",
        "draft_vti_log.md",
        "_VTI_",
        "\u{309B}a",
        "\u{1027}a.md",
    ] {
        assert_eq!(
            check_new_name(bad),
            Err(PathViolation::UnsyncableName),
            "{bad:?}"
        );
    }
    for ok in [
        "a.md",
        "a b.md",
        "a~$b.md",
        "~a.md",
        "$a.md",
        "\u{3000}全角空白.md",
        "",
        "a.lock",
        "x.lock.md",
        "desktop.ini.md",
        "_vti.md",
        "a\u{309B}.md",
    ] {
        assert_eq!(check_new_name(ok), Ok(()), "{ok:?}");
    }
    assert_eq!(strip_unsyncable_prefix(" ~$ ~$図.png"), "図.png");
    assert_eq!(strip_unsyncable_prefix("~$~$x"), "x");
    assert_eq!(strip_unsyncable_prefix("a ~$b"), "a ~$b");
    assert_eq!(strip_unsyncable_prefix(" ~$"), "");

    let dir = std::env::temp_dir().join(format!(
        "earlymd-o1-names-{}",
        crate::fs_ops::random_token()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(" 既存.md"), "x").unwrap();
    std::fs::write(dir.join("~$既存.md"), "y").unwrap();
    let vault = Vault::open(dir.to_str().unwrap()).unwrap();
    for name in [" 既存.md", "~$既存.md"] {
        for usage in [PathUse::Access, PathUse::Relocate] {
            let r = vault.resolve(&VaultPath(name.into()), usage).unwrap();
            assert!(r.exists, "{name}");
        }
    }
    let scanned: Vec<String> = vault
        .scan()
        .unwrap()
        .entries
        .into_iter()
        .map(|e| e.path.0)
        .collect();
    assert!(
        scanned.contains(&" 既存.md".to_string()) && scanned.contains(&"~$既存.md".to_string())
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

// ───────────── 一覧の日時（TS1。設計書 12.5、IPC 契約 1.7） ─────────────

/// ファイルの実際の更新日時・作成日時（IPC の表し方）
fn actual_times(path: &Path) -> (Option<String>, Option<String>) {
    use std::os::windows::fs::MetadataExt;
    let meta = fs::metadata(path).unwrap();
    (
        Some(meta.last_write_time().to_string()),
        Some(meta.creation_time().to_string()),
    )
}

/// 名前で走査の結果の項目を探す
fn scanned_entry(vault: &Vault, rel: &str) -> FileEntry {
    vault
        .scan()
        .unwrap()
        .entries
        .into_iter()
        .find(|e| e.path.0 == rel)
        .unwrap_or_else(|| panic!("{rel} が一覧に無い"))
}

#[test]
fn scan_reports_file_times_and_null_for_folders() {
    let sb = Sandbox::new();
    sb.file("a.md");
    sb.file("sub/b.png");
    // 作成日時と更新日時をわざと違う値にする（2001-01-01 と 2002-01-01）
    let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(978_307_200);
    let newer = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_009_843_200);
    {
        use std::os::windows::fs::FileTimesExt;
        let f = fs::OpenOptions::new()
            .write(true)
            .open(sb.vault_dir().join("a.md"))
            .unwrap();
        f.set_times(fs::FileTimes::new().set_created(old).set_modified(newer))
            .unwrap();
    }
    let vault = sb.open();
    let a = scanned_entry(&vault, "a.md");
    assert_eq!(
        (a.modified.clone(), a.created.clone()),
        actual_times(&sb.vault_dir().join("a.md"))
    );
    assert_ne!(a.modified, a.created);
    let b = scanned_entry(&vault, "sub/b.png");
    assert_eq!(
        (b.modified, b.created),
        actual_times(&sb.vault_dir().join("sub/b.png"))
    );
    let sub = scanned_entry(&vault, "sub");
    assert_eq!((sub.modified, sub.created), (None, None));
}

/// 走査はファイルを開かずに日時を取る（フォルダの列挙の情報だけを使う。OneDrive のクラウドだけのファイルを
/// 取り込まないため。設計書 12.5）。削除の保留中のファイル（新しく開くと失敗するが、列挙には残る）で確かめる
#[test]
fn scan_times_do_not_open_files() {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, DELETE, FILE_DISPOSITION_INFO,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };
    let sb = Sandbox::new();
    sb.file("pending.md");
    let path = sb.vault_dir().join("pending.md");
    let expected = actual_times(&path);
    let handle = fs::OpenOptions::new()
        .access_mode(DELETE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .open(&path)
        .unwrap();
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: 開いているハンドルと、正しい大きさの構造体を渡す
    let ok = unsafe {
        SetFileInformationByHandle(
            handle.as_raw_handle(),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    assert_ne!(ok, 0, "削除の保留にできない");
    // ファイルは開けない（削除の保留中）。それでも走査は日時を返す＝ファイルを開いていない
    assert!(
        fs::File::open(&path).is_err(),
        "削除の保留中のファイルを開けてしまった"
    );
    let vault = sb.open();
    let entry = scanned_entry(&vault, "pending.md");
    drop(handle);
    assert_eq!((entry.modified, entry.created), expected);
    assert!(!path.exists());
}

/// ファイルへのシンボリックリンクの日時は、リンク先の実体のもの（監視・保存と同じものを指す。設計書 12.5）
#[test]
#[ignore = "シンボリックリンクの作成権限（開発者モードか管理者）が要る。A1 の記録"]
fn scan_reports_link_target_times_for_file_links() {
    let sb = Sandbox::new();
    sb.file("real.md");
    let v = sb.vault_dir();
    let old = std::time::UNIX_EPOCH + std::time::Duration::from_secs(978_307_200);
    {
        use std::os::windows::fs::FileTimesExt;
        let f = fs::OpenOptions::new()
            .write(true)
            .open(v.join("real.md"))
            .unwrap();
        f.set_times(fs::FileTimes::new().set_created(old).set_modified(old))
            .unwrap();
    }
    symlink(
        &v.join("alias.md"),
        &v.join("real.md"),
        false,
        "scan_link_times",
    );
    let vault = sb.open();
    let alias = scanned_entry(&vault, "alias.md");
    assert_eq!(
        (alias.modified, alias.created),
        actual_times(&v.join("real.md"))
    );
    // リンク自体の日時（今）とは違う
    let own = fs::symlink_metadata(v.join("alias.md")).unwrap();
    use std::os::windows::fs::MetadataExt;
    assert_ne!(
        actual_times(&v.join("real.md")).0,
        Some(own.last_write_time().to_string())
    );
}
