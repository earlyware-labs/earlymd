//! ごみ箱への削除（`trash_entry`。実装計画 A3、設計書 8.6、S1 の「確定する判定方法」）
//!
//! # 流れ
//!
//! 1. **パス検証**：対象は `PathUse::Relocate`（最上位・`.obsidian` を含むフォルダを拒否）。無ければ `notFound`。
//! 2. **事前チェック**（[`precheck`]。読み取りだけ）：ボリュームを特定できない／ごみ箱を使わない設定／
//!    大きさ（フォルダなら中身の合計。リンク・ジャンクションの先はたどらない）がごみ箱の上限を超える／
//!    大きさ・上限を求められない、のどれかなら何も消さずに `notTrashed` を返す。
//! 3. **実行**（[`Recycler`]）：`IFileOperation` でごみ箱へ送る。`PreDeleteItem` でごみ箱へ送る指定の無い項目を
//!    中止する（完全削除に切り替えない）。製品は [`super::shell::ShellRecycler`]。
//! 4. **判定**（[`judge`]）：`PerformOperations` の戻り値・`GetAnyOperationsAborted`・項目ごとの `PostDeleteItem`・
//!    操作後の実在を合わせて、S1 の「全体の判定」の順に当てはめる。完全削除された項目があれば応答で知らせ、
//!    診断ログ（[`crate::diag_log`]。設計書 5 章）に対象・完全に削除された項目・残った項目を残す。
//!    ログに書けなくても応答と通知は返す。
//! 5. **通知**：前にあって無くなった項目を `vault-changed`（`removed`、`origin: "app"`）で送る。判定によらず、
//!    実際の状態（実在確認の結果）に合わせる（部分成功・確認不能でもファイル一覧が実際と一致する）。
//!
//! # 差し替えられる境界（S1 の「A3 で実装するときの注意」）
//!
//! 自動テストでは実際にごみ箱へ送らない。OS に触れる部分を 3 つのトレイトに分けてある。
//!
//! - [`FsRead`]：大きさの計測・実在確認・残りの列挙のためのファイルシステムの読み取り（製品は [`RealFs`]）
//! - [`BinSettings`]：ごみ箱の設定の読み取り（製品は [`super::shell::SystemBin`]）
//! - [`Recycler`]：ごみ箱へ送る操作（製品は [`super::shell::ShellRecycler`]）
//!
//! # 既知の残るリスク（S1 の注意 3）
//!
//! 事前チェックから実際の削除までの間に、別のプロセスが対象を上限を超えるほど大きくした・差し替えた場合は
//! すり抜ける。事前チェックは実行の直前に行って間を短くし、すり抜けた場合も `PostDeleteItem` と実在確認による
//! 完全削除の検知（`permanentlyDeleted`）を最後の安全網として必ず通す。

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use crate::diag_log::{record, DiagLog, DiagSink};
use crate::ipc::commands::{PathArgs, TrashBlockReason, TrashOutcome};
use crate::ipc::events::{ChangeOrigin, VaultChange};
use crate::ipc::types::{EntryKind, VaultPath};
use crate::ipc::IpcError;
use crate::vault::{file_entry, CurrentVault, PathUse, Vault};
use crate::watcher::{WatcherHandle, Watchers};

use super::shell::{plain_path, ShellRecycler, SystemBin};

// ───────────── HRESULT ─────────────

/// COPYENGINE_S_NOT_HANDLED：この項目自体は処理せず、中の項目を個別に処理する（処理途中）
const COPYENGINE_S_NOT_HANDLED: i32 = 0x0027_0003;
/// COPYENGINE_S_USER_IGNORED：スキップされた
const COPYENGINE_S_USER_IGNORED: i32 = 0x0027_0005;
/// COPYENGINE_E_SHARING_VIOLATION_SRC・_DEST（ほかのアプリが使用中）
const COPYENGINE_E_SHARING_VIOLATION_SRC: i32 = 0x8027_0027_u32 as i32;
const COPYENGINE_E_SHARING_VIOLATION_DEST: i32 = 0x8027_0028_u32 as i32;
/// HRESULT_FROM_WIN32(ERROR_SHARING_VIOLATION)・(ERROR_LOCK_VIOLATION)
const HR_SHARING_VIOLATION: i32 = 0x8007_0020_u32 as i32;
const HR_LOCK_VIOLATION: i32 = 0x8007_0021_u32 as i32;

/// Windows のエラー：ファイル・パスが見つからない（実在確認で「無い」と言えるのはこの 2 つだけ）
const ERROR_FILE_NOT_FOUND: i32 = 2;
const ERROR_PATH_NOT_FOUND: i32 = 3;

/// 1 MiB（ごみ箱の上限 `MaxCapacity` の単位）
const MIB: u64 = 1024 * 1024;

// ───────────── コマンド ─────────────

/// `trash_entry`（docs/contracts/ipc.md）
#[tauri::command]
pub async fn trash_entry(
    args: PathArgs,
    current: tauri::State<'_, CurrentVault>,
    watchers: tauri::State<'_, Watchers>,
    log: tauri::State<'_, DiagLog>,
) -> Result<TrashOutcome, IpcError> {
    let vault = current.get()?;
    let watchers = Watchers::clone_handle(&watchers);
    let log = DiagLog::clone(&log);
    super::blocking(move || {
        let env = TrashEnv {
            fs: &RealFs,
            bin: &SystemBin,
            recycler: &ShellRecycler,
            log: &log,
        };
        trash_entry_watched(&vault, &args.path, &watchers, &env)
    })
    .await
}

/// OS に触れる部分（テストで差し替える）
pub struct TrashEnv<'a> {
    pub fs: &'a dyn FsRead,
    pub bin: &'a dyn BinSettings,
    pub recycler: &'a dyn Recycler,
    /// 診断ログ（完全削除の検知を記録する）
    pub log: &'a dyn DiagSink,
}

/// 検証してごみ箱へ送り、実際に無くなった項目を監視（A4）から `vault-changed`（`origin: "app"`）で送る
pub(crate) fn trash_entry_watched(
    vault: &Vault,
    path: &VaultPath,
    watchers: &WatcherHandle,
    env: &TrashEnv<'_>,
) -> Result<TrashOutcome, IpcError> {
    let target = vault.resolve(path, PathUse::Relocate)?;
    if !target.exists {
        return Err(IpcError::NotFound { path: target.rel });
    }
    // 対象（とその配下）の通知を保留する。結果は app_changes で写しに当てはめる
    let op = watchers.begin(vault, std::slice::from_ref(&target.rel));
    // リンクならリンクそのものを送る（リンク先は消さない）
    let result = trash_target(&target.entry, &target.rel, env);
    if let Some(op) = op {
        if !result.changes.is_empty() {
            op.app_changes(result.changes, Vec::new());
        }
    }
    Ok(result.outcome)
}

/// ごみ箱へ送った結果と、画面へ知らせる変更
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrashResult {
    pub outcome: TrashOutcome,
    /// 実際に無くなった項目（一番上のものだけ。フォルダなら配下も無くなった）
    pub changes: Vec<VaultChange>,
}

/// 検証済みの対象（`abs` は項目そのものの絶対パス、`rel` は Vault からの相対パス）をごみ箱へ送る
pub fn trash_target(abs: &Path, rel: &VaultPath, env: &TrashEnv<'_>) -> TrashResult {
    // 1. 事前チェック（読み取りだけ）。実行の直前に行う
    let info = env.bin.bin_info(abs);
    let measured = match precheck(&info, || measure(env.fs, abs, rel)) {
        Ok(measured) => measured,
        Err(reason) => return not_trashed(reason),
    };
    // クラウドだけのファイル（OneDrive のファイル オンデマンドで中身がローカルに無いもの）は、Shell が Windows の
    // ごみ箱に入れずに消す（フォルダの中にあれば、フォルダはごみ箱に入るが中身は入らない。O1 で確認）。
    // ごみ箱へ送れないものとして中止し、どのファイルかを返す（F-05。完全削除に切り替えない。IPC 契約 1.6）
    if let Some(reason) = cloud_only_reason(&measured) {
        return not_trashed(reason);
    }
    // 1'. Shell に渡す直前の再検証。配下全体をもう一度読み、最初に読んだ
    // ときから項目が増えた・減った・差し替わった（種類・大きさ・作成日時・更新日時・ボリュームとファイル ID の
    // どれかが違う）・クラウドだけになった・読めなくなったなら全体を中止する（同期で別の PC のファイルが加わる・
    // 「空き容量を増やす」でクラウドだけに変わる・同じ大きさと日時の別のファイルに置き換わる場合）。
    // ここから Shell が消すまで（COM の準備・PerformOperations）の間の変化は防げない（設計書 8.6 の
    // 「既知の残るリスク」）
    let latest = match measure(env.fs, abs, rel) {
        Ok(latest) => latest,
        Err(message) => {
            return not_trashed(TrashBlockReason::SizeUnknown {
                message: format!("確かめ直した対象の状態を読めない: {message}"),
            })
        }
    };
    if let Some(reason) = cloud_only_reason(&latest) {
        return not_trashed(reason);
    }
    if let Some(path) = first_difference(&measured.items, &latest.items) {
        return not_trashed(TrashBlockReason::ChangedDuringCheck { path });
    }
    let measured = latest;
    // 2. 実行
    let run = match env.recycler.recycle(abs) {
        Ok(run) => run,
        // PerformOperations の前に失敗した：何も消していない
        Err(hr) => return not_trashed(failure_from_hr(hr)),
    };
    // 3. 判定
    let result = judge(env.fs, abs, rel, &measured.items, &run);
    if let TrashOutcome::PermanentlyDeleted { deleted, remaining } = &result.outcome {
        // 本来起きてはならない（事前チェックと PreDeleteItem での中止をすり抜けた）。診断ログに残す。
        // 書けなくても応答と通知は返す
        record(env.log, &permanent_delete_message(rel, deleted, remaining));
    }
    result
}

/// 計測の結果にクラウドだけのファイルがあれば、その一覧を理由にする
fn cloud_only_reason(measured: &Measured) -> Option<TrashBlockReason> {
    let items: Vec<VaultPath> = measured
        .items
        .iter()
        .filter(|item| item.state.cloud_only)
        .map(|item| item.rel.clone())
        .collect();
    (!items.is_empty()).then_some(TrashBlockReason::CloudOnly { items })
}

/// 2 回の計測で項目の一覧が違えば、最初に違いを見つけた項目（増えた・減った・状態が違う）。同じなら None。
/// 並びは走査の順によらないよう、相対パスで突き合わせる
fn first_difference(before: &[TreeItem], after: &[TreeItem]) -> Option<VaultPath> {
    let key = |item: &TreeItem| item.rel.0.clone();
    let old: BTreeMap<String, &TreeItem> = before.iter().map(|i| (key(i), i)).collect();
    let new: BTreeMap<String, &TreeItem> = after.iter().map(|i| (key(i), i)).collect();
    for (k, item) in &new {
        match old.get(k) {
            Some(prev) if prev.kind == item.kind && prev.state == item.state => {}
            _ => return Some(item.rel.clone()),
        }
    }
    old.iter()
        .find(|(k, _)| !new.contains_key(*k))
        .map(|(_, item)| item.rel.clone())
}

/// 完全削除を検知したときの診断ログの 1 行（時刻は `record` が付ける）
pub fn permanent_delete_message(
    target: &VaultPath,
    deleted: &[VaultPath],
    remaining: &[VaultPath],
) -> String {
    let list = |paths: &[VaultPath]| {
        paths
            .iter()
            .map(|p| format!("{:?}", p.0))
            .collect::<Vec<_>>()
            .join(", ")
    };
    format!(
        "[trash_entry] ごみ箱へ送れず完全に削除された項目がある: 対象 {:?}、完全に削除された項目 [{}]、残った項目 [{}]",
        target.0,
        list(deleted),
        list(remaining)
    )
}

fn not_trashed(reason: TrashBlockReason) -> TrashResult {
    TrashResult {
        outcome: TrashOutcome::NotTrashed { reason },
        changes: Vec::new(),
    }
}

// ───────────── ファイルシステムの読み取り ─────────────

/// 項目の種類（リンクの先はたどらない）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeKind {
    /// ファイル（論理サイズ。スパースファイルも大きい側に倒す）
    File { size: u64 },
    /// フォルダ（リンクでないもの）
    Dir,
    /// シンボリックリンク・ジャンクション（先はたどらず、大きさに数えない）
    Link,
}

/// 項目の実体を指す ID（ボリュームのシリアル番号と、128 ビットのファイル ID。`FILE_ID_INFO`）
pub type FileIdentity = (u64, [u8; 16]);

/// 項目の状態（種類・クラウドだけか・日時・実体の ID）。同じ 1 回の照会（同じハンドル）から作る
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NodeState {
    pub kind: NodeKind,
    /// 中身がローカルに無い（OneDrive などのクラウドだけの）ファイル（[`is_cloud_only_attributes`]）
    pub cloud_only: bool,
    /// 作成日時と更新日時（FILETIME）。差し替え・書き換えを見つけるのに使う。分からなければ None
    pub times: Option<(u64, u64)>,
    /// 実体の ID。種類・大きさ・日時が同じでも、別の項目に差し替わったことを見つける。
    /// 製品（[`RealFs`]）は必ず埋める（照会できなければ `state` が `Err` を返し、操作全体を中止する）
    pub id: Option<FileIdentity>,
}

/// 事前チェックと判定で使う読み取り（テストで偽のファイルシステムに差し替える）
pub trait FsRead {
    /// 項目の種類（リンクの先はたどらない。`symlink_metadata` と同じ）
    fn node(&self, path: &Path) -> io::Result<NodeKind>;
    /// フォルダの中の項目の絶対パス。途中で読めなくなった項目は `Err` で返す（捨てない）
    fn children(&self, dir: &Path) -> io::Result<Vec<io::Result<PathBuf>>>;
    /// 項目の状態。種類・属性・日時を同じ 1 回の取得から作る。読めなければ `Err`（呼び出し側は操作全体を中止する。
    /// 属性が分からない項目を「クラウドだけでない」と扱わない）。既定は [`FsRead::node`] だけから作る（テスト用）
    fn state(&self, path: &Path) -> io::Result<NodeState> {
        self.node(path).map(|kind| NodeState {
            kind,
            cloud_only: false,
            times: None,
            id: None,
        })
    }
}

/// `FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS`：中身を読むとクラウドから取り込む（OneDrive の「クラウドだけ」のファイル）。
/// プレースホルダーを隠すモード（ふつうのプロセスの既定）でも見える（O1 で確認）
pub const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;

/// 属性（ハンドルから取った `GetFileInformationByHandle` の値。`symlink_metadata` の `file_attributes`）から、
/// クラウドだけのファイルかを決める。`RECALL_ON_DATA_ACCESS`（`0x00400000`）だけを見る。
/// `0x00040000` は使わない：`FILE_ATTRIBUTE_RECALL_ON_OPEN` はディレクトリの列挙（`FILE_DIRECTORY_INFORMATION`
/// など）でだけ現れる意味で、ハンドルから取った値では同じビットが `FILE_ATTRIBUTE_EA`（拡張属性を持つ）になるため。
/// 中身を取り込んでいないフォルダは、計測で配下を列挙し、各ファイルをこの判定で調べる
/// （列挙できなければ計測が失敗して中止する）
pub fn is_cloud_only_attributes(attributes: u32) -> bool {
    attributes & FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS != 0
}

/// 実際のファイルシステム
pub struct RealFs;

impl FsRead for RealFs {
    fn node(&self, path: &Path) -> io::Result<NodeKind> {
        let meta = fs::symlink_metadata(path)?;
        let kind = meta.file_type();
        // Windows の std はシンボリックリンクとジャンクション（名前の代理のリパースポイント）を is_symlink とする
        Ok(if kind.is_symlink() {
            NodeKind::Link
        } else if kind.is_dir() {
            NodeKind::Dir
        } else {
            NodeKind::File { size: meta.len() }
        })
    }

    fn children(&self, dir: &Path) -> io::Result<Vec<io::Result<PathBuf>>> {
        Ok(fs::read_dir(dir)?
            .map(|item| item.map(|item| item.path()))
            .collect())
    }

    #[cfg(windows)]
    fn state(&self, path: &Path) -> io::Result<NodeState> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            FileIdInfo, GetFileInformationByHandleEx, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
            FILE_SHARE_READ, FILE_SHARE_WRITE,
        };
        // リンクの先をたどらずに、属性の読み取りだけで 1 回開き（中身を取り込まない。クラウドだけのファイルも
        // 取り込まれない）、同じハンドルから種類・属性・日時・実体の ID を作る（`symlink_metadata` と同じ開き方）
        let file = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let meta = file.metadata()?;
        let mut info = FILE_ID_INFO::default();
        // SAFETY: ハンドルは file が持つ有効なもので、info は FILE_ID_INFO の大きさを書ける
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileIdInfo,
                std::ptr::from_mut(&mut info).cast(),
                std::mem::size_of::<FILE_ID_INFO>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let file_type = meta.file_type();
        let kind = if file_type.is_symlink() {
            NodeKind::Link
        } else if file_type.is_dir() {
            NodeKind::Dir
        } else {
            NodeKind::File { size: meta.len() }
        };
        Ok(NodeState {
            kind,
            cloud_only: is_cloud_only_attributes(meta.file_attributes()),
            times: Some((meta.creation_time(), meta.last_write_time())),
            id: Some((info.VolumeSerialNumber, info.FileId.Identifier)),
        })
    }
}

/// 実在確認の結果。確かめられなかったものは「無い」と扱わない
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Existence {
    Exists,
    NotFound,
    /// アクセス拒否・ネットワーク切断などで確かめられない（理由）
    Unknown(String),
}

/// 実在を確かめる。「無い」と言えるのは `ERROR_FILE_NOT_FOUND`・`ERROR_PATH_NOT_FOUND` のときだけ（S1 の手順 4）
pub fn existence(fs: &dyn FsRead, path: &Path) -> Existence {
    match fs.node(path) {
        Ok(_) => Existence::Exists,
        Err(err) => match err.raw_os_error() {
            Some(ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND) => Existence::NotFound,
            _ => Existence::Unknown(err.to_string()),
        },
    }
}

/// 対象の中の項目 1 つ（操作の前に数えたもの）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeItem {
    pub abs: PathBuf,
    pub rel: VaultPath,
    pub kind: EntryKind,
    /// 数えたときの状態（再検証で比べる。O1）
    pub state: NodeState,
}

/// 大きさの計測の結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Measured {
    /// 合計の大きさ（バイト。`u64` を超えたら上限に張り付く）
    pub size: u64,
    /// 対象とその配下の項目（親が子より先。対象自身が先頭）
    pub items: Vec<TreeItem>,
}

/// 対象の大きさ（フォルダなら中身の合計）を数え、項目の一覧を作る（S1 の注意 4）。
/// リンク・ジャンクションの先はたどらず、大きさに数えない。読めない項目があればエラーにする（小さく見積もらない）
pub fn measure(fs: &dyn FsRead, abs: &Path, rel: &VaultPath) -> Result<Measured, String> {
    let mut size: u64 = 0;
    let mut items = Vec::new();
    let mut pending = vec![(abs.to_path_buf(), rel.clone())];
    while let Some((path, rel)) = pending.pop() {
        let state = fs
            .state(&path)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        let node = state.kind;
        let kind = match node {
            NodeKind::Dir => EntryKind::Folder,
            NodeKind::File { .. } | NodeKind::Link => {
                file_entry(rel.0.clone(), last_name(&rel.0)).kind
            }
        };
        items.push(TreeItem {
            abs: path.clone(),
            rel: rel.clone(),
            kind,
            state,
        });
        match node {
            NodeKind::File { size: len } => size = size.saturating_add(len),
            NodeKind::Link => {}
            NodeKind::Dir => {
                let children = fs
                    .children(&path)
                    .map_err(|e| format!("{}: {e}", path.display()))?;
                for child in children {
                    let child = child.map_err(|e| format!("{}: {e}", path.display()))?;
                    let name = child
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .ok_or_else(|| format!("{}: 名前が無い", child.display()))?;
                    let child_rel = VaultPath(join_rel(&rel.0, &name));
                    pending.push((child, child_rel));
                }
            }
        }
    }
    Ok(Measured { size, items })
}

fn join_rel(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_string()
    } else {
        format!("{parent}/{name}")
    }
}

fn last_name(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

// ───────────── 事前チェック ─────────────

/// ごみ箱の上限を求めるために読んだ値（S1 の `BinInfo`）
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BinInfo {
    /// ボリューム GUID（`{...}`）。ネットワークドライブ・subst などでは取れない
    pub volume_guid: Option<String>,
    /// `HKCU\...\BitBucket\Volume\{GUID}\MaxCapacity`（MB）
    pub max_capacity_mb: Option<u32>,
    /// 同 `NukeOnDelete`（1 ならごみ箱を使わない）
    pub nuke_on_delete: Option<u32>,
    /// ポリシー `NoRecycleFiles`（1 ならごみ箱を使わない）
    pub policy_no_recycle: Option<u32>,
    /// ポリシー `RecycleBinSize`（ドライブの容量に対する %）
    pub policy_size_percent: Option<u32>,
    /// ボリュームの全容量（バイト）
    pub volume_total: Option<u64>,
    /// 読み取りで起きたエラー（あれば確認不能として中止する）
    pub errors: Vec<String>,
}

/// ごみ箱の設定の読み取り（テストで差し替える）
pub trait BinSettings {
    /// `target` があるドライブのごみ箱の設定（読み取りだけ）
    fn bin_info(&self, target: &Path) -> BinInfo;
}

/// ごみ箱の上限（バイト）。ごみ箱を使えない・求められなければ中止の理由（S1 の判定方法の手順 1）
pub fn recycle_limit(info: &BinInfo) -> Result<u64, TrashBlockReason> {
    if info.policy_no_recycle == Some(1) {
        return Err(TrashBlockReason::RecycleBinDisabled);
    }
    if info.volume_guid.is_none() {
        return Err(TrashBlockReason::VolumeUnknown);
    }
    if info.nuke_on_delete == Some(1) {
        return Err(TrashBlockReason::RecycleBinDisabled);
    }
    if let Some(err) = info.errors.first() {
        return Err(TrashBlockReason::SizeUnknown {
            message: err.clone(),
        });
    }
    let mb = info
        .max_capacity_mb
        .ok_or_else(|| TrashBlockReason::SizeUnknown {
            message: "このドライブのごみ箱の上限（MaxCapacity）が見つからない".into(),
        })?;
    let mut limit = u64::from(mb).saturating_mul(MIB);
    if let Some(percent) = info.policy_size_percent {
        let total = info
            .volume_total
            .ok_or_else(|| TrashBlockReason::SizeUnknown {
                message: "ポリシーの割合から上限を求めるためのドライブの容量が取れない".into(),
            })?;
        limit = limit.min(total / 100 * u64::from(percent));
    }
    Ok(limit)
}

/// 事前チェック。上限を先に求め（ごみ箱を使えなければ大きさを数えない）、大きさを数えて比べる。
/// 通れば計測の結果を返す。ちょうど上限は通す
pub fn precheck(
    info: &BinInfo,
    measure: impl FnOnce() -> Result<Measured, String>,
) -> Result<Measured, TrashBlockReason> {
    let limit = recycle_limit(info)?;
    let measured = measure().map_err(|message| TrashBlockReason::SizeUnknown {
        message: format!("対象の大きさを求められない: {message}"),
    })?;
    if measured.size > limit {
        return Err(TrashBlockReason::TooLarge {
            size: measured.size,
            limit,
        });
    }
    Ok(measured)
}

// ───────────── 実行 ─────────────

/// `PostDeleteItem` の報告 1 件
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostReport {
    /// 項目のパス（8.3 形式の短い名前のことがある。取れなければ None）
    pub path: Option<PathBuf>,
    /// `hrDelete`
    pub hr: i32,
    /// ごみ箱に入った項目（`psiNewlyCreated`）があったか
    pub recycled_to: bool,
    /// `DeleteItem` に渡した対象そのものか（`IShellItem::Compare` で比べたもの）
    pub is_target: bool,
}

/// ごみ箱へ送る操作の記録（判定は [`judge`] が行う）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecycleRun {
    /// `PerformOperations` の戻り値
    pub perform_hr: i32,
    /// `GetAnyOperationsAborted`（取れなければ None）
    pub any_aborted: Option<bool>,
    pub posts: Vec<PostReport>,
    /// `PreDeleteItem` で中止した（ごみ箱へ送れない場所だった）項目の数
    pub vetoed: usize,
}

/// TSF_DELETE_RECYCLE_IF_POSSIBLE：シェルがこの項目をごみ箱へ送ろうとしている（S1 の結論 2）
pub const TSF_DELETE_RECYCLE_IF_POSSIBLE: u32 = 0x0080;

/// `PreDeleteItem` の判定（S1 の判定方法の手順 2）。ごみ箱へ送る指定（`TSF_DELETE_RECYCLE_IF_POSSIBLE`）が
/// あれば許可して true。無ければ（ごみ箱を使えない場所。続けると完全削除される）中止の件数を増やして false。
/// ほかのビットは見ない。製品のコールバック（`shell.rs` の `PreDeleteItem`）はこれを使い、false なら `E_ABORT` を返す
pub fn pre_delete_allows(flags: u32, vetoed: &mut usize) -> bool {
    if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE != 0 {
        true
    } else {
        *vetoed += 1;
        false
    }
}

/// ごみ箱へ送る操作（テストで差し替える。自動テストでは実際にごみ箱へ送らない）
pub trait Recycler {
    /// `target` をごみ箱へ送る。`Err(HRESULT)` は `PerformOperations` の前の失敗（何も消していない）
    fn recycle(&self, target: &Path) -> Result<RecycleRun, i32>;
}

// ───────────── 判定 ─────────────

/// `hrDelete` の意味（S1 の手順 3 の上の表）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostKind {
    /// この項目の処理を終えた（`S_OK`、`COPYENGINE_S_DONT_PROCESS_CHILDREN` など）
    Completed,
    /// 処理途中（`COPYENGINE_S_NOT_HANDLED`。中の項目を個別に処理する）
    NotHandled,
    /// スキップ（`COPYENGINE_S_USER_IGNORED`）
    Skipped,
    /// 失敗
    Failed,
}

/// `hrDelete` を分類する。成功値は `S_OK` だけではない（`== S_OK` で判定しない）
pub fn classify_hr(hr: i32) -> PostKind {
    if hr < 0 {
        PostKind::Failed
    } else if hr == COPYENGINE_S_NOT_HANDLED {
        PostKind::NotHandled
    } else if hr == COPYENGINE_S_USER_IGNORED {
        PostKind::Skipped
    } else {
        PostKind::Completed
    }
}

/// 操作後の項目ごとの状態（S1 の手順 3 の下の表）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ItemStatus {
    /// ごみ箱へ送れた
    Recycled,
    /// ごみ箱に入らないまま元の場所から消えた（完全削除）
    PermanentlyDeleted,
    /// 元の場所に残っている
    Remaining,
    /// 判断できない（理由。成功と扱わない）
    Unknown(String),
}

/// `hrDelete` の意味・ごみ箱側の項目の有無・操作後の実在から、項目の状態を決める
pub fn item_status(kind: PostKind, recycled_to: bool, exists: &Existence) -> ItemStatus {
    match exists {
        Existence::Unknown(reason) => ItemStatus::Unknown(format!("実在を確認できない: {reason}")),
        Existence::Exists if kind == PostKind::Completed => {
            ItemStatus::Unknown("処理済みと報告されたが残っている".into())
        }
        Existence::Exists => ItemStatus::Remaining,
        Existence::NotFound => match kind {
            PostKind::Completed | PostKind::NotHandled if recycled_to => ItemStatus::Recycled,
            PostKind::Completed | PostKind::NotHandled => ItemStatus::PermanentlyDeleted,
            PostKind::Skipped | PostKind::Failed => {
                ItemStatus::Unknown("失敗・スキップと報告されたが消えている".into())
            }
        },
    }
}

/// 操作の記録と操作後の実在から全体を判定し、実際に無くなった項目の変更を作る（S1 の手順 3〜5）。
/// `before` は操作の前に数えた対象とその配下（[`measure`] の結果）
pub fn judge(
    fs: &dyn FsRead,
    abs: &Path,
    rel: &VaultPath,
    before: &[TreeItem],
    run: &RecycleRun,
) -> TrashResult {
    // 項目ごとの状態（実在は操作がすべて終わった後に確かめる）
    let items: Vec<(&PostReport, ItemStatus)> = run
        .posts
        .iter()
        .map(|post| {
            let exists = match &post.path {
                Some(path) => existence(fs, path),
                None => Existence::Unknown("項目のパスを取得できない".into()),
            };
            (
                post,
                item_status(classify_hr(post.hr), post.recycled_to, &exists),
            )
        })
        .collect();
    let target = existence(fs, abs);

    // 実際の状態：前にあった項目の今の有無と、残った項目の列挙。確かめられないものは捨てずに記録する
    let mut problems: Vec<String> = Vec::new();
    let mut gone: Vec<&TreeItem> = Vec::new();
    for item in before {
        match existence(fs, &item.abs) {
            Existence::NotFound => gone.push(item),
            Existence::Exists => {}
            Existence::Unknown(reason) => problems.push(format!("{}: {reason}", item.rel.0)),
        }
    }
    let remaining = if target == Existence::Exists {
        remaining_under(fs, abs, rel, &mut problems)
    } else {
        Vec::new()
    };
    let changes = removed_changes(&gone);

    let outcome = verdict(abs, rel, before, run, &items, &target, &problems, remaining);
    TrashResult { outcome, changes }
}

/// S1 の「全体の判定」（上から順に当てはめる）
#[allow(clippy::too_many_arguments)]
fn verdict(
    abs: &Path,
    rel: &VaultPath,
    before: &[TreeItem],
    run: &RecycleRun,
    items: &[(&PostReport, ItemStatus)],
    target: &Existence,
    problems: &[String],
    remaining: Vec<VaultPath>,
) -> TrashOutcome {
    // 1. 完全削除された項目がある
    let nuked: Vec<VaultPath> = items
        .iter()
        .filter(|(_, status)| *status == ItemStatus::PermanentlyDeleted)
        .map(|(post, _)| rel_of_reported(post.path.as_deref(), abs, rel, before))
        .collect();
    if !nuked.is_empty() {
        let mut deleted: Vec<VaultPath> = Vec::new();
        for path in nuked {
            if !deleted.contains(&path) {
                deleted.push(path);
            }
        }
        return TrashOutcome::PermanentlyDeleted { deleted, remaining };
    }
    // 2. 確認不能
    if let Existence::Unknown(reason) = target {
        return unknown(format!("対象の実在を確認できない: {reason}"));
    }
    if let Some((post, ItemStatus::Unknown(reason))) = items
        .iter()
        .find(|(_, status)| matches!(status, ItemStatus::Unknown(_)))
    {
        let shown = post
            .path
            .as_deref()
            .map_or_else(|| "（不明な項目）".into(), |p| p.display().to_string());
        return unknown(format!("{shown}: {reason}"));
    }
    if let Some(problem) = problems.first() {
        return unknown(format!("残った項目を確かめられない: {problem}"));
    }
    match target {
        // 3. 対象が無い
        Existence::NotFound => {
            let clean = run.perform_hr >= 0 && run.any_aborted == Some(false);
            let top_recycled = items
                .iter()
                .any(|(post, status)| post.is_target && *status == ItemStatus::Recycled);
            if clean && top_recycled {
                TrashOutcome::Trashed
            } else {
                unknown("消えたが、ごみ箱へ送れたことを確認できない".into())
            }
        }
        // 4. 対象が残っていて、ごみ箱へ送れた項目がある → 部分成功。5. それ以外 → 失敗
        _ => {
            if items
                .iter()
                .any(|(_, status)| *status == ItemStatus::Recycled)
            {
                TrashOutcome::Partial { remaining }
            } else {
                TrashOutcome::NotTrashed {
                    reason: failure_reason(run),
                }
            }
        }
    }
}

fn unknown(message: String) -> TrashOutcome {
    TrashOutcome::Unknown { message }
}

/// 何も送れなかった理由（`PreDeleteItem` での中止 → 使用中 → その他の失敗の順）
fn failure_reason(run: &RecycleRun) -> TrashBlockReason {
    if run.vetoed > 0 {
        return TrashBlockReason::NotRecyclable;
    }
    let failed: Vec<i32> = run
        .posts
        .iter()
        .map(|post| post.hr)
        .chain(Some(run.perform_hr))
        .filter(|hr| *hr < 0)
        .collect();
    if failed.iter().any(|hr| is_in_use(*hr)) {
        return TrashBlockReason::InUse;
    }
    TrashBlockReason::Failed {
        code: hex(failed.first().copied().unwrap_or(run.perform_hr)),
    }
}

/// `PerformOperations` の前の失敗の理由
fn failure_from_hr(hr: i32) -> TrashBlockReason {
    if is_in_use(hr) {
        TrashBlockReason::InUse
    } else {
        TrashBlockReason::Failed { code: hex(hr) }
    }
}

fn is_in_use(hr: i32) -> bool {
    matches!(
        hr,
        COPYENGINE_E_SHARING_VIOLATION_SRC
            | COPYENGINE_E_SHARING_VIOLATION_DEST
            | HR_SHARING_VIOLATION
            | HR_LOCK_VIOLATION
    )
}

/// HRESULT の 16 進の文字列（`0x80270027`）
fn hex(hr: i32) -> String {
    format!("0x{:08X}", hr as u32)
}

/// 対象のフォルダに残った項目（リンクの先には入らない）。読めなければ `problems` に記録する。
/// 配下に何も残っていなければ対象そのもの
fn remaining_under(
    fs: &dyn FsRead,
    abs: &Path,
    rel: &VaultPath,
    problems: &mut Vec<String>,
) -> Vec<VaultPath> {
    let mut found = Vec::new();
    let mut pending = vec![(abs.to_path_buf(), rel.0.clone())];
    while let Some((dir, dir_rel)) = pending.pop() {
        match fs.node(&dir) {
            Ok(NodeKind::Dir) => {}
            Ok(_) => continue,
            Err(err) => {
                problems.push(format!("{dir_rel}: {err}"));
                continue;
            }
        }
        let children = match fs.children(&dir) {
            Ok(children) => children,
            Err(err) => {
                problems.push(format!("{dir_rel}: {err}"));
                continue;
            }
        };
        for child in children {
            match child {
                Ok(child) => {
                    let name = child
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let child_rel = join_rel(&dir_rel, &name);
                    found.push(VaultPath(child_rel.clone()));
                    pending.push((child, child_rel));
                }
                Err(err) => problems.push(format!("{dir_rel}: {err}")),
            }
        }
    }
    if found.is_empty() {
        found.push(rel.clone());
    }
    found
}

/// 無くなった項目のうち一番上のものだけを `removed`（`origin: "app"`）にする（フォルダなら配下も含む）
fn removed_changes(gone: &[&TreeItem]) -> Vec<VaultChange> {
    let keys: HashSet<String> = gone.iter().map(|item| item.rel.key()).collect();
    gone.iter()
        .filter(|item| {
            let key = item.rel.key();
            !key.match_indices('/')
                .any(|(at, _)| keys.contains(&key[..at]))
        })
        .map(|item| VaultChange::Removed {
            path: item.rel.clone(),
            kind: item.kind,
            origin: ChangeOrigin::App,
        })
        .collect()
}

/// `PostDeleteItem` で報告されたパスを Vault からの相対パスにする（完全削除の報告用）。
/// 対象の配下として対応づけられなければ（8.3 形式の短い名前など）、対象そのものとする（小さく報告しない）
fn rel_of_reported(
    reported: Option<&Path>,
    abs: &Path,
    rel: &VaultPath,
    before: &[TreeItem],
) -> VaultPath {
    let Some(reported) = reported else {
        return rel.clone();
    };
    let reported = plain_path(reported);
    if let Some(item) = before
        .iter()
        .find(|item| same_path(&plain_path(&item.abs), &reported))
    {
        return item.rel.clone();
    }
    match relative_parts(&plain_path(abs), &reported) {
        Some(rest) if !rest.is_empty() => VaultPath(join_rel(&rel.0, &rest.join("/"))),
        _ => rel.clone(),
    }
}

/// 大文字・小文字を区別せずに同じパスか（報告されたパスとの対応づけにだけ使う）
fn same_path(a: &Path, b: &Path) -> bool {
    relative_parts(a, b).is_some_and(|rest| rest.is_empty())
}

/// `path` が `base` の配下なら、残りの要素（大文字・小文字を区別せずに比べる）
fn relative_parts(base: &Path, path: &Path) -> Option<Vec<String>> {
    let mut parts = path.components();
    for base_part in base.components() {
        let part = parts.next()?;
        let same = base_part.as_os_str().to_string_lossy().to_lowercase()
            == part.as_os_str().to_string_lossy().to_lowercase();
        if !same {
            return None;
        }
    }
    let rest: Vec<String> = parts
        .filter_map(|c| match c {
            Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    Some(rest)
}

#[cfg(test)]
mod tests;
