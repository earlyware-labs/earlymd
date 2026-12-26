// @vitest-environment jsdom
// EditorView を実際に作って、ViewPlugin（インライン装飾）の変換中の停止と、
// 変換終了の検出（imeWatcher）を確かめる。IME そのものは jsdom で再現できないので、
// CodeMirror が IME 入力に付ける userEvent を持つ transaction で模擬する。
import { ensureSyntaxTree } from "@codemirror/language";
import { Decoration, EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildStats, imeComposing, inlineDecorators } from ".";
import type { InlineDecorator } from ".";
import { createState } from "../testing/helpers";
import { patchLayoutApis, tick } from "../testing/jsdom";

beforeAll(patchLayoutApis);

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

function hiddenTexts(v: EditorView): string[] {
  // 置き換えで隠れた記号は DOM に出てこない
  return [...v.contentDOM.querySelectorAll(".cm-line")].map((l) => l.textContent ?? "");
}

describe("インライン装飾の ViewPlugin と IME", () => {
  it("変換中は装飾を計算し直さず、変換の終了を検出してまとめて更新する", async () => {
    const doc = "**太字**\n\n本文";
    view = new EditorView({ state: createState(doc), parent: document.body });
    ensureSyntaxTree(view.state, doc.length, 5000);
    view.dispatch({ selection: { anchor: doc.length } });
    expect(hiddenTexts(view)[0]).toBe("太字");

    const before = buildStats.inline;
    // 変換中に 1 行目へカーソルを移す（本来なら記法表示に変わる操作）
    view.dispatch({ changes: { from: doc.length, insert: "か" }, userEvent: "input.type.compose.start" });
    expect(view.state.field(imeComposing)).toBe(true);
    // jsdom では view.compositionStarted が false なので、imeWatcher が終了を予約する。
    // 予約が実行される前の同じタスク内の更新では、まだ計算し直さない
    view.dispatch({ selection: { anchor: 1 } });
    expect(buildStats.inline).toBe(before);
    expect(hiddenTexts(view)[0]).toBe("太字");

    await tick();
    // 変換終了 → まとめて更新され、カーソルのある 1 行目は記法表示になる
    expect(view.state.field(imeComposing)).toBe(false);
    expect(buildStats.inline).toBeGreaterThan(before);
    expect(hiddenTexts(view)[0]).toBe("**太字**");
  });

  it("compositionend イベントでも終了を検出する", async () => {
    view = new EditorView({ state: createState("本文"), parent: document.body });
    view.dispatch({ changes: { from: 2, insert: "あ" }, userEvent: "input.type.compose" });
    await tick();
    expect(view.state.field(imeComposing)).toBe(false);
    view.dispatch({ changes: { from: 3, insert: "い" }, userEvent: "input.type.compose" });
    view.contentDOM.dispatchEvent(new Event("compositionend"));
    await tick();
    expect(view.state.field(imeComposing)).toBe(false);
  });
});

describe("compositionstart から最初の compose の変更までの停止（回帰）", () => {
  it("compositionstart の後、compose の変更より前の選択範囲の移動では、インライン・ブロックとも計算し直さない", async () => {
    const doc = "**太字**\n\n| a | b |\n| --- | --- |\n| c | d |\n\n本文";
    view = new EditorView({ state: createState(doc), parent: document.body });
    ensureSyntaxTree(view.state, doc.length, 5000);
    view.dispatch({ selection: { anchor: doc.length } });
    await tick();
    expect(hiddenTexts(view)[0]).toBe("太字");
    expect(view.contentDOM.querySelector(".cm-lp-table")).not.toBeNull();

    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    expect(view.compositionStarted).toBe(true);
    expect(view.state.field(imeComposing)).toBe(true);

    const inline0 = buildStats.inline;
    const block0 = buildStats.block;
    // 最初の compose の変更より前に、選択範囲が 1 行目・表の中へ動く
    view.dispatch({ selection: { anchor: 1 } });
    view.dispatch({ selection: { anchor: doc.indexOf("c |") } });
    await tick();
    expect(buildStats.inline).toBe(inline0);
    expect(buildStats.block).toBe(block0);
    expect(view.state.field(imeComposing)).toBe(true);
    expect(hiddenTexts(view)[0]).toBe("太字");
    expect(view.contentDOM.querySelector(".cm-lp-table")).not.toBeNull();

    // 変換の終了 → まとめて更新（表の中にカーソルがあるので表は記法表示）
    view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await tick();
    expect(view.state.field(imeComposing)).toBe(false);
    expect(buildStats.inline).toBeGreaterThan(inline0);
    expect(buildStats.block).toBeGreaterThan(block0);
    expect(view.contentDOM.querySelector(".cm-lp-table")).toBeNull();
  });
});

describe("ViewPlugin から出せない装飾を返す登録があっても EditorView が動く", () => {
  it("block: true の置き換えを返すインライン装飾は除外される", () => {
    const bad: InlineDecorator = {
      name: "bad",
      nodes: ["Paragraph"],
      decorate: (node) => [Decoration.replace({ block: true }).range(node.from, node.to)],
    };
    expect(() => {
      view = new EditorView({ state: createState("段落", [inlineDecorators.of(bad)]), parent: document.body });
    }).not.toThrow();
    expect(view?.contentDOM.textContent).toContain("段落");
  });
});
