// このファイルは自動生成したもの。手で書き換えない。
// 生成元：src-tauri/src/ipc/（Rust の型が正）。更新：リポジトリ直下で `npm run gen:ipc`
// 説明：docs/contracts/ipc.md

// ───── 共通の型 ─────

/**
 * Vault の最上位からの相対パス。区切りは `/`、先頭に `/` を付けない（例：`仕事/会議.md`）。
 * 文字列は表示用の綴り（ファイルシステム上の大文字・小文字のまま）。
 * 比較・ハッシュ・順序は大文字・小文字を区別しない（Windows のファイルシステムに合わせる。設計書 11.3）。
 * 規則は「1 文字ずつ Unicode の小文字にしたもの（`char::to_lowercase`。前後の文字によらない）」を
 * キーにして比べる。画面側の `vaultPathKey`（src/lib/ipc/path.ts）と同じ規則。
 * Rust 側は受け取るたびに共通のパス検証（設計書 6.2）を通す。
 */
export type VaultPath = string;

/**
 * ファイルの指紋（設計書 8.1 の 4）。画面側は中身を解釈せず、受け取ったものをそのまま返す。
 * 比べるときは 3 つの値すべてが一致したら同じとみなす。
 */
export type Fingerprint = { 
/**
 * 更新日時（Windows の FILETIME、100 ナノ秒単位を 10 進の文字列にしたもの）。
 * JavaScript の数値では桁が足りないため文字列で持つ
 */
modified: string, 
/**
 * 大きさ（バイト）
 */
size: number, 
/**
 * 内容の SHA-256（小文字の 16 進 64 文字）
 */
sha256: string, };

/**
 * ファイル一覧の項目の種類
 */
export type EntryKind = "folder" | "note" | "file";

/**
 * ファイル一覧の 1 項目。走査・監視から除外するもの（設計書 13 章の補足）は含まない
 */
export type FileEntry = { path: VaultPath, kind: EntryKind, 
/**
 * 更新日時（FILETIME の 10 進の文字列。指紋の `modified` と同じ表し方）。分からない・0 なら null。
 * フォルダはいつも null（IPC 契約 1.7。設計書 12.5）
 */
modified: string | null, 
/**
 * 作成日時（同じ表し方）。分からない・0 なら null。フォルダはいつも null
 */
created: string | null, };

/**
 * 開いている Vault の情報
 */
export type VaultInfo = { 
/**
 * Vault のフォルダの絶対パス（表示と設定の保存に使う）
 */
root: string, 
/**
 * 表示名（フォルダ名）
 */
name: string, 
/**
 * Vault を開くたびに増える番号（アプリを起動している間だけ有効。1 から）。
 * `vault-changed`・`vault-rescan` にも同じ番号を付ける。画面は自分が開いた Vault の番号と一致する
 * イベントだけを当てはめ、違うもの（前の Vault のもの）は捨てる
 */
session: number, };

/**
 * 異常終了などで残った一時ファイル・バックアップの種類（設計書 8.3）
 */
export type LeftoverKind = "tmp" | "bak";

/**
 * 残っていた一時ファイル・バックアップ。Rust は削除せず、知らせるだけにする（設計書 8.3）
 */
export type LeftoverFile = { 
/**
 * 残っていたファイル自体のパス
 */
path: VaultPath, kind: LeftoverKind, 
/**
 * ファイル名から推定した元のノートのパス（推定できなければ null）
 */
original: VaultPath | null, };

/**
 * Vault を開いたときに、残ったバックアップから元の名前に戻したノート（設計書 8.3「置き換えの途中で強制終了した
 * 場合の復旧」。F1）
 */
export type RestoredNote = { 
/**
 * 元に戻したノートのパス
 */
path: VaultPath, 
/**
 * 元の名前に戻したバックアップ（戻す前のパス。もう無い）
 */
backup: VaultPath, };

/**
 * 改行コードごとの個数（設計書 8.1 の 3。ステータスバーの表示と、新しい改行の決定に使う）
 */
export type EolCounts = { crlf: number, lf: number, 
/**
 * 単独の CR。1 以上なら読み取り専用（`ReadOnlyReason::LoneCr`）
 */
loneCr: number, };

/**
 * 読み取り専用で開く理由（設計書 8.1 の 2、S3 の 2.3）
 */
export type ReadOnlyReason = "invalidUtf8" | "loneCr";

/**
 * 未保存の本文（検索・リンク更新に渡す。設計書 11.5）
 */
export type UnsavedNote = { path: VaultPath, 
/**
 * エディタの現在の本文（CodeMirror の文書。改行は LF に揃っていてよい。BOM は含めない）
 */
text: string, };

/**
 * タブで開いているノート（名前変更時の分担に使う。設計書 11.4 の 4）
 */
export type OpenNote = { path: VaultPath, 
/**
 * 未保存の内容があればエディタの現在の本文、なければ null（このとき Rust は索引の内容を使う）
 */
unsavedText: string | null, };

/**
 * ノートの中の 1 か所（リンク・一致した行など）。
 * 文字位置は使わず、行番号とその行の文字列で表す（設計書 7 章「位置の表し方」）
 */
export type LineRef = { 
/**
 * 1 始まりの行番号。改行は CRLF・LF・単独 CR をどれも 1 つと数える（CodeMirror と同じ）
 */
line: number, 
/**
 * その行の文字列（改行を含まない）
 */
lineText: string, };

/**
 * リンクの種類（解決規則が違う。設計書 11.3）
 */
export type LinkKind = "wiki" | "markdown";

// ───── エラー ─────

/**
 * パス検証（設計書 6.2）で拒否した理由
 */
export type PathViolation = "outsideVault" | "obsidianFolder" | "vaultRoot" | "containsObsidian" | "invalidName" | "unsyncableName" | "notOpenedFile";

/**
 * コマンドのエラー。`kind` で種類を見分ける
 */
export type IpcError = { "kind": "noVault" } | { "kind": "invalidPath", path: string, violation: PathViolation, } | { "kind": "notFound", path: VaultPath, } | { "kind": "alreadyExists", path: VaultPath, } | { "kind": "wrongKind", path: string, } | { "kind": "accessDenied", path: string, } | { "kind": "inUse", path: VaultPath, } | { "kind": "saveFailed", path: VaultPath, message: string, } | { "kind": "saveRecoveryFailed", path: VaultPath, leftovers: Array<VaultPath>, message: string, } | { "kind": "indexNotReady" } | { "kind": "rescanning" } | { "kind": "forbiddenUrl", url: string, } | { "kind": "invalidSettings", message: string, } | { "kind": "io", path: string | null, message: string, } | { "kind": "internal", message: string, };

// ───── コマンドの引数と戻り値 ─────

/**
 * `open_vault` の引数
 */
export type OpenVaultArgs = { 
/**
 * Vault のフォルダの絶対パス
 */
path: string, };

/**
 * `open_vault` の戻り値
 */
export type OpenVaultResult = { vault: VaultInfo, 
/**
 * ファイル一覧（フォルダを含む。順序は決めない。画面が並べる）
 */
entries: Array<FileEntry>, 
/**
 * 残っていた一時ファイル（`.tmp`）・バックアップ（`.bak.tmp`、前の版の `.bak`）（通常の走査とは別に探したもの。設計書 8.3）
 */
leftovers: Array<LeftoverFile>, 
/**
 * 索引が既にできているか。false なら後で `index-ready` が届く
 */
indexReady: boolean, 
/**
 * 置き換えの途中の強制終了で元の名前が無くなっていたため、残ったバックアップから元の名前に戻したノート
 * （設計書 8.3。F1 で追加。互換のため、無い応答も受け付け、TypeScript では省略可）
 */
restored?: Array<RestoredNote>, };

/**
 * パス 1 つだけを引数に取るコマンドの引数
 * （`read_note`・`create_note`・`create_folder`・`trash_entry`・`get_backlinks`・
 * `open_attachment`・`reveal_in_explorer`）
 */
export type PathArgs = { path: VaultPath, };

/**
 * `read_note` の戻り値（設計書 8.1）
 */
export type NoteContent = { path: VaultPath, 
/**
 * 本文。先頭の BOM（1 つだけ）は除き、改行コードは原文のまま（CRLF・LF・単独 CR が混ざりうる）。
 * BOM の判定は Rust が読み込み時に 1 回だけ行う。BOM の後にさらに U+FEFF があれば、それは本文の 1 文字として
 * `text` の先頭に残る。画面は S3 の `createOriginal(text, bom)` を使う。
 * `parseOriginal` に渡してはいけない（BOM を二度判定し、本文先頭の U+FEFF を 1 文字失う）
 */
text: string, 
/**
 * 先頭に UTF-8 の BOM があったか。Rust が読み込み時に 1 回だけ決める。画面は判定し直さず、保存時にそのまま返す
 */
bom: boolean, eol: EolCounts, fingerprint: Fingerprint, 
/**
 * 読み取り専用で開く理由。編集できるなら null
 */
readOnly: ReadOnlyReason | null, };

/**
 * `save_note` の引数（設計書 8.3・8.4）
 */
export type SaveNoteArgs = { path: VaultPath, 
/**
 * 書き込む本文。BOM を除き、改行コードはファイルに書くとおり（S3 の `applyChangesToOriginal` の結果）
 */
text: string, 
/**
 * 先頭に BOM を付けるか（読み込み時の値をそのまま渡す）
 */
bom: boolean, 
/**
 * 最後に読み込んだ（または保存した）ときの指紋。ディスク上の指紋と違えば保存しない。
 * null は「ファイルがまだ無いこと」を期待する（作り直し・別名で保存。あれば `conflict`）
 */
expected: Fingerprint | null, };

/**
 * `save_note` の結果（想定どおりの分岐。失敗は `IpcError`）
 */
export type SaveOutcome = { "status": "saved", fingerprint: Fingerprint, 
/**
 * 保存した後のファイルの実際の作成日時（`FileEntry` と同じ表し方。調べられなければ null。IPC 契約 1.7）
 */
created: string | null, } | { "status": "savedWithConflictCopy", fingerprint: Fingerprint, conflictCopy: VaultPath, 
/**
 * 保存した後のファイルの実際の作成日時（同上）
 */
created: string | null, } | { "status": "conflict", disk: Fingerprint, } | { "status": "missing" };

/**
 * `rename_entry` の引数（設計書 11.4）
 */
export type RenameEntryArgs = { from: VaultPath, to: VaultPath, 
/**
 * リンクも書き換えるか（F-07）
 */
updateLinks: boolean, 
/**
 * タブで開いているすべてのノート。Rust はこれらのファイルを書き換えず、
 * 書き換え内容を `openNoteEdits` で返す（画面がエディタの編集として当てはめる）
 */
openNotes: Array<OpenNote>, };

/**
 * 移動したノート 1 件（タブの付け替えに使う。設計書 11.4 の 3）
 *
 * タブの保存の基準（最後に読んだ／保存した指紋）は、次の規則で付け替える：
 * - タブの基準が `before` と同じ → 基準を `after` にする（移動で指紋が変わっても競合にしない）
 * - 違う（移動の前に外部で変更されていた、競合中）→ 基準は元のまま。次の保存は `conflict` になる
 *
 * `after` を無条件に基準にしてはいけない（外部の変更を上書きして失う）。画面は `fingerprintAfterMove` を使う
 */
export type MovedNote = { from: VaultPath, to: VaultPath, 
/**
 * 移動の直前のディスク上の指紋
 */
before: Fingerprint, 
/**
 * 移動の直後のディスク上の指紋
 */
after: Fingerprint, };

/**
 * `rename_entry` の戻り値
 */
export type RenameResult = { 
/**
 * 移動したノート。フォルダを移動した場合は配下のノートすべて
 */
moved: Array<MovedNote>, 
/**
 * リンクの書き換えの結果。`updateLinks` が false なら null
 */
linkUpdate: LinkUpdateReport | null, };

/**
 * `update_links` の引数（リンク書き換えの「もう一度試す」。設計書 11.4 の 5）
 */
export type UpdateLinksArgs = { 
/**
 * 移動前のパス
 */
from: VaultPath, 
/**
 * 移動後のパス（既に移動済み）
 */
to: VaultPath, 
/**
 * もう一度書き換えるノート（前回の `notUpdated` から選んだもの）
 */
notes: Array<VaultPath>, openNotes: Array<OpenNote>, };

/**
 * 開いているノートに画面が当てはめるリンクの書き換え（書き換えのある行ごとに 1 件。契約 ipc.md 3.5）
 */
export type LinkEdit = { 
/**
 * リンクがある行（`OpenNote` で渡した本文、無ければ索引の内容での行番号）
 */
at: LineRef, 
/**
 * 置き換える前の行全体（改行を除く）
 */
original: string, 
/**
 * 同じ行のリンクをすべて書き換えた後の行全体（改行を除く）
 */
replacement: string, };

/**
 * 開いているノート 1 件分の書き換え
 */
export type OpenNoteEdits = { 
/**
 * ノートのパス（移動したノート自身なら移動後のパス）
 */
path: VaultPath, edits: Array<LinkEdit>, };

/**
 * リンクを書き換えなかった理由
 */
export type LinkUpdateSkipReason = { "kind": "fingerprintMismatch" } | { "kind": "notFound" } | { "kind": "inUse" } | { "kind": "failed", message: string, };

/**
 * 書き換えなかったノート 1 件
 */
export type LinkUpdateIssue = { path: VaultPath, reason: LinkUpdateSkipReason, };

/**
 * リンクの書き換えで残した競合コピー 1 件（設計書 8.3 の 4。F1）
 */
export type LinkUpdateConflictCopy = { 
/**
 * 書き換えて保存したノート（移動後のパス。`rewritten` にも入る）
 */
path: VaultPath, 
/**
 * 置き換えの直前に外部で書き換えられていた内容を残した競合コピー
 */
copy: VaultPath, };

/**
 * リンクの一括書き換えの結果（それまでに書き換えたノートは戻さない。設計書 11.4 の 5）
 */
export type LinkUpdateReport = { 
/**
 * Rust が書き換えて保存した（開いていない）ノート
 */
rewritten: Array<VaultPath>, 
/**
 * 画面がエディタの編集として書き換えるノート（開いているノート）
 */
openNoteEdits: Array<OpenNoteEdits>, 
/**
 * 書き換えなかったノート（失敗・スキップ）
 */
notUpdated: Array<LinkUpdateIssue>, 
/**
 * 書き換えて保存したノートのうち、置き換えの直前に外部で書き換えられていたため、外部の内容を競合コピーに
 * 残したもの（`savedWithConflictCopy`。F1 で追加。互換のため、無い応答も受け付け、TypeScript では省略可）
 */
conflictCopies?: Array<LinkUpdateConflictCopy>, };

/**
 * `preview_rename` の引数
 */
export type PreviewRenameArgs = { from: VaultPath, to: VaultPath, };

/**
 * リンク元のノート 1 件と、その中のリンクの場所
 */
export type LinkSource = { path: VaultPath, links: Array<LineRef>, };

/**
 * `preview_rename` の戻り値（設計書 11.4 の 1）
 */
export type RenamePreview = { 
/**
 * 影響を受けるリンクの総数
 */
total: number, sources: Array<LinkSource>, 
/**
 * 件数が正確か。再走査中・索引の作成中は false（画面は「件数が不正確」と示す。A5）
 */
accurate: boolean, };

/**
 * ごみ箱へ送らなかった・送れなかった理由（S1 の判定方法）
 */
export type TrashBlockReason = { "kind": "volumeUnknown" } | { "kind": "recycleBinDisabled" } | { "kind": "tooLarge", size: number, limit: number, } | { "kind": "sizeUnknown", message: string, } | { "kind": "notRecyclable" } | { "kind": "cloudOnly", items: Array<VaultPath>, } | { "kind": "changedDuringCheck", path: VaultPath, } | { "kind": "inUse" } | { "kind": "failed", code: string, };

/**
 * `trash_entry` の結果（S1 の「全体の判定」に対応。設計書 8.6）
 */
export type TrashOutcome = { "status": "trashed" } | { "status": "partial", remaining: Array<VaultPath>, } | { "status": "notTrashed", reason: TrashBlockReason, } | { "status": "unknown", message: string, } | { "status": "permanentlyDeleted", deleted: Array<VaultPath>, remaining: Array<VaultPath>, };

/**
 * `save_attachment` のヘッダーで渡す情報（本体のバイト列は生のまま送る）
 */
export type SaveAttachmentArgs = { 
/**
 * 元のファイル名（貼り付けた画像なら画面が `Pasted image 20261115123456.png` の形で付ける）
 */
fileName: string, };

/**
 * `open_attachment` の結果（設計書 10 章）
 */
export type OpenAttachmentOutcome = { "status": "opened" } | { "status": "unsupportedType", extension: string, };

/**
 * `open_external` の引数
 */
export type OpenExternalArgs = { url: string, };

/**
 * `search` の引数（設計書 11.5）
 */
export type SearchArgs = { 
/**
 * 検索語。空白で区切った語をすべて含むノートを探す
 */
query: string, 
/**
 * 未保存の内容があるノートの本文。該当ノートは索引の内容の代わりにこれを検索する
 */
unsaved: Array<UnsavedNote>, 
/**
 * 返すノートの最大数（null なら Rust の既定値）
 */
maxNotes: number | null, };

/**
 * 一致した 1 行
 */
export type SearchLineMatch = { at: LineRef, 
/**
 * `lineText` の中で一致した部分の文字列（原文のまま。NFKC で比べたので検索語と字形が違うことがある）。
 * 画面はこの文字列を行の中から探し直して位置を決める
 */
matched: Array<string>, 
/**
 * 前の行（文脈の表示用。無ければ null）
 */
before: string | null, 
/**
 * 次の行
 */
after: string | null, };

/**
 * 一致したノート 1 件
 */
export type SearchNoteHit = { path: VaultPath, matches: Array<SearchLineMatch>, };

/**
 * `search` の戻り値
 */
export type SearchResult = { notes: Array<SearchNoteHit>, 
/**
 * `maxNotes` で打ち切ったか
 */
truncated: boolean, };

/**
 * タグ 1 つ（設計書 11.6）
 */
export type TagEntry = { 
/**
 * `#` を除いたタグ（階層は `/` 区切り。例：`仕事/会議`）。
 * 階層タグの親（`仕事`）も、それ自体を持つノートが無くても 1 件として含める
 */
tag: string, 
/**
 * そのタグ、またはその子孫のタグを持つノートの数（同じノートは 1 件と数える）
 */
count: number, 
/**
 * そのタグ、またはその子孫のタグを持つノート（`count` 件）
 */
notes: Array<VaultPath>, };

/**
 * `resolve_link` の引数（設計書 11.3）
 */
export type ResolveLinkArgs = { 
/**
 * リンク先の文字列（表示名を除く。`#見出し` は含めてよい。Markdown リンクは URL エンコードのままでよい）
 */
target: string, kind: LinkKind, 
/**
 * リンク元のノート
 */
source: VaultPath, };

/**
 * `resolve_link` の戻り値
 */
export type LinkResolution = { 
/**
 * 一致したパス。1 件ならそれを開き、複数なら選ばせる
 */
candidates: Array<VaultPath>, 
/**
 * `#` 以降の見出し（無ければ null）
 */
heading: string | null, 
/**
 * 0 件のとき、クリックで作成する場所（L-04、L-08）。1 件以上なら null。
 * リンクがエンコードされた区切り（`%2F`・`%5C`）を含む場合と、求めたパスが共通のパス検証
 * （Vault の外・`.obsidian`・禁止文字）を通らない場合は、候補も作成先も無い
 */
createPath: VaultPath | null, };

/**
 * 補完用のノート名（L-03）
 */
export type NoteName = { 
/**
 * 拡張子を除いたファイル名
 */
name: string, path: VaultPath, };

/**
 * ペインの配置（U-04）
 */
export type Layout = { leftWidth: number, rightWidth: number, leftOpen: boolean, rightOpen: boolean, };

/**
 * `%APPDATA%\earlymd\settings.json` の内容（設計書 5 章）
 */
export type Settings = { version: number, 
/**
 * 最後に開いた Vault の絶対パス
 */
lastVault: string | null, 
/**
 * 添付の保存先（Vault からの相対パス。パス検証を通す）
 */
attachmentFolder: string, autosaveDelayMs: number, layout: Layout, };

/**
 * 設定ファイルの問題の種類（設計書 5 章。読めなかった分は既定値で起動する）
 */
export type ConfigProblem = "broken" | "unreadable" | "unsupportedVersion" | "invalidFields";

/**
 * 設定ファイルを読んだときの問題の知らせ（画面が通知を出す）
 */
export type ConfigNotice = { 
/**
 * 問題のあったファイルの絶対パス
 */
file: string, problem: ConfigProblem, 
/**
 * 元のファイルを残した別名の絶対パス。残せなかったら null（そのときは元のファイルを上書きしない）
 */
keptAs: string | null, 
/**
 * 既定値に戻した項目の名前（`invalidFields` のとき。JSON の名前）
 */
resetFields: Array<string>, 
/**
 * 詳細（ログ・表示用）
 */
detail: string, };

/**
 * `get_settings` の戻り値
 */
export type SettingsLoad = { settings: Settings, 
/**
 * 設定ファイルを読んだときの問題。アプリを起動してから最初の `get_settings` だけが返す（2 回目以降は空）
 */
notices: Array<ConfigNotice>, };

/**
 * `set_settings` の引数
 */
export type SetSettingsArgs = { settings: Settings, };

/**
 * ファイルツリーの並び順（設計書 12.5）。読むときは、知らない値（新しい版のアプリが書いたものなど）を既定値にする
 */
export type FileSortOrder = "nameAsc" | "nameDesc" | "modifiedDesc" | "modifiedAsc" | "createdDesc" | "createdAsc";

/**
 * タグのペインの並び順（設計書 12.9）。読むときは、知らない値（新しい版のアプリが書いたものなど）を既定値にする
 */
export type TagSortOrder = "nameAsc" | "nameDesc" | "countDesc" | "countAsc";

/**
 * Vault ごとの状態（`vaults\<ハッシュ>\state.json`。設計書 5 章）
 */
export type VaultState = { version: number, 
/**
 * 開いていたタブ（左から順に）
 */
openTabs: Array<VaultPath>, activeTab: VaultPath | null, 
/**
 * 開いていたフォルダ
 */
expandedFolders: Array<VaultPath>, 
/**
 * ファイルツリーの並び順（IPC 契約 1.7。設計書 12.5）。無い・知らない値は `nameAsc` として受け付ける
 */
fileSortOrder: FileSortOrder, 
/**
 * タグのペインの並び順（IPC 契約 1.9。設計書 12.9）。無い・知らない値は `nameAsc` として受け付ける
 */
tagSortOrder: TagSortOrder, };

/**
 * `set_vault_state` の引数
 */
export type SetVaultStateArgs = { state: VaultState, };

// ───── ファイルモード（1.8） ─────

/**
 * ファイルモードのファイルの絶対パス（表示用。`\\?\` を付けない。UNC は `\\サーバー\共有\…`）。
 * 比べるときは `VaultPath` と同じキー（1 文字ずつ小文字にしたもの）を使う
 */
export type FilePath = string;

/**
 * パス 1 つだけを引数に取るファイルモードのコマンドの引数
 */
export type FilePathArgs = { path: FilePath, };

/**
 * `read_file` の戻り値（`NoteContent` と同じ欄に、そのファイルの残った一時ファイル・バックアップを足したもの）
 */
export type FileContent = { path: FilePath, 
/**
 * 本文（`NoteContent.text` と同じ規則）
 */
text: string, bom: boolean, eol: EolCounts, fingerprint: Fingerprint, readOnly: ReadOnlyReason | null, 
/**
 * 同じフォルダの直下に残っていた、このファイルの一時ファイル・バックアップ（`path` はファイル名）
 */
leftovers: Array<LeftoverFile>, 
/**
 * 開く前に元の名前が無かったため、バックアップから元の名前に戻した（戻したバックアップのファイル名。設計書 12.6.4）
 */
restoredFrom: string | null, };

/**
 * `save_file` の引数（`SaveNoteArgs` と同じ規則）
 */
export type SaveFileArgs = { path: FilePath, text: string, bom: boolean, expected: Fingerprint | null, };

/**
 * `save_file` の結果（`SaveOutcome` と同じ形。パスは `FilePath`）
 */
export type SaveFileOutcome = { "status": "saved", fingerprint: Fingerprint, created: string | null, } | { "status": "savedWithConflictCopy", fingerprint: Fingerprint, conflictCopy: FilePath, created: string | null, } | { "status": "conflict", disk: Fingerprint, } | { "status": "missing" };

/**
 * `pick_file_save_path` の引数
 */
export type PickFileSavePathArgs = { 
/**
 * 元のファイル（ダイアログの最初のフォルダ）
 */
from: FilePath, 
/**
 * 既定の名前
 */
suggestedName: string, };

/**
 * `pick_files_to_open`・`create_new_file` の引数
 */
export type PickFromArgs = { 
/**
 * 前面のタブのファイル（ダイアログの最初のフォルダ）。無ければ null
 */
from: FilePath | null, };

/**
 * 開けなかった理由（設計書 12.6.2）
 */
export type OpenProblemReason = "invalidPath" | "notFound" | "notMarkdown" | "obsidianFolder" | "isFolder" | "unreadable" | "backupNotRestored";

/**
 * 開けなかったパスと理由
 */
export type OpenProblem = { path: string, reason: OpenProblemReason, };

/**
 * `pick_files_to_open` の結果
 */
export type PickFilesOutcome = { "status": "cancelled" } | { "status": "done", problems: Array<OpenProblem>, };

/**
 * `create_new_file` の結果（設計書 12.6.13）
 */
export type CreateNewFileOutcome = { "status": "cancelled" } | { "status": "alreadyOpen" } | { "status": "openedInFileMode", path: FilePath, } | { "status": "delegatedToVault" };

/**
 * `save_file_attachment` のヘッダーで渡す情報（本体のバイト列は生のまま送る）
 */
export type SaveFileAttachmentArgs = { 
/**
 * 貼り付け・ドロップ先のファイル（保存先はその親フォルダ）
 */
from: FilePath, 
/**
 * 元のファイル名
 */
fileName: string, };

/**
 * `save_file_attachment` の戻り値
 */
export type SavedFileAttachment = { 
/**
 * 保存したファイル名（リンク元と同じフォルダ）
 */
name: string, };

/**
 * `open_file_link`・`resolve_file_image`・`reveal_file_attachment` の引数
 */
export type FileLinkArgs = { 
/**
 * リンク元のファイル
 */
from: FilePath, 
/**
 * リンク先の文字列（Markdown リンクの宛先。URL エンコードのままでよい。`#見出し` を含めてよい）
 */
target: string, };

/**
 * リンクを開かなかった理由
 */
export type LinkUnsupportedReason = "absolute" | "obsidianFolder" | "reparsePoint" | "outside" | "wrongKind";

/**
 * `open_file_link` の結果（設計書 12.6.5・12.6.14）
 */
export type FileLinkOutcome = { "status": "openedInFileMode", path: FilePath, heading: string | null, } | { "status": "openedInVault" } | { "status": "notFound" } | { "status": "unsupported", reason: LinkUnsupportedReason, } | { "status": "attachmentOpened" } | { "status": "attachmentUnsupportedType", extension: string, };

/**
 * `resolve_file_image` の結果
 */
export type FileImageResolution = { "status": "found", path: FilePath, } | { "status": "outside" } | { "status": "notFound" };

/**
 * Vault のウィンドウへの頼みの結果（`report_vault_window_request`）
 */
export type WindowRequestOutcome = "opened" | "cancelled" | "failed" | "stale";

/**
 * ファイルモードのウィンドウへの頼み（設計書 12.6.2）
 */
export type FileWindowRequest = { "kind": "openTab", path: FilePath, 
/**
 * タブに出す名前（ファイル名）
 */
name: string, 
/**
 * `#` 以降の見出し（無ければ null）
 */
heading: string | null, } | { "kind": "startHandOver", path: FilePath, } | { "kind": "handOverFinished", id: number, path: FilePath, outcome: WindowRequestOutcome, };

/**
 * `take_file_window_requests` の戻り値
 */
export type FileWindowRequests = { 
/**
 * ファイルモードのウィンドウの番号（作るたびに 1 から増える）
 */
session: number, requests: Array<FileWindowRequest>, 
/**
 * 登録したファイルのうち、今の Vault の中のノート
 */
inVault: Array<FilePath>, };

/**
 * Vault のウィンドウへの頼み（設計書 12.6.2）
 */
export type VaultWindowRequest = { "kind": "openNote", id: number, session: number, path: VaultPath, heading: string | null, 
/**
 * ファイルモードからの引き継ぎ（持ち主の確かめを通す）
 */
handOver: boolean, } | { "kind": "openVault", id: number, path: string, } | { "kind": "createNote", id: number, session: number, path: VaultPath, };

/**
 * `report_vault_window_request` の引数
 */
export type ReportVaultWindowRequestArgs = { id: number, outcome: WindowRequestOutcome, };

/**
 * `hand_over_file_to_vault` の戻り値
 */
export type HandOverStarted = { id: number, };

/**
 * `focus_if_open_in_file_mode` の引数
 */
export type FocusIfOpenArgs = { path: VaultPath, 
/**
 * true なら、ファイルモードのタブを前面にしてウィンドウを前面に出す（タブの復元では false）
 */
focus: boolean, };

/**
 * ファイルモードの右ペインの配置
 */
export type FileModeLayout = { rightWidth: number, rightOpen: boolean, };

/**
 * `%APPDATA%\earlymd\file-mode.json` の内容（設計書 12.6.9）
 */
export type FileModeState = { version: number, layout: FileModeLayout, };

/**
 * `set_file_mode_state` の引数
 */
export type SetFileModeStateArgs = { state: FileModeState, };

// ───── イベントの内容 ─────

/**
 * 変更を起こしたもの
 */
export type ChangeOrigin = "app" | "external";

/**
 * 変更 1 件
 */
export type VaultChange = { "type": "created", path: VaultPath, kind: EntryKind, origin: ChangeOrigin, 
/**
 * 更新日時（`FileEntry` と同じ表し方。フォルダ・調べられなければ null。IPC 契約 1.7）
 */
modified: string | null, 
/**
 * 作成日時（同上）
 */
created: string | null, } | { "type": "modified", path: VaultPath, fingerprint: Fingerprint, origin: ChangeOrigin, 
/**
 * 作成日時（`FileEntry` と同じ表し方。調べられなければ null。IPC 契約 1.7）。
 * 作成日時だけが変わったときは、同じ指紋で届くことがある
 */
created: string | null, } | { "type": "removed", path: VaultPath, kind: EntryKind, origin: ChangeOrigin, } | { "type": "renamed", from: VaultPath, to: VaultPath, kind: EntryKind, origin: ChangeOrigin, };

/**
 * `vault-changed` の内容。監視の通知は 200 ミリ秒まとめて 1 回で送る（設計書 8.5）
 */
export type VaultChangedPayload = { 
/**
 * 変更が起きた Vault の番号（`VaultInfo.session`）
 */
session: number, 
/**
 * 監視の処理役が処理した順。ディスクで起きた順とは限らない（設計書 8.5.1）。コマンドによる変更は、
 * コマンドが知らせた順に並ぶ
 */
changes: Array<VaultChange>, };

/**
 * `index-ready` の内容
 */
export type IndexReadyPayload = { 
/**
 * 索引を作った Vault の番号（`VaultInfo.session`）。画面は開いている Vault の番号と一致するものだけを当てはめる
 */
session: number, 
/**
 * 索引に入れたノートの数
 */
noteCount: number, };

/**
 * 再走査の理由
 */
export type RescanReason = { "kind": "overflow" } | { "kind": "watcherError", message: string, };

/**
 * `vault-rescan` の内容（設計書 8.5）
 */
export type VaultRescanPayload = { "phase": "started", 
/**
 * 再走査している Vault の番号（`VaultInfo.session`）
 */
session: number, reason: RescanReason, } | { "phase": "finished", 
/**
 * 再走査した Vault の番号（`VaultInfo.session`）
 */
session: number, entries: Array<FileEntry>, };

/**
 * `window-requests` の内容（中身なし。画面は頼みの列を受け取りに行く）
 */
export type WindowRequestsPayload = Record<symbol, never>;

/**
 * ファイルモードで開いたファイルの変更 1 件（設計書 12.6.7）
 */
export type FileChange = { "type": "modified", path: FilePath, fingerprint: Fingerprint, } | { "type": "removed", path: FilePath, };

/**
 * `file-changed` の内容
 */
export type FileChangedPayload = { 
/**
 * ファイルモードのウィンドウの番号（`take_file_window_requests` の `session`）
 */
session: number, changes: Array<FileChange>, };

/**
 * `file-vault-membership` の内容（合図だけ。画面は `take_file_window_requests` で一覧を受け取り直す）
 */
export type FileVaultMembershipPayload = { session: number, };

// ───── コマンドの一覧 ─────

/** 画面から呼べるコマンドの名前（Rust の `ipc::COMMANDS` と同じ順） */
export const COMMAND_NAMES = [
  "open_vault",
  "pick_vault_folder",
  "read_note",
  "save_note",
  "create_note",
  "create_folder",
  "rename_entry",
  "update_links",
  "preview_rename",
  "trash_entry",
  "save_attachment",
  "open_attachment",
  "reveal_in_explorer",
  "open_external",
  "search",
  "get_tags",
  "get_backlinks",
  "resolve_link",
  "list_note_names",
  "get_settings",
  "set_settings",
  "get_vault_state",
  "set_vault_state",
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
  "take_vault_window_requests",
  "report_vault_window_request",
  "focus_if_open_in_file_mode",
] as const;

export type CommandName = (typeof COMMAND_NAMES)[number];

/** コマンドごとの引数（`args`。無ければ null）と戻り値（`result`） */
export interface CommandSignatures {
  /**
   * Vault を開き、ファイル一覧と残っていた一時ファイルを返す。監視と索引の作成を始める
   * 実装：A1, A2
   */
  open_vault: { args: OpenVaultArgs; result: OpenVaultResult };
  /**
   * フォルダ選択のダイアログを出す。取り消したら null
   * 実装：C1
   */
  pick_vault_folder: { args: null; result: string | null };
  /**
   * ノートを読み込む
   * 実装：A2
   */
  read_note: { args: PathArgs; result: NoteContent };
  /**
   * ノートを原子的に保存する（競合の確認つき）
   * 実装：A2
   */
  save_note: { args: SaveNoteArgs; result: SaveOutcome };
  /**
   * 空のノートを作る（既にあれば失敗）。`.md` で終わらなければ `.md` を付ける。作ったパスを返す
   * 実装：A2
   */
  create_note: { args: PathArgs; result: VaultPath };
  /**
   * フォルダを作る（既にあれば失敗）
   * 実装：A3
   */
  create_folder: { args: PathArgs; result: null };
  /**
   * 名前変更・移動。必要ならリンクも書き換える
   * 実装：A3, A6
   */
  rename_entry: { args: RenameEntryArgs; result: RenameResult };
  /**
   * リンクの書き換えだけをやり直す（もう一度試す）
   * 実装：A6
   */
  update_links: { args: UpdateLinksArgs; result: LinkUpdateReport };
  /**
   * 名前変更・移動で影響を受けるリンクの件数と一覧
   * 実装：A5
   */
  preview_rename: { args: PreviewRenameArgs; result: RenamePreview };
  /**
   * ごみ箱へ送る
   * 実装：A3
   */
  trash_entry: { args: PathArgs; result: TrashOutcome };
  /**
   * 添付ファイルを保存する（同名があれば連番）。保存したパスを返す
   * 実装：C4
   */
  save_attachment: { args: SaveAttachmentArgs; result: VaultPath };
  /**
   * 添付ファイルを既定のアプリで開く（拡張子の許可リストつき）
   * 実装：C4
   */
  open_attachment: { args: PathArgs; result: OpenAttachmentOutcome };
  /**
   * エクスプローラーでファイルの場所を開く
   * 実装：C4
   */
  reveal_in_explorer: { args: PathArgs; result: null };
  /**
   * http・https の URL を既定のブラウザで開く
   * 実装：C4
   */
  open_external: { args: OpenExternalArgs; result: null };
  /**
   * Vault 全体の全文検索
   * 実装：B3
   */
  search: { args: SearchArgs; result: SearchResult };
  /**
   * タグと件数の一覧
   * 実装：B2
   */
  get_tags: { args: null; result: Array<TagEntry> };
  /**
   * バックリンク（リンク元の一覧）
   * 実装：B2
   */
  get_backlinks: { args: PathArgs; result: Array<LinkSource> };
  /**
   * リンク先を解決する
   * 実装：B2
   */
  resolve_link: { args: ResolveLinkArgs; result: LinkResolution };
  /**
   * 補完用のノート名の一覧
   * 実装：B2
   */
  list_note_names: { args: null; result: Array<NoteName> };
  /**
   * 設定を読む。設定ファイルに問題があれば知らせも返す（最初の 1 回だけ）
   * 実装：C1
   */
  get_settings: { args: null; result: SettingsLoad };
  /**
   * 設定を保存し、保存した値を返す
   * 実装：C1
   */
  set_settings: { args: SetSettingsArgs; result: Settings };
  /**
   * 開いている Vault の状態を読む
   * 実装：C1
   */
  get_vault_state: { args: null; result: VaultState };
  /**
   * 開いている Vault の状態を保存する
   * 実装：C1
   */
  set_vault_state: { args: SetVaultStateArgs; result: null };
  /**
   * （ファイルモード）積まれた頼みと、今の Vault の中のファイルの一覧を受け取る
   * 実装：FM1
   */
  take_file_window_requests: { args: null; result: FileWindowRequests };
  /**
   * （ファイルモード）登録したファイルを読み込む
   * 実装：FM1
   */
  read_file: { args: FilePathArgs; result: FileContent };
  /**
   * （ファイルモード）登録したファイルを原子的に保存する（競合の確認つき）
   * 実装：FM1
   */
  save_file: { args: SaveFileArgs; result: SaveFileOutcome };
  /**
   * （ファイルモード）保存ダイアログで別名で保存・作り直す先を選び、登録して返す。取り消したら null
   * 実装：FM1
   */
  pick_file_save_path: { args: PickFileSavePathArgs; result: FilePath | null };
  /**
   * （ファイルモード）登録を消す（タブを閉じた・付け替えた）
   * 実装：FM1
   */
  close_file: { args: FilePathArgs; result: null };
  /**
   * （ファイルモード）画像をファイルと同じフォルダに保存する（同名があれば連番）。保存した名前を返す
   * 実装：FM1
   */
  save_file_attachment: { args: SaveFileAttachmentArgs; result: SavedFileAttachment };
  /**
   * （ファイルモード）Markdown リンクを解決して開く（ノートはタブ・Vault のウィンドウ、添付は既定のアプリ）
   * 実装：FM1
   */
  open_file_link: { args: FileLinkArgs; result: FileLinkOutcome };
  /**
   * （ファイルモード）画像の表示先を求める
   * 実装：FM1
   */
  resolve_file_image: { args: FileLinkArgs; result: FileImageResolution };
  /**
   * （ファイルモード）添付の場所をエクスプローラーで開く
   * 実装：FM1
   */
  reveal_file_attachment: { args: FileLinkArgs; result: null };
  /**
   * （ファイルモード）ファイルのフォルダを Vault として開くよう Vault のウィンドウに頼む
   * 実装：FM1
   */
  open_file_folder_as_vault: { args: FilePathArgs; result: null };
  /**
   * （ファイルモード）ファイルを Vault のウィンドウへ引き継ぐ（結果は handOverFinished の頼みで届く）
   * 実装：FM1
   */
  hand_over_file_to_vault: { args: FilePathArgs; result: HandOverStarted };
  /**
   * （ファイルモード）開くダイアログで選んだファイルを振り分けて開く
   * 実装：FM1
   */
  pick_files_to_open: { args: PickFromArgs; result: PickFilesOutcome };
  /**
   * （ファイルモード）保存ダイアログで選んだ場所に新しいファイルを作る
   * 実装：FM1
   */
  create_new_file: { args: PickFromArgs; result: CreateNewFileOutcome };
  /**
   * （ファイルモード）ファイルモードの状態を読む
   * 実装：FM1
   */
  get_file_mode_state: { args: null; result: FileModeState };
  /**
   * （ファイルモード）ファイルモードの状態を保存する
   * 実装：FM1
   */
  set_file_mode_state: { args: SetFileModeStateArgs; result: null };
  /**
   * （Vault のウィンドウ）積まれた頼みを受け取る
   * 実装：FM1
   */
  take_vault_window_requests: { args: null; result: Array<VaultWindowRequest> };
  /**
   * （Vault のウィンドウ）頼みの結果を返す
   * 実装：FM1
   */
  report_vault_window_request: { args: ReportVaultWindowRequestArgs; result: null };
  /**
   * （Vault のウィンドウ）ノートをファイルモードのタブが持っていれば、そのタブを前面にして true
   * 実装：FM1
   */
  focus_if_open_in_file_mode: { args: FocusIfOpenArgs; result: boolean };
}

// ───── イベントの一覧 ─────

/** Rust から画面へのイベントの名前（Rust の `ipc::EVENTS` と同じ順） */
export const EVENT_NAMES = [
  "vault-changed",
  "index-ready",
  "vault-rescan",
  "window-requests",
  "file-changed",
  "file-vault-membership",
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

/** イベントごとの内容の型 */
export interface EventPayloads {
  "vault-changed": VaultChangedPayload;
  "index-ready": IndexReadyPayload;
  "vault-rescan": VaultRescanPayload;
  "window-requests": WindowRequestsPayload;
  "file-changed": FileChangedPayload;
  "file-vault-membership": FileVaultMembershipPayload;
}
