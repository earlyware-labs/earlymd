import { describe, expect, it } from "vitest";
import type { EditorState } from "@codemirror/state";
import { blockField, setSourceMode } from ".";
import { TableWidget } from "../testing/sampleDecorators";
import { dump, stateOf } from "../testing/helpers";

const FENCE = "`".repeat(3);
const TABLE = "| 名前 | 説明 |\n| --- | --- |\n| りんご | 赤い |";
const CODE = `${FENCE}ts\nconst a = 1;\n${FENCE}`;
const DOC = `前の段落\n\n${TABLE}\n\n${CODE}\n\n後の段落`;
const tFrom = DOC.indexOf("| 名前");
const tTo = tFrom + TABLE.length;
const cFrom = DOC.indexOf(`${FENCE}ts`);
const cTo = cFrom + CODE.length;

function tableWidgetAt(s: EditorState, pos: number): TableWidget | undefined {
  const iter = s.field(blockField).decorations.iter(pos);
  while (iter.value) {
    const w = (iter.value.spec as { widget?: unknown }).widget;
    if (w instanceof TableWidget && iter.from === pos) return w;
    iter.next();
  }
  return undefined;
}

describe("ブロック装飾", () => {
  it("カーソルが表の外なら、表全体を表の部品に置き換える", () => {
    const s = stateOf(DOC, 0);
    const w = dump(s.field(blockField).decorations, s).filter((x) => x.kind === "widget" && x.from === tFrom);
    expect(w).toHaveLength(1);
    expect(w[0].to).toBe(tTo);
    const widget = tableWidgetAt(s, tFrom);
    expect(widget?.rows.map((r) => r.map((c) => c.text))).toEqual([
      ["名前", "説明"],
      ["りんご", "赤い"],
    ]);
    // セルの位置は表の先頭からの相対位置で、クリック時のカーソル移動先になる
    const cell = widget?.rows[1][0];
    expect(cell && DOC.slice(tFrom + cell.offset).trimStart().startsWith("りんご")).toBe(true);
  });

  it("カーソルが表の中に入ると、表全体を記法表示", () => {
    const s = stateOf(DOC, DOC.indexOf("りんご"));
    const d = dump(s.field(blockField).decorations, s);
    expect(tableWidgetAt(s, tFrom)).toBeUndefined();
    expect(d.filter((x) => x.cls === "cm-lp-table-src")).toHaveLength(3);
  });

  it("表の端（先頭・末尾）にカーソルがあっても記法表示", () => {
    for (const pos of [tFrom, tTo]) expect(tableWidgetAt(stateOf(DOC, pos), tFrom)).toBeUndefined();
  });

  it("コードブロック：カーソルが無ければ囲みを隠し、行に背景の class を付ける", () => {
    const s = stateOf(DOC, 0);
    const d = dump(s.field(blockField).decorations, s).filter((x) => x.from >= cFrom && x.to <= cTo);
    expect(d.filter((x) => x.kind === "line")).toHaveLength(3);
    expect(d.filter((x) => x.kind === "widget").map((x) => x.text)).toEqual([`${FENCE}ts`]);
    expect(d.filter((x) => x.kind === "hide").map((x) => x.text)).toEqual([FENCE]);
  });

  it("コードブロック：カーソルが入ると囲みを表示（行の class は残す）", () => {
    const s = stateOf(DOC, DOC.indexOf("const"));
    const d = dump(s.field(blockField).decorations, s).filter((x) => x.from >= cFrom && x.to <= cTo);
    expect(d.filter((x) => x.kind === "line")).toHaveLength(3);
    expect(d.filter((x) => x.kind !== "line")).toHaveLength(0);
  });

  it("閉じていないコードブロックは最後の行を隠さない", () => {
    const s = stateOf(`段落\n\n${FENCE}\nコード\n続き`, 0);
    const d = dump(s.field(blockField).decorations, s);
    expect(d.filter((x) => x.kind === "hide")).toHaveLength(0);
    expect(d.filter((x) => x.kind === "widget")).toHaveLength(1);
  });

  it("ソース表示では装飾をすべて外す", () => {
    const s = stateOf(DOC, 0).update({ effects: setSourceMode.of(true) }).state;
    expect(s.field(blockField).decorations.size).toBe(0);
  });

  it("表を変更すると表の部品も変わる（同じ内容なら eq が true で再描画しない）", () => {
    const s = stateOf(DOC, 0);
    const pos = DOC.indexOf("赤い");
    const s2 = s.update({ changes: { from: pos, insert: "とても" } }).state;
    const w1 = tableWidgetAt(s, tFrom);
    const w2 = tableWidgetAt(s2, tFrom);
    expect(w1 && w2).toBeTruthy();
    if (!w1 || !w2) return;
    expect(w2.rows[1][1].text).toBe("とても赤い");
    expect(w1.eq(w2)).toBe(false);
    expect(w1.eq(new TableWidget(w1.rows.map((r) => [...r])))).toBe(true);
  });
});
