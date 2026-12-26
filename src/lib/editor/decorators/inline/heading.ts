// 見出し（設計書 9.1・9.3）。
// 行の class（文字の大きさ）は記法表示中も付けたままにする（カーソルの出入りで行の高さが変わらないように）。
// カーソルの無い行では、ATX の `# ` と行末の閉じ記号 ` ##` を隠す。
// Setext（下線の `===`・`---`）は、下線の行を薄く出すだけにする（隠すと空の行が残って間が空くため）。
import { Decoration } from "@codemirror/view";
import type { Range } from "@codemirror/state";
import type { InlineDecorator } from "../../livepreview";
import { childrenNamed, markClass, pushHide } from "./common";

const lineDeco = [1, 2, 3, 4, 5, 6].map((level) => Decoration.line({ class: `cm-lp-h cm-lp-h${level}` }));
const setextMarkLine = Decoration.line({ class: "cm-lp-setext-mark" });

export const atxHeadingDecorator: InlineDecorator = {
  name: "heading",
  nodes: ["ATXHeading1", "ATXHeading2", "ATXHeading3", "ATXHeading4", "ATXHeading5", "ATXHeading6"],
  decorate(node, { state, revealed }) {
    const level = Number(node.name.slice(-1));
    const deco = lineDeco[level - 1];
    if (!deco) return [];
    const doc = state.doc;
    const line = doc.lineAt(node.from);
    const out: Range<Decoration>[] = [deco.range(line.from)];
    for (const m of childrenNamed(node, "HeaderMark")) {
      if (m.to <= m.from) continue;
      let from = m.from;
      let to = m.to;
      if (m.from === node.from) {
        // 行頭の `## ` は後ろの空白ごと隠す
        if (doc.sliceString(to, to + 1) === " ") to++;
      } else if (doc.sliceString(from - 1, from) === " ") {
        // 行末の閉じ記号 ` ##` は前の空白ごと隠す
        from--;
      }
      if (revealed || !pushHide(out, doc, from, to)) out.push(markClass.range(m.from, m.to));
    }
    return out;
  },
};

export const setextHeadingDecorator: InlineDecorator = {
  name: "setextHeading",
  nodes: ["SetextHeading1", "SetextHeading2"],
  decorate(node, { state }) {
    const level = node.name === "SetextHeading1" ? 1 : 2;
    const deco = lineDeco[level - 1];
    if (!deco) return [];
    const doc = state.doc;
    const underline = childrenNamed(node, "HeaderMark").at(-1);
    if (!underline) return [];
    const out: Range<Decoration>[] = [];
    const markLine = doc.lineAt(underline.from);
    for (let n = doc.lineAt(node.from).number; n < markLine.number; n++) {
      out.push(deco.range(doc.line(n).from));
    }
    out.push(setextMarkLine.range(markLine.from));
    out.push(markClass.range(underline.from, underline.to));
    return out;
  },
};
