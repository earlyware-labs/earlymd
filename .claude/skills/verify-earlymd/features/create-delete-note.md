# ノートとフォルダーを作り、削除する

ファイルツリーで選んだ場所に、新しいノートかフォルダーを作る機能である。いらなくなったものは、確認してから Windows のごみ箱へ送る。

## 含まれる動作

- `create-named` は、名前を付けてノートを作り、開く。
- `create-untitled` は、名前を聞かずに `無題` のノートを作り、開く。
- `create-folder` は、フォルダーを作る。
- `create-cancel` は、名前の入力を取り消すと、何も作らない。
- `create-reject` は、使えない名前と、すでにある名前を断る。
- `delete-confirm` は、送る前に確認し、取り消すと何も消さない。
- `delete-send` は、確認のあとに、開いているタブを閉じてからごみ箱へ送る。保存できていない変更があれば、先にその扱いを尋ねる。

## ユーザーから見た入り口

- 名前を付けてノートを作る: ファイルツリーの上の `＋ノート` を押す。フォルダーか、ツリーの空いた所を右クリックし、`新規ノート` を選ぶ。
- `無題` のノートを作る: `Ctrl+N` を押すか、[≡] メニューで `新規ノート` を選ぶ。
- フォルダーを作る: ファイルツリーの上の `＋フォルダ` を押す。フォルダーか、ツリーの空いた所を右クリックし、`新規フォルダ` を選ぶ。
- 名前を決める: `Enter` を押すか、入力欄の外を押す。`Esc` を押すと取り消す。
- 削除する: ツリーの行にフォーカスを置いて `Delete` を押す。行を右クリックし、`ごみ箱へ送る` を選ぶ。
- 右クリックのメニューをキーで出す: ツリーの行にフォーカスを置いて、`Shift+F10` かアプリケーションキーを押す。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- `control changes --vault verify-vault` が `変更なし` と出す。
- `verify-vault` の最上位と `深い` に、`無題.md` と、手順で作る名前のものがない。

- **ボタンでノートを作る。** 何も選ばずに `＋ノート` を押し、名前を入れる。`control record --feature create-delete-note --entry "＋ノートのボタン"`、`control changes --vault verify-vault`、`control click --role button --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control type --value "ボタンのノート"`、`control press --key Enter`、`control wait --css ".tab.active .title" --text "ボタンのノート"`、`control wait --css "[role='treeitem'][data-path='ボタンのノート.md']"`、`control note --path "verify-vault/ボタンのノート.md" --as button`、`control screenshot --as button` を順に実行する。最上位に 0 バイトのノートができ、前面のタブになる。
- **作ったノートに書く。** そのまま本文を入れる。`control click --css ".cm-content"`、`control type --value "# 作ったノート"`、`control note --path "verify-vault/ボタンのノート.md" --contains "# 作ったノート" --as written` を順に実行する。作ったノートに自動で保存される。
- **フォルダーを選んで作る。** `深い` を選んでから `＋ノート` を押し、入力欄の外を押して決める。`control record --feature create-delete-note --entry "＋ノートのボタンと外のクリック"`、`control click --css "[role='treeitem'][data-path='深い']"`、`control click --role button --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control type --value "外で決めたノート"`、`control click --css ".cm-content"`、`control wait --css ".tab.active .title" --text "外で決めたノート"`、`control note --path "verify-vault/深い/外で決めたノート.md" --as outside-click` を順に実行する。選んだフォルダーの中にできる。
- **Ctrl+N で作る。** 名前を聞かれずに作る。`control record --feature create-delete-note --entry "Ctrl+N"`、`control press --key Ctrl+N`、`control wait --css ".tab.active .title" --text "無題"`、`control note --path "verify-vault/深い/無題.md" --as ctrl-n` を順に実行する。選んでいたノートと同じ `深い` に、`無題.md` ができる。
- **メニューから作る。** 同じ場所にもう 1 つ作る。`control record --feature create-delete-note --entry "メニューの新規ノート"`、`control click --role button --name "メニュー"`、`control click --role menuitem --name "新規ノート Ctrl+N"`、`control wait --css ".tab.active .title" --text "無題 1"`、`control note --path "verify-vault/深い/無題 1.md" --as menu` を順に実行する。名前が重ならないよう、`無題 1.md` になる。
- **右クリックでノートを作る。** フォルダーのメニューから作る。`control record --feature create-delete-note --entry "フォルダーの右クリックの新規ノート"`、`control click --css "[role='treeitem'][data-path='深い']" --button right`、`control wait --css "[role='menu'][aria-label='ファイルツリーのメニュー']"`、`control screenshot --as folder-menu`、`control click --role menuitem --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control type --value "右クリックのノート"`、`control press --key Enter`、`control wait --css ".tab.active .title" --text "右クリックのノート"`、`control note --path "verify-vault/深い/右クリックのノート.md" --as context-menu` を順に実行する。右クリックしたフォルダーの中にできる。
- **右クリックでフォルダーを作る。** 同じメニューをキーで出し、フォルダーを作る。`control record --feature create-delete-note --entry "Shift+F10 と新規フォルダ"`、`control click --css "[role='treeitem'][data-path='深い']"`、`control click --css "[role='treeitem'][data-path='深い']"`、`control press --key Shift+F10`、`control click --role menuitem --name "新規フォルダ"`、`control wait --css ".file-tree input[aria-label='新しいフォルダの名前']"`、`control type --value "作ったフォルダー"`、`control press --key Enter`、`control wait --css "[role='treeitem'][data-path='深い/作ったフォルダー']"` を順に実行する。`深い` の中にフォルダーが出る。
- **ボタンでフォルダーを作る。** 作ったフォルダーを選び、その中に作る。`control record --feature create-delete-note --entry "＋フォルダのボタン"`、`control click --css "[role='treeitem'][data-path='深い/作ったフォルダー']"`、`control click --role button --name "新規フォルダ"`、`control wait --css ".file-tree input[aria-label='新しいフォルダの名前']"`、`control type --value "中のフォルダー"`、`control press --key Enter`、`control wait --css "[role='treeitem'][data-path='深い/作ったフォルダー/中のフォルダー']"`、`control press --key Ctrl+N`、`control wait --css ".tab.active .title" --text "無題"`、`control note --path "verify-vault/深い/作ったフォルダー/中のフォルダー/無題.md" --as in-folder` を順に実行する。新しいフォルダーが選ばれていて、続けて作ったノートがその中に入る。
- **ツリーの空いた所から作る。** すべて折りたたみ、行のない所を右クリックする。`control record --feature create-delete-note --entry "ツリーの空いた所の右クリック"`、`control click --role button --name "すべて折りたたむ"`、`control wait --css "[role='treeitem'][data-path='深い/作ったフォルダー']" --gone`、`control click --css ".tree" --at bottom --button right`、`control click --role menuitem --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control type --value "空いた所のノート"`、`control press --key Enter`、`control wait --css ".tab.active .title" --text "空いた所のノート"`、`control note --path "verify-vault/空いた所のノート.md" --as empty-area`、`control click --css ".tree" --at bottom --button right`、`control click --role menuitem --name "新規フォルダ"`、`control wait --css ".file-tree input[aria-label='新しいフォルダの名前']"`、`control type --value "空いた所のフォルダー"`、`control press --key Enter`、`control wait --css "[role='treeitem'][data-path='空いた所のフォルダー']"` を順に実行する。どちらも最上位にできる。
- **作るのを取り消す。** 名前を途中まで入れて `Esc` を押し、次に空のまま `Enter` を押す。`control record --feature create-delete-note --entry "名前の入力の Esc と空の Enter"`、`control wait --css "[role='treeitem'][data-path='空いた所のフォルダー'][aria-selected='true']"`、`control click --role button --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control type --value "取り消すノート"`、`control press --key Escape`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']" --gone`、`control click --role button --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control press --key Enter`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']" --gone`、`control note --path "verify-vault/空いた所のフォルダー/取り消すノート.md" --missing` を順に実行する。入力欄が消え、ノートはできない。
- **使えない名前を断る。** `?` を含む名前と、すでにある名前を入れる。`control record --feature create-delete-note --entry "使えない名前"`、`control click --role button --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control type --value "だめ?"`、`control press --key Enter`、`control wait --css ".name-error" --text "名前に次の文字は使えません"`、`control screenshot --as invalid`、`control press --key Escape`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']" --gone`、`control click --css "[role='treeitem'][data-path='ボタンのノート.md']"`、`control wait --css ".tab.active .title" --text "ボタンのノート"`、`control click --role button --name "新規ノート"`、`control wait --css ".file-tree input[aria-label='新しいノートの名前']"`、`control type --value "ボタンのノート"`、`control press --key Enter`、`control wait --css ".notification" --text "ノートを作れませんでした：同じ名前のものが既にあります：ボタンのノート.md"`、`control screenshot --as duplicate`、`control note --path "verify-vault/ボタンのノート.md" --contains "# 作ったノート"` を順に実行する。使えない名前では、入力欄の下に理由が出る。すでにある名前では通知が出て、元のノートの中身は変わらない。
- **Delete で確認を出し、取り消す。** ノートの行で `Delete` を押す。`control record --feature create-delete-note --entry "Delete キー"`、`control click --css "[role='treeitem'][data-path='ボタンのノート.md']"`、`control wait --css ".tab.active .title" --text "ボタンのノート"`、`control click --css "[role='treeitem'][data-path='ボタンのノート.md']"`、`control press --key Delete`、`control wait --css "dialog[open]" --text "「ボタンのノート」をごみ箱へ送りますか？"`、`control snapshot --as confirm`、`control screenshot --as confirm`、`control click --role button --name "キャンセル" --within "dialog[open]"`、`control wait --css "dialog[open]" --gone`、`control wait --css "[role='treeitem'][data-path='ボタンのノート.md']"`、`control wait --css ".tab.active .title" --text "ボタンのノート"`、`control note --path "verify-vault/ボタンのノート.md" --contains "# 作ったノート"` を順に実行する。ノートもタブも残る。
- **右クリックで確認を出し、取り消す。** フォルダーのメニューから選び、`Esc` で閉じる。`control record --feature create-delete-note --entry "右クリックのごみ箱へ送る"`、`control click --css "[role='treeitem'][data-path='空いた所のフォルダー']" --button right`、`control click --role menuitem --name "ごみ箱へ送る"`、`control wait --css "dialog[open]" --text "フォルダ「空いた所のフォルダー」と、その中のすべての項目をごみ箱へ送りますか？"`、`control press --key Escape`、`control wait --css "dialog[open]" --gone`、`control wait --css "[role='treeitem'][data-path='空いた所のフォルダー']"` を順に実行する。フォルダーでは、中の項目も送ることを知らせる。取り消すと残る。
- **アプリケーションキーで確認を出し、取り消す。** ファイルの行のメニューから選ぶ。`control record --feature create-delete-note --entry "アプリケーションキーのごみ箱へ送る"`、`control click --css "[role='treeitem'][data-path='空いた所のノート.md']"`、`control wait --css ".tab.active .title" --text "空いた所のノート"`、`control click --css "[role='treeitem'][data-path='空いた所のノート.md']"`、`control press --key ContextMenu`、`control click --role menuitem --name "ごみ箱へ送る"`、`control wait --css "dialog[open]" --text "「空いた所のノート」をごみ箱へ送りますか？"`、`control click --role button --name "キャンセル" --within "dialog[open]"`、`control wait --css "dialog[open]" --gone`、`control note --path "verify-vault/空いた所のノート.md"` を順に実行する。ノートは残る。
- **証拠を取る。** できたファイルを確かめる。`control changes --vault verify-vault`、`control snapshot --as after`、`control screenshot --as after` を順に実行する。`changes` は `追加` の 7 行だけで、`変更` と `削除` はない。7 行は、`ボタンのノート.md`、`空いた所のノート.md`、`深い` の下の `外で決めたノート.md`、`無題.md`、`無題 1.md`、`右クリックのノート.md`、`作ったフォルダー/中のフォルダー/無題.md` である。

## 落とし穴

- **`delete-send` は未検証である。** 確認のダイアログで `ごみ箱へ送る` を押すと、ユーザーの本物のごみ箱に入るので押さない。取り消しまでが通っても、削除を検証済みと報告しない。
- `＋ノート` は名前を聞くが、`Ctrl+N` と [≡] メニューは聞かずに `無題` を作る。
- 作る場所は、ツリーで選んでいるもので決まる。フォルダーならその中、ノートなら同じフォルダー、何も選んでいなければ最上位である。
- 名前が重なるかどうかは、作る場所の中で決まる。すでにある名前を試すときは、先に同じ場所のものを選ぶ。
- フォルダーの行を押すと、選ぶと同時に開閉する。行にフォーカスだけを置きたいときは、2 回押して元の開閉に戻す。
- `changes` にはファイルだけが出る。空のフォルダーは、ツリーの行で確かめる。
- ファイルモードの `Ctrl+N` は、保存先を選ぶ別の動作である。[.md を 1 つずつ開く](./file-mode.md)で扱う。
- リンクからノートを作る動作は、[リンクとバックリンクをたどる](./follow-links.md)で扱う。
