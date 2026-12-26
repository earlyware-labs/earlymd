// カーソル位置による記法表示の判定（設計書 9.1）。純粋関数のみ。
import type { EditorState } from "@codemirror/state";
import { blockRevealGuards } from "./registry";

export interface Span {
  readonly from: number;
  readonly to: number;
}

/** 選択範囲それぞれを、それが触れている行全体に広げたもの */
export function selectionLineSpans(state: EditorState): Span[] {
  return state.selection.ranges.map((r) => ({
    from: state.doc.lineAt(r.from).from,
    to: state.doc.lineAt(r.to).to,
  }));
}

/** [from, to] と spans のどれかが重なるか（端点を含む） */
export function touches(spans: readonly Span[], from: number, to: number): boolean {
  return spans.some((s) => s.from <= to && s.to >= from);
}

/** インライン装飾用：ノードのある行にカーソル・選択範囲があるか */
export function isLineRevealed(state: EditorState, from: number, to: number): boolean {
  return touches(selectionLineSpans(state), from, to);
}

/**
 * ブロック装飾用：ブロックの範囲にカーソル・選択範囲が触れているか。記法表示にしない口（blockRevealGuards）が
 * true を返すブロックは、触れていても false（TE1、設計書 9.3.2 の 2）。
 */
export function isBlockRevealed(state: EditorState, from: number, to: number): boolean {
  if (!touches(state.selection.ranges, from, to)) return false;
  return !state.facet(blockRevealGuards).some((guard) => guard(state, from, to));
}
