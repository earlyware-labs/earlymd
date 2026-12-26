import { describe, expect, it } from "vitest";
import { Decoration, WidgetType } from "@codemirror/view";
import { buildInlineDecorations, isAllowedInPlugin, revealedBlockSpans } from ".";
import { hidden, stateOf } from "../testing/helpers";

const TABLE = "| 名前 | 説明 |\n| --- | --- |\n| りんご | **赤い** 果物 |";
const DOC = `**外の太字**\n\n${TABLE}\n\n後`;
const tFrom = DOC.indexOf("| 名前");
const all = [{ from: 0, to: DOC.length }];

describe("ブロックの記法表示範囲とインライン装飾", () => {
  it("表の中（別の行）にカーソルがあると、表のすべての行でインライン記号を隠さない", () => {
    const s = stateOf(DOC, DOC.indexOf("説明")); // 見出し行にカーソル。太字は 3 行目
    expect(revealedBlockSpans(s)).toEqual([{ from: tFrom, to: tFrom + TABLE.length }]);
    // 表の外の太字は隠れたまま、表の中の太字の ** は表示
    expect(hidden(buildInlineDecorations(s, all), s)).toEqual(["**", "**"]);
    const outside = buildInlineDecorations(s, [{ from: 0, to: 8 }]);
    expect(hidden(outside, s)).toEqual(["**", "**"]);
    const inside = buildInlineDecorations(s, [{ from: tFrom, to: tFrom + TABLE.length }]);
    expect(hidden(inside, s)).toEqual([]);
  });

  it("表の外にカーソルがあれば記法表示範囲は空", () => {
    const s = stateOf(DOC, DOC.length);
    expect(revealedBlockSpans(s)).toEqual([]);
  });
});

class Dummy extends WidgetType {
  toDOM(): HTMLElement {
    throw new Error("not used");
  }
}

describe("ViewPlugin から出せない装飾の除外", () => {
  const s = stateOf("1行目\n2行目");
  it("同じ行の中でも block: true の置き換え・部品は除外する", () => {
    expect(isAllowedInPlugin(s, Decoration.replace({ block: true }).range(0, 3))).toBe(false);
    expect(isAllowedInPlugin(s, Decoration.widget({ widget: new Dummy(), block: true }).range(0))).toBe(false);
  });
  it("改行をまたぐ置き換えは除外する", () => {
    expect(isAllowedInPlugin(s, Decoration.replace({}).range(1, 5))).toBe(false);
  });
  it("行の中の置き換え・文字や行の装飾は通す", () => {
    expect(isAllowedInPlugin(s, Decoration.replace({}).range(0, 2))).toBe(true);
    expect(isAllowedInPlugin(s, Decoration.mark({ class: "x" }).range(0, 7))).toBe(true);
    expect(isAllowedInPlugin(s, Decoration.line({ class: "x" }).range(4))).toBe(true);
  });
});
