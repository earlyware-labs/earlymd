// インライン装飾（D2）の共通部分。
import { Decoration } from "@codemirror/view";
import type { Range, Text } from "@codemirror/state";
import type { SyntaxNodeRef } from "@lezer/common";
import type { Span } from "../../livepreview";

/** 記号を隠す（部品なしの置き換え）。 */
export const hide = Decoration.replace({});

/** 記法の記号（記法表示中に薄く出す）。 */
export const markClass = Decoration.mark({ class: "cm-lp-mark" });

/** 直下の子のうち、名前が name のもの。 */
export function childrenNamed(node: SyntaxNodeRef, name: string): Span[] {
  const out: Span[] = [];
  for (let c = node.node.firstChild; c; c = c.nextSibling) {
    if (c.name === name) out.push({ from: c.from, to: c.to });
  }
  return out;
}

/** from〜to が 1 つの行の中に収まるか（ViewPlugin から出す置き換えは行をまたげない）。 */
export function sameLine(doc: Text, from: number, to: number): boolean {
  return doc.lineAt(from).number === doc.lineAt(to).number;
}

/** 空でなく 1 行の中に収まるときだけ、隠す装飾を足す。足せたら true。 */
export function pushHide(out: Range<Decoration>[], doc: Text, from: number, to: number): boolean {
  if (to <= from || !sameLine(doc, from, to)) return false;
  out.push(hide.range(from, to));
  return true;
}
