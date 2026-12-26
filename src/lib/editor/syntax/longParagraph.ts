// 長い段落を区切って解析する（PF4。設計書 9.6、PF3 の案 A）。
//
// @lezer/markdown は、段落（leaf block）を 1 回の advance() の中で空行まで読み、段落全体の行の中の解析
// （parseInline）をしてから戻る。空行の無い大きな段落に `[文字](URL)` のリンクが多いと、リンクの終わりの処理
// （LinkEnd）が 2 乗で遅くなり（3 MB で 1 回 7〜15 秒）、しかも CodeMirror はその結果を使い回せないので、
// 開くとき・裏・1 文字の入力ごとに段落全体を解析し直していた（PF3 の記録 2 章）。
//
// ここでは、段落の字数が limit 字以上になったら、次の「そこから新しい段落を始めても読みが変わらない行」の前で
// 段落を終わらせ、その行から新しい段落として解析する（BlockParser.endLeaf）。区切るのは構文木だけで、本文・
// 保存・カーソルの位置は変わらない（構文木の位置は本文の位置のまま）。
//
// 区切らないもの（設計書 9.6）：
// - 表の読みに関わる段落：GFM の TableParser が付いた段落（最初の行に `|` がある。表と決まったもの・まだ決まっていない
//   もの・表でないと決まったもの）は区切らない。表でないと決まった段落は、@lezer/markdown では後の行で表が始まらない
//   （段落を途中で終わらせない）ので、区切って TableParser の無い段落にすると、後の行が表に化ける
// - 書きかけの参照形式のリンクの定義
// - 引用・リストの中の、記号の無い続きの行（lazy continuation。区切ると引用・リストの外になる）
// - 新しい段落の始まりとしては別の読みになる行（Setext の下線・空のリストの項目・1 以外で始まる番号付きリスト・
//   `<` で始まる行（HTML ブロック）・参照形式のリンクの定義やタスクに見える `[` の行・`|` を含む行（表の見出しの行に
//   なりうる））。その行は区切らずに、次の行で区切る
//
// 区切るかどうかは、段落の中身と「区切る前の行」だけで決める（その次の行を見ない）。@lezer/markdown は、編集の後に前の
// 構文木の段落を使い回すとき、段落の終わりがその直後の行で決まることは考えに入れる（直後の行が変われば使い回さない）が、
// 2 行先は考えない。2 行先を見て区切りを決めると、編集の後の木が最初から解析した木と違ってしまう
// - コードブロック・HTML ブロック・フロントマターは段落ではないので、もともと関係しない
//
// 区切れないもの（残る制限）：改行の無い長い 1 行、4 文字以上字下げした続きの行（endLeaf はこの行では呼ばれない）、
// 上の「区切らない行」だけが続く段落、最初の行に `|` がある段落、区切らない大きな表。
//
// @lezer/markdown の内部（Line の depth、TableParser の rows、LinkReferenceParser の stage）を読む。版を上げる
// ときは longParagraph.test.ts で確かめる。
import type { BlockContext, LeafBlock, Line, MarkdownConfig } from "@lezer/markdown";

/** 段落を区切る長さ（字数。UTF-16 の長さ）。PF3 の値：リンクの多い 2 万字で 1 回の解析が約 1〜6 ms（20 ms の上限に収まる） */
export const LONG_PARAGRAPH_LIMIT = 20_000;

/**
 * 区切ると読みが変わる段落の種類か（GFM の TableParser が付いている（rows が null・配列・false のどれでも）、
 * 参照形式のリンクの定義の解析が途中（stage が -1 でない））
 */
function keepsTogether(leaf: LeafBlock): boolean {
  return leaf.parsers.some((p) => {
    const q = p as unknown as { rows?: unknown; stage?: unknown };
    if ("rows" in q) return true;
    return typeof q.stage === "number" && q.stage !== -1;
  });
}

/**
 * この行から新しい段落を始めても、段落の続きの行として読んだときと同じ読み（ふつうの段落の行）になるか。
 * 段落を途中で終わらせない行（Setext の下線・空のリストの項目など）は、新しいブロックの始まりとしては別の読みになる。
 * 判定は控えめ（迷う行は false。その行では区切らず、次の行で区切る）。
 */
export function startsPlainParagraph(text: string): boolean {
  // Setext の見出しの下線（区切ると見出しでなくなる。`---` は水平線になる）
  if (/^(?:=+|-+)[ \t]*$/.test(text)) return false;
  // リストの項目（中身のある `- ` などは段落を途中で終わらせるのでここには来ない。空の項目・1 以外の番号）
  if (/^[-+*](?:[ \t]|$)/.test(text)) return false;
  if (/^\d{1,9}[.)](?:[ \t]|$)/.test(text)) return false;
  // HTML ブロック（段落を途中で終わらせない 7 番目の形を含め、`<` で始まる行はすべて）
  if (text.startsWith("<")) return false;
  // 参照形式のリンクの定義・タスク（`[` で始まり、同じ行で `]` が閉じて `:` 以外が続く形と `[[` だけを許す）
  if (text.startsWith("[") && !text.startsWith("[[") && !/^\[(?:[^\]\\]|\\.)*\](?!:)/.test(text)) return false;
  if (/^\[[ xX]\](?:[ \t]|$)/.test(text)) return false;
  // 表の見出しの行になりうる行（`|` を含む）。新しい段落の最初の行に `|` があると TableParser が付き、次の行で表になりうる。
  // 次の行を見て決めると編集の後の使い回しと食い違うので、`|` を含む行の前ではいつも区切らない
  if (text.includes("|")) return false;
  return true;
}

/** endLeaf の判定（試験のために limit を変えられる） */
function shouldBreak(limit: number, cx: BlockContext, line: Line, leaf: LeafBlock): boolean {
  if (leaf.content.length < limit) return false;
  // 記号の無い続きの行（引用の `>` が無い・リストの字下げが足りない）は、区切ると引用・リストの外になる
  if ((line as unknown as { depth: number }).depth < cx.depth) return false;
  if (keepsTogether(leaf)) return false;
  return startsPlainParagraph(line.text.slice(line.pos));
}

/** 長い段落を区切る構文拡張。limit は試験のためだけに変える（製品は LONG_PARAGRAPH_LIMIT） */
export function longParagraphSyntax(limit: number = LONG_PARAGRAPH_LIMIT): MarkdownConfig {
  return {
    parseBlock: [
      {
        name: "LongParagraphBreak",
        parse: () => false,
        endLeaf: (cx, line, leaf) => shouldBreak(limit, cx, line, leaf),
      },
    ],
  };
}
