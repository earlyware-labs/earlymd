// 表の行・列とセルの範囲（TE1、設計書 9.3.2 の 2・9・10）。
//
// - セルの区切りは構文木の `TableDelimiter`（`\|` は区切りにならない。9.3.1 の 5）から求める。空のセル（`|  |`）には
//   `TableCell` のノードが無いので、区切りの間を数えて列を決める。
// - 行・列の操作と、無いセルへの入力の補いは、本体の文書への変更（ChangeSpec）を返す純粋関数。変える行の中の必要な所
//   だけを書き換え、ほかの行・セルの空白はそろえ直さない。
// - 位置はすべて本体の文書の位置。
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";

/** 1 つのセル（両側の `|` の間） */
export interface GridCell {
  /** セルの範囲（前後の空白を除く。空のセルは 1 点） */
  readonly from: number;
  readonly to: number;
  /** 両側の `|` の間（`|` を含まない） */
  readonly spanFrom: number;
  readonly spanTo: number;
  /** セルの構文ノード（空のセルには無い） */
  readonly node: SyntaxNode | null;
}

/** 見出し・本文の 1 行 */
export interface GridRow {
  /** 行の構文ノードの範囲 */
  readonly from: number;
  readonly to: number;
  /** 行の範囲（前置きを含む） */
  readonly lineFrom: number;
  readonly lineTo: number;
  /** 行の先頭から表の行の始まりまで（引用の `> `・リストの字下げ） */
  readonly prefix: string;
  /** 区切りの `|` の位置 */
  readonly pipes: readonly number[];
  readonly cells: readonly GridCell[];
  readonly trailingPipe: boolean;
}

/** 区切りの行（`| --- | :-: |`） */
export interface GridDelimiter {
  readonly from: number;
  readonly to: number;
  readonly lineFrom: number;
  readonly lineTo: number;
  readonly prefix: string;
  readonly pipes: readonly number[];
  /** 列ごとの両側の `|` の間 */
  readonly spans: readonly { readonly from: number; readonly to: number }[];
  readonly trailing: boolean;
}

export interface TableGrid {
  /** 表のノードの範囲 */
  readonly from: number;
  readonly to: number;
  /** 0 が見出し、1 から本文の行 */
  readonly rows: readonly GridRow[];
  readonly delimiter: GridDelimiter | null;
  /** 列の数（見出しのセルの数） */
  readonly columns: number;
}

const isSpace = (c: string): boolean => c === " " || c === "\t";

/** 両側の `|` の間 [a, b) から、前後の空白を除いたセルの範囲 */
function trimSpan(text: string, base: number, a: number, b: number): { from: number; to: number } {
  let from = a;
  let to = b;
  while (from < to && isSpace(text[from - base])) from++;
  while (to > from && isSpace(text[to - 1 - base])) to--;
  if (from < to) return { from, to };
  // 空のセル：左の `|` の後ろに空白があればその後ろの 1 点
  const point = a < b && isSpace(text[a - base]) ? a + 1 : a;
  return { from: point, to: point };
}

/** `|` の位置から、両側の `|` の間の並びを求める（行の始まり・終わりの `|` は省略できる） */
function spansOf(from: number, to: number, pipes: readonly number[]): { spans: { from: number; to: number }[]; trailing: boolean } {
  const spans: { from: number; to: number }[] = [];
  let start = from;
  let i = 0;
  if (pipes[0] === from) {
    start = from + 1;
    i = 1;
  }
  for (; i < pipes.length; i++) {
    spans.push({ from: start, to: pipes[i] });
    start = pipes[i] + 1;
  }
  const trailing = pipes.length > 0 && pipes[pipes.length - 1] === to - 1 && !(pipes.length === 1 && pipes[0] === from);
  if (!trailing && (start < to || spans.length === 0)) spans.push({ from: start, to });
  return { spans, trailing };
}

function readRow(state: EditorState, row: SyntaxNode): GridRow {
  const pipes: number[] = [];
  const nodes: SyntaxNode[] = [];
  for (let c = row.firstChild; c; c = c.nextSibling) {
    if (c.name === "TableDelimiter") pipes.push(c.from);
    else if (c.name === "TableCell") nodes.push(c);
  }
  const text = state.doc.sliceString(row.from, row.to);
  const { spans, trailing } = spansOf(row.from, row.to, pipes);
  const cells = spans.map((s) => {
    const r = trimSpan(text, row.from, s.from, s.to);
    const node = nodes.find((n) => n.from >= s.from && n.to <= s.to) ?? null;
    return { from: r.from, to: r.to, spanFrom: s.from, spanTo: s.to, node };
  });
  const line = state.doc.lineAt(row.from);
  return {
    from: row.from,
    to: row.to,
    lineFrom: line.from,
    lineTo: state.doc.lineAt(row.to).to,
    prefix: state.doc.sliceString(line.from, row.from),
    pipes,
    cells,
    trailingPipe: trailing,
  };
}

function readDelimiter(state: EditorState, node: SyntaxNode): GridDelimiter {
  const text = state.doc.sliceString(node.from, node.to);
  const pipes: number[] = [];
  for (let i = 0; i < text.length; i++) if (text[i] === "|") pipes.push(node.from + i);
  const line = state.doc.lineAt(node.from);
  const { spans, trailing } = spansOf(node.from, node.to, pipes);
  return {
    from: node.from,
    to: node.to,
    lineFrom: line.from,
    lineTo: line.to,
    prefix: state.doc.sliceString(line.from, node.from),
    pipes,
    spans,
    trailing,
  };
}

/** 表のノード（`Table`）から行・列を読む */
export function readGrid(state: EditorState, table: SyntaxNodeRef): TableGrid {
  const rows: GridRow[] = [];
  let header: GridRow | null = null;
  let delimiter: GridDelimiter | null = null;
  for (let c = table.node.firstChild; c; c = c.nextSibling) {
    if (c.name === "TableHeader") header ??= readRow(state, c);
    else if (c.name === "TableRow") rows.push(readRow(state, c));
    else if (c.name === "TableDelimiter" && delimiter === null) delimiter = readDelimiter(state, c);
  }
  const all = header ? [header, ...rows] : rows;
  return { from: table.from, to: table.to, rows: all, delimiter, columns: header ? header.cells.length : 0 };
}

/** pos を含む表のノード（無ければ null） */
export function tableNodeAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent) if (n.name === "Table") return n;
  }
  return null;
}

/** 位置 [from, to] を含むセル（行・列の番号）。両側の `|` の間に収まっていなければ null */
export function locateCell(grid: TableGrid, from: number, to: number): { row: number; col: number } | null {
  for (let r = 0; r < grid.rows.length; r++) {
    const row = grid.rows[r];
    if (from < row.from || to > row.to) continue;
    for (let c = 0; c < row.cells.length; c++) {
      const cell = row.cells[c];
      if (from >= cell.spanFrom && to <= cell.spanTo) return { row: r, col: c };
    }
  }
  return null;
}

// ───────────── 無いセルへの入力（設計書 9.3.2 の 9） ─────────────

/**
 * 見出しより列の少ない行の、無いセル（列 col）に text を入れる変更と、入れた後のセルの範囲。
 * 行の末尾に `|` が無ければ ` |` を足し、間の無いセルを空のセル `  |` で埋め、` <text> |` を足す。
 */
export function fillMissingCell(row: GridRow, col: number, text: string): { change: ChangeSpec; from: number; to: number } {
  const missing = Math.max(0, col - row.cells.length);
  const head = (row.trailingPipe ? "" : " |") + "  |".repeat(missing) + " ";
  const insert = `${head}${text} |`;
  const from = row.to + head.length;
  return { change: { from: row.to, insert }, from, to: from + text.length };
}

// ───────────── 行・列の操作（設計書 9.3.2 の 10） ─────────────

export type TableOp = "rowAbove" | "rowBelow" | "colLeft" | "colRight" | "deleteRow" | "deleteCol";

/** その操作ができるか（row 0 が見出し） */
export function canApply(grid: TableGrid, op: TableOp, row: number): boolean {
  switch (op) {
    case "rowAbove":
    case "deleteRow":
      return row >= 1 && row < grid.rows.length;
    case "deleteCol":
      return grid.columns > 1;
    default:
      return grid.columns > 0;
  }
}

/** 空の行（見出しと同じ列の数） */
function emptyRow(prefix: string, columns: number): string {
  return `${prefix}|${"   |".repeat(columns)}`;
}

/** 行 row の後に入れる位置（見出しの行なら区切りの行の後） */
function lineAfter(grid: TableGrid, row: number): { at: number; prefix: string } {
  const r = grid.rows[row];
  if (row === 0 && grid.delimiter) return { at: grid.delimiter.lineTo, prefix: r.prefix };
  return { at: r.lineTo, prefix: r.prefix };
}

/** 行の形（見出し・本文・区切りの行に共通） */
interface Shape {
  readonly from: number;
  readonly to: number;
  readonly pipes: readonly number[];
  readonly spans: readonly { readonly from: number; readonly to: number }[];
  readonly trailing: boolean;
}

function shapes(grid: TableGrid): Shape[] {
  const out: Shape[] = grid.rows.map((r) => ({
    from: r.from,
    to: r.to,
    pipes: r.pipes,
    spans: r.cells.map((c) => ({ from: c.spanFrom, to: c.spanTo })),
    trailing: r.trailingPipe,
  }));
  const d = grid.delimiter;
  if (d) out.push({ from: d.from, to: d.to, pipes: d.pipes, spans: d.spans, trailing: d.trailing });
  return out;
}

/** 列 k の前に、空のセル（区切りの行は `---`）を入れる変更（その列に届かない行は変えない） */
function insertColumnAt(grid: TableGrid, k: number): ChangeSpec[] {
  const out: ChangeSpec[] = [];
  const delimiter = grid.delimiter;
  for (const s of shapes(grid)) {
    const cell = delimiter !== null && s.from === delimiter.from ? " --- " : "   ";
    if (k < s.spans.length) {
      const start = s.spans[k].from;
      // 先頭の `|` が無い行の最初の列は、セルと `|` を前に置く
      out.push({ from: start, insert: s.pipes.includes(start - 1) ? `${cell}|` : `${cell}| ` });
    } else if (k === s.spans.length && k > 0) {
      // 最後の列の右：行の末尾に足す（末尾の `|` が無ければ補う）
      out.push({ from: s.to, insert: s.trailing ? `${cell}|` : ` |${cell}|` });
    }
  }
  return out;
}

/** 列 c を消す変更（その列が無い行は変えない） */
function deleteColumnAt(grid: TableGrid, c: number): ChangeSpec[] {
  const out: ChangeSpec[] = [];
  for (const s of shapes(grid)) {
    if (c >= s.spans.length) continue;
    const span = s.spans[c];
    // 右の `|` と一緒に消す。右に無ければ（最後の列で末尾の `|` が無い）左の `|` と一緒に消す
    let from = span.from;
    let to = span.to;
    if (s.pipes.includes(span.to)) to = span.to + 1;
    else if (s.pipes.includes(span.from - 1)) from = span.from - 1;
    // 行が空になると表が終わってしまうので、`|` を 1 つ残す
    out.push(from <= s.from && to >= s.to ? { from, to, insert: "|" } : { from, to });
  }
  return out;
}

/** 行・列の操作の変更（できなければ null） */
export function tableOpChanges(grid: TableGrid, op: TableOp, row: number, col: number): ChangeSpec[] | null {
  if (!canApply(grid, op, row)) return null;
  switch (op) {
    case "rowAbove": {
      const r = grid.rows[row];
      return [{ from: r.lineFrom, insert: `${emptyRow(r.prefix, grid.columns)}\n` }];
    }
    case "rowBelow": {
      const { at, prefix } = lineAfter(grid, row);
      return [{ from: at, insert: `\n${emptyRow(prefix, grid.columns)}` }];
    }
    case "deleteRow": {
      const r = grid.rows[row];
      // 行末の改行を含めて消す（最後の行なら前の改行を消す）
      return [{ from: r.lineFrom - (row === grid.rows.length - 1 ? 1 : 0), to: r.lineTo + (row === grid.rows.length - 1 ? 0 : 1) }];
    }
    case "colLeft":
      return insertColumnAt(grid, col);
    case "colRight":
      return insertColumnAt(grid, col + 1);
    case "deleteCol":
      return deleteColumnAt(grid, col);
  }
}
