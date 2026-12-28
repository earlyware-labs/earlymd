# アウトラインで見出しへ移動する

開いているノートの見出しを、右ペインに深さに応じた字下げで並べる機能である。見出しを押すと、その行へ移動する。一覧では、カーソルのある位置の見出しを強調する。カーソルが本文にあれば、その前で最も近い見出しである。

## 含まれる動作

- `outline-list` は、前面のノートの見出しを並べる。
- `outline-jump` は、選んだ見出しの行へ移動する。
- `outline-current` は、カーソルのある位置の見出しを強調する。
- `outline-update` は、見出しの編集を一覧に反映する。
- `outline-empty` は、ノートを開いていないことか、見出しがないことを知らせる。
- `outline-file` は、ファイルモードでも見出しを並べる。

## ユーザーから見た入り口

- 一覧を出す: 右ペインの `アウトライン` タブを選ぶ。
- 右ペインを閉じているときに出す: `Ctrl+Shift+\` を押すか、[≡] メニューで `右ペインの開閉` を選ぶか、画面の上端の `右ペインの開閉` ボタン(`◨`)を押す。
- 移動する: 一覧の見出しを押すか、見出しにフォーカスを置いて `Enter` か `Space` を押す。
- ファイルモードで出す: ファイルを開くと、右ペインに最初から出ている。閉じているときの入り口は、ノート保管フォルダのウィンドウと同じ 3 つである。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- ノートのタブが 1 つも開いていない。

- **ノートを開く前に出す。** 右ペインのタブを選ぶ。`control record --feature outline --entry "右ペインのアウトラインタブ"`、`control changes --vault verify-vault`、`control click --role tab --name "アウトライン"`、`control wait --css ".outline-pane .notice" --text "ノートを開くと、見出しの一覧を表示します。"` を順に実行する。一覧の代わりに、ノートを開くよう促す文が出る。
- **見出しを並べる。** 6 段の見出しがあるノートを開く。`control click --css "[role='treeitem'][data-path='特殊']"`、`control click --css "[role='treeitem'][data-path='特殊/見出しとリンク.md']"`、`control wait --css ".tab.active .title" --text "見出しとリンク"`、`control wait --css ".outline-pane .item[data-line='1']" --text "見出し 1"`、`control wait --css ".outline-pane .item[data-line='6']" --text "見出し 6"`、`control wait --css ".outline-pane .item[data-line='9']" --text "Setext の見出し"`、`control wait --css ".outline-pane .item[data-line='12']" --text "Setext の見出し 2"`、`control wait --css ".outline-pane .item" --index 8 --gone`、`control snapshot --as list`、`control screenshot --as list` を順に実行する。見出しは 8 件で、`#` が 7 個ある 7 行目は並ばない。深い見出しほど右に字下げされる。
- **押して移動する。** 最後の見出しを押す。`control click --css ".outline-pane .item[data-line='12']"`、`control wait --css ".statusbar" --text "行 12,"`、`control wait --css ".outline-pane .item.current[data-line='12']"`、`control snapshot --as jump`、`control screenshot --as jump` を順に実行する。カーソルが 12 行目へ移り、押した見出しが強調される。
- **カーソルを追う。** エディタの 3 行目を押す。`control click --css ".cm-line" --text "見出し 3"`、`control wait --css ".outline-pane .item.current[data-line='3']"`、`control wait --css ".outline-pane .item.current[data-line='12']" --gone`、`control click --css ".cm-line" --text "7 個は見出しではない"`、`control wait --css ".statusbar" --text "行 7,"`、`control wait --css ".outline-pane .item.current[data-line='6']"` を順に実行する。強調が `見出し 3` へ移る。見出しではない 7 行目を押すと、その前の `見出し 6` が強調される。
- **キーで移動する。** タブから `Tab` で見出しへ進み、選ぶ。`control record --feature outline --entry "見出しのキー"`、`control click --role tab --name "アウトライン"`、`control press --key Tab`、`control press --key Tab`、`control press --key Enter`、`control wait --css ".statusbar" --text "行 2,"`、`control wait --css ".outline-pane .item.current[data-line='2']"`、`control click --role tab --name "アウトライン"`、`control press --key Tab`、`control press --key Space`、`control wait --css ".statusbar" --text "行 1,"`、`control wait --css ".outline-pane .item.current[data-line='1']"` を順に実行する。`Enter` で 2 行目、`Space` で 1 行目へ移る。
- **見出しを編集する。** 見出しに書き足し、新しい見出しも作る。`control record --feature outline --entry "見出しの編集"`、`control click --css ".cm-line" --text "見出し 3"`、`control press --key End`、`control type --value "の続き"`、`control wait --css ".outline-pane .item[data-line='3']" --text "見出し 3の続き"`、`control press --key Enter`、`control type --value "## 足した見出し"`、`control wait --css ".outline-pane .item[data-line='4']" --text "足した見出し"`、`control wait --css ".outline-pane .item[data-line='13']" --text "Setext の見出し 2"`、`control note --path "verify-vault/特殊/見出しとリンク.md" --contains "## 足した見出し" --as edited` を順に実行する。書いた文字と新しい見出しが一覧に出て、後ろの見出しの行の番号が 1 ずつ増える。
- **遠くの見出しへ移動する。** 4002 行のノートの最後の見出しを押す。`control record --feature outline --entry "長いノートの見出し"`、`control click --css "[role='treeitem'][data-path='特殊/長いノート.md']"`、`control wait --css ".tab.active .title" --text "長いノート"`、`control click --css ".outline-pane .item[data-line='4002']"`、`control wait --css ".statusbar" --text "行 4002,"`、`control wait --css ".cm-line" --text "節 40"`、`control snapshot --as long`、`control screenshot --as long` を順に実行する。スクリーンショットで、画面の外にあった `節 40` がエディタの中に見える。
- **見出しのないノートを開く。** 空のノートを開く。`control click --css "[role='treeitem'][data-path='特殊/空.md']"`、`control wait --css ".tab.active .title" --text "空"`、`control wait --css ".outline-pane .notice" --text "見出しはありません"` を順に実行する。前のノートの見出しは残らない。
- **右ペインを開閉する。** 見出しのあるノートに戻し、それぞれの入り口で閉じて開く。`control record --feature outline --entry "右ペインの開閉のボタン"`、`control click --css ".tab" --text "見出しとリンク"`、`control wait --css ".outline-pane .item[data-line='1']"`、`control click --css ".titlebar button[aria-label='右ペインの開閉']"`、`control wait --css ".outline-pane .item[data-line='1']" --gone`、`control click --css ".titlebar button[aria-label='右ペインの開閉']"`、`control wait --css ".outline-pane .item[data-line='1']"`、`control record --feature outline --entry "Ctrl+Shift+Backslash"`、`control press --key Ctrl+Shift+Backslash`、`control wait --css ".outline-pane .item[data-line='1']" --gone`、`control press --key Ctrl+Shift+Backslash`、`control wait --css ".outline-pane .item[data-line='1']"`、`control record --feature outline --entry "メニューの右ペインの開閉"`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "右ペインの開閉"`、`control wait --css ".outline-pane .item[data-line='1']" --gone`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "右ペインの開閉"`、`control wait --css ".outline-pane .item[data-line='1']"` を順に実行する。どの入り口でも、開くと `アウトライン` の一覧が戻る。
- **ファイルモードで使う。** ノート保管フォルダの外のファイルを開く。`control record --feature outline --entry "ファイルモードの右ペイン"`、`control open-file --path "verify-vault-2/はじめに.md"`、`control wait --css ".tab.active .title" --text "はじめに" --window file`、`control wait --css ".outline-pane .item[data-line='1']" --text "はじめに" --window file`、`control click --css ".cm-line" --text "へのリンク" --window file`、`control wait --css ".statusbar" --text "行 3," --window file`、`control click --css ".outline-pane .item[data-line='1']" --window file`、`control wait --css ".statusbar" --text "行 1," --window file`、`control snapshot --as file-mode --window file`、`control screenshot --as file-mode --window file` を順に実行する。右ペインに `はじめに` の見出しが出て、押すと 1 行目へ移る。
- **ファイルモードで右ペインを開閉する。** それぞれの入り口で閉じて開く。`control record --feature outline --entry "ファイルモードの右ペインの開閉のボタン"`、`control click --role button --name "右ペインの開閉" --window file`、`control wait --css ".outline-pane .item[data-line='1']" --gone --window file`、`control click --role button --name "右ペインの開閉" --window file`、`control wait --css ".outline-pane .item[data-line='1']" --window file`、`control record --feature outline --entry "ファイルモードの Ctrl+Shift+Backslash"`、`control press --key Ctrl+Shift+Backslash --window file`、`control wait --css ".outline-pane .item[data-line='1']" --gone --window file`、`control press --key Ctrl+Shift+Backslash --window file`、`control wait --css ".outline-pane .item[data-line='1']" --window file`、`control record --feature outline --entry "ファイルモードのメニュー"`、`control click --role button --name "メニュー" --window file`、`control click --css "[role='menuitem']" --text "右ペインの開閉" --window file`、`control wait --css ".outline-pane .item[data-line='1']" --gone --window file`、`control click --role button --name "メニュー" --window file`、`control click --css "[role='menuitem']" --text "右ペインの開閉" --window file`、`control wait --css ".outline-pane .item[data-line='1']" --window file` を順に実行する。どの入り口でも閉じて開く。
- **証拠を取る。** 変わったファイルを確かめる。`control changes --vault verify-vault`、`control changes --vault verify-vault-2`、`control snapshot --as after --window main`、`control screenshot --as after --window main` を順に実行する。`verify-vault` は `変更 特殊/見出しとリンク.md` の 1 行だけで、`verify-vault-2` は `変更なし` である。

## 落とし穴

- 右ペインは、起動のたびに `バックリンク` タブから始まる。
- 見出しは `data-line`(行の番号)で選ぶ。`--text "見出し 1"` のような指定は、ほかの見出しやノートの本文にも合う。
- 見出しを押すと、フォーカスはエディタへ移る。続けてキーで選ぶときは、`アウトライン` タブを押し直してから `Tab` を押す。
- ファイルモードのウィンドウを開いたあとは、どの操作にも `--window main` か `--window file` を付ける。
- 見出しへ移動しただけでは、ノートは変わらない。`changes` に出るのは、書き足したノートだけである。
