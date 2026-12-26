// @vitest-environment jsdom
//
// バックリンクのペイン（E5。L-05、契約 ipc.md の get_backlinks・frontend.md 2.4）。前面のノートのバックリンクの取得と
// キャッシュ、前面のノートの切り替え・名前変更・generation での取り直し、古い応答を捨てること、クリックでの移動をモックで確かめる。
import { describe, expect, it } from "vitest";
import type { LinkSource, VaultPath } from "../../ipc/generated/contract";
import { deferred, describeError, flush, paneFixture, type PaneFixture } from "../testing/paneFixture";
import { BacklinksState } from "./backlinksState.svelte";

function makeState(
  f: PaneFixture,
  getBacklinks?: (path: VaultPath) => Promise<LinkSource[]>,
): { state: BacklinksState; calls: VaultPath[] } {
  const calls: VaultPath[] = [];
  const state = new BacklinksState({
    cache: f.cache,
    getBacklinks: (path) => {
      calls.push(path);
      return getBacklinks ? getBacklinks(path) : f.mock.invoke("get_backlinks", { path });
    },
    activePath: () => f.ctx.tabs.activeTab?.path ?? null,
    openNote: f.open,
    activeDocId: () => f.ctx.tabs.activeDocId,
    getText: (docId) => f.editor.getText(docId),
    reveal: (docId, target) => {
      f.editor.reveal(docId, target);
    },
    describeError,
  });
  return { state, calls };
}

const FILES = {
  "a.md": "# A\n\n[[b]] へ\n",
  "仕事/c.md": "前置き\r\n\r\n[[B]] と [[b|別名]]\r\n",
  "b.md": "# B\n",
  "d.md": "リンクなし\n",
};

describe("BacklinksState", () => {
  it("ノートを開いていなければ no-note、索引の作成中は unavailable", async () => {
    const f = await paneFixture(FILES, false);
    const { state } = makeState(f);
    expect(state.view.kind).toBe("no-note");
    await f.open("b.md");
    expect(state.view.kind).toBe("unavailable");
  });

  it("前面のノートのバックリンクを取り、キャッシュに入れる（リンク元と行）", async () => {
    const f = await paneFixture(FILES);
    const { state } = makeState(f);
    const stop = state.watch(0);
    try {
      await f.open("b.md");
      expect(state.view.kind).toBe("loading");
      await flush();
      const v = state.view;
      if (v.kind !== "ready") throw new Error(v.kind);
      expect(v.sources.map((s) => [s.path, s.links.map((l) => l.line)])).toEqual([
        ["a.md", [3]],
        ["仕事/c.md", [3, 3]],
      ]);
      expect(f.cache.backlinksOf("b.md")).toBe(v.sources);
    } finally {
      stop();
    }
  });

  it("前面のノートを切り替えると取り直し、取得中に切り替わった応答は入れない", async () => {
    const f = await paneFixture(FILES);
    const slow = deferred<LinkSource[]>();
    const { state, calls } = makeState(f, (path) =>
      path === "b.md" ? slow.promise : f.mock.invoke("get_backlinks", { path }),
    );
    await f.open("b.md");
    const p = state.sync();
    await f.open("d.md");
    slow.resolve([{ path: "古い.md", links: [] }]);
    await p;
    expect(f.cache.backlinksOf("b.md")).toBeNull();
    await state.sync();
    const v = state.view;
    if (v.kind !== "ready") throw new Error(v.kind);
    expect(v.path).toBe("d.md");
    expect(v.sources).toEqual([]);
    expect(calls).toEqual(["b.md", "d.md"]);
  });

  it("vault-changed（generation）で取り直す", async () => {
    const f = await paneFixture(FILES);
    const { state, calls } = makeState(f);
    const stop = state.watch(0);
    try {
      await f.open("d.md");
      await flush();
      expect(state.view.kind === "ready" && state.view.sources.length).toBe(0);
      f.mock.externalWrite("b.md", "[[d]]\n");
      f.cache.invalidate();
      await flush();
      expect(calls).toEqual(["d.md", "d.md"]);
      const v = state.view;
      if (v.kind !== "ready") throw new Error(v.kind);
      expect(v.sources.map((s) => s.path)).toEqual(["b.md"]);
    } finally {
      stop();
    }
  });

  it("リンクの行をクリックすると、リンク元を開いてその行へ移動する（CRLF でも行番号どおり）", async () => {
    const f = await paneFixture(FILES);
    const { state } = makeState(f);
    await f.open("b.md");
    await state.sync();
    const v = state.view;
    if (v.kind !== "ready") throw new Error(v.kind);
    const c = v.sources.find((s) => s.path === "仕事/c.md");
    if (!c) throw new Error("リンク元がありません");
    expect(await state.openLink(c.path, c.links[0])).toBe(true);
    expect(f.ctx.tabs.activeTab?.path).toBe("仕事/c.md");
    expect(f.editor.getCursor()?.line).toBe(3);
    expect(await state.openSource("a.md")).toBe(true);
    expect(f.ctx.tabs.activeTab?.path).toBe("a.md");
  });

  it("エラーは文言を出す", async () => {
    const f = await paneFixture(FILES);
    f.mock.failNext("get_backlinks", { kind: "io", path: null, message: "x" });
    const { state } = makeState(f);
    await f.open("b.md");
    await state.sync();
    expect(state.view.kind).toBe("error");
  });
});
