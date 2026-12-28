# .md を 1 つずつ開く

ノート保管フォルダを開かずに、`.md` ファイルを 1 つずつタブで開いて編集する機能(ファイルモード)である。ファイルツリー、検索、タグ、バックリンクは出ず、ステータスバーにファイルの絶対パスが出る。

## 含まれる動作

- `file-launch` は、起動の引数で渡されたファイルを開く。
- `file-handoff` は、動いているアプリに渡されたファイルを、同じウィンドウのタブで開く。
- `file-same` は、開いているファイルをもう一度渡されても、タブを増やさない。
- `file-save` は、ノート保管フォルダのときと同じように自動で保存する。
- `file-dialog` は、ダイアログで選んだファイルを開く。
- `file-new` は、保存先を選んで新しいファイルを作る。
- `file-link` は、相対リンクの先のファイルを開く。
- `file-empty` は、最後のタブを閉じたあとに空の画面を出す。

## ユーザーから見た入り口

- 関連付けた `.md` をエクスプローラーでダブルクリックする(アプリが動いていないとき)。
- 関連付けた `.md` をエクスプローラーでダブルクリックする(アプリが動いているとき)。
- `Ctrl+O` を押すか、[≡] メニューか空の画面で `ファイルを開く…` を選ぶ。
- `Ctrl+N` を押すか、[≡] メニューか空の画面で `新規作成` を選ぶ。
- 開いているファイルの中の相対リンクを押す。
- カーソルのある行やソース表示で、記法のまま見えている相対リンクを `Ctrl` を押しながら押す。

## control での操作

前提条件:

- `control launch --mode file --path "特殊/Markdownリンク.md"` で起動し、`control doctor` が `操作してよい` と出している。
- `verify-vault-2` に `新しいノート.md`、`二枚目.md`、`三枚目.md` がない。

- **引数のファイルを確かめる。** 起動した画面を見る。`control record --feature file-mode --entry "起動の引数"`、`control wait --css ".tab.active .title" --text "Markdownリンク"`、`control wait --css ".statusbar .path" --text "Markdownリンク.md"`、`control wait --css "[role='tree']" --gone`、`control snapshot --as launched`、`control screenshot --as launched` を順に実行する。ファイルツリーがなく、ステータスバーにパスが出る。
- **相対リンクを開く。** `相対` を押す。`control record --feature file-mode --entry "相対リンク"`、`control click --css ".cm-lp-link" --text "相対"`、`control wait --css ".tab.active .title" --text "見出しとリンク"` を順に実行する。2 つ目のタブが前面になる。
- **記法のままの相対リンクを開く。** 元のファイルに戻り、リンクの行にカーソルを置いてから、`Ctrl` を押しながら押す。`control record --feature file-mode --entry "相対リンクの Ctrl+クリック"`、`control click --css ".tab" --text "Markdownリンク"`、`control wait --css ".tab.active .title" --text "Markdownリンク"`、`control click --css ".cm-line" --text "上の階層"`、`control press --key ArrowUp`、`control click --css ".cm-line" --text "[相対](見出しとリンク.md)" --at text --ctrl`、`control wait --css ".tab.active .title" --text "見出しとリンク"` を順に実行する。`見出しとリンク` のタブが前面になり、タブは増えない。
- **動いているアプリに渡す。** 2 つ目の起動でファイルを渡す。`control record --feature file-mode --entry "2 つ目の起動"`、`control open-file --path "verify-vault-2/はじめに.md"`、`control wait --css ".tab.active .title" --text "はじめに"`、`control wait --css ".tab" --index 2` を順に実行する。同じウィンドウの 3 つ目のタブになる。
- **同じファイルをもう一度渡す。** タブが増えないことを確かめる。`control open-file --path "verify-vault/特殊/Markdownリンク.md"`、`control wait --css ".tab.active .title" --text "Markdownリンク"`、`control wait --css ".tab" --index 3 --gone` を順に実行する。前からあるタブが前面になり、タブは 3 つのままである。
- **Ctrl+O で開く。** 取り消してから、ファイルを選ぶ。`control record --feature file-mode --entry "Ctrl+O"`、`control press --key Ctrl+O`、`control dialog --title "ファイルを開く"`、`control wait --css ".tab" --index 3 --gone`、`control press --key Ctrl+O`、`control dialog --title "ファイルを開く" --path "verify-vault-2/二つ目.md"`、`control wait --css ".tab.active .title" --text "二つ目"` を順に実行する。取り消したときは何も変わらず、選ぶと 4 つ目のタブになる。
- **編集して保存する。** 開いたファイルに書き足す。`control click --css ".cm-line" --text "本文。"`、`control press --key End`、`control type --value "追記"`、`control note --path "verify-vault-2/二つ目.md" --contains "本文。追記" --as saved`、`control wait --css ".save-status" --text "保存済み"` を順に実行する。ディスクのファイルに `追記` が入る。
- **メニューから開く。** 開いているファイルをメニューから選ぶ。`control record --feature file-mode --entry "メニューのファイルを開く"`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "ファイルを開く…"`、`control dialog --title "ファイルを開く" --path "verify-vault-2/はじめに.md"`、`control wait --css ".tab.active .title" --text "はじめに"` を順に実行する。`はじめに` のタブが前面になる。
- **Ctrl+N で作る。** 保存先を選んで、文字を入れる。`control record --feature file-mode --entry "Ctrl+N"`、`control press --key Ctrl+N`、`control dialog --title "名前を付けて保存" --path "verify-vault-2/新しいノート.md"`、`control wait --css ".tab.active .title" --text "新しいノート"`、`control click --css ".cm-content"`、`control type --value "# 新しいノート"`、`control note --path "verify-vault-2/新しいノート.md" --contains "# 新しいノート" --as new-ctrl-n` を順に実行する。ファイルができ、入力が自動で保存される。
- **メニューから作る。** もう 1 つ作る。`control record --feature file-mode --entry "メニューの新規作成"`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "新規作成"`、`control dialog --title "名前を付けて保存" --path "verify-vault-2/二枚目.md"`、`control wait --css ".tab.active .title" --text "二枚目"`、`control note --path "verify-vault-2/二枚目.md" --as new-menu` を順に実行する。0 バイトのファイルができる。
- **空の画面にする。** 保存済みのタブをすべて閉じる。`control wait --css ".save-status" --text "保存済み"`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "保存済みのタブをすべて閉じる"`、`control wait --css "[role='region'][aria-label='ファイルを開いていません']"`、`control snapshot --as empty`、`control screenshot --as empty` を順に実行する。`ファイルを開く…（Ctrl+O）` と `新規作成（Ctrl+N）` の 2 つのボタンが出る。
- **空の画面から開く。** ボタンでファイルを選ぶ。`control record --feature file-mode --entry "空の画面のファイルを開く"`、`control click --css ".actions button" --text "ファイルを開く…"`、`control dialog --title "ファイルを開く" --path "verify-vault-2/二つ目.md"`、`control wait --css ".cm-line" --text "本文。追記"` を順に実行する。保存した文字が見える。
- **空の画面から作る。** もう一度空にして、作る。`control record --feature file-mode --entry "空の画面の新規作成"`、`control press --key Ctrl+W`、`control click --css ".actions button" --text "新規作成"`、`control dialog --title "名前を付けて保存" --path "verify-vault-2/三枚目.md"`、`control wait --css ".tab.active .title" --text "三枚目"`、`control note --path "verify-vault-2/三枚目.md" --as new-empty` を順に実行する。
- **証拠を取る。** 変わったファイルを確かめる。`control changes --vault verify-vault-2`、`control changes --vault verify-vault`、`control snapshot --as after`、`control screenshot --as after` を順に実行する。`verify-vault-2` は `追加` が 3 行と `変更 二つ目.md` で、`verify-vault` は `変更なし` である。

## 落とし穴

- エクスプローラーのダブルクリックと、`.md` の関連付けは操作していない。`launch --mode file` と `open-file` は、関連付けのあとに Windows が exe にパスを渡すところから先を確かめる。報告にそう書く。
- `control dialog` は、ダイアログの入力欄にパスを入れて決定する。一覧からマウスで選ぶ操作は確かめていない。
- ノート保管フォルダのウィンドウが開いているときに、その中のファイルを渡すと、ファイルモードではなくそのウィンドウのタブで開く。
- ステータスバーのパスにはユーザーの名前が入る。スクリーンショットで灰色になっているのは、`control` が覆ったものである。
- 次に起動したとき、ファイルモードのタブは戻らない。`control restart` は引数なしで起動するので、ファイルモードの確かめには使わない。
- `新規作成` で、すでにあるファイルの名前を選んでも、OS の上書きの確認は出ない。アプリが作成を断り、画面の `.notification` に理由を出す。そのファイルがタブで開いていれば、そのタブが前面に出る。
