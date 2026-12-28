# ノート保管フォルダ全体を検索する

ノート保管フォルダの中のすべてのノートから、検索語を含む行を探す機能である。結果の行を押すと、そのノートの該当する行へ移動する。

## 含まれる動作

- `search-open` は、それぞれの入り口から検索の入力欄を出す。
- `search-hit` は、一致したノートと行の数、一致した行を表示する。
- `search-jump` は、結果の行からノートの該当する行へ移動する。
- `search-open-note` は、結果のノート名からノートを開く。
- `search-and` は、空白で区切ったすべての語を含むノートだけを出す。
- `search-none` は、一致がないことを知らせる。

## ユーザーから見た入り口

- `Ctrl+Shift+F` を押す。
- [≡] メニューで `保管フォルダを検索` を選ぶ。
- 左ペインの `検索` タブを選び、入力欄を押す。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- 左ペインに `ファイル` タブの中身が出ている。

- **キーで開いて検索する。** `Ctrl+Shift+F` を押し、すぐに入力する。`control record --feature search-vault --entry "Ctrl+Shift+F"`、`control press --key Ctrl+Shift+F`、`control wait --css ".search-box input"`、`control type --value "置換前"`、`control wait --css ".search-pane .summary" --text "1 件のノート・3 行"`、`control wait --css ".results .match mark" --text "置換前"` を順に実行する。結果のノートは `編集` の `置換` だけである。
- **結果の行へ移動する。** 4 行目の結果を押す。`control click --css ".results .note[data-path='編集/置換.md'] .match[data-line='4']"`、`control wait --css ".tab.active .title" --text "置換"`、`control wait --css ".statusbar" --text "行 4,"`、`control snapshot --as jump`、`control screenshot --as jump` を順に実行する。ノートが開き、ステータスバーのカーソルの位置が 4 行目になる。
- **メニューから開く。** 左ペインを `ファイル` に戻し、メニューから検索を開く。`control record --feature search-vault --entry "メニュー"`、`control click --role tab --name "ファイル"`、`control wait --css ".search-box input" --gone`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "保管フォルダを検索"`、`control wait --css ".search-box input"` を順に実行する。検索の入力欄が出て、前の検索語が選ばれている。
- **すべての語で絞る。** 2 つの語を空白で区切って入れる。`control type --value "入れ子 済み"`、`control wait --css ".results .note[data-path='編集/チェック.md']"`、`control wait --css ".results .note[data-path='特殊/タスク.md']" --gone` を順に実行する。両方の語がある `チェック` は出て、`済み` がない `タスク` は出ない。
- **ノート名から開く。** 結果のノート名を押す。`control click --css ".results .note[data-path='編集/チェック.md'] .note-name"` と `control wait --css ".tab.active .title" --text "チェック"` を順に実行する。前面のタブが `チェック` になる。
- **タブから開く。** 左ペインのタブで検索を開き、一致しない語を入れる。`control record --feature search-vault --entry "左ペインの検索タブ"`、`control click --role tab --name "ファイル"`、`control click --role tab --name "検索"`、`control click --css ".search-box input"`、`control press --key Ctrl+A`、`control type --value "どこにもない語xyz"`、`control wait --css ".search-pane .notice" --text "見つかりませんでした"` を順に実行する。結果の一覧がなくなる。
- **証拠を取る。** 検索がノートを変えていないことを確かめる。`control snapshot --as none`、`control screenshot --as none`、`control changes --vault verify-vault` を順に実行する。`changes` は `変更なし` である。

## 落とし穴

- 検索は、入力が止まって約 0.3 秒たってから始まる。前の検索語の結果が残っている間に判定しないよう、期待する件数かノートを `wait` で待つ。
- 索引の作成中は、結果の代わりに `索引を作成中…` と出る。
- `Ctrl+Shift+F` とメニューは、入力欄の文字をすべて選ぶので、`type` で置き換わる。`検索` タブを押しただけでは選ばないので、`Ctrl+A` が要る。
- 1 件のノートに出る行は、はじめの数行だけである。多いときは `ほか N 行を表示` を押してから数える。
- 保存していない入力も検索の対象になる。ディスクの中身と比べるときは、先に保存する。
- `verify-vault` には乱数で作ったノートがある。件数を確かめる語は、`置換前` のように固定のノートだけにあるものを使う。
