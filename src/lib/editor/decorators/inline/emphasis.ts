// 強調・斜体・取り消し線・インラインコード・エスケープ（設計書 9.3、E-06）。
// カーソルの無い行では記号を隠し、文字の見た目（class）は記法表示中も付けたままにする。
import { Decoration } from "@codemirror/view";
import type { Range, Text } from "@codemirror/state";
import type { SyntaxNodeRef } from "@lezer/common";
import type { InlineDecorator } from "../../livepreview";
import { childrenNamed, markClass, pushHide } from "./common";

/** ノードが表のセルの中にあるか */
function inTableCell(node: SyntaxNodeRef): boolean {
  for (let p = node.node.parent; p; p = p.parent) if (p.name === "TableCell") return true;
  return false;
}

/**
 * 表のセルの中のインラインコードの `\|` は、GFM と同じく `|` と表示する（`\` を隠す。設計書 9.3.1 の 5）。
 * 表の外のコードの中は原文のまま。
 */
function hideTablePipeEscapes(out: Range<Decoration>[], doc: Text, from: number, to: number): void {
  const text = doc.sliceString(from, to);
  for (let i = text.indexOf("\\|"); i >= 0; i = text.indexOf("\\|", i + 2)) pushHide(out, doc, from + i, from + i + 1);
}

function markPair(name: string, nodeName: string, markName: string, cls: string, tablePipes = false): InlineDecorator {
  const mark = Decoration.mark({ class: cls });
  return {
    name,
    nodes: [nodeName],
    decorate(node, { state, revealed }) {
      const marks = childrenNamed(node, markName);
      // 開きと閉じの両方がそろったものだけを扱う（崩れた記法は原文のまま）
      if (marks.length < 2) return [];
      const first = marks[0];
      const last = marks[marks.length - 1];
      if (!first || !last || first.from !== node.from || last.to !== node.to) return [];
      const out: Range<Decoration>[] = [];
      if (first.to < last.from) out.push(mark.range(first.to, last.from));
      if (tablePipes && !revealed && inTableCell(node)) hideTablePipeEscapes(out, state.doc, first.to, last.from);
      for (const m of [first, last]) {
        if (revealed || !pushHide(out, state.doc, m.from, m.to)) {
          if (m.to > m.from) out.push(markClass.range(m.from, m.to));
        }
      }
      return out;
    },
  };
}

export const strongDecorator = markPair("strong", "StrongEmphasis", "EmphasisMark", "cm-lp-strong");
export const emphasisDecorator = markPair("emphasis", "Emphasis", "EmphasisMark", "cm-lp-em");
export const strikeDecorator = markPair("strike", "Strikethrough", "StrikethroughMark", "cm-lp-strike");
export const inlineCodeDecorator = markPair("inlineCode", "InlineCode", "CodeMark", "cm-lp-code", true);

/** エスケープ `\*`：カーソルの無い行では `\` を隠す。 */
export const escapeDecorator: InlineDecorator = {
  name: "escape",
  nodes: ["Escape"],
  decorate(node, { state, revealed }) {
    if (revealed || node.to - node.from < 2) return [];
    const out: Range<Decoration>[] = [];
    pushHide(out, state.doc, node.from, node.from + 1);
    return out;
  },
};
