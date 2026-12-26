// 表のセルの中の編集（TE1、設計書 9.3.2）。
//
// - 編集しているセルにだけ、小さな CodeMirror（セルのエディタ）を置く。表は部品のまま出し続ける。
// - どのセルを編集中かは本体の状態（cellEditing）として持ち、文書が変わったら位置を写像する。編集中のセルのある表は、
//   本体の選択範囲が触れていても記法表示にしない（共通部分の blockRevealGuards）。
// - セルのエディタの文書は、本体の文書のそのセルの範囲の写し。入力のたびに、本体のそのセルの範囲だけを書き換える
//   （前後の一致を除いた 1 つの変更）。IME の変換中は書き戻さず、変換の終了でまとめて書き戻す（設計書 9.3.2 の 6）。
// - セルのエディタは自分の履歴を持たず、Ctrl+Z・Ctrl+Y は本体の履歴を使う（9.3.2 の 7）。
// - セルのエディタの DOM は、表の部品（TableWidget）ではなくこの拡張（ViewPlugin）が持ち、本体の画面の更新のたびに
//   正しいセルの要素の中に置く（部品の作り直しで壊さない。9.3.2 の 3）。
// - `|` は `\|` に、改行は空白にする。`\|` の `\` だけを消すと `|` も消す（9.3.2 の 8）。
// - 見出しより列の少ない行の無いセルに入力すると、`|` を補ってセルを作る（9.3.2 の 9）。
// - 右クリックのメニューに「表を記法で編集」と行・列の操作を足す（9.3.2 の 10・11）。
import { closeCompletion } from "@codemirror/autocomplete";
import { defaultKeymap, redo, undo } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { openSearchPanel } from "@codemirror/search";
import { Annotation, ChangeSet, EditorSelection, EditorState, Prec, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import type { ChangeDesc, ChangeSpec, Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, drawSelection, keymap } from "@codemirror/view";
import type { Command, ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { MenuEntry } from "../../contextMenu/menuStore.svelte";
import { editorMenuContext } from "../contextMenu";
import type { EditorMenuContext } from "../contextMenu";
import { blockField, blockRevealGuards, composingAtPress, compositionEnded, imeComposing, sourceMode } from "../livepreview";
import { imeExtension } from "../livepreview/ime";
import { openReplacePanel } from "../search";
import { documentMeta, editorHooks, markdownSupport, specialChars } from "../setup";
import { EDITING_CELL_CLASS, TableWidget, tableCellHooks, tableWidgetOf } from "./table";
import { canApply, fillMissingCell, locateCell, readGrid, tableNodeAt, tableOpChanges } from "./tableGrid";
import type { TableGrid, TableOp } from "./tableGrid";

// ───────────── 状態 ─────────────

/** 編集中のセル（位置は本体の文書の位置） */
export interface CellEditing {
  /** 表のノードの先頭 */
  readonly table: number;
  /** 行の番号（0 が見出し） */
  readonly row: number;
  readonly col: number;
  /** セルの範囲（セルのエディタの文書の写し元） */
  readonly from: number;
  readonly to: number;
  /** 見出しより列の少ない行の無いセル（from・to は行の終わり） */
  readonly missing: boolean;
}

/** セルの編集を始める（新しいセルのエディタを作る） */
export const startCellEditing = StateEffect.define<CellEditing>();
/** 編集中のセルの位置を付け直す（同じセルのエディタのまま。無いセルにセルを作ったとき） */
const updateCellEditing = StateEffect.define<CellEditing>();
/** セルの編集を終える */
export const endCellEditing = StateEffect.define<null>();

/** セルのエディタから本体への書き戻し・選択範囲の写し（本体の transaction に付ける） */
const fromCell = Annotation.define<boolean>();
/** 本体からセルのエディタへの写し（セルのエディタの transaction に付ける。書き戻さない） */
const fromMain = Annotation.define<boolean>();

/** 右クリックの行・列の操作（本体の transaction に付ける）。table は操作した表の先頭、row・col は右クリックしたセル */
interface AppliedTableOp {
  readonly op: TableOp;
  readonly table: number;
  readonly row: number;
  readonly col: number;
}
const tableOpApplied = Annotation.define<AppliedTableOp>();

/**
 * 行・列の操作の後の、編集中のセルの行・列（9.3.2 の 10）。編集中のセルが消えるなら null。
 * 位置の写像では決めない（列の挿入の位置がセルの先頭と同じだと範囲が新しいセルまで広がる、消したセルの点が隣のセルに入る）
 */
export function cellIndexAfterOp(v: { readonly row: number; readonly col: number }, a: AppliedTableOp): { row: number; col: number } | null {
  const { row, col } = v;
  switch (a.op) {
    case "rowAbove":
      return { row: row >= a.row ? row + 1 : row, col };
    case "rowBelow":
      return { row: row > a.row ? row + 1 : row, col };
    case "colLeft":
      return { row, col: col >= a.col ? col + 1 : col };
    case "colRight":
      return { row, col: col > a.col ? col + 1 : col };
    case "deleteRow":
      return row === a.row ? null : { row: row > a.row ? row - 1 : row, col };
    case "deleteCol":
      return col === a.col ? null : { row, col: col > a.col ? col - 1 : col };
  }
}

/** 行・列の操作の後の編集中のセル。編集中のセルが消えたら null、構文木がまだ届かず決められなければ undefined */
function cellAfterOp(state: EditorState, prev: CellEditing, a: AppliedTableOp, mappedTable: number): CellEditing | null | undefined {
  const at = cellIndexAfterOp(prev, a);
  if (at === null) return null;
  if (syntaxTree(state).length < Math.min(state.doc.length, mappedTable + 1)) return undefined;
  const node = tableNodeAt(state, mappedTable);
  if (!node) return null;
  return cellAt(readGrid(state, node), at.row, at.col);
}

function mapCell(v: CellEditing, changes: ChangeDesc): CellEditing {
  return {
    ...v,
    table: changes.mapPos(v.table, 1),
    from: changes.mapPos(v.from, -1),
    to: Math.max(changes.mapPos(v.from, -1), changes.mapPos(v.to, 1)),
  };
}

/** セルの範囲を構文木で確かめ、行・列の番号を付け直す。セルが無くなったら null（設計書 9.3.2 の 2） */
export function revalidateCell(state: EditorState, v: CellEditing): CellEditing | null {
  if (syntaxTree(state).length < v.to) return v;
  const node = tableNodeAt(state, v.from);
  if (!node) return null;
  const grid = readGrid(state, node);
  if (v.missing) {
    // 無いセルの位置（行の終わり）を含む行。その列のセルができていれば（やり直し・ほかからの変更）そのセルにする
    const row = grid.rows.findIndex((r) => r.from <= v.from && v.from <= r.to);
    if (row < 1 || v.col >= grid.columns) return null;
    const r = grid.rows[row];
    if (r.cells.length <= v.col && r.to !== v.from) return null;
    if (r.cells.length <= v.col && row === v.row && node.from === v.table) return v;
    return cellAt(grid, row, v.col);
  }
  const at = locateCell(grid, v.from, v.to);
  if (!at || at.col >= grid.columns) return null;
  if (at.row === v.row && at.col === v.col && node.from === v.table) return v;
  return { ...v, table: node.from, row: at.row, col: at.col };
}

function selectionInside(state: EditorState, v: CellEditing): boolean {
  return state.selection.ranges.every((r) => r.from >= v.from && r.to <= v.to);
}

/** 行 row・列 col のセル（無いセルなら行の終わり）の CellEditing */
export function cellAt(grid: TableGrid, row: number, col: number): CellEditing | null {
  const r = grid.rows[row] as TableGrid["rows"][number] | undefined;
  if (!r || col < 0 || col >= grid.columns) return null;
  const cell = r.cells[col];
  if (cell) return { table: grid.from, row, col, from: cell.from, to: cell.to, missing: false };
  return { table: grid.from, row, col, from: r.to, to: r.to, missing: true };
}

/**
 * 本体の選択範囲がある、表 table のセル（元に戻した・やり直した後に使う）。prev は前に編集していたセル。
 * 選択範囲が行の終わりにあり、その行に前の列のセルが無い（無いセルに作ったセルを元に戻した）なら、その無いセル
 */
function cellOfSelection(state: EditorState, table: number, prev: CellEditing): CellEditing | null {
  const node = tableNodeAt(state, table);
  if (!node) return null;
  const grid = readGrid(state, node);
  const { from, to } = state.selection.main;
  if (from === to) {
    const row = grid.rows.findIndex((r, i) => i > 0 && r.to === from && r.cells.length <= prev.col);
    if (row > 0) return cellAt(grid, row, prev.col);
  }
  const at = locateCell(grid, from, to);
  if (at) return cellAt(grid, at.row, at.col);
  // 行の中でもセルの外（行の終わりの | の後ろ。無いセルに作ったセルをやり直した後）なら、その行の前の列
  const row = from === to ? grid.rows.findIndex((r, i) => i > 0 && r.from <= from && from <= r.to) : -1;
  return row > 0 ? cellAt(grid, row, prev.col) : null;
}

export const cellEditing = StateField.define<CellEditing | null>({
  create: () => null,
  update(value, tr) {
    let v = value && tr.docChanged ? mapCell(value, tr.changes) : value;
    let set = false;
    const op = tr.annotation(tableOpApplied);
    if (value && v && op && op.table === value.table) {
      const next = cellAfterOp(tr.state, value, op, v.table);
      if (next !== undefined) {
        v = next;
        set = true;
      }
    }
    for (const e of tr.effects) {
      if (e.is(startCellEditing) || e.is(updateCellEditing)) {
        v = e.value;
        set = true;
      } else if (e.is(endCellEditing)) {
        v = null;
        set = true;
      }
    }
    if (v === null) return null;
    // ソース表示・読み取り専用では編集しない
    if (tr.state.field(sourceMode, false) === true || tr.state.readOnly) return null;
    // 元に戻す・やり直しは、戻った選択範囲のある同じ表のセル（無いセルを含む）の編集を続ける（9.3.2 の 7）。
    // 写した範囲では決めない（無いセルに作ったセルを元に戻すと、範囲が行の終わりに縮んで隣のセルに入る）
    if (!set && tr.selection !== undefined && (tr.isUserEvent("undo") || tr.isUserEvent("redo"))) return cellOfSelection(tr.state, v.table, v);
    if (tr.docChanged) v = revalidateCell(tr.state, v);
    if (v === null) return null;
    if (!set && tr.selection !== undefined && tr.annotation(fromCell) !== true && !selectionInside(tr.state, v)) return null;
    return v;
  },
});

/** 編集中のセルのある表は、選択範囲が触れていても記法表示にしない */
const keepTableFormatted = blockRevealGuards.of((state, from, to) => {
  const v = state.field(cellEditing, false);
  return v !== null && v !== undefined && v.from >= from && v.to <= to;
});

// ───────────── 文字の扱い（設計書 9.3.2 の 8） ─────────────

interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * セルの文字列 text を直す変更（text の位置）。inserted は今回入った範囲。
 * - 改行は空白 1 つにする。
 * - エスケープされていない `|`（前の `\` が偶数個）：入った `|`、または直前の `\` の並びに入力があったものは `\` を前に足す。
 *   それ以外（`\|` の `\` だけが消えた）は `|` も消す。
 */
export function sanitizeCellText(text: string, inserted: readonly Span[]): ChangeSpec[] {
  const out: ChangeSpec[] = [];
  // [from, to) に今回入った文字があるか
  const touched = (from: number, to: number): boolean => inserted.some((r) => r.to > r.from && r.from < to && r.to > from);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") {
      const end = ch === "\r" && text[i + 1] === "\n" ? i + 2 : i + 1;
      out.push({ from: i, to: end, insert: " " });
      i = end - 1;
      continue;
    }
    if (ch !== "|") continue;
    let run = i;
    while (run > 0 && text[run - 1] === "\\") run--;
    if ((i - run) % 2 === 1) continue;
    if (touched(run, i + 1)) out.push({ from: i, insert: "\\" });
    else out.push({ from: i, to: i + 1 });
  }
  return out;
}

/** 2 つの文字列の違い（前後の一致を除いた 1 つの置き換え） */
export function textDiff(a: string, b: string): { from: number; to: number; insert: string } | null {
  if (a === b) return null;
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
    endA--;
    endB--;
  }
  return { from: start, to: endA, insert: b.slice(start, endB) };
}

/** before から text への入力で入った分の `|`・改行を直した text（閉じるときの書き戻しに使う） */
export function cleanCellText(text: string, before: string): string {
  const d = textDiff(before, text);
  if (!d) return text;
  const fix = sanitizeCellText(text, [{ from: d.from, to: d.from + d.insert.length }]);
  return fix.length === 0 ? text : ChangeSet.of(fix, text.length).apply(Text.of(text.split("\n"))).toString();
}

/** セルのエディタの入力を直す（変換中・本体からの写しは直さない） */
const cellInputFilter = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(fromMain) === true) return tr;
  if (tr.isUserEvent("input.type.compose") || tr.startState.field(imeComposing, false) === true) return tr;
  const inserted: Span[] = [];
  tr.changes.iterChangedRanges((_fa, _ta, from, to) => inserted.push({ from, to }));
  const fix = sanitizeCellText(tr.newDoc.toString(), inserted);
  return fix.length === 0 ? tr : [tr, { changes: fix, sequential: true }];
});

// ───────────── 見た目 ─────────────

// セルのエディタは本体のエディタの DOM の中にあるので、本体のテーマ（`.cm-content` の余白・`.cm-scroller` の文字の大きさと
// 行の高さなど）が子孫として当たる。`&.cm-editor` で詳しさを上げて打ち消し、表のセルの文字のまま（大きさ・行の高さ・字）にする
const cellTheme = EditorView.theme({
  "&.cm-editor": { backgroundColor: "transparent", fontSize: "inherit", lineHeight: "inherit" },
  "&.cm-editor.cm-focused": { outline: "none" },
  "&.cm-editor .cm-scroller": { fontFamily: "inherit", fontSize: "inherit", lineHeight: "inherit", overflow: "visible" },
  "&.cm-editor .cm-content": { padding: "0", minHeight: "0", whiteSpace: "pre-wrap" },
  "&.cm-editor .cm-line": { padding: "0" },
});

// 編集中のセルの印：フォーカスの輪の色（focus.ring-color 縹。DS2）。茜（--accent）はタブの下線だけに使う（DS3）
const tableEditTheme = EditorView.baseTheme({
  [`.cm-lp-table .${EDITING_CELL_CLASS}`]: {
    outline: "2px solid var(--focus, #2792c3)",
    outlineOffset: "-2px",
  },
});

// ───────────── セルのエディタ ─────────────

type Placement = "start" | "end" | { readonly x: number; readonly y: number };

/** セルのエディタで使わない既定のキー（改行を入れる） */
const NEWLINE_KEYS = new Set(["Enter", "Shift-Enter", "Mod-Enter"]);

/** 直前のキーが IME の変換中に押されたか（セルのエディタごと） */
const composingKey = new WeakMap<EditorView, boolean>();
const composingKeyObserver = EditorView.domEventObservers({
  keydown(event, view) {
    composingKey.set(view, event.isComposing || event.keyCode === 229);
  },
});

function guarded(run: Command): Command {
  return (view) => (view.composing || composingKey.get(view) === true ? false : run(view));
}

/** セルの中の最初・最後の表示行にカーソルがあるか（折り返した行の上下の移動はセルの中で行う） */
function onEdgeLine(view: EditorView, last: boolean): boolean {
  const head = view.state.selection.main.head;
  const here = view.coordsAtPos(head);
  const edge = view.coordsAtPos(last ? view.state.doc.length : 0);
  if (!here || !edge) return true;
  return Math.abs(here.top - edge.top) < 2;
}

class CellEditorPlugin {
  readonly #main: EditorView;
  #cell: EditorView | null = null;
  #editing: CellEditing | null = null;
  #host: HTMLElement | null = null;
  #placement: Placement | null = null;
  #focusTimer: ReturnType<typeof setTimeout> | null = null;
  #destroyed = false;
  /** 次に始めるセルのエディタのカーソルの置き方（start が dispatch の前に決める） */
  #pendingPlacement: Placement | null = null;
  /**
   * 本体の文書のそのセルの範囲と、最後に合わせたときのセルの文字（書き戻し・本体からの写しの後の値）。
   * セルのエディタの文字がこれと違えば、まだ本体へ書き戻していない（IME の変換中・変換の終わりの処理の前）
   */
  #synced = "";
  /** 本体の画面の更新の前に、セルのエディタがフォーカスを持っていたか（更新で要素が外れるとフォーカスを失うので） */
  #focusedBeforeUpdate = false;

  constructor(view: EditorView) {
    this.#main = view;
    view.contentDOM.addEventListener("focus", this.#onMainFocus);
    const v = view.state.field(cellEditing, false) ?? null;
    if (v) this.#open(v, null);
  }

  /** 今のセルのエディタ（テスト・メニュー用） */
  get cellView(): EditorView | null {
    return this.#cell;
  }

  update(u: ViewUpdate): void {
    const next = u.state.field(cellEditing, false) ?? null;
    // 閉じるときの書き戻しのため、前のセルの範囲をこの更新の変更で写す
    const prev = this.#editing && u.docChanged ? mapCell(this.#editing, u.changes) : this.#editing;
    this.#focusedBeforeUpdate = this.#cell?.hasFocus ?? false;
    if (next === null) {
      this.#close(true, prev);
      return;
    }
    const started = u.transactions.some((tr) => tr.effects.some((e) => e.is(startCellEditing)));
    if (started || this.#cell === null) {
      const placement = this.#pendingPlacement ?? "end";
      this.#pendingPlacement = null;
      // 別のセルへ移る：前のセルのまだ書き戻していない文字を書き戻してから
      if (this.#cell) this.#close(false, prev);
      this.#open(next, started ? placement : null);
    } else {
      this.#editing = next;
      const fromOutside = u.transactions.some((tr) => tr.annotation(fromCell) !== true);
      // 変換中は写さない（本体には変換中の文字がまだ無いので、写すと消える。9.3.2 の 6）。変換の終わりの書き戻しで合わせる
      if (fromOutside && (u.docChanged || u.selectionSet) && !this.#cellComposing()) this.#copyFromMain();
    }
    this.#mount();
  }

  docViewUpdate(): void {
    this.#mount();
  }

  destroy(): void {
    this.#destroyed = true;
    this.#main.contentDOM.removeEventListener("focus", this.#onMainFocus);
    if (this.#focusTimer !== null) clearTimeout(this.#focusTimer);
    this.#close(false);
  }

  /** セルの編集を始める（本体の状態を変える）。placement はカーソルの置き方 */
  start(v: CellEditing, placement: Placement): void {
    this.#pendingPlacement = placement;
    const anchor = placement === "start" ? v.from : v.to;
    this.#main.dispatch({ effects: startCellEditing.of(v), selection: { anchor }, userEvent: "select" });
  }

  #cellComposing(): boolean {
    const cell = this.#cell;
    return cell !== null && (cell.composing || cell.state.field(imeComposing, false) === true);
  }

  #open(v: CellEditing, placement: Placement | null): void {
    this.#close(false);
    const main = this.#main;
    const text = main.state.sliceDoc(v.from, v.to);
    this.#synced = text;
    const head = main.state.selection.main;
    const clamp = (p: number): number => Math.max(0, Math.min(text.length, p - v.from));
    // 置き方が無い（ノートを前面に戻して作り直した）なら本体の選択範囲を写す。押した位置は置いた後で求める（#mount）
    let selection = EditorSelection.cursor(placement === "start" ? 0 : text.length);
    if (placement === null && head.from >= v.from && head.to <= v.to) selection = EditorSelection.range(clamp(head.anchor), clamp(head.head));
    this.#editing = v;
    this.#placement = placement;
    this.#cell = new EditorView({
      state: EditorState.create({ doc: text, selection, extensions: this.#cellExtensions() }),
      dispatchTransactions: (trs, view) => this.#onCellTransactions(trs, view),
    });
  }

  /**
   * セルのエディタを閉じ、そのセルの中身を整形表示に戻す。focusMain なら、フォーカスを持っていたとき本体へ移す。
   * range（今の本体の文書でのそのセルの範囲）があれば、まだ書き戻していない文字（変換を確定した直後に本文を押した、
   * など）を書き戻してから閉じる
   */
  #close(focusMain = true, range: CellEditing | null = null): void {
    const cell = this.#cell;
    if (!cell) return;
    if (range) this.#flush(cell, range);
    const hadFocus = cell.hasFocus || this.#focusedBeforeUpdate;
    const host = this.#host;
    this.#cell = null;
    this.#editing = null;
    this.#host = null;
    this.#placement = null;
    cell.destroy();
    if (host) this.#refill(host);
    if (focusMain && hadFocus && !this.#destroyed) queueMicrotask(() => this.#destroyed || this.#main.focus());
  }

  /**
   * 閉じるセルの、まだ書き戻していない文字を本体へ入れる（本体の更新の中なので、その後で）。本体のそのセルの範囲が
   * 最後に合わせたときから変わっていれば（ほかからの変更と重なった）、入れない
   */
  #flush(cell: EditorView, range: CellEditing): void {
    const raw = cell.state.doc.toString();
    const synced = this.#synced;
    if (raw === synced) return;
    const main = this.#main;
    queueMicrotask(() => {
      if (this.#destroyed || main.state.readOnly) return;
      const text = cleanCellText(raw, synced);
      if (range.missing) {
        if (text === "") return;
        const node = tableNodeAt(main.state, range.from);
        const rows = node ? readGrid(main.state, node).rows : [];
        const row = rows.find((r, i) => i > 0 && r.to === range.from && r.cells.length <= range.col);
        if (row) main.dispatch({ changes: fillMissingCell(row, range.col, text).change, userEvent: "input.type" });
        return;
      }
      if (range.to > main.state.doc.length || main.state.sliceDoc(range.from, range.to) !== synced) return;
      const diff = textDiff(synced, text);
      if (diff) main.dispatch({ changes: { from: range.from + diff.from, to: range.from + diff.to, insert: diff.insert }, userEvent: "input.type" });
    });
  }

  /** セルの要素の中身を、今それを描いている部品の計画で作り直す */
  #refill(td: HTMLElement): void {
    td.classList.remove(EDITING_CELL_CLASS);
    const wrap = td.closest<HTMLElement>(".cm-lp-table");
    const widget = wrap ? tableWidgetOf(wrap) : null;
    if (widget && td.isConnected) widget.fillCell(td, Number(td.dataset.row), Number(td.dataset.col), this.#main);
  }

  /** 表 table（表のノードの先頭）の部品の DOM */
  #wrapOf(table: number): HTMLElement | null {
    const main = this.#main;
    const start = main.state.doc.lineAt(Math.min(table, main.state.doc.length)).from;
    for (const wrap of main.contentDOM.querySelectorAll<HTMLElement>(".cm-lp-table")) {
      let pos: number;
      try {
        pos = main.posAtDOM(wrap);
      } catch {
        continue;
      }
      if (pos === start) return wrap;
    }
    return null;
  }

  /** セルのエディタを正しいセルの要素の中に置く（部品が作り直された・行や列の番号が変わったとき） */
  #mount(): void {
    const cell = this.#cell;
    const v = this.#editing;
    if (!cell || !v) return;
    const td = this.#wrapOf(v.table)?.querySelector<HTMLElement>(`[data-row="${v.row}"][data-col="${v.col}"]`) ?? null;
    if (!td) return;
    if (cell.dom.parentElement === td) {
      this.#host = td;
      return;
    }
    // 部品の更新で前のセルの要素が DOM から外れると、セルのエディタはフォーカスを失う（行・列を消したとき）。更新の前の状態を使う
    const hadFocus = cell.hasFocus || this.#focusedBeforeUpdate;
    this.#focusedBeforeUpdate = false;
    const old = this.#host;
    if (old && old !== td) this.#refill(old);
    td.replaceChildren(cell.dom);
    td.classList.add(EDITING_CELL_CLASS);
    this.#host = td;
    const placement = this.#placement;
    this.#placement = null;
    if (!hadFocus && placement === null) return;
    // 本体の更新の中でフォーカスを動かさない（本体の blur の処理が更新の中で dispatch しうる）。更新の後で行う
    queueMicrotask(() => {
      if (this.#cell !== cell || !cell.dom.isConnected) return;
      cell.focus();
      if (placement === null || typeof placement !== "object") return;
      // 押した位置に近い文字の位置。セルのエディタの大きさが測れなければ（画面に出ていない）末尾のまま
      if (cell.contentDOM.getBoundingClientRect().width === 0) return;
      const pos = attempt(() => cell.posAtCoords(placement), null);
      if (pos !== null) cell.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });
    });
  }

  #cellExtensions(): Extension {
    const main = this.#main;
    const meta = main.state.field(documentMeta, false);
    const hooks = main.state.facet(editorHooks);
    const cmd = (run: Command): Command => guarded(run);
    const keys = [
      { key: "Tab", run: cmd(() => this.#step(1)), preventDefault: true },
      { key: "Shift-Tab", run: cmd(() => this.#step(-1)), preventDefault: true },
      { key: "Enter", run: cmd(() => this.#vertical(1)), preventDefault: true },
      { key: "Escape", run: cmd(() => this.#exit("after")) },
      { key: "ArrowLeft", run: cmd((v) => this.#horizontal(v, -1)) },
      { key: "ArrowRight", run: cmd((v) => this.#horizontal(v, 1)) },
      { key: "ArrowUp", run: cmd((v) => onEdgeLine(v, false) && this.#vertical(-1)) },
      { key: "ArrowDown", run: cmd((v) => onEdgeLine(v, true) && this.#vertical(1)) },
      { key: "Mod-z", run: () => this.#history(undo), preventDefault: true },
      { key: "Mod-y", run: () => this.#history(redo), preventDefault: true },
      { key: "Mod-Shift-z", run: () => this.#history(redo), preventDefault: true },
      { key: "Mod-f", run: () => openSearchPanel(main), preventDefault: true },
      { key: "Mod-h", run: () => openReplacePanel(main), preventDefault: true },
    ];
    return [
      meta ? documentMeta.init(() => meta) : [],
      editorHooks.of(hooks),
      EditorState.readOnly.of(main.state.readOnly),
      EditorView.darkTheme.of(main.state.facet(EditorView.darkTheme)),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ spellcheck: "false", lang: "ja", "aria-label": "表のセル" }),
      main.state.facet(EditorState.phrases).map((p) => EditorState.phrases.of(p)),
      drawSelection(),
      specialChars(),
      markdownSupport(),
      imeExtension,
      composingKeyObserver,
      cellInputFilter,
      Prec.high(keymap.of(keys)),
      // 改行を入れるキー（Enter・Ctrl+Enter など）は外す（セルに改行は入れない。Enter は上の keys が受ける）
      keymap.of(defaultKeymap.filter((b) => !NEWLINE_KEYS.has(b.key ?? ""))),
      cellTheme,
      // `[[` の補完（9.4。表の外と同じ拡張。9.3.2 の 12）
      hooks.extensions,
    ];
  }

  #onCellTransactions(trs: readonly Transaction[], view: EditorView): void {
    view.update(trs);
    if (this.#cell !== view || this.#editing === null) return;
    if (trs.every((tr) => tr.annotation(fromMain) === true)) return;
    if (view.composing || view.state.field(imeComposing, false) === true) return;
    const ended = trs.some((tr) => compositionEnded(tr));
    if (ended && this.#sanitizeAfterComposition(view)) return;
    const changed = trs.filter((tr) => tr.docChanged && tr.annotation(fromMain) !== true);
    const last = changed[changed.length - 1];
    const userEvent = ended ? "input.type" : (last?.annotation(Transaction.userEvent) ?? "input");
    this.#writeBack(userEvent.startsWith("input.type.compose") ? "input.type" : userEvent);
  }

  /** 変換の終了：変換で入った分の `|`・改行を直す（直したら、その transaction の後で書き戻す） */
  #sanitizeAfterComposition(view: EditorView): boolean {
    const v = this.#editing;
    if (!v) return false;
    const text = view.state.doc.toString();
    const diff = textDiff(v.missing ? "" : this.#main.state.sliceDoc(v.from, v.to), text);
    if (!diff) return false;
    const fix = sanitizeCellText(text, [{ from: diff.from, to: diff.from + diff.insert.length }]);
    if (fix.length === 0) return false;
    view.dispatch({ changes: fix, userEvent: "input.type" });
    return true;
  }

  /** セルのエディタの文書と選択範囲を本体へ書き戻す（変わった所だけ） */
  #writeBack(userEvent: string): void {
    const cell = this.#cell;
    const v = this.#editing;
    if (!cell || !v) return;
    const main = this.#main;
    const text = cell.state.doc.toString();
    const sel = cell.state.selection.main;
    const annotations = [fromCell.of(true), Transaction.userEvent.of(userEvent)];
    if (v.missing) {
      if (text === "") return;
      const node = tableNodeAt(main.state, v.from);
      const row = node ? readGrid(main.state, node).rows[v.row] : undefined;
      if (!row) return;
      const r = fillMissingCell(row, v.col, text);
      this.#synced = text;
      main.dispatch({
        changes: r.change,
        selection: { anchor: r.from + sel.anchor, head: r.from + sel.head },
        effects: updateCellEditing.of({ ...v, from: r.from, to: r.to, missing: false }),
        annotations,
      });
      this.#quietMainCompletion();
      return;
    }
    const current = main.state.sliceDoc(v.from, v.to);
    // セルの文字は変わっていないのに本体のそのセルが変わっていた（変換中にほかから変わり、変換は取り消した）：本体を写す
    if (text === this.#synced && current !== this.#synced) {
      this.#copyFromMain();
      return;
    }
    const diff = textDiff(current, text);
    const selection = { anchor: v.from + sel.anchor, head: v.from + sel.head };
    if (!diff) {
      const m = main.state.selection.main;
      if (m.anchor !== selection.anchor || m.head !== selection.head) main.dispatch({ selection, annotations: fromCell.of(true) });
      return;
    }
    this.#synced = text;
    main.dispatch({ changes: { from: v.from + diff.from, to: v.from + diff.to, insert: diff.insert }, selection, annotations });
    this.#quietMainCompletion();
  }

  /**
   * 書き戻しは本体の履歴で続けて打った文字をまとめるため input.type のまま入れるので、本体の補完も打ったとみなして
   * 動き出す。補完はセルのエディタが受け持つ（9.3.2 の 12）ので、本体の補完は閉じる（一覧が 2 つ出ないように）
   */
  #quietMainCompletion(): void {
    closeCompletion(this.#main);
  }

  /** 本体の文書・選択範囲（セルのエディタ以外からの変化）をセルのエディタへ写す（書き戻さない） */
  #copyFromMain(): void {
    const cell = this.#cell;
    const v = this.#editing;
    if (!cell || !v) return;
    const main = this.#main.state;
    const text = v.missing ? "" : main.sliceDoc(v.from, v.to);
    this.#synced = text;
    const diff = textDiff(cell.state.doc.toString(), text);
    const clamp = (p: number): number => Math.max(0, Math.min(text.length, p - v.from));
    const m = main.selection.main;
    cell.dispatch({
      changes: diff ? { from: diff.from, to: diff.to, insert: diff.insert } : undefined,
      selection: v.missing ? undefined : EditorSelection.range(clamp(m.anchor), clamp(m.head)),
      annotations: fromMain.of(true),
    });
  }

  #onMainFocus = (): void => {
    // 本体にフォーカスが戻った（メニューを Esc で閉じた、検索のパネルを閉じた、など）：選択範囲が編集中のセルの中なら
    // セルのエディタへ移す。本文の押下ならその後で選択範囲がセルの外へ動いて編集が終わるので、次のタスクで確かめる
    if (this.#focusTimer !== null) clearTimeout(this.#focusTimer);
    this.#focusTimer = setTimeout(() => {
      this.#focusTimer = null;
      const cell = this.#cell;
      const v = this.#main.state.field(cellEditing, false) ?? null;
      if (this.#destroyed || !cell || !v || !this.#main.hasFocus || !cell.dom.isConnected) return;
      if (selectionInside(this.#main.state, v)) cell.focus();
    }, 0);
  };

  // ───────────── 移動 ─────────────

  #grid(): TableGrid | null {
    const v = this.#editing;
    if (!v) return null;
    const node = tableNodeAt(this.#main.state, v.from) ?? tableNodeAt(this.#main.state, v.table);
    return node ? readGrid(this.#main.state, node) : null;
  }

  /** Tab・Shift+Tab：次・前のセル。表の端では何もしない */
  #step(dir: 1 | -1): boolean {
    const v = this.#editing;
    const grid = this.#grid();
    if (!v || !grid) return true;
    let row = v.row;
    let col = v.col + dir;
    if (col >= grid.columns) {
      row++;
      col = 0;
    } else if (col < 0) {
      row--;
      col = grid.columns - 1;
    }
    const target = cellAt(grid, row, col);
    if (target) this.start(target, "end");
    return true;
  }

  /** ←・→：セルの端なら隣のセルへ（表の端なら表の直前・直後へ） */
  #horizontal(view: EditorView, dir: 1 | -1): boolean {
    const sel = view.state.selection.main;
    if (!sel.empty || sel.head !== (dir > 0 ? view.state.doc.length : 0)) return false;
    const v = this.#editing;
    const grid = this.#grid();
    if (!v || !grid) return false;
    let row = v.row;
    let col = v.col + dir;
    if (col >= grid.columns) {
      row++;
      col = 0;
    } else if (col < 0) {
      row--;
      col = grid.columns - 1;
    }
    const target = cellAt(grid, row, col);
    if (target) this.start(target, dir > 0 ? "start" : "end");
    else this.#exit(dir > 0 ? "after" : "before");
    return true;
  }

  /** Enter・↑・↓：上下の行の同じ列（表の外へ出たら本体へ戻る） */
  #vertical(dir: 1 | -1): boolean {
    const v = this.#editing;
    const grid = this.#grid();
    if (!v || !grid) return true;
    const target = cellAt(grid, v.row + dir, v.col);
    if (target) this.start(target, "end");
    else this.#exit(dir > 0 ? "after" : "before");
    return true;
  }

  /** 表の直後（次の行の先頭）・直前（前の行の末尾）へ戻る（設計書 9.3.2 の 4） */
  #exit(where: "after" | "before"): boolean {
    const v = this.#editing;
    const grid = this.#grid();
    const main = this.#main;
    if (!v) return true;
    const doc = main.state.doc;
    const tableFrom = grid?.from ?? v.from;
    const tableTo = grid?.to ?? v.to;
    let anchor: number;
    if (where === "after") {
      const last = doc.lineAt(tableTo);
      anchor = last.number < doc.lines ? doc.line(last.number + 1).from : tableTo;
    } else {
      const first = doc.lineAt(tableFrom);
      if (first.number === 1) return true;
      anchor = doc.line(first.number - 1).to;
    }
    main.dispatch({ effects: endCellEditing.of(null), selection: { anchor }, scrollIntoView: true, userEvent: "select" });
    main.focus();
    return true;
  }

  /** Ctrl+Z・Ctrl+Y：本体の履歴（9.3.2 の 7） */
  #history(run: (view: EditorView) => boolean): boolean {
    const cell = this.#cell;
    if (cell && (cell.composing || composingKey.get(cell) === true)) return false;
    run(this.#main);
    // 元に戻した先が表の外なら編集が終わる（#close が本体へフォーカスを移す）
    return true;
  }

  // ───────────── 本体からの入り方・押下・メニュー ─────────────

  /** 表の部品の押下：そのセルの編集を始める */
  press(wrap: HTMLElement, row: number, col: number, x: number, y: number): boolean {
    const main = this.#main;
    if (main.state.readOnly) return false;
    const node = tableNodeIn(main.state, main.posAtDOM(wrap));
    if (!node) return false;
    const grid = readGrid(main.state, node);
    const target = cellAt(grid, row, col) ?? cellAt(grid, 0, 0);
    if (!target) return false;
    this.start(target, { x, y });
    return true;
  }

  /** セルのエディタの変換中の文字があった状態の押下か */
  composingAtPress(event: { readonly timeStamp: number }): boolean {
    const cell = this.#cell;
    return cell !== null && composingAtPress(cell, event);
  }

  /** 右クリックのメニュー（9.3.2 の 11） */
  menuContext(target: Element | null): EditorMenuContext | null {
    const main = this.#main;
    const wrap = target?.closest<HTMLElement>(".cm-lp-table");
    if (!wrap || !main.contentDOM.contains(wrap)) return null;
    const td = target?.closest<HTMLElement>("[data-row]");
    const row = td ? Number(td.dataset.row) : 0;
    const col = td ? Number(td.dataset.col) : 0;
    const editing = td?.classList.contains(EDITING_CELL_CLASS) === true && this.#cell !== null && this.#cell.dom.isConnected;
    let start: number;
    try {
      start = main.posAtDOM(wrap);
    } catch {
      return null;
    }
    const node = tableNodeIn(main.state, start);
    if (!node) return null;
    const grid = readGrid(main.state, node);
    const doc = main.state.doc;
    const readOnly = main.state.readOnly;
    const runOp = (op: TableOp) => (): void => {
      if (main.state.doc !== doc || main.state.readOnly) return;
      const changes = tableOpChanges(grid, op, row, col);
      if (changes) main.dispatch({ changes, userEvent: "input.table", scrollIntoView: false, annotations: tableOpApplied.of({ op, table: grid.from, row, col }) });
      if (this.#cell?.dom.isConnected) this.#cell.focus();
      else main.focus();
    };
    const opItem = (id: TableOp, label: string): MenuEntry => ({
      kind: "item",
      id: `table.${id}`,
      label,
      disabled: readOnly || !canApply(grid, id, row),
      run: runOp(id),
    });
    const items: MenuEntry[] = [
      { kind: "separator" },
      {
        kind: "item",
        id: "table.source",
        label: "表を記法で編集",
        disabled: false,
        run: () => {
          if (main.state.doc !== doc) return;
          const cell = grid.rows[row]?.cells[col];
          const anchor = cell ? cell.from : grid.from;
          main.dispatch({ effects: endCellEditing.of(null), selection: { anchor }, userEvent: "select" });
          main.focus();
        },
      },
      { kind: "separator" },
      opItem("rowAbove", "上に行を挿入"),
      opItem("rowBelow", "下に行を挿入"),
      opItem("colLeft", "左に列を挿入"),
      opItem("colRight", "右に列を挿入"),
      { kind: "separator" },
      opItem("deleteRow", "行を削除"),
      opItem("deleteCol", "列を削除"),
    ];
    return { editView: editing && this.#cell ? this.#cell : undefined, keepSelection: true, items };
  }
}

/** 配置の計算（画面に出ていないと例外になりうる）を試し、例外なら fallback */
function attempt<T>(f: () => T, fallback: T): T {
  try {
    return f();
  } catch {
    return fallback;
  }
}

/** 表の部品の先頭の位置（行の始まり）から、その表のノード */
function tableNodeIn(state: EditorState, start: number): SyntaxNode | null {
  const line = state.doc.lineAt(Math.min(start, state.doc.length));
  let found: SyntaxNode | null = null;
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter: (n) => {
      if (found) return false;
      if (n.name === "Table") {
        found = n.node;
        return false;
      }
      return undefined;
    },
  });
  return found;
}

export const cellEditorPlugin = ViewPlugin.fromClass(CellEditorPlugin);

/** 今のセルのエディタ（無ければ null。テスト用） */
export function activeCellView(view: EditorView): EditorView | null {
  return view.plugin(cellEditorPlugin)?.cellView ?? null;
}

// ───────────── 本体の矢印キーで表に入る（設計書 9.3.2 の 4） ─────────────

/** pos にある、部品で出ている表（無ければ null） */
function formattedTableAt(view: EditorView, pos: number): { from: number; to: number } | null {
  const decorations = view.state.field(blockField, false)?.decorations;
  if (!decorations) return null;
  let found: { from: number; to: number } | null = null;
  decorations.between(pos, pos, (from, to, deco) => {
    const widget: unknown = (deco.spec as { widget?: unknown }).widget;
    if (widget instanceof TableWidget) {
      found = { from, to };
      return false;
    }
    return undefined;
  });
  return found;
}

/** 横の位置 x に重なる列（重なる列が無ければ近いほうの端の列。測れなければ 0） */
function columnAtX(wrap: HTMLElement | null, row: number, x: number | null, columns: number): number {
  if (!wrap || x === null) return 0;
  const cells = [...wrap.querySelectorAll<HTMLElement>(`[data-row="${row}"]`)];
  let best = 0;
  let bestDistance = Infinity;
  cells.forEach((c, i) => {
    const r = c.getBoundingClientRect();
    if (r.width === 0) return;
    const d = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  });
  return Math.min(best, Math.max(0, columns - 1));
}

function enterTable(dir: "up" | "down" | "left" | "right"): Command {
  return (view) => {
    const state = view.state;
    if (state.readOnly || view.composing || state.field(imeComposing, false) === true) return false;
    if ((state.field(cellEditing, false) ?? null) !== null) return false;
    const range = state.selection.main;
    if (!range.empty || state.selection.ranges.length > 1) return false;
    // CodeMirror の動きは部品の表を飛び越すので、動きが今の行を出るとき、すぐ下・上の行が部品の表かを見る
    const line = state.doc.lineAt(range.head);
    let table: { from: number; to: number } | null = null;
    if (dir === "down" || dir === "right") {
      if (line.number === state.doc.lines) return false;
      if (dir === "right" ? range.head !== line.to : view.moveVertically(range, true).head <= line.to) return false;
      const below = formattedTableAt(view, line.to + 1);
      if (below && below.from === line.to + 1) table = below;
    } else {
      if (line.number === 1) return false;
      if (dir === "left" ? range.head !== line.from : view.moveVertically(range, false).head >= line.from) return false;
      const above = formattedTableAt(view, line.from - 1);
      if (above && above.to === line.from - 1) table = above;
    }
    if (!table) return false;
    const node = tableNodeIn(state, table.from);
    if (!node) return false;
    const grid = readGrid(state, node);
    const plugin = view.plugin(cellEditorPlugin);
    if (!plugin || grid.rows.length === 0 || grid.columns === 0) return false;
    const lastRow = grid.rows.length - 1;
    let target: CellEditing | null;
    let placement: Placement = "end";
    if (dir === "right") {
      target = cellAt(grid, 0, 0);
      placement = "start";
    } else if (dir === "left") {
      target = cellAt(grid, lastRow, grid.columns - 1);
    } else {
      const row = dir === "down" ? 0 : lastRow;
      const x = attempt(() => view.coordsAtPos(range.head)?.left ?? null, null);
      const wrap = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-lp-table")].find((w) => {
        try {
          return view.posAtDOM(w) === table.from;
        } catch {
          return false;
        }
      });
      target = cellAt(grid, row, columnAtX(wrap ?? null, row, x, grid.columns));
    }
    if (!target) return false;
    plugin.start(target, placement);
    return true;
  };
}

const enterKeys = Prec.high(
  keymap.of([
    { key: "ArrowDown", run: enterTable("down") },
    { key: "ArrowUp", run: enterTable("up") },
    { key: "ArrowLeft", run: enterTable("left") },
    { key: "ArrowRight", run: enterTable("right") },
  ]),
);

/** 表のセルの中の編集の拡張（decorators/block/index.ts の blockDecorations が入れる） */
export function tableCellEditing(): Extension {
  return [
    cellEditing,
    keepTableFormatted,
    cellEditorPlugin,
    enterKeys,
    tableEditTheme,
    tableCellHooks.of({
      press: (view, at) => view.plugin(cellEditorPlugin)?.press(at.wrap, at.row, at.col, at.x, at.y) ?? false,
      composingAtPress: (view, event) => view.plugin(cellEditorPlugin)?.composingAtPress(event) ?? false,
    }),
    editorMenuContext.of((view, target) => view.plugin(cellEditorPlugin)?.menuContext(target) ?? null),
  ];
}
