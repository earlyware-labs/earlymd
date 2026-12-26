//! ファイルモードの IPC の型（IPC 契約 1.8、設計書 12.6.8。FM1）
//!
//! ファイルモードのウィンドウ（ラベル `file`）のコマンドは、`FilePath`（Rust が実体のパスから作った表示用の絶対パス）で
//! ファイルを指す。画面は解釈せずに受け取ったものを返す。Rust は「開いたファイルの登録」にあるパスだけを受け付ける
//! （設計書 12.6.4）。Vault のウィンドウ（`main`）あての頼み（`VaultWindowRequest`）もここに置く。

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

use super::types::{EolCounts, Fingerprint, LeftoverFile, ReadOnlyReason, VaultPath};

/// ファイルモードのファイルの絶対パス（表示用。`\\?\` を付けない。UNC は `\\サーバー\共有\…`）。
/// 比べるときは `VaultPath` と同じキー（1 文字ずつ小文字にしたもの）を使う
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
pub struct FilePath(pub String);

impl FilePath {
    /// 比較用のキー（1 文字ずつ小文字にしたもの。`VaultPath::key` と同じ規則）
    pub fn key(&self) -> String {
        self.0.chars().flat_map(char::to_lowercase).collect()
    }
}

/// パス 1 つだけを引数に取るファイルモードのコマンドの引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FilePathArgs {
    pub path: FilePath,
}

/// `read_file` の戻り値（`NoteContent` と同じ欄に、そのファイルの残った一時ファイル・バックアップを足したもの）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileContent {
    pub path: FilePath,
    /// 本文（`NoteContent.text` と同じ規則）
    pub text: String,
    pub bom: bool,
    pub eol: EolCounts,
    pub fingerprint: Fingerprint,
    pub read_only: Option<ReadOnlyReason>,
    /// 同じフォルダの直下に残っていた、このファイルの一時ファイル・バックアップ（`path` はファイル名）
    pub leftovers: Vec<LeftoverFile>,
    /// 開く前に元の名前が無かったため、バックアップから元の名前に戻した（戻したバックアップのファイル名。設計書 12.6.4）
    pub restored_from: Option<String>,
}

/// `save_file` の引数（`SaveNoteArgs` と同じ規則）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SaveFileArgs {
    pub path: FilePath,
    pub text: String,
    pub bom: bool,
    pub expected: Option<Fingerprint>,
}

/// `save_file` の結果（`SaveOutcome` と同じ形。パスは `FilePath`）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SaveFileOutcome {
    Saved {
        fingerprint: Fingerprint,
        created: Option<String>,
    },
    SavedWithConflictCopy {
        fingerprint: Fingerprint,
        conflict_copy: FilePath,
        created: Option<String>,
    },
    Conflict {
        disk: Fingerprint,
    },
    Missing,
}

/// `pick_file_save_path` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PickFileSavePathArgs {
    /// 元のファイル（ダイアログの最初のフォルダ）
    pub from: FilePath,
    /// 既定の名前
    pub suggested_name: String,
}

/// `pick_files_to_open`・`create_new_file` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PickFromArgs {
    /// 前面のタブのファイル（ダイアログの最初のフォルダ）。無ければ null
    pub from: Option<FilePath>,
}

/// 開けなかった理由（設計書 12.6.2）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum OpenProblemReason {
    /// 絶対パスでない・デバイスの名前空間などの扱えないパス
    InvalidPath,
    /// 見つからない
    NotFound,
    /// `.md` のファイルではない
    NotMarkdown,
    /// `.obsidian` フォルダの中のファイル
    ObsidianFolder,
    /// フォルダ
    IsFolder,
    /// 読み取れない（アクセス拒否など）
    Unreadable,
    /// 元の名前が無く、残ったバックアップから戻せなかった（手で戻す。設計書 8.3）
    BackupNotRestored,
}

/// 開けなかったパスと理由
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OpenProblem {
    pub path: String,
    pub reason: OpenProblemReason,
}

/// `pick_files_to_open` の結果
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PickFilesOutcome {
    Cancelled,
    /// 振り分けた（ファイルモードのタブは `openTab` の頼みで開く）。開けなかったもの
    Done {
        problems: Vec<OpenProblem>,
    },
}

/// `create_new_file` の結果（設計書 12.6.13）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CreateNewFileOutcome {
    Cancelled,
    /// そのパスはファイルモードのタブが持っている（作らない。そのタブを前面にした）
    AlreadyOpen,
    /// 作ってファイルモードに登録した（画面がタブを開く）
    OpenedInFileMode {
        path: FilePath,
    },
    /// 今の Vault の中なので作らず、Vault のウィンドウに作成を頼んだ
    DelegatedToVault,
}

/// `save_file_attachment` のヘッダーで渡す情報（本体のバイト列は生のまま送る）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SaveFileAttachmentArgs {
    /// 貼り付け・ドロップ先のファイル（保存先はその親フォルダ）
    pub from: FilePath,
    /// 元のファイル名
    pub file_name: String,
}

/// `save_file_attachment` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SavedFileAttachment {
    /// 保存したファイル名（リンク元と同じフォルダ）
    pub name: String,
}

/// `open_file_link`・`resolve_file_image`・`reveal_file_attachment` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileLinkArgs {
    /// リンク元のファイル
    pub from: FilePath,
    /// リンク先の文字列（Markdown リンクの宛先。URL エンコードのままでよい。`#見出し` を含めてよい）
    pub target: String,
}

/// リンクを開かなかった理由
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum LinkUnsupportedReason {
    /// 絶対パス・UNC・スキームのあるもの・扱えない文字
    Absolute,
    /// `.obsidian` の中
    ObsidianFolder,
    /// リンク元のフォルダの下のシンボリックリンク・ジャンクションを通る（たどらない。設計書 12.6.5）
    ReparsePoint,
    /// 範囲（リンク元のフォルダとその下）の外の添付
    Outside,
    /// フォルダなど、開けない種類
    WrongKind,
}

/// `open_file_link` の結果（設計書 12.6.5・12.6.14）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileLinkOutcome {
    /// ファイルモードのタブで開く（画面がタブを開き、見出しがあれば移動する）
    OpenedInFileMode {
        path: FilePath,
        heading: Option<String>,
    },
    /// 今の Vault の中のノートなので、Vault のウィンドウに開くよう頼んだ
    OpenedInVault,
    /// 見つからない
    NotFound,
    /// 開かない
    Unsupported { reason: LinkUnsupportedReason },
    /// 添付を既定のアプリで開いた
    AttachmentOpened,
    /// 許可リストに無い形式の添付なので開かなかった（「この形式は開けません」）
    AttachmentUnsupportedType { extension: String },
}

/// `resolve_file_image` の結果
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileImageResolution {
    /// 表示してよい画像の絶対パス（asset プロトコルの URL を作る）
    Found {
        path: FilePath,
    },
    /// 範囲の外・たどらない場所・画像でない（「このフォルダの外の画像は表示しません」）
    Outside,
    NotFound,
}

/// Vault のウィンドウへの頼みの結果（`report_vault_window_request`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum WindowRequestOutcome {
    Opened,
    Cancelled,
    Failed,
    Stale,
}

/// ファイルモードのウィンドウへの頼み（設計書 12.6.2）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileWindowRequest {
    /// タブを開く（開いていれば前面にする）
    OpenTab {
        path: FilePath,
        /// タブに出す名前（ファイル名）
        name: String,
        /// `#` 以降の見出し（無ければ null）
        heading: Option<String>,
    },
    /// Vault のウィンドウへの引き継ぎを始める（「このフォルダを Vault として開く」の後。設計書 12.6.6）
    StartHandOver { path: FilePath },
    /// 引き継ぎの結果
    HandOverFinished {
        #[cfg_attr(test, ts(type = "number"))]
        id: u64,
        path: FilePath,
        outcome: WindowRequestOutcome,
    },
}

/// `take_file_window_requests` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileWindowRequests {
    /// ファイルモードのウィンドウの番号（作るたびに 1 から増える）
    #[cfg_attr(test, ts(type = "number"))]
    pub session: u64,
    pub requests: Vec<FileWindowRequest>,
    /// 登録したファイルのうち、今の Vault の中のノート
    pub in_vault: Vec<FilePath>,
}

/// Vault のウィンドウへの頼み（設計書 12.6.2）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VaultWindowRequest {
    /// ノートをタブで開く（開いていれば前面にする）。`session` が今の Vault の番号と違えば開かない（`stale`）
    OpenNote {
        #[cfg_attr(test, ts(type = "number"))]
        id: u64,
        #[cfg_attr(test, ts(type = "number"))]
        session: u64,
        path: VaultPath,
        heading: Option<String>,
        /// ファイルモードからの引き継ぎ（持ち主の確かめを通す）
        hand_over: bool,
    },
    /// フォルダを Vault として開く（今の「別の Vault を開く」と同じ流れ）
    OpenVault {
        #[cfg_attr(test, ts(type = "number"))]
        id: u64,
        path: String,
    },
    /// 新しいノートを作って開く（同じパスのタブがあれば作らない。設計書 12.6.13）
    CreateNote {
        #[cfg_attr(test, ts(type = "number"))]
        id: u64,
        #[cfg_attr(test, ts(type = "number"))]
        session: u64,
        path: VaultPath,
    },
}

/// `report_vault_window_request` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReportVaultWindowRequestArgs {
    #[cfg_attr(test, ts(type = "number"))]
    pub id: u64,
    pub outcome: WindowRequestOutcome,
}

/// `hand_over_file_to_vault` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct HandOverStarted {
    #[cfg_attr(test, ts(type = "number"))]
    pub id: u64,
}

/// `focus_if_open_in_file_mode` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FocusIfOpenArgs {
    pub path: VaultPath,
    /// true なら、ファイルモードのタブを前面にしてウィンドウを前面に出す（タブの復元では false）
    pub focus: bool,
}

/// ファイルモードの右ペインの配置
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileModeLayout {
    pub right_width: u32,
    pub right_open: bool,
}

/// `%APPDATA%\earlymd\file-mode.json` の内容（設計書 12.6.9）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileModeState {
    pub version: u32,
    pub layout: FileModeLayout,
}

/// `set_file_mode_state` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetFileModeStateArgs {
    pub state: FileModeState,
}
