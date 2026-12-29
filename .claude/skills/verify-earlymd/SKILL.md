---
name: verify-earlymd
description: EarlyMD(Windows 11 用の Markdown エディタ。Tauri 2 のデスクトップアプリ)を開発ビルドで起動し、ユーザーと同じように操作して、動作の証拠を取る。画面、エディタ、保存、検索、リンク、ファイルモードに関わる変更を実物で確かめるときと、「EarlyMD を動かして確かめて」「画面のスクリーンショットを撮って」という依頼で使う。単体テスト、Lint、型検査だけで足りる変更では使わない。
---

# verify-earlymd

EarlyMD は、ノート保管フォルダの中の `.md` を編集するデスクトップアプリである。画面は WebView2 が描く。このスキルは、ソースから作った開発ビルドを使い捨てのフォルダーで起動し、CDP(Chrome DevTools Protocol)で操作する。

守ること:

- 製品の `earlymd.exe` を起動せず、操作もしない。ユーザーが使っている EarlyMD が動いていることがある。
- EarlyMD は、必ず `control launch` で起動する。開発ビルドの exe や `npm run tauri dev` を `EARLYMD_DEV_DATA_DIR` なしで起動すると、ユーザーのウィンドウに引き渡されるか、本物の `%APPDATA%\earlymd` に書き込む。
- プロセスを名前で指定して終了させない。
- ユーザーのノートやフォルダーを開かない。

この文書と `features/` では、次のコマンドを `control <引数>` と略して書く。リポジトリの直下で実行する。

```sh
node .claude/skills/verify-earlymd/scripts/control.ts <引数> --run <実行 ID>
```

`<実行 ID>` は、`control launch` が最初の行に出す値である。`launch` だけは `--run` を付けない。引用符は、書いてあるとおりに使えば PowerShell と Git Bash のどちらでも通る。どのコマンドも、成功すると終了コード 0、失敗すると 1 を返す。

## 起動

前提は次の 4 つである。足りないものがあれば、インストールせずに報告する。

| 前提 | なかったときの見え方 |
|---|---|
| Node.js 24 以上(確かめた版は 26.13.1) | `node --version` が失敗するか、24 より小さい |
| `npm ci` が済んだ `node_modules` | `launch` が `node_modules がない` で失敗する |
| Rust(`%USERPROFILE%\.cargo\bin`。`PATH` に入っていなくてもよい) | `launch` が `cargo を起動できない` で失敗する |
| Visual Studio Build Tools の C++ ワークロードと WebView2 ランタイム | `launch` が ``linker `link.exe` not found`` を出すか、「WebView2 ランタイムが見つかりません」というメッセージボックスが出て、CDP のポートを待つところで失敗する |

次のコマンドで起動する。変更がなければ約 10 秒、初めてのビルドは数分かかる。シェルツールの制限時間は 10 分にする。

```sh
node .claude/skills/verify-earlymd/scripts/control.ts launch --mode vault
```

`--mode` で、最初の状態を選ぶ。

| `--mode` | 最初の状態 |
|---|---|
| `vault`(既定) | 試験用のノート保管フォルダ `verify-vault` が開いている。設定の `lastVault` を先に書いておき、ユーザーの 2 回目以降の起動と同じ経路でアプリに開かせる |
| `welcome` | 設定がない初回の起動。「ノート保管フォルダを開く…」の画面が出ている |
| `file` | ファイルモード。`--path "<verify-vault からの相対パス>"` のファイルを exe の引数に渡す。省くと `編集/入力-混在.md` を開く |

`launch` は、次の順で動く。

1. `cargo build` で開発ビルドを作る。`debug_assertions` が有効でないビルドは `EARLYMD_DEV_DATA_DIR` を無視するので、有効だと確かめられなければ起動を断る。exe は、`%TEMP%\earlymd-verify-<実行 ID>\earlymd-verify.exe` に複製して使う。
2. 同じフォルダーに、試験用のノート保管フォルダを 2 つ作る。`verify-vault` は、`scripts/testvault/generate.ts` が作る 300 件に、`検証` フォルダーの 4 件(`見本図.md`、`見本画像.md`、`読み取り専用の表.md`、`見本.png`)を足したものである。`verify-vault-2` は `はじめに.md` と `二つ目.md` の 2 件である。ノート保管フォルダの外の `incoming` には、ドロップで渡す `落とす画像.png` と、名前が同じで中身の違う `別の画像/落とす画像.png` を置く。
3. Vite の開発サーバーをポート `1420` で起動する。
4. `EARLYMD_DEV_DATA_DIR` を同じフォルダーの `data` に向けて、アプリを起動する。設定、診断ログ、WebView2 のデータは、すべてその中に入る。
5. 画面が使えるようになるまで待つ。

`準備ができた:` で始まる行が出たら、操作できる。この行は、ファイルツリーにノートが並び、ステータスバーの `索引を作成中…` が消えたことを確かめてから出る。`welcome` では「ノート保管フォルダを開く…」のボタンが有効なこと、`file` ではファイルの読み込みが終わったことを確かめる。

失敗すると、`launch` は自分で後片付けをする。ビルド、Vite、アプリのログは `artifacts/<実行 ID>/session/` に残る。シェルツールの制限時間などで `launch` が途中で止められたら、`control stop` を実行する。

**2 つ並べて起動できない。** Vite のポート `1420` が固定(`strictPort`)だからである。ポートが使用中なら、`launch` は何も起動せずに断る。使っているのが自分の起動したものでなければ、止めも操作もせず、PID を添えて報告する。

`click`、`press`、`type`、`compose` は、ウィンドウが背面にあっても通り、ユーザーのマウスとキーボードを使わない。アプリのウィンドウが前面に出てフォーカスを取るのは、起動、`restart`、`open-file`、ウィンドウをまたぐ切り替え、OS のダイアログのときである。ウィンドウを最小化しない。

止めるときは `control stop` を実行する(「後片付け」)。

## 診断

```sh
node .claude/skills/verify-earlymd/scripts/control.ts doctor --run <実行 ID>
```

読み取り専用である。起動の直後と、何かおかしいと感じたときに、最初に実行する。`操作してよい` と出て終了コードが 0 なら操作してよい。検索のペインや空のファイルモードのように、操作の途中の画面でも使える。`NG` が 1 つでもあれば操作せず、`control stop` のあとに起動し直す。確かめる内容は次のとおり。

- アプリのプロセスが、`launch` で記録した PID、作成日時、実行ファイルと一致する。
- WebView2 が使い捨てのデータフォルダーを使っている。`EARLYMD_DEV_DATA_DIR` が効いていることの証拠になる。
- CDP のポートを使っているのが、そのアプリの WebView2 である。ポート `1420` を使っているのが、起動した Vite である。
- ビルドのあとに `src-tauri` のソースが変わっていない。
- 画面の版が `package.json` の `version` と `releaseCandidate` に合う。
- 開いているノート保管フォルダかファイルが、使い捨てのフォルダーの中にある。
- 画面が使える状態で、フォーカスがある。

`参考` の行には、画面で起きた例外と `console.error` の件数が出る。0 件でなければ、内容を報告に入れる。ログインはないので、認証の確認もない。

## 操作

操作を始める前に [`features/README.md`](features/README.md) を読み、該当する機能ファイルの手順に従う。

| コマンド | すること |
|---|---|
| `control record --feature <機能の ID> --entry "<入り口>"` | 以後の証拠の置き場所と、記録に付ける入り口を決める |
| `control click <要素>` | 要素の中央を押す。`--button right`、`--button middle`、`--ctrl`、`--at start`(左端を押す)、`--at text`(`--text` の文字の真ん中を押す)、`--at bottom`(要素の下端の、中の部品がない所を押す)を付けられる |
| `control press --key Ctrl+S` | キーを押す。`\` は `Backslash` と書く |
| `control type --value "<文字>"` | フォーカスのある入力欄かエディタに文字を入れる |
| `control compose --value "かいぎ"` | 日本語入力の変換を始める。変換中なら、未確定の文字を置き換える。`--key Space` で、押したキーを変えられる(省くと `A`)。`--value` を省いて `--key Tab` だけを付けると、文字を変えずに、IME が処理したキーとして送る |
| `control commit` | 変換中の文字を `Enter` で確定する。読み取り専用のノートでは `--refused` を付ける。`Enter` が届く前に変換が終わっていれば成功する。文字が入らないことは、`wait` と `note` で別に確かめる |
| `control cancel` | 変換を `Esc` で取り消す。`--refused` も使える |
| `control click <要素> --commit` | 変換中に要素を押す操作を模擬する。Microsoft IME で記録された順序に合わせ、変換を確定した直後に押下を送る |
| `control drop --path "incoming/落とす画像.png" <要素>` | ファイルをドラッグして、要素の上に落とす。`--at` は `click` と同じである |
| `control wait <要素>` | 要素が現れるまで待ち、数と文字を出す。画像(`img`)では、元の大きさ、表示の大きさ、読み込めたかどうかを出す。`--gone` を付けると、なくなるまで待つ |
| `control open-file --path "<相対パス>"` | 動いているアプリに、2 つ目の起動でファイルを渡す。関連付けた `.md` のダブルクリックで Windows がすることと同じである |
| `control dialogs` | アプリが出している OS のダイアログの題とボタンを出す |
| `control dialog --title "<題>" --path "<相対パス>"` | OS のダイアログの入力欄にパスを入れ、決定する。`--path` を省くと取り消す |
| `control restart` | ウィンドウを × と同じ方法で閉じ、同じデータフォルダーで起動し直す。続けて `doctor` と同じ診断をする |

`open-file`、`drop`、`dialog` の `--path` は、`verify-vault-2/はじめに.md` のように、実行のフォルダーからの相対パスで書く。その外は指定できない。

`<要素>` は次のように指定する。`click` は、要素がちょうど 1 つあり、ほかのものに隠れていないときだけ押す。`click` と `wait` は 10 秒まで待つ。変えるときは `--timeout <秒>` を付ける。

- `--role button --name "メニュー"`: ARIA のロールと、完全に一致するアクセシブルネーム。まずこれを使う。
- `--css "<セレクター>"`: `--text "<文字>"` を足すと、その文字を含むものに絞る。`--exact` も付けると、文字(入力欄では値)がすべて一致するものに絞る。件数のように、`2` が `26` にも合うと困るときに使う。
- `--within "<セレクター>"`: その中の要素に絞る。`--index 0`: 何番目かを選ぶ(0 から)。

| 画面の部分 | 要素の指定 |
|---|---|
| [≡] メニューと項目 | `--role button --name "メニュー"`、`--css "[role='menuitem']" --text "新規ノート"`。文字がほかの項目と重なるときは `--role menuitem --name "保存 Ctrl+S"` のように、キーの表示までを名前にする |
| ファイルツリーの行 | `--css "[role='treeitem'][data-path='編集/チェック.md']"`。フォルダーは `data-path='編集'` で、押すと開閉する |
| ペインのタブ | `--role tab --name "検索"`(`ファイル`、`検索`、`タグ`、`バックリンク`、`アウトライン`) |
| ノートのタブ | `--css ".tab.active .title"`(前面)、`--css ".tab .title"`(すべて) |
| エディタの行 | `--css ".cm-line" --text "<行の文字>"` |
| 整形されたリンク | `--css ".cm-lp-link" --text "<表示の文字>"` |
| 保存の状態 | `--css ".save-status"`(`保存済み`、`未保存 ●`、`保存中…`、`読み取り専用`) |
| 索引の状態 | `--css ".index-status"`(使えるときはない) |
| 確認ダイアログ | `--css "dialog[open]"`、ボタンは `--within "dialog[open]"` |
| 通知 | `--css ".notification"` |

ウィンドウが 2 つあるときは、`--window main`(ノート保管フォルダ)か `--window file`(ファイルモード)を付ける。

WebView の外にあるものの扱い:

- フォルダーの選択、ファイルを開く、名前を付けて保存は、`control dialog` で操作できる。ダイアログの入力欄にウィンドウメッセージでパスを入れるので、一覧をマウスで選ぶ操作は確かめたことにならない。
- エクスプローラーと既定のブラウザーは操作しない。`http(s)` のリンク、`エクスプローラーで場所を開く`、PDF などの添付を押すと、ユーザーのデスクトップで本当に開くので押さない。
- `ごみ箱へ送る` は、ユーザーの本物のごみ箱に入れる。確認ダイアログが出るところまでにとどめ、`キャンセル` を押す。
- エクスプローラーからのドラッグは再現しない。`control drop` は、ファイルが WebView に落ちたところから先を確かめる。
- クリップボードはユーザーと共有している。コピー、切り取り、貼り付けを使わない。
- 日本語入力(IME)の変換は、`compose`、`commit`、`cancel` で、変換の途中の状態を WebView の中に作って確かめる。ユーザーの IME の設定、入力言語、オンとオフの状態には触れない。
  - 確かめられること: 変換の開始、更新、確定、取り消しの出来事と、変換中のキーを、アプリがどう扱うか。キーは、Microsoft IME が WebView2 に届ける形(`Process`、keyCode 229)で送る。
  - 確かめられないこと: Microsoft IME そのもの、読みからの変換、候補の窓とその位置、実際のキーボードからの入力。IME の版や設定で、出来事の順序が違う場合も含む。
  - `type` は、変換を経ずに、確定した文字だけを入れる。

## 証拠

証拠は `.claude/skills/verify-earlymd/artifacts/<実行 ID>/<機能の ID>/` に置く。`artifacts/` の中はコミットされない。

| コマンド | 残るもの |
|---|---|
| どのコマンドでも | `commands.log`: 時刻、入り口、コマンド、出力、終了コード |
| `control snapshot --as <名前>` | `<名前>.aria.txt`: 画面の ARIA ツリー |
| `control screenshot --as <名前>` | `<名前>.png`: WebView の中だけの画像。ほかのウィンドウとタイトルバーは写らない |
| `control note --path "<相対パス>" --contains "<文字>" --as <名前>` | ディスク上のファイルの複製。バイト数、SHA-256、BOM、改行の数も出る。`--contains` の文字が現れるまで `--timeout` の秒数だけ待つ。`--unchanged 3` を付けると、3 秒の間、中身が変わらないことを先に確かめる。`--same before` も付けると、`--as before` で取った複製と比べる |
| `control note --path "<相対パス>" --missing` | ファイルがないことの確認 |
| `control changes --vault verify-vault` | 起動の前から変わったファイルの一覧 |
| `control stop` | `session/`: ビルド、Vite、アプリのログ、画面のエラーと診断ログ(あったときだけ)、2 つのノート保管フォルダの変更の一覧 |

`--as` の名前は英数字、`-`、`_`、`.` で付ける。同じ名前は上書きされず、失敗になる。

ユーザーの名前を含むパスは、記録では `<RUN>` や `<HOME>` に置き換わり、スクリーンショットでは灰色で覆われる。報告に証拠を引用するときも、元のパスに戻さない。

証拠の基準:

- 画面の操作は `click`、`press`、`type`、`compose`、`commit`、`cancel` で行う。アプリの内部の関数や IPC を直接呼んだ結果は、証拠にしない。
- 最後の画面だけでなく、操作の前後の状態を取る。
- 画面に `保存済み` と出ただけで済ませず、`control note` でディスクの中身を、`control changes` でほかのファイルが変わっていないことを確かめる。
- モックを使わない。Vite の URL をブラウザーで直接開くと、見本のデータを返すモックで動くので、証拠にならない。
- スクリーンショットは、撮ったあとに開いて中身を見る。

報告には、開発ビルドと製品の違いも書く。画面は Vite が配信するので、`dist` を埋め込んだ製品の exe、製品用の CSP、起動の速さは確かめたことにならない。

## 後片付け

成功しても失敗しても、最後に必ず実行する。

```sh
node .claude/skills/verify-earlymd/scripts/control.ts stop --run <実行 ID>
```

`stop` は次のことをする。

1. アプリのウィンドウを × と同じ方法で閉じ、終わるまで 10 秒待つ。
2. 残ったものを、PID で指定して止める。対象は、`launch`、`restart`、`open-file` が起動したものと、その子だけである。PID と作成日時を `run.json` に記録し、両方が合うものだけを止める。記録の前に中断したものは、実行ファイルの場所かコマンドラインにある実行 ID で見分け、記録してから止める。
3. ログを証拠のフォルダーに複製する。
4. `%TEMP%\earlymd-verify-<実行 ID>` を消す。
5. プロセス、ポート、フォルダーが残っていないことを確かめる。

`後片付けが終わった:` の行に、残っている証拠の数と場所が出る。`artifacts/` は消さない。`src-tauri/target` と `node_modules/.vite` はビルドのキャッシュなので、残してよい。

## 補助スクリプト

- `scripts/control.ts`: 上のすべてのコマンド。Node.js がそのまま実行する。npm の依存はない。
- `scripts/native.ps1`: `control.ts` が呼ぶ。プロセスとポートの一覧、OS のダイアログの操作、ウィンドウを閉じる操作を受け持つ。直接は実行しない。

`control.ts` のコマンドは、`launch`、`doctor`、`record`、`click`、`press`、`type`、`compose`、`commit`、`cancel`、`drop`、`wait`、`open-file`、`dialogs`、`dialog`、`restart`、`snapshot`、`screenshot`、`note`、`changes`、`stop` である。`keeper` は `launch` が裏で起動するもので、自分では実行しない。画面とつないだままにして、背面のウィンドウにもフォーカスがある状態を保ち、画面のエラーを記録する。
