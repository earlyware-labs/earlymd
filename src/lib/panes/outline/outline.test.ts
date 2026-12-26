// @vitest-environment jsdom
//
// アウトラインのペイン（E5。U-03、契約 frontend.md 3.2・3.3）。エディタ（スタブ）の getOutline を前面のノートについて取り、
// outline・shown の通知と前面のタブの変化で取り直し、クリックで見出しへ移動し、カーソルのある見出しを示すことを確かめる。
// 構文木から作ること・フロントマターを含めないことは本物のエディタ（D1）のテスト（codemirror.test.ts）が確かめている。
import { describe, expect, it } from "vitest";
import { flushSync } from "svelte";
import { paneFixture } from "../testing/paneFixture";
import { OutlineState } from "./outlineState.svelte";

const FILES = {
  "a.md": "# 第1章\n本文\n## 節 1.1\n本文\n```\n# コードの中\n```\n### 項\n# 第2章\n",
  "b.md": "見出しなし\n",
};

async function setup() {
  const f = await paneFixture(FILES);
  const state = new OutlineState({ editor: () => f.editor, activeDocId: () => f.ctx.tabs.activeDocId });
  const stop = state.watch();
  return { f, state, stop };
}

describe("OutlineState", () => {
  it("ノートを開いていなければ no-note。開くと見出しの一覧", async () => {
    const { f, state, stop } = await setup();
    try {
      expect(state.view.kind).toBe("no-note");
      await f.open("a.md");
      flushSync();
      const v = state.view;
      if (v.kind !== "ready") throw new Error(v.kind);
      expect(v.items.map((i) => [i.level, i.text, i.line])).toEqual([
        [1, "第1章", 1],
        [2, "節 1.1", 3],
        [3, "項", 8],
        [1, "第2章", 9],
      ]);
    } finally {
      stop();
    }
  });

  it("編集（outline の通知）とタブの切り替え（shown）で取り直す", async () => {
    const { f, state, stop } = await setup();
    try {
      const a = await f.open("a.md");
      if (a === null) throw new Error("開けません");
      f.editor.simulateInput(a, [{ from: 0, to: 0, insert: "## 追加\n" }]);
      const v = state.view;
      if (v.kind !== "ready") throw new Error(v.kind);
      expect(v.items[0]).toMatchObject({ level: 2, text: "追加", line: 1 });
      await f.open("b.md");
      flushSync();
      const v2 = state.view;
      if (v2.kind !== "ready") throw new Error(v2.kind);
      expect(v2.items).toEqual([]);
    } finally {
      stop();
    }
  });

  it("クリックで見出しへ移動し、カーソルのある見出しを示す", async () => {
    const { f, state, stop } = await setup();
    try {
      const a = await f.open("a.md");
      flushSync();
      const v = state.view;
      if (v.kind !== "ready" || a === null) throw new Error(v.kind);
      expect(state.reveal(v.items[2])).toBe(true);
      expect(f.editor.revealLog.at(-1)).toEqual({ docId: a, target: { from: v.items[2].from } });
      expect(f.editor.getCursor()?.line).toBe(8);
      expect(state.currentIndex).toBe(2);
      f.editor.reveal(a, { line: 4 });
      expect(state.currentIndex).toBe(1);
    } finally {
      stop();
    }
  });

  it("止めた後は通知を受けない", async () => {
    const { f, state, stop } = await setup();
    stop();
    await f.open("a.md");
    flushSync();
    expect(state.view.kind).toBe("loading");
  });
});
