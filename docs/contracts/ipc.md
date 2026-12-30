# IPC 契約：画面（TypeScript）とネイティブ（Rust）

- タスク：T02（実装計画 3.1）／設計書 7 章・8 章・10 章・11 章
- 版：1.9（2026-12-11、TS2。S-06、タグのペインの並び順。設計書 12.9。互換を壊さない追加）：`VaultState` に `tagSortOrder`（`TagSortOrder`：`nameAsc`・`nameDesc`・`countDesc`・`countAsc`）を足した。生成する TS の型では必須（画面がいつも送る）とし、モックも合わせて直す。Rust は `tagSortOrder` の無い・知らない値の `state.json` と `set_vault_state` の引数を `nameAsc` として受け付ける（前の版の状態ファイルのため。`fileSortOrder` と同じ）。状態の形式の版（`version: 1`）は変えない。`get_tags` は変えない（並べるのは画面）。1.8（2026-12-01、FM1。FM-01〜FM-11、ファイルモード。設計書 12.6。互換を壊さない追加）：ファイルモードのウィンドウ（`file`）のコマンド 15 個（`read_file`・`save_file`・`open_file_link` など）と、Vault のウィンドウ（`main`）のコマンド 3 個（`take_vault_window_requests`・`report_vault_window_request`・`focus_if_open_in_file_mode`）、イベント 3 個（`window-requests`・`file-changed`・`file-vault-membership`）、型 `FilePath` などを足した。`PathViolation` に `notOpenedFile` を足した。ファイルモードのコマンドは `file` だけ、Vault のコマンドは `main` だけが呼べる（capability。`open_external`・`get_settings` は両方）。Vault のイベントは `main` にだけ送ることにした（`emit_to`。画面も自分のウィンドウあてに受け取る）。既存のコマンド・イベントの形は変えていない。1.7（2026-12-01、TS1。F-12、ファイルツリーの並び順。設計書 12.5。互換を壊さない追加）：`FileEntry` に `modified`・`created`（FILETIME の 10 進の文字列か null。フォルダはいつも null）を足した（`open_vault`・`vault-rescan` の一覧）。`vault-changed` の `created` にも同じ 2 つを、`modified` と `save_note` の `saved`・`savedWithConflictCopy` に `created`（作成日時）を足した。ファイルへのシンボリックリンクの日時はリンク先の実体のもの。`VaultState` に `fileSortOrder`（`FileSortOrder`：`nameAsc`・`nameDesc`・`modifiedDesc`・`modifiedAsc`・`createdDesc`・`createdAsc`）を足した。生成する TS の型では、足した項目はどれも必須（Rust がいつも送る。`fileSortOrder` は画面がいつも送る）とし、モックも合わせて直す。Rust は `fileSortOrder` の無い・知らない値の `state.json` と `set_vault_state` の引数を `nameAsc` として受け付ける（前の版の状態ファイルのため）。状態の形式の版（`version: 1`）は変えない。1.6（2026-11-25、O1。OneDrive 上の Vault への対応）：バックアップの名前を `.<名前>.<乱数>.bak.tmp` にした（前の版の `.bak` も `leftovers`・`restored` で引き続き受け付ける。3.6）。`TrashBlockReason` に `cloudOnly`（`items`：クラウドにだけあるファイル）と `changedDuringCheck`（`path`：確かめている間に変わった項目）を加えた（`trash_entry`）。`PathViolation` に `unsyncableName`（空白・`~$` で始まる新しい名前）を加え、作成・名前変更・別名で保存で拒むことにした。`save_attachment` は元の名前の先頭の空白・`~$` を取り除いて保存する。1.6 の O1 の後半の分（2026-11-26。型は変えていない）：`unsyncableName` の対象に、OneDrive・SharePoint で使えない名前（`.lock`・`desktop.ini`・`_vti_` を含む名前など。設計書 6.4 の表）を加え、正規化した後の作成先の名前で調べることにした。添付の名前がそれに当たれば `save_attachment` は `invalidPath`（`unsyncableName`）を返す。新しい形のバックアップ（`.bak.tmp`）として扱うのは、乱数が 16 桁の小文字の 16 進数のときだけにした（3.6）。`changedDuringCheck` は実体の ID（ボリュームとファイル ID）の違いでも返す。1.6 の O2 の分（2026-11-25）：監視の写しにノートを入れるとき（`open_vault` の時点と、開いた後に見つけたとき）に内容（SHA-256）を読まないことにした（3.2・6 章 `vault-changed`。型は変えていない）。開いた直後（索引の作成が終わるまで）は、内容の変わっていないノートにも `external` の `modified` が届くことがある。`save_note` の競合の判定と `read_note` が返す指紋は変えていない。1.5（2026-11-18、F1 の申し送り。互換を壊さない追加）：`LinkUpdateReport.conflictCopies`、`OpenVaultResult.restored` を加えた（Rust は無い応答も受け付け、TypeScript では省略可）。閉じている孤立した CR のノートを一括書き換えしないことにした（型は変えていない）。1.4（2026-11-17、A6 の申し送り。`openNoteEdits` を行全体の編集に、`update_links` のパスの表し方、`LinkUpdateReport` のパス、競合コピーの扱いを明記）。1.4 の補足：`save_attachment` の採番で、候補に `.md` を付けた名前のファイルも重なりとして扱い、`.md` で終わらない保存名を 252 単位以内にすることにした（型は変えていない）。1.3（2026-11-17、B3 の申し送り。`search` の並び順・既定の上限・区切りの文字・`unsaved` のパス検証を明記。互換を壊さない）。1.2（2026-11-17。1.0 は M1 で確定した。以降の変更は 1 章「型を変えるとき」の手続きで行う）。1.1：`VaultInfo.session`（Vault を開くたびに増える番号）を加え、`vault-changed`・`vault-rescan` に同じ番号を付けた。1.2：`resolve_link` の拡張子の規則を「`.md` で終わらなければ `.md` を付けて探し、無ければそのままの名前」に変えた。タグの大文字・小文字を区別しないことにした。`index-ready` に Vault の番号 `session` を付けた。`resolve_link` に画面が前後の空白を除いて渡すことを書いた。1.2 の補足：見出しだけのリンクもリンク元をパス検証する、バックリンクに同じノートの中を指すリンクを数えないことを明記した（型は変えていない）

## 1. どこに何があるか

| 物 | 場所 | 備考 |
|---|---|---|
| 型の正（Rust） | `src-tauri/src/ipc/`（`types.rs`・`commands.rs`・`events.rs`・`error.rs`） | コマンド名の一覧 `ipc::COMMANDS`、イベント名の一覧 `ipc::EVENTS` |
| TypeScript の型（生成物） | `src/lib/ipc/generated/contract.ts` | Rust から [ts-rs](https://github.com/Aleph-Alpha/ts-rs)（MIT、開発用の依存のみ）で生成。手で書き換えない |
| 型付きの呼び出し | `src/lib/ipc/ipc.ts` | 画面のコードはこれだけを使う。実物とモックを切り替えられる |
| 実物への送り出し | `src/lib/ipc/tauriBackend.ts` | `@tauri-apps/api` の `invoke`・`listen` |
| モック | `src/lib/ipc/mock/` | メモリ上の仮の Vault。イベントも起こせる |

### 型を変えるとき

1. `src-tauri/src/ipc/` の Rust の型を直す。
2. リポジトリ直下で `npm run gen:ipc` を実行して `contract.ts` を作り直す。
3. モック（`src/lib/ipc/mock/`）と本書を同時に直し、関係するレーンに知らせる（実装計画 8 章 M1）。

生成物が古いままだと Rust のテスト `ipc::typegen::generated_ts_is_up_to_date` が失敗する（`npm run verify` で走る）。本書に全コマンド・全イベントの節があることも `contract_doc_covers_all_commands_and_events` で確かめている。

## 2. 呼び出しの形

- 引数のあるコマンド：`invoke("<名前>", { args: <引数の型> })`。Rust の実装は `args: XxxArgs` を 1 つ受け取る（`#[tauri::command] fn read_note(args: PathArgs, …) -> Result<NoteContent, IpcError>`）。
- 引数の無いコマンド：`invoke("<名前>")`。
- 戻り値は `Result<戻り値, IpcError>`。`Err` は画面に `IpcError` の形の値で届き、ラッパーは `IpcCallError`（`detail` が `IpcError`）を投げる。
- **想定どおりの分岐はエラーにしない。** 競合・ファイルが無い・ごみ箱へ送れない・開けない形式は、戻り値の中の `status` で返す。エラーは「コマンドが目的を果たせなかった」ときだけ。
- JSON の名前：構造体のフィールドは camelCase、列挙型の値は camelCase の文字列。データを持つ列挙型は、種類を表す欄（`kind`・`status`・`type`・`phase`）を持つオブジェクト。
- Tauri 自体のエラー（権限で拒否された、コマンドが無い）は文字列で届くので、ラッパーは `internal` にまとめる。

例外：**`save_attachment`** はバイト列を JSON にせず生のまま送る。`invoke("save_attachment", bytes /* Uint8Array */, { headers: { "x-ew-file-name": encodeURIComponent(fileName) } })`。Rust 側は `tauri::ipc::Request` から本体とヘッダーを取り出す（C4）。

画面からは `ipc.readNote(path)` のように型付きのラッパーを使う（`src/lib/ipc/ipc.ts`）。

```ts
import { initIpc, ipc } from "./lib/ipc/ipc";

await initIpc();            // Tauri の中なら実物、外（ブラウザ・テスト）なら見本の Vault のモック
const note = await ipc.readNote("仕事/会議.md");
const r = await ipc.saveNote({ path: note.path, text, bom: note.bom, expected: note.fingerprint });
if (r.status === "conflict") { /* 8.4 */ }
```

## 3. 共通の決まり

### 3.1 パス

- `VaultPath`：Vault の最上位からの相対パス。区切りは `/`、先頭に `/` を付けない（`仕事/会議.md`）。
- 大文字・小文字は区別せずに比べる。文字列は表示用の綴り（ファイルシステム上の綴り）のまま持ち、比べるときだけキーにする。キーは **1 文字ずつ Unicode の小文字にしたもの**（前後の文字によらない。Rust は `char::to_lowercase`、TS は 1 文字ずつ `toLowerCase`）。Rust の `VaultPath` は比較・ハッシュ・順序のすべてをこのキーで行い、画面は `vaultPathKey`・`sameVaultPath`（`src/lib/ipc/path.ts`）を使う。文字列全体に `toLowerCase` をかけると語末の `Σ` が `ς` になって Rust と食い違うので使わない。
- Rust はパスを受け取るたびに共通のパス検証（設計書 6.2）を通し、違反は `invalidPath`（理由は `PathViolation`）で返す。
- Vault の絶対パスを扱うのは `open_vault`・`pick_vault_folder`・`VaultInfo.root`・`Settings.lastVault` だけ。

### 3.2 指紋（`Fingerprint`）

`{ modified, size, sha256 }`。`modified` は FILETIME（100 ナノ秒単位）を 10 進の文字列にしたもの（JavaScript の数値では桁が足りない）。画面は中身を解釈せず、受け取ったものを `save_note` の `expected` にそのまま返す。比べるときは 3 つすべてが一致すれば同じ。

- `read_note`・`save_note`・`vault-changed` の `modified` が返す指紋は、いつもその時点のファイルを実際に読んで求めたもの。`save_note` の競合の判定は、ディスクを読んで 3 つすべてを比べる。
- 監視（設計書 8.5）が照合の基準に持つ写しは、ノートを更新日時と大きさだけで入れ、SHA-256 は「未計算」にする（1.6。`open_vault` の時点も、開いた後に外部で作られたノートも同じ。OneDrive のクラウドだけのノートを、監視が 1 件ずつ取り込まないため）。SHA-256 は、索引が読んだ内容から埋める（初回は索引の作成、開いた後は変更を索引に当てはめるとき）。外部の作成はこれまでどおり `created` で届く。未計算のノートに監視の通知が来たら、更新日時・大きさが同じでも指紋を求めて `modified`（`external`）を送る（変更を見落とさない側に倒す）。

### 3.3 位置の表し方（設計書 7 章）

**IPC では文字位置（オフセット）をやり取りしない。** 場所は `LineRef { line, lineText }` で表す。

- `line`：1 始まりの行番号。改行は CRLF・LF・単独 CR をどれも 1 つと数える（CodeMirror と同じ）。
- `lineText`：その行の文字列（改行を含まない）。
- 行の中の位置は、画面がその行の中で文字列（検索なら `matched`、リンク書き換えなら `original`）を探し直して決める。

### 3.4 本文と改行・BOM（設計書 8.1、S3）

- **BOM の判定は Rust が読み込み時に 1 回だけ行う。** 先頭の BOM を 1 つだけ外して `bom: true` にし、その後に続く U+FEFF は本文の文字として `text` の先頭に残す。
- `read_note` の `text` は BOM を除いた本文で、改行コードは原文のまま（混在しうる）。画面は S3 の **`createOriginal(note.text, note.bom)`** で原文を作る。**`parseOriginal` に渡してはいけない**（BOM を二度判定し、BOM の後に本文の U+FEFF があるファイルで 1 文字失う）。
- `bom` は読み込み時の 1 回だけ決まり、`save_note` にそのまま返す（本文先頭の U+FEFF を BOM と取り違えないため）。
- `save_note` の `text` は、ファイルに書くとおりの改行コードの本文で BOM を含めない（S3 の `applyChangesToOriginal` が返す `SavedText` の `body`。`bom` は `SavedText.bom`）。Rust は `bom` が true なら先頭に BOM を付けて書く。
- 読み取り専用で開く理由 `ReadOnlyReason`：`invalidUtf8`（UTF-8 として不正。`text` は不正なバイトを U+FFFD にした表示用）、`loneCr`（単独 CR を含む。S3 の 2.3）。画面はこのノートを編集させず、`save_note` を呼ばない。

### 3.5 未保存の本文と、開いているノートの分担

- **検索**：未保存の内容があるノートは `SearchArgs.unsaved`（`UnsavedNote { path, text }` の配列）で渡す。`text` はエディタの現在の文書（改行が LF に揃っていてよい。BOM は含めない）。Rust はそのノートについて索引の内容の代わりにこれを検索する。
- **名前変更・リンク更新**（設計書 11.4 の 4）：画面は**タブで開いているすべてのノート**を `openNotes`（`OpenNote { path, unsavedText }`）で渡す。`path` は移動前のパス。未保存の内容があれば `unsavedText` に現在の本文、無ければ null。
  - Rust は `openNotes` に含まれるノートの**ファイルを書き換えない**。代わりに書き換え内容を `LinkUpdateReport.openNoteEdits` で返す。行番号は `unsavedText`（null なら索引の内容）での位置。
  - `LinkEdit` は書き換えのある**行ごとに 1 件**で、`original` はその行全体（改行を除く）、`replacement` は同じ行のリンクをすべて書き換えた後の行（1.4 で明記。同じ行のコードなどにある同じ文字列と区別するため）。複数行にまたがるリンクの書き換えは 1 行の編集で表せないので、開いているノートではそのリンクと、それが触れる行を書き換えず、そのノートを `notUpdated`（`failed`、理由つき）に入れる。
  - 画面は各 `LinkEdit` を、`at.line` の行（無ければ近くの行）で `original` を探して `replacement` に置き換える**エディタの編集操作**として当てはめ、通常の自動保存に任せる（元に戻すで戻せる）。見つからなければ（その間に利用者が書き換えた）その箇所は飛ばして知らせる。
  - 開いていないノートは Rust が 8.3 の方式で書き換え、`rewritten` に入れる。索引のときと指紋が違うなどで書き換えなかったノートは `notUpdated` に理由つきで入れる。
- **タブの付け替え**（11.4 の 3、E8）：`RenameResult.moved` に移動したノート（フォルダの移動なら配下のノートすべて）の移動前・移動後のパスと、**移動の直前**のディスクの指紋 `before`・**移動の直後**の指紋 `after` が入る。タブの保存の基準（最後に読んだ／保存した指紋）は次の規則で付け替える（`fingerprintAfterMove(base, moved)`、`src/lib/ipc/fingerprint.ts`）。
  - タブの基準が `before` と同じ → 基準を `after` にする（移動で更新日時などが変わっても競合にしない）。
  - 違う（移動の前に外部で変更されていた、競合中）→ **基準は元のまま**。次の保存は `conflict` になり、外部の内容を失わない。
  - `after` を無条件に基準にしてはいけない。外部で変更された後に移動すると、`after` は外部の内容の指紋なので、保存が外部の内容を黙って上書きする。

### 3.6 残った一時ファイル・バックアップ（設計書 8.3）

- 一時ファイルは `.<名前>.<乱数>.tmp`、バックアップは `.<名前>.<乱数>.bak.tmp`（1.6。末尾を `.tmp` にして OneDrive の同期の対象外にする。設計書 8.3）。乱数はアプリが作る 16 桁の小文字の 16 進数。前の版のバックアップの名前 `.<名前>.<乱数>.bak` も、残っていれば同じくバックアップ（`kind: "bak"`）として扱う（期限は設けない）。種類は名前の末尾で決め、`.bak.tmp` を `.tmp` より先に調べる。ただし `.bak.tmp` で終わっても乱数の部分が 16 桁の小文字の 16 進数でないもの（`.memo.md.autosave.bak.tmp` など、ほかの用途の一時ファイル）は一時ファイル（`kind: "tmp"`）として扱い、自動の復旧で移動しない。
- 名前が長いと元の名前を復元できない：一時ファイル・バックアップの名前は 255 UTF-16 単位に収めるため、ノートの名前が **230 単位以上**（`.bak.tmp` の固定部分が 26 単位）なら前の部分を残して切り詰め、印 `~` を付ける。前の版の `.bak` は固定部分が 22 単位なので、233 単位までは切り詰めていなかった（234 単位から切り詰めた）。切り詰めた名前からは元のノートを推定しない（`original: null`）ので、自動では戻さず、残ったファイルとして知らせるだけにする（内容はバックアップに残る。2026-11-26 の判断）。手で戻すときは、エクスプローラーで隠しファイルを表示し、残ったバックアップ（`.<名前の前の部分>~.<乱数>.bak.tmp`）を元のノートの名前に変える（同じ名前のノートが既にあれば、別の名前にして中身を見比べる）。手順は F1 の記録 4 章。
- `open_vault` の戻り値 `leftovers` に、残っていた一時ファイル・バックアップ（新旧どちらの名前も）を通常の走査とは別に探して入れる（起動時の Vault の再オープンも `open_vault` を通るので同じ）。`original` はファイル名から推定した元のノート。Rust は削除しない。画面は通知を出す（E1）。
- `open_vault` は、残ったバックアップのうち元のノート（ファイル名から推定）が無いものを、監視と走査より前に元の名前に戻し（上書きしない移動。同じノートのバックアップが複数なら更新日時がいちばん新しいもの、同じ日時なら戻さない）、戻したものを `restored`（`{ path: 元のノート, backup: 戻したバックアップの元のパス }`）で返す（1.5。設計書 8.3）。戻したバックアップは `leftovers` に入らない。一時ファイルは戻さず `leftovers` に入る。画面は通知を出す。
- 保存の置き換えに失敗して復旧できなかったときは、`save_note` が `saveRecoveryFailed` を返し、`leftovers` に残したファイルを示す。

## 4. エラー（`IpcError`）

| `kind` | 内容 | 主な発生元 |
|---|---|---|
| `noVault` | Vault を開いていない | Vault を使う全コマンド |
| `invalidPath` | パス検証で拒否（`violation`：`outsideVault`・`obsidianFolder`・`vaultRoot`・`containsObsidian`・`invalidName`・`unsyncableName`）。`unsyncableName`（1.6）は、新しく付ける名前（正規化した後の作成先の最後の要素）が設計書 6.4 の名前（空白（U+0020）・`~$`・`゛`・`ဧ` で始まる、名前全体が `.lock`・`desktop.ini`、`_vti_` を含む。大文字・小文字を区別しない）に当たる（OneDrive・SharePoint が同期できない・同期しない）。`path` は受け取った引数のまま（`create_note` の拡張子を補う前、`save_attachment` の先頭の空白・`~$` を取り除く前の文字列）。既にあるそのような名前のファイルを読む・保存する・表示するときは返さない | パスを受け取る全コマンド（`unsyncableName` は `create_note`・`create_folder`・`rename_entry`・`save_note` の `expected: null`・`save_attachment` の添付の名前だけ） |
| `notFound` | 対象が無い | 読み込み・ファイル操作 |
| `alreadyExists` | 作成・移動先に同名がある（上書きしない） | `create_note`・`create_folder`・`rename_entry` |
| `wrongKind` | 種類が違う（フォルダを期待したのにファイル等） | `open_vault`・`read_note` など |
| `accessDenied` | アクセス拒否 | ファイルに触れる全コマンド |
| `inUse` | ほかのアプリが使用中 | `save_note`・`rename_entry` など |
| `saveFailed` | 保存に失敗。元のファイルは変わっていない（5 秒後に再試行してよい。設計書 8.2） | `save_note` |
| `saveRecoveryFailed` | 置き換えに失敗し自動で復旧できなかった。`leftovers` を残している | `save_note` |
| `indexNotReady` | 初回の索引の作成中 | `search`・`get_tags`・`get_backlinks`・`resolve_link`・`list_note_names`、`updateLinks` が true の `rename_entry`・`update_links` |
| `rescanning` | 再走査中でリンクの書き換えを受け付けない（設計書 8.5） | `updateLinks` が true の `rename_entry`・`update_links` |
| `forbiddenUrl` | URL を解析できない、または http・https 以外 | `open_external` |
| `invalidSettings` | 設定値が不正（添付フォルダがパス検証を通らない等） | `set_settings` |
| `io` | その他の入出力エラー | すべて |
| `internal` | 不具合（想定外）。Tauri 自体のエラーもここに入る | すべて |

## 5. コマンド

表の「実装」は、そのコマンドの中身を作るタスク。T02 では型と名前の一覧だけを置き、中身は実装していない。

| コマンド | 引数 | 戻り値 | 実装 | 対応要求 |
|---|---|---|---|---|
| `open_vault` | `OpenVaultArgs` | `OpenVaultResult` | A1、A2 | F-01、F-02 |
| `pick_vault_folder` | なし | `string \| null` | C1 | F-01 |
| `read_note` | `PathArgs` | `NoteContent` | A2 | E-01、N-05a |
| `save_note` | `SaveNoteArgs` | `SaveOutcome` | A2 | E-03、E-08、N-07 |
| `create_note` | `PathArgs` | `VaultPath` | A2 | F-04、L-04 |
| `create_folder` | `PathArgs` | なし | A3 | F-04 |
| `rename_entry` | `RenameEntryArgs` | `RenameResult` | A3、A6 | F-04、F-07 |
| `update_links` ※ | `UpdateLinksArgs` | `LinkUpdateReport` | A6 | F-07 |
| `preview_rename` | `PreviewRenameArgs` | `RenamePreview` | A5 | F-07、F-08 |
| `trash_entry` | `PathArgs` | `TrashOutcome` | A3 | F-05 |
| `save_attachment` | `SaveAttachmentArgs` ＋ バイト列 | `VaultPath` | C4 | A-02、A-03 |
| `open_attachment` | `PathArgs` | `OpenAttachmentOutcome` | C4 | A-05 |
| `reveal_in_explorer` ※ | `PathArgs` | なし | C4 | A-05 |
| `open_external` | `OpenExternalArgs` | なし | C4 | L-06 |
| `search` | `SearchArgs` | `SearchResult` | B3 | S-01、S-02 |
| `get_tags` | なし | `TagEntry[]` | B2 | S-04、S-05 |
| `get_backlinks` | `PathArgs` | `LinkSource[]` | B2 | L-05 |
| `resolve_link` | `ResolveLinkArgs` | `LinkResolution` | B2 | L-07 |
| `list_note_names` | なし | `NoteName[]` | B2 | L-03 |
| `get_settings` | なし | `SettingsLoad` | C1 | F-02、A-04、U-04 |
| `set_settings` | `SetSettingsArgs` | `Settings` | C1 | F-02、A-04、U-04 |
| `get_vault_state` ※ | なし | `VaultState` | C1 | U-02、U-04 |
| `set_vault_state` ※ | `SetVaultStateArgs` | なし | C1 | U-02、U-04 |

※ 設計書 7 章の表に無く、T02 で加えたもの（M1 で合意済み）：

- `update_links`：設計書 11.4 の 5「一覧から『もう一度試す』を選べる」に必要。ファイルは移動済みなので `rename_entry` は使えない。
- `reveal_in_explorer`：設計書 10 章「エクスプローラーでファイルの場所を開く操作だけを用意する」に必要。
- `get_vault_state`・`set_vault_state`：設計書 5 章の Vault ごとの状態（開いていたタブ・ツリーの開閉）の読み書き。C1 の範囲。

### `open_vault`

Vault を開く。前の Vault の監視を止めてから、新しい Vault の監視を始め（初回の走査より先。設計書 8.5）、ファイル一覧を返し、裏で索引の作成を始める。

- 一覧の項目（`FileEntry`）：`path`、`kind`、`modified`・`created`（1.7。更新日時・作成日時。FILETIME（100 ナノ秒単位）の 10 進の文字列で、指紋の `modified` と同じ表し方。分からない・0 なら null。フォルダはいつも null）。日時は、ふつうの項目はフォルダの列挙の情報から取り、ファイルを開かない。ファイルへのシンボリックリンクはリンク先の実体の日時（今も行っているリンク先の照会の結果）。どちらも本文を読まない（OneDrive のクラウドだけのファイルもダウンロードしない。設計書 12.5）。一覧の順序は決めない（並べるのは画面）。
- 戻り値：`vault`（絶対パス・表示名・Vault の番号 `session`。番号は今の Vault にするたびに 1 から増え、同じフォルダを開き直しても別の番号になる。6 章）、`entries`（ファイル一覧。`.` で始まるフォルダ・ファイル、`.obsidian`、一時ファイル・バックアップは含まない）、`leftovers`（3.6）、`restored`（3.6。1.5）、`indexReady`（false なら後で `index-ready`）。
- エラー：`notFound`、`wrongKind`（フォルダでない）、`accessDenied`、`io`。

### `pick_vault_folder`

フォルダ選択のダイアログを出し、選んだ絶対パスを返す。取り消したら null。開くのは画面が続けて `open_vault` を呼ぶ。ダイアログはメインウィンドウを親にしたモーダルで、既に出ていれば新しく出さずに null を返す。エラー：`internal`（ダイアログを出せない）、`io`（選んだパスを扱えない）。

### `read_note`

ノートを読み込む（3.4）。戻り値 `NoteContent`：`text`、`bom`、`eol`（改行コードごとの個数）、`fingerprint`、`readOnly`。

- エラー：`invalidPath`、`notFound`、`wrongKind`（`.md` でない・フォルダ）、`accessDenied`、`inUse`、`io`。

### `save_note`

原子的に保存する（設計書 8.3）。保存の直前にディスク上の指紋と `expected` を比べる（8.4）。

| `expected` | ディスク | 結果 |
|---|---|---|
| 指紋 | 同じ指紋 | 保存して `{ status: "saved", fingerprint }` |
| 指紋 | 置き換えの直前に外部で書き換えられた | 保存し、外部の内容を `<名前> (競合 日時).md` に残して `{ status: "savedWithConflictCopy", fingerprint, conflictCopy }` |
| 指紋 | 違う指紋 | 保存せず `{ status: "conflict", disk }` |
| 指紋 | 無い | 保存せず `{ status: "missing" }` |
| null | 無い | 新しく作って（`CREATE_NEW`）`saved` |
| null | ある | 保存せず `conflict`（上書きしない） |

`saved`・`savedWithConflictCopy` は `created`（1.7。保存した後のファイルの実際の作成日時。`FileEntry` と同じ表し方。調べられなければ null）も返す。ファイルツリーの並び（設計書 12.5）に使う。

画面の選択肢との対応（8.4）：「自分の内容で上書き」＝ `disk` を `expected` にして保存し直す。「外部の内容を読み込む」＝ `read_note`。「自分の内容を別名で保存」＝新しいパスに `expected: null` で保存。「元の場所に作り直す」＝同じパスに `expected: null` で保存。

- 自分の保存は `vault-changed` で通知しない（監視からも除外する。8.5）。
- `expected: null` で新しく作るとき（別名で保存・作り直し）は、名前が設計書 6.4 の名前に当たれば作らず `invalidPath`（`unsyncableName`）（1.6）。一時ファイルを書く前に拒む。既にあるそのような名前のノートの保存（`expected` が指紋）はできる。
- エラー：`invalidPath`、`notFound`（親フォルダが無い）、`wrongKind`、`accessDenied`、`inUse`、`saveFailed`、`saveRecoveryFailed`、`io`。

### `create_note`

空のノートを作る（既にあれば失敗。上書きしない）。`.md` で終わらなければ `.md` を付け、作ったパスを返す。リンクのクリックで未作成のノートを作るとき（L-04）は `resolve_link` の `createPath` を渡す。

- 名前（正規化した後の最後の要素）が設計書 6.4 の名前に当たれば作らない（`invalidPath`・`unsyncableName`。1.6）。
- 通知：`vault-changed`（`created`、`origin: "app"`）。
- エラー：`invalidPath`、`alreadyExists`、`notFound`（親フォルダが無い）、`accessDenied`、`io`。

### `create_folder`

フォルダを作る（既にあれば失敗）。名前の規則（`unsyncableName`）・通知・エラーは `create_note` と同じ。

### `rename_entry`

名前変更・移動（ファイル・フォルダ）。設計書 11.4 の手順 3・4。

- `updateLinks` が true なら、移動の前に索引が使えることを確かめ（`indexNotReady`・`rescanning` なら**何も移動せずに**エラー）、移動後にリンクを書き換える（3.5 の分担）。false なら `linkUpdate` は null。
- 戻り値：`moved`（タブの付け替え用）、`linkUpdate`（`rewritten`・`openNoteEdits`・`notUpdated`）。書き換えの途中で失敗したノートがあっても、それまでに書き換えたノートは戻さない（11.4 の 5）。
- 通知：`vault-changed` に `renamed`（`origin: "app"`）と、Rust が書き換えたノートの `modified`（`origin: "app"`）。
- 移動先の最後の名前が移動元の名前と違い、設計書 6.4 の名前に当たるなら移動しない（`invalidPath`・`unsyncableName`。1.6）。名前を変えずに別のフォルダへ移すだけなら、既にあるそのような名前のままでよい。
- エラー：`invalidPath`（移動元が最上位・`.obsidian` を含むフォルダ、移動先が不正、フォルダを自分の配下へ移す）、`notFound`、`alreadyExists`、`accessDenied`、`inUse`、`indexNotReady`、`rescanning`、`io`。

### `update_links`

リンクの書き換えだけをやり直す（「もう一度試す」）。`from` は移動前、`to` は移動後（移動は済んでいる）、`notes` は前回の `notUpdated` から選んだノート。分担・戻り値・エラーは `rename_entry` のリンクの部分と同じ。

- **パスの表し方**（1.4 で明記）：`update_links` の `notes`・`openNotes` の `path` は**今の（移動後の）パス**（移動元に新しく作られた別のノートと取り違えないため、移動前のパスへの読み替えはしない）。`to` が無ければ `notFound`、`notes` のパスが検証を通らなければ `invalidPath`。`rename_entry` の `openNotes` は 3.5 のとおり移動前のパス。
- `LinkUpdateReport` の `rewritten`・`notUpdated`・`openNoteEdits` のパスは移動後のパス。置き換えの直前に外部で書き換えられて競合コピーを残した場合（`savedWithConflictCopy`）も、ノートは書き換えたので `rewritten` に入れる（競合コピーは監視から外部の作成として届く）。そのとき `conflictCopies` に `{ path: 書き換えたノート（移動後のパス）, copy: 外部の内容を残した競合コピーのパス }` を入れ、画面は結果の一覧に出す（1.5）。
- 閉じているノートのうち、UTF-8 として正しくないものと孤立した CR を含むもの（設計書 8.1 で読み取り専用で開くもの）は書き換えず、`notUpdated` に `failed`（理由の文言つき）で入れる（1.5 で孤立した CR を追加）。
- `preview_rename` の件数（変更対象を指すリンク）と、書き換えた件数は一致しないことがある（書き換えなくても同じ先を指すリンクは書き換えない）。

### `preview_rename`

移動・名前変更で影響を受けるリンクの件数と一覧（11.4 の 1、F-08）。`sources` はリンク元ごとのリンクの行。フォルダなら配下のノートを指すリンクも数える。

- 再走査中・索引の作成中も答えるが、`accurate: false` を返す（画面は「件数が不正確」と示す）。
- エラー：`invalidPath`、`notFound`。

### `trash_entry`

ごみ箱へ送る（設計書 8.6、S1 の判定方法）。

| `status` | 意味 | 画面の表示 |
|---|---|---|
| `trashed` | ごみ箱へ送れた | なし |
| `partial` | 一部だけ送れた。`remaining` が残った項目 | 「一部の項目をごみ箱へ送れませんでした」と残った項目 |
| `notTrashed` | 何も消していない。`reason`（下表） | 理由を示す |
| `unknown` | 確認不能（成功と扱わない）。`message` | 状態を確かめるよう知らせる |
| `permanentlyDeleted` | ごみ箱へ送れず完全に削除された項目がある（本来起きない）。`deleted`・`remaining` | 強く知らせる |

`TrashBlockReason`：`volumeUnknown`（ボリュームを特定できない）、`recycleBinDisabled`（ごみ箱を使わない設定）、`tooLarge`（`size`・`limit` バイト）、`sizeUnknown`（大きさ・上限、または対象とその配下の項目の状態（種類・属性）を求められない。読めない・見つからない項目があれば全体を中止する。1.6 で状態を明記）、`notRecyclable`（`PreDeleteItem` で中止）、`cloudOnly`（1.6。`items`：対象とその配下のうち、OneDrive などのクラウドにだけある＝中身がローカルに無いファイルの Vault からのパス。Shell はこれを Windows のごみ箱に入れずに消すので、事前チェックで中止する。画面は、何も削除していないことと、エクスプローラーで「このデバイス上に常に保持する」にしてからやり直す案内、`items` を示す）、`changedDuringCheck`（1.6。`path`：Shell に渡す直前に配下全体を読み直し、最初の計測から項目が増えた・減った・差し替わった（種類・大きさ・作成日時・更新日時・実体の ID（ボリュームとファイル ID）のどれかが違う）ので中止した。最初に違いを見つけた項目）、`inUse`、`failed`（`code`：HRESULT）。

- 消えた項目は `vault-changed`（`removed`、`origin: "app"`）で知らせる。`unknown` のときは Rust が実際の状態を読み直し、違いを `vault-changed` で知らせる。
- 開いているノート（を含むフォルダ）を送る前の未保存の確認は画面が行う（8.2）。
- エラー：`invalidPath`（最上位・`.obsidian` を含むフォルダ）、`notFound`。

### `save_attachment`

添付ファイルを `Settings.attachmentFolder` に保存する（無ければフォルダを作る）。同名があれば ` 1`、` 2` と連番を付ける（上書きしない）。候補の名前に `.md` を付けたもの（`a.png` に対する `a.png.md`。大文字・小文字は区別しない）がある場合も同名として扱う（`resolve_link` が `.md` を付けた名前を先に探すので、リンクがそのノートを指さないようにする）。`.md` で終わらない保存名は、番号・拡張子を含めて 252 UTF-16 単位以内にする（`.md` を付けた名前が 255 単位を超えると `resolve_link` がその名前も探さないため。長ければ番号が無くても前の部分を切り詰める）。元の名前の先頭の空白・`~$`（繰り返し現れてもすべて）は取り除いて保存する（1.6。設計書 6.4）。取り除いた後も設計書 6.4 の名前（`desktop.ini`・`_vti_` を含む名前など）なら保存しない（`invalidPath`・`unsyncableName`）。添付フォルダの設定値で新しく作ることになるフォルダの名前のどれかが設計書 6.4 の名前に当たるなら、何も作らずに `invalidSettings` を返す（すべての要素を作る前に調べる。既にある同じ名前のフォルダは使える）。保存したパスを返す。呼び出しの形は 2 章の例外を参照。画面は保存に成功してからリンクを挿入する（D6）。

- 通知：`vault-changed`（`created`、`origin: "app"`）。
- エラー：`invalidSettings`（添付フォルダが不正）、`invalidPath`（添付の名前が使えない）、`accessDenied`、`io`。

### `open_attachment`

拡張子の許可リスト（設計書 10 章）にあれば既定のアプリで開き `{ status: "opened" }`、無ければ開かずに `{ status: "unsupportedType", extension }`（「この形式は開けません」）。

- エラー：`invalidPath`、`notFound`、`io`。

### `reveal_in_explorer`

エクスプローラーでファイルの場所を開く（ファイルを選んだ状態）。ファイルは開かない・実行しない。エラー：`invalidPath`、`notFound`、`io`。

### `open_external`

URL を解析し、スキームが http・https の場合だけ既定のブラウザで開く（設計書 6.1 (3)）。画面はリンクのクリック時にだけ呼ぶ。エラー：`forbiddenUrl`、`io`。

### `search`

全文検索（設計書 11.5）。空白で区切った語をすべて含むノートを探す（AND、NFKC、大文字・小文字を区別しない）。`unsaved` は 3.5。`maxNotes` はノート数の上限（null で既定値）。

- 戻り値：ノートごとの `matches`。各一致行は `at`（`LineRef`）、`matched`（行の中で一致した部分の**原文の**文字列。空文字列は入れない。NFKC で比べたので検索語と字形が違うことがある）、前後の行 `before`・`after`。画面は `matched` を行の中で探して位置を決める（E3）。
- **正規化と一致範囲の規則**（B3 は Rust でこのとおりに実装する。モックの実装と例：`src/lib/ipc/mock/text.ts`・`search.test.ts`）
  1. 本文と検索語は**同じ手順**で正規化する。検索語は正規化してから空白（全角の空白は NFKC で半角になる）で語に分ける。
  2. 文字列を「正規化の単位」に分ける。コードポイント c の前を単位の境界にするのは、次の 2 つを両方満たすときだけ（UAX #15 の「境界の前」。ICU の `Normalizer2::hasBoundaryBefore` と同じ）。それ以外の c は直前の単位に入れる。文字列の先頭は常に単位の始まり。
     - d ＝ NFKD(c) の最初のコードポイントの正準結合クラス（ccc）が 0。
     - d の NFKC_Quick_Check が Maybe でない（前の文字と合成されない）。ccc 0 でも Maybe の文字がある：ハングルの中声・終声（U+1161〜U+1175、U+11A8〜U+11C2）、オリヤ文字の U+0B3E・U+0B56・U+0B57 など。半角の濁点 U+FF9E は NFKD で U+3099（ccc 8）になるので境界にならない。
     - Rust では `unicode-normalization` の `char::canonical_combining_class` と、1 文字の `is_nfkc_quick` が `Maybe` かで判定できる。JavaScript（モック）は同じ値を正規化の結果から求めている（`text.ts` の `cccIsZero`・`combinesBackward`）。
  3. 単位ごとに NFKC をかけ、その結果を 1 コードポイントずつ小文字にしてつなぐ（Unicode の単純な小文字化。前後の文字によらないので語末の Σ も σ。Rust は `char::to_lowercase`、TS は 1 文字ずつ `toLowerCase`）。正規化後の各文字に、元の単位の原文での範囲（始まり・終わり）を対応させる。
     - **保証**：この境界では前後の文字が NFKC で並べ替え・合成されないので、**単位ごとに正規化してつないだ結果は、文字列全体の NFKC を 1 文字ずつ小文字にしたものと必ず一致する**。例：`a` + U+0315（ccc 232）+ U+0300（ccc 230）は 1 つの単位になり、全体の NFKC と同じ `à` + U+0315 になる（以前の規則では `a` と結合文字を早く切って、`à` で検索しても一致しなかった）。正準等価で結合文字の順序が違う文字列（`a`+U+0323+U+0302 と `a`+U+0302+U+0323）は同じ結果になる。
  4. 語の一致は正規化後の文字列で探す。ノートはすべての語を含めば一致（AND）。一致した範囲は、その最初の文字の単位の始まりから最後の文字の単位の終わりまでの原文に戻す。単位の一部だけが一致した場合（合字 `ﬀ` の `f`、`㍿` の一部、`a`+U+0315+U+0300 に `à` など）は単位全体を返す。したがって一致文字列は空にならず、戻した原文を正規化すると検索語を含む。
  5. 例：本文 `ｶﾞｲﾄﾞ` と検索語 `ガイド`（逆も）は一致し `matched` は `ｶﾞｲﾄﾞ`。本文 `oﬃce` と `office` は一致し `oﬃce`。本文 `ﬀ` と `f` は `ﬀ` を 2 回。テスト：`search.test.ts`（全体の NFKC との一致を、複数の結合文字・順序の違う正準等価な文字列・固定の種のランダムな文字列 3,000 通りで確かめている）。
- **並び順・上限・区切り**（1.3 で明記）：ノートは 3.1 のキーの順（パスを小文字にして比べる。`get_tags` の「パスの順」と同じ）。`maxNotes` が null なら 200 件。検索語を分ける「空白」は JavaScript の正規表現 `\s` と同じ文字（U+FEFF を含み、U+0085 を含まない）。
- `unsaved` の各 `path` にも共通のパス検証をかけ、違反は `invalidPath`（検索語が空でも）。索引に無い正常なパスは無視する。
- 結果が再走査中の古い内容を含みうることは示さない（`accurate` は無い）。再走査中は画面が検索を使わない（frontend 契約 2.4 の `usable`）。
- エラー：`indexNotReady`、`invalidPath`。

### `get_tags`

タグの一覧（設計書 11.6）。階層タグの親も、そのタグ自体を持つノートが無くても 1 件として含める。`count` は「そのタグか子孫のタグを持つノートの数」（同じノートは 1 件）、`notes` はそのノート（タグを選んだときの一覧に使う）。エラー：`indexNotReady`。

- **大文字・小文字を区別しない**（Obsidian と同じ。1.2）。`#TODO` と `#todo` は同じタグとして数える。比べるキーは 3.1 のパスと同じ（1 文字ずつ小文字にしたもの）。階層タグも同じ。
- 表示する綴り（`tag`）は階層ごとに決める：そのタグを持つノートのうち**パスの順（3.1 のキーの順）で最初のノート**の、そのノートで最初に現れた綴りの最後の要素を、親の表示の後に `/` でつなぐ（親と子の表示は食い違わない）。例：`a.md` が `#Work`、`b.md` が `#work/Meeting` なら `Work`・`Work/Meeting`。
- 並びはキーの順（親が子より先）。`notes` はパスの順。画面はこの順に頼らず、タグのペインの並び順（1.9。設計書 12.9）で並べ直す。モックの例：`src/lib/ipc/mock/tags.test.ts`（Rust は `index::tests::tags_ignore_case_and_use_first_spelling`）。

### `get_backlinks`

`path` を指すリンクを持つノートと、そのリンクの行（`LinkSource[]`）。エラー：`invalidPath`、`indexNotReady`。

- 数えるのは、`resolve_link` の規則で解決した結果が**ちょうど 1 件**で、それが `path` であるリンク（Wiki・Markdown・埋め込み・参照形式）。同名のノートが複数あって候補を選ばせるリンクは、どれのバックリンクにも数えない。
- **同じノートの中を指すリンク（`[[#見出し]]`・`[x](#見出し)`）は数えない**（自分自身のバックリンクにもならない）。外部リンクも数えない。
- リンク元はパスの順（3.1 のキーの順）、`links` は本文に現れた順。同じ行の複数のリンクは別々に数える（同じ `LineRef` が並ぶ）。
- 例は共通のテストデータ `tests/fixtures/backlink-cases.json`（Rust：`index::tests::shared_backlink_cases`、モック：`src/lib/ipc/mock/backlinks.test.ts`）。

### `resolve_link`

リンクを解決する（設計書 11.3）。`target` は表示名を除いたリンク先（`#見出し` を含めてよい。Markdown リンクは URL エンコードのままでよい）、`kind` は `wiki`／`markdown`、`source` はリンク元。

- 解決の規則（11.3）：
  1. 見出しを分ける。Wiki リンクは最初の `#` で分ける。Markdown リンクは**エンコードされていない**最初の `#` で分ける（`%23` はファイル名の `#`）。
  2. **Markdown リンクのパスにエンコードされた区切り（`%2F`・`%5C`、大文字・小文字を問わない）があれば、解決しない**（`candidates` は空、`createPath` は null。見出しは返す）。区切りを隠したリンクで別の場所を指させないため。存在するノート（`sub%2Ftarget.md` に対する `sub/target.md`）も見つけない。
  3. Markdown リンクのパスは `/` で区切り、区切りごとに **1 回だけ** URL デコードする（`decodeURIComponent` 相当。不正な `%` の並びはそのまま。`%2523` は `%23` のまま）。見出しもデコードする。Wiki リンクはデコードしない。
  4. **拡張子の規則（1.2）**：リンク先が `.md`（大文字・小文字を問わない）で終わらなければ、**まず `.md` を付けた名前で探し、無ければそのままの名前で探す**（添付ファイル用）。`.md` で終わればその名前だけで探す。作成先（`createPath`）はいつも `.md` を付けた名前。例：`[[2026.11.17 会議]]`・`[[v1.2 メモ]]` は `2026.11.17 会議.md`・`v1.2 メモ.md` に解決する。`![[図.png]]` は `図.png.md` が無ければ `図.png`、どちらも無ければ作成先は `図.png.md`。ファイル名で探す・パスで探す（5・6）のどちらも同じ。`.md` を付けた名前が 8 の検証を通らなければ解決しない。そのままの名前は 8 の検証を通るときだけ探す。
  5. **パス（`/`）を含まないリンクは、Wiki・Markdown とも Vault 全体からファイル名で探す**。1 件なら開き、複数なら候補を選ばせ、0 件なら `createPath` は Vault の最上位（`<名前>.md`）。
  6. `/` を含む Wiki リンクは Vault の最上位からのパス、`/` を含む Markdown リンク（`./a.md`・`../a.md`・`sub/a.md`）はリンク元のフォルダからの相対パスとして探す。0 件なら `createPath` はそのパス。見つからなくても、もう一方の規則では探し直さない。
  7. **見出しだけのリンク（パスが空。`[[#見出し]]`・`[x](#見出し)`）は、リンク元 `source` を候補にする。ただし `source` に 8 と同じ検証をかけ、通らなければ候補も作成先も返さない**（見出しは返す）。
  8. **求めたパス（相対解決・`.md` の補完の後。4 のそのままの名前も）に共通のパス検証（設計書 6.2：Vault の外・`.obsidian`・禁止文字や予約名）をかけ、通らなければ候補も作成先も返さない**。デコードで生じた `..`（`%2E%2E/x.md`）・`.obsidian`（`./%2Eobsidian/x.md`）・禁止文字（`a%3Cb.md`）、Wiki リンクの `../x`・`a` もここで拒否する。デコードした名前が `.`・`..` だけのものも解決しない。
- 戻り値：`candidates`（1 件なら開く、複数なら選ばせる）、`heading`（デコード済み）、`createPath`（0 件のときのクリックでの作成先）。外部 URL・禁止スキームは画面が判定し、このコマンドに渡さない。
- **画面（E7）は Wiki リンクの `target` の前後の空白を除いてから渡す**（`[[ ノート ]]` は `ノート`。表示名 `|` の前・見出し `#` の前後も同様）。Rust の索引（バックリンク・名前変更の影響）は抽出（B1）で前後の空白を除いたリンク先を解決するので、除かずに渡すと、表示（存在・未作成）とバックリンクが食い違う。このコマンド自体は渡された文字列を切り詰めない。
- 規則の例は共通のテストデータ `tests/fixtures/link-resolution-cases.json`（Rust：`index::resolve::tests::shared_link_resolution_cases`、モック：`src/lib/ipc/mock/resolve.test.ts`）。
- 名前変更でリンクを書き換えるとき（A6）は、リンクの形を保つ：パスを含まないリンクはファイル名だけ、パス付きの Markdown リンクはリンク元からの相対パス（同じフォルダなら `./` を付けて、ファイル名で探すリンクに変えない）。Markdown のパスは区切りごとに、リンクの中で意味を持つ文字（`%`・`#`・空白・括弧など）だけをエンコードする。
- 存在・未作成の表示分け（L-04）にも使う。
- エラー：`indexNotReady`。

### `list_note_names`

補完用のノート名（拡張子を除いたファイル名）とパスの一覧。並べ替え（最近開いたノートを上位）は画面が行う。エラー：`indexNotReady`。

### `get_settings`

設定（設計書 5 章の `settings.json`）を返す。戻り値 `SettingsLoad`：`settings`、`notices`。

- ファイルが無ければ既定値（`version: 1`、`lastVault: null`、`attachmentFolder: "attachments"`、`autosaveDelayMs: 2000`、`layout` は幅 260・280 で両方開く）。`notices` は空。
- ファイルに問題があっても**エラーにせず**、読めなかった分を既定値にして返し、`notices`（`ConfigNotice`）で知らせる。画面は通知を出す（E1）。
  - `problem`：`broken`（JSON でない・版番号が無いなど）、`unreadable`（読めない）、`unsupportedVersion`（新しい版の形式）は全体を既定値にする。`invalidFields` は不正な項目（`resetFields`）だけを既定値にする。
  - 元のファイルは消さず、別名（`settings.json.broken-<日時>`）で残し、その絶対パスを `keptAs` に入れる。残せなかったら `keptAs` は null で、そのときは元のファイルを上書きしない（`set_settings` は `io` になる）。
- `notices` はアプリを起動してから**最初の `get_settings` だけ**が返す（2 回目以降は空。同じ通知を繰り返さないため）。

### `set_settings`

設定を保存し、保存した値を返す。エラー：`invalidSettings`、`io`。

- `version` は受け取った値によらず、このアプリの形式の版（今は 1）にして保存する。
- `lastVault` は null か絶対パス。`attachmentFolder` はパス検証（設計書 6.2）を通し、正規化した値（区切りは `/`、`.` と空の要素を除く。空文字列は Vault の最上位）で保存して返す。Vault を開いていればファイルシステム上の検証（リンクで外に出ないこと）も行う。添付フォルダは Vault ごとでなく全体の設定なので、使うとき（`save_attachment`）にも改めて検証する。

### `get_vault_state`

開いている Vault の状態（開いていたタブ・アクティブなタブ・開いていたフォルダ・ファイルツリーの並び順 `fileSortOrder`（1.7。設計書 12.5）・タグのペインの並び順 `tagSortOrder`（1.9。設計書 12.9））を返す。`fileSortOrder`・`tagSortOrder` が無い・知らない値なら `nameAsc` にする（その項目だけ。知らせは返さない）。無ければ空の状態。ファイルが壊れていたら空の状態を返す（元のファイルは別名で残す。知らせは返さない）。エラー：`noVault`。

### `set_vault_state`

開いている Vault の状態を保存する。`version` は現在の版（1）にして保存する。`get_vault_state` より先に呼ばれても、置き換える前に既存のファイルを検査し、壊れていれば別名で残す（残せなければ `io` で保存しない）。引数の `fileSortOrder`・`tagSortOrder` が無い・知らない値なら `nameAsc` として受け付ける（1.7・1.9）。エラー：`noVault`、`io`。

### ファイルモードのコマンド（1.8。設計書 12.6.8）

ファイルモードのウィンドウ（ラベル `file`）だけが呼べる（capability `file-mode.json`。Rust もラベルを確かめ、違えば `internal`）。パスは `FilePath`（Rust が実体のパスから作った表示用の絶対パス。`\\?\` を付けない。UNC は `\\サーバー\共有\…`。比べるときは 3.1 のキー）。Rust は「開いたファイルの登録」（設計書 12.6.4）にあるパスだけを受け付け、無ければ `invalidPath`（`violation: notOpenedFile`）を返す。登録するのは Rust だけ（起動の引数・2 つ目の起動・リンクのクリック・開くダイアログ・保存ダイアログ）。Vault のコマンドは `file` から呼べない。

| コマンド | 引数 | 戻り値 |
|---|---|---|
| `take_file_window_requests` | なし | `FileWindowRequests` |
| `read_file` | `FilePathArgs` | `FileContent` |
| `save_file` | `SaveFileArgs` | `SaveFileOutcome` |
| `pick_file_save_path` | `PickFileSavePathArgs` | `FilePath \| null` |
| `close_file` | `FilePathArgs` | なし |
| `save_file_attachment` | `SaveFileAttachmentArgs` ＋ バイト列 | `SavedFileAttachment` |
| `open_file_link` | `FileLinkArgs` | `FileLinkOutcome` |
| `resolve_file_image` | `FileLinkArgs` | `FileImageResolution` |
| `reveal_file_attachment` | `FileLinkArgs` | なし |
| `open_file_folder_as_vault` | `FilePathArgs` | なし |
| `hand_over_file_to_vault` | `FilePathArgs` | `HandOverStarted` |
| `pick_files_to_open` | `PickFromArgs` | `PickFilesOutcome` |
| `create_new_file` | `PickFromArgs` | `CreateNewFileOutcome` |
| `get_file_mode_state` | なし | `FileModeState` |
| `set_file_mode_state` | `SetFileModeStateArgs` | なし |

`open_external`・`get_settings` は `file` からも呼べる（`set_settings` は `main` だけ。設計書 12.6.9）。

### `take_file_window_requests`

積まれた頼み（`FileWindowRequest`：`openTab { path, name, heading }`・`startHandOver { path }`・`handOverFinished { id, path, outcome }`）を取り出して返す。あわせて、ファイルモードのウィンドウの番号 `session`（作るたびに 1 から増える）と、登録したファイルのうち今の Vault の中のノート `inVault` を返す。画面はイベント `window-requests`・`file-vault-membership` を受けたときと、起動の最後に 1 回呼ぶ。

### `read_file`

登録したファイルを読む（`read_note` と同じ規則：BOM・改行の数・指紋・読み取り専用。設計書 8.1）。`leftovers` は同じフォルダの直下に残っていた、このファイルの名前から作られる一時ファイル・バックアップ（`path` はファイル名。フォルダ全体は走査しない）。`restoredFrom` は、開く前に元の名前が無かったため残ったバックアップから戻した場合の、そのバックアップの名前（最初の 1 回だけ返す。設計書 12.6.4）。エラー：`invalidPath`、`notFound`、`accessDenied`、`io`。

### `save_file`

登録したファイルを `save_note` と同じ方式（設計書 8.3・8.4。一時ファイル・バックアップの名前も同じ）で保存する。`expected: null` は元の場所に作り直す・別名で保存（`pick_file_save_path` で登録したパス）。結果 `SaveFileOutcome` は `SaveOutcome` と同じ形で、`conflictCopy` が `FilePath`。保存の直後の指紋は監視に記録し、同じ指紋の通知は `file-changed` で送らない。`vault-changed` は送らない（ファイルが今の Vault の中にあれば、Vault の監視が外部の変更として送る）。

### `pick_file_save_path`

保存ダイアログ（最初のフォルダは `from` の親、種類は `.md`、拡張子が無ければ `.md` を付ける）で選んだパスを確かめ（`.obsidian` でない、設計書 6.4 の名前でない、親フォルダがある）、登録して返す。取り消したら null。今の Vault の中のノートになるパスは `invalidPath`（`outsideVault`）で断る（設計書 12.6.10）。既にあるファイルを選んだときは、続く `save_file`（`expected: null`）が `conflict` を返し、上書きしない。

### `close_file`

登録を消す（タブを閉じた・別名で保存して付け替えた）。そのフォルダのファイルが無くなれば監視も止める。

### `save_file_attachment`

`save_attachment` と同じ送り方（2 章の例外。本体はバイト列、ヘッダー `x-ew-file-name` に元の名前、`x-ew-from` に貼り付け先のファイルの `FilePath`。どちらも `encodeURIComponent`）。保存先はそのファイルの親フォルダ（設定の `attachmentFolder` は使わない）。名前の付け方・連番・設計書 6.4 は `save_attachment` と同じ。**画像（設計書 10 章の拡張子）だけ**を保存し、それ以外は `invalidPath`（`notOpenedFile`）で何も作らない（FM-07）。戻り値は保存したファイル名。

### `open_file_link`

Markdown リンクの宛先（URL エンコードのまま、`#見出し` を含めてよい）を、リンク元のフォルダからの相対パスで解決する（`.md` で終わらなければ `.md` を付けて探し、無ければそのままの名前。L-07）。字面で正規化し、リンク元のフォルダの下のシンボリックリンク・ジャンクションはたどらない（設計書 12.6.5）。解決したファイルが `.md` なら振り分け（既にファイルモードで開いていれば前面、今の Vault の中のノートなら Vault のウィンドウ、それ以外はファイルモードに登録）、`.md` でなければ添付として、リンク元のフォルダとその下だけ、`open_attachment` と同じ許可リスト・確かめで既定のアプリで開く（設計書 12.6.14）。

| `status` | 意味 |
|---|---|
| `openedInFileMode` | `path` をタブで開く（`heading` があれば移動）。頼み `openTab` も積まれる |
| `openedInVault` | Vault のウィンドウに `openNote` を頼んだ |
| `notFound` | 見つからない |
| `unsupported` | `reason`：`absolute`（絶対パス・UNC・スキーム）・`obsidianFolder`・`reparsePoint`・`outside`（範囲の外の添付）・`wrongKind` |
| `attachmentOpened` | 添付を既定のアプリで開いた |
| `attachmentUnsupportedType` | 許可リストに無い形式（`extension`）。画面は「この形式は開けません」と「エクスプローラーで場所を開く」 |

### `resolve_file_image`

画像の表示先を求める（`open_file_link` と同じ字面の正規化・たどらない確かめ）。リンク元のフォルダとその下の画像なら `{ status: "found", path }`（画面は asset プロトコルの URL を作る）、範囲の外・たどらない場所・画像でないものは `outside`、無ければ `notFound`。`![[name]]` も相対パスとして渡す。

### `reveal_file_attachment`

`open_file_link` の添付と同じ解決と範囲で、エクスプローラーでファイルの場所を開く（開かない・実行しない）。範囲の外は `invalidPath`。

### `open_file_folder_as_vault`

登録したファイルの親フォルダを Vault として開くよう、Vault のウィンドウに `openVault` を頼む（無ければ Vault のウィンドウを作る）。Vault のウィンドウが `opened` を返したら、そのファイルが開いた Vault の中のノートであれば `startHandOver` を積む。`cancelled`・`failed` なら何もしない。

### `hand_over_file_to_vault`

登録は消さずに、Vault のウィンドウに `openNote`（`handOver: true`）を頼み、頼みの番号を返す。結果は `handOverFinished` で届く（画面は `opened` のときだけタブを閉じる）。今の Vault の中のノートでなければ `invalidPath`。

### `pick_files_to_open`

開くダイアログ（`.md` だけ、複数選べる）で選んだパスを、起動の引数と同じに振り分ける。結果は `cancelled` か `done`（開けなかったものの一覧 `problems`。`OpenProblem`：`path`、`reason`）。

### `create_new_file`

保存ダイアログ（既定の名前「無題.md」）で選んだ場所に新しいファイルを作る（設計書 12.6.13）。そのパスをファイルモードのタブが持っていれば作らずに `alreadyOpen`（そのタブを前面にする）。既にファイルがあれば `alreadyExists`。今の Vault の中なら作らずに Vault のウィンドウに `createNote` を頼んで `delegatedToVault`。それ以外は 0 バイトのファイルを `CREATE_NEW` で作り、登録して `openedInFileMode`（頼み `openTab` も積まれる）。設計書 6.4 の名前・`.obsidian` は `invalidPath`。

### `get_file_mode_state`

`%APPDATA%\earlymd\file-mode.json`（`FileModeState`：`version`、`layout`：`rightWidth`・`rightOpen`）を返す。無い・壊れていれば既定値（壊れたファイルは別名で残す。知らせは返さない）。

### `set_file_mode_state`

ファイルモードの状態を保存する（`settings.json` には触れない）。開いていたタブは保存しない（FM-09）。

### Vault のウィンドウのコマンド（1.8）

`main` だけが呼べる（capability `default.json`）。

| コマンド | 引数 | 戻り値 |
|---|---|---|
| `take_vault_window_requests` | なし | `VaultWindowRequest[]` |
| `report_vault_window_request` | `ReportVaultWindowRequestArgs` | なし |
| `focus_if_open_in_file_mode` | `FocusIfOpenArgs` | `boolean` |

### `take_vault_window_requests`

積まれた頼み（`openNote { id, session, path, heading, handOver }`・`openVault { id, path }`・`createNote { id, session, path }`）を取り出す。画面は `window-requests` を受けたときと、起動の最初（最後の Vault を開くより前。`openVault` があれば最後の Vault の代わりにそのフォルダを開く）に呼ぶ。頼みごとに `report_vault_window_request` で結果を必ず返す。`openNote`・`createNote` は `session` が今の Vault の番号と違えば行わず `stale` を返す。

### `report_vault_window_request`

頼みの結果（`opened`・`cancelled`・`failed`・`stale`）を返す。結果を返さないまま Vault のウィンドウが閉じた頼みは `failed` として扱う。

### `focus_if_open_in_file_mode`

Vault の中のノートの実体を、ファイルモードのタブが持っていれば true（引き継ぎ中のものは false）。`focus` が true なら、ファイルモードのウィンドウにそのタブを前面にする頼みを積んでウィンドウを前面に出す。Vault のウィンドウは、ノートをタブで開く前（`openNote`・タブの復元）にこれを呼び、true ならタブを開かない（設計書 12.6.10）。

## 6. イベント

イベントは開いている Vault についてだけ送る。`open_vault` が戻った後に、前の Vault のイベントは届かない。受け取りは `onEvent(名前, handler)`（戻り値を呼ぶとやめる）。

**Vault の番号（`session`）**：`open_vault` を呼んでいる間は、前の Vault のイベントと新しい Vault のイベントが混ざって届きうる。そのため `vault-changed`・`index-ready`・`vault-rescan`（`index-ready` は 1.2 から）には、そのイベントを起こした Vault の番号（`VaultInfo.session`）を付ける。画面は、自分が開いた Vault の番号と一致するイベントだけを当てはめる。`open_vault` の応答を待つ間は番号が分からないので、イベントをためておき、応答を受け取ってから番号が一致するものだけを届いた順に当てはめ、違うものは捨てる（E2 のファイルツリーの実装：`src/lib/panes/fileTree/treeState.svelte.ts`）。Rust（監視の A4 など）はイベントを送るとき、そのイベントを起こした Vault の番号を付ける。

### `vault-changed`

内容：`{ session, changes: VaultChange[] }`（`session` は Vault の番号、`changes` は監視の処理役が処理した順。ディスクで起きた順とは限らない。コマンドによる変更は、コマンドが知らせた順に並ぶ）。監視の通知は 200 ミリ秒まとめて 1 回で送る（設計書 8.5）。

| `type` | 欄 | 意味 |
|---|---|---|
| `created` | `path`、`kind`、`modified`、`created` | 追加された。`modified`・`created` は `FileEntry` と同じ（1.7。フォルダ・調べられなければ null） |
| `modified` | `path`、`fingerprint`、`created` | 内容が変わった。`created` は作成日時（1.7。`FileEntry` と同じ表し方）。今の通知で調べたとき、作成日時だけが変わっていれば同じ指紋で届くことがある（指紋が未計算のときは今の規則のまま） |
| `removed` | `path`、`kind` | 削除された（フォルダなら配下も） |
| `renamed` | `from`、`to`、`kind` | 名前変更・移動された（フォルダなら配下も） |

どれも `origin` を持つ。`app` はこのアプリのコマンドによるもの（作成・名前変更・削除・リンクの一括書き換え・添付の保存）で、画面は外部変更として扱わない。`external` は外部のアプリによるもの（自分の書き込みは除外済み）。`save_note` による保存は通知しない。

`external` の `modified` は、内容が変わっていないノートにも届くことがある（1.6：開いた直後、索引の作成が終わるまでの間に通知が来たノート、外部で作られた直後に続けて通知が来たノート、監視の再走査。3.2。索引の作成が終わるまでの間に、通知が来て、照合の前にアプリが名前を変えたノート）。画面は、届いた `fingerprint` がタブの指紋と同じなら何もしない。

ファイルツリーの日時（1.7。設計書 12.5）：`modified` は指紋の `modified` で更新日時を、`created` で作成日時を更新する（`origin` によらない）。`renamed` は移る前の日時を引き継ぐ（送らない）。`save_note` は通知しないので、画面は保存の結果の指紋の `modified` と `created` で更新する。

開いているノートに `external` の `modified` が届いたら（設計書 8.4）：未保存の編集が無ければ `read_note` で読み込み直す。あれば読み込み直さず「外部で変更されました」の帯を出し、次の保存で `conflict` になる。`external` の `removed`・`renamed` も同様に、開いているタブに知らせる。

### `index-ready`

内容：`{ session, noteCount }`（`session` は索引を作った Vault の番号。1.2）。初回の索引が完成した。画面は開いている Vault の番号と一致するものだけを当てはめる（`open_vault` の応答を待つ間に届いたものは、応答の番号と照合する。`src/lib/shell/workspace.svelte.ts`）。これより前は索引を使うコマンドが `indexNotReady` を返す。検索・タグ・バックリンクのペインは「索引を作成中」を消して読み直す。

### `vault-rescan`

監視のあふれ・エラーによる再走査（設計書 8.5）。

- `{ phase: "started", session, reason }`：`reason` は `{ kind: "overflow" }` か `{ kind: "watcherError", message }`。終わるまで、リンクを書き換える操作は `rescanning` で拒否され、`preview_rename` は `accurate: false` を返す。画面は名前変更の確認で「件数が不正確」を示す。
- `{ phase: "finished", session, entries }`：再走査を終えた。`entries` は実際の状態に合わせたファイル一覧で、画面はツリーを置き換える。再走査で見つかった内容の変更は、この前に `vault-changed`（`external`）で送る。

### `window-requests`

内容：`{}`。頼みの列に何かが積まれた（1.8）。`main` には Vault のウィンドウへの頼み、`file` にはファイルモードのウィンドウへの頼みが積まれたときだけ、そのウィンドウにだけ送る（`emit_to`）。画面は `take_vault_window_requests`・`take_file_window_requests` を呼ぶ。

### `file-changed`

内容：`{ session, changes: FileChange[] }`（1.8。設計書 12.6.7）。ファイルモードで開いたファイルの外部の変更を `file` にだけ送る。`session` はファイルモードのウィンドウの番号で、画面は自分の番号と違えば捨てる。

| `type` | 欄 | 意味 |
|---|---|---|
| `modified` | `path`、`fingerprint` | 内容が変わった（消えた後に同じ名前で現れた場合も） |
| `removed` | `path` | 消えた・別の名前になった（E-09） |

監視は親フォルダの直下だけを見て、ほかのファイルは読まない。自分の保存（`save_file`）は送らない。画面の扱いは `vault-changed` の `external` と同じ（設計書 8.4）。

### `file-vault-membership`

内容：`{ session }`（1.8）。合図だけで、画面は `take_file_window_requests` で `inVault` を受け取り直す。Vault を開いた・閉じたとき、ファイルを登録したときに `file` に送る。

**受け取り方（1.8）**：Rust は Vault のイベント（`vault-changed`・`index-ready`・`vault-rescan`）を `main` にだけ、ファイルモードのイベントを `file` にだけ送る（`emit_to`）。Tauri 2 では送り先を決めずに受け取る `listen` にも `emit_to` のイベントが届くので、画面は自分のウィンドウあてに受け取る（`getCurrentWebviewWindow().listen`）。イベントの送り先は権限の境界ではない（境界は capability と Rust の確かめ）。

## 7. 代表的な流れ

モックに対するテスト `src/lib/ipc/mock/flows.test.ts` で通している。

1. **開く → 編集 → 保存 → 外部変更の通知 → 再読み込み**：`open_vault` → `index-ready` → `read_note` → `save_note(expected=読み込み時の指紋)` で `saved` → 外部の書き換えで `vault-changed`（`modified`、`external`、新しい指紋）→ `read_note` で読み込み直す。
2. **競合**：`read_note` → 外部の書き換え → `save_note` が `conflict { disk }` → `read_note` で外部の内容を見せる → 上書きなら `save_note(expected=disk)`。削除されていれば `missing` → `save_note(expected=null)` で作り直す。
3. **名前変更 → リンク更新**：`preview_rename` で件数 → 確認 → `rename_entry(updateLinks=true, openNotes=全タブ)` → `moved` でタブを付け替え、`openNoteEdits` をエディタに当てはめ、`notUpdated` を一覧で示す → 「もう一度試す」で `update_links`。
4. **再走査中**：`vault-rescan`（`started`）→ `rename_entry(updateLinks=true)` が `rescanning` → `vault-rescan`（`finished`）の後は通る。

## 8. モック（`src/lib/ipc/mock/`）

- `new MockBackend({ root, files, autoIndex })` をつくって `setIpcBackend(mock)` で使う。`files` は Vault からの相対パス → 本文（文字列）、`{ text, bom, invalidUtf8 }`、`{ raw }`（ファイルを UTF-8 で読んだままの文字列。先頭の BOM を 1 つだけ外して判定する）、`{ bytes }`、フォルダなら null。
- 一覧の日時（1.7）：モックは各ファイルの `modified`・`created` を作る（指定が無ければ、`files` の並びの順に決まった値。テストで日時を指定し、変えられるようにする）。フォルダは null。
- `initIpc("auto")` は Tauri の外では `mock/sample.ts` の見本の Vault を使う（`npm run dev` でブラウザから画面を作るとき）。
- テスト・開発用の操作：
  - 外部変更：`externalWrite(path, text)`、`externalRemove(path)`、`externalRename(from, to)`（`vault-changed`、`external`）
  - Vault の番号：`session`（今の番号。`open_vault` のたびに 1 増える）、`emitEvent(名前, 内容)`（イベントをそのまま送る。前の Vault の番号を付けた遅れたイベントを作るときに使う）
  - 索引：`completeIndexing()`（`autoIndex: false` のとき。既定は `open_vault` の後に非同期で完成）
  - 再走査：`startRescan(reason?)`・`finishRescan()`
  - 失敗の注入：`failNext(command, error)`、`setTrashOutcome(path, outcome)`、`injectSaveRace(path, text)`（`savedWithConflictCopy` を起こす）、`failLinkUpdate(path, reason)`
  - 確かめる：`fileText(path)`（本文）、`rawFile(path)`（BOM を含む中身）、`exists(path)`、`calls`、`openedAttachments`、`revealed`、`openedUrls`
- 実物との違い：`save_attachment` は長い名前を切り詰めない（実物は `.md` で終わらない名前を 252 単位以内にする）。リンク・タグの抽出は簡易版（コードブロック内も拾う、フロントマターのタグは見ない）。指紋の `sha256` は本物の SHA-256 ではない。イベントは同期で届く（実物は非同期。画面のコードは非同期を前提に書く）。移動で更新日時が変わる（実物の Windows では通常変わらないが、`before` と `after` が違う場合の付け替えを確かめられるようにしている）。
