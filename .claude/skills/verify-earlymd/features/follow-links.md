# リンクとバックリンクをたどる

ノートの中の `[[Wiki リンク]]` と Markdown の相対リンクを押して、リンク先のノートを開く機能である。リンク先がまだなければ、確認してから作る。右ペインには、前面のノートを指すリンクの一覧(バックリンク)が出る。

## 含まれる動作

- `link-open` は、Wiki リンクの先のノートを開く。
- `link-heading` は、リンクが指す見出しの行へ移動する。
- `link-relative` は、Markdown の相対リンクの先のノートを開く。
- `link-complete` は、`[[` のあとの文字からノート名の候補を出し、リンクを入れる。
- `link-create` は、リンク先がないときに、確認してからノートを作る。
- `backlink-list` は、前面のノートを指すリンクを一覧にする。
- `backlink-open` は、バックリンクからリンク元のノートか、その行へ移動する。

## ユーザーから見た入り口

- 整形されたリンクを押す。
- カーソルのある行やソース表示で、`[[...]]` のまま見えているリンクを `Ctrl` を押しながら押す。
- エディタに `[[` を入力し、候補を選ぶ。
- 右ペインの `バックリンク` で、リンク元の名前を押す。
- 右ペインの `バックリンク` で、リンクのある行を押す。

## control での操作

前提条件:

- `control launch --mode vault` で起動し、`control doctor` が `操作してよい` と出している。
- 右ペインの `バックリンク` タブが選ばれている。
- `verify-vault` の最上位に `別のリンク.md` がない。

- **Wiki リンクを押す。** `索引` を開き、最初のリンクを押す。`control record --feature follow-links --entry "整形されたリンク"`、`control click --css "[role='treeitem'][data-path='ノート']"`、`control click --css "[role='treeitem'][data-path='ノート/索引.md']"`、`control wait --css ".tab.active .title" --text "索引"`、`control click --css ".cm-lp-link" --text "見出しとリンク"`、`control wait --css ".tab.active .title" --text "見出しとリンク"` を順に実行する。リンク先のノートが前面のタブになる。
- **記法のままのリンクを押す。** `索引` に戻り、リンクの行にカーソルを置いてから、`Ctrl` を押しながら押す。`control record --feature follow-links --entry "記法のままのリンクの Ctrl+クリック"`、`control click --css ".tab" --text "索引"`、`control wait --css ".tab.active .title" --text "索引"`、`control click --css ".cm-line" --text "# 索引"`、`control press --key ArrowDown`、`control press --key ArrowDown`、`control click --css ".cm-line" --text "[[見出しとリンク]]" --at text --ctrl`、`control wait --css ".tab.active .title" --text "見出しとリンク"` を順に実行する。`見出しとリンク` のタブが前面になる。
- **見出しへ移動する。** 見出しを指すリンクを押す。`control click --css ".cm-lp-link" --text "見出しに別名"`、`control wait --css ".tab.active .title" --text "フロントマター"`、`control wait --css ".cm-line" --text "フロントマターの後の見出し"`、`control screenshot --as heading` を順に実行する。`フロントマター` が開き、ステータスバーの行が見出しの行(32 行目)になる。
- **バックリンクの一覧を見る。** `見出しとリンク` のタブに戻る。`control record --feature follow-links --entry "バックリンクの行"`、`control click --css ".tab" --text "見出しとリンク"`、`control wait --css ".backlinks-pane .source[data-path='ノート/索引.md']"`、`control wait --css ".backlinks-pane .source[data-path='特殊/Markdownリンク.md']"`、`control snapshot --as backlinks`、`control screenshot --as backlinks` を順に実行する。Wiki リンクのリンク元と、Markdown のリンク元の両方が並ぶ。
- **バックリンクの行へ移動する。** `索引` の 3 行目を押す。`control click --css ".backlinks-pane .source[data-path='ノート/索引.md'] .link[data-line='3']"`、`control wait --css ".tab.active .title" --text "索引"`、`control wait --css ".statusbar" --text "行 3,"` を順に実行する。リンクのある行にカーソルが移る。
- **リンク元の名前から開く。** `見出しとリンク` に戻り、Markdown のリンク元を開く。`control record --feature follow-links --entry "バックリンクの名前"`、`control click --css ".tab" --text "見出しとリンク"`、`control click --css ".backlinks-pane .source[data-path='特殊/Markdownリンク.md'] .source-name"`、`control wait --css ".tab.active .title" --text "Markdownリンク"` を順に実行する。前面のタブが `Markdownリンク` になる。
- **相対リンクを押す。** 開いたノートの `相対` を押す。`control record --feature follow-links --entry "Markdown の相対リンク"`、`control click --css ".cm-lp-link" --text "相対"`、`control wait --css ".tab.active .title" --text "見出しとリンク"` を順に実行する。`見出しとリンク` が前面になる。
- **作成を取り消す。** まだないノートへのリンクを押し、取り消す。`control record --feature follow-links --entry "リンク先のないリンク"`、`control click --css "[role='treeitem'][data-path='編集']"`、`control click --css "[role='treeitem'][data-path='編集/リンク書換.md']"`、`control wait --css ".tab.active .title" --text "リンク書換"`、`control click --css ".cm-lp-link" --text "別のリンク"`、`control wait --css "dialog[open]" --text "ノートを作成しますか"`、`control click --role button --name "キャンセル" --within "dialog[open]"`、`control wait --css "dialog[open]" --gone`、`control note --path "verify-vault/別のリンク.md" --missing` を順に実行する。ファイルはできない。
- **作成する。** もう一度押し、作る。`control click --css ".cm-lp-link" --text "別のリンク"`、`control click --role button --name "作成する" --within "dialog[open]"`、`control wait --css ".tab.active .title" --text "別のリンク"`、`control note --path "verify-vault/別のリンク.md" --as created`、`control wait --css "[role='treeitem'][data-path='別のリンク.md']"` を順に実行する。0 バイトのノートが最上位にでき、前面のタブになる。
- **リンクを補完する。** 作ったノートで `[[` から候補を選ぶ。`control record --feature follow-links --entry "[[ の補完"`、`control click --css ".cm-content"`、`control type --value "[[見出しと"`、`control wait --css ".cm-tooltip-autocomplete [role='option']" --text "見出しとリンク"`、`control screenshot --as complete`、`control press --key Enter`、`control note --path "verify-vault/別のリンク.md" --contains "[[見出しとリンク]]" --as completed` を順に実行する。候補の 1 つ目が選ばれ、閉じかっこも入る。
- **証拠を取る。** 新しいリンクがバックリンクに加わったことを確かめる。`control click --css ".tab" --text "見出しとリンク"`、`control wait --css ".backlinks-pane .source[data-path='別のリンク.md']"`、`control snapshot --as after`、`control screenshot --as after`、`control changes --vault verify-vault` を順に実行する。`changes` は `追加 別のリンク.md` の 1 行だけである。

## 落とし穴

- `http(s)` のリンクは、ユーザーの既定のブラウザーで本当に開く。`Markdownリンク` の `外部`、`https://example.com/` で始まるリンク、`参照形式` と並ぶ `ref2` を押さない。
- PDF や画像へのリンクは、ユーザーの既定のアプリで開く。押さない。
- カーソルのある行では、リンクが `[[...]]` のまま見える。その行のリンクを確かめるときは、先に別の行へカーソルを移す。
- `特殊/長いノート.md` には `フロントマター` へのリンクが約 4000 個ある。`フロントマター` のバックリンクは件数で判定しない。
- バックリンクは、保存と索引の更新のあとに変わる。`wait` でリンク元が現れるのを待つ。
- 補完の候補は、入力してから少し遅れて出る。候補を待たずに `Enter` を押すと、改行が入る。
