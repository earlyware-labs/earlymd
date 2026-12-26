//! IPC コマンドの引数と戻り値（設計書 7 章）
//!
//! 呼び出しの形：引数のあるコマンドは `invoke("<名前>", { args: <引数の型> })`、
//! 引数の無いコマンドは `invoke("<名前>")`。Rust の実装は `args: XxxArgs` を 1 つ受け取り、
//! `Result<戻り値, IpcError>` を返す。例外は `save_attachment`（バイト列を生のまま送る。
//! `docs/contracts/ipc.md` を参照）。
//!
//! コマンドの中身は後続のタスク（A・B・C）が実装する。ここには型と一覧だけを置く。

use serde::{Deserialize, Serialize};
#[cfg(test)]
use ts_rs::TS;

// ファイルモードの型はコマンドの一覧（ipc_commands!）の型の生成でだけ使う（テストのとき）
#[allow(unused_imports)]
use super::file_mode::{
    CreateNewFileOutcome, FileContent, FileImageResolution, FileLinkArgs, FileLinkOutcome,
    FileModeState, FilePath, FilePathArgs, FileWindowRequests, FocusIfOpenArgs, HandOverStarted,
    PickFileSavePathArgs, PickFilesOutcome, PickFromArgs, ReportVaultWindowRequestArgs,
    SaveFileArgs, SaveFileAttachmentArgs, SaveFileOutcome, SavedFileAttachment,
    SetFileModeStateArgs, VaultWindowRequest,
};
use super::types::{
    EolCounts, FileEntry, Fingerprint, LeftoverFile, LineRef, LinkKind, OpenNote, ReadOnlyReason,
    RestoredNote, UnsavedNote, VaultInfo, VaultPath,
};

// ───────────── Vault ─────────────

/// `open_vault` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OpenVaultArgs {
    /// Vault のフォルダの絶対パス
    pub path: String,
}

/// `open_vault` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OpenVaultResult {
    pub vault: VaultInfo,
    /// ファイル一覧（フォルダを含む。順序は決めない。画面が並べる）
    pub entries: Vec<FileEntry>,
    /// 残っていた一時ファイル（`.tmp`）・バックアップ（`.bak.tmp`、前の版の `.bak`）（通常の走査とは別に探したもの。設計書 8.3）
    pub leftovers: Vec<LeftoverFile>,
    /// 索引が既にできているか。false なら後で `index-ready` が届く
    pub index_ready: bool,
    /// 置き換えの途中の強制終了で元の名前が無くなっていたため、残ったバックアップから元の名前に戻したノート
    /// （設計書 8.3。F1 で追加。互換のため、無い応答も受け付け、TypeScript では省略可）
    #[serde(default)]
    #[cfg_attr(test, ts(optional, as = "Option<Vec<RestoredNote>>"))]
    pub restored: Vec<RestoredNote>,
}

// ───────────── ノートの読み書き ─────────────

/// パス 1 つだけを引数に取るコマンドの引数
/// （`read_note`・`create_note`・`create_folder`・`trash_entry`・`get_backlinks`・
/// `open_attachment`・`reveal_in_explorer`）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PathArgs {
    pub path: VaultPath,
}

/// `read_note` の戻り値（設計書 8.1）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct NoteContent {
    pub path: VaultPath,
    /// 本文。先頭の BOM（1 つだけ）は除き、改行コードは原文のまま（CRLF・LF・単独 CR が混ざりうる）。
    /// BOM の判定は Rust が読み込み時に 1 回だけ行う。BOM の後にさらに U+FEFF があれば、それは本文の 1 文字として
    /// `text` の先頭に残る。画面は S3 の `createOriginal(text, bom)` を使う。
    /// `parseOriginal` に渡してはいけない（BOM を二度判定し、本文先頭の U+FEFF を 1 文字失う）
    pub text: String,
    /// 先頭に UTF-8 の BOM があったか。Rust が読み込み時に 1 回だけ決める。画面は判定し直さず、保存時にそのまま返す
    pub bom: bool,
    pub eol: EolCounts,
    pub fingerprint: Fingerprint,
    /// 読み取り専用で開く理由。編集できるなら null
    pub read_only: Option<ReadOnlyReason>,
}

/// `save_note` の引数（設計書 8.3・8.4）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SaveNoteArgs {
    pub path: VaultPath,
    /// 書き込む本文。BOM を除き、改行コードはファイルに書くとおり（S3 の `applyChangesToOriginal` の結果）
    pub text: String,
    /// 先頭に BOM を付けるか（読み込み時の値をそのまま渡す）
    pub bom: bool,
    /// 最後に読み込んだ（または保存した）ときの指紋。ディスク上の指紋と違えば保存しない。
    /// null は「ファイルがまだ無いこと」を期待する（作り直し・別名で保存。あれば `conflict`）
    pub expected: Option<Fingerprint>,
}

/// `save_note` の結果（想定どおりの分岐。失敗は `IpcError`）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SaveOutcome {
    /// 保存した
    Saved {
        fingerprint: Fingerprint,
        /// 保存した後のファイルの実際の作成日時（`FileEntry` と同じ表し方。調べられなければ null。IPC 契約 1.7）
        created: Option<String>,
    },
    /// 保存したが、置き換えの直前に外部で書き換えられていた。外部の内容を
    /// `conflictCopy`（`<名前> (競合 日時).md`）に残した（設計書 8.3 の 4）
    SavedWithConflictCopy {
        fingerprint: Fingerprint,
        conflict_copy: VaultPath,
        /// 保存した後のファイルの実際の作成日時（同上）
        created: Option<String>,
    },
    /// 保存しなかった：ディスク上の指紋が `expected` と違う（`expected` が null でファイルがある場合を含む）。
    /// 「自分の内容で上書き」は `disk` を `expected` にしてもう一度保存する（設計書 8.4）
    Conflict { disk: Fingerprint },
    /// 保存しなかった：ファイルが無い（外部で削除・移動された）。
    /// 「元の場所に作り直す」は `expected` を null にしてもう一度保存する（設計書 8.4）
    Missing,
}

// ───────────── ファイル操作 ─────────────

/// `rename_entry` の引数（設計書 11.4）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RenameEntryArgs {
    pub from: VaultPath,
    pub to: VaultPath,
    /// リンクも書き換えるか（F-07）
    pub update_links: bool,
    /// タブで開いているすべてのノート。Rust はこれらのファイルを書き換えず、
    /// 書き換え内容を `openNoteEdits` で返す（画面がエディタの編集として当てはめる）
    pub open_notes: Vec<OpenNote>,
}

/// 移動したノート 1 件（タブの付け替えに使う。設計書 11.4 の 3）
///
/// タブの保存の基準（最後に読んだ／保存した指紋）は、次の規則で付け替える：
/// - タブの基準が `before` と同じ → 基準を `after` にする（移動で指紋が変わっても競合にしない）
/// - 違う（移動の前に外部で変更されていた、競合中）→ 基準は元のまま。次の保存は `conflict` になる
///
/// `after` を無条件に基準にしてはいけない（外部の変更を上書きして失う）。画面は `fingerprintAfterMove` を使う
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MovedNote {
    pub from: VaultPath,
    pub to: VaultPath,
    /// 移動の直前のディスク上の指紋
    pub before: Fingerprint,
    /// 移動の直後のディスク上の指紋
    pub after: Fingerprint,
}

/// `rename_entry` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    /// 移動したノート。フォルダを移動した場合は配下のノートすべて
    pub moved: Vec<MovedNote>,
    /// リンクの書き換えの結果。`updateLinks` が false なら null
    pub link_update: Option<LinkUpdateReport>,
}

/// `update_links` の引数（リンク書き換えの「もう一度試す」。設計書 11.4 の 5）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UpdateLinksArgs {
    /// 移動前のパス
    pub from: VaultPath,
    /// 移動後のパス（既に移動済み）
    pub to: VaultPath,
    /// もう一度書き換えるノート（前回の `notUpdated` から選んだもの）
    pub notes: Vec<VaultPath>,
    pub open_notes: Vec<OpenNote>,
}

/// 開いているノートに画面が当てはめるリンクの書き換え（書き換えのある行ごとに 1 件。契約 ipc.md 3.5）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkEdit {
    /// リンクがある行（`OpenNote` で渡した本文、無ければ索引の内容での行番号）
    pub at: LineRef,
    /// 置き換える前の行全体（改行を除く）
    pub original: String,
    /// 同じ行のリンクをすべて書き換えた後の行全体（改行を除く）
    pub replacement: String,
}

/// 開いているノート 1 件分の書き換え
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OpenNoteEdits {
    /// ノートのパス（移動したノート自身なら移動後のパス）
    pub path: VaultPath,
    pub edits: Vec<LinkEdit>,
}

/// リンクを書き換えなかった理由
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LinkUpdateSkipReason {
    /// 索引を作ったときから外部で変更されていた（飛ばした）
    FingerprintMismatch,
    /// ノートが無くなっていた
    NotFound,
    /// ほかのアプリが使用中
    InUse,
    /// 保存に失敗した
    Failed { message: String },
}

/// 書き換えなかったノート 1 件
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkUpdateIssue {
    pub path: VaultPath,
    pub reason: LinkUpdateSkipReason,
}

/// リンクの書き換えで残した競合コピー 1 件（設計書 8.3 の 4。F1）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkUpdateConflictCopy {
    /// 書き換えて保存したノート（移動後のパス。`rewritten` にも入る）
    pub path: VaultPath,
    /// 置き換えの直前に外部で書き換えられていた内容を残した競合コピー
    pub copy: VaultPath,
}

/// リンクの一括書き換えの結果（それまでに書き換えたノートは戻さない。設計書 11.4 の 5）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkUpdateReport {
    /// Rust が書き換えて保存した（開いていない）ノート
    pub rewritten: Vec<VaultPath>,
    /// 画面がエディタの編集として書き換えるノート（開いているノート）
    pub open_note_edits: Vec<OpenNoteEdits>,
    /// 書き換えなかったノート（失敗・スキップ）
    pub not_updated: Vec<LinkUpdateIssue>,
    /// 書き換えて保存したノートのうち、置き換えの直前に外部で書き換えられていたため、外部の内容を競合コピーに
    /// 残したもの（`savedWithConflictCopy`。F1 で追加。互換のため、無い応答も受け付け、TypeScript では省略可）
    #[serde(default)]
    #[cfg_attr(test, ts(optional, as = "Option<Vec<LinkUpdateConflictCopy>>"))]
    pub conflict_copies: Vec<LinkUpdateConflictCopy>,
}

/// `preview_rename` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PreviewRenameArgs {
    pub from: VaultPath,
    pub to: VaultPath,
}

/// リンク元のノート 1 件と、その中のリンクの場所
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkSource {
    pub path: VaultPath,
    pub links: Vec<LineRef>,
}

/// `preview_rename` の戻り値（設計書 11.4 の 1）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RenamePreview {
    /// 影響を受けるリンクの総数
    pub total: u32,
    pub sources: Vec<LinkSource>,
    /// 件数が正確か。再走査中・索引の作成中は false（画面は「件数が不正確」と示す。A5）
    pub accurate: bool,
}

/// ごみ箱へ送らなかった・送れなかった理由（S1 の判定方法）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TrashBlockReason {
    /// 事前チェック：ドライブのボリュームを特定できない（ネットワークドライブ・subst など）
    VolumeUnknown,
    /// 事前チェック：そのドライブのごみ箱が「使わない」設定
    RecycleBinDisabled,
    /// 事前チェック：ごみ箱の上限を超える大きさ
    TooLarge {
        #[cfg_attr(test, ts(type = "number"))]
        size: u64,
        #[cfg_attr(test, ts(type = "number"))]
        limit: u64,
    },
    /// 事前チェック：大きさまたは上限を求められなかった（小さく見積もらずに中止）
    SizeUnknown { message: String },
    /// 実行中：ごみ箱へ送れない場所だったため中止した（`PreDeleteItem` で `E_ABORT`）
    NotRecyclable,
    /// 事前チェック：OneDrive などのクラウドにだけある（中身がローカルに無い）ファイルを含む。Shell はこれを
    /// Windows のごみ箱に入れずに消すので中止した（1.6。O1）。`items` はそのファイル（Vault からのパス）
    CloudOnly { items: Vec<VaultPath> },
    /// 確かめている間に、対象の配下が変わった（項目が増えた・減った・差し替わった）ので中止した（1.6。O1）。
    /// `path` は最初に違いを見つけた項目（Vault からのパス）
    ChangedDuringCheck { path: VaultPath },
    /// ほかのアプリが使用中
    InUse,
    /// その他の失敗（HRESULT を 16 進の文字列で）
    Failed { code: String },
}

/// `trash_entry` の結果（S1 の「全体の判定」に対応。設計書 8.6）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TrashOutcome {
    /// ごみ箱へ送れた
    Trashed,
    /// 一部だけごみ箱へ送れた（フォルダ）。「一部の項目をごみ箱へ送れませんでした」と残った項目を示す
    Partial { remaining: Vec<VaultPath> },
    /// 何も消していない（事前チェックで中止、または失敗）
    NotTrashed { reason: TrashBlockReason },
    /// 確認不能。成功とは扱わない。ファイル一覧は Rust が実際の状態に合わせて読み直し、`vault-changed` で知らせる
    Unknown { message: String },
    /// ごみ箱へ送れず完全に削除された項目がある（本来起きてはならない。利用者に知らせてログに残す）
    PermanentlyDeleted {
        deleted: Vec<VaultPath>,
        remaining: Vec<VaultPath>,
    },
}

// ───────────── 添付・外部 ─────────────

/// `save_attachment` のヘッダーで渡す情報（本体のバイト列は生のまま送る）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SaveAttachmentArgs {
    /// 元のファイル名（貼り付けた画像なら画面が `Pasted image 20261115123456.png` の形で付ける）
    pub file_name: String,
}

/// `open_attachment` の結果（設計書 10 章）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum OpenAttachmentOutcome {
    /// 既定のアプリで開いた
    Opened,
    /// 許可リストに無い拡張子のため開かなかった（「この形式は開けません」）
    UnsupportedType { extension: String },
}

/// `open_external` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct OpenExternalArgs {
    pub url: String,
}

// ───────────── 索引 ─────────────

/// `search` の引数（設計書 11.5）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchArgs {
    /// 検索語。空白で区切った語をすべて含むノートを探す
    pub query: String,
    /// 未保存の内容があるノートの本文。該当ノートは索引の内容の代わりにこれを検索する
    pub unsaved: Vec<UnsavedNote>,
    /// 返すノートの最大数（null なら Rust の既定値）
    pub max_notes: Option<u32>,
}

/// 一致した 1 行
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchLineMatch {
    pub at: LineRef,
    /// `lineText` の中で一致した部分の文字列（原文のまま。NFKC で比べたので検索語と字形が違うことがある）。
    /// 画面はこの文字列を行の中から探し直して位置を決める
    pub matched: Vec<String>,
    /// 前の行（文脈の表示用。無ければ null）
    pub before: Option<String>,
    /// 次の行
    pub after: Option<String>,
}

/// 一致したノート 1 件
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchNoteHit {
    pub path: VaultPath,
    pub matches: Vec<SearchLineMatch>,
}

/// `search` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub notes: Vec<SearchNoteHit>,
    /// `maxNotes` で打ち切ったか
    pub truncated: bool,
}

/// タグ 1 つ（設計書 11.6）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct TagEntry {
    /// `#` を除いたタグ（階層は `/` 区切り。例：`仕事/会議`）。
    /// 階層タグの親（`仕事`）も、それ自体を持つノートが無くても 1 件として含める
    pub tag: String,
    /// そのタグ、またはその子孫のタグを持つノートの数（同じノートは 1 件と数える）
    pub count: u32,
    /// そのタグ、またはその子孫のタグを持つノート（`count` 件）
    pub notes: Vec<VaultPath>,
}

/// `resolve_link` の引数（設計書 11.3）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ResolveLinkArgs {
    /// リンク先の文字列（表示名を除く。`#見出し` は含めてよい。Markdown リンクは URL エンコードのままでよい）
    pub target: String,
    pub kind: LinkKind,
    /// リンク元のノート
    pub source: VaultPath,
}

/// `resolve_link` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkResolution {
    /// 一致したパス。1 件ならそれを開き、複数なら選ばせる
    pub candidates: Vec<VaultPath>,
    /// `#` 以降の見出し（無ければ null）
    pub heading: Option<String>,
    /// 0 件のとき、クリックで作成する場所（L-04、L-08）。1 件以上なら null。
    /// リンクがエンコードされた区切り（`%2F`・`%5C`）を含む場合と、求めたパスが共通のパス検証
    /// （Vault の外・`.obsidian`・禁止文字）を通らない場合は、候補も作成先も無い
    pub create_path: Option<VaultPath>,
}

/// 補完用のノート名（L-03）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct NoteName {
    /// 拡張子を除いたファイル名
    pub name: String,
    pub path: VaultPath,
}

// ───────────── 設定 ─────────────

/// ペインの配置（U-04）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    pub left_width: u32,
    pub right_width: u32,
    pub left_open: bool,
    pub right_open: bool,
}

/// `%APPDATA%\earlymd\settings.json` の内容（設計書 5 章）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub version: u32,
    /// 最後に開いた Vault の絶対パス
    pub last_vault: Option<String>,
    /// 添付の保存先（Vault からの相対パス。パス検証を通す）
    pub attachment_folder: String,
    pub autosave_delay_ms: u32,
    pub layout: Layout,
}

/// 設定ファイルの問題の種類（設計書 5 章。読めなかった分は既定値で起動する）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum ConfigProblem {
    /// JSON として読めない、または形が違う（版番号が無いなど）。全体を既定値にした
    Broken,
    /// ファイルを読めなかった（アクセス拒否など）。全体を既定値にした
    Unreadable,
    /// このアプリより新しい版の形式。全体を既定値にした
    UnsupportedVersion,
    /// 一部の項目の値が不正。その項目だけ既定値にした（`resetFields`）
    InvalidFields,
}

/// 設定ファイルを読んだときの問題の知らせ（画面が通知を出す）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ConfigNotice {
    /// 問題のあったファイルの絶対パス
    pub file: String,
    pub problem: ConfigProblem,
    /// 元のファイルを残した別名の絶対パス。残せなかったら null（そのときは元のファイルを上書きしない）
    pub kept_as: Option<String>,
    /// 既定値に戻した項目の名前（`invalidFields` のとき。JSON の名前）
    pub reset_fields: Vec<String>,
    /// 詳細（ログ・表示用）
    pub detail: String,
}

/// `get_settings` の戻り値
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SettingsLoad {
    pub settings: Settings,
    /// 設定ファイルを読んだときの問題。アプリを起動してから最初の `get_settings` だけが返す（2 回目以降は空）
    pub notices: Vec<ConfigNotice>,
}

/// `set_settings` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetSettingsArgs {
    pub settings: Settings,
}

/// Vault ごとの状態（`vaults\<ハッシュ>\state.json`。設計書 5 章）
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct VaultState {
    pub version: u32,
    /// 開いていたタブ（左から順に）
    pub open_tabs: Vec<VaultPath>,
    pub active_tab: Option<VaultPath>,
    /// 開いていたフォルダ
    pub expanded_folders: Vec<VaultPath>,
    /// ファイルツリーの並び順（IPC 契約 1.7。設計書 12.5）。無い・知らない値は `nameAsc` として受け付ける
    #[serde(default)]
    pub file_sort_order: FileSortOrder,
    /// タグのペインの並び順（IPC 契約 1.9。設計書 12.9）。無い・知らない値は `nameAsc` として受け付ける
    #[serde(default)]
    pub tag_sort_order: TagSortOrder,
}

/// ファイルツリーの並び順（設計書 12.5）。読むときは、知らない値（新しい版のアプリが書いたものなど）を既定値にする
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum FileSortOrder {
    /// ファイル名（A→Z）。既定（TS1 の前の並びと同じ）
    #[default]
    NameAsc,
    /// ファイル名（Z→A）
    NameDesc,
    /// 更新日時（新しい順）
    ModifiedDesc,
    /// 更新日時（古い順）
    ModifiedAsc,
    /// 作成日時（新しい順）
    CreatedDesc,
    /// 作成日時（古い順）
    CreatedAsc,
}

impl<'de> Deserialize<'de> for FileSortOrder {
    /// 知らない値・文字列でない値は既定値（`nameAsc`）にして受け付ける
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(d)?;
        Ok(match value.as_str() {
            Some("nameDesc") => FileSortOrder::NameDesc,
            Some("modifiedDesc") => FileSortOrder::ModifiedDesc,
            Some("modifiedAsc") => FileSortOrder::ModifiedAsc,
            Some("createdDesc") => FileSortOrder::CreatedDesc,
            Some("createdAsc") => FileSortOrder::CreatedAsc,
            _ => FileSortOrder::NameAsc,
        })
    }
}

/// タグのペインの並び順（設計書 12.9）。読むときは、知らない値（新しい版のアプリが書いたものなど）を既定値にする
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum TagSortOrder {
    /// タグ名（A→Z）。既定（TS2 の前の並びと同じ）
    #[default]
    NameAsc,
    /// タグ名（Z→A）
    NameDesc,
    /// 該当数（多い順）
    CountDesc,
    /// 該当数（少ない順）
    CountAsc,
}

impl<'de> Deserialize<'de> for TagSortOrder {
    /// 知らない値・文字列でない値は既定値（`nameAsc`）にして受け付ける
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(d)?;
        Ok(match value.as_str() {
            Some("nameDesc") => TagSortOrder::NameDesc,
            Some("countDesc") => TagSortOrder::CountDesc,
            Some("countAsc") => TagSortOrder::CountAsc,
            _ => TagSortOrder::NameAsc,
        })
    }
}

/// `set_vault_state` の引数
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(test, derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetVaultStateArgs {
    pub state: VaultState,
}

// ───────────── コマンドの一覧 ─────────────

/// コマンドの一覧を 1 か所で定義する。
/// `名前 : 引数の型 => 戻り値の型 ; 実装するタスク`。引数が無いコマンドは引数の型を `()` にする。
macro_rules! ipc_commands {
    ($( $(#[doc = $doc:literal])* $name:ident : $args:ty => $ok:ty ; $task:literal )*) => {
        /// 画面から呼べるコマンドの名前の一覧（C2 が `AppManifest::commands` と capability に使う）
        pub const COMMANDS: &[&str] = &[$(stringify!($name)),*];

        /// コマンドごとの引数・戻り値の型の TypeScript での名前（型の生成に使う）
        #[cfg(test)]
        pub(crate) fn command_specs(cfg: &ts_rs::Config) -> Vec<super::typegen::CommandSpec> {
            vec![$(
                super::typegen::CommandSpec {
                    name: stringify!($name),
                    doc: concat!($($doc, "\n",)*),
                    args: <$args as TS>::name(cfg),
                    ok: <$ok as TS>::name(cfg),
                    task: $task,
                }
            ),*]
        }
    };
}

ipc_commands! {
    /// Vault を開き、ファイル一覧と残っていた一時ファイルを返す。監視と索引の作成を始める
    open_vault: OpenVaultArgs => OpenVaultResult; "A1, A2"
    /// フォルダ選択のダイアログを出す。取り消したら null
    pick_vault_folder: () => Option<String>; "C1"
    /// ノートを読み込む
    read_note: PathArgs => NoteContent; "A2"
    /// ノートを原子的に保存する（競合の確認つき）
    save_note: SaveNoteArgs => SaveOutcome; "A2"
    /// 空のノートを作る（既にあれば失敗）。`.md` で終わらなければ `.md` を付ける。作ったパスを返す
    create_note: PathArgs => VaultPath; "A2"
    /// フォルダを作る（既にあれば失敗）
    create_folder: PathArgs => (); "A3"
    /// 名前変更・移動。必要ならリンクも書き換える
    rename_entry: RenameEntryArgs => RenameResult; "A3, A6"
    /// リンクの書き換えだけをやり直す（もう一度試す）
    update_links: UpdateLinksArgs => LinkUpdateReport; "A6"
    /// 名前変更・移動で影響を受けるリンクの件数と一覧
    preview_rename: PreviewRenameArgs => RenamePreview; "A5"
    /// ごみ箱へ送る
    trash_entry: PathArgs => TrashOutcome; "A3"
    /// 添付ファイルを保存する（同名があれば連番）。保存したパスを返す
    save_attachment: SaveAttachmentArgs => VaultPath; "C4"
    /// 添付ファイルを既定のアプリで開く（拡張子の許可リストつき）
    open_attachment: PathArgs => OpenAttachmentOutcome; "C4"
    /// エクスプローラーでファイルの場所を開く
    reveal_in_explorer: PathArgs => (); "C4"
    /// http・https の URL を既定のブラウザで開く
    open_external: OpenExternalArgs => (); "C4"
    /// Vault 全体の全文検索
    search: SearchArgs => SearchResult; "B3"
    /// タグと件数の一覧
    get_tags: () => Vec<TagEntry>; "B2"
    /// バックリンク（リンク元の一覧）
    get_backlinks: PathArgs => Vec<LinkSource>; "B2"
    /// リンク先を解決する
    resolve_link: ResolveLinkArgs => LinkResolution; "B2"
    /// 補完用のノート名の一覧
    list_note_names: () => Vec<NoteName>; "B2"
    /// 設定を読む。設定ファイルに問題があれば知らせも返す（最初の 1 回だけ）
    get_settings: () => SettingsLoad; "C1"
    /// 設定を保存し、保存した値を返す
    set_settings: SetSettingsArgs => Settings; "C1"
    /// 開いている Vault の状態を読む
    get_vault_state: () => VaultState; "C1"
    /// 開いている Vault の状態を保存する
    set_vault_state: SetVaultStateArgs => (); "C1"
    /// （ファイルモード）積まれた頼みと、今の Vault の中のファイルの一覧を受け取る
    take_file_window_requests: () => FileWindowRequests; "FM1"
    /// （ファイルモード）登録したファイルを読み込む
    read_file: FilePathArgs => FileContent; "FM1"
    /// （ファイルモード）登録したファイルを原子的に保存する（競合の確認つき）
    save_file: SaveFileArgs => SaveFileOutcome; "FM1"
    /// （ファイルモード）保存ダイアログで別名で保存・作り直す先を選び、登録して返す。取り消したら null
    pick_file_save_path: PickFileSavePathArgs => Option<FilePath>; "FM1"
    /// （ファイルモード）登録を消す（タブを閉じた・付け替えた）
    close_file: FilePathArgs => (); "FM1"
    /// （ファイルモード）画像をファイルと同じフォルダに保存する（同名があれば連番）。保存した名前を返す
    save_file_attachment: SaveFileAttachmentArgs => SavedFileAttachment; "FM1"
    /// （ファイルモード）Markdown リンクを解決して開く（ノートはタブ・Vault のウィンドウ、添付は既定のアプリ）
    open_file_link: FileLinkArgs => FileLinkOutcome; "FM1"
    /// （ファイルモード）画像の表示先を求める
    resolve_file_image: FileLinkArgs => FileImageResolution; "FM1"
    /// （ファイルモード）添付の場所をエクスプローラーで開く
    reveal_file_attachment: FileLinkArgs => (); "FM1"
    /// （ファイルモード）ファイルのフォルダを Vault として開くよう Vault のウィンドウに頼む
    open_file_folder_as_vault: FilePathArgs => (); "FM1"
    /// （ファイルモード）ファイルを Vault のウィンドウへ引き継ぐ（結果は handOverFinished の頼みで届く）
    hand_over_file_to_vault: FilePathArgs => HandOverStarted; "FM1"
    /// （ファイルモード）開くダイアログで選んだファイルを振り分けて開く
    pick_files_to_open: PickFromArgs => PickFilesOutcome; "FM1"
    /// （ファイルモード）保存ダイアログで選んだ場所に新しいファイルを作る
    create_new_file: PickFromArgs => CreateNewFileOutcome; "FM1"
    /// （ファイルモード）ファイルモードの状態を読む
    get_file_mode_state: () => FileModeState; "FM1"
    /// （ファイルモード）ファイルモードの状態を保存する
    set_file_mode_state: SetFileModeStateArgs => (); "FM1"
    /// （Vault のウィンドウ）積まれた頼みを受け取る
    take_vault_window_requests: () => Vec<VaultWindowRequest>; "FM1"
    /// （Vault のウィンドウ）頼みの結果を返す
    report_vault_window_request: ReportVaultWindowRequestArgs => (); "FM1"
    /// （Vault のウィンドウ）ノートをファイルモードのタブが持っていれば、そのタブを前面にして true
    focus_if_open_in_file_mode: FocusIfOpenArgs => bool; "FM1"
}

/// ファイルモードのウィンドウ（`file`）だけが呼べるコマンド（capability `file-mode.json`。設計書 6.2・12.6.8）
pub const FILE_WINDOW_COMMANDS: &[&str] = &[
    "take_file_window_requests",
    "read_file",
    "save_file",
    "pick_file_save_path",
    "close_file",
    "save_file_attachment",
    "open_file_link",
    "resolve_file_image",
    "reveal_file_attachment",
    "open_file_folder_as_vault",
    "hand_over_file_to_vault",
    "pick_files_to_open",
    "create_new_file",
    "get_file_mode_state",
    "set_file_mode_state",
];

/// 両方のウィンドウが呼べるコマンド
pub const SHARED_COMMANDS: &[&str] = &["open_external", "get_settings"];
