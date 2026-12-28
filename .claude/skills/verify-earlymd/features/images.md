# 画像を表示して挿入する

ノートの `![[画像]]` と `![説明](画像)` を、その場に画像として表示する機能である。画像のファイルをエディタに落とすか、画像を貼り付けると、画像を保存してリンクを挿入する。保存先は、ノート保管フォルダでは添付フォルダ、ファイルモードでは開いているファイルと同じフォルダーである。外部の画像(`https://...`)は読み込まない。

## 含まれる動作

- `image-show` は、ノート保管フォルダの中の画像を表示する。
- `image-size` は、リンクで指定した大きさで表示する。
- `image-missing` は、見つからない画像の名前を知らせる。
- `image-external` は、外部の画像を読み込まず、URL を文字で出す。
- `image-edit` は、画像を押すと元の記法を見せ、編集できるようにする。
- `image-drop` は、落とした画像を保存し、リンクを挿入する。
- `image-paste` は、クリップボードの画像を保存し、リンクを挿入する。

## ユーザーから見た入り口

- 見る: 画像へのリンクがあるノートを開く。
- 記法を編集する: 表示された画像を押すか、リンクのある行にカーソルを移す。
- 落とす: エクスプローラーから、画像のファイルをエディタへドラッグする。ノート保管フォルダのウィンドウでも、ファイルモードのウィンドウでもできる。
- 貼り付ける: 画像をコピーし、エディタで `Ctrl+V` を押すか、右クリックのメニューで `貼り付け` を選ぶ。クリップボードに文字もあれば、画像ではなく文字が入る。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- `control changes --vault verify-vault` が `変更なし` と出す。
- `verify-vault/attachments` に `落とす画像.png` がない。

- **画像を見る。** 画像へのリンクが並ぶノートを開く。`control record --feature images --entry "ノートを開く"`、`control changes --vault verify-vault`、`control click --css "[role='treeitem'][data-path='検証']"`、`control click --css "[role='treeitem'][data-path='検証/見本画像.md']"`、`control wait --css ".tab.active .title" --text "見本画像"`、`control wait --css ".cm-lp-image-line img[alt='見本.png']"`、`control wait --css ".cm-lp-image img" --index 2`、`control wait --css ".cm-lp-image img" --index 3 --gone`、`control wait --css ".cm-lp-image img"`、`control snapshot --as before`、`control screenshot --as before` を順に実行する。`wait` は画像を 3 つ出し、どれも `元の大きさ 120×80` で `読み込み済み` である。表示の大きさは、`60x40` を指定した 2 つ目だけが `60×40` で、ほかは `120×80` である。スクリーンショットに青い長方形が 3 つ写る。
- **表示しない画像を確かめる。** 同じノートの残りの 2 つを見る。`control wait --css ".cm-lp-image-error" --text "画像が見つかりません：見つからない見本.png"`、`control wait --css ".cm-lp-image-external" --text "外部画像（読み込みません）"`、`control wait --css ".cm-lp-image-external" --text "https://example.com/sample.png"`、`control wait --css "img[src^='http'][src*='example.com']" --gone` を順に実行する。理由とファイルの名前、または URL が文字で出る。外部の画像は表示されない。
- **画像の下の行を押す。** 表示された直後に、最後の行の右の余白を押す。`control record --feature images --entry "画像の下の行のクリック"`、`control click --css ".cm-line" --text "ここに落とす"`、`control wait --css ".statusbar" --text "行 13,"`、`control screenshot --as below` を順に実行する。押した行にカーソルが入る。
- **画像を押して編集する。** 1 つ目の画像を押し、幅を足す。`control record --feature images --entry "画像のクリック"`、`control click --css ".cm-lp-image-line img" --index 0`、`control wait --css ".cm-line" --text "![[見本.png]]"`、`control wait --css ".cm-lp-image-block img"`、`control press --key End`、`control press --key ArrowLeft`、`control press --key ArrowLeft`、`control type --value "|30"`、`control note --path "verify-vault/検証/見本画像.md" --contains "![[見本.png|30]]" --as resized`、`control press --key ArrowDown`、`control wait --css ".cm-lp-image-line img" --index 0`、`control screenshot --as resized` を順に実行する。押すと記法が見え、画像はその下に残る。書き換えると、表示の大きさが `30×20` になる。
- **カーソルを移して編集する。** キーで画像の行に入り、離れる。`control record --feature images --entry "カーソルの移動"`、`control press --key ArrowDown`、`control wait --css ".statusbar" --text "行 5,"`、`control wait --css ".cm-line" --text "![[見本.png|60x40]]"`、`control press --key ArrowDown`、`control wait --css ".cm-line" --text "![[見本.png|60x40]]" --gone` を順に実行する。カーソルのある行だけ記法が見え、離れると画像だけに戻る。
- **画像を落とす。** ノート保管フォルダの外のファイルを、`ここに落とす` の文字の上に落とす。`control record --feature images --entry "ドラッグ＆ドロップ"`、`control drop --path "incoming/落とす画像.png" --css ".cm-line" --text "ここに落とす" --at text`、`control note --path "verify-vault/検証/見本画像.md" --contains "![[attachments/落とす画像.png]]" --as dropped`、`control note --path "verify-vault/検証/見本画像.md" --contains "ここに![[attachments/落とす画像.png]]落とす"`、`control note --path "verify-vault/attachments/落とす画像.png" --as saved`、`control note --path "incoming/落とす画像.png" --as original`、`control wait --css ".cm-lp-image img[alt='attachments/落とす画像.png']"`、`control snapshot --as dropped`、`control screenshot --as dropped` を順に実行する。落とした文字の位置にリンクが入る。`saved` と `original` の SHA-256 は同じである。画像は `元の大きさ 90×60` で `読み込み済み` になる。
- **同じ名前の画像を落とす。** 名前が同じで中身の違うファイルを、別の行に落とす。`control drop --path "incoming/別の画像/落とす画像.png" --css ".cm-line" --text "大きさの指定" --at text`、`control note --path "verify-vault/検証/見本画像.md" --contains "![[attachments/落とす画像 1.png]]" --as dropped-again`、`control note --path "verify-vault/attachments/落とす画像 1.png" --as saved-again`、`control note --path "incoming/別の画像/落とす画像.png" --as original-again`、`control note --path "verify-vault/attachments/落とす画像.png" --as saved-first`、`control wait --css ".cm-lp-image img[alt='attachments/落とす画像 1.png']"` を順に実行する。番号の付いた別のファイルになる。`saved-again` の SHA-256 は `original-again` と同じで、`saved-first` は、前の手順の `saved` から変わらない。画像は `元の大きさ 60×90` で `読み込み済み` になる。
- **ほかの形式と場所を見る。** JPEG と SVG があるノートを開く。`control record --feature images --entry "ほかの形式の画像"`、`control click --css "[role='treeitem'][data-path='特殊']"`、`control click --css "[role='treeitem'][data-path='特殊/添付.md']"`、`control wait --css ".tab.active .title" --text "添付"`、`control wait --css ".cm-lp-image img[alt='図.svg']"`、`control wait --css ".cm-lp-image img[alt='写真 1.jpg']"`、`control screenshot --as formats` を順に実行する。どちらも `読み込み済み` で、`写真 1.jpg` の表示の大きさは、指定どおりの `200×100` である。
- **ファイルモードで落とす。** ノート保管フォルダの外のファイルを開き、画像を落とす。`control record --feature images --entry "ファイルモードのドラッグ＆ドロップ"`、`control open-file --path "verify-vault-2/二つ目.md"`、`control wait --css ".tab.active .title" --text "二つ目" --window file`、`control drop --path "incoming/落とす画像.png" --css ".cm-line" --text "本文。" --at text --window file`、`control note --path "verify-vault-2/二つ目.md" --contains "![](落とす画像.png)" --as file-mode`、`control note --path "verify-vault-2/落とす画像.png" --as file-mode-saved`、`control wait --css ".cm-lp-image img" --window file`、`control snapshot --as file-mode --window file`、`control screenshot --as file-mode --window file` を順に実行する。画像は、開いているファイルと同じフォルダーに保存され、`90×60` で表示される。
- **証拠を取る。** 変わったファイルを確かめる。`control changes --vault verify-vault`、`control changes --vault verify-vault-2`、`control snapshot --as after --window main`、`control screenshot --as after --window main` を順に実行する。`verify-vault` は `追加 attachments/落とす画像.png`、`追加 attachments/落とす画像 1.png`、`変更 検証/見本画像.md` の 3 行、`verify-vault-2` は `追加 落とす画像.png` と `変更 二つ目.md` の 2 行である。

## 落とし穴

- **`image-paste` は未検証である。** 貼り付けはユーザーのクリップボードを書き換えないと試せないので、`Ctrl+V` も、右クリックのメニューの `貼り付け` も実行しない。ドロップが通っても、貼り付けは検証済みと報告しない。
- 外部の画像への通信がないことは、この手順では確かめられない。確かめるのは、画像の代わりに URL の文字が出ることだけである。
- `control drop` は、ファイルが WebView に落とされたところから先を確かめる。エクスプローラーからドラッグする操作は確かめていない。報告にそう書く。
- **`画像の下の行を押す` と `画像を落とす` は、1.0.0-rc19 では失敗する。** 押した行の次の行にカーソルが入り、落とした行の前の行にリンクが入る。エディタの高さより短いノートで起き、長いノートのクリックでは起きなかった。失敗したら、製品の不具合として報告し、残りの手順を続ける。
- 画像の文字列が画面にあるだけでは、表示の証明にならない。`wait` が `img` に対して出す `読み込み済み` と元の大きさを見て、スクリーンショットも開く。
- `verify-vault` の `画像.png` と `写真 1.jpg` は 1×1 ピクセルなので、画面ではほとんど見えない。目で確かめるときは `見本.png` を使う。
- カーソルのある行では、画像がリンクの下に出る。整形された表示を確かめるときは、別の行へ移す。
- PDF などの画像以外のファイルを落としたときの動作は、この機能に含めていない。
