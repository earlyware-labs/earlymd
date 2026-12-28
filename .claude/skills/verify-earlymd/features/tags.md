# タグでノートを絞り込む

ノートの本文の `#タグ` とフロントマターの `tags` を集め、左ペインに件数つきの木で並べる機能である。タグを選ぶと、そのタグを持つノートが下に並び、押すとノートが開く。`#階層/子` のように `/` で区切ったタグは、親の下に入る。

## 含まれる動作

- `tags-list` は、ノート保管フォルダの中のタグを、ノートの件数つきで並べる。
- `tags-filter` は、選んだタグを持つノートを一覧にする。
- `tags-open-note` は、一覧からノートを開く。
- `tags-tree` は、階層のあるタグを開閉する。
- `tags-sort` は、タグの並び順を変え、次の起動でも同じ並び順にする。
- `tags-mark` は、本文の中のタグに色を付ける。
- `tags-update` は、保存したノートのタグを一覧に反映する。

## ユーザーから見た入り口

- 一覧を出す: 左ペインの `タグ` タブを選ぶ。
- 左ペインを閉じているときに出す: `Ctrl+\` を押すか、[≡] メニューで `左ペインの開閉` を選ぶか、画面の上端の `左ペインの開閉` ボタン(`◧`)を押す。
- タグを選ぶ: タグの行を押すか、行にフォーカスを置いて `Enter` か `Space` を押す。
- 階層を開閉する: 行の左の `▸` か `▾` を押すか、行にフォーカスを置いて `→` か `←` を押す。
- ノートを開く: 下の一覧でノートの名前を押す。
- 並び順を変える: `並び順` ボタンを押すか、ボタンにフォーカスを置いて `Enter`、`Space`、`↓` のどれかを押し、項目を選ぶ。
- タグを付ける: ノートの本文に `#タグ` と書くか、フロントマターの `tags` か `tag` に書く。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- 左ペインに `ファイル` タブの中身が出ている。

- **一覧を出す。** 左ペインのタブを選ぶ。`control record --feature tags --entry "左ペインのタグタブ"`、`control changes --vault verify-vault`、`control click --role tab --name "タグ"`、`control wait --css ".tag-row[data-tag='本文タグ'] .count" --text "1" --exact`、`control wait --css ".tag-row[data-tag='単数形'] .count" --text "1" --exact`、`control wait --css ".tag-row[data-tag='フロントマター'] .count" --text "1" --exact`、`control wait --css ".tag-row[data-tag='コードの中']" --gone`、`control wait --css ".tag-row[data-tag='123']" --gone`、`control snapshot --as list`、`control screenshot --as list` を順に実行する。本文だけにある `本文タグ` と、フロントマターだけにある `単数形` と `フロントマター` は、どれも 1 件である。コードの中の `#コードの中` と、数字だけの `#123` は並ばない。
- **タグで絞り込む。** 本文だけにあるタグを押す。`control click --css ".tag-row[data-tag='本文タグ']"`、`control wait --css ".tag-notes .heading" --text "1 件のノート"`、`control wait --css ".tag-notes .note[data-path='特殊/タグ.md']"`、`control wait --css ".tag-notes .note" --index 1 --gone` を順に実行する。下の一覧は `特殊` の `タグ` の 1 件だけになる。
- **フロントマターのタグで絞り込む。** `tag` に書いた `単数形` と、`tags` に書いた `フロントマター/タグ` を選ぶ。`control click --css ".tag-row[data-tag='単数形']"`、`control wait --css ".tag-notes .heading .name" --text "単数形" --exact`、`control wait --css ".tag-notes .note[data-path='特殊/タグ.md']"`、`control click --css ".tag-row[data-tag='フロントマター'] .twisty"`、`control click --css ".tag-row[data-tag='フロントマター/タグ']"`、`control wait --css ".tag-notes .heading .name" --text "フロントマター/タグ" --exact`、`control wait --css ".tag-notes .note[data-path='特殊/タグ.md']"`、`control wait --css ".tag-notes .note" --index 1 --gone` を順に実行する。どちらでも、下の一覧は `特殊` の `タグ` になる。
- **ノートを開く。** 一覧のノートを押す。`control click --css ".tag-notes .note[data-path='特殊/タグ.md']"`、`control wait --css ".tab.active .title" --text "タグ"`、`control wait --css ".cm-lp-tag" --text "#本文タグ"`、`control wait --css ".cm-lp-tag" --text "#コードの中" --gone`、`control screenshot --as note` を順に実行する。前面のタブが `タグ` になる。本文の `#本文タグ` に色が付き、コードの中の `#コードの中` には付かない。
- **階層をマウスで開く。** `階層` の左の `▸` を押す。`control record --feature tags --entry "階層の ▸ と ▾"`、`control wait --css ".tag-row[data-tag='階層/子']" --gone`、`control click --css ".tag-row[data-tag='階層'] .twisty"`、`control wait --css ".tag-row[data-tag='階層/子']"`、`control click --css ".tag-row[data-tag='階層'] .twisty"`、`control wait --css ".tag-row[data-tag='階層/子']" --gone`、`control click --css ".tag-row[data-tag='階層'] .twisty"`、`control wait --css ".tag-row[data-tag='階層/子']"` を順に実行する。開くと `子` が出て、もう一度押すと消える。選んだタグは `フロントマター/タグ` のまま変わらない。
- **階層をキーで開き、タグを選ぶ。** `子` の行にフォーカスを置き、キーだけで進む。`control record --feature tags --entry "タグの行のキー"`、`control click --css ".tag-row[data-tag='階層/子']"`、`control press --key ArrowRight`、`control wait --css ".tag-row[data-tag='階層/子/孫']"`、`control press --key ArrowDown`、`control press --key Enter`、`control wait --css ".tag-notes .heading .name" --text "階層/子/孫"`、`control press --key ArrowUp`、`control press --key Space`、`control wait --css ".tag-row.selected .name" --text "子"`、`control press --key ArrowLeft`、`control wait --css ".tag-row[data-tag='階層/子/孫']" --gone` を順に実行する。`Enter` で `階層/子/孫`、`Space` で `階層/子` が選ばれ、`←` で `孫` が消える。
- **並び順をマウスで変える。** 件数の多い順にする。`control record --feature tags --entry "並び順のボタン"`、`control click --role button --name "並び順：タグ名（A→Z）"`、`control click --role menuitemradio --name "該当数（多い順）"`、`control wait --role button --name "並び順：該当数（多い順）"`、`control wait --css ".tag-row:first-child" --text "TODO"`、`control snapshot --as sorted`、`control screenshot --as sorted` を順に実行する。先頭が、件数の最も多い `TODO` になる。
- **並び順をキーで変える。** ボタンにフォーカスを置き、キーだけで選ぶ。`control record --feature tags --entry "並び順のキー"`、`control click --role button --name "並び順：該当数（多い順）"`、`control press --key Escape`、`control press --key Enter`、`control wait --css ".sort-menu"`、`control press --key Escape`、`control wait --css ".sort-menu" --gone`、`control press --key Space`、`control wait --css ".sort-menu"`、`control press --key Escape`、`control wait --css ".sort-menu" --gone`、`control press --key ArrowDown`、`control wait --css ".sort-menu"`、`control press --key ArrowUp`、`control press --key Enter`、`control wait --role button --name "並び順：タグ名（Z→A）"`、`control wait --css ".tag-row:first-child" --text "TODO" --gone` を順に実行する。どのキーでもメニューが開く。メニューは今の並び順から始まり、1 つ上の `タグ名（Z→A）` になる。先頭のタグが替わる。
- **タグを足す。** 開いているノートの本文にタグを書く。`control record --feature tags --entry "本文に書く"`、`control click --css ".cm-line" --text "本文の途中の"`、`control press --key End`、`control type --value " #検証タグ"`、`control note --path "verify-vault/特殊/タグ.md" --contains "#検証タグ" --as added`、`control wait --css ".tag-row[data-tag='検証タグ'] .count" --text "1" --exact` を順に実行する。自動保存のあと、`検証タグ` が一覧に 1 件で加わる。
- **左ペインを開閉する。** ペインを閉じ、それぞれの入り口で開く。`control record --feature tags --entry "左ペインの開閉のボタン"`、`control click --css ".titlebar button[aria-label='左ペインの開閉']"`、`control wait --css ".tag-row" --gone`、`control click --css ".titlebar button[aria-label='左ペインの開閉']"`、`control wait --css ".tag-row[data-tag='検証タグ']"`、`control record --feature tags --entry "Ctrl+Backslash"`、`control press --key Ctrl+Backslash`、`control wait --css ".tag-row" --gone`、`control press --key Ctrl+Backslash`、`control wait --css ".tag-row[data-tag='検証タグ']"`、`control record --feature tags --entry "メニューの左ペインの開閉"`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "左ペインの開閉"`、`control wait --css ".tag-row" --gone`、`control click --role button --name "メニュー"`、`control click --css "[role='menuitem']" --text "左ペインの開閉"`、`control wait --css ".tag-row[data-tag='検証タグ']"` を順に実行する。どの入り口でも閉じて開き、開くと `タグ` の一覧が戻る。
- **並び順を覚えていることを確かめる。** 起動し直し、もう一度タグを出す。`control record --feature tags --entry "次の起動"`、`control restart`、`control click --role tab --name "タグ"`、`control wait --role button --name "並び順：タグ名（Z→A）"`、`control wait --css ".tag-row[data-tag='検証タグ'] .count" --text "1" --exact` を順に実行する。選んだ並び順のまま、足したタグも残っている。
- **証拠を取る。** 変わったファイルを確かめる。`control changes --vault verify-vault`、`control snapshot --as after`、`control screenshot --as after` を順に実行する。`changes` は `変更 特殊/タグ.md` の 1 行だけである。

## 落とし穴

- `verify-vault` には乱数で作ったタグがある。件数を確かめるタグは、`本文タグ` や `階層` のように、固定のノートだけにあるものを使う。
- `--text` は部分一致なので、`--text "1"` は `41` にも合う。件数には `--exact` を付ける。
- 親のタグの件数には、下の階層のタグを持つノートも入る。
- フロントマターに書き足したタグが一覧に加わることは、この手順では確かめていない。
- 一覧は、保存と索引の更新のあとに変わる。`note` でディスクの中身を待ってから、`wait` で一覧を確かめる。
- タグの行を押すと選ぶだけで、階層は開かない。開くのは `▸` か `→` である。
- 本文の中のタグを押しても、絞り込みは始まらない。カーソルがそこへ移るだけである。
- 起動し直すと、左ペインは `ファイル` タブに戻る。並び順はノート保管フォルダごとに残る。
- ファイルモードのウィンドウには、タグの一覧がない。
