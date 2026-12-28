# ノート保管フォルダを開く

ノートを置くフォルダーを選び、その中のノートをファイルツリーに並べる機能である。最後に開いたノート保管フォルダは、次の起動で自動的に開く。

## 含まれる動作

- `open-cancel` は、選択のダイアログを取り消すと、元の画面のままになる。
- `open-first` は、初回の画面からノート保管フォルダを開く。
- `open-switch` は、開いているノート保管フォルダを別のものに切り替える。
- `open-remember` は、最後に開いたノート保管フォルダを次の起動で開く。
- `open-from-file` は、ファイルモードで開いているファイルのフォルダーを、ノート保管フォルダとして開く。

## ユーザーから見た入り口

- 初回の画面で `ノート保管フォルダを開く…` ボタンを選ぶ。
- [≡] メニューで `ノート保管フォルダを開く…` を選ぶ。
- 一度開いたあとに、アプリを起動し直す。
- ファイルモードの [≡] メニューで `このフォルダをノート保管フォルダとして開く` を選ぶ。

## control での操作

前提条件:

- `control launch --mode welcome` で起動し、`control doctor` が `操作してよい` と出している。
- `開いているもの(main)` が `何も開いていない` である。

- **取り消す。** 初回の画面のボタンを選び、OS のダイアログを取り消す。`control record --feature open-vault --entry "初回の画面のボタン"`、`control click --role button --name "ノート保管フォルダを開く…"`、`control dialog --title "ノート保管フォルダを選ぶ"`、`control wait --css ".welcome h1" --text "EarlyMD"` を順に実行する。初回の画面が残る。
- **初めて開く。** 同じボタンから `verify-vault-2` を選ぶ。`control click --role button --name "ノート保管フォルダを開く…"`、`control dialog --title "ノート保管フォルダを選ぶ" --path "verify-vault-2"`、`control wait --css "[role='treeitem'][data-path='はじめに.md']"`、`control wait --css ".vault-name" --text "verify-vault-2"`、`control wait --css ".index-status" --gone` を順に実行する。ファイルツリーに `はじめに` と `二つ目` が並ぶ。
- **設定を確かめる。** 書かれた設定を読む。`control note --path "data/earlymd/settings.json" --contains "verify-vault-2" --as settings-first` を実行する。`lastVault` が `verify-vault-2` を指している。
- **メニューから切り替える。** 別のノート保管フォルダを選ぶ。`control record --feature open-vault --entry "メニュー"`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "ノート保管フォルダを開く…"`、`control dialog --title "ノート保管フォルダを選ぶ" --path "verify-vault"`、`control wait --css "[role='treeitem'][data-path='編集']"`、`control wait --css "[role='treeitem'][data-path='はじめに.md']" --gone`、`control wait --css ".index-status" --gone` を順に実行する。ファイルツリーが `verify-vault` の中身に替わる。
- **起動し直す。** アプリを閉じて、もう一度起動する。`control record --feature open-vault --entry "次の起動"`、`control restart`、`control wait --css "[role='treeitem'][data-path='編集']"`、`control snapshot --as reopened`、`control screenshot --as reopened` を順に実行する。何も選ばなくても `verify-vault` が開いている。
- **ファイルモードから開く。** 開いているノート保管フォルダの外のファイルを開き、そのフォルダーに切り替える。`control record --feature open-vault --entry "ファイルモードのメニュー"`、`control open-file --path "verify-vault-2/はじめに.md"`、`control wait --css ".tab.active .title" --text "はじめに" --window file`、`control click --role button --name "メニュー" --window file`、`control click --css "[role='menuitem']" --text "このフォルダをノート保管フォルダとして開く" --window file`、`control wait --css ".vault-name" --text "verify-vault-2" --window main`、`control wait --css ".tab.active .title" --text "はじめに" --window main`、`control wait --css "[role='region'][aria-label='ファイルを開いていません']" --window file`、`control snapshot --as transferred --window file`、`control note --path "data/earlymd/settings.json" --contains "verify-vault-2" --as settings-last` を順に実行する。ノート保管フォルダのウィンドウが `verify-vault-2` に替わり、開いていたファイルのタブがそのウィンドウに移る。ファイルモードのウィンドウは空の画面になる。
- **証拠を取る。** ノートに変更がないことも確かめる。`control snapshot --as last --window main`、`control screenshot --as last --window main`、`control changes --vault verify-vault`、`control changes --vault verify-vault-2` を順に実行する。`changes` はどちらも `変更なし` である。

## 落とし穴

- `--mode vault` の起動は、設定を先に書いて 2 回目以降の起動を再現したものである。初回の画面とフォルダーの選択を確かめたことにはならない。
- `control dialog` は、ダイアログの入力欄にパスを入れて決定する。一覧からマウスで選ぶ操作は確かめていないので、報告にそう書く。
- ダイアログの一覧には、ユーザーの本物のフォルダーが並ぶ。画面全体のスクリーンショットを撮らない。
- ダイアログが出ている間に次の操作へ進まない。`control dialogs` で残っていないことを確かめ、残っていれば `control dialog --title "ノート保管フォルダを選ぶ"` で取り消す。
- 索引の作成は、ファイルツリーが出たあとも続く。検索やリンクを使う前に `.index-status` がなくなるのを待つ。
- `verify-vault-2` という文字は `verify-vault` を含む。`verify-vault` に替わったことは、名前ではなくファイルツリーの中身で確かめる。
