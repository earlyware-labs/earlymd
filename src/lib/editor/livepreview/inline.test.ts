import { describe, expect, it } from "vitest";
import { buildInlineDecorations, setSourceMode } from ".";
import { dump, hidden, stateOf } from "../testing/helpers";

const DOC = "# 見出し\n\n本文 **太字** と *斜体* と ~~消~~ と `code` と [リンク](https://example.com)\n\n終わり";
const END = DOC.length;
const all = (len: number) => [{ from: 0, to: len }];

describe("インライン装飾", () => {
  it("カーソルの無い行は記法を隠して整形表示", () => {
    const s = stateOf(DOC, END);
    const set = buildInlineDecorations(s, all(END));
    expect(hidden(set, s)).toEqual(["# ", "**", "**", "*", "*", "~~", "~~", "`", "`", "[", "](https://example.com)"]);
    const classes = dump(set, s).map((d) => d.cls);
    expect(classes).toContain("cm-lp-h cm-lp-h1");
    expect(classes).toContain("cm-lp-strong");
    expect(classes).toContain("cm-lp-em");
    expect(classes).toContain("cm-lp-strike");
    expect(classes).toContain("cm-lp-link");
  });

  it("カーソルのある行は記法を表示し、見た目の class は残す", () => {
    const s = stateOf(DOC, DOC.indexOf("本文"));
    const set = buildInlineDecorations(s, all(END));
    expect(hidden(set, s)).toEqual(["# "]);
    expect(dump(set, s).some((d) => d.cls === "cm-lp-strong")).toBe(true);
  });

  it("見出しの行にカーソルがあっても行の class は付けたまま（行の高さがずれない）", () => {
    const s = stateOf(DOC, 3);
    const set = buildInlineDecorations(s, all(END));
    expect(dump(set, s).some((x) => x.kind === "line" && x.cls === "cm-lp-h cm-lp-h1")).toBe(true);
    expect(hidden(set, s)).not.toContain("# ");
  });

  it("指定した範囲（画面に見えている範囲）の外は計算しない", () => {
    const s = stateOf(DOC, END);
    expect(hidden(buildInlineDecorations(s, [{ from: 0, to: 5 }]), s)).toEqual(["# "]);
  });

  it("崩れた記法・未対応の記法は装飾しない", () => {
    const doc = "**閉じていない と [参照][ref] と [[ウィキ]]\n\n";
    const s = stateOf(doc, doc.length);
    expect(hidden(buildInlineDecorations(s, all(doc.length)), s)).toEqual([]);
  });

  it("ソース表示では装飾をすべて外す", () => {
    const s = stateOf(DOC, END).update({ effects: setSourceMode.of(true) }).state;
    expect(buildInlineDecorations(s, all(END)).size).toBe(0);
  });
});
