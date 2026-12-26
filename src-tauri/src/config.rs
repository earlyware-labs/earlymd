//! 設定と Vault ごとの状態の読み書き（実装計画 C1、設計書 5 章、要求 F-02・N-03・N-07）
//!
//! - 設定：`%APPDATA%\earlymd\settings.json`
//! - Vault ごとの状態：`%APPDATA%\earlymd\vaults\<Vault パスのハッシュ>\state.json`
//!
//! レジストリは使わない（N-03）。保存先のフォルダは [`ConfigStore::new`] で差し替えられる（テストは一時フォルダを使う）。
//!
//! # 保存（N-07）
//!
//! 同じフォルダに一時ファイル `.<名前>.<乱数>.tmp` を新規に作って書き、ディスクに書き出してから
//! 元の名前へ置き換える（`fs::rename`。Windows では置き換えつきの移動）。途中で落ちても、元のファイルか
//! 新しいファイルのどちらかが完全な形で残る。失敗したら一時ファイルを消す。
//!
//! # 壊れたファイル（設計書 5 章、IPC 契約 `get_settings`）
//!
//! 読めない・壊れている・新しすぎる版のファイルは、エラーにせず既定値で起動する。元のファイルは消さずに
//! `<名前>.broken-<日時>` へ移して残す。一部の項目だけが不正なら、その項目だけ既定値にし、元のファイルを同じ名前の
//! 形で複製して残す（次の保存で上書きされるため）。別名で残せなかったときは、元のファイルを上書きしないよう保存を拒否する。
//! 設定の問題は [`ConfigNotice`] として最初の `get_settings` で画面へ返す。Vault ごとの状態の問題はログに残すだけ。
//!
//! # 形式の版
//!
//! どちらのファイルも `version` を持つ（今は 1）。無い・0 なら壊れたもの、このアプリより新しければ
//! `unsupportedVersion` として扱う。版を上げるときは、古い版からの移行を [`load_file`] の版の確認に足す。
//!
//! # 後続タスク向け
//!
//! - C3（起動処理）：Rust 側で最後に開いた Vault を知りたいときは `State<ConfigStore>` の [`ConfigStore::settings`]。
//! - C4（`save_attachment`）：`settings().attachment_folder` は保存時に字面と（開いていれば）その Vault で検証済みだが、
//!   全体の設定なので、使うときに開いている Vault で改めて `Vault::resolve(.., PathUse::Access)` を通すこと。

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tauri::Manager;

use crate::ipc::commands::{
    ConfigNotice, ConfigProblem, FileSortOrder, Layout, SetSettingsArgs, SetVaultStateArgs,
    Settings, SettingsLoad, TagSortOrder, VaultState,
};
use crate::ipc::error::PathViolation;
use crate::ipc::file_mode::{FileModeLayout, FileModeState};
use crate::ipc::types::VaultPath;
use crate::ipc::IpcError;
use crate::vault::{self, CurrentVault, PathUse, Vault};

/// 設定の形式の版
pub const SETTINGS_VERSION: u32 = 1;
/// Vault ごとの状態の形式の版
pub const VAULT_STATE_VERSION: u32 = 1;
/// `%APPDATA%` の下に作るフォルダの名前（決定 G1）
pub const APP_DIR_NAME: &str = "earlymd";

const SETTINGS_FILE: &str = "settings.json";
const VAULTS_DIR: &str = "vaults";
const STATE_FILE: &str = "state.json";
/// ファイルモードの状態（設計書 12.6.9。FM1）
const FILE_MODE_FILE: &str = "file-mode.json";
/// ファイルモードの状態の形式の版
pub const FILE_MODE_STATE_VERSION: u32 = 1;

/// 開発ビルドだけで見る、アプリのデータ（設定と WebView2 のデータ）の置き場所を差し替える環境変数。
///
/// 結合の確認（I1 の CDP の確かめ）で、実際の `%APPDATA%`・`%LOCALAPPDATA%` に書かずに
/// 一時フォルダで動かすために使う。`%APPDATA%` などの環境変数を差し替えても、Tauri は Known Folder の API で
/// 場所を求めるので効かない。
pub const DEV_DATA_DIR_ENV: &str = "EARLYMD_DEV_DATA_DIR";

/// 開発ビルド（`debug_assertions`）で [`DEV_DATA_DIR_ENV`] に絶対パスがあれば、そのフォルダ。
/// 製品ビルドでは常に None（環境変数を見ない）。
pub fn dev_data_dir() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let dir = PathBuf::from(std::env::var_os(DEV_DATA_DIR_ENV)?);
    dir.is_absolute().then_some(dir)
}

/// 設定の既定値（設計書 5 章の例と同じ。画面のモックとも揃える）
pub fn default_settings() -> Settings {
    Settings {
        version: SETTINGS_VERSION,
        last_vault: None,
        attachment_folder: "attachments".into(),
        autosave_delay_ms: 2000,
        layout: Layout {
            left_width: 260,
            right_width: 280,
            left_open: true,
            right_open: true,
        },
    }
}

/// 空の Vault ごとの状態
pub fn empty_vault_state() -> VaultState {
    VaultState {
        version: VAULT_STATE_VERSION,
        open_tabs: Vec::new(),
        active_tab: None,
        expanded_folders: Vec::new(),
        file_sort_order: FileSortOrder::default(),
        tag_sort_order: TagSortOrder::default(),
    }
}

/// ファイルモードの状態の既定値（設計書 12.6.9）
pub fn default_file_mode_state() -> FileModeState {
    FileModeState {
        version: FILE_MODE_STATE_VERSION,
        layout: FileModeLayout {
            right_width: 240,
            right_open: true,
        },
    }
}

/// 設定と Vault ごとの状態の保存先（Tauri の状態として登録する）
#[derive(Debug)]
pub struct ConfigStore {
    /// 保存先のフォルダ。求められなかったら理由（読み込みは既定値、保存は `io`）
    dir: Result<PathBuf, String>,
    inner: Mutex<Inner>,
}

#[derive(Debug, Default)]
struct Inner {
    /// 読み込んだ（保存した）設定。最初に使うときに読む
    settings: Option<Settings>,
    /// まだ画面に返していない設定の問題
    notices: Vec<ConfigNotice>,
    /// 問題があったのに別名で残せなかったファイル。上書きしない
    protected: HashSet<PathBuf>,
    /// このストアで検査済みの Vault ごとの状態のファイル（初回の保存の前に検査するため）
    inspected: HashSet<PathBuf>,
}

impl ConfigStore {
    /// `dir`（`%APPDATA%\earlymd` に当たるフォルダ）に保存する。フォルダは保存するときに作る
    pub fn new(dir: PathBuf) -> Self {
        ConfigStore {
            dir: Ok(dir),
            inner: Mutex::default(),
        }
    }

    /// 保存先を求められなかったとき（既定値で動き、保存は失敗する）
    pub fn unavailable(reason: String) -> Self {
        ConfigStore {
            dir: Err(reason),
            inner: Mutex::default(),
        }
    }

    /// アプリの保存先（`%APPDATA%\earlymd`）。`config_dir` は Windows では FOLDERID_RoamingAppData
    ///
    /// 開発ビルドで [`DEV_DATA_DIR_ENV`] があれば `<そのフォルダ>\earlymd` にする（[`dev_data_dir`]）。
    pub fn for_app<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Self {
        if let Some(base) = dev_data_dir() {
            return Self::new(base.join(APP_DIR_NAME));
        }
        match app.path().config_dir() {
            Ok(base) => Self::new(base.join(APP_DIR_NAME)),
            Err(err) => {
                eprintln!("設定の保存先を求められない（既定値で起動する）: {err}");
                Self::unavailable(err.to_string())
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn dir(&self) -> Result<&Path, IpcError> {
        self.dir.as_deref().map_err(|reason| IpcError::Io {
            path: None,
            message: format!("設定の保存先を求められない: {reason}"),
        })
    }

    /// 設定（最初に呼ばれたときにファイルから読む）
    pub fn settings(&self) -> Settings {
        let mut inner = self.lock();
        self.loaded(&mut inner).clone()
    }

    /// `get_settings`：設定と、まだ返していない問題の知らせ
    pub fn load(&self) -> SettingsLoad {
        let mut inner = self.lock();
        let settings = self.loaded(&mut inner).clone();
        SettingsLoad {
            settings,
            notices: std::mem::take(&mut inner.notices),
        }
    }

    fn loaded<'a>(&self, inner: &'a mut Inner) -> &'a Settings {
        if inner.settings.is_none() {
            let loaded = match &self.dir {
                Ok(dir) => load_file(
                    &dir.join(SETTINGS_FILE),
                    SETTINGS_VERSION,
                    default_settings,
                    parse_settings,
                ),
                Err(_) => Loaded::plain(default_settings()),
            };
            if let Some(notice) = loaded.notice {
                eprintln!("設定ファイルに問題があった: {notice:?}");
                if notice.kept_as.is_none() {
                    inner.protected.insert(PathBuf::from(&notice.file));
                }
                inner.notices.push(notice);
            }
            inner.settings = Some(loaded.value);
        }
        inner.settings.get_or_insert_with(default_settings)
    }

    /// `set_settings`：検証して保存し、保存した値を返す。`vault` は開いている Vault（あれば添付フォルダを
    /// ファイルシステム上でも検証する）
    pub fn save_settings(
        &self,
        given: Settings,
        vault: Option<&Vault>,
    ) -> Result<Settings, IpcError> {
        let settings = validate_settings(given, vault)?;
        let mut inner = self.lock();
        // 読む前に保存すると、壊れたファイルを別名で残す前に上書きしてしまう
        self.loaded(&mut inner);
        let path = self.dir()?.join(SETTINGS_FILE);
        unprotect(&mut inner, &path)?;
        write_json(&path, &settings)?;
        inner.settings = Some(settings.clone());
        Ok(settings)
    }

    /// ファイルモードの状態（`%APPDATA%\earlymdile-mode.json`。無い・読めなければ既定値。設計書 12.6.9）
    pub fn file_mode_state(&self) -> FileModeState {
        let Ok(dir) = self.dir() else {
            return default_file_mode_state();
        };
        let path = dir.join(FILE_MODE_FILE);
        let mut inner = self.lock();
        inspect_file_mode_state(&mut inner, &path)
    }

    /// ファイルモードの状態を保存する（`settings.json` には触れない。設計書 12.6.9）
    pub fn save_file_mode_state(&self, state: FileModeState) -> Result<(), IpcError> {
        let path = self.dir()?.join(FILE_MODE_FILE);
        let state = FileModeState {
            version: FILE_MODE_STATE_VERSION,
            layout: FileModeLayout {
                right_width: state.layout.right_width.clamp(120, 2000),
                right_open: state.layout.right_open,
            },
        };
        let mut inner = self.lock();
        if !inner.inspected.contains(&path) {
            inspect_file_mode_state(&mut inner, &path);
        }
        unprotect(&mut inner, &path)?;
        write_json(&path, &state)
    }

    /// Vault ごとの状態のファイル（`root` は `VaultInfo.root`）
    pub fn vault_state_path(&self, root: &str) -> Result<PathBuf, IpcError> {
        Ok(self
            .dir()?
            .join(VAULTS_DIR)
            .join(vault_key(root))
            .join(STATE_FILE))
    }

    /// `get_vault_state`：無い・読めなければ空の状態
    pub fn vault_state(&self, root: &str) -> VaultState {
        let Ok(path) = self.vault_state_path(root) else {
            return empty_vault_state();
        };
        let mut inner = self.lock();
        inspect_vault_state(&mut inner, &path, root)
    }

    /// `set_vault_state`。このストアでまだ読んでいない Vault なら、置き換える前に既存のファイルを検査する
    /// （`get_vault_state` より先に呼ばれても、壊れたファイルを別名で残さずに上書きしないため）。
    /// 検査・保護の状態の更新・置き換えは、同じロックの中で行う
    pub fn save_vault_state(&self, root: &str, state: VaultState) -> Result<(), IpcError> {
        let path = self.vault_state_path(root)?;
        let state = VaultState {
            version: VAULT_STATE_VERSION,
            ..state
        };
        let mut inner = self.lock();
        if !inner.inspected.contains(&path) {
            inspect_vault_state(&mut inner, &path, root);
        }
        unprotect(&mut inner, &path)?;
        write_json(&path, &state)
    }
}

/// Vault ごとの状態のファイルを読んで検査する。問題があれば別名で残し、残せなければ上書きしないよう記録する
fn inspect_vault_state(inner: &mut Inner, path: &Path, root: &str) -> VaultState {
    let loaded = load_file(
        path,
        VAULT_STATE_VERSION,
        empty_vault_state,
        parse_vault_state,
    );
    if let Some(notice) = loaded.notice {
        eprintln!("Vault ごとの状態のファイルに問題があった（{root}）: {notice:?}");
        if notice.kept_as.is_none() {
            inner.protected.insert(path.to_path_buf());
        }
    }
    inner.inspected.insert(path.to_path_buf());
    loaded.value
}

/// ファイルモードの状態のファイルを読んで検査する（問題があれば別名で残す。知らせは返さない）
fn inspect_file_mode_state(inner: &mut Inner, path: &Path) -> FileModeState {
    let loaded = load_file(
        path,
        FILE_MODE_STATE_VERSION,
        default_file_mode_state,
        parse_file_mode_state,
    );
    if let Some(notice) = loaded.notice {
        eprintln!("ファイルモードの状態のファイルに問題があった: {notice:?}");
        if notice.kept_as.is_none() {
            inner.protected.insert(path.to_path_buf());
        }
    }
    inner.inspected.insert(path.to_path_buf());
    loaded.value
}

/// 別名で残せなかったファイルを、上書きする前にもう一度別名へ移す。移せなければ保存しない
fn unprotect(inner: &mut Inner, path: &Path) -> Result<(), IpcError> {
    if !inner.protected.contains(path) {
        return Ok(());
    }
    match set_aside(path) {
        Ok(kept) => {
            eprintln!(
                "問題のあったファイルを別名で残した: {} → {}",
                path.display(),
                kept.display()
            );
            inner.protected.remove(path);
            Ok(())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            inner.protected.remove(path);
            Ok(())
        }
        Err(err) => Err(IpcError::Io {
            path: Some(path.display().to_string()),
            message: format!("読めなかったファイルを別名で残せないため、上書きしない: {err}"),
        }),
    }
}

/// Vault のパスからフォルダ名を作る。`root` は `Vault::open` が正規化した実体のパス（`VaultInfo.root`）で、
/// その綴りを**そのまま** SHA-256 にかけ、先頭 16 バイトを 16 進で表す（Rust の版によって変わらない値にするため、
/// 標準のハッシュは使わない）。
///
/// 綴りをまとめない理由：Unicode の小文字化でまとめると、NTFS では別のフォルダ（`k` と U+212A ケルビン記号など）が
/// 同じキーになり、一方の Vault の状態の保存がもう一方の状態を上書きする（A1 の包含判定と同じ種類の問題）。
/// 同じフォルダは、どの綴りで開いても正規化で実在する綴りに揃うので、まとめる必要はない。
///
/// 以前（コミット 9d7c1f5）は小文字にしてからハッシュしていた。まだ配布前なので、その方式の状態ファイルからの
/// 移行はしない（前回のタブなどが 1 度だけ復元されないだけ）。
pub fn vault_key(root: &str) -> String {
    Sha256::digest(root.as_bytes())[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

// ───────────── 検証 ─────────────

/// 添付フォルダの設定値を字面で検証し、正規化する（区切りは `/`。空文字列は Vault の最上位）
pub fn normalize_attachment_folder(raw: &str) -> Result<String, PathViolation> {
    vault::check_relative(raw).map(|parts| parts.join("/"))
}

fn violation_name(v: PathViolation) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| format!("{v:?}"))
}

fn invalid(message: String) -> IpcError {
    IpcError::InvalidSettings { message }
}

/// `set_settings` で受け取った設定を検証し、保存する形にする
fn validate_settings(given: Settings, vault: Option<&Vault>) -> Result<Settings, IpcError> {
    if let Some(last) = &given.last_vault {
        if last.trim().is_empty() || !Path::new(last).is_absolute() {
            return Err(invalid(format!("lastVault: 絶対パスでない（{last}）")));
        }
    }
    let attachment = normalize_attachment_folder(&given.attachment_folder).map_err(|v| {
        invalid(format!(
            "attachmentFolder: {}（{}）",
            violation_name(v),
            given.attachment_folder
        ))
    })?;
    if let Some(vault) = vault {
        match vault.resolve(&VaultPath(attachment.clone()), PathUse::Access) {
            Ok(_) => {}
            Err(IpcError::InvalidPath { violation, .. }) => {
                return Err(invalid(format!(
                    "attachmentFolder: {}（{}）",
                    violation_name(violation),
                    given.attachment_folder
                )))
            }
            Err(err) => {
                return Err(IpcError::Io {
                    path: Some(attachment),
                    message: format!("添付フォルダを確かめられない: {err}"),
                })
            }
        }
    }
    Ok(Settings {
        version: SETTINGS_VERSION,
        attachment_folder: attachment,
        ..given
    })
}

// ───────────── 読み込み ─────────────

/// 読み込みの結果
struct Loaded<T> {
    value: T,
    notice: Option<ConfigNotice>,
}

impl<T> Loaded<T> {
    fn plain(value: T) -> Self {
        Loaded {
            value,
            notice: None,
        }
    }
}

/// 設定ファイルを読む。問題があれば既定値にし、元のファイルを別名で残して知らせを作る
fn load_file<T>(
    path: &Path,
    version: u32,
    default: impl Fn() -> T,
    parse: impl Fn(&Map<String, Value>) -> (T, Vec<String>),
) -> Loaded<T> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Loaded::plain(default()),
        Err(err) => {
            return reset_whole(path, ConfigProblem::Unreadable, err.to_string(), default())
        }
    };
    let object = match parse_object(&bytes) {
        Ok(object) => object,
        Err(detail) => return reset_whole(path, ConfigProblem::Broken, detail, default()),
    };
    match object.get("version").and_then(Value::as_u64) {
        None | Some(0) => {
            return reset_whole(
                path,
                ConfigProblem::Broken,
                "版番号（version）が無い、または正しくない".into(),
                default(),
            )
        }
        Some(found) if found > u64::from(version) => {
            return reset_whole(
                path,
                ConfigProblem::UnsupportedVersion,
                format!("版 {found} の形式はこのアプリ（版 {version}）より新しい"),
                default(),
            )
        }
        // 古い版からの移行は、版を上げるときにここへ足す
        Some(_) => {}
    }
    let (value, reset_fields) = parse(&object);
    if reset_fields.is_empty() {
        return Loaded::plain(value);
    }
    // 一部の項目だけ既定値にした。次の保存で上書きされるので、元のファイルを複製して残す
    let (kept_as, detail) = match copy_aside(path) {
        Ok(kept) => (Some(kept), "不正な項目を既定値にした".to_string()),
        Err(err) => (
            None,
            format!("不正な項目を既定値にした（元のファイルを別名で残せなかった: {err}）"),
        ),
    };
    Loaded {
        value,
        notice: Some(ConfigNotice {
            file: path.display().to_string(),
            problem: ConfigProblem::InvalidFields,
            kept_as: kept_as.map(|p| p.display().to_string()),
            reset_fields,
            detail,
        }),
    }
}

/// 全体を既定値にする。元のファイルは別名へ移して残す
fn reset_whole<T>(path: &Path, problem: ConfigProblem, detail: String, value: T) -> Loaded<T> {
    let (kept_as, detail) = match set_aside(path) {
        Ok(kept) => (Some(kept.display().to_string()), detail),
        Err(err) => (
            None,
            format!("{detail}（元のファイルを別名で残せなかった: {err}）"),
        ),
    };
    Loaded {
        value,
        notice: Some(ConfigNotice {
            file: path.display().to_string(),
            problem,
            kept_as,
            reset_fields: Vec::new(),
            detail,
        }),
    }
}

/// JSON のオブジェクトとして読む（メモ帳などが付ける先頭の BOM は許す）
fn parse_object(bytes: &[u8]) -> Result<Map<String, Value>, String> {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    match serde_json::from_slice::<Value>(bytes) {
        Ok(Value::Object(object)) => Ok(object),
        Ok(_) => Err("JSON のオブジェクトでない".into()),
        Err(err) => Err(format!("JSON として読めない: {err}")),
    }
}

/// 1 つの項目を読む。無ければ既定値（古い形式に無い項目）、不正なら既定値にして `reset` に名前を足す
fn field<T: DeserializeOwned>(
    object: &Map<String, Value>,
    name: &str,
    default: T,
    reset: &mut Vec<String>,
) -> T {
    match object.get(name) {
        None => default,
        Some(value) => T::deserialize(value).unwrap_or_else(|_| {
            reset.push(name.into());
            default
        }),
    }
}

fn parse_settings(object: &Map<String, Value>) -> (Settings, Vec<String>) {
    let d = default_settings();
    let mut reset = Vec::new();
    let mut last_vault: Option<String> = field(object, "lastVault", d.last_vault, &mut reset);
    if last_vault
        .as_deref()
        .is_some_and(|p| p.trim().is_empty() || !Path::new(p).is_absolute())
    {
        last_vault = None;
        reset.push("lastVault".into());
    }
    let raw_attachment: String = field(
        object,
        "attachmentFolder",
        d.attachment_folder.clone(),
        &mut reset,
    );
    let attachment_folder = normalize_attachment_folder(&raw_attachment).unwrap_or_else(|_| {
        reset.push("attachmentFolder".into());
        d.attachment_folder
    });
    let settings = Settings {
        version: SETTINGS_VERSION,
        last_vault,
        attachment_folder,
        autosave_delay_ms: field(object, "autosaveDelayMs", d.autosave_delay_ms, &mut reset),
        layout: field(object, "layout", d.layout, &mut reset),
    };
    (settings, reset)
}

fn parse_vault_state(object: &Map<String, Value>) -> (VaultState, Vec<String>) {
    let mut reset = Vec::new();
    let state = VaultState {
        version: VAULT_STATE_VERSION,
        open_tabs: field(object, "openTabs", Vec::new(), &mut reset),
        active_tab: field(object, "activeTab", None, &mut reset),
        expanded_folders: field(object, "expandedFolders", Vec::new(), &mut reset),
        // 知らない値（新しい版のアプリが書いたものなど）は、ファイルを問題扱いにせず既定値にする（設計書 12.5）
        file_sort_order: object
            .get("fileSortOrder")
            .and_then(|v| FileSortOrder::deserialize(v).ok())
            .unwrap_or_default(),
        // タグのペインの並び順も同じ（設計書 12.9）
        tag_sort_order: object
            .get("tagSortOrder")
            .and_then(|v| TagSortOrder::deserialize(v).ok())
            .unwrap_or_default(),
    };
    (state, reset)
}

// ───────────── 書き込み ─────────────

fn parse_file_mode_state(object: &Map<String, Value>) -> (FileModeState, Vec<String>) {
    let d = default_file_mode_state();
    let mut reset = Vec::new();
    let layout: FileModeLayout = field(object, "layout", d.layout.clone(), &mut reset);
    let layout = if (120..=2000).contains(&layout.right_width) {
        layout
    } else {
        reset.push("layout".into());
        d.layout
    };
    (
        FileModeState {
            version: FILE_MODE_STATE_VERSION,
            layout,
        },
        reset,
    )
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), IpcError> {
    let mut bytes = serde_json::to_vec_pretty(value).map_err(|err| IpcError::Internal {
        message: err.to_string(),
    })?;
    bytes.push(b'\n');
    write_atomic(path, &bytes).map_err(|err| IpcError::Io {
        path: Some(path.display().to_string()),
        message: err.to_string(),
    })
}

/// 一時ファイルに書いてから置き換える（N-07）
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("保存先のフォルダが無い"))?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| io::Error::other("保存先のファイル名が無い"))?;
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{name}.{}.tmp", unique_suffix()));
    let result = write_new(&tmp, bytes).and_then(|()| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// 新しいファイルとして書き、ディスクに書き出す（既にあれば失敗する）
fn write_new(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// 一時ファイル名の乱数部分（時刻・プロセス番号・連番を混ぜる。暗号用途ではない）
fn unique_suffix() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let count = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mixed =
        nanos ^ (u64::from(std::process::id()) << 32) ^ count.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    format!("{mixed:016x}")
}

/// 退避名を試す回数の上限
const ASIDE_ATTEMPTS: usize = 1000;

/// 問題のあったファイルを `<名前>.broken-<日時>[-n]` に置く。`place` は既にある名前なら
/// `AlreadyExists` で失敗する（既存のファイルを置き換えない）操作で、そのときは次の名前で試し直す。
/// 「無いと確かめてから置く」と、その間に別のプロセスが同じ名前を作ったときに上書きしてしまうため
fn place_aside(
    path: &Path,
    stamp: &str,
    place: impl Fn(&Path) -> io::Result<()>,
) -> io::Result<PathBuf> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("フォルダが無い"))?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| io::Error::other("ファイル名が無い"))?;
    for n in 0..ASIDE_ATTEMPTS {
        let candidate = if n == 0 {
            dir.join(format!("{name}.broken-{stamp}"))
        } else {
            dir.join(format!("{name}.broken-{stamp}-{n}"))
        };
        match place(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err),
        }
    }
    Err(io::Error::from(io::ErrorKind::AlreadyExists))
}

/// 元のファイルを別名へ移す（全体を既定値にしたとき）
fn set_aside(path: &Path) -> io::Result<PathBuf> {
    set_aside_at(path, &utc_stamp(SystemTime::now()))
}

fn set_aside_at(path: &Path, stamp: &str) -> io::Result<PathBuf> {
    fs::symlink_metadata(path)?;
    place_aside(path, stamp, |target| move_no_replace(path, target))
}

/// 元のファイルを別名へ複製する（一部の項目だけ既定値にしたとき）
fn copy_aside(path: &Path) -> io::Result<PathBuf> {
    copy_aside_at(path, &utc_stamp(SystemTime::now()))
}

fn copy_aside_at(path: &Path, stamp: &str) -> io::Result<PathBuf> {
    place_aside(path, stamp, |target| copy_new(path, target))
}

/// 複製先を新規に作って（既にあれば `AlreadyExists`）中身を写す。失敗したら作りかけの複製先を消す
fn copy_new(from: &Path, to: &Path) -> io::Result<()> {
    let mut source = fs::File::open(from)?;
    let mut target = OpenOptions::new().write(true).create_new(true).open(to)?;
    let result = io::copy(&mut source, &mut target).and_then(|_| target.sync_all());
    if result.is_err() {
        drop(target);
        let _ = fs::remove_file(to);
    }
    result
}

/// 移動先が既にあれば置き換えずに `AlreadyExists` で失敗する移動
/// （`MoveFileExW` に `MOVEFILE_REPLACE_EXISTING` を付けない。`fs::rename` は置き換えてしまう）
#[cfg(windows)]
fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};

    // SAFETY: 引数は呼び出しの間だけ生きている NUL 終端の UTF-16 文字列
    unsafe {
        MoveFileExW(
            &HSTRING::from(from.as_os_str()),
            &HSTRING::from(to.as_os_str()),
            MOVE_FILE_FLAGS(0),
        )
    }
    .map_err(|err| {
        // HRESULT_FROM_WIN32 の形なら Win32 のエラー番号に戻す（ERROR_ALREADY_EXISTS → AlreadyExists）
        let code = err.code().0 as u32;
        if code & 0xFFFF_0000 == 0x8007_0000 {
            io::Error::from_raw_os_error((code & 0xFFFF) as i32)
        } else {
            io::Error::other(err)
        }
    })
}

#[cfg(not(windows))]
fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    // ハードリンクは既にあれば失敗する
    fs::hard_link(from, to)?;
    fs::remove_file(from)
}

/// UTC の日時を `20261116T093000Z` の形にする
fn utc_stamp(time: SystemTime) -> String {
    let secs = time
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let rest = secs % 86_400;
    // 1970-01-01 からの日数を年月日にする（Howard Hinnant の civil_from_days）
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}{month:02}{day:02}T{:02}{:02}{:02}Z",
        rest / 3600,
        rest / 60 % 60,
        rest % 60
    )
}

// ───────────── コマンド（docs/contracts/ipc.md） ─────────────

/// `get_settings`
#[tauri::command]
pub async fn get_settings(store: tauri::State<'_, ConfigStore>) -> Result<SettingsLoad, IpcError> {
    Ok(store.load())
}

/// `set_settings`
#[tauri::command]
pub async fn set_settings(
    args: SetSettingsArgs,
    store: tauri::State<'_, ConfigStore>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<Settings, IpcError> {
    let vault = current.get().ok();
    store.save_settings(args.settings, vault.as_deref())
}

/// `get_vault_state`
#[tauri::command]
pub async fn get_vault_state(
    store: tauri::State<'_, ConfigStore>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<VaultState, IpcError> {
    let vault = current.get()?;
    Ok(store.vault_state(&vault.info().root))
}

/// `set_vault_state`
#[tauri::command]
pub async fn set_vault_state(
    args: SetVaultStateArgs,
    store: tauri::State<'_, ConfigStore>,
    current: tauri::State<'_, CurrentVault>,
) -> Result<(), IpcError> {
    let vault = current.get()?;
    store.save_vault_state(&vault.info().root, args.state)
}

#[cfg(test)]
mod tests;
