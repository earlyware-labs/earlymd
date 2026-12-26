//! 設定と Vault ごとの状態の読み書き（C1）の単体テスト。
//!
//! 保存先はすべてテスト用の一時フォルダ（`%TEMP%\earlymd-c1-test-*`）にし、実際の `%APPDATA%` には書かない。
//! 終わったら一時フォルダごと消す。

use super::*;
use std::collections::HashSet;
use std::process::Command;
use std::sync::atomic::AtomicUsize;

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// テスト用の一時フォルダ。`appdata`（`%APPDATA%\earlymd` の代わり）と `vault`・`outside` を作る
struct Sandbox {
    base: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let base = std::env::temp_dir().join(format!(
            "earlymd-c1-test-{}-{}-{nanos}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(base.join("vault")).unwrap();
        fs::create_dir_all(base.join("outside")).unwrap();
        Sandbox { base }
    }

    fn appdata(&self) -> PathBuf {
        self.base.join("appdata").join(APP_DIR_NAME)
    }

    fn settings_path(&self) -> PathBuf {
        self.appdata().join("settings.json")
    }

    fn store(&self) -> ConfigStore {
        ConfigStore::new(self.appdata())
    }

    fn write_settings(&self, text: &[u8]) {
        fs::create_dir_all(self.appdata()).unwrap();
        fs::write(self.settings_path(), text).unwrap();
    }

    fn vault(&self) -> Vault {
        Vault::open(self.base.join("vault").to_str().unwrap()).unwrap()
    }

    /// フォルダの中の名前の一覧（並べ替え済み）
    fn names(&self, dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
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

fn sample() -> Settings {
    Settings {
        version: 1,
        last_vault: Some(r"C:\Users\me\Notes".into()),
        attachment_folder: "添付/画像".into(),
        autosave_delay_ms: 1500,
        layout: Layout {
            left_width: 300,
            right_width: 200,
            left_open: false,
            right_open: true,
        },
    }
}

fn kept_as(notice: &ConfigNotice) -> PathBuf {
    PathBuf::from(notice.kept_as.as_ref().expect("別名で残している"))
}

// ───────────── 設定 ─────────────

#[test]
fn missing_file_gives_defaults_without_writing() {
    let sb = Sandbox::new();
    let load = sb.store().load();
    assert_eq!(load.settings, default_settings());
    assert!(load.notices.is_empty());
    assert!(!sb.appdata().exists(), "読むだけではフォルダを作らない");
}

#[test]
fn defaults_match_design_example() {
    let json = serde_json::to_value(default_settings()).unwrap();
    assert_eq!(
        json,
        serde_json::json!({
            "version": 1,
            "lastVault": null,
            "attachmentFolder": "attachments",
            "autosaveDelayMs": 2000,
            "layout": { "leftWidth": 260, "rightWidth": 280, "leftOpen": true, "rightOpen": true }
        })
    );
}

#[test]
fn saved_settings_are_restored_by_a_new_store() {
    let sb = Sandbox::new();
    let saved = sb.store().save_settings(sample(), None).unwrap();
    assert_eq!(saved, sample());
    // 起動し直したのと同じ
    let load = sb.store().load();
    assert_eq!(load.settings, sample());
    assert!(load.notices.is_empty());
    // 設計書 5 章の形式（版番号つき・camelCase）で書かれている
    let on_disk: Value = serde_json::from_slice(&fs::read(sb.settings_path()).unwrap()).unwrap();
    assert_eq!(on_disk["version"], 1);
    assert_eq!(on_disk["lastVault"], r"C:\Users\me\Notes");
    assert_eq!(on_disk["layout"]["leftWidth"], 300);
}

#[test]
fn save_replaces_file_and_leaves_no_temporary_files() {
    let sb = Sandbox::new();
    let store = sb.store();
    store.save_settings(default_settings(), None).unwrap();
    store.save_settings(sample(), None).unwrap();
    assert_eq!(sb.names(&sb.appdata()), vec!["settings.json"]);
    assert_eq!(sb.store().settings(), sample());
}

#[test]
fn save_does_not_touch_target_when_temporary_file_cannot_be_written() {
    let sb = Sandbox::new();
    sb.store().save_settings(sample(), None).unwrap();
    let before = fs::read(sb.settings_path()).unwrap();
    // 置き換え先がフォルダだと置き換えに失敗する。元のファイルの代わりにフォルダを置いて確かめる
    let target = sb.appdata().join("blocked.json");
    fs::create_dir_all(target.join("child")).unwrap();
    assert!(write_atomic(&target, b"{}").is_err());
    assert!(target.is_dir(), "置き換えに失敗したら元のまま");
    assert_eq!(
        sb.names(&sb.appdata()),
        vec!["blocked.json", "settings.json"],
        "一時ファイルを残さない"
    );
    assert_eq!(fs::read(sb.settings_path()).unwrap(), before);
}

#[test]
fn version_is_always_written_as_current() {
    let sb = Sandbox::new();
    let saved = sb
        .store()
        .save_settings(
            Settings {
                version: 7,
                ..sample()
            },
            None,
        )
        .unwrap();
    assert_eq!(saved.version, SETTINGS_VERSION);
}

#[test]
fn broken_json_is_kept_aside_and_defaults_are_used() {
    let sb = Sandbox::new();
    sb.write_settings(b"{ \"version\": 1, ");
    let store = sb.store();
    let load = store.load();
    assert_eq!(load.settings, default_settings());
    assert_eq!(load.notices.len(), 1);
    let notice = &load.notices[0];
    assert_eq!(notice.problem, ConfigProblem::Broken);
    assert_eq!(PathBuf::from(&notice.file), sb.settings_path());
    let kept = kept_as(notice);
    assert_eq!(fs::read(&kept).unwrap(), b"{ \"version\": 1, ");
    assert!(kept
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("settings.json.broken-"));
    assert!(!sb.settings_path().exists(), "元の名前からは移した");
    // 2 回目は知らせを返さない
    assert!(store.load().notices.is_empty());
    // 保存できて、残したファイルはそのまま
    store.save_settings(sample(), None).unwrap();
    assert!(kept.exists());
    assert_eq!(sb.store().settings(), sample());
}

#[test]
fn non_object_and_missing_version_are_broken() {
    for text in [
        &b"[1, 2]"[..],
        b"{\"lastVault\": null}",
        b"{\"version\": 0}",
        b"",
    ] {
        let sb = Sandbox::new();
        sb.write_settings(text);
        let load = sb.store().load();
        assert_eq!(load.settings, default_settings());
        assert_eq!(load.notices[0].problem, ConfigProblem::Broken, "{text:?}");
        assert_eq!(fs::read(kept_as(&load.notices[0])).unwrap(), text);
    }
}

#[test]
fn newer_version_is_kept_aside() {
    let sb = Sandbox::new();
    let text = br#"{"version": 2, "lastVault": "C:\\x", "something": true}"#;
    sb.write_settings(text);
    let load = sb.store().load();
    assert_eq!(load.settings, default_settings());
    assert_eq!(load.notices[0].problem, ConfigProblem::UnsupportedVersion);
    assert_eq!(fs::read(kept_as(&load.notices[0])).unwrap(), &text[..]);
}

#[test]
fn invalid_fields_are_reset_individually_and_original_is_copied() {
    let sb = Sandbox::new();
    let text = br#"{
        "version": 1,
        "lastVault": "C:\\Users\\me\\Notes",
        "attachmentFolder": "../outside",
        "autosaveDelayMs": "fast",
        "layout": { "leftWidth": 300, "rightWidth": 200, "leftOpen": false, "rightOpen": true }
    }"#;
    sb.write_settings(text);
    let load = sb.store().load();
    let d = default_settings();
    assert_eq!(
        load.settings,
        Settings {
            attachment_folder: d.attachment_folder,
            autosave_delay_ms: d.autosave_delay_ms,
            ..sample()
        }
    );
    let notice = &load.notices[0];
    assert_eq!(notice.problem, ConfigProblem::InvalidFields);
    assert_eq!(
        notice.reset_fields,
        vec![
            "attachmentFolder".to_string(),
            "autosaveDelayMs".to_string()
        ]
    );
    assert_eq!(fs::read(kept_as(notice)).unwrap(), &text[..]);
    assert!(
        sb.settings_path().exists(),
        "元のファイルは複製して残し、元の名前にも残る"
    );
}

#[test]
fn relative_last_vault_in_file_is_reset() {
    let sb = Sandbox::new();
    sb.write_settings(br#"{"version": 1, "lastVault": "Notes"}"#);
    let load = sb.store().load();
    assert_eq!(load.settings.last_vault, None);
    assert_eq!(load.notices[0].reset_fields, vec!["lastVault".to_string()]);
}

#[test]
fn missing_fields_use_defaults_without_notice() {
    let sb = Sandbox::new();
    sb.write_settings(br#"{"version": 1, "lastVault": "C:\\Notes"}"#);
    let load = sb.store().load();
    assert_eq!(load.settings.last_vault.as_deref(), Some(r"C:\Notes"));
    assert_eq!(load.settings.layout, default_settings().layout);
    assert!(load.notices.is_empty());
}

#[test]
fn utf8_bom_is_accepted() {
    let sb = Sandbox::new();
    sb.write_settings(b"\xEF\xBB\xBF{\"version\": 1, \"autosaveDelayMs\": 500}");
    let load = sb.store().load();
    assert_eq!(load.settings.autosave_delay_ms, 500);
    assert!(load.notices.is_empty());
}

#[test]
fn unreadable_file_is_kept_aside() {
    let sb = Sandbox::new();
    // フォルダは中身をファイルとして読めない
    fs::create_dir_all(sb.settings_path().join("x")).unwrap();
    let load = sb.store().load();
    assert_eq!(load.settings, default_settings());
    assert_eq!(load.notices[0].problem, ConfigProblem::Unreadable);
    assert!(kept_as(&load.notices[0]).join("x").is_dir());
}

/// ほかのプロセスが共有なしで開いている状態を作る（読み込み・移動・削除が共有違反で失敗する）
fn lock_exclusively(path: &Path) -> fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(path)
        .unwrap()
}

#[test]
fn file_that_could_not_be_kept_aside_is_not_overwritten() {
    let sb = Sandbox::new();
    sb.write_settings(b"broken");
    let store = sb.store();
    let lock = lock_exclusively(&sb.settings_path());
    // 読めず、別名へも移せない
    let load = store.load();
    assert_eq!(load.settings, default_settings());
    assert_eq!(load.notices[0].problem, ConfigProblem::Unreadable);
    assert_eq!(load.notices[0].kept_as, None);
    // 保存を拒否し、原本は変わらない（ほかのファイルも作らない）
    assert!(matches!(
        store.save_settings(sample(), None),
        Err(IpcError::Io { .. })
    ));
    drop(lock);
    assert_eq!(fs::read(sb.settings_path()).unwrap(), b"broken");
    assert_eq!(sb.names(&sb.appdata()), vec!["settings.json"]);
    // ロックが外れれば、保存の前に別名へ移してから保存する
    store.save_settings(sample(), None).unwrap();
    let names = sb.names(&sb.appdata());
    assert_eq!(names.len(), 2);
    assert!(names[1].starts_with("settings.json.broken-"));
    assert_eq!(fs::read(sb.appdata().join(&names[1])).unwrap(), b"broken");
    assert_eq!(sb.store().settings(), sample());
}

#[test]
fn unavailable_store_uses_defaults_and_fails_to_save() {
    let store = ConfigStore::unavailable("テスト".into());
    assert_eq!(store.load().settings, default_settings());
    assert!(matches!(
        store.save_settings(sample(), None),
        Err(IpcError::Io { .. })
    ));
}

// ───────────── 設定値の検証 ─────────────

/// 共通のテストデータ。モック（src/lib/ipc/mock/settings.test.ts）も同じものを読む
const SETTINGS_CASES: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../tests/fixtures/settings-cases.json"
));

#[test]
fn shared_settings_cases() {
    let cases: Value = serde_json::from_str(SETTINGS_CASES).unwrap();
    let sb = Sandbox::new();
    let store = sb.store();
    for case in cases["attachmentFolder"].as_array().unwrap() {
        // 長い名前は repeat（text を count 回並べる）で書く
        let input = match case["input"].as_str() {
            Some(input) => input.to_string(),
            None => case["repeat"]["text"]
                .as_str()
                .unwrap()
                .repeat(case["repeat"]["count"].as_u64().unwrap() as usize),
        };
        let input = input.as_str();
        let result = store.save_settings(
            Settings {
                attachment_folder: input.into(),
                ..sample()
            },
            None,
        );
        // expected も violation も無ければ、入力のまま通る
        let expected = match (case["expected"].as_str(), case["violation"].as_str()) {
            (Some(expected), _) => Some(expected),
            (None, None) => Some(input),
            (None, Some(_)) => None,
        };
        if let Some(expected) = expected {
            let saved = result.unwrap_or_else(|e| panic!("{input:?}: {e:?}"));
            assert_eq!(saved.attachment_folder, expected, "{input:?}");
            assert_eq!(
                sb.store().settings().attachment_folder,
                expected,
                "{input:?}"
            );
        } else {
            let violation = case["violation"].as_str().unwrap();
            match result {
                Err(IpcError::InvalidSettings { message }) => assert!(
                    message.starts_with(&format!("attachmentFolder: {violation}")),
                    "{input:?}: {message}"
                ),
                other => panic!("{input:?} は {violation} で拒否する: {other:?}"),
            }
        }
    }
    for case in cases["lastVault"].as_array().unwrap() {
        let input = case["input"].as_str().map(str::to_string);
        let result = store.save_settings(
            Settings {
                last_vault: input.clone(),
                ..sample()
            },
            None,
        );
        if case["valid"].as_bool().unwrap() {
            assert_eq!(result.unwrap().last_vault, input);
        } else {
            match result {
                Err(IpcError::InvalidSettings { message }) => {
                    assert!(message.starts_with("lastVault:"), "{input:?}: {message}")
                }
                other => panic!("{input:?} を拒否する: {other:?}"),
            }
        }
    }
    for case in cases["version"].as_array().unwrap() {
        let saved = store
            .save_settings(
                Settings {
                    version: case["input"].as_u64().unwrap() as u32,
                    ..sample()
                },
                None,
            )
            .unwrap();
        assert_eq!(u64::from(saved.version), case["expected"].as_u64().unwrap());
    }
}

#[test]
fn rejected_settings_are_not_saved() {
    let sb = Sandbox::new();
    let store = sb.store();
    store.save_settings(sample(), None).unwrap();
    let before = fs::read(sb.settings_path()).unwrap();
    for bad in [
        Settings {
            attachment_folder: "../外".into(),
            ..sample()
        },
        Settings {
            last_vault: Some("Notes".into()),
            ..sample()
        },
    ] {
        assert!(store.save_settings(bad, None).is_err());
    }
    assert_eq!(fs::read(sb.settings_path()).unwrap(), before);
    assert_eq!(store.settings(), sample());
}

/// ジャンクションを作る（権限なしで作れる）
fn junction(link: &Path, target: &Path) {
    let out = Command::new("cmd")
        .arg("/C")
        .arg("mklink")
        .arg("/J")
        .arg(link)
        .arg(target)
        .output()
        .unwrap();
    assert!(out.status.success(), "ジャンクションを作れなかった");
}

#[test]
fn attachment_folder_through_junction_to_outside_is_rejected_when_vault_is_open() {
    let sb = Sandbox::new();
    junction(
        &sb.base.join("vault").join("jout"),
        &sb.base.join("outside"),
    );
    let vault = sb.vault();
    let store = sb.store();
    let with = |folder: &str| Settings {
        attachment_folder: folder.into(),
        ..sample()
    };
    assert!(matches!(
        store.save_settings(with("jout/img"), Some(&vault)),
        Err(IpcError::InvalidSettings { .. })
    ));
    // 字面では分からないので、Vault を開いていなければ通る（使うときに C4 が改めて検証する）
    assert!(store.save_settings(with("jout/img"), None).is_ok());
    // 中のまだ無いフォルダは通る
    assert_eq!(
        store
            .save_settings(with("新しい添付"), Some(&vault))
            .unwrap()
            .attachment_folder,
        "新しい添付"
    );
}

// ───────────── Vault ごとの状態 ─────────────

fn state() -> VaultState {
    VaultState {
        version: 1,
        open_tabs: vec![VaultPath("仕事/会議.md".into()), VaultPath("a.md".into())],
        active_tab: Some(VaultPath("a.md".into())),
        expanded_folders: vec![VaultPath("仕事".into())],
        file_sort_order: Default::default(),
        tag_sort_order: Default::default(),
    }
}

#[test]
fn vault_state_is_empty_when_missing_and_round_trips() {
    let sb = Sandbox::new();
    let root = r"C:\Users\me\Notes";
    assert_eq!(sb.store().vault_state(root), empty_vault_state());
    sb.store().save_vault_state(root, state()).unwrap();
    assert_eq!(sb.store().vault_state(root), state());
    // 保存先は vaults\<ハッシュ>\state.json
    let path = sb.store().vault_state_path(root).unwrap();
    assert_eq!(path.file_name().unwrap(), "state.json");
    assert_eq!(
        path.parent().unwrap().parent().unwrap(),
        sb.appdata().join("vaults")
    );
    let key = path
        .parent()
        .unwrap()
        .file_name()
        .unwrap()
        .to_string_lossy()
        .into_owned();
    assert_eq!(key.len(), 32);
    assert!(key.chars().all(|c| c.is_ascii_hexdigit()));
    assert_eq!(sb.names(path.parent().unwrap()), vec!["state.json"]);
}

#[test]
fn vault_state_is_separate_for_folders_that_unicode_lowercasing_would_merge() {
    // NTFS では `k` と U+212A（ケルビン記号）は別の名前。小文字化でまとめると同じキーになっていた
    assert_eq!('\u{212A}'.to_lowercase().to_string(), "k");
    let sb = Sandbox::new();
    let ascii = sb.base.join("vault").join("k");
    let kelvin = sb.base.join("vault").join("\u{212A}");
    fs::create_dir(&ascii).unwrap();
    fs::create_dir(&kelvin).unwrap();
    let a = Vault::open(ascii.to_str().unwrap()).unwrap();
    let b = Vault::open(kelvin.to_str().unwrap()).unwrap();
    assert_ne!(a.info().root, b.info().root, "別のフォルダとして開ける");
    assert_ne!(vault_key(&a.info().root), vault_key(&b.info().root));

    let store = sb.store();
    let other = VaultState {
        open_tabs: vec![VaultPath("b.md".into())],
        active_tab: None,
        ..state()
    };
    store.save_vault_state(&a.info().root, state()).unwrap();
    store
        .save_vault_state(&b.info().root, other.clone())
        .unwrap();
    // 相互に上書きしない（作り直したストアでも）
    for store in [store, sb.store()] {
        assert_eq!(store.vault_state(&a.info().root), state());
        assert_eq!(store.vault_state(&b.info().root), other);
    }
    assert_eq!(sb.names(&sb.appdata().join("vaults")).len(), 2);
}

#[test]
fn same_folder_opened_with_different_spelling_shares_state() {
    let sb = Sandbox::new();
    fs::create_dir(sb.base.join("vault").join("Notes")).unwrap();
    let a = Vault::open(sb.base.join("vault").join("Notes").to_str().unwrap()).unwrap();
    let b = Vault::open(sb.base.join("VAULT").join("notes").to_str().unwrap()).unwrap();
    assert_eq!(a.info().root, b.info().root, "正規化で実在する綴りに揃う");
    sb.store()
        .save_vault_state(&a.info().root, state())
        .unwrap();
    assert_eq!(sb.store().vault_state(&b.info().root), state());
}

#[test]
fn vault_key_is_stable_and_does_not_merge_spellings() {
    // 値が変わらないこと（保存先が版ごとに変わると前回の状態を失う）
    assert_eq!(vault_key(r"C:\Notes"), vault_key(r"C:\Notes"));
    assert_eq!(vault_key(r"C:\Notes").len(), 32);
    assert_ne!(vault_key(r"C:\Notes\A"), vault_key(r"C:\Notes\B"));
    // 綴りはまとめない（同じフォルダの綴りを揃えるのは Vault::open の正規化）
    assert_ne!(vault_key(r"C:\Notes\k"), vault_key("C:\\Notes\\\u{212A}"));
}

/// Vault ごとの状態のファイルを先に置いておく
fn existing_state(sb: &Sandbox, root: &str, bytes: &[u8]) -> PathBuf {
    let path = sb.store().vault_state_path(root).unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, bytes).unwrap();
    path
}

/// get_vault_state より先に set_vault_state が呼ばれても、壊れた・新しい版のファイルを別名で残す
#[test]
fn saving_first_keeps_broken_state_aside() {
    for bytes in [&b"{oops"[..], br#"{"version": 2, "openTabs": ["x.md"]}"#] {
        let sb = Sandbox::new();
        let path = existing_state(&sb, "C:\\V", bytes);
        let store = sb.store();
        store.save_vault_state("C:\\V", state()).unwrap();
        let names = sb.names(path.parent().unwrap());
        assert_eq!(names.len(), 2, "{names:?}");
        assert_eq!(names[0], "state.json");
        assert!(names[1].starts_with("state.json.broken-"));
        assert_eq!(fs::read(path.with_file_name(&names[1])).unwrap(), bytes);
        assert_eq!(sb.store().vault_state("C:\\V"), state());
    }
}

#[test]
fn saving_first_does_not_set_aside_valid_state() {
    let sb = Sandbox::new();
    let path = existing_state(&sb, "C:\\V", br#"{"version": 1, "openTabs": ["x.md"]}"#);
    sb.store().save_vault_state("C:\\V", state()).unwrap();
    assert_eq!(sb.names(path.parent().unwrap()), vec!["state.json"]);
}

#[test]
fn saving_first_refuses_when_broken_state_cannot_be_kept_aside() {
    let sb = Sandbox::new();
    let path = existing_state(&sb, "C:\\V", b"{oops");
    let store = sb.store();
    let lock = lock_exclusively(&path);
    assert!(matches!(
        store.save_vault_state("C:\\V", state()),
        Err(IpcError::Io { .. })
    ));
    drop(lock);
    assert_eq!(fs::read(&path).unwrap(), b"{oops", "原本は変わらない");
    assert_eq!(sb.names(path.parent().unwrap()), vec!["state.json"]);
    // ロックが外れれば別名へ移してから保存する
    store.save_vault_state("C:\\V", state()).unwrap();
    assert_eq!(sb.names(path.parent().unwrap()).len(), 2);
    assert_eq!(store.vault_state("C:\\V"), state());
}

// ───────────── 退避名の競合 ─────────────

#[test]
fn set_aside_does_not_replace_existing_backup() {
    let sb = Sandbox::new();
    sb.write_settings(b"mine");
    let taken = sb.appdata().join("settings.json.broken-STAMP");
    fs::write(&taken, b"other").unwrap();
    let kept = set_aside_at(&sb.settings_path(), "STAMP").unwrap();
    assert_eq!(kept, sb.appdata().join("settings.json.broken-STAMP-1"));
    assert_eq!(fs::read(&taken).unwrap(), b"other");
    assert_eq!(fs::read(&kept).unwrap(), b"mine");
    assert!(!sb.settings_path().exists());
}

#[test]
fn move_no_replace_fails_with_already_exists() {
    let sb = Sandbox::new();
    let from = sb.base.join("a");
    let to = sb.base.join("b");
    fs::write(&from, b"a").unwrap();
    fs::write(&to, b"b").unwrap();
    let err = move_no_replace(&from, &to).unwrap_err();
    assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
    assert_eq!(fs::read(&from).unwrap(), b"a");
    assert_eq!(fs::read(&to).unwrap(), b"b");
}

#[test]
fn copy_aside_does_not_replace_existing_backup() {
    let sb = Sandbox::new();
    sb.write_settings(b"mine");
    for n in ["settings.json.broken-STAMP", "settings.json.broken-STAMP-1"] {
        fs::write(sb.appdata().join(n), n).unwrap();
    }
    let kept = copy_aside_at(&sb.settings_path(), "STAMP").unwrap();
    assert_eq!(kept, sb.appdata().join("settings.json.broken-STAMP-2"));
    assert_eq!(fs::read(&kept).unwrap(), b"mine");
    assert_eq!(
        fs::read(sb.appdata().join("settings.json.broken-STAMP")).unwrap(),
        b"settings.json.broken-STAMP"
    );
    assert!(sb.settings_path().exists(), "複製なので元は残る");
}

#[test]
fn concurrent_copies_with_same_name_get_distinct_backups() {
    let sb = Sandbox::new();
    sb.write_settings(b"original");
    let path = sb.settings_path();
    let kept: Vec<PathBuf> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..8)
            .map(|_| s.spawn(|| copy_aside_at(&path, "STAMP").unwrap()))
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let unique: HashSet<&PathBuf> = kept.iter().collect();
    assert_eq!(unique.len(), 8, "同じ名前を 2 つの複製が使わない");
    for k in &kept {
        assert_eq!(fs::read(k).unwrap(), b"original");
    }
}

#[test]
fn two_stores_keep_both_broken_files() {
    // 2 つのストア（別のプロセスの代わり）が同じフォルダで続けて壊れたファイルを退避する（同じ秒なら同じ名前を狙う）
    let sb = Sandbox::new();
    sb.write_settings(b"first");
    let a = sb.store().load();
    sb.write_settings(b"second");
    let b = sb.store().load();
    let (ka, kb) = (kept_as(&a.notices[0]), kept_as(&b.notices[0]));
    assert_ne!(ka, kb);
    assert_eq!(fs::read(ka).unwrap(), b"first");
    assert_eq!(fs::read(kb).unwrap(), b"second");
}

#[test]
fn vault_state_version_is_written_as_current() {
    let sb = Sandbox::new();
    sb.store()
        .save_vault_state(
            "C:\\V",
            VaultState {
                version: 9,
                ..state()
            },
        )
        .unwrap();
    assert_eq!(sb.store().vault_state("C:\\V").version, VAULT_STATE_VERSION);
}

#[test]
fn broken_vault_state_is_kept_aside_and_empty_state_is_used() {
    let sb = Sandbox::new();
    let store = sb.store();
    let path = store.vault_state_path("C:\\V").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"{oops").unwrap();
    assert_eq!(store.vault_state("C:\\V"), empty_vault_state());
    let names = sb.names(path.parent().unwrap());
    assert_eq!(names.len(), 1);
    assert!(names[0].starts_with("state.json.broken-"));
    // 設定の知らせには混ぜない
    assert!(store.load().notices.is_empty());
    store.save_vault_state("C:\\V", state()).unwrap();
    assert_eq!(store.vault_state("C:\\V"), state());
}

#[test]
fn invalid_vault_state_fields_are_reset() {
    let sb = Sandbox::new();
    let store = sb.store();
    let path = store.vault_state_path("C:\\V").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        &path,
        br#"{"version": 1, "openTabs": "a.md", "activeTab": "a.md", "expandedFolders": ["f"]}"#,
    )
    .unwrap();
    let loaded = store.vault_state("C:\\V");
    assert_eq!(loaded.open_tabs, Vec::<VaultPath>::new());
    assert_eq!(loaded.active_tab, Some(VaultPath("a.md".into())));
    assert_eq!(loaded.expanded_folders, vec![VaultPath("f".into())]);
}

// ───────────── その他 ─────────────

#[test]
fn utc_stamp_formats_dates() {
    assert_eq!(utc_stamp(UNIX_EPOCH), "19700101T000000Z");
    let t = UNIX_EPOCH + std::time::Duration::from_secs(1_795_340_096);
    assert_eq!(utc_stamp(t), "20261122T093456Z");
    let leap = UNIX_EPOCH + std::time::Duration::from_secs(951_782_400);
    assert_eq!(utc_stamp(leap), "20000229T000000Z");
}

#[test]
fn source_does_not_use_registry() {
    // N-03：設定はファイルだけに保存する
    let source = include_str!("../config.rs");
    for word in ["Registry", "HKEY_", "RegSetValue", "RegCreateKey", "winreg"] {
        assert!(!source.contains(word), "{word}");
    }
}

// ───────────── ファイルツリーの並び順（TS1。設計書 12.5、IPC 契約 1.7） ─────────────

#[test]
fn file_sort_order_round_trips() {
    use crate::ipc::commands::FileSortOrder::*;
    let sb = Sandbox::new();
    let root = r"C:\Users\me\Notes";
    for order in [
        NameAsc,
        NameDesc,
        ModifiedDesc,
        ModifiedAsc,
        CreatedDesc,
        CreatedAsc,
    ] {
        let s = VaultState {
            file_sort_order: order,
            ..state()
        };
        sb.store().save_vault_state(root, s.clone()).unwrap();
        assert_eq!(sb.store().vault_state(root), s);
    }
    // JSON の名前と値
    let text = fs::read_to_string(sb.store().vault_state_path(root).unwrap()).unwrap();
    assert!(text.contains(r#""fileSortOrder": "createdAsc""#), "{text}");
}

/// 無い・知らない値の `fileSortOrder` は nameAsc にする。ほかの項目はそのまま、ファイルを問題扱いにしない（別名で残さない）
#[test]
fn missing_or_unknown_file_sort_order_reads_as_name_asc() {
    let sb = Sandbox::new();
    let root = r"C:\Users\me\Notes";
    for value in [
        "",
        r#","fileSortOrder":"sizeDesc""#,
        r#","fileSortOrder":3"#,
    ] {
        let json = format!(
            r#"{{"version":1,"openTabs":["a.md"],"activeTab":"a.md","expandedFolders":["仕事"]{value}}}"#
        );
        let path = existing_state(&sb, root, json.as_bytes());
        let loaded = sb.store().vault_state(root);
        assert_eq!(
            loaded.file_sort_order,
            crate::ipc::commands::FileSortOrder::NameAsc,
            "{value}"
        );
        assert_eq!(loaded.open_tabs, vec![VaultPath("a.md".into())], "{value}");
        assert_eq!(
            loaded.expanded_folders,
            vec![VaultPath("仕事".into())],
            "{value}"
        );
        let names: Vec<String> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["state.json"], "{value}");
    }
}

/// `set_vault_state` の引数に `fileSortOrder` が無くても・知らない値でも nameAsc として受け付ける
#[test]
fn set_vault_state_args_without_file_sort_order_are_accepted() {
    let args: SetVaultStateArgs = serde_json::from_str(
        r#"{"state":{"version":1,"openTabs":[],"activeTab":null,"expandedFolders":[]}}"#,
    )
    .unwrap();
    assert_eq!(
        args.state.file_sort_order,
        crate::ipc::commands::FileSortOrder::NameAsc
    );
    let args: SetVaultStateArgs = serde_json::from_str(
        r#"{"state":{"version":1,"openTabs":[],"activeTab":null,"expandedFolders":[],"fileSortOrder":"x"}}"#,
    )
    .unwrap();
    assert_eq!(
        args.state.file_sort_order,
        crate::ipc::commands::FileSortOrder::NameAsc
    );
    let args: SetVaultStateArgs = serde_json::from_str(
        r#"{"state":{"version":1,"openTabs":[],"activeTab":null,"expandedFolders":[],"fileSortOrder":"modifiedDesc"}}"#,
    )
    .unwrap();
    assert_eq!(
        args.state.file_sort_order,
        crate::ipc::commands::FileSortOrder::ModifiedDesc
    );
}

// ───────────── タグのペインの並び順（TS2。設計書 12.9、IPC 契約 1.9） ─────────────

#[test]
fn tag_sort_order_round_trips() {
    use crate::ipc::commands::TagSortOrder::*;
    let sb = Sandbox::new();
    let root = r"C:\Users\me\Notes";
    for order in [NameAsc, NameDesc, CountDesc, CountAsc] {
        let s = VaultState {
            tag_sort_order: order,
            file_sort_order: crate::ipc::commands::FileSortOrder::ModifiedDesc,
            ..state()
        };
        sb.store().save_vault_state(root, s.clone()).unwrap();
        assert_eq!(sb.store().vault_state(root), s);
    }
    // JSON の名前と値。ファイルツリーの並び順と混ざらない
    let text = fs::read_to_string(sb.store().vault_state_path(root).unwrap()).unwrap();
    assert!(text.contains(r#""tagSortOrder": "countAsc""#), "{text}");
    assert!(
        text.contains(r#""fileSortOrder": "modifiedDesc""#),
        "{text}"
    );
}

/// 無い・知らない値・文字列でない値の `tagSortOrder` は nameAsc にする。ほかの項目（`fileSortOrder` を含む）はそのまま、
/// ファイルを問題扱いにしない（別名で残さない）
#[test]
fn missing_or_unknown_tag_sort_order_reads_as_name_asc() {
    let sb = Sandbox::new();
    let root = r"C:\Users\me\Notes";
    for value in [
        "",
        r#","tagSortOrder":"modifiedDesc""#,
        r#","tagSortOrder":3"#,
        r#","tagSortOrder":null"#,
    ] {
        let json = format!(
            r#"{{"version":1,"openTabs":["a.md"],"activeTab":"a.md","expandedFolders":["仕事"],"fileSortOrder":"createdDesc"{value}}}"#
        );
        let path = existing_state(&sb, root, json.as_bytes());
        let loaded = sb.store().vault_state(root);
        assert_eq!(
            loaded.tag_sort_order,
            crate::ipc::commands::TagSortOrder::NameAsc,
            "{value}"
        );
        assert_eq!(
            loaded.file_sort_order,
            crate::ipc::commands::FileSortOrder::CreatedDesc,
            "{value}"
        );
        assert_eq!(loaded.open_tabs, vec![VaultPath("a.md".into())], "{value}");
        let names: Vec<String> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["state.json"], "{value}");
    }
}

/// `set_vault_state` の引数に `tagSortOrder` が無くても・知らない値でも nameAsc として受け付ける
#[test]
fn set_vault_state_args_without_tag_sort_order_are_accepted() {
    use crate::ipc::commands::TagSortOrder;
    let parse = |extra: &str| -> TagSortOrder {
        let json = format!(
            r#"{{"state":{{"version":1,"openTabs":[],"activeTab":null,"expandedFolders":[],"fileSortOrder":"nameDesc"{extra}}}}}"#
        );
        let args: SetVaultStateArgs = serde_json::from_str(&json).unwrap();
        assert_eq!(
            args.state.file_sort_order,
            crate::ipc::commands::FileSortOrder::NameDesc
        );
        args.state.tag_sort_order
    };
    assert_eq!(parse(""), TagSortOrder::NameAsc);
    assert_eq!(parse(r#","tagSortOrder":"x""#), TagSortOrder::NameAsc);
    assert_eq!(parse(r#","tagSortOrder":false"#), TagSortOrder::NameAsc);
    assert_eq!(
        parse(r#","tagSortOrder":"countDesc""#),
        TagSortOrder::CountDesc
    );
    assert_eq!(
        parse(r#","tagSortOrder":"nameDesc""#),
        TagSortOrder::NameDesc
    );
    assert_eq!(
        parse(r#","tagSortOrder":"countAsc""#),
        TagSortOrder::CountAsc
    );
}
