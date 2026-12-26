//! コマンドのエラー（すべてのコマンドで共通の型）
//!
//! 想定どおりの分岐（競合・ごみ箱へ送れない・開けない形式など）はエラーにせず、各コマンドの
//! 戻り値の中で表す。ここに置くのは「コマンドが目的を果たせなかった」ものだけ。
//! コマンドごとに起こりうる種類は `docs/contracts/ipc.md` に書く。

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

use super::types::VaultPath;

/// パス検証（設計書 6.2）で拒否した理由
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum PathViolation {
    /// Vault の外（`..`、シンボリックリンク、ジャンクション、絶対パスを含む）
    OutsideVault,
    /// `.obsidian` フォルダとその中身
    ObsidianFolder,
    /// 移動・名前変更・削除の対象が Vault の最上位そのもの
    VaultRoot,
    /// 移動・名前変更・削除の対象が `.obsidian` を含むフォルダ
    ContainsObsidian,
    /// ファイル名として使えない（Windows の禁止文字・予約名、空、末尾の `.` や空白など）
    InvalidName,
    /// 新しく付ける名前として使えない：空白・`~$` で始まる名前、OneDrive・SharePoint で使えない名前（`.lock`・
    /// `desktop.ini`・`_vti_` を含む名前など。設計書 6.4。1.6。O1）。作成・名前変更・別名で保存・添付の新しい名前だけで
    /// 拒む（正規化した後の作成先の名前で調べる）。既にあるファイルは開ける・表示できる
    UnsyncableName,
    /// ファイルモードの「開いたファイルの登録」に無いパス、または許す操作の範囲の外（1.8。設計書 12.6.4）
    NotOpenedFile,
}

/// コマンドのエラー。`kind` で種類を見分ける
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum IpcError {
    /// Vault を開いていない
    NoVault,
    /// パス検証で拒否した
    InvalidPath {
        path: String,
        violation: PathViolation,
    },
    /// 対象が無い
    NotFound { path: VaultPath },
    /// 作成・移動先に同名のものが既にある（上書きしない。設計書 8.3）
    AlreadyExists { path: VaultPath },
    /// 種類が違う（フォルダを期待したのにファイル、など）
    WrongKind { path: String },
    /// アクセスが拒否された
    AccessDenied { path: String },
    /// ほかのアプリが使用中（共有違反・ロック）
    InUse { path: VaultPath },
    /// 保存に失敗した。元のファイルは変わっていない（自動で再試行してよい。設計書 8.2）
    SaveFailed { path: VaultPath, message: String },
    /// 置き換えに失敗し、自動で復旧できなかった。一時ファイル・バックアップを削除せずに残している
    /// （設計書 8.3 の 5）。画面は `leftovers` のファイル名を示して知らせる
    SaveRecoveryFailed {
        path: VaultPath,
        leftovers: Vec<VaultPath>,
        message: String,
    },
    /// 索引の作成中（初回）で、索引を使うコマンドに答えられない（設計書 11.1）
    IndexNotReady,
    /// 監視のあふれによる再走査中で、リンクの書き換えを受け付けない（設計書 8.5）
    Rescanning,
    /// URL を解析できない、またはスキームが http・https でない（設計書 6.1 (3)）
    ForbiddenUrl { url: String },
    /// 設定値が不正（添付フォルダがパス検証を通らない、など）
    InvalidSettings { message: String },
    /// その他の入出力エラー
    Io {
        path: Option<String>,
        message: String,
    },
    /// 想定していない内部エラー（不具合）。画面は内容を表示してログに残す
    Internal { message: String },
}

impl std::fmt::Display for IpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // 利用者向けの文言は画面側で作る。ここはログ用
        write!(f, "{self:?}")
    }
}

impl std::error::Error for IpcError {}
