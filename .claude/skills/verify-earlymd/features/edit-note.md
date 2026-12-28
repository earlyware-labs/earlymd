# ノートを編集して保存する

ファイルツリーから開いたノートを、整形表示のまま編集する機能である。入力が止まると約 2 秒で自動的に保存する。編集していない部分の改行コードと BOM は変わらない。

## 含まれる動作

- `edit-open` は、ファイルツリーからノートを開く。
- `edit-autosave` は、入力が止まったあとに自動で保存する。
- `edit-save-now` は、自動保存を待たずに保存する。
- `edit-checkbox` は、整形されたチェックボックスを押して、完了と未完了を切り替える。
- `edit-source` は、整形表示と、記法をそのまま見せるソース表示を切り替える。
- `edit-readonly` は、安全に保存できないノートを読み取り専用で開く。

## ユーザーから見た入り口

- 開く: ファイルツリーの行を押すか、行にフォーカスを置いて `Enter` を押す。
- 保存する: 入力を止めて待つ。`Ctrl+S` を押す。[≡] メニューで `保存` を選ぶ。
- チェックボックスを切り替える: 整形されたチェックボックスを押す。
- ソース表示を切り替える: `Ctrl+E` を押すか、[≡] メニューで `ソース表示の切り替え` を選ぶ。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- `control changes --vault verify-vault` が `変更なし` と出す。

- **ノートを開く。** フォルダーを開き、ノートを押す。`control record --feature edit-note --entry "ツリーのクリックと自動保存"`、`control changes --vault verify-vault`、`control click --css "[role='treeitem'][data-path='編集']"`、`control click --css "[role='treeitem'][data-path='編集/入力-混在.md']"`、`control wait --css ".tab.active .title" --text "入力-混在"`、`control wait --css ".save-status" --text "保存済み"`、`control note --path "verify-vault/編集/入力-混在.md" --as before`、`control screenshot --as before` を順に実行する。`changes` は `変更なし` である。`入力` が見出しとして表示され、`#` は見えない。
- **自動で保存する。** 行の末尾に文字を足し、何もせずに待つ。`control click --css ".cm-line" --text "二行目"`、`control press --key End`、`control type --value " 自動"`、`control wait --css ".save-status" --text "未保存"`、`control note --path "verify-vault/編集/入力-混在.md" --contains "二行目 自動" --as autosave`、`control wait --css ".save-status" --text "保存済み"` を順に実行する。ファイルは 7 バイト増え、CRLF の数と LF だけの数は `before` と同じである。
- **Ctrl+S で保存する。** 続けて入力し、すぐに保存する。`control record --feature edit-note --entry "Ctrl+S"`、`control type --value " 手動"`、`control press --key Ctrl+S`、`control note --path "verify-vault/編集/入力-混在.md" --contains "二行目 自動 手動" --timeout 0.5 --as ctrl-s` を順に実行する。`commands.log` で、`type` から `note` までが 2 秒より短いことを確かめる。2 秒以上なら自動保存と区別できないので、やり直す。
- **メニューで保存する。** 同じように入力し、メニューから保存する。`control record --feature edit-note --entry "メニューの保存"`、`control type --value " メニュー"`、`control click --role button --name "メニュー"`、`control click --role menuitem --name "保存 Ctrl+S"`、`control note --path "verify-vault/編集/入力-混在.md" --contains "手動 メニュー" --timeout 0.5 --as menu` を順に実行する。時刻の確かめ方は `Ctrl+S` と同じである。
- **キーボードで開く。** ツリーの行から `Enter` で別のノートを開く。`control record --feature edit-note --entry "ツリーの Enter"`、`control click --css "[role='treeitem'][data-path='編集/リンク書換.md']"`、`control wait --css ".tab.active .title" --text "リンク書換"`、`control click --css "[role='treeitem'][data-path='編集']"`、`control press --key Enter`、`control wait --css "[role='treeitem'][data-path='編集/チェック.md']"`、`control press --key ArrowDown`、`control press --key Enter`、`control wait --css ".tab.active .title" --text "チェック"` を順に実行する。前面のタブが `チェック` になる。
- **チェックボックスを切り替える。** 入れ子のチェックボックスを押す。`control record --feature edit-note --entry "チェックボックス"`、`control click --css ".cm-content [role='checkbox']" --index 1`、`control note --path "verify-vault/編集/チェック.md" --contains "  - [x] 入れ子" --as checkbox` を順に実行する。変わるのは 1 文字だけで、BOM は `あり` のままである。
- **Ctrl+E でソース表示にする。** 記法を見せる。`control record --feature edit-note --entry "Ctrl+E"`、`control press --key Ctrl+E`、`control wait --css ".statusbar" --text "ソース表示"`、`control wait --css ".cm-line" --text "# チェック"`、`control wait --css ".cm-content [role='checkbox']" --gone`、`control screenshot --as source` を順に実行する。チェックボックスの代わりに `- [x]` が見える。
- **メニューで整形表示に戻す。** 同じ切り替えをメニューで行う。`control record --feature edit-note --entry "メニューのソース表示の切り替え"`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "ソース表示の切り替え"`、`control wait --css ".cm-content [role='checkbox']"` を順に実行する。チェックボックスが戻る。
- **読み取り専用のノートを守る。** 単独の CR を含むノートで入力を試す。`control record --feature edit-note --entry "読み取り専用のノート"`、`control click --css "[role='treeitem'][data-path='改行']"`、`control click --css "[role='treeitem'][data-path='改行/孤立CR.md']"`、`control wait --css ".save-status" --text "読み取り専用"`、`control click --css ".cm-line" --text "LF の行"`、`control type --value "書けない"`、`control press --key Ctrl+S`、`control wait --css ".cm-line" --text "書けない" --gone`、`control note --path "verify-vault/改行/孤立CR.md" --as readonly` を順に実行する。入力した文字は画面に出ず、次の `changes` にこのノートが出ない。
- **証拠を取る。** 変わったファイルを確かめる。`control changes --vault verify-vault`、`control snapshot --as after`、`control screenshot --as after` を順に実行する。`changes` は `変更 編集/チェック.md` と `変更 編集/入力-混在.md` の 2 行だけである。

## 落とし穴

- 約 2 秒で自動保存が動く。`Ctrl+S` とメニューの確かめでは、`type`、保存、`note` の 3 つか 4 つのコマンドを 1 回のシェルの呼び出しにまとめる。
- `保存済み` は、入力の直前にも出ている。入力のあとの `未保存` を見るか、ディスクの中身を待ってから判定する。
- カーソルのある行では、記法がそのまま見える。整形表示を確かめるときは、別の行にカーソルを置く。
- [≡] メニューの `保存` は、`保存済みのタブをすべて閉じる` と文字が重なる。`--role menuitem --name "保存 Ctrl+S"` で選ぶ。
- フォルダーの行を押すと、開いていれば閉じる。前の手順で開いたフォルダーをもう一度押さない。
- 前面のタブを切り替えた直後は、エディタが `読み込み中…` のことがある。タブの名前を `wait` で確かめてから入力する。
- `type` は確定した文字だけを入れる。日本語入力の変換中の動きは、[日本語入力で変換して確定する](./ime-input.md) で確かめる。
