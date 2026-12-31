# 画面内部の共有契約（T03）

- 版：1.8（2026-12-11、TS2。タグのペインの並び順。設計書 12.9。互換を壊さない追加）：2.4 の `indexCache` に `statusChanges`（`status` が変わるたびに 1 増える数）を足した。4 章の担当の表に `src/lib/panes/shared/SortMenu.svelte`（並び順のボタンとメニュー。E2・E4 で共有）を書き足した。1.7（2026-12-11、CN1。ファイル名のコピー。設計書 12.8。互換を壊さない追加。11 章にまとめた。9 章の一部を書き換えた）。1.6（2026-12-09、TB1。表のセルの中のインライン記法。設計書 9.3.1。互換を壊さない追加。10 章にまとめた）。1.5（2026-12-03、CM1。右クリックのメニュー。設計書 12.7。互換を壊さない追加。9 章にまとめた）。1.4（2026-12-01、FM1。ファイルモード。設計書 12.6。互換を壊さない追加。8 章にまとめた）。1.3（2026-11-26、O3。互換を壊さない追加：2.3「保存と読み込み直しの交錯」に 4〜6 を加えた。型は変えていない。2026-11-27、4〜6 を、タブごとの「消失の状態」「付け替えの世代」「通知の世代」の照合として書き直し、7 を加えた。同日、7 の試し直しをやめて 1 回の読み取りの照合に変え、4 を実装に合わせて直した（通知に写すのは 2 つの世代で、消失の状態は処理するときの今の値）。同日、7 の (c) に E8 の予約が続く場合、(e) に保存失敗・競合中の警告の案内を書き足した。同日、7 の (a)〜(e) に、待ちから戻ったときの確かめ直し・応答の直後の同期の照合と反映・E8 の予約の取り消し・読み取り専用のタブの帯を書き足した。版は 1.3 のまま）。1.2（2026-11-17、E3〜E5 の申し送りによる変更：2.4 の `invalidate` の契機に、自分の保存の成功を追加）。1.1（2026-11-17、D3 の申し送りによる変更：`EditorHooks.vaultRoot` の追加、1 章の 5 に D3 の画像表示用の `resolve_link` の例外を追加）。1.0 以降の互換を壊さない変更：2026-11-17 に、`getOutline` からフロントマターの中を除き、`EditorLink.target` の復号の範囲を明記した。1.0（2026-11-16、M1 で確定）。経緯：0.3（0.2 で保存の受付票、読み込み直しでの読み取り専用の切り替え、パスの付け替えの共通処理を追加。0.3 で付け替えを IPC をまたぐ予約（保存の一時停止とパスの予約）に変更。0.4 で読み込み中のタブの扱い（`loadTab`）、移動先の配下の予約、Vault の世代を追加）
- 作成日：2026-11-16
- 対象：D レーン（D1〜D6、エディタ表示）と E レーン（E1〜E9、画面・保存・リンク操作）
- 関連：設計書 4 章・8.2・8.4・9 章・11.4・12 章、S2 の記録（装飾の共通制御）、IPC 契約（T02、`src/lib/ipc/`）

この文書は、画面の中で D レーンと E レーンが共有するもの（共有ストア、エディタ操作の API、ファイルの担当）を決める。型とスタブ（仮実装）は次に置いた。

| 置き場所 | 中身 |
|---|---|
| `src/lib/stores/tabs.svelte.ts` | 開いているタブ（2.2） |
| `src/lib/stores/documents.svelte.ts` | ノートごとの保存状態と編集の版番号（2.3） |
| `src/lib/stores/indexCache.svelte.ts` | 索引のキャッシュ（2.4） |
| `src/lib/stores/unsaved.ts` | 未保存の本文の取り出し（3.3） |
| `src/lib/stores/relocate.ts` | 開いているノートのパスの付け替え（2.5。別名で保存と名前変更・移動の共通処理）と Vault の切り替え（`resetWorkspace`、2.6） |
| `src/lib/stores/loadTab.ts` | 開いたタブへのノートの読み込み（3.7 の 1。移動・Vault の切り替えと交錯しても正しいパスで登録する） |
| `src/lib/stores/paths.ts` | パスの配下判定（比較の規則は `src/lib/ipc/path.ts` に従う） |
| `src/lib/editor/api.ts` | エディタ操作の API の型（3 章） |
| `src/lib/editor/stub.ts` | API のスタブ（3.6） |
| `src/lib/editor/controller.ts` | アプリ全体で使うエディタの置き場所（3.4） |

テスト：`src/lib/stores/stores.test.ts`（ストアの遷移）、`src/lib/stores/relocate.test.ts`（パスの付け替え）、`src/lib/editor/stub.test.ts`（スタブの呼び出しと、ストアとのつながり）。

## 1. 基本の約束

1. **ノートは DocId で識別する。** タブを開いたときに `tabs.open` が `doc-1` のような ID を振る。名前変更・移動でパスが変わっても DocId は変わらない（E8 の付け替えを、パスを鍵にした表の作り直しにしないため）。DocId はアプリを起動している間だけ有効で、保存しない。
2. **1 つのノートは高々 1 つのタブで開く。** 開いているノートをもう一度開くと、既存のタブを前面にする。
3. **パスは大文字・小文字を区別せずに比べる**（設計書 11.3 の 5）。
4. **E レーンは CodeMirror を直接 import しない。** エディタの操作は 3 章の API だけで行う。例外は、E レーンが作って D レーンに渡す CodeMirror の拡張（3.5 の `EditorHooks.extensions`。E7 の `[[` の補完）と、E6 が保存で使う `ChangeSet`（`@codemirror/state`）である。
5. **D レーンはファイル・リンク解決・保存の判断をしない。** リンクのクリック・リンクの存在表示は E7 に問い合わせる（3.5）。例外として、次の 2 つだけは D レーンが IPC を直接呼ぶ。
   - D6 の画像の保存（`save_attachment`）。
   - D3 の画像の表示用の `resolve_link`（`![[画像]]`・`![](画像)` の表示先を求めるだけ）。候補が複数なら最初のものを使い、選ぶ UI は出さない。クリックでの開く・作るの判断はしない（E7）。Vault の絶対パスは `EditorHooks.vaultRoot`（3.5）から得て、asset プロトコルの URL を作る。

## 2. 共有ストア

### 2.1 形と書き換えの規則

- Svelte 5 の `$state` を private フィールドに持つクラスで作り、アプリ全体で 1 つずつの実体（`tabs`、`documents`、`indexCache`）を export する。テストでは `new TabsStore()` などで別に作る。
- 値は getter で読み取り専用として公開する。**読むのは誰でもよい**（コンポーネントの中で読めば変化に追従する）。
- **書き換えはメソッドだけで行い、各メソッドは決めた担当タスクだけが呼ぶ**（ソースのコメントに【E1】のように書いた）。担当以外のタスクが状態を変えたいときは、担当タスクの関数を呼ぶ（例：E7 がノートを開く → E1 の `openNote`）。
- ストアの形（フィールド・メソッド）を変えるときは 5 章の手続きによる。

### 2.2 開いているタブ（`tabs`）

| 値 | 内容 |
|---|---|
| `tabs` | 並び順どおりのタブ `{ docId, path }` |
| `activeDocId` / `activeTab` | 前面のタブ |
| `get(docId)` / `findByPath(path)` / `findUnder(folder)` | 探す（`findUnder` は E2 の削除確認と E8 の付け替えで使う） |

| メソッド | 担当 | 内容 |
|---|---|---|
| `open(path)` | E1 | 開いて前面にする。新しく作ったときだけ `created: true` を返す（前面のタブの右隣に開く）。付け替え先として予約されたパスなら、それを受け持つタブを前面にする。移動中のノート・フォルダの中のまだ開いていないノートなら `{ docId: null, blocked: "relocating" }` を返す（E1 は「移動中です」と知らせ、開かない） |
| `close(docId)` | E1 | 閉じる。前面を閉じたら右隣（無ければ左隣）が前面になる。未保存の確認は先に済ませる |
| `activate` / `activateRelative(±1)` / `move` | E1 | 前面にする、Ctrl+Tab、ドラッグでの並べ替え |
| `clear()` | `relocate.ts` の `resetWorkspace` だけ | タブと予約を消し、Vault の世代（`vaultGeneration`）を進める。E1 は `resetWorkspace` を呼ぶ（2.6） |
| `vaultGeneration` / `isRelocating(path)` / `waitUntilNotRelocating(path)` | 誰でも | Vault の世代、移動中か、移動が終わるまで待つ（`loadTab` が使う） |
| `retarget(docId, newPath)` / `reserve` / `unreserve` | `relocate.ts` だけ | パスの付け替えと、付け替えの間のパスの予約（2.5） |
| `reservationOf(path)` / `reservationsTouching(path)` | 誰でも | 予約を調べる |

### 2.3 ノートごとの保存状態（`documents`）

`DocState` のフィールド：`docId`、`path`、`fingerprint`、`eol`、`bom`、`readOnly`（読み取り専用の理由。null なら編集できる）、`editVersion`、`savedVersion`、`saving`（保存中の受付票。保存中でなければ null）、`phase`、`externalChange`、`lastError`。

**保存の受付票**（`SaveTicket`）：`beginSave` は `{ docId, id, version }` を返す。`id` は保存ごとに重複しない識別子、`version` は保存する版番号。保存の結果（`finishSave`・`failSave`・`markBlocked`）は受付票を添えて知らせ、**受付票が今の保存（`saving`）のものでなければ、古い結果として何も変えずに false を返す**。読み込み直し（`markReloaded`）・ノートを閉じる（`unregister`）で、保存中の受付票は無効になる。

**版番号**（設計書 8.2）：編集のたびに `editVersion` を 1 増やす。`savedVersion` は最後に保存が終わった版。`editVersion !== savedVersion` なら未保存の内容がある（`hasUnsavedChanges`。保存失敗・競合中を含む）。

**保存の段階**（`phase`）と、画面に出す状態（`displayStatus`）：

```
            markEdited（版番号 +1。どの段階でも）
                 │
 idle ──beginSave（受付票）──▶ saving ──finishSave(受付票)──▶ idle（保存中に編集があれば未保存のまま。E6 がもう一度保存）
  ▲                            ├──failSave(受付票)──▶ failed ──beginSave（再試行）──▶ saving
  │                            └──markBlocked(受付票)──▶ conflict / missing ──beginSave（上書き・作り直し・別名）──▶ saving
  └──markReloaded（外部の内容を読み込んだ。未保存の内容は無くなる。保存中の受付票は無効）── 保存中以外の段階から
```

| `displayStatus` | 条件（上ほど優先） | 表示（設計書 8.2） |
|---|---|---|
| `read-only` | `readOnly` が null でない | 読み取り専用 |
| `saving` | `phase` が saving | 保存中 |
| `conflict` / `missing` / `failed` | `phase` がそれぞれ | 競合 ⚠ / 削除された ⚠ / 保存失敗 ⚠ |
| `dirty` | 未保存の内容がある | 未保存 ● |
| `saved` | 上のどれでもない | 保存済み |

| メソッド | 担当 | 内容 |
|---|---|---|
| `register(docId, loaded)` | `loadTab.ts` だけ | ノートを読み込んだ（E1 は `loadTab` を呼ぶ。3.7 の 1） |
| `unregister` | E1 | タブを閉じた |
| `clear` | `relocate.ts` の `resetWorkspace` だけ | Vault の切り替え（2.6） |
| `markEdited(docId)` | E6 | エディタの `change` 通知（origin が user・api）を受けて版番号を 1 増やす |
| `beginSave(docId)` | E6・`relocate.ts` | 保存を始め、受付票を返す。**保存中・一時停止中・読み取り専用なら null**（理由は `saveBlocker`）。E6 は保存中・一時停止中なら `waitUntilSavable` を待ってからもう一度呼ぶ（自動保存・Ctrl+S の要求を失わない） |
| `saveBlocker(docId)` | 誰でも | 保存を今始められない理由（`saving`・`held`・`read-only`） |
| `waitUntilSavable(docId)` / `waitUntilNotSaving(docId)` | E6・`relocate.ts` | 保存を始められるまで／実行中の保存が終わるまで待つ（ノートが閉じられても終わる） |
| `finishSave(受付票, 指紋)` | E6 | 保存の成功。`savedVersion` は受付票の版になる。古い受付票なら false |
| `failSave(受付票, 文言)` | E6 | 保存の失敗（5 秒後の再試行は E6 が行う）。古い受付票なら false |
| `markBlocked(受付票, "conflict" \| "missing")` | E6 | 競合・外部での削除で保存しなかった（設計書 8.4）。古い受付票なら false |
| `isCurrent(受付票)` | 誰でも | 受付票が今の保存のものか |
| `abortSave(受付票, 文言)` | `relocate.ts` だけ | 保存の取りやめ（別名で保存の失敗）。保存済みの版は変えず、段階を `beginSave` の前に戻す |
| `hold` / `release` | `relocate.ts` だけ | 保存の一時停止（`heldBy`）。入力（`markEdited`）は止めない |
| `setExternalChange(docId, bool)` | E6 | 「外部で変更されました」の帯 |
| `markReloaded(docId, loaded)` | E6 | ディスクの内容を読み込み直した |
| `retarget(docId, path, 指紋?)` | `relocate.ts` だけ | パス（と指紋）の付け替え。E6・E8 は 2.5 の `beginMove`・`beginSaveAs` を使う |

`unsaved()` は未保存の内容があるノートの一覧を返す（終了・Vault の切り替え・ごみ箱の確認、全文検索の本文の収集で使う）。

自動保存の時機（2 秒・タブ切り替え・終了・Ctrl+S）、IME 変換中の延期、ChangeSet の合成と原文への当てはめ（S3）、再試行、ダイアログは、すべて E6 が `src/lib/editor/save/` に持つ。ストアは状態だけを持つ。

#### 保存と読み込み直しの交錯（E6 が守る規則）

1. **保存中は読み込み直さない。** 保存中に外部変更の通知を受けたら、その保存の結果を待ってから扱う（保存が競合で終われば 8.4 の競合処理に入り、成功すれば通知は自分の書き込みか、次の保存で競合として見つかる）。競合ダイアログの「外部の内容を読み込む」は `phase` が conflict のときにしか出ないので、保存中には起きない。
2. ストアは保険として、保存中に `markReloaded` が呼ばれても矛盾しないようにしてある。保存中の受付票を無効にし、その保存の成功・失敗の通知は無視される（古い指紋を採らない。新しい保存を二重に始めさせない）。この場合、ディスクには古い保存の内容が書かれている可能性があるが、ストアの指紋は読み込み直した時点のものなので、次の保存は競合として検出され、内容は失われない。
3. **E6 が持つ保存の基準（S3 の原文 `Original` と、それ以降の変更の ChangeSet）は、ストアの状態と同じ時点で切り替える。**

| 時点 | ストア | E6 の基準 |
|---|---|---|
| ノートを開いた | `register` | 原文 ＝ 読み込んだ内容、変更 ＝ 空 |
| `change`（user・api） | `markEdited` | 変更に合成する |
| `beginSave` | 受付票を受け取る | そのときの原文と変更から保存する内容を作り、受付票と組にして覚える。以後の変更は「保存開始後の変更」として別に合成する |
| `finishSave` が true | 保存済みの版を更新 | 原文 ＝ 保存した内容（`rebase`）、変更 ＝ 保存開始後の変更 |
| `failSave`・`markBlocked` が true | 段階を変える | 原文はそのまま、変更 ＝ 保存開始時の変更と保存開始後の変更を合成したもの |
| 結果の通知が false（古い受付票） | 何も変わらない | 何も変えない（その受付票と組の情報を捨てる） |
| `markReloaded` ＋ `replaceDocument` | 読み込み直した | 原文 ＝ 読み込み直した内容、変更 ＝ 空。覚えている受付票は捨てる。`reload` の change は合成しない |
| 別名で保存の成功（2.5） | `handle.commit` の結果が ok（付け替えと `finishSave`） | `finishSave` が true のときと同じ |
| 別名で保存の失敗・付け替えの失敗（2.5） | `handle.abort`、または `handle.commit` の結果が ok でない（`abortSave`） | `failSave` が true のときと同じ（原文はそのまま、変更はすべて残す） |

4. **外部変更の通知は、受けたときの Vault の番号・タブのパス・2 つの世代を持って処理する（1.3、O3。2026-11-27 に実装に合わせて書き直した）。** E6 は通知をタブごとに受けた順に処理する。タブごとに **通知の世代**（そのタブの通知を受けるたびに増える）と **付け替えの世代**（別名で保存がタブを付け替えるたび・E8 の移動で付け替えるたびに増える）を 1 か所で持ち、通知には受けたときの Vault の番号（`session`）・タブのパス・この 2 つの世代を写す。**消失の状態**（5）は通知に写さず、処理するときにタブの今の値を見る（同じ配列で先に処理した `removed` が立てた消失の状態を、続く `created` が見られるように）。保存の終わりを待った後と、読んだ内容を採る直前に、今の Vault の番号・タブのパス・付け替えの世代と照合し、違えば何もしない（別名で保存の書き込みの間に届いた元のパスの削除・変更を、付け替えた後の新しいパスのタブに当てはめない。`a.md` → `b.md` → `a.md` と別名で保存して元のパスに戻っても、前の `a.md` についての通知を当てはめない）。アプリでの名前変更・移動（E8）は同じファイルが移るだけなので、E8 が `onRetargeted`（E6 の `handleRetargeted`）で知らせたら、処理を待っている通知のうち移動元についてのものを、移動後のパスと新しい付け替えの世代に明示的に引き継ぐ。あわせて、通常の状態のタブの指紋が移動の後の指紋（`MovedNote.after`）と違うか、`after` の更新日時が空なら、移動後のパスを 6 と同じ規則で読んで確かめる。移動の前か途中に外部が書き換えたか、移動の直後の内容を読めなかったからである（移動後のパスの `modified` は、付け替えより先に届くと、そのパスのタブがまだ無いので使われない。大文字・小文字だけの名前変更では、移動元のタブが受ける）。別名で保存が付け替えに成功したら、元のパスについての消失の状態と、待っている「上書き」「作り直し」の指定は捨てる。
5. **ファイルの消失は、外部の通知と保存の結果のどちらで知っても同じに扱う（1.3、O3）。** 外部の `removed`・`renamed`（移動元）に加え、`save_note` が `missing` を返したときも、そのパスのファイルが無いと記録する。その後、そのパスにファイルがあることを示す通知（`created`・`modified`・`renamed` の移動先。配下を含む）が届いたら、種類によらず「再び現れた」として扱う。ただし指紋を持たない `created`・`renamed` の移動先（フォルダの移動を含む）は、目的のノートがあるとは限らないので、そのパスを読んで確かめてから扱う（無ければ何も変えない：消失の状態・消失の問い・帯はそのまま（2026-11-27）。そのパスにノートでなくフォルダがある `wrongKind` も無いものとして扱う）。消失の状態を外すのは、ファイルがあると確かめたとき（読み込み直せた・保存できた・読んで確かめた）だけで、再出現の読み込み直しが同じタブの後の通知で無効になったら、消失の状態は残し、後の通知の処理が改めて再出現として扱う。再出現の扱い：消失で止まっている（`missing`）なら、尋ねている消失の選択を取り下げ（`SaveUi.withdrawMissing`）、帯を「外部で変更された」にし、前の指紋を `expected` にして保存し直す（ファイルが違えば `conflict` になり、エディタの本文とディスクの本文の両方を保ったまま競合として尋ねる）。未保存の内容が無ければ、確かめで読んだ内容をそのまま採用する（7）。その通知より後に同じタブの通知が届いていれば、後の通知に任せる。消失の選択は、そのタブの処理を待っている通知を済ませてから尋ねる（取り下げる前の古い問いを出さない）。移動先を示す帯（`renamed`）が出ているタブでは、後から届いた外部の `renamed` の移動元が帯の移動先と同じか、その上のフォルダなら、帯の移動先を新しい名前に替える（WX7、2026-12-31）。タブの処理の列の中で替え、通知の世代は進めない。帯を閉じた後と、ファイルが再び現れた後は何もしない。名前変更でタブのパスから離れたノートのタブは、元のフォルダの `renamed` の移動元としても `removed` の対象としても扱わず、帯の移動先だけを上と下の規則で替える（WX8、2026-12-31）。移動先がタブのパスに戻る `renamed` が届いたら、読んで確かめる前でも、それより後の元のフォルダの `renamed` は移動元として扱う。帯の移動先かその上のフォルダについて、`removed`（`origin` によらない）かアプリの `renamed` の移動元が届いたら、それより後の `renamed` では替えない。このうち外部の `removed` では、帯を「削除された」（`removed`）にする（WX8）。その後、同じパスにノートの外部の `created` か `renamed` の移動先が届いたら、帯を移動先を示すものに戻す。上のフォルダが外部の `created` か `renamed` の移動先として届いたら、帯の移動先を `readNote` で読み、無い（`notFound`・`wrongKind`）のでなければ戻す。読む間に帯や移動先が変わっていれば、何もしない。外部の `removed` で消えたと分かっているノートのタブに、元のフォルダの外部の `renamed` が届いたら、帯を変えず、新しい名前の下のパスを、無くなった移動先として扱う。移動先を示す帯に戻す条件は、上の規則と同じである。その前に、タブのパスにノートがあることを示す外部の通知（`modified` と、ノートの `created`・`renamed` の移動先）が届いていれば、読んで確かめる前でも、`renamed` の移動元として扱う（WX10、2026-12-31）。通知を受けて帯の種類か移動先を替えたら、尋ねている消失の選択の移動先も `SaveUi.updateMissing` で同じ値にする（`renamed` でなければ null）。問いは閉じず、答えも変えない（WX9、2026-12-31）。
6. **消失中でないタブのパスに `created`・`renamed` の移動先が届いたら、そのパスを読んで指紋を比べる（1.3、O3）。** OneDrive がほかの PC の変更を名前変更での置き換えとして届ける場合に備える。指紋がタブの基準と同じなら何もしない（開いた直後に遅れて届いた `created` など）。違えば `modified` と同じに扱う（未保存の内容が無く通常の状態なら、読んだ内容をそのまま採用する。あれば帯を出し、次の保存で `conflict`）。読む間に、通知の対象がこのタブでなくなった（4 の照合）、同じタブの後の通知が届いた、保存が始まった・済んだ（段階・指紋が変わった）、無かった（`notFound`・`wrongKind`）、のどれかなら、読んだ結果を採らない（後の通知の処理か、保存の競合の判定に任せる）。読めなかったときは 7 に従う。
7. **通知を受けて読むのは 1 回だけで、試し直さない（1.3 の書き足し。2026-11-27。前の版の「500 ミリ秒おきに 3 回まで試し直す」はやめた）。** 置き換え・再出現の確かめと、通知による自動の読み込み直し（5・6 と `modified`）は、次の規則の 1 回の読み取りで行う。(a) 保存中・アプリでの移動の予約中（E8 の確定前）は読み始めない。待ちから戻るたびに、保存の状態（待ちが解けた直後に保存が始まっていないか）・移動の予約・通知がまだ最新か（通知の世代）・このタブに当てはまるか（4 の照合）を確かめ直してから読み、古ければ黙ってやめる。(b) 読み取りに使うパス・付け替えの世代・通知の世代・Vault の番号・タブの指紋（保存の基準）・編集の版は読み始めに固定する。(c) IPC の応答（失敗を含む）を受けたら、その直後に同期的に、固定した値とタブ・通知の今の値（Vault の番号・パス・2 つの世代）、保存の状態（保存中でない・指紋が変わっていない）を照合する。応答のときに移動の予約中なら、応答を保ったまま採用を保留し、予約が解けるのを待つ。待ちから戻るたびに対象のタブと今の予約を確かめ直し、予約が続く間（取り消しの直後に次の予約が入った場合を含む）は待ち続けてから照合する：実際に付け替えられた（E8 で通知が引き継がれた）なら移動後のパスで読み直し、取り消されたなら手元の応答をそのまま照合して使う（同じパスを読み直さない）。それ以外の食い違いは黙ってやめる。(d) 照合を通った内容は二度読まずにそのまま使う（読む間に入力があれば採らずに帯を出す）。照合から本文の採用・警告・帯・消失の問いの取り下げ・保存し直しまでは、await をはさまない同じ同期の区間で行う（2026-11-27）。(e) 読めなければ（`notFound`・`wrongKind` は「無い」として扱い 5・6 に従う）、すぐに共通の警告（外部で変更されたかもしれないが読み込めなかった）を出し、帯を「外部で変更された」にする。警告の文は、そのとき帯に出ている操作を案内する（帯と同じ名前の定数 `BANNER_ACTIONS` を使う：保存失敗中は「今すぐ再試行」、競合中は「どちらを残すか選ぶ…」、消失で止まっている間は消失の問いを残して「対処を選ぶ…」、それ以外は「今すぐ確かめる」）。外部変更の帯は読み取り専用のタブにも出す。帯の「今すぐ確かめる」（E6 の `checkExternal`）は、未保存の入力が無く通常の状態のタブなら、読み取り専用かどうかによらずディスクを読み込み直し（読めるようになった本文を反映し、読み込んだ結果で読み取り専用の状態も更新する）、未保存の入力があれば保存を試して、ディスクが違えば入力を保ったまま競合の確認へ進む。

### 2.4 索引のキャッシュ（`indexCache`）

| 値 | 内容 |
|---|---|
| `status` | `closed`（Vault 未オープン）／`building`（初回の作成中）／`ready`／`rescanning`（あふれによる再走査中） |
| `usable` | `status` が `ready` か。false の間、検索・タグ・バックリンクのペインは「索引を作成中」と出す（設計書 11.1） |
| `generation` | 索引が変わるたびに 1 増える |
| `statusChanges` | `status` が変わるたびに 1 増える（1.8。TS2）。`invalidate` だけでは増えない。ペインが自分で覚えた前の結果（タグのペインの取り直しの間に出す前の一覧。設計書 12.9.4）が、同じ索引の状態の間のものかを見分ける（再走査・Vault の開閉の後は使わない） |
| `noteNames` / `tags` / `backlinksOf(path)` | 取得済みの結果（未取得なら null） |

**古い結果を捨てる約束**：各ペインは IPC を呼ぶ前に `generation` を覚え、結果を `set*` に渡すときにそれを添える。その間に `generation` が変わっていれば、`set*` は結果を捨てて false を返す（取り直す）。`generation` が変わると、覚えている結果はすべて null に戻る。

| メソッド | 担当 | 内容 |
|---|---|---|
| `setStatus` | E1 | `index-ready`・再走査の開始と終了のイベント、Vault を開く・閉じる |
| `invalidate` | E1 | `vault-changed` を受けた。または E6 の保存管理の `onSaved`（`save_note` が `saved`・`savedWithConflictCopy` を返した。タブの受付票の成否によらない）を受け、保存を始めたときの Vault の番号が今の Vault と一致した（`save_note` は `vault-changed` を出さないため） |
| `setNoteNames` | E7 | 補完とリンクの存在表示に使う。入れたら `refreshDecorations` を呼ぶ |
| `setTags` | E4 | タグの一覧 |
| `setBacklinks` | E5 | 前面のノートのバックリンク（1 ノート分だけ覚える） |

`rescanning` の間はリンクの一括書き換えを受け付けない（設計書 8.5）。E2・E9 は `status` を見てボタンを無効にする。

### 2.5 パスの付け替え（`relocate.ts`）

開いているノートのパスが変わる操作は 2 つある。どちらも **同じ DocId のタブのまま**、タブ（`tabs.retarget`）・保存状態（`documents.retarget`）・エディタのパス（`setDocumentPath`）を一度に付け替える。未保存の内容と元に戻すの履歴は保つ。ディスク上のファイルには触れない。`ctx` はアプリ全体のものを `sharedRelocateContext()` で取る（テストでは別に作る）。

どちらも IPC をまたぐので、**IPC の前に予約を取り、IPC の結果を受けて一度だけ確定するか取り消す**。予約は次の 2 つで、どちらも `relocate.ts` だけがかけ・解く。

- **保存の一時停止**（`documents.hold`）：その間 `beginSave` は null を返す（`saveBlocker` が `held`）。入力は続けられる。E6 は `waitUntilSavable` を待って保存をやり直す。
- **パスの予約**（`tabs.reserve`）：付け替え先（`exact`）を開こうとすると、付け替え中のタブを前面にする。移動元と移動先（どちらも `under`。フォルダなら配下ごと）のまだ開いていないノートを開こうとすると拒否する（`blocked: "relocating"`）。予約と重なる場所への移動・別名で保存は `busy` になる。
- 予約・ハンドルは、始めたときの Vault の世代を覚える。Vault が切り替わった後は、`commit`・`release`・`abort` は何も変えない（2.6）。

#### 名前変更・移動（E8。設計書 11.4 の 3）

```
r = await beginMove(ctx, from, to)        // ① 予約を取り、実行中の保存の終わりを待つ
if (!r.ok) → 中止して知らせる（busy・target-open）
res = await rename_entry(from, to, …)     // ② IPC。この間の自動保存・Ctrl+S は始まらず、待たされる
成功 → r.lock.commit(移動後の指紋)          // ③ 一度だけパスを確定し、予約を解く → 待っていた保存が新しいパスで始まる
失敗 → r.lock.release()                    // ③' パスは変えずに予約を解く → 待っていた保存が元のパスで始まる
```

- ① で、移動元の配下で開いているすべてのタブ（ファイルの移動なら 1 つ、フォルダなら `tabs.findUnder(from)` の全部。**`read_note` を待っている読み込み中のタブを含む**）を **同じ予約** の対象にする。保存の一時停止をかけてから、実行中の保存の終わりを待つ（一時停止を先にかけるので、待つ間に新しい保存は始まらない）。
- 移動元（`from`）と移動先（`to`）は、開いているノートが 0 件でも配下ごと予約する。対象のタブには付け替え先の `exact` 予約もかける（開こうとすると、そのタブが前面になる）。予約は `commit`・`release` で解く。
- 読み込み中のタブは、`commit` でタブのパスだけを付け替える。`loadTab` は移動中の応答を採用せず、移動が終わってからタブの今のパスで読み直す（3.7 の 1）。
- ①は、移動の確認ダイアログ（リンクの件数の表示など）で了承を得た後、`rename_entry` を呼ぶ直前に呼ぶ。確認ダイアログを出している間は予約しない（保存を長く止めないため）。
- `commit`・`release` は、どちらか一度だけ効く（2 回目以降は何もしない）。予約の間にタブが閉じられたノートや、別名で保存で移動元の外へ出たノートは付け替えない。
- E8 は、`rename_entry` が例外・エラーのどちらで終わっても必ず `release` を呼ぶ（`try`／`finally` で）。

| ① の結果 | 意味と E8 の扱い |
|---|---|
| `ok` | 予約できた。`lock.docIds` が対象のノート |
| `busy` | 移動元・移動先に、別の付け替え（移動・別名で保存）が進行中。終わってからやり直すよう知らせる |
| `target-open` | 移動先のパス（配下を含む）を、対象外の別のタブで開いている（`otherDocId`）。移動先にファイルが無い前提なので通常は起きない。起きたら矛盾として知らせて中止する |
| `vault-changed` | 実行中の保存を待つ間に Vault が切り替わった。何もしない |

#### 別名で保存（E6。設計書 8.2・8.4）

```
r = await beginSaveAs(ctx, docId, 新パス)   // ① 保存先のパスを予約し、実行中の保存・移動の終わりを待って受付票を取る
if (!r.ok) → 知らせる（target-open・same-path・read-only・busy・not-open）
res = await 新パスへの書き込み（r.handle.ticket.version の内容）   // ② IPC。元のファイルは変えない
成功 → c = r.handle.commit(指紋)            // ③ 付け替えと保存の完了を一度に行い、予約を解く
        c.ok でなければ回復（下）
失敗 → r.handle.abort(文言)                 // ③' 保存を取りやめ、予約を解く
```

- ① の後、保存先のパスは予約されているので、ファイルツリーなどから開こうとすると、別名で保存しているタブが前面になる（別のタブでは開けない）。受付票がある間は、そのノートのほかの保存も始まらない。
- **付け替えに失敗したときの回復**（`commit` の結果が ok でない）：書き込みの間にノートが閉じられた（`not-open`）か、読み込み直された（`stale-save`）。受付票が今のものなら `abortSave` で終わらせ、段階を別名で保存の前（例：競合）に戻す。**元のパスは保存済みにしない**（未保存の内容は残り、もう一度保存・別名で保存できる）。予約は解く。E6 は `createdFile`（できた新しいファイル）を知らせる。
- 書き込みの失敗（`abort`）も、同じく段階を元に戻し、文言を `lastError` に入れる。元のパスへの自動の再試行はしない（段階が `failed` にならない）。

| ① の結果 | 意味 |
|---|---|
| `target-open` | 保存先のパスを別のタブで開いている（`otherDocId`）。何も変えない。自動ではどちらのタブも閉じない。別名の選び直しを求める（そのタブを先に閉じる場合は、そのタブの未保存の確認を通す） |
| `same-path` | 今のパスと同じ（大文字・小文字だけの違いを含む） |
| `busy` | 保存先が移動中の場所と重なる、または別の別名で保存の保存先として予約されている |
| `read-only`・`not-open` | 読み取り専用・開いていない |
| `vault-changed` | 実行中の保存を待つ間に Vault が切り替わった。何もしない |

`commit` の結果の `vault-changed` は、書き込みの間に Vault が切り替わったことを表す（新しいファイルはできている。旧 Vault のタブは無いので、`createdFile` を知らせるだけ）。

### 2.6 Vault の切り替え（`resetWorkspace`）

E1 は、別の Vault を開くとき（未保存の確認を済ませた後）に `resetWorkspace(ctx)` を呼ぶ。`tabs.clear`・`documents.clear` を直接呼ばない。

- タブ・保存状態・パスの予約・保存の一時停止をすべて消し、エディタのノートを閉じ、Vault の世代を 1 進める。
- 旧 Vault で待っていた処理（`beginMove`・`beginSaveAs`・`loadTab`・E6 の `waitUntilSavable`）は終わり、`vault-changed`（E6 の待機は、ノートが無くなったことで終わる）になる。旧 Vault の予約・ハンドル（`MoveLock`・`SaveAsHandle`）は、その後に `commit`・`release`・`abort` を呼んでも何も変えない。
- DocId・受付票の識別子は Vault をまたいで重複しないので、旧 Vault の DocId・受付票が新 Vault のノートを指すことはない。

### 2.7 共有ストアのその他

- ファイル一覧（ツリー）は E2 が自分のフォルダに持つ（共有しない）。ほかのタスクが必要になったら 5 章の手続きで共有ストアに移す。
- ペインの開閉・幅は設定（C1）と E1 が持つ。

## 3. エディタ操作の API

型は `src/lib/editor/api.ts` の `EditorController`。1 つの画面（EditorView）の中で、開いているノートごとの状態（本文・選択範囲・元に戻すの履歴）を切り替えて表示する。**前面に出ていないノートも状態を保ち、`getText`・`applyEdits`・`getOutline` が使える**（E9 が開いているが裏にあるノートのリンクを書き換えるため）。

### 3.1 位置の約束

- 「文書」はエディタが持つ本文で、改行を LF 1 文字に揃えたもの（`getText` の戻り値）。BOM は含まない。
- 文書上の位置（`from`・`to`）は、その文字列の UTF-16 の位置（0 始まり）。
- 行番号・列番号は 1 始まり。
- IPC の「行番号と一致文字列」（設計書 7 章）から文書上の位置を求めるのは、呼び出し側（E3）。全角・半角の違い（NFKC）による探し直しも E3 が行い、求めた範囲を `reveal` に渡す。

### 3.2 操作

| 操作 | 呼ぶタスク | 内容 |
|---|---|---|
| `mount(parent)` | E1 | 画面の要素に取り付ける |
| `openDocument(docId, { text, path, readOnly })` | E1 | ノートを開く（状態を作る。前面には出さない） |
| `showDocument(docId)` | E1 | 前面に出す（タブの切り替え） |
| `closeDocument(docId)` | E1 | 閉じる |
| `getText(docId)` | E3・E6・E9 ほか | **未保存の本文を取り出す**（開いていなければ null） |
| `applyEdits(docId, edits, { userEvent })` | E7・E9 ほか | **編集を当てはめる**。1 回の呼び出しが 1 つの transaction（元に戻す 1 回で戻る）。各編集の位置は呼び出し前の文書に対する位置で、互いに重ならないこと。`expect`（今そこにあるはずの文字列）を付けると、1 つでも違えば何も変えずに `mismatch` を返す。IME 変換中は `composing` を返す（変換の終了の通知を待って呼び直す） |
| `replaceDocument(docId, { text, readOnly })` | E6 | 外部の内容で差し替える。**読み取り専用かどうかも読み込み直した結果で切り替える**（編集できる⇔読み取り専用の両方向。設計書 8.1 の 2）。カーソル位置はできるだけ保ち、元に戻すの履歴は消す。IME 変換中なら変換を打ち切る |
| `setDocumentPath(docId, path)` | `relocate.ts` だけ | パスの付け替え（相対パスの画像の表示し直し）。E6・E8 は `beginMove`・`beginSaveAs` を使う |
| `reveal(docId, { line } \| { from, to? })` | E3・E5・E7 | **指定位置へ移動する**。前面に出し、カーソル（または選択範囲）を置き、見える位置へスクロールしてフォーカスする |
| `getCursor()` | E1 | ステータスバーの「行・列」 |
| `getOutline(docId)` | E5・E7 | エディタの構文木から作った見出しの一覧（アウトライン、見出しへの移動）。フロントマター（先頭の `---` で囲まれた YAML）の中は、Rust の索引と同じく本文として解析しないので含まない |
| `isComposing(docId)` | E6 | IME 変換中か |
| `setSourceMode(on)` / `sourceMode` | E1 | ソース表示の切り替え（Ctrl+E） |
| `refreshDecorations()` | E7 | リンクの存在表示などを作り直させる |
| `focus()` | E1 | 前面のノートにフォーカス |
| `subscribe(listener)` | E1・E5・E6 | 通知を受け取る（3.3） |

「ノートを開く」の一連の手順（IPC で読む → ストアに登録 → エディタで開く → 前面に出す → 移動）は、E1 が `src/lib/shell/openNote.ts` に `openNote(path, target?)` としてまとめる。E2・E3・E4・E5・E7 はこれを呼ぶ。

### 3.3 通知（`EditorEvent`）

| 種類 | 内容 | 主な受け手 |
|---|---|---|
| `change` | 文書が変わった。`changes` は変更前の文書に対する CodeMirror の `ChangeSet`。`origin` は `user`（利用者の入力。D レーンのチェックボックス・画像の挿入を含む）、`api`（`applyEdits`）、`reload`（`replaceDocument`） | E6（user・api で `markEdited`、ChangeSet を合成して保存に使う。reload は版番号を増やさない） |
| `composition` | IME の変換に入った・抜けた | E6（保存の延期と待ち時間の数え直し） |
| `cursor` | 前面のノートのカーソルが動いた | E1（ステータスバー） |
| `outline` | アウトラインが変わった（構文解析が進んだときを含む） | E5 |
| `shown` | 前面のノートが変わった | E1・E5 |

通知は同期的に、変更を当てはめた直後に出す。`change` は前面に出ていないノートの変更でも出す。

全文検索に渡す未保存の本文は `collectUnsavedTexts(documents, editor)`（`src/lib/stores/unsaved.ts`）で集める（設計書 11.5）。未保存のノートだけを、パスと LF の本文の組で返す。

### 3.4 エディタの置き場所（`controller.ts`）

- E レーンは `getEditor()` でエディタを取り出して使う。既定はスタブ。
- **本物の生成関数は D1 が作り**（`createCodeMirrorController(hooks)` のような関数）、**起動時に `setEditor` を呼ぶのは E1**（どのノートも開く前に 1 回だけ。E1 の初期化処理に置く）。
- テストでは `setEditor(new StubEditorController())` で差し替え、終わったら戻す。

### 3.5 E レーンから D レーンへ渡すもの（`EditorHooks`）

D1 の本物を作るときに 1 回だけ渡す。E7 ができるまでは、何もしない仮のもの（`linkStatus` は常に `unknown`、`extensions` は空。`vaultRoot` だけは E1 が `workspace.vault.root` を返すものにする）を渡す。

| 項目 | 作る | 呼ぶ | 内容 |
|---|---|---|---|
| `onLinkActivate(docId, link, { ctrlKey })` | E7 | D2 | リンクがクリックされた。`link` は種類（wiki・embed・markdown・external）、リンク先、見出し、範囲。開く・作る・候補選択・`open_external`・禁止スキームの判断はすべて E7 |
| `linkStatus(docId, link)` | E7 | D2 | 存在する／未作成／不明（L-04）。装飾を作るときに同期的に呼ぶので、`indexCache.noteNames` だけを見て即座に返す |
| `extensions` | E7 | D1 | `[[` の補完など、E レーンが足す CodeMirror の拡張 |
| `vaultRoot()` | E1 | D3 | 開いている Vault のフォルダの絶対パス（開いていなければ null）。画像の URL（asset プロトコル）を作るときに呼ぶので、呼んだ時点の値（`workspace.vault.root`）を返す。E1 は `src/lib/shell/editorSetup.ts` の `createAppEditorHooks()` で作り、E7 の本物の `EditorHooks` に替えた後もこの項目は E1 の値を使う。`noopEditorHooks` は null（画像は「Vault を開いていません」と表示） |

### 3.6 スタブ（`stub.ts`）

`StubEditorController` は画面を持たず、本物と同じ `@codemirror/state` の `Text`・`ChangeSet` で本文と変更を持つ。E レーンは D1 を待たずに、このスタブで開発・単体テストができる（E6 の保存処理も本物の ChangeSet で試せる）。

- 本物との違い：画面・装飾・元に戻すの履歴は無い。アウトラインは ATX 見出しを行単位で拾うだけ（コードブロックの中は除く）。
- テスト用の操作：`simulateInput`（利用者の入力。origin user）、`simulateComposition`（IME の変換）、`revealLog`、`refreshCount`、`getPath`、`mountedOn`、`focused`。
- D1 は本物を作ったら、`stub.test.ts` と同じ観点のテストを本物にも当て、振る舞いがスタブと違わないことを確かめる。

### 3.7 代表的な流れ

1. **ノートを開く**（E1）：`tabs.open(path)`（`blocked` なら「移動中です」と知らせて終わる）→ `created` なら `await loadTab(ctx, docId, read_note)` → `editor.showDocument`（→ 移動先があれば `editor.reveal`）。
   - `loadTab` は `read_note` の応答を待つ間の移動・タブを閉じる・Vault の切り替えを確かめ、移動していればタブの今のパスで読み直してから `documents.register` と `editor.openDocument` を行う。E1 は `read_note` の後に自分で `documents.register` を呼ばない。
   - 結果が `closed`・`vault-changed` なら何もしない。`read-failed` ならタブを閉じて知らせる。
2. **編集と保存**（E6）：`change`（user）→ `documents.markEdited` → 待ち時間の後 `beginSave`（受付票。null なら `waitUntilSavable` を待ってやり直す）→ ChangeSet を原文に当てはめて `save_note` → 受付票を添えて `finishSave` / `failSave` / `markBlocked`（false なら結果を捨てる）。`finishSave` の後も未保存なら、もう一度保存する。
3. **外部変更**（E6）：保存中なら保存の終了を待つ。未保存の内容が無ければ `read_note` → `documents.markReloaded` → `editor.replaceDocument(docId, { text, readOnly })`。あれば `setExternalChange(true)`。
4. **名前変更・移動**（E8）：2.5 の手順（`beginMove` が実行中の保存を待ち、確定まで新しい保存を止める）。
5. **別名で保存**（E6）：2.5 の手順。
6. **リンクの書き換え**（E9）：開いているノートは `getText` でリンクの位置を求め、`expect` 付きで `applyEdits`。`mismatch`・`composing` は失敗・再試行の一覧に入れる。保存は通常の自動保存に任せる。
7. **検索結果へ移動**（E3）：`openNote(path)` → `getText` で行の中の位置を探し直す（NFKC を含む）→ `reveal(docId, { from, to })`。見つからなければ `{ line }` で行の先頭へ。

## 4. ファイルの担当

「作る」タスクがそのファイル・フォルダを作り、以後も変更する。共通部分（★）の変更は 5 章の手続きによる。

| ファイル・フォルダ | 作る・持つ | 備考 |
|---|---|---|
| `src/lib/ipc/` | T02（C） | IPC の型とモック。画面側はここ経由でだけ Rust を呼ぶ |
| ★ `src/lib/stores/` | T03（C） | 共有ストアとパスの付け替え（`relocate.ts`）。メソッドの呼び出しは 2 章の担当表に従う |
| ★ `src/lib/editor/api.ts`・`stub.ts`・`controller.ts` | T03（C）→ 以後は D1 が持つ | 変更は E レーンの合意を取る |
| `src/lib/editor/setup.ts`、`codemirror.ts`（本物の `EditorController`）、`EditorPane.svelte`、`search.ts`（ノート内検索の日本語化） | D1 | |
| ★ `src/lib/editor/livepreview/` | D1 | 装飾の共通制御（S2 の `src/livepreview/` を移す）。D2・D3 は登録するだけ |
| `src/lib/editor/syntax/` | D1 | `[[ ]]`・`![[ ]]`・`$` の構文拡張。フロントマター（`frontmatter.ts`）は D2 が追加した |
| `src/lib/editor/decorators/inline/` | D2 | リンクの装飾では `EditorHooks.linkStatus` を呼ぶ |
| `src/lib/editor/decorators/block/`、`widgets/table.ts`・`image.ts`・`code.ts` | D3 | |
| `src/lib/editor/widgets/math.ts`・`mermaid.ts` | D4 | |
| `src/lib/editor/widgets/checkbox.ts` | D5 | |
| `src/lib/editor/paste.ts` | D6 | `save_attachment` を直接呼ぶ |
| `src/lib/editor/save/` | E6 | 自動保存・版番号の運用・ChangeSet の当てはめ（S3 の `eol.ts` を移す）・競合と未保存のダイアログ |
| `src/lib/editor/links/` | E7 | `EditorHooks` の実装、`[[` の補完、リンク解決の呼び出し |
| `App.svelte`、`src/lib/shell/` | E1 | 3 ペイン、タブ、ステータスバー、キー操作、通知、`openNote.ts`、エディタの差し替え |
| `src/lib/contextMenu/` | CM1（画面全体で共有。9 章） | 右クリックのメニューの部品と状態、画面全体の取り消し（`guard.ts`）、クリップボードを読み書きする唯一の場所（`clipboard.ts`）、名前のコピー（`copyName.ts`。1.7） |
| `src/lib/editor/contextMenu.ts` | CM1（D レーンのエディタの拡張） | エディタの右クリックのメニュー。`decorations.ts` に入れる |
| `src/lib/panes/fileTree/` | E2 | ファイル操作の画面と確認ダイアログ |
| `src/lib/panes/search/` | E3 | |
| `src/lib/panes/shared/SortMenu.svelte` | E2・E4（1.8。TS2） | 並び順のボタンとメニュー（ファイルツリー 12.5・タグのペイン 12.9）。選択肢とメニューの `aria-label` を引数で受け取る。動きを変えるときは両方のペインの試験を通す |
| `src/lib/panes/tags/` | E4 | |
| `src/lib/panes/backlinks/`・`outline/` | E5 | |
| `src/lib/rename/` | E8・E9 | `retarget.ts` は E8、リンク一括更新の画面は E9 |
| `package.json`・`package-lock.json` | 依存を足すタスク | 衝突しやすいので、依存の追加は単独のコミットにし、マージ時に `npm install` で lock を作り直す |
| `vite.config.ts`・`eslint.config.js`・`tsconfig.json` | C レーン | 変更が必要なときも C レーンが変える |

設計書 4 章との違い：`editor/save.ts`・`editor/wikilink.ts` は、D・E の境界をはっきりさせるため、それぞれ `editor/save/`（E6）と `editor/syntax/`（D1）・`editor/links/`（E7）のフォルダに分けた。`panes/` はペインごとのフォルダにした。

## 5. 契約の変更の手続き

- 共有ストア・エディタ API の型を変えるときは、型とスタブとテストを同じコミットで直し、関係するレーン（D・E）に知らせる（実装計画 7 章「契約が途中で変わる」）。
- メソッドの担当を変える・増やすときは、この文書の担当表とソースのコメントを同時に直す。
- 互換を壊さない追加（省略できる引数、新しい通知の種類）は、知らせるだけでよい。

## 6. T02（IPC 契約）との統合

T02 のマージ後、仮の型（`ipcPlaceholders.ts`）を削除し、`src/lib/ipc/generated/contract.ts` の型を直接使う形にした。

| 仮の型 | 本物の型 | ストアでの扱い |
|---|---|---|
| `NotePath` | `VaultPath` | 比較は `sameVaultPath`、配下の判定は `stores/paths.ts` の `isUnderVaultPath`（どちらも `vaultPathKey` による） |
| `Fingerprint` | `Fingerprint`（`modified` は文字列） | 中身を解釈せず、受け取った値をそのまま持って `save_note` に返す |
| `EolKind` | `EolCounts` | `DocState.eol` に数をそのまま持つ。表示の分類は `eolKind(eol)`（`lf`・`crlf`・`cr`・`mixed`・`none`）で導出する |
| `ReadOnlyReason` | `ReadOnlyReason`（`invalidUtf8`・`loneCr`） | そのまま |
| `LoadedNote` | `NoteContent`（`read_note` の戻り値） | `loadTab` が `register` に、E6 が `markReloaded` にそのまま渡す |
| `TagCount` | `TagEntry`（`notes` を含む） | `notes` も捨てずに持つ |
| `Backlink` | `LinkSource`（`path`・`links`） | そのまま |
| `string[]`（ノート名） | `NoteName[]`（`name`・`path`） | そのまま |
| `UnsavedText` | `UnsavedNote` | `collectUnsavedTexts` が返す |

**読み込みの情報を E6 に渡す経路**：`read_note` の `NoteContent` は `loadTab`（読み込み直しは E6 の `markReloaded`）で共有ストアに入る。指紋・BOM・改行の数・読み取り専用の理由は `DocState` に、本文（BOM を除き、改行は原文のまま）は `documents.loadedText(docId)` に入る。E6 は原文を **`createOriginal(documents.loadedText(docId), doc.bom)`** で作る（`parseOriginal` に渡さない。`docs/contracts/ipc.md`）。エディタには同じ本文を `openDocument`／`replaceDocument` で渡し、エディタは改行を LF に揃えて持つ。

## 8. ファイルモード（1.4。FM1、設計書 12.6）

ファイルモードのウィンドウ（ラベル `file`）でも、共有ストア（`tabs`・`documents`）・エディタ操作の API・保存管理（E6）を
そのまま使う。違いは次の差し込み口だけで、Vault モードの動きは変えない。

| 置き場所 | 内容 |
|---|---|
| `src/lib/shell/mode.ts` | このウィンドウのモード（`vault`・`file`）。Tauri の中はウィンドウのラベル、ブラウザでは `?mode=file`。画面の出し分けだけに使う（権限は Rust） |
| `src/App.svelte` | モードで `Shell.svelte`（Vault）か `src/lib/fileMode/FileShell.svelte`（ファイルモード）を出す |
| `src/lib/editor/save/install.ts` の `documentBackend()` | 文書の送り先（`DocumentBackend`：`readNote`・`saveNote`）。Vault は `read_note`・`save_note`、ファイルモードは `read_file`・`save_file`。保存管理の `vaultSession` はファイルモードではファイルモードのウィンドウの番号、外部変更は `file-changed` を `vault-changed` の形にして同じ処理で扱う。「別名で保存」の保存先はファイルモードではネイティブの保存ダイアログ（`pick_file_save_path`） |
| `ShellContext.readNote` | ファイルモードでは `read_file`（残ったファイル・バックアップから戻したことも知らせる） |
| `ShellContext.ownedByFileMode`（省略可） | 【Vault のウィンドウ】ノートをファイルモードのタブが持っていれば true（`focus_if_open_in_file_mode`）。E1 の `openNote` はタブがまだ無いノートを開く前に呼び、true なら開かない（結果 `reason: "file-mode"`）。`restoreTabs` は全タブを確かめてから保存された順に作る。実物の Vault のウィンドウでだけ設定する（モックのテストでは無い） |
| `AttachmentDeps`（`src/lib/editor/paste.ts`）の `saveFor`・`linkFor`・`reject`（省略可） | ファイルモードの貼り付け・ドロップ：貼り付け先のノートを渡して `save_file_attachment` で保存し、`![](URL エンコードした名前)` を挿入する。画像以外は読む前に断る |
| エディタのフック（`src/lib/fileMode/hooks.ts`・`editor.ts`） | ファイルモードでは `createFileEditorHooks`：Markdown リンクのクリックは字面によらず `open_file_link`、ウィキリンク・タグはクリックしない、存在表示はしない（`exists`）、補完は無い、`vaultRoot` は null。画像は `setImageSourceResolver(fileImageResolver())`（`resolve_file_image`） |
| `TabBar` の `titleOf`・`StatusBar` の `showPath`（省略可） | ファイルモードは同じ名前のタブにフォルダ名を足した名前（`fileTabLabels`）と、ステータスバーの絶対パス |
| キー（`commandForKey(e, mode)`） | `mode` が `file` のときだけ Ctrl+O を `file.open` にする。操作 `file.open`・`file.openAsVault` を足した（ファイルモードだけが登録する） |
| `src/lib/shell/vaultRequests.ts` | 【Vault のウィンドウ】頼み（`openNote`・`openVault`・`createNote`）を受け取って順に行い、結果を必ず返す。起動の最初に受け取り、`openVault` があれば最後の Vault の代わりにそれを開く |

`tabs` の `path` には、ファイルモードでは `FilePath`（絶対パス）を入れる。比べ方（`vaultPathKey`）は同じ。フォルダ単位の操作
（`findUnder` の配下の判定など）はファイルモードでは使わない（1 つのファイルの完全一致だけ）。

## 9. 右クリックのメニュー（1.5。CM1、設計書 12.7）

| 置き場所 | 内容 |
|---|---|
| `src/lib/contextMenu/menuStore.svelte.ts` | 開いているメニューの状態（`contextMenu`。画面全体で同時に 1 つだけ）。`open(request)` で開き（開いていたメニューは閉じた理由 `replaced` で閉じる）、`close(reason, id?)`・`activate(itemId)`。項目（`MenuEntry`）は `kind`・`id`・`label`・`shortcut`・`disabled`・`run`。`keepOpen` の項目は開いたまま `run` を待つ（入力欄の貼り付け）。部品と大文字・小文字だけ違う名前は Windows で衝突するので、この名前にした |
| `src/lib/contextMenu/ContextMenu.svelte` | メニューの部品。`App.svelte` に 1 つだけ置く（Vault モード・ファイルモードで共通）。キー・位置・フォーカス・外のクリックで閉じる、`container` を渡せばその中（モーダルのダイアログ）に置く |
| `src/lib/contextMenu/guard.ts` | `installContextMenuGuard()`。`App.svelte` で 1 回だけ取り付ける。`window` の泡立ちの段階で `contextmenu` をすべて取り消す（12.7.2 の B）。各部品の受け手は先に動いて自分で取り消す。**伝播を止める部品**は自分で `preventDefault` すること。`window` の捕捉の段階で、文字の入力欄（`<textarea>`、type が無い・`text`・`search` の `<input>`）の右クリック・アプリケーションキー・Shift+F10 を受けて入力欄のメニューを開く（部品の受け手より先。入力欄の右クリックは部品に届かない） |
| `src/lib/contextMenu/inputMenu.ts`・`inputState.ts` | 入力欄のメニュー（切り取り・コピー・貼り付け・すべて選択）と、入力欄ごとの IME の変換中・操作の世代の記録。新しく作る文字の入力欄には、何もしなくても当たる。**フォーカスが離れると何かが起きる入力欄**は、`blur` の `relatedTarget` がメニュー（`[role=menu]`）の中なら何もせず、メニューが閉じた後にフォーカスが戻らなかったときに処理する（例：ファイルツリーの名前の入力。`contextMenu.current` を見る） |
| `src/lib/contextMenu/clipboard.ts` | クリップボードを読む唯一の場所（1.7 から書き込みも。11 章）。ほかのファイルで `navigator.clipboard` を使うと ESLint（`no-restricted-properties`）が誤りにする。読むのは利用者がメニューの「貼り付け」を選んだときだけ |
| `src/lib/editor/contextMenu.ts`（D レーン） | エディタのメニュー。`EditorController` の API は増やさず、エディタの拡張（`ViewPlugin`）の中で完結する。D レーンは `src/lib/contextMenu/` を import してよい |

- 新しい部品で右クリックのメニューを出すときは、`contextMenu.open` を使う（独自のメニューを作らない）。タブ（`TabBar.svelte`）とファイルツリーのメニューも、1.7（CN1）から共通の部品で出す（11 章）。
- IPC は変えていない。

## 10. 表のセルの中のインライン記法（1.6。TB1、設計書 9.3.1）

互換を壊さない追加だけ。今の装飾の登録の仕方・`EditorHooks`・IPC は変えていない。

| 置き場所 | 内容 |
|---|---|
| ★ `src/lib/editor/livepreview/inlinePlugin.ts` | `collectInlineDecorations(state, node, revealed)`：構文ノード `node` とその中のノードに、登録されたインライン装飾を呼んだ結果（`node` の範囲の中のものだけ、位置の順）。ソース表示でも返す（呼ぶ側が判断する）。たどるのは `node` の中だけ。ViewPlugin（`buildInlineDecorations`）と同じ呼び出し方（`decorateNode`）を使う |
| ★ `src/lib/editor/livepreview/registry.ts`・`blockField.ts` | `BlockDecorator.isStale?(values, state)`（省略できる）：ブロックは変わっていないのに、前に返した装飾が今の状態では古くなったか。文書か構文木が変わった transaction と IME の変換の終了で、使い回そうとしたブロック（差分更新でたどる範囲の外も含む。構文木の解析が届いていない位置のものは除く）について呼ばれ、true なら `decorate` を呼び直す。軽く答えること |
| `src/lib/editor/widgets/inlineContent.ts`（D3） | `planInline`（装飾の並び → 組み立ての計画）・`renderInline`（計画 → 要素。`textContent` で入れ、HTML として解釈しない）・`samePieces`・`widgetsOf`。インライン装飾が返す部品付きの置き換えは、表のセルの中では部品の `toDOM` をそのまま置くので、**部品は `posAtDOM` に頼らない**こと（位置は `data-pos`）。D4 で数式をインライン装飾として登録するときも同じ |
| `src/lib/editor/decorators/inline/link.ts`（D2） | `isLinkClick(event, view)`・`activateLink(view, link, ctrlKey)`：リンクのクリックの手前の判断と `onLinkActivate` の呼び出し。`linkClickHandler` と表の部品で共有する |
| `src/lib/editor/widgets/image.ts`（D3） | 置き方 `cell`（表のセルの中。見た目は `inline` と同じで、クリックは表の部品が受ける） |

- インライン装飾を足す・変えるときは、表のセルの中にも同じ結果が出る（`tableInline.test.ts` が表の外の段落と文字ごとの class を比べる）。行の装飾（`Decoration.line`）は表のセルの中では使われない。

## 11. ファイル名のコピー（1.7。CN1、設計書 12.8）

互換を壊さない追加だけ。IPC は変えていない。

| 置き場所 | 内容 |
|---|---|
| `src/lib/contextMenu/menuStore.svelte.ts` | `contextMenu.update(id, items)`：開いているメニュー（識別子が `id`）の項目を差し替える。位置・識別子は保つ。閉じていれば・別のメニューなら何もしない。項目（`MenuItemEntry`）に `danger?`（取り返しのつかない操作。赤い字で出す）を足した |
| `src/lib/contextMenu/ContextMenu.svelte` | `update` の後もフォーカスのある項目を保つ。フォーカスのある項目が無効になった・無くなったときは、メニュー自体にフォーカスを移す（メニューの外にフォーカスがあれば動かさない） |
| `src/lib/contextMenu/clipboard.ts` | `writeClipboardText(text)` を足した（クリップボードを**読み書き**する唯一の場所になった）。書くのは利用者がメニューの「ファイル名のコピー」「フォルダ名のコピー」を選んだときだけ。利用者の操作の中で、メニューが開いてフォーカスがある間に呼ぶ（`keepOpen` の項目の `run` の中で同期に呼び、結果を待たずにメニューを閉じる） |
| `src/lib/contextMenu/copyName.ts` | `nameForCopy(path, kind)`（ファイルは最後の `.` から後を除く。名前が `.` で始まり、ほかに `.` が無ければそのまま。フォルダはそのまま）・`startNameCopy(name, kind, deps?)`（書き込みを同期に始め、失敗したら警告を知らせる。成功では知らせない）・`copyFailedMessage(kind)` |
| `src/lib/shell/TabBar.svelte`・`src/lib/panes/fileTree/FileTree.svelte`（E レーン） | 右クリック・アプリケーションキー・Shift+F10 で `contextMenu.open` を呼ぶ。名前は選んだときの今のパスから作る。ツリーは開いたときの Vault の世代（`tabs.vaultGeneration`）を覚え、違えば何もしない。Vault の切り替えを始めたら `dismiss` で閉じる |

- メニューの項目の識別子（`data-item-id`）：タブは `tab.copyName`・`tab.closeSaved`、ツリーは `tree.newNote`・`tree.newFolder`・`tree.copyName`・`tree.rename`・`tree.trash`。メニューの `aria-label` は「タブのメニュー」「ファイルツリーのメニュー」。

## 12. 表のセルの中の編集（1.8。TE1、設計書 9.3.2）

互換を壊さない追加だけ。`EditorHooks`・`EditorController`・IPC は変えていない。セルのエディタは D レーンの拡張（`blockDecorations()` の中の `tableCellEditing()`）の中で完結する。

| 置き場所 | 内容 |
|---|---|
| ★ `src/lib/editor/livepreview/registry.ts`・`reveal.ts` | `blockRevealGuards`（Facet）：`(state, from, to) => boolean`。どれかが true を返すと、カーソルがブロックに触れていても記法表示にしない（`isBlockRevealed` が false）。TE1 は、表のセルの編集中にその表を部品のままにするのに使う。軽く答えること（選択の変わる transaction ごとに呼ばれる） |
| ★ `src/lib/editor/contextMenu.ts`（CM1） | `editorMenuContext`（Facet）：`(view, target) => EditorMenuContext \| null`。右クリックした要素ごとに、`editView`（切り取り・コピー・貼り付け・すべて選択を当てるエディタ。元に戻す・やり直しはいつも本体）・`keepSelection`（本体のカーソルを右クリックの位置へ動かさない）・`items`（今の項目の後に足す項目）を返す。最初に null でない答えを使う |
| `src/lib/editor/widgets/table.ts` | `tableCellHooks`（Facet）：表の部品のセルの押下を、表の部品からセルの編集へ渡す（`press`・`composingAtPress`）。`TableWidget.updateDOM` は表の要素を作り直さず中身だけを合わせる（編集中のセルの中は触らない）。セルには `data-offset`（セルの始まりの位置）・`data-row`（0 が見出し）・`data-col` がある。編集中のセルの class は `cm-lp-cell-editing` |
| `src/lib/editor/widgets/tableGrid.ts` | 表の構文木から行・列・セルの範囲を読む（`readGrid`）、無いセルの補い（`fillMissingCell`）、行・列の操作の変更（`tableOpChanges`）。純粋関数 |
| `src/lib/editor/widgets/tableCellEditor.ts` | セルの編集の状態（`cellEditing`）・セルのエディタ（ViewPlugin）・本体の矢印キーで表に入るキー・右クリックの表の項目。`activeCellView(view)` は編集中のセルのエディタ（無ければ null。試験と右クリックで使う） |

- セルのエディタは本体の `EditorHooks.extensions`（補完など）も入れる。`EditorHooks.extensions` に足す拡張は、セルのエディタ（1 行・履歴なし・本体の DOM の中にある入れ子のエディタ）の中でも動くこと。本体の `EditorView` を前提にしない。
- 本体の文書への書き戻しは `userEvent` を保つ（`input.type` など）。本体の `updateListener` などで `userEvent` を見る拡張は、セルでの入力も表の外の入力と同じに見える。

## 7. 未決事項

| 項目 | 内容 | 決める時期 |
|---|---|---|
| ストアの反応のテスト | **解決済み（D1）**。`src/lib/stores/reactivity.svelte.test.ts`（ファイル単位で jsdom を指定）で、ストアの書き換えが `$derived`・`$effect` に伝わることを確かめた。コンポーネントを `mount` するテストは、vitest の設定（`server.deps.inline: ["svelte"]` など。C レーン）が要るので、E1 が設定とともに足す | 解決済み（D1） |
| 同じノートを複数のタブで開く | 初版は 1 ノート 1 タブとした。分割表示などで必要になったら DocId とタブを分ける | 次版以降 |
| `EditorHooks` の仮のもの | **解決済み（D1）**。何もしない `EditorHooks` は `src/lib/editor/hooks.ts` の `noopEditorHooks`。E7 ができるまで E1 は `noopEditorHooks` に `vaultRoot` だけを足したもの（`createAppEditorHooks()`、1.1）で作る | 解決済み（D1） |
