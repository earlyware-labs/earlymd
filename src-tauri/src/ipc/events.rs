//! Rust から画面へのイベント（設計書 7 章、8.4・8.5、11.1）
//!
//! イベントは開いている Vault についてだけ送る。`open_vault` が戻った後に、前の Vault の
//! イベントが届くことはない（Rust は前の Vault の監視を止めてから新しい Vault を開く）。
//! ただし `open_vault` を呼んでいる間は、前の Vault のイベントと新しい Vault のイベントが混ざって届きうるので、
//! `vault-changed`・`vault-rescan` には、そのイベントを起こした Vault の番号（`VaultInfo.session`）を付ける。

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

use super::file_mode::FilePath;
use super::types::{EntryKind, FileEntry, Fingerprint, VaultPath};

/// ファイルの追加・変更・削除・名前変更
pub const VAULT_CHANGED: &str = "vault-changed";
/// 初回の索引の完成
pub const INDEX_READY: &str = "index-ready";
/// 監視のあふれ・エラーによる再走査の開始と終了
pub const VAULT_RESCAN: &str = "vault-rescan";

/// ウィンドウへの頼みが積まれた（画面は `take_vault_window_requests`・`take_file_window_requests` を呼ぶ。1.8）
pub const WINDOW_REQUESTS: &str = "window-requests";
/// ファイルモードで開いたファイルの外部の変更（1.8。設計書 12.6.7）
pub const FILE_CHANGED: &str = "file-changed";
/// ファイルモードの登録のうち今の Vault の中のノートが変わったかもしれない（合図だけ。1.8。設計書 12.6.6）
pub const FILE_VAULT_MEMBERSHIP: &str = "file-vault-membership";

/// 画面が受け取るイベントの名前の一覧
pub const EVENTS: &[&str] = &[
    VAULT_CHANGED,
    INDEX_READY,
    VAULT_RESCAN,
    WINDOW_REQUESTS,
    FILE_CHANGED,
    FILE_VAULT_MEMBERSHIP,
];

/// 変更を起こしたもの
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum ChangeOrigin {
    /// このアプリのコマンド（作成・名前変更・削除・リンクの一括書き換え・添付の保存）。
    /// 画面は外部変更として扱わない。`save_note` による保存は通知しない（戻り値で分かるため）
    App,
    /// 外部のアプリ（監視で検知したもの。自分の書き込みは除外済み。設計書 8.5）
    External,
}

/// 変更 1 件
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VaultChange {
    /// 追加された
    Created {
        path: VaultPath,
        kind: EntryKind,
        origin: ChangeOrigin,
        /// 更新日時（`FileEntry` と同じ表し方。フォルダ・調べられなければ null。IPC 契約 1.7）
        modified: Option<String>,
        /// 作成日時（同上）
        created: Option<String>,
    },
    /// 内容が変わった（ノート・ファイルのみ）。開いているノートは設計書 8.4 のとおり扱う
    Modified {
        path: VaultPath,
        fingerprint: Fingerprint,
        origin: ChangeOrigin,
        /// 作成日時（`FileEntry` と同じ表し方。調べられなければ null。IPC 契約 1.7）。
        /// 作成日時だけが変わったときは、同じ指紋で届くことがある
        created: Option<String>,
    },
    /// 削除された（ごみ箱へ送った場合を含む）。フォルダなら配下もすべて無くなった
    Removed {
        path: VaultPath,
        kind: EntryKind,
        origin: ChangeOrigin,
    },
    /// 名前変更・移動された。フォルダなら配下もすべて移った
    Renamed {
        from: VaultPath,
        to: VaultPath,
        kind: EntryKind,
        origin: ChangeOrigin,
    },
}

#[cfg(test)]
impl VaultChange {
    /// 日時（`created` の `modified`・`created`、`modified` の `created`）を null にしたもの。
    /// 日時を確かめないテストで、届いた変更を日時によらずに比べるのに使う（TS1 の前のテストのため）
    pub fn without_times(self) -> Self {
        match self {
            VaultChange::Created {
                path, kind, origin, ..
            } => VaultChange::Created {
                path,
                kind,
                origin,
                modified: None,
                created: None,
            },
            VaultChange::Modified {
                path,
                fingerprint,
                origin,
                ..
            } => VaultChange::Modified {
                path,
                fingerprint,
                origin,
                created: None,
            },
            other => other,
        }
    }
}

/// `vault-changed` の内容。監視の通知は 200 ミリ秒まとめて 1 回で送る（設計書 8.5）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct VaultChangedPayload {
    /// 変更が起きた Vault の番号（`VaultInfo.session`）
    #[cfg_attr(test, ts(type = "number"))]
    pub session: u64,
    /// 監視の処理役が処理した順。ディスクで起きた順とは限らない（設計書 8.5.1）。コマンドによる変更は、
    /// コマンドが知らせた順に並ぶ
    pub changes: Vec<VaultChange>,
}

/// `index-ready` の内容
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct IndexReadyPayload {
    /// 索引を作った Vault の番号（`VaultInfo.session`）。画面は開いている Vault の番号と一致するものだけを当てはめる
    #[cfg_attr(test, ts(type = "number"))]
    pub session: u64,
    /// 索引に入れたノートの数
    pub note_count: u32,
}

/// 再走査の理由
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RescanReason {
    /// 監視の通知があふれた
    Overflow,
    /// 監視がエラーを報告した
    WatcherError { message: String },
}

/// `vault-rescan` の内容（設計書 8.5）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "phase",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VaultRescanPayload {
    /// 再走査を始めた。終わるまでリンクの書き換えは `Rescanning` で拒否され、
    /// `preview_rename` は `accurate: false` を返す
    Started {
        /// 再走査している Vault の番号（`VaultInfo.session`）
        #[cfg_attr(test, ts(type = "number"))]
        session: u64,
        reason: RescanReason,
    },
    /// 再走査を終えた。`entries` は実際の状態に合わせたファイル一覧（画面はツリーを置き換える）。
    /// 再走査で見つかった内容の変更は、この前に `vault-changed`（`external`）で送る
    Finished {
        /// 再走査した Vault の番号（`VaultInfo.session`）
        #[cfg_attr(test, ts(type = "number"))]
        session: u64,
        entries: Vec<FileEntry>,
    },
}

/// `window-requests` の内容（中身なし。画面は頼みの列を受け取りに行く）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
pub struct WindowRequestsPayload {}

/// ファイルモードで開いたファイルの変更 1 件（設計書 12.6.7）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FileChange {
    /// 内容が変わった（消えた後に同じ名前で現れた場合も）。画面は設計書 8.4 のとおり扱う
    Modified {
        path: FilePath,
        fingerprint: Fingerprint,
    },
    /// 消えた・別の名前になった（E-09）
    Removed { path: FilePath },
}

/// `file-changed` の内容
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileChangedPayload {
    /// ファイルモードのウィンドウの番号（`take_file_window_requests` の `session`）
    #[cfg_attr(test, ts(type = "number"))]
    pub session: u64,
    pub changes: Vec<FileChange>,
}

/// `file-vault-membership` の内容（合図だけ。画面は `take_file_window_requests` で一覧を受け取り直す）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileVaultMembershipPayload {
    #[cfg_attr(test, ts(type = "number"))]
    pub session: u64,
}
