// 表の行・列とセルの範囲、無いセルへの入力、行・列の操作（TE1、設計書 9.3.2 の 2・9・10）。
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { markdownSupport } from "../setup";
import { canApply, fillMissingCell, locateCell, readGrid, tableNodeAt, tableOpChanges } from "./tableGrid";
import type { TableGrid, TableOp } from "./tableGrid";

const B = String.fromCharCode(92);

function stateOf(doc: string): EditorState {
  const state = EditorState.create({ doc, extensions: markdownSupport() });
  if (!ensureSyntaxTree(state, doc.length, 5000)) throw new Error("構文解析が終わらない");
  return state;
}

function gridOf(doc: string, at?: number): { state: EditorState; grid: TableGrid } {
  const state = stateOf(doc);
  const node = tableNodeAt(state, at ?? doc.indexOf("|"));
  if (!node) throw new Error("表が無い");
  return { state, grid: readGrid(state, node) };
}

/** 各行のセルの文字列 */
function texts(state: EditorState, grid: TableGrid): string[][] {
  return grid.rows.map((r) => r.cells.map((c) => state.doc.sliceString(c.from, c.to)));
}

function apply(doc: string, op: TableOp, row: number, col: number): string {
  const { state, grid } = gridOf(doc);
  const changes = tableOpChanges(grid, op, row, col);
  if (changes === null) throw new Error("できない操作");
  return state.update({ changes }).state.doc.toString();
}

describe("readGrid（区切りから列を求める）", () => {
  it("空のセルも列として数える（TE1 の前は後ろのセルが左の列に詰まった）", () => {
    const { state, grid } = gridOf(`| a | b | c |\n| --- | :-: | --- |\n| x |  | z${B}|q |\n`);
    expect(grid.columns).toBe(3);
    expect(texts(state, grid)).toEqual([
      ["a", "b", "c"],
      ["x", "", `z${B}|q`],
    ]);
    // 空のセルは左の | の後ろの空白の後ろの 1 点
    const empty = grid.rows[1].cells[1];
    expect(empty.from).toBe(empty.to);
    expect(state.doc.sliceString(empty.from - 2, empty.from)).toBe("| ");
    expect(empty.node).toBeNull();
    expect(grid.rows[1].cells[2].node?.name).toBe("TableCell");
  });

  it("先頭・末尾の | が無い行、見出しより列の少ない行", () => {
    const { state, grid } = gridOf("a | b | c\n--|--|--\n1 | 2\n| only\n");
    expect(texts(state, grid)).toEqual([["a", "b", "c"], ["1", "2"], ["only"]]);
    expect(grid.rows[0].trailingPipe).toBe(false);
    expect(grid.delimiter?.spans.length).toBe(3);
  });

  it("引用の中の表は前置き（`> `）を持つ", () => {
    const doc = "前\n\n> | q | r |\n> |---|---|\n> | 1 | 2 |\n";
    const { state, grid } = gridOf(doc, doc.indexOf("q"));
    expect(texts(state, grid)).toEqual([
      ["q", "r"],
      ["1", "2"],
    ]);
    expect(grid.rows[1].prefix).toBe("> ");
    expect(grid.delimiter?.prefix).toBe("> ");
  });

  it("locateCell：両側の | の間に収まる位置の行・列。はみ出せば null", () => {
    const doc = "| a | bb |\n| - | - |\n| x | y |\n";
    const { grid } = gridOf(doc);
    const y = doc.indexOf("y");
    expect(locateCell(grid, y, y + 1)).toEqual({ row: 1, col: 1 });
    // セルの範囲の前に空白が入っても同じセル
    expect(locateCell(grid, y - 1, y + 1)).toEqual({ row: 1, col: 1 });
    expect(locateCell(grid, doc.indexOf("x"), y)).toBeNull();
  });
});

describe("無いセルへの入力（9.3.2 の 9）", () => {
  it("末尾の | が無い行の 3 列目：`| a` → `| a |  | x |`", () => {
    const doc = "| h1 | h2 | h3 |\n| - | - | - |\n| a\n";
    const { state, grid } = gridOf(doc);
    const r = fillMissingCell(grid.rows[1], 2, "x");
    const next = state.update({ changes: r.change }).state;
    expect(next.doc.toString()).toBe("| h1 | h2 | h3 |\n| - | - | - |\n| a |  | x |\n");
    expect(next.doc.sliceString(r.from, r.to)).toBe("x");
    // 入れた後はそのセルが 3 列目になる
    const after = readGrid(next, tableNodeAt(next, 0) ?? (() => { throw new Error("表が無い"); })());
    expect(locateCell(after, r.from, r.to)).toEqual({ row: 1, col: 2 });
  });

  it("末尾に | がある行の 2 列目：`| a |` → `| a | x |`", () => {
    const doc = "| h1 | h2 |\n| - | - |\n| a |\n";
    const { state, grid } = gridOf(doc);
    const r = fillMissingCell(grid.rows[1], 1, "x");
    expect(state.update({ changes: r.change }).state.doc.toString()).toBe("| h1 | h2 |\n| - | - |\n| a | x |\n");
  });
});

describe("行・列の操作（9.3.2 の 10）", () => {
  const doc = "| a | b |\n| :-: | --: |\n| 1 | 2 |\n| 3 | 4 |\n";

  it("上に行を挿入・下に行を挿入（見出しの下は区切りの行の後）", () => {
    expect(apply(doc, "rowAbove", 2, 0)).toBe("| a | b |\n| :-: | --: |\n| 1 | 2 |\n|   |   |\n| 3 | 4 |\n");
    expect(apply(doc, "rowBelow", 0, 0)).toBe("| a | b |\n| :-: | --: |\n|   |   |\n| 1 | 2 |\n| 3 | 4 |\n");
    expect(apply(doc, "rowBelow", 2, 1)).toBe("| a | b |\n| :-: | --: |\n| 1 | 2 |\n| 3 | 4 |\n|   |   |\n");
  });

  it("行を削除（最後の行・途中の行）。見出しは消せず、見出しの上には入れられない", () => {
    expect(apply(doc, "deleteRow", 1, 0)).toBe("| a | b |\n| :-: | --: |\n| 3 | 4 |\n");
    expect(apply(doc, "deleteRow", 2, 0)).toBe("| a | b |\n| :-: | --: |\n| 1 | 2 |\n");
    const { grid } = gridOf(doc);
    expect(canApply(grid, "deleteRow", 0)).toBe(false);
    expect(canApply(grid, "rowAbove", 0)).toBe(false);
    expect(tableOpChanges(grid, "deleteRow", 0, 0)).toBeNull();
  });

  it("左・右に列を挿入（区切りの行は配置なしの ---）", () => {
    expect(apply(doc, "colLeft", 1, 0)).toBe("|   | a | b |\n| --- | :-: | --: |\n|   | 1 | 2 |\n|   | 3 | 4 |\n");
    expect(apply(doc, "colRight", 1, 0)).toBe("| a |   | b |\n| :-: | --- | --: |\n| 1 |   | 2 |\n| 3 |   | 4 |\n");
    expect(apply(doc, "colRight", 1, 1)).toBe("| a | b |   |\n| :-: | --: | --- |\n| 1 | 2 |   |\n| 3 | 4 |   |\n");
  });

  it("列を削除すると区切りの行の配置も消える。列が 1 つなら消せない", () => {
    expect(apply(doc, "deleteCol", 0, 0)).toBe("| b |\n| --: |\n| 2 |\n| 4 |\n");
    expect(apply(doc, "deleteCol", 0, 1)).toBe("| a |\n| :-: |\n| 1 |\n| 3 |\n");
    const { grid } = gridOf("| a |\n| - |\n| 1 |\n");
    expect(canApply(grid, "deleteCol", 0)).toBe(false);
  });

  it("列の少ない行・先頭と末尾の | が無い行も崩さない", () => {
    const d = "a | b | c\n--|--|--\n1\n";
    expect(apply(d, "colRight", 0, 2)).toBe("a | b | c |   |\n--|--|-- | --- |\n1\n");
    expect(apply(d, "colLeft", 0, 0)).toBe("   | a | b | c\n --- | --|--|--\n   | 1\n");
    expect(apply(d, "deleteCol", 0, 2)).toBe("a | b \n--|--\n1\n");
    expect(apply(d, "deleteCol", 0, 0)).toBe(" b | c\n--|--\n|\n");
  });

  it("引用の中の表に行を入れると、前置き（`> `）を付ける", () => {
    const d = "> | q | r |\n> |---|---|\n> | 1 | 2 |\n";
    expect(apply(d, "rowBelow", 1, 0)).toBe("> | q | r |\n> |---|---|\n> | 1 | 2 |\n> |   |   |\n");
    expect(apply(d, "rowAbove", 1, 0)).toBe("> | q | r |\n> |---|---|\n> |   |   |\n> | 1 | 2 |\n");
  });
});
