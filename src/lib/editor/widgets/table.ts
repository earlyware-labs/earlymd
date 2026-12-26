// 表の部品（D3、設計書 9.3・9.3.1・9.3.2、E-06）。
//
// - 表の構文木からセルを読み、<table> で整形表示する。列は区切り（`TableDelimiter`）から数える（空のセルも 1 列。
//   TE1。tableGrid.ts）。
// - セルの中は、インライン装飾の結果から作った計画（inlineContent.ts）で組み立てる（TB1、設計書 9.3.1）。
//   文字は textContent で入れ、HTML として解釈しない（設計書 6.3）。計画を渡さなければ原文の文字だけを出す。
// - 区切り行（`| :--- | :---: | ---: |`）の配置（左・中央・右）を反映する。
// - クリック（設計書 9.3.1 の 3・9.3.2 の 5）：リンクの文字は表の外の整形表示のリンクと同じく開く（Ctrl の有無を問わない）。
//   画像はその位置へカーソルを移す。それ以外はそのセルの編集を始める（セルの編集の拡張 tableCellEditor.ts が
//   tableCellHooks に登録する。登録が無い・読み取り専用なら、TE1 の前と同じくそのセルの先頭へカーソルを移す）。
// - セルの位置は表の先頭からの相対位置で持つ（前の行の編集で部品を作り直さないため。S2 2.4）。
// - updateDOM：前の部品の DOM をその場で直す。セルのエディタを入れたセル（class `cm-lp-cell-editing`）は中身を触らず、
//   DOM からも外さない（フォーカスと IME の変換を保つ。設計書 9.3.2 の 3）。
import { Facet } from "@codemirror/state";
import { WidgetType } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { activateLink, isLinkClick, LINK_CLASS, linkAt } from "../decorators/inline/link";
import { composingAtPress } from "../livepreview";
import { renderInline, samePieces, widgetsOf } from "./inlineContent";
import type { InlinePiece } from "./inlineContent";
import { readGrid } from "./tableGrid";

export type CellAlign = "left" | "center" | "right" | null;

export interface TableCell {
  readonly text: string;
  /** 表の先頭からの相対位置（セルの範囲の先頭） */
  readonly offset: number;
  /** セルの中の組み立ての計画（位置は表の先頭からの相対位置） */
  readonly content: readonly InlinePiece[];
}

/** セルの中の参照形式のリンク（表の外の定義の変化で古くなったかを確かめるのに使う。設計書 9.3.1 の 6） */
export interface TableReference {
  /** 正規化したラベル */
  readonly key: string;
  /** 部品を作ったときに解決したリンク先（定義が無ければ null） */
  readonly dest: string | null;
}

export interface TableModel {
  readonly header: readonly TableCell[];
  readonly rows: readonly (readonly TableCell[])[];
  /** 列ごとの配置（区切り行から読む。列数は見出しの列数） */
  readonly align: readonly CellAlign[];
  /** セルの中の参照形式のリンク */
  readonly refs: readonly TableReference[];
}

/** 表の部品の押下（セルの編集の拡張が登録する。設計書 9.3.2 の 5・6） */
export interface TableCellHooks {
  /** セルの編集を始める（始めたら true）。row 0 が見出し。x・y は押した位置 */
  press(view: EditorView, at: { readonly wrap: HTMLElement; readonly row: number; readonly col: number; readonly x: number; readonly y: number }): boolean;
  /** 押下の時点で、セルのエディタに変換中の文字があったか（設計書 9.2 の IM2 と同じ判定） */
  composingAtPress(view: EditorView, event: { readonly timeStamp: number }): boolean;
}

export const tableCellHooks = Facet.define<TableCellHooks, TableCellHooks | null>({ combine: (v) => v[0] ?? null });

/** セルのエディタを入れたセルの印 */
export const EDITING_CELL_CLASS = "cm-lp-cell-editing";

/** 1 行の高さの見積もり（px）。実際の高さは描画後に CodeMirror が測る */
const ROW_HEIGHT = 31;
/** セルの上下の余白と枠（px） */
const CELL_PADDING = 8;

function parseAlign(cell: string): CellAlign {
  const t = cell.trim();
  const left = t.startsWith(":");
  const right = t.endsWith(":") && t.length > 1;
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return null;
}

/** 区切り行の文字列から列ごとの配置を読む */
export function readAlignments(delimiterLine: string): CellAlign[] {
  let s = delimiterLine.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split("|").map(parseAlign);
}

/** セルの組み立て（渡さなければ原文の文字だけ） */
export type CellContent = (cell: SyntaxNode, text: string) => readonly InlinePiece[];

/** 表の構文木からセルを取り出す（位置は base からの相対位置）。列は区切りから数える（空のセルも 1 列） */
export function readTable(
  node: SyntaxNodeRef,
  state: EditorState,
  base: number,
  content?: CellContent,
  refs: readonly TableReference[] = [],
): TableModel {
  const grid = readGrid(state, node);
  const rows = grid.rows.map((row) =>
    row.cells.map((c): TableCell => {
      const text = state.doc.sliceString(c.from, c.to);
      let pieces: readonly InlinePiece[];
      if (text === "") pieces = [];
      else if (content && c.node) pieces = content(c.node, state.doc.sliceString(c.node.from, c.node.to));
      else pieces = [{ kind: "text", text, pos: c.from - base }];
      return { text, offset: c.from - base, content: pieces };
    }),
  );
  const header = grid.rows.length > 0 && grid.columns > 0 ? rows[0] : [];
  const body = grid.columns > 0 ? rows.slice(1) : rows;
  // 区切りの行の範囲だけを読む（行全体を読むと、引用の `>` やリストの字下げまで列として数えてしまう）
  const align = grid.delimiter ? readAlignments(state.doc.sliceString(grid.delimiter.from, grid.delimiter.to)) : [];
  const columns = Math.max(header.length, 1);
  const fixed: CellAlign[] = [];
  for (let i = 0; i < columns; i++) fixed.push(align[i] ?? null);
  return { header, rows: body, align: fixed, refs };
}

function sameCells(a: readonly TableCell[], b: readonly TableCell[]): boolean {
  return (
    a.length === b.length &&
    a.every((c, i) => c.text === b[i].text && c.offset === b[i].offset && samePieces(c.content, b[i].content))
  );
}

/** 表の部品の DOM（wrap）→ それを今描いている部品 */
const widgetOfDom = new WeakMap<HTMLElement, TableWidget>();

/** 表の部品の DOM（`.cm-lp-table`）を今描いている部品（無ければ null） */
export function tableWidgetOf(wrap: HTMLElement): TableWidget | null {
  return widgetOfDom.get(wrap) ?? null;
}

export class TableWidget extends WidgetType {
  constructor(readonly model: TableModel) {
    super();
  }

  eq(other: TableWidget): boolean {
    const a = this.model;
    const b = other.model;
    return (
      sameCells(a.header, b.header) &&
      a.rows.length === b.rows.length &&
      a.rows.every((r, i) => sameCells(r, b.rows[i])) &&
      a.align.length === b.align.length &&
      a.align.every((x, i) => x === b.align[i])
    );
  }

  /** 行 row（0 が見出し）のセル */
  #rowCells(row: number): readonly TableCell[] {
    return row === 0 ? this.model.header : (this.model.rows[row - 1] ?? []);
  }

  /** セルの要素の中身と属性を、この部品の計画で作り直す（セルのエディタを外した後にも使う） */
  fillCell(td: HTMLElement, row: number, col: number, view: EditorView): void {
    td.replaceChildren();
    const cells = this.#rowCells(row);
    const cell = cells[col] as TableCell | undefined;
    if (cell) renderInline(cell.content, td, view);
    this.#cellAttributes(td, row, col);
  }

  #cellAttributes(td: HTMLElement, row: number, col: number): void {
    const cells = this.#rowCells(row);
    const offset = cells[col]?.offset ?? cells[cells.length - 1]?.offset;
    if (offset !== undefined) td.dataset.offset = String(offset);
    else delete td.dataset.offset;
    td.dataset.row = String(row);
    td.dataset.col = String(col);
    const align = this.model.align[col];
    td.style.textAlign = align ?? "";
  }

  /** 行の要素を、この部品の計画に合わせてその場で直す（セルのエディタを入れたセルの中身は触らない） */
  #syncRow(tr: HTMLTableRowElement, row: number, header: boolean, view: EditorView): void {
    const tag = header ? "TH" : "TD";
    const columns = this.model.align.length;
    // 列数は見出しに揃える（足りないセルは空、多いセルは GFM と同じく捨てる）
    for (let col = 0; col < columns; col++) {
      let td = tr.children[col] as HTMLElement | undefined;
      if (td && td.tagName !== tag && !td.classList.contains(EDITING_CELL_CLASS)) {
        const fresh = document.createElement(tag.toLowerCase());
        td.replaceWith(fresh);
        td = fresh;
      }
      if (!td) {
        td = document.createElement(tag.toLowerCase());
        tr.appendChild(td);
      }
      if (td.classList.contains(EDITING_CELL_CLASS)) this.#cellAttributes(td, row, col);
      else this.fillCell(td, row, col, view);
    }
    while (tr.children.length > columns) tr.lastElementChild?.remove();
  }

  /** 表の要素を、この部品の計画に合わせてその場で直す */
  #sync(table: HTMLTableElement, view: EditorView): void {
    let thead = table.tHead;
    if (!thead) thead = table.createTHead();
    const headRow = (thead.rows[0] as HTMLTableRowElement | undefined) ?? thead.insertRow();
    this.#syncRow(headRow, 0, true, view);
    while (thead.rows.length > 1) thead.deleteRow(-1);
    let tbody = table.tBodies[0] as HTMLTableSectionElement | undefined;
    if (this.model.rows.length === 0) {
      tbody?.remove();
      return;
    }
    tbody ??= table.createTBody();
    for (let i = 0; i < this.model.rows.length; i++) {
      const tr = (tbody.rows[i] as HTMLTableRowElement | undefined) ?? tbody.insertRow();
      this.#syncRow(tr, i + 1, false, view);
    }
    while (tbody.rows.length > this.model.rows.length) tbody.deleteRow(-1);
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-table";
    const table = document.createElement("table");
    this.#sync(table, view);
    wrap.appendChild(table);
    widgetOfDom.set(wrap, this);
    wrap.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const target = e.target instanceof Element ? e.target : null;
      // 編集中のセルの中は、セルのエディタ（CodeMirror）に任せる（設計書 9.3.2 の 5）
      if (target?.closest(`.${EDITING_CELL_CLASS}`)) return;
      // 押した時点でこの DOM を描いている部品（updateDOM で入れ替わる）
      const widget = widgetOfDom.get(wrap) ?? this;
      widget.#press(view, wrap, target, e);
    });
    return wrap;
  }

  #press(view: EditorView, wrap: HTMLElement, target: Element | null, e: MouseEvent): void {
    const start = view.posAtDOM(wrap);
    e.preventDefault();
    const hooks = view.state.facet(tableCellHooks);
    // 変換中の文字があった状態の押下は、確定だけにする（リンクを開かず、カーソルも動かさない。設計書 9.2。IM2）。
    // セルのエディタの変換も同じ（設計書 9.3.2 の 6）。両方に問う（どちらも 1 回の確定を 1 回の押下にだけ使う）
    const mainComposing = composingAtPress(view, e);
    const cellComposing = hooks?.composingAtPress(view, e) ?? false;
    if (mainComposing || cellComposing) return;
    // 画像：その位置へカーソルを移す（表の外の行の途中の画像と同じ）
    const image = target?.closest<HTMLElement>(".cm-lp-image[data-pos]");
    const link = target?.closest<HTMLElement>(`.${LINK_CLASS}`);
    if (image && wrap.contains(image)) {
      this.#moveCursor(view, start + Number(image.dataset.pos));
      return;
    }
    // リンク：表の外の整形表示のリンクと同じく開く。位置は文字の部分の data-pos から求める
    if (link && wrap.contains(link) && isLinkClick(e, view)) {
      const at = target?.closest<HTMLElement>("[data-pos]") ?? link.querySelector<HTMLElement>("[data-pos]");
      const found = at && link.contains(at) ? linkAt(view.state, start + Number(at.dataset.pos)) : null;
      if (found) {
        activateLink(view, found, e.ctrlKey);
        return;
      }
    }
    // それ以外：そのセルの編集を始める（セルの外なら見出しの最初の列）
    const cell = target?.closest<HTMLElement>("[data-row]");
    const row = cell ? Number(cell.dataset.row) : 0;
    const col = cell ? Number(cell.dataset.col) : 0;
    if (hooks && !view.state.readOnly && hooks.press(view, { wrap, row, col, x: e.clientX, y: e.clientY })) return;
    // セルの編集ができないとき（読み取り専用など）：そのセルの先頭へカーソルを移す（記法表示に切り替わる）
    const offsetEl = target?.closest<HTMLElement>("[data-offset]");
    this.#moveCursor(view, start + (offsetEl ? Number(offsetEl.dataset.offset) : 0));
  }

  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const table = dom.querySelector<HTMLTableElement>(":scope > table");
    if (!table || !dom.classList.contains("cm-lp-table")) return false;
    this.#sync(table, view);
    widgetOfDom.set(dom, this);
    return true;
  }

  #moveCursor(view: EditorView, pos: number): void {
    view.dispatch({ selection: { anchor: Math.min(pos, view.state.doc.length) } });
    view.focus();
  }

  /** 行ごとに、文字だけなら 1 行、画像があればその覚えた高さ＋セルの余白（大きいほう）の合計 */
  get estimatedHeight(): number {
    let total = 16;
    for (const row of [this.model.header, ...this.model.rows]) {
      let height = ROW_HEIGHT;
      for (const cell of row) {
        for (const w of widgetsOf(cell.content)) height = Math.max(height, w.estimatedHeight + CELL_PADDING);
      }
      total += height;
    }
    return total;
  }

  ignoreEvent(): boolean {
    return true;
  }
}
