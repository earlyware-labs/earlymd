// 数式 `$...$`・`$$...$$` の構文拡張（設計書 9.3、X-04）。
//
// 構文木のノード（どちらも行内の要素。段落の中なら改行をまたぐ）：
//   InlineMath（`$...$`）
//     └ InlineMathMark   開きと閉じの `$`（中身は 2 つの印の間）
//   DisplayMath（`$$...$$`。`$$` だけの行で囲んだ数式も、段落の中の 1 つの DisplayMath になる）
//     └ DisplayMathMark  開きと閉じの `$$`
//
// 境界の規則は Rust の索引（B1）に揃える（scan.ts の findMath。共通のテストデータ tests/fixtures/syntax-cases.json）。
// 閉じていない `$$` は数式にしない。空行・見出しの行などで段落が切れると数式にならない。
// インラインコード・コードブロックの中は、それらのパーサーが先に読むので対象にならない。
// 描画（KaTeX）は D4 の範囲。ここは構文木を作るだけ。
import type { MarkdownConfig } from "@lezer/markdown";
import { tags } from "@lezer/highlight";
import { findMath } from "./scan";
import type { MathSpan } from "./scan";
import type { InlineContext } from "@lezer/markdown";

const DOLLAR = 36;

/** 数式の要素を作る（Wiki リンクの表示名の中の数式にも使う）。 */
export function mathElement(cx: InlineContext, m: MathSpan) {
  const markLen = m.display ? 2 : 1;
  const mark = m.display ? "DisplayMathMark" : "InlineMathMark";
  return cx.elt(m.display ? "DisplayMath" : "InlineMath", m.from, m.to, [
    cx.elt(mark, m.from, m.from + markLen),
    cx.elt(mark, m.to - markLen, m.to),
  ]);
}

/** `$` の数式を認識する @lezer/markdown の拡張。 */
export const mathSyntax: MarkdownConfig = {
  defineNodes: [
    { name: "InlineMath", style: tags.special(tags.content) },
    { name: "InlineMathMark", style: tags.processingInstruction },
    { name: "DisplayMath", style: tags.special(tags.content) },
    { name: "DisplayMathMark", style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: "Math",
      before: "Emphasis",
      parse(cx, next, pos) {
        if (next !== DOLLAR) return -1;
        const m = findMath(cx, pos);
        return m ? cx.addElement(mathElement(cx, m)) : -1;
      },
    },
  ],
};
