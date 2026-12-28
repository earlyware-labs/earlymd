# Mermaid の図を表示する

言語名に `mermaid` を付けたコードブロックを、図として表示する機能である。図を押すと元の文が見えて編集でき、カーソルを外へ移すと図に戻る。文に誤りがあれば、図の代わりに理由と元の文を出す。

## 含まれる動作

- `mermaid-draw` は、コードブロックを図として描く。
- `mermaid-edit` は、図を元の文に切り替え、編集した内容で描き直す。
- `mermaid-keys` は、矢印キーで図の中へ入る。
- `mermaid-error` は、描けない理由と元の文を出し、直すと図に替える。
- `mermaid-new` は、新しく書いたコードブロックを図にする。

## ユーザーから見た入り口

- 図を見る: `mermaid` のコードブロックがあるノートを開き、カーソルをブロックの外に置く。
- 元の文を編集する: 図か、エラーの表示を押す。
- キーで入る: 図のすぐ上の行で `↓`、行末で `→`、図のすぐ下の行で `↑`、行頭で `←` を押す。
- 新しい図を書く: 言語名に `mermaid` を付けたコードブロックを書き、カーソルを外へ移す。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- `control changes --vault verify-vault` が `変更なし` と出す。

- **図を見る。** 図が 2 つあるノートを開く。`control record --feature mermaid --entry "ノートを開く"`、`control changes --vault verify-vault`、`control click --css "[role='treeitem'][data-path='検証']"`、`control click --css "[role='treeitem'][data-path='検証/見本図.md']"`、`control wait --css ".tab.active .title" --text "見本図"`、`control wait --css ".cm-lp-mermaid-svg" --text "受付"`、`control wait --css ".cm-lp-mermaid-svg" --text "完了"`、`control wait --css ".cm-lp-mermaid-svg svg"`、`control wait --css ".cm-line" --text "graph LR" --gone`、`control wait --css ".cm-lp-mermaid-has-error" --text "Mermaid の図を描けません"`、`control snapshot --as before`、`control screenshot --as before` を順に実行する。1 つ目は `受付` から `完了` への矢印の図になる。スクリーンショットで、2 つの箱と矢印を確かめる。2 つ目は文に誤りがあり、`Mermaid の図を描けません` と、誤りの行と、元の文が出る。
- **図の下の行を押す。** 描かれた直後に、図のすぐ下の行の右の余白を押す。`control record --feature mermaid --entry "図の下の行のクリック"`、`control click --css ".cm-line" --text "図の後の行"`、`control wait --css ".statusbar" --text "行 8,"`、`control screenshot --as below` を順に実行する。押した行にカーソルが入る。2 つ目の図は、元の文に切り替わらない。
- **図を押して編集する。** 元の文に 1 行足し、カーソルを外へ移す。`control record --feature mermaid --entry "図のクリック"`、`control click --css ".cm-lp-mermaid-svg"`、`control wait --css ".cm-line" --text "graph LR"`、`control wait --css ".cm-lp-mermaid-svg" --gone`、`control screenshot --as source`、`control click --css ".cm-line" --text "B[完了]"`、`control press --key End`、`control press --key Enter`、`control type --value "B --> C[保管]"`、`control note --path "verify-vault/検証/見本図.md" --contains "B --> C[保管]" --as edited`、`control click --css ".cm-line" --text "終わりの行"`、`control wait --css ".cm-lp-mermaid-svg" --text "保管"`、`control wait --css ".cm-line" --text "graph LR" --gone`、`control screenshot --as redrawn` を順に実行する。押すと元の文が見え、外へ移ると `保管` の箱が加わった図になる。
- **上下の行から入る。** 図のすぐ上とすぐ下の行から、矢印キーで入る。`control record --feature mermaid --entry "↓ と ↑"`、`control click --css ".cm-line" --text "図の前の行"`、`control press --key ArrowDown`、`control wait --css ".cm-line" --text "graph LR"`、`control wait --css ".statusbar" --text "行 4,"`、`control click --css ".cm-line" --text "図の後の行"`、`control wait --css ".cm-line" --text "graph LR" --gone`、`control press --key ArrowUp`、`control wait --css ".cm-line" --text "graph LR"`、`control wait --css ".statusbar" --text "行 8,"` を順に実行する。上からは開きの囲みの行、下からは閉じの囲みの行に入り、元の文が見える。
- **行末と行頭から入る。** 同じ 2 つの行の端から、矢印キーで入る。`control record --feature mermaid --entry "→ と ←"`、`control click --css ".cm-line" --text "図の前の行"`、`control wait --css ".cm-line" --text "graph LR" --gone`、`control press --key End`、`control press --key ArrowRight`、`control wait --css ".cm-line" --text "graph LR"`、`control wait --css ".statusbar" --text "行 4,"`、`control click --css ".cm-line" --text "図の後の行"`、`control wait --css ".cm-line" --text "graph LR" --gone`、`control press --key Home`、`control press --key ArrowLeft`、`control wait --css ".cm-line" --text "graph LR"`、`control wait --css ".statusbar" --text "行 8,"` を順に実行する。`↓` と `↑` のときと同じ行に入る。
- **誤りを直す。** エラーの表示を押し、閉じかっこを足す。`control record --feature mermaid --entry "エラーの表示のクリック"`、`control click --css ".cm-line" --text "終わりの行"`、`control click --css ".cm-lp-mermaid-has-error"`、`control click --css ".cm-line" --text "A[壊れた図"`、`control press --key End`、`control type --value "]"`、`control note --path "verify-vault/検証/見本図.md" --contains "A[壊れた図]" --as fixed`、`control click --css ".cm-line" --text "終わりの行"`、`control wait --css ".cm-lp-mermaid-svg" --text "壊れた図"`、`control wait --css ".cm-lp-mermaid-has-error" --gone` を順に実行する。エラーの表示が消え、`壊れた図` の箱が 1 つの図になる。
- **新しい図を書く。** 最後の行の下にブロックを書く。`control record --feature mermaid --entry "コードブロックを書く"`、`control click --css ".cm-line" --text "終わりの行"`、`control press --key End`、`control press --key Enter`、`control press --key Enter`、`control type --value "~~~mermaid"`、`control press --key Enter`、`control type --value "sequenceDiagram"`、`control press --key Enter`、`control type --value "Alice->>Bob: 依頼"`、`control press --key Enter`、`control type --value "~~~"`、`control note --path "verify-vault/検証/見本図.md" --contains "Alice->>Bob: 依頼" --as new`、`control click --css ".cm-line" --text "終わりの行"`、`control wait --css ".cm-lp-mermaid-svg" --text "依頼"`、`control wait --css ".cm-lp-mermaid-svg" --index 2` を順に実行する。`Alice` から `Bob` への矢印の図が 3 つ目に加わる。
- **証拠を取る。** 変わったファイルを確かめる。`control wait --css ".save-status" --text "保存済み"`、`control changes --vault verify-vault`、`control snapshot --as after`、`control screenshot --as after` を順に実行する。`changes` は `変更 検証/見本図.md` の 1 行だけである。スクリーンショットに図が 3 つ写り、エラーの表示はない。

## 落とし穴

- 図の中の文字があるだけでは、線や箱が正しく描かれた証明にならない。スクリーンショットを開いて、箱と矢印を見る。
- **`図の下の行を押す` は、1.0.0-rc19 では失敗する。** カーソルが 2 行下の別の行に入る。エディタの高さより短いノートで起きた。失敗したら、製品の不具合として報告し、残りの手順を続ける。
- 初めて図を描くときは、`図を描いています…` と出てから少し時間がかかる。`.cm-lp-mermaid` ではなく `.cm-lp-mermaid-svg` を待つ。
- カーソルがブロックの中にある間は、図が出ない。別の行へ移してから判定する。
- 閉じの囲みがないブロックと、引用(`>`)の中のブロックは、図にならない。これは仕様である。
- 手順では、囲みに `~~~` を使っている。バッククォートは、シェルの引用符の中で別の意味になる。
- 図の中のリンクとクリックの定義は、安全のため働かない。
