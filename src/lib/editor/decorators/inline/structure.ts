// 水平線・引用・リストの記号・フロントマター（設計書 9.3、E-06）。
// どれも 1 行の中で完結する装飾だけを使う（行の class と、行の中の記号の置き換え）。
import { Decoration, WidgetType } from "@codemirror/view";
import type { Range } from "@codemirror/state";
import type { InlineDecorator } from "../../livepreview";
import { markClass, pushHide } from "./common";

const hrLine = Decoration.line({ class: "cm-lp-hr" });
const hrSourceLine = Decoration.line({ class: "cm-lp-hr-src" });

/** 水平線：カーソルの無い行では記号を隠し、行に線を引く。 */
export const horizontalRuleDecorator: InlineDecorator = {
  name: "horizontalRule",
  nodes: ["HorizontalRule"],
  decorate(node, { state, revealed }) {
    const line = state.doc.lineAt(node.from);
    if (revealed) return [hrSourceLine.range(line.from), markClass.range(node.from, node.to)];
    const out: Range<Decoration>[] = [hrLine.range(line.from)];
    // 行全体（引用・リストの中なら記号の後ろ）の記号を隠す
    pushHide(out, state.doc, node.from, node.to);
    return out;
  },
};

const frontmatterLine = Decoration.line({ class: "cm-lp-frontmatter" });

/**
 * フロントマター（構文木の Frontmatter。syntax/frontmatter.ts）：行に class を付けて、本文と分けて見せる。
 * 中身は原文のまま（Markdown として解析しないので、ほかの装飾は付かない）。行の class は表示範囲の行だけに付ける。
 */
export const frontmatterDecorator: InlineDecorator = {
  name: "frontmatter",
  nodes: ["Frontmatter"],
  decorate(node, { state, visible }) {
    const doc = state.doc;
    const from = Math.max(node.from, visible?.from ?? node.from);
    const to = Math.min(node.to, visible?.to ?? node.to);
    const out: Range<Decoration>[] = [];
    for (let n = doc.lineAt(from).number, last = doc.lineAt(to).number; n <= last; n++) {
      out.push(frontmatterLine.range(doc.line(n).from));
    }
    return out;
  },
};

const quoteLine = Decoration.line({ class: "cm-lp-quote" });

/** 引用：行に class（左の線）を付け、カーソルの無い行では `>` と後ろの空白 1 つを隠す。 */
export const quoteDecorator: InlineDecorator = {
  name: "quote",
  nodes: ["QuoteMark"],
  decorate(node, { state, revealed }) {
    const doc = state.doc;
    const out: Range<Decoration>[] = [quoteLine.range(doc.lineAt(node.from).from)];
    const to = doc.sliceString(node.to, node.to + 1) === " " ? node.to + 1 : node.to;
    if (revealed || !pushHide(out, doc, node.from, to)) out.push(markClass.range(node.from, node.to));
    return out;
  },
};

class BulletWidget extends WidgetType {
  eq(): boolean {
    return true;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-lp-bullet";
    span.textContent = "•";
    return span;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

const bullet = Decoration.replace({ widget: new BulletWidget() });
const listMark = Decoration.mark({ class: "cm-lp-listmark" });
const listNumber = Decoration.mark({ class: "cm-lp-listmark cm-lp-listnum" });

/**
 * リストの記号：番号付きは色だけ（番号は本文と同じ色）。`-` `*` `+` は、カーソルの無い行では `•` に置き換える。
 * タスク（`- [ ]`）の記号はチェックボックス（D5）の見た目に任せ、色だけを付ける。
 */
export const listMarkDecorator: InlineDecorator = {
  name: "listMark",
  nodes: ["ListMark"],
  decorate(node, { state, revealed }) {
    if (node.to <= node.from) return [];
    const text = state.doc.sliceString(node.from, node.to);
    const isBullet = text === "-" || text === "*" || text === "+";
    const isTask = node.node.parent?.getChild("Task") != null;
    if (isBullet && !isTask && !revealed) return [bullet.range(node.from, node.to)];
    return [(isBullet ? listMark : listNumber).range(node.from, node.to)];
  },
};
