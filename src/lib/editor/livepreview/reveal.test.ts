import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { isBlockRevealed, isLineRevealed, selectionLineSpans, touches } from "./reveal";

describe("カーソル位置による記法表示の判定", () => {
  const doc = "1行目\n2行目\n3行目";
  const at = (pos: number) => EditorState.create({ doc, selection: EditorSelection.cursor(pos) });

  it("カーソルのある行は記法表示（行の端も含む）", () => {
    const s = at(4); // 2行目の先頭
    expect(isLineRevealed(s, 4, 7)).toBe(true);
    expect(isLineRevealed(s, 0, 3)).toBe(false);
    expect(isLineRevealed(s, 8, 11)).toBe(false);
  });

  it("選択範囲が複数行にまたがると、触れている行すべてが記法表示", () => {
    const s = EditorState.create({ doc, selection: EditorSelection.single(1, 5) });
    expect(selectionLineSpans(s)).toEqual([{ from: 0, to: 7 }]);
    expect(isLineRevealed(s, 0, 1)).toBe(true);
    expect(isLineRevealed(s, 6, 7)).toBe(true);
    expect(isLineRevealed(s, 8, 11)).toBe(false);
  });

  it("ブロックはカーソルが範囲内（端を含む）のときだけ記法表示", () => {
    expect(isBlockRevealed(at(4), 4, 7)).toBe(true);
    expect(isBlockRevealed(at(7), 4, 7)).toBe(true);
    expect(isBlockRevealed(at(8), 4, 7)).toBe(false);
    expect(touches([], 0, 10)).toBe(false);
  });
});
