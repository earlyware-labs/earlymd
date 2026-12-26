//! ファイルモード（実装計画 FM1、設計書 12.6、要求 FM-01〜FM-11）
//!
//! - [`FileMode`]：Tauri の状態。開いたファイルの登録（`FileRegistry`。設計書 12.6.4）、ファイルモードのウィンドウと
//!   Vault のウィンドウへの頼みの列（12.6.2）、引き継ぎ（12.6.6）、ファイルごとの監視（12.6.7）を持つ。
//! - 振り分け（[`FileMode::route`]）：起動の引数・2 つ目の起動・開くダイアログ・リンクで開くパスを、
//!   既に開いているタブ・今の Vault の中のノート・ファイルモードのどれにするか決める。
//! - ウィンドウを作る・前面に出す・イベントを送る・メッセージボックスを出す処理は [`WindowShell`] にまとめる
//!   （テストでは差し替える。製品は [`TauriShell`]）。
//! - コマンドの本体は [`commands`]。どのコマンドも、呼び出し元のウィンドウのラベルが決まったものかを確かめる
//!   （capability で先に拒まれるので念のため。設計書 6.2）。
//!
//! 登録したファイルは、その親フォルダを最上位とする小さな Vault（`Vault::open`。走査・監視・索引はしない）を持ち、
//! 既存のパス検証・読み込み・原子的保存・添付の保存・既定のアプリで開く処理をその範囲で使う（設計書 12.6.4）。

pub mod check;
pub mod commands;
pub mod dialog;
pub mod link;
pub mod shell;
pub mod watch;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::ipc::events::{FileChange, FileChangedPayload};
use crate::ipc::file_mode::{
    FilePath, FileWindowRequest, FileWindowRequests, OpenProblem, OpenProblemReason,
    VaultWindowRequest, WindowRequestOutcome,
};
use crate::ipc::types::{Fingerprint, VaultPath};
use crate::vault::{is_excluded_rel, PathUse, Vault};

pub use shell::{TauriShell, WindowShell};

use check::{path_key, Openable};

/// ファイルモードのウィンドウのラベル（capabilities/file-mode.json と同じ）
pub const FILE_WINDOW_LABEL: &str = "file";

/// 開いたファイル 1 件
#[derive(Debug)]
pub struct Registered {
    /// 表示用の絶対パス
    pub path: FilePath,
    /// 実体の絶対パス（`\\?\` の形）
    pub real: PathBuf,
    /// 親フォルダ（範囲の最上位）を最上位とする Vault
    pub scope: Arc<Vault>,
    /// 実体の名前（範囲の中のパス）
    pub name: String,
    /// 監視が知っている状態（`read_file`・`save_file`・監視が更新する）
    known: Known,
    /// 保存などで書き換え中の数（その間は監視の通知を後回しにする。設計書 8.5 と同じ考え方）
    writing: u32,
    /// 書き換え中に届いた通知（終わったら調べ直す）
    deferred: bool,
    /// 登録ごとに一意な番号（閉じて同じパスを登録し直したとき、前の登録で読んだ結果を新しい登録に当てはめない）
    registration: u64,
    /// 記録（known）を変えるたびに増える番号。監視が読み始めてから反映するまでに保存・読み込みが挟まったら、
    /// 読んだ結果を捨てる（古い指紋で巻き戻さない）
    generation: u64,
    /// 開く前にバックアップから元の名前に戻した（戻したバックアップの名前。最初の `read_file` が返す）
    restored_from: Option<String>,
}

impl Registered {
    /// 範囲の中のパス（ファイル名）
    pub fn rel(&self) -> VaultPath {
        VaultPath(self.name.clone())
    }

    fn folder_key(&self) -> String {
        path_key(&self.scope.info().root)
    }
}

/// 監視が知っているファイルの状態
#[derive(Debug, Clone, PartialEq, Eq)]
enum Known {
    /// まだ読んでいない（通知が来ても調べない）
    Unknown,
    /// この指紋の内容がある
    Present(Fingerprint),
    /// 無い
    Absent,
}

/// Vault のウィンドウへの頼みの用途（結果を受け取ったときの後始末）
#[derive(Debug, Clone, PartialEq, Eq)]
enum PendingVault {
    /// 引き継ぎ（`hand_over_file_to_vault`）。キーは登録のキー
    HandOver { key: String },
    /// 「このフォルダを Vault として開く」。開けたら `key` のファイルを引き継ぐ
    OpenVault { key: Option<String> },
    /// そのほか（振り分け・新規作成）
    Plain,
}

#[derive(Default)]
struct Inner {
    /// ファイルモードのウィンドウの番号（作るたびに 1 増える。0 はまだ無い）
    session: u64,
    /// 開いたファイル（キーは表示用のパスのキー）
    files: BTreeMap<String, Registered>,
    /// ファイルモードのウィンドウへの頼み
    file_requests: Vec<FileWindowRequest>,
    /// Vault のウィンドウへの頼み
    vault_requests: Vec<VaultWindowRequest>,
    /// Vault のウィンドウの結果を待っている頼み
    pending: HashMap<u64, PendingVault>,
    next_id: u64,
    /// 登録の通し番号
    next_registration: u64,
    /// 引き継ぎ中のファイル（持ち主の確かめで Vault のウィンドウに開かせる）
    handing_over: HashSet<String>,
    /// 親フォルダごとの監視（キーはフォルダのキー）
    watches: HashMap<String, watch::FolderWatch>,
    /// 監視のイベントの送り先（登録したときのもの。調べ直しを後回しにしたときに使う）
    emitter: Option<Arc<dyn Emitter>>,
}

/// ファイルモードの状態（Tauri の状態として登録する）。2 つ目の Mutex は振り分けを 1 件ずつ行うためのもの
/// （判定・登録・ウィンドウの作成をまとめて直列にする。Inner のロックより先に取る）
#[derive(Clone, Default)]
pub struct FileMode(Arc<Mutex<Inner>>, Arc<Mutex<()>>);

/// 1 件の振り分けの結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Routed {
    /// ファイルモードのタブ（既に開いていたものを含む）
    FileMode(FilePath),
    /// Vault のウィンドウ
    Vault,
}

impl FileMode {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 振り分けを 1 件ずつ行うためのロック
    fn routing(&self) -> MutexGuard<'_, ()> {
        self.1.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 次の頼みの番号
    fn next_id(inner: &mut Inner) -> u64 {
        inner.next_id += 1;
        inner.next_id
    }

    /// ファイルモードのウィンドウを作った（番号を進める）
    pub fn window_created(&self) -> u64 {
        let mut inner = self.lock();
        inner.session += 1;
        inner.session
    }

    /// 今のファイルモードのウィンドウの番号
    pub fn session(&self) -> u64 {
        self.lock().session
    }

    /// ファイルモードのウィンドウを閉じた：登録・頼み・監視をすべて捨てる
    pub fn file_window_destroyed(&self) {
        let watches: Vec<_> = {
            let mut inner = self.lock();
            inner.files.clear();
            inner.file_requests.clear();
            inner.handing_over.clear();
            inner.watches.drain().map(|(_, w)| w).collect()
        };
        // 監視の処理役は FileMode のロックを取るので、ロックの外で止める
        drop(watches);
    }

    /// Vault のウィンドウを閉じた：結果を返していない頼みは `failed` として扱う
    pub fn main_window_destroyed(&self, shell: &dyn WindowShell) {
        let pending: Vec<u64> = {
            let mut inner = self.lock();
            inner.vault_requests.clear();
            inner.pending.keys().copied().collect()
        };
        for id in pending {
            self.report(id, WindowRequestOutcome::Failed, None, shell);
        }
        shell.notify_membership();
    }

    // ───────────── 振り分け（設計書 12.6.2） ─────────────

    /// パスを振り分ける。開けなかったものを返す。`vault` は今の Vault（Vault のウィンドウが無ければ None）
    pub fn route(
        &self,
        paths: &[String],
        vault: Option<&Arc<Vault>>,
        shell: &dyn WindowShell,
    ) -> (Vec<Routed>, Vec<OpenProblem>) {
        let _routing = self.routing();
        let mut routed = Vec::new();
        let mut problems = Vec::new();
        for raw in paths {
            match self.route_one_locked(raw, None, vault, shell) {
                Ok(r) => routed.push(r),
                Err(reason) => problems.push(OpenProblem {
                    path: raw.clone(),
                    reason,
                }),
            }
        }
        (routed, problems)
    }

    /// 1 件を振り分ける（`heading` はリンクの見出し）
    pub fn route_one(
        &self,
        raw: &str,
        heading: Option<String>,
        vault: Option<&Arc<Vault>>,
        shell: &dyn WindowShell,
    ) -> Result<Routed, OpenProblemReason> {
        let _routing = self.routing();
        self.route_one_locked(raw, heading, vault, shell)
    }

    /// [`FileMode::route_one`] の中身（振り分けのロックを持って呼ぶ）
    fn route_one_locked(
        &self,
        raw: &str,
        heading: Option<String>,
        vault: Option<&Arc<Vault>>,
        shell: &dyn WindowShell,
    ) -> Result<Routed, OpenProblemReason> {
        let (openable, restored) = match check::check_openable(raw) {
            Ok(o) => (o, None),
            Err(OpenProblemReason::NotFound) => {
                // 置き換えの途中の強制終了で元の名前が消えていれば、バックアップから戻して開く（設計書 12.6.4）
                match restore::restore_missing(raw) {
                    restore::Restore::Restored { backup } => {
                        (check::check_openable(raw)?, Some(backup))
                    }
                    restore::Restore::Nothing => return Err(OpenProblemReason::NotFound),
                    restore::Restore::Failed => return Err(OpenProblemReason::BackupNotRestored),
                }
            }
            Err(e) => return Err(e),
        };
        Ok(self.route_openable_locked(openable, restored, heading, vault, shell))
    }

    /// 確かめたファイルを振り分ける（12.6.2 の 2〜4）
    pub(crate) fn route_openable(
        &self,
        openable: Openable,
        restored: Option<String>,
        heading: Option<String>,
        vault: Option<&Arc<Vault>>,
        shell: &dyn WindowShell,
    ) -> Routed {
        let _routing = self.routing();
        self.route_openable_locked(openable, restored, heading, vault, shell)
    }

    /// [`FileMode::route_openable`] の中身（振り分けのロックを持って呼ぶ）
    fn route_openable_locked(
        &self,
        openable: Openable,
        restored: Option<String>,
        heading: Option<String>,
        vault: Option<&Arc<Vault>>,
        shell: &dyn WindowShell,
    ) -> Routed {
        let key = openable.display.key();
        // 2：ファイルモードで開いていれば、そのタブを前面にする
        {
            let mut inner = self.lock();
            if inner.files.contains_key(&key) {
                let name = openable.name.clone();
                inner.file_requests.push(FileWindowRequest::OpenTab {
                    path: openable.display.clone(),
                    name,
                    heading,
                });
                drop(inner);
                shell.ensure_file_window(self);
                shell.notify_file_requests();
                shell.focus_file();
                return Routed::FileMode(openable.display);
            }
        }
        // 3：今の Vault の中のノートなら Vault のウィンドウで開く
        if let Some(vault) = vault {
            if let Some(rel) = vault_note(vault, &openable.real) {
                let mut inner = self.lock();
                let id = Self::next_id(&mut inner);
                inner.vault_requests.push(VaultWindowRequest::OpenNote {
                    id,
                    session: vault.info().session,
                    path: rel,
                    heading,
                    hand_over: false,
                });
                inner.pending.insert(id, PendingVault::Plain);
                drop(inner);
                shell.notify_vault_requests();
                shell.focus_main();
                return Routed::Vault;
            }
        }
        // 4：ファイルモードで開く
        let path = openable.display.clone();
        let name = openable.name.clone();
        self.register(openable, restored, shell);
        self.lock().file_requests.push(FileWindowRequest::OpenTab {
            path: path.clone(),
            name,
            heading,
        });
        shell.ensure_file_window(self);
        shell.notify_file_requests();
        shell.focus_file();
        shell.notify_membership();
        Routed::FileMode(path)
    }

    /// 登録する（監視も始める）。既にあれば何もしない
    pub(crate) fn register(
        &self,
        openable: Openable,
        restored: Option<String>,
        shell: &dyn WindowShell,
    ) {
        let key = openable.display.key();
        let Some(parent) = check::display_of(&openable.parent) else {
            return;
        };
        let scope = match Vault::open(&parent) {
            Ok(v) => Arc::new(v),
            Err(err) => {
                eprintln!("ファイルの範囲を開けない: {parent}: {err}");
                return;
            }
        };
        let folder_key = path_key(&scope.info().root);
        let need_watch = {
            let mut inner = self.lock();
            if inner.files.contains_key(&key) {
                return;
            }
            inner.next_registration += 1;
            let registration = inner.next_registration;
            inner.files.insert(
                key,
                Registered {
                    registration,
                    path: openable.display,
                    real: openable.real,
                    scope: Arc::clone(&scope),
                    name: openable.name,
                    known: Known::Unknown,
                    writing: 0,
                    deferred: false,
                    generation: 0,
                    restored_from: restored,
                },
            );
            !inner.watches.contains_key(&folder_key)
        };
        if need_watch {
            let me = self.clone();
            let emitter = shell.emitter();
            self.lock().emitter = Some(Arc::clone(&emitter));
            let fk = folder_key.clone();
            let notify: watch::Notify =
                Arc::new(move |names| me.folder_changed(&fk, names, &*emitter));
            match watch::FolderWatch::start(scope.root(), notify) {
                Ok(w) => {
                    let mut inner = self.lock();
                    if inner.files.values().any(|f| f.folder_key() == folder_key)
                        && !inner.watches.contains_key(&folder_key)
                    {
                        inner.watches.insert(folder_key, w);
                    } else {
                        drop(inner);
                        drop(w);
                    }
                }
                Err(err) => eprintln!("フォルダを監視できない: {err}"),
            }
        }
    }

    /// 登録を消す（タブを閉じた・付け替えた）。そのフォルダのファイルが無くなれば監視も止める。登録に無ければ false
    pub fn unregister(&self, path: &FilePath) -> bool {
        let watch = {
            let mut inner = self.lock();
            let Some(removed) = inner.files.remove(&path.key()) else {
                return false;
            };
            inner.handing_over.remove(&path.key());
            let fk = removed.folder_key();
            if inner.files.values().any(|f| f.folder_key() == fk) {
                None
            } else {
                inner.watches.remove(&fk)
            }
        };
        drop(watch);
        true
    }

    /// 登録にあるか。あれば範囲・名前・実体を返す
    pub fn get(&self, path: &FilePath) -> Option<(Arc<Vault>, VaultPath, PathBuf, FilePath)> {
        let inner = self.lock();
        inner.files.get(&path.key()).map(|f| {
            (
                Arc::clone(&f.scope),
                f.rel(),
                f.real.clone(),
                f.path.clone(),
            )
        })
    }

    /// 最初の `read_file` が返す「バックアップから戻した」を取り出す
    pub fn take_restored(&self, path: &FilePath) -> Option<String> {
        self.lock()
            .files
            .get_mut(&path.key())
            .and_then(|f| f.restored_from.take())
    }

    /// asset プロトコル（`file` のウィンドウ）：要求したパスが、登録したファイルのどれかの範囲（親フォルダとその下）に
    /// あれば、たどらずに確かめた実体のパスを返す（設計書 12.6.5）
    pub fn asset_path(&self, requested: &Path) -> Option<PathBuf> {
        let roots: Vec<PathBuf> = {
            let inner = self.lock();
            let mut seen = HashSet::new();
            inner
                .files
                .values()
                .filter(|f| seen.insert(f.folder_key()))
                .map(|f| f.scope.root().to_path_buf())
                .collect()
        };
        roots
            .iter()
            .find_map(|root| link::within(root, requested).ok())
    }

    // ───────────── 頼みの列 ─────────────

    /// `take_file_window_requests`
    pub fn take_file_requests(&self, vault: Option<&Arc<Vault>>) -> FileWindowRequests {
        let mut inner = self.lock();
        let requests = std::mem::take(&mut inner.file_requests);
        let in_vault = match vault {
            Some(v) => inner
                .files
                .values()
                .filter(|f| vault_note(v, &f.real).is_some())
                .map(|f| f.path.clone())
                .collect(),
            None => Vec::new(),
        };
        FileWindowRequests {
            session: inner.session,
            requests,
            in_vault,
        }
    }

    /// `take_vault_window_requests`
    pub fn take_vault_requests(&self) -> Vec<VaultWindowRequest> {
        std::mem::take(&mut self.lock().vault_requests)
    }

    /// Vault のウィンドウへの頼みを積む（用途を覚える）。番号を返す
    fn push_vault_request(
        &self,
        make: impl FnOnce(u64) -> VaultWindowRequest,
        purpose: PendingVault,
    ) -> u64 {
        let mut inner = self.lock();
        let id = Self::next_id(&mut inner);
        inner.vault_requests.push(make(id));
        inner.pending.insert(id, purpose);
        id
    }

    /// `report_vault_window_request`：頼みの結果を受け取り、用途に応じて後始末する（設計書 12.6.2・12.6.6）
    pub fn report(
        &self,
        id: u64,
        outcome: WindowRequestOutcome,
        vault: Option<&Arc<Vault>>,
        shell: &dyn WindowShell,
    ) {
        let mut inner = self.lock();
        let Some(purpose) = inner.pending.remove(&id) else {
            return;
        };
        match purpose {
            PendingVault::Plain => {}
            PendingVault::HandOver { key } => {
                inner.handing_over.remove(&key);
                if let Some(f) = inner.files.get(&key) {
                    let path = f.path.clone();
                    inner
                        .file_requests
                        .push(FileWindowRequest::HandOverFinished { id, path, outcome });
                    drop(inner);
                    shell.notify_file_requests();
                }
            }
            PendingVault::OpenVault { key } => {
                let Some(key) = key else {
                    return;
                };
                if outcome != WindowRequestOutcome::Opened {
                    return;
                }
                let Some(vault) = vault else {
                    return;
                };
                let start = inner
                    .files
                    .get(&key)
                    .filter(|f| vault_note(vault, &f.real).is_some())
                    .map(|f| f.path.clone());
                if let Some(path) = start {
                    inner
                        .file_requests
                        .push(FileWindowRequest::StartHandOver { path });
                    drop(inner);
                    shell.notify_file_requests();
                }
            }
        }
    }

    /// `open_file_folder_as_vault`：親フォルダを Vault として開くよう頼む
    pub fn open_folder_as_vault(
        &self,
        path: &FilePath,
        shell: &dyn WindowShell,
    ) -> Result<(), crate::ipc::IpcError> {
        let (scope, ..) = self.get(path).ok_or_else(|| not_opened(path))?;
        let folder = scope.info().root.clone();
        let key = path.key();
        self.push_vault_request(
            |id| VaultWindowRequest::OpenVault { id, path: folder },
            PendingVault::OpenVault { key: Some(key) },
        );
        shell.ensure_main_window();
        shell.notify_vault_requests();
        shell.focus_main();
        Ok(())
    }

    /// `hand_over_file_to_vault`：登録は残したまま、Vault のウィンドウに開くよう頼む
    pub fn hand_over(
        &self,
        path: &FilePath,
        vault: Option<&Arc<Vault>>,
        shell: &dyn WindowShell,
    ) -> Result<u64, crate::ipc::IpcError> {
        let (_, _, real, shown) = self.get(path).ok_or_else(|| not_opened(path))?;
        let vault = vault.ok_or_else(|| not_opened(path))?;
        let rel = vault_note(vault, &real).ok_or_else(|| not_opened(path))?;
        let key = path.key();
        let session = vault.info().session;
        let _ = shown;
        // 番号・頼み・結果待ち・引き継ぎ中を 1 つのロックの区間で確定してから知らせる（Vault のウィンドウが頼みを受け取る前に
        // 引き継ぎ中になっているように）
        let id = {
            let mut inner = self.lock();
            let id = Self::next_id(&mut inner);
            inner.vault_requests.push(VaultWindowRequest::OpenNote {
                id,
                session,
                path: rel,
                heading: None,
                hand_over: true,
            });
            inner
                .pending
                .insert(id, PendingVault::HandOver { key: key.clone() });
            inner.handing_over.insert(key);
            id
        };
        shell.notify_vault_requests();
        shell.focus_main();
        Ok(id)
    }

    /// `focus_if_open_in_file_mode`：Vault のノートの実体をファイルモードのタブが持っていれば true
    pub fn focus_if_open(
        &self,
        vault: &Vault,
        path: &VaultPath,
        focus: bool,
        shell: &dyn WindowShell,
    ) -> bool {
        let Ok(resolved) = vault.resolve(path, PathUse::Access) else {
            return false;
        };
        let Some(display) = check::display_of(&resolved.real) else {
            return false;
        };
        let key = path_key(&display);
        let mut inner = self.lock();
        let Some(f) = inner.files.get(&key) else {
            return false;
        };
        if inner.handing_over.contains(&key) {
            return false;
        }
        if focus {
            let req = FileWindowRequest::OpenTab {
                path: f.path.clone(),
                name: f.name.clone(),
                heading: None,
            };
            inner.file_requests.push(req);
            drop(inner);
            shell.notify_file_requests();
            shell.focus_file();
        }
        true
    }

    /// 新しいノートの作成を Vault のウィンドウに頼む（設計書 12.6.13）
    pub fn delegate_create(&self, vault: &Vault, rel: VaultPath, shell: &dyn WindowShell) {
        let session = vault.info().session;
        self.push_vault_request(
            |id| VaultWindowRequest::CreateNote {
                id,
                session,
                path: rel,
            },
            PendingVault::Plain,
        );
        shell.notify_vault_requests();
        shell.focus_main();
    }

    /// 既にファイルモードで開いているパスなら、そのタブを前面にして true
    pub fn focus_registered(&self, path: &FilePath, shell: &dyn WindowShell) -> bool {
        let mut inner = self.lock();
        let Some(f) = inner.files.get(&path.key()) else {
            return false;
        };
        let req = FileWindowRequest::OpenTab {
            path: f.path.clone(),
            name: f.name.clone(),
            heading: None,
        };
        inner.file_requests.push(req);
        drop(inner);
        shell.notify_file_requests();
        shell.focus_file();
        true
    }

    // ───────────── 監視との連携（設計書 12.6.7） ─────────────

    /// 読み込んだ・保存した指紋を記録する（この指紋と同じ通知は知らせない）
    pub fn set_known(&self, path: &FilePath, fingerprint: Option<Fingerprint>) {
        if let Some(f) = self.lock().files.get_mut(&path.key()) {
            f.known = match fingerprint {
                Some(fp) => Known::Present(fp),
                None => Known::Absent,
            };
            f.generation += 1;
        }
    }

    /// 書き換えを始める（終わるまで監視の通知を後回しにする）
    pub fn begin_write(&self, path: &FilePath) {
        if let Some(f) = self.lock().files.get_mut(&path.key()) {
            f.writing += 1;
            f.generation += 1;
        }
    }

    /// 書き換えを終える。`saved` は保存した指紋（失敗なら None：記録は変えない）。後回しにした通知があれば調べ直す
    pub fn end_write(&self, path: &FilePath, saved: Option<Fingerprint>, emitter: &dyn Emitter) {
        let recheck = {
            let mut inner = self.lock();
            let Some(f) = inner.files.get_mut(&path.key()) else {
                return;
            };
            f.writing = f.writing.saturating_sub(1);
            f.generation += 1;
            if let Some(fp) = saved {
                f.known = Known::Present(fp);
            }
            f.writing == 0 && std::mem::take(&mut f.deferred)
        };
        if recheck {
            self.recheck(&[path.key()], emitter);
        }
    }

    /// フォルダの監視からの知らせ。`names` が None なら、そのフォルダの登録したファイルをすべて調べ直す
    fn folder_changed(
        &self,
        folder_key: &str,
        names: Option<HashSet<String>>,
        emitter: &dyn Emitter,
    ) {
        let keys: Vec<String> = {
            let inner = self.lock();
            inner
                .files
                .iter()
                .filter(|(_, f)| f.folder_key() == folder_key)
                .filter(|(_, f)| {
                    names
                        .as_ref()
                        .is_none_or(|n| n.contains(&path_key(&f.name)))
                })
                .map(|(k, _)| k.clone())
                .collect()
        };
        self.recheck(&keys, emitter);
    }

    /// 登録したファイルを調べ直し、記録と違えば `file-changed` を送る
    fn recheck(&self, keys: &[String], emitter: &dyn Emitter) {
        self.recheck_at(keys, emitter, 0);
    }

    fn recheck_at(&self, keys: &[String], emitter: &dyn Emitter, depth: u32) {
        let mut targets = Vec::new();
        {
            let mut inner = self.lock();
            for k in keys {
                if let Some(f) = inner.files.get_mut(k) {
                    if f.writing > 0 {
                        f.deferred = true;
                        continue;
                    }
                    if f.known == Known::Unknown {
                        continue;
                    }
                    targets.push((
                        k.clone(),
                        f.real.clone(),
                        f.path.clone(),
                        (f.registration, f.generation),
                    ));
                }
            }
        }
        let mut changes = Vec::new();
        let mut retry = Vec::new();
        for (k, real, path, stamp) in targets {
            // 開いたファイルは読んでよい（指紋を求める）。フォルダの中のほかのファイルは読まない。
            // その名前が後からシンボリックリンク・ジャンクションに差し替わっていれば、たどらずに「消えた」とする
            // （登録したのは実体のファイルで、それは無くなった）
            let disk = match plain_file_state(&real) {
                PlainState::Missing | PlainState::Replaced => Ok(None),
                PlainState::Present => crate::fs_ops::disk_fingerprint(&real),
                PlainState::Unreadable => continue,
            };
            // 読めない（使用中など）は消えた扱いにせず、次の通知で調べ直す
            let Ok(disk) = disk else {
                continue;
            };
            #[cfg(test)]
            tests::run_recheck_hook();
            let mut inner = self.lock();
            let Some(f) = inner.files.get_mut(&k) else {
                continue;
            };
            if f.writing > 0 {
                f.deferred = true;
                continue;
            }
            // 読んでいる間に保存・読み込み・登録し直しで記録が変わっていれば、読んだ結果は捨て、今の状態で調べ直す
            // （古い指紋で巻き戻さず、保存が失敗した場合の外部の変更も落とさない）
            if (f.registration, f.generation) != stamp {
                retry.push(k.clone());
                continue;
            }
            match (&f.known, disk) {
                (Known::Present(old), Some(fp)) if *old == fp => {}
                (Known::Unknown, _) => {}
                (_, Some(fp)) => {
                    f.known = Known::Present(fp.clone());
                    f.generation += 1;
                    changes.push(FileChange::Modified {
                        path: path.clone(),
                        fingerprint: fp,
                    });
                }
                (Known::Absent, None) => {}
                (Known::Present(_), None) => {
                    f.known = Known::Absent;
                    f.generation += 1;
                    changes.push(FileChange::Removed { path: path.clone() });
                }
            }
        }
        if !changes.is_empty() {
            let session = self.session();
            emitter.file_changed(FileChangedPayload { session, changes });
        }
        if !retry.is_empty() {
            if depth < MAX_RECHECK_DEPTH {
                self.recheck_at(&retry, emitter, depth + 1);
            } else {
                // 保存が立て続けに挟まっている：捨てずに、少し待ってから調べ直す
                self.schedule_recheck(retry);
            }
        }
    }
}

/// その場で調べ直しを続ける回数の上限（超えたら少し待ってから調べ直す）
const MAX_RECHECK_DEPTH: u32 = 4;

/// 調べ直しを後回しにするときに待つ時間
const RECHECK_DELAY: std::time::Duration = std::time::Duration::from_millis(200);

impl FileMode {
    /// 少し待ってから調べ直す（別のスレッド。登録したときの送り先を使う）
    fn schedule_recheck(&self, keys: Vec<String>) {
        let me = self.clone();
        let spawned = std::thread::Builder::new()
            .name("earlymd-file-recheck".into())
            .spawn(move || {
                std::thread::sleep(RECHECK_DELAY);
                let emitter = me.lock().emitter.clone();
                if let Some(emitter) = emitter {
                    me.recheck(&keys, &*emitter);
                }
            });
        if let Err(err) = spawned {
            eprintln!("調べ直しを予約できない: {err}");
        }
    }
}

/// 登録したファイルの名前の今の状態（リンクをたどらずに調べる）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlainState {
    /// ふつうのファイルがある
    Present,
    /// 無い
    Missing,
    /// シンボリックリンク・ジャンクション・フォルダなどに差し替わっている（たどらない）
    Replaced,
    /// 調べられない
    Unreadable,
}

/// 登録したファイルのパスを、リンクをたどらずに調べる（読み書き・監視の直前に使う。設計書 6.2・12.6.4）。
/// 登録したのは正規化した実体のパス（途中にリンクを含まない）なので、最上位から順に各要素を（その要素自体は
/// たどらずに）調べ、途中のフォルダがシンボリックリンク・ジャンクションに差し替わっていれば、その先へ進まずに
/// 「差し替わった」とする（差し替えた先が範囲の外・`.obsidian`・ネットワーク上の場所でも触れない）
pub fn plain_file_state(real: &Path) -> PlainState {
    let mut prefix = PathBuf::new();
    let components: Vec<_> = real.components().collect();
    let last = components.len().saturating_sub(1);
    for (i, c) in components.iter().enumerate() {
        prefix.push(c.as_os_str());
        if i == last || !matches!(c, std::path::Component::Normal(_)) {
            continue;
        }
        match std::fs::symlink_metadata(&prefix) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                return PlainState::Replaced
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return PlainState::Missing,
            Err(e) if matches!(e.raw_os_error(), Some(3)) => return PlainState::Missing,
            Err(_) => return PlainState::Unreadable,
        }
    }
    match std::fs::symlink_metadata(real) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => PlainState::Replaced,
        Ok(_) => PlainState::Present,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => PlainState::Missing,
        Err(e) if matches!(e.raw_os_error(), Some(3)) => PlainState::Missing,
        Err(_) => PlainState::Unreadable,
    }
}

/// `file-changed` などのイベントの送り先（監視のスレッドから使う。テストでは差し替える）
pub trait Emitter: Send + Sync {
    fn file_changed(&self, payload: FileChangedPayload);
}

/// 登録に無いパスのエラー
pub fn not_opened(path: &FilePath) -> crate::ipc::IpcError {
    crate::ipc::IpcError::InvalidPath {
        path: path.0.clone(),
        violation: crate::ipc::error::PathViolation::NotOpenedFile,
    }
}

/// 実体のパスが今の Vault の中のツリーに出るノートなら、Vault の中のパス
pub fn vault_note(vault: &Vault, real: &Path) -> Option<VaultPath> {
    let resolved = vault.resolve_absolute(real, PathUse::Access).ok()?;
    let rel = resolved.rel;
    if rel.0.is_empty() || is_excluded_rel(&rel.0) || !check::is_md_name(&rel.0) {
        return None;
    }
    Some(rel)
}

mod restore;
