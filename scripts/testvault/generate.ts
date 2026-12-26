// 試験用の Vault を作る（Q1 の往復試験・Q4 の性能試験。実際の Obsidian Vault のコピーの代わり）。
// 決まった種（seed）から、いつも同じ内容（同じパス・同じバイト列）を作る。外部通信はしない。
//
// 使い方（リポジトリ直下、Node.js 24 以上）：
//   node scripts/testvault/generate.ts [--count <ノートの件数>] [--seed <種>] [--out <フォルダ>]
//   - --count：.md の件数（既定 300。Q4 は 5000）。固定の内容のノート（FIXED_NOTE_COUNT 件）より少なくはできない
//   - --seed：乱数の種（既定 1）
//   - --out：作る先（無いか空のフォルダ）。省略すると一時フォルダ（%TEMP%\earlymd-testvault-*）に作る。
//     リポジトリの中には作らない（生成物をリポジトリに入れないため）
//   作った先のパスを最後の行に出す。
//
// 中身：
//   - 固定の内容のノート（特殊/・改行/・編集/・改名/・名前/・深い/）：Obsidian の書き方を一通り、改行の混在・BOM・孤立した CR・
//     不正な UTF-8、Q1 の部分編集の対象（期待するバイト列を計算できるように内容を決めてある）
//   - 乱数で作るノート（ノート/）：上の書き方を混ぜ、互いにリンクし合う。改行・BOM・末尾の改行もばらつかせる
//   - 添付（attachments/：PNG・JPEG・PDF・SVG・MP3・.canvas）と .obsidian（設定の JSON・CSS・プラグインの README）
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 作る Vault の中身：Vault からの相対パス（区切りは /）→ バイト列 */
export type VaultFiles = Map<string, Buffer>;

export interface GenerateOptions {
  /** .md の件数（固定の内容のノートを含む） */
  count: number;
  seed: number;
}

export const DEFAULT_COUNT = 300;
export const DEFAULT_SEED = 1;
export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const utf8 = (s: string): Buffer => Buffer.from(s, "utf8");
/** LF の文字列を、指定の改行コードにする */
const withEol = (s: string, eol: string): string => s.replace(/\n/g, eol);
/** LF の文字列の改行を、CRLF と LF の交互にする（1 つ目の改行が CRLF） */
const mixEol = (s: string): string =>
  s
    .split("\n")
    .map((l, i, all) => (i === all.length - 1 ? l : l + (i % 2 === 0 ? "\r\n" : "\n")))
    .join("");

// ── 乱数（mulberry32。種が同じなら同じ列）──
export class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  /** 0 以上 1 未満 */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}

// ── 添付のバイト列（小さいが、それぞれの形式として正しいもの）──
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);
function pdf(): Buffer {
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}
const SVG = utf8('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#4a8"/></svg>\n');
// MP3 のフレームの見出し（中身は無音でなくてもよい。開かないので形だけ）
const MP3 = Buffer.concat([Buffer.from("ID3\u0003\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"), Buffer.alloc(64, 0)]);

// ── 固定の内容のノート ──

/** Q1 の部分編集・名前変更で使うノートのパス（期待するバイト列は Q1 の CDP の確かめが計算する） */
export const EDIT_FIXTURES = {
  /** 改行の混在・末尾の改行なし・フロントマター：5 行目（二行目）の末尾に 1 文字入れる */
  typeMixed: "編集/入力-混在.md",
  /** BOM・CRLF・本文中の U+FEFF：2 行目の末尾に 1 文字入れる */
  typeBomCrlf: "編集/入力-BOM-CRLF.md",
  /** 改行の混在（CRLF が多い）：2 行目の末尾で改行を入れて 1 文字 → 新しい改行は CRLF */
  enterMixed: "編集/改行入力-混在.md",
  /** BOM・CRLF のタスク：2 つ目のチェックボックス（入れ子）をクリック */
  checkbox: "編集/チェック.md",
  /** 改行の混在：リンク先「旧リンク」を「新しいリンク先」に打ち替える */
  linkEdit: "編集/リンク書換.md",
  /** 改行の混在：「置換前」をすべて「置き換えた後」に */
  replace: "編集/置換.md",
  /** 入力してから元に戻すと元のバイト列に戻る */
  undo: "編集/元に戻す.md",
  /** 名前変更の対象 */
  renameTarget: "改名/改名前.md",
  /** 名前変更の後の名前（拡張子なし） */
  renameNewName: "改名後",
  /** 閉じているリンク元（BOM・CRLF）：Rust が書き換える */
  renameClosedCrlf: "改名/閉じたリンク元-CRLF.md",
  /** 開いているリンク元（改行の混在）：エディタの編集として書き換えて保存 */
  renameOpenMixed: "改名/開いたリンク元-混在.md",
  /** 開いているリンク元（孤立した CR。読み取り専用）：画面は保存しない */
  renameOpenLoneCr: "改名/開いた孤立CRのリンク元.md",
  /** 閉じているリンク元（孤立した CR） */
  renameClosedLoneCr: "改名/閉じた孤立CRのリンク元.md",
  /** 閉じているリンク元（不正な UTF-8）：書き換えない */
  renameClosedInvalid: "改名/不正UTF8のリンク元.md",
  /** 孤立した CR（読み取り専用）：入力・チェックボックスで変わらない */
  loneCr: "改行/孤立CR.md",
  /** 不正な UTF-8（読み取り専用） */
  invalidUtf8: "改行/不正なUTF-8.md",
} as const;

/** 名前変更のリンク元の本文（name はリンク先のノート名。コードの中の [[改名前]] は書き換えない） */
export function renameLinkerBody(name: string): string {
  return [
    "# リンク元",
    `本文から [[${name}]] を参照する。`,
    `別名つき [[${name}|表示名]] と見出し [[${name}#節]]。`,
    "`[[改名前]]` はコードなので書き換えない。",
    `埋め込み ![[${name}]] と相対リンク [md](${name}.md)。`,
    "終わり",
  ].join("\n");
}

function fixedNotes(): VaultFiles {
  const f: VaultFiles = new Map();
  const md = (path: string, text: string) => f.set(path, utf8(text));

  md(
    "特殊/フロントマター.md",
    `---
title: "フロントマターの例: 引用符つき"
aliases:
  - 別名その1
  - "Alias Two"
tags:
  - 試験/フロントマター
  - project
tags_inline: [a, b, "c d"]
number: 42
float: 3.14
negative: -7
bool_true: true
bool_false: false
date: 2026-11-17
datetime: 2026-11-17T09:30:00+09:00
empty:
null_value: null
nested:
  key: value
  list:
    - 1
    - two
multiline: |
  1 行目
  2 行目
folded: >
  折り返し
  される文
url: https://example.com/path?q=1
---
# フロントマターの後の見出し

本文。フロントマターの値は書き換えない。
`,
  );

  md(
    "特殊/見出しとリンク.md",
    `# 見出し 1
## 見出し 2
### 見出し 3
#### 見出し 4
##### 見出し 5
###### 見出し 6
####### 7 個は見出しではない

Setext の見出し
===

Setext の見出し 2
---

- [[フロントマター]]
- [[フロントマター|別名で表示]]
- [[フロントマター#フロントマターの後の見出し]]
- [[フロントマター#フロントマターの後の見出し|見出しに別名]]
- [[見出しとリンク#^block-1]]
- [[#見出し 2]]
- [[#^block-1|同じノートのブロック]]
- [[特殊/コード]]
- [[存在しないノート]]
- [[ 前後に空白 ]]
- ![[日本語と絵文字]]
- ![[フロントマター#フロントマターの後の見出し]]
- ![[画像.png]]
- ![[画像.png|100]]
- ![[資料.pdf#page=2]]

この段落にはブロック ID がある。 ^block-1

> 引用の中の [[フロントマター]] ^quote-id
`,
  );

  md(
    "特殊/Markdownリンク.md",
    `# Markdown リンク

- [相対](見出しとリンク.md)
- [上の階層](../ノート/索引.md)
- [%エンコード](%E7%89%B9%E6%AE%8A/%E3%82%B3%E3%83%BC%E3%83%89.md)
- [空白を%20で](../%E5%90%8D%E5%89%8D/%E7%A9%BA%E7%99%BD%20%E3%81%A8%20%E8%A8%98%E5%8F%B7.md)
- [山括弧](<../名前/空白 と 記号.md>)
- [見出しへ](見出しとリンク.md#見出し-2)
- [題名つき](見出しとリンク.md "題名")
- [外部](https://example.com/)
- [メール](mailto:someone@example.com)
- <https://example.com/autolink>
- 素の URL https://example.com/bare
- [参照形式][ref1] と [短い参照][] と [ref2]
- ![画像](../attachments/画像.png)
- ![代替](<../attachments/写真 1.jpg> "写真")
- [PDF](../attachments/資料.pdf)
- [javascript](javascript:alert(1))

[ref1]: 見出しとリンク.md
[短い参照]: <コード.md> "題名"
[ref2]: https://example.com/ref2 'single'
`,
  );

  md(
    "特殊/タグ.md",
    `---
tags: [フロントマター/タグ, 試験]
tag: 単数形
---
#タグ #階層/子/孫 #日本語タグ #CamelCase #snake_case #ハイフン-付き #数字123
本文の途中の #本文タグ と、#TODO・#todo（大小）。
#123 は数字だけなのでタグではない。見出し記号との区別:
# これは見出し
\`#コードの中\` はタグではない。URL https://example.com/#anchor の # もタグではない。
`,
  );

  md(
    "特殊/タスク.md",
    `# タスク

- [ ] 未完了
- [x] 完了
- [X] 大文字の完了
- [/] 途中（Obsidian のテーマ用の記号）
- [-] 取り消し
  - [ ] 入れ子
    - [ ] さらに入れ子
1. [ ] 番号つき
* [ ] アスタリスク
+ [ ] プラス
- [ ]
- [ ] 末尾に空白${"  "}
`,
  );

  md(
    "特殊/表.md",
    `# 表

| 左 | 中央 | 右 |
|:---|:---:|---:|
| a | **太字** | 1 |
| [[フロントマター]] | \`code\` | 2 |
| パイプ \\| のエスケープ | ~~取消~~ | 3 |
| 長いセル長いセル長いセル長いセル長いセル長いセル | | 4 |

列の数が揃っていない表:

| a | b |
|---|---|
| 1 |
| 1 | 2 | 3 |
`,
  );

  md(
    "特殊/コード.md",
    `# コードブロック

\`\`\`js
const s = "**強調ではない** [[リンクではない]] #タグではない";
console.log(s);
\`\`\`

\`\`\`python
def f(x):
    return x ** 2  # コメント
\`\`\`

\`\`\`rust
fn main() { println!("{}", 1); }
\`\`\`

\`\`\`json
{ "a": [1, 2, { "b": null }] }
\`\`\`

\`\`\`html
<div class="x"><script>alert(1)</script></div>
\`\`\`

\`\`\`css
.a::before { content: "\\201C"; }
\`\`\`

\`\`\`sql
SELECT * FROM t WHERE name = 'x';
\`\`\`

\`\`\`bash
echo "$HOME" | grep -v '^#'
\`\`\`

\`\`\`
言語の指定なし
\`\`\`

~~~yaml
key: value
~~~

\`\`\`\`markdown
\`\`\`
入れ子のフェンス
\`\`\`
\`\`\`\`

    インデントのコードブロック
    2 行目

\`\`\`mermaid
graph TD
  A[開始] --> B{判断}
  B -->|はい| C[[サブルーチン]]
  B -->|いいえ| D[(DB)]
\`\`\`

\`\`\`mermaid
sequenceDiagram
  Alice->>Bob: こんにちは
\`\`\`

閉じていないフェンス:

\`\`\`
最後まで続く
`,
  );

  md(
    "特殊/引用とコールアウト.md",
    `# 引用

> 普通の引用
> 2 行目
>> 入れ子の引用

> [!note]
> ノートのコールアウト

> [!warning] 題名つきの警告
> 本文 **太字**

> [!tip]- 折りたたみ（閉）
> 中身

> [!info]+ 折りたたみ（開）
> 中身
> > [!quote] 入れ子のコールアウト
> > 引用

> [!TODO]
> 大文字の種類
`,
  );

  md(
    "特殊/脚注.md",
    `# 脚注

本文に脚注[^1]と、名前つきの脚注[^note]と、インライン脚注^[ここに書く]がある。

[^1]: 1 つ目の脚注。
[^note]: 名前つきの脚注。
    続きの行（インデント）。
`,
  );

  md(
    "特殊/数式.md",
    `# 数式（描画しないが壊さない）

インライン $E = mc^2$ と $\\frac{a}{b}$、ドル記号だけ $5 と $10。

$$
\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}
$$

$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$

\\$ エスケープしたドル記号 \\$
`,
  );

  md(
    "特殊/HTML.md",
    `# 生の HTML

<div align="center">中央寄せ <b>太字</b></div>

<details>
<summary>開閉</summary>

中の **Markdown**

</details>

<span style="color: red">赤</span> <kbd>Ctrl</kbd>+<kbd>S</kbd> <br>
<img src="https://example.com/x.png" onerror="alert(1)">
<script>alert("実行しない")</script>
<iframe src="https://example.com/"></iframe>
<!-- HTML のコメント -->
<mark>強調表示</mark> ==ハイライト==
`,
  );

  md(
    "特殊/コメント.md",
    `# コメント

本文 %%行内のコメント%% 続き。

%%
複数行の
コメント [[リンク]] #タグ
%%

閉じていない %% コメント
`,
  );

  md(
    "特殊/添付.md",
    `# 添付

![[画像.png]]
![[写真 1.jpg|200x100]]
![[資料.pdf]]
![[図.svg]]
![[音声.mp3]]
[[キャンバス.canvas]]
![[存在しない画像.png]]
![md の画像](../attachments/画像.png)
`,
  );

  md(
    "特殊/日本語と絵文字.md",
    `# 日本語と絵文字 🎉

ひらがな・カタカナ・漢字・全角英数ＡＢＣ１２３・半角ｶﾀｶﾅ。
絵文字: 😀 👍🏽 👨\u200d👩\u200d👧\u200d👦 🏳\ufe0f\u200d🌈 🇯🇵 ❤\ufe0f ☺\ufe0e 1\ufe0f⃣
結合文字: か\u3099（か＋濁点） e\u0301（e＋アクセント） 葛\u{E0100}（異体字セレクタ）
サロゲートペア: 𠮷野家 𩸽
ゼロ幅: a\u200bb a\u200dc
右から左: \u05e9\u05dc\u05d5\u05dd
制御に近い文字: タブ→\t←タブ\u3000全角空白→\u3000←
`,
  );

  md("特殊/長い行.md", `# 長い行\n\n${"長い行の文字列。".repeat(2500)}\n`);
  {
    const lines = ["# 長いノート", ""];
    for (let i = 1; i <= 4000; i++) {
      lines.push(i % 100 === 0 ? `## 節 ${i / 100}` : `${i} 行目：[[フロントマター]] #長い ${"本文".repeat(i % 7)}`);
    }
    md("特殊/長いノート.md", `${lines.join("\n")}\n`);
  }
  md("特殊/空.md", "");
  md("特殊/空白だけ.md", "\n\n   \n\t\n");

  // 改行・BOM・符号化
  const sample = "# 見出し\n一行目\n二行目\n- [ ] タスク\n";
  md("改行/LF.md", sample);
  md("改行/CRLF.md", withEol(sample, "\r\n"));
  md("改行/混在.md", "# 混在\r\nCRLF の行\nLF の行\r\nCRLF の行\n\nLF の行\r\n");
  f.set(EDIT_FIXTURES.loneCr, utf8("# 孤立した CR\r\n- [ ] a\r- [ ] b\nLF の行\n"));
  md("改行/末尾改行なし.md", "# 末尾の改行なし\n最後の行");
  md("改行/末尾改行なし-CRLF.md", "# 末尾の改行なし\r\n最後の行");
  md("改行/末尾改行2つ.md", "# 末尾の改行が 2 つ\n\n");
  md("改行/改行だけ.md", "\r\n");
  f.set("改行/BOM付きLF.md", Buffer.concat([BOM, utf8(sample)]));
  f.set("改行/BOM付きCRLF.md", Buffer.concat([BOM, utf8(withEol(sample, "\r\n"))]));
  f.set("改行/BOMと本文のFEFF.md", Buffer.concat([BOM, utf8("\ufeff本文の先頭にも U+FEFF\n")]));
  f.set("改行/BOMだけ.md", BOM);
  // Shift_JIS の「日本語」（UTF-8 として不正）
  f.set(EDIT_FIXTURES.invalidUtf8, Buffer.concat([utf8("# 不正な UTF-8\n"), Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]), utf8("\n- [ ] a\n")]));

  // 部分編集の対象（Q1）
  md(EDIT_FIXTURES.typeMixed, "---\r\ntags: [編集]\n---\r\n# 入力\n二行目\r\n三行目\n最後の行（改行なし）");
  f.set(EDIT_FIXTURES.typeBomCrlf, Buffer.concat([BOM, utf8("# BOM と CRLF\r\n二行目\ufeff途中の FEFF\r\n三行目\r\n")]));
  md(EDIT_FIXTURES.enterMixed, "# 改行の入力\r\n二行目\r\n三行目\nLF の行\r\n");
  f.set(
    EDIT_FIXTURES.checkbox,
    Buffer.concat([BOM, utf8("# チェック\r\n\r\n- [ ] 一つ目\r\n  - [ ] 入れ子\r\n- [x] 済み\r\n\r\n終わり\r\n")]),
  );
  md(EDIT_FIXTURES.linkEdit, "# リンクの書き換え\r\n前の行\n本文 [[旧リンク|表示]] と [[別のリンク]]\r\n後の行\n");
  md(EDIT_FIXTURES.replace, "# 置換\r\n置換前 と 置換前\n変えない行\r\n置換前で終わる\n`置換前` コードの中も\r\n");
  md(EDIT_FIXTURES.undo, "# 元に戻す\r\n本文\n終わり\r\n");

  // 名前変更（Q1）
  md(EDIT_FIXTURES.renameTarget, "# 改名前\n\n## 節\n本文\n");
  const linker = renameLinkerBody("改名前");
  f.set(EDIT_FIXTURES.renameClosedCrlf, Buffer.concat([BOM, utf8(`${withEol(linker, "\r\n")}\r\n`)]));
  md(EDIT_FIXTURES.renameOpenMixed, `${mixEol(linker)}\r\n`);
  md(EDIT_FIXTURES.renameOpenLoneCr, `${linker.replace("\n", "\r")}\n`);
  md(EDIT_FIXTURES.renameClosedLoneCr, `${linker.replace("\n", "\r")}\n`);
  f.set(EDIT_FIXTURES.renameClosedInvalid, Buffer.concat([utf8(`${linker}\n`), Buffer.from([0x82, 0xa0, 0x0a])]));

  // 名前（空白・記号・全角）と深いフォルダ
  md("名前/空白 と 記号.md", "# 空白と記号\n");
  md("名前/記号 & (括弧) 'q' +,;=@!~ 100%.md", "# 記号\n");
  md("名前/#ハッシュ^キャレット[角括弧].md", "# リンクに使えない記号を含む名前\n");
  md("名前/全角\u3000空白と．ドット.md", "# 全角\n");
  md("名前/ドット.の.多い.名前.md", "# ドット\n");
  md("名前/UPPER lower MiXeD.md", "# 大文字小文字\n");
  md("名前/絵文字🎉の名前.md", "# 絵文字\n");
  md("名前/結合文字か\u3099.md", "# 結合文字（NFD）の名前\n");
  md("名前/ 前に空白.md", "# 前に空白\n");
  const deep = Array.from({ length: 10 }, (_, i) => `階層${i + 1}`).join("/");
  md(`深い/${deep}/奥のノート.md`, "# 奥のノート\n[[フロントマター]]\n");
  md("深い/空白 の フォルダ/中 の ノート.md", "# 中のノート\n");
  md("ノート/索引.md", "# 索引\n\n[[見出しとリンク]] [[タグ]] [[コード]]\n");
  return f;
}

function attachments(): VaultFiles {
  const f: VaultFiles = new Map();
  f.set("attachments/画像.png", PNG);
  f.set("attachments/写真 1.jpg", JPEG);
  f.set("attachments/資料.pdf", pdf());
  f.set("attachments/図.svg", SVG);
  f.set("attachments/音声.mp3", MP3);
  f.set("attachments/キャンバス.canvas", utf8(`${JSON.stringify({ nodes: [{ id: "a", type: "text", text: "カード", x: 0, y: 0, width: 200, height: 60 }], edges: [] }, null, "\t")}\n`));
  f.set("attachments/メモ.txt", utf8("テキストファイル（.md ではない）\r\n"));
  return f;
}

function obsidianFolder(): VaultFiles {
  const f: VaultFiles = new Map();
  const json = (path: string, value: unknown) => f.set(`.obsidian/${path}`, utf8(JSON.stringify(value, null, 2)));
  json("app.json", { attachmentFolderPath: "attachments", newLinkFormat: "shortest", useMarkdownLinks: false, alwaysUpdateLinks: true });
  json("appearance.json", { theme: "obsidian", cssTheme: "", baseFontSize: 16, enabledCssSnippets: ["sample"] });
  json("core-plugins.json", ["file-explorer", "global-search", "backlink", "tag-pane", "outline"]);
  json("community-plugins.json", ["sample-plugin"]);
  json("hotkeys.json", { "editor:toggle-bold": [{ modifiers: ["Mod"], key: "B" }] });
  json("workspace.json", { main: { id: "x", type: "split", children: [] }, active: "x", lastOpenFiles: ["特殊/フロントマター.md"] });
  json("plugins/sample-plugin/data.json", { setting: true, 日本語: "値" });
  f.set(".obsidian/plugins/sample-plugin/manifest.json", utf8('{\n\t"id": "sample-plugin",\n\t"version": "1.0.0"\n}\n'));
  f.set(".obsidian/plugins/sample-plugin/README.md", utf8("# プラグインの説明（.obsidian の中の .md。読み書きしない）\r\n- [ ] タスク\r\n"));
  f.set(".obsidian/snippets/sample.css", utf8(".markdown-preview-view { color: red; }\n"));
  f.set(".obsidian/themes/Sample/theme.css", utf8("body { --x: 1; }\n"));
  return f;
}

/** 固定の内容のノートの件数（--count の下限） */
export const FIXED_NOTE_COUNT = [...fixedNotes().keys()].filter((p) => p.endsWith(".md")).length;

// ── 乱数で作るノート ──
const WORDS_JA = ["会議", "設計", "資料", "要件", "試験", "日報", "読書", "旅行", "料理", "研究", "計画", "振り返り", "アイデア", "メモ", "議事録", "仕様", "調査"];
const WORDS_EN = ["alpha", "beta", "gamma", "delta", "project", "daily", "review", "draft", "idea", "reference"];
const FOLDERS = ["ノート/会議", "ノート/日報/2026", "ノート/日報/2025", "ノート/研究/論文", "ノート/研究/実験 データ", "ノート/個人", "ノート/仕事/案件 A", "ノート/仕事/案件 B (旧)", "ノート"];
const LANGS = ["js", "ts", "python", "rust", "json", "bash", "", "mermaid", "sql", "go"];
const CALLOUTS = ["note", "tip", "warning", "info", "danger", "quote", "example", "abstract", "todo", "bug"];

interface NoteRef {
  path: string;
  name: string;
}

function sentence(rng: Rng): string {
  const n = rng.int(3, 12);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) parts.push(rng.chance(0.7) ? rng.pick(WORDS_JA) : rng.pick(WORDS_EN));
  return `${parts.join(rng.chance(0.5) ? "の" : " ")}。`;
}

function relPath(from: string, to: string): string {
  const a = from.split("/").slice(0, -1);
  const b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill(".."), ...b.slice(i)].join("/");
}

function block(rng: Rng, self: NoteRef, others: NoteRef[]): string {
  const other = rng.pick(others);
  switch (rng.int(0, 15)) {
    case 0:
      return `${"#".repeat(rng.int(1, 6))} ${sentence(rng).slice(0, -1)}`;
    case 1:
      return `${sentence(rng)} [[${other.name}]] ${sentence(rng)}`;
    case 2:
      return `- [[${other.name}|${rng.pick(WORDS_JA)}]]\n- [[${other.name}#${rng.pick(WORDS_JA)}]]\n- [[${other.name}#^${rng.pick(WORDS_EN)}${rng.int(1, 9)}]]`;
    case 3:
      return `![[${other.name}]]\n![[${rng.pick(["画像.png", "写真 1.jpg", "資料.pdf", "図.svg"])}]]`;
    case 4: {
      const rel = relPath(self.path, other.path);
      return rng.chance(0.5) ? `[${rng.pick(WORDS_JA)}](${encodeURI(rel)})` : `[${rng.pick(WORDS_JA)}](<${rel}>)`;
    }
    case 5:
      return `${sentence(rng)} #${rng.pick(WORDS_JA)} #${rng.pick(WORDS_EN)}/${rng.pick(WORDS_EN)} #TODO`;
    case 6:
      return Array.from({ length: rng.int(1, 5) }, () => `${"  ".repeat(rng.int(0, 2))}- [${rng.chance(0.3) ? "x" : " "}] ${sentence(rng)}`).join("\n");
    case 7: {
      const rows = rng.int(1, 4);
      const lines = ["| 項目 | 値 | 備考 |", "|---|:---:|---:|"];
      for (let r = 0; r < rows; r++) lines.push(`| ${rng.pick(WORDS_JA)} | ${rng.int(0, 999)} | ${rng.chance(0.3) ? `[[${other.name}]]` : rng.pick(WORDS_EN)} |`);
      return lines.join("\n");
    }
    case 8: {
      const lang = rng.pick(LANGS);
      const fence = rng.chance(0.2) ? "~~~" : "```";
      const body = lang === "mermaid" ? "graph LR\n  A --> B" : `// ${sentence(rng)}\nlet x = "[[not a link]] #not-tag";`;
      return `${fence}${lang}\n${body}\n${fence}`;
    }
    case 9:
      return `    インデントのコード ${rng.int(0, 99)}\n    2 行目`;
    case 10:
      return `> [!${rng.pick(CALLOUTS)}]${rng.chance(0.5) ? ` ${rng.pick(WORDS_JA)}` : ""}\n> ${sentence(rng)}\n> ${sentence(rng)}`;
    case 11:
      return `${sentence(rng)}[^${rng.int(1, 3)}]\n\n[^${rng.int(1, 3)}]: ${sentence(rng)}`;
    case 12:
      return rng.chance(0.5) ? `インライン数式 $x_${rng.int(1, 9)}^2 + y$ を含む。` : `$$\n\\sum_{k=0}^{${rng.int(2, 9)}} k\n$$`;
    case 13:
      return rng.chance(0.5) ? `<span class="x">${rng.pick(WORDS_JA)}</span> <br>` : `%%${sentence(rng)}%%`;
    case 14:
      return `${sentence(rng)} ^${rng.pick(WORDS_EN)}${rng.int(1, 9)}`;
    default:
      return `${sentence(rng)}${rng.chance(0.2) ? " 😀" : ""}${rng.chance(0.1) ? " か\u3099" : ""} **${rng.pick(WORDS_JA)}** *${rng.pick(WORDS_EN)}* ~~${rng.pick(WORDS_JA)}~~ \`code\``;
  }
}

function frontmatter(rng: Rng): string {
  const lines = ["---"];
  if (rng.chance(0.7)) lines.push(`tags: [${rng.pick(WORDS_JA)}, ${rng.pick(WORDS_EN)}/${rng.pick(WORDS_EN)}]`);
  if (rng.chance(0.4)) lines.push("aliases:", `  - ${rng.pick(WORDS_JA)}${rng.int(1, 999)}`);
  if (rng.chance(0.5)) lines.push(`created: 2026-${String(rng.int(1, 12)).padStart(2, "0")}-${String(rng.int(1, 28)).padStart(2, "0")}`);
  if (rng.chance(0.3)) lines.push(`rating: ${rng.int(1, 5)}`, `done: ${rng.chance(0.5)}`);
  lines.push("---");
  return lines.join("\n");
}

/** 1 件の本文と改行・BOM。孤立した CR のノートも少し混ぜる */
function randomNote(rng: Rng, self: NoteRef, others: NoteRef[]): Buffer {
  const parts: string[] = [];
  if (rng.chance(0.4)) parts.push(frontmatter(rng));
  parts.push(`# ${self.name}`);
  const blocks = rng.chance(0.02) ? rng.int(150, 300) : rng.int(2, 25);
  for (let i = 0; i < blocks; i++) parts.push(block(rng, self, others));
  let text = parts.join("\n\n");
  const trailing = rng.next();
  if (trailing < 0.85) text += "\n";
  else if (trailing < 0.9) text += "\n\n";
  const kind = rng.next();
  if (kind < 0.2) text = withEol(text, "\r\n");
  else if (kind < 0.27) text = mixEol(text);
  else if (kind < 0.28) text = text.replace("\n", "\r");
  const body = utf8(text);
  return rng.chance(0.1) ? Buffer.concat([BOM, body]) : body;
}

/** Vault の中身を作る（ファイルには書かない）。同じ引数なら同じ中身 */
export function buildVault(options: GenerateOptions): VaultFiles {
  const fixed = fixedNotes();
  if (!Number.isInteger(options.count) || options.count < FIXED_NOTE_COUNT) {
    throw new Error(`count は ${FIXED_NOTE_COUNT} 以上の整数にする（固定の内容のノートの件数）：${options.count}`);
  }
  const rng = new Rng(options.seed);
  const randomCount = options.count - FIXED_NOTE_COUNT;
  const refs: NoteRef[] = [];
  for (let i = 0; i < randomCount; i++) {
    const folder = rng.pick(FOLDERS);
    const style = rng.int(0, 9);
    const word = rng.pick(WORDS_JA);
    const name =
      style === 0 ? `${i + 1} ${word} (${rng.pick(WORDS_EN)})` : style === 1 ? `${word}-${rng.pick(WORDS_EN)}_${i + 1}` : style === 2 ? `2026-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")} ${word} ${i + 1}` : `${word}${i + 1}`;
    refs.push({ path: `${folder}/${name}.md`, name });
  }
  const all = new Map<string, Buffer>([...obsidianFolder(), ...attachments(), ...fixed]);
  const linkTargets: NoteRef[] = [...refs, { path: "特殊/フロントマター.md", name: "フロントマター" }, { path: "ノート/索引.md", name: "索引" }];
  for (const ref of refs) all.set(ref.path, randomNote(rng, ref, linkTargets));
  return new Map([...all.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** dir（無いか空のフォルダ）に書く。リポジトリの中には書かない */
export function writeVault(dir: string, files: VaultFiles): void {
  const abs = resolve(dir);
  const rel = relative(PROJECT_ROOT, abs);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error(`リポジトリの中には作らない：${abs}`);
  }
  if (existsSync(abs) && readdirSync(abs).length > 0) throw new Error(`空でないフォルダには作らない：${abs}`);
  mkdirSync(abs, { recursive: true });
  for (const [path, bytes] of files) {
    const target = join(abs, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}

function parseArgs(argv: string[]): { count: number; seed: number; out: string | null } {
  const opts = { count: DEFAULT_COUNT, seed: DEFAULT_SEED, out: null as string | null };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i + 1];
    if (argv[i] === "--count") opts.count = Number(value);
    else if (argv[i] === "--seed") opts.seed = Number(value);
    else if (argv[i] === "--out") opts.out = value ?? null;
    else throw new Error(`知らない引数：${argv[i]}`);
    i++;
  }
  if (!Number.isInteger(opts.seed)) throw new Error(`--seed は整数にする：${opts.seed}`);
  return opts;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const files = buildVault(opts);
  const out = opts.out ?? mkdtempSync(join(tmpdir(), "earlymd-testvault-"));
  writeVault(out, files);
  const notes = [...files.keys()].filter((p) => p.endsWith(".md") && !p.startsWith(".obsidian/")).length;
  console.log(`ノート ${notes} 件、ファイル ${files.size} 件（種 ${opts.seed}）`);
  console.log(out);
}
