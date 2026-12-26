// テスト用の装飾（S2 の試作の装飾を、共通制御のテストのためだけに持ってきたもの）。
// 製品の装飾は D2（decorators/inline/）・D3（decorators/block/）が作る。ここは製品から import しない。
// ノートの文字列は textContent で入れ、HTML として解釈しない（設計書 6.3）。
import type { EditorState, Extension, Range } from "@codemirror/state";
import { Decoration, WidgetType } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNodeRef } from "@lezer/common";
import { blockDecorators, inlineDecorators } from "../livepreview";
import type { BlockDecorator, InlineDecorator } from "../livepreview";
export interface TableCell {
  readonly text: string;
  /** 表の先頭からの相対位置（クリックでそのセルへカーソルを移すのに使う） */
  readonly offset: number;
  readonly header: boolean;
}

export class TableWidget extends WidgetType {
  constructor(readonly rows: readonly (readonly TableCell[])[]) {
    super();
  }

  eq(other: TableWidget): boolean {
    return JSON.stringify(other.rows) === JSON.stringify(this.rows);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-table";
    const table = document.createElement("table");
    for (const row of this.rows) {
      const tr = document.createElement("tr");
      for (const cell of row) {
        const td = document.createElement(cell.header ? "th" : "td");
        td.textContent = cell.text;
        td.dataset.offset = String(cell.offset);
        tr.appendChild(td);
      }
      table.appendChild(tr);
    }
    wrap.appendChild(table);
    // クリックしたセルにカーソルを移す。カーソルが入ると記法表示に切り替わる
    wrap.addEventListener("mousedown", (e) => {
      const target = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>("[data-offset]") : null;
      const start = view.posAtDOM(wrap);
      const offset = target ? Number(target.dataset.offset) : 0;
      e.preventDefault();
      view.dispatch({ selection: { anchor: start + offset } });
      view.focus();
    });
    return wrap;
  }

  get estimatedHeight(): number {
    return this.rows.length * 30 + 8;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

export class CodeLangWidget extends WidgetType {
  constructor(readonly lang: string) {
    super();
  }

  eq(other: CodeLangWidget): boolean {
    return other.lang === this.lang;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-lp-codelang";
    span.textContent = this.lang;
    return span;
  }
}
const hide = Decoration.replace({});

function childrenNamed(node: SyntaxNodeRef, name: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  const cur = node.node.cursor();
  if (!cur.firstChild()) return out;
  do {
    if (cur.name === name) out.push({ from: cur.from, to: cur.to });
  } while (cur.nextSibling());
  return out;
}

/** 見出し：行に大きな文字の class を付け、カーソルが無ければ `# ` を隠す */
export const headingDecorator: InlineDecorator = {
  name: "heading",
  nodes: ["ATXHeading1", "ATXHeading2", "ATXHeading3", "ATXHeading4", "ATXHeading5", "ATXHeading6"],
  decorate(node, { state, revealed }) {
    const level = Number(node.name.slice(-1));
    const line = state.doc.lineAt(node.from);
    // 行の class は記法表示中も付けたままにする（文字の大きさが変わって行がずれないように）
    const out: Range<Decoration>[] = [Decoration.line({ class: `cm-lp-h cm-lp-h${level}` }).range(line.from)];
    if (!revealed) {
      for (const m of childrenNamed(node, "HeaderMark")) {
        // 行頭の "## " は後ろの空白ごと隠す。行末の閉じ記号 " ##" は前の空白ごと隠す
        if (m.from === line.from || m.from === node.from) {
          const end = state.doc.sliceString(m.to, m.to + 1) === " " ? m.to + 1 : m.to;
          out.push(hide.range(m.from, end));
        } else {
          const start = state.doc.sliceString(m.from - 1, m.from) === " " ? m.from - 1 : m.from;
          out.push(hide.range(start, m.to));
        }
      }
    }
    return out;
  },
};

function markPair(name: string, nodeNames: string[], markName: string, cls: string): InlineDecorator {
  return {
    name,
    nodes: nodeNames,
    decorate(node, { revealed }) {
      const marks = childrenNamed(node, markName);
      const out: Range<Decoration>[] = [];
      if (node.to > node.from) out.push(Decoration.mark({ class: cls }).range(node.from, node.to));
      if (!revealed) for (const m of marks) if (m.to > m.from) out.push(hide.range(m.from, m.to));
      return out;
    },
  };
}

export const emphasisDecorator = markPair("emphasis", ["Emphasis"], "EmphasisMark", "cm-lp-em");
export const strongDecorator = markPair("strong", ["StrongEmphasis"], "EmphasisMark", "cm-lp-strong");
export const strikeDecorator = markPair("strike", ["Strikethrough"], "StrikethroughMark", "cm-lp-strike");
export const inlineCodeDecorator = markPair("inlineCode", ["InlineCode"], "CodeMark", "cm-lp-code-inline");

/** リンク `[text](url)`：カーソルが無ければ `[`、`](url)` を隠し、text をリンク色にする */
export const linkDecorator: InlineDecorator = {
  name: "link",
  nodes: ["Link"],
  decorate(node, { revealed }) {
    const marks = childrenNamed(node, "LinkMark");
    const url = childrenNamed(node, "URL")[0];
    // `[text](url)` の形だけを扱う（参照リンクや `[[ ]]` は対象外。崩れた記法は原文のまま）
    if (!url || marks.length < 3 || marks[0].to - marks[0].from !== 1) return [];
    const textFrom = marks[0].to;
    const textTo = marks[1].from;
    if (textTo <= textFrom) return [];
    const out: Range<Decoration>[] = [
      Decoration.mark({ class: "cm-lp-link" }).range(textFrom, textTo),
    ];
    if (!revealed) {
      out.push(hide.range(marks[0].from, marks[0].to));
      out.push(hide.range(marks[1].from, node.to));
    }
    return out;
  },
};

/** リストの記号に色を付けるだけ（置き換えはしない） */
export const listMarkDecorator: InlineDecorator = {
  name: "listMark",
  nodes: ["ListMark"],
  decorate(node) {
    return node.to > node.from ? [Decoration.mark({ class: "cm-lp-listmark" }).range(node.from, node.to)] : [];
  },
};

export const sampleInlineDecorators: readonly InlineDecorator[] = [
  headingDecorator,
  emphasisDecorator,
  strongDecorator,
  strikeDecorator,
  inlineCodeDecorator,
  linkDecorator,
  listMarkDecorator,
];
/** 表の構文木からセルを取り出す（位置は表の先頭からの相対位置） */
export function readTable(node: SyntaxNodeRef, state: EditorState, base: number): TableCell[][] {
  const rows: TableCell[][] = [];
  const cur = node.node.cursor();
  if (!cur.firstChild()) return rows;
  do {
    if (cur.name !== "TableHeader" && cur.name !== "TableRow") continue;
    const row: TableCell[] = [];
    const rowNode = cur.node;
    for (let c = rowNode.firstChild; c; c = c.nextSibling) {
      if (c.name === "TableCell") {
        row.push({ text: state.doc.sliceString(c.from, c.to).trim(), offset: c.from - base, header: cur.name === "TableHeader" });
      }
    }
    rows.push(row);
  } while (cur.nextSibling());
  return rows;
}

/** 表：カーソルが表の外なら表全体を表の部品に置き換える。中に入ったら記法表示 */
export const tableDecorator: BlockDecorator = {
  name: "table",
  nodes: ["Table"],
  decorate(node, { state, revealed, from, to }) {
    if (revealed) {
      const out: Range<Decoration>[] = [];
      for (let pos = from; pos <= to; ) {
        const line = state.doc.lineAt(pos);
        out.push(Decoration.line({ class: "cm-lp-table-src" }).range(line.from));
        pos = line.to + 1;
      }
      return out;
    }
    const rows = readTable(node, state, from);
    return [Decoration.replace({ widget: new TableWidget(rows), block: true }).range(from, to)];
  },
};

const FENCE = /^\s*(`{3,}|~{3,})/;

/** コードブロック：行に背景を付け、カーソルが無ければ囲みの ``` を隠して言語名を出す */
export const fencedCodeDecorator: BlockDecorator = {
  name: "fencedCode",
  nodes: ["FencedCode"],
  decorate(_node, { state, revealed, from, to }) {
    const first = state.doc.lineAt(from);
    const last = state.doc.lineAt(to);
    const out: Range<Decoration>[] = [];
    for (let n = first.number; n <= last.number; n++) {
      const line = state.doc.line(n);
      const cls = ["cm-lp-codeblock"];
      if (n === first.number) cls.push("cm-lp-codeblock-begin");
      if (n === last.number) cls.push("cm-lp-codeblock-end");
      out.push(Decoration.line({ class: cls.join(" ") }).range(line.from));
    }
    if (!revealed) {
      const info = state.doc.sliceString(first.from, first.to).replace(FENCE, "").trim();
      out.push(Decoration.replace({ widget: new CodeLangWidget(info) }).range(first.from, first.to));
      // 閉じていないコードブロック（文書末まで続くもの）は最後の行を隠さない
      if (last.number > first.number && FENCE.test(last.text)) {
        out.push(Decoration.replace({}).range(last.from, last.to));
      }
    }
    return out;
  },
};

export const sampleBlockDecorators: readonly BlockDecorator[] = [tableDecorator, fencedCodeDecorator];

/** テスト用の装飾をすべて登録する拡張。 */
export function sampleDecorations(): Extension {
  return [
    sampleInlineDecorators.map((d) => inlineDecorators.of(d)),
    sampleBlockDecorators.map((d) => blockDecorators.of(d)),
  ];
}
