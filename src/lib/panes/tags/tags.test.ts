// @vitest-environment jsdom
//
// タグペイン（E4。設計書 11.6、S-04・S-05、契約 ipc.md の get_tags・frontend.md 2.4）。
// 木の組み立て（階層・件数・大文字小文字・並び）と、状態（取得とキャッシュ、選んだタグのノート、
// 索引の作成中、generation での取り直し、Vault の切り替え）をモックで確かめる。
import { describe, expect, it } from "vitest";
import type { TagEntry } from "../../ipc/generated/contract";
import { deferred, describeError, flush, paneFixture, type PaneFixture } from "../testing/paneFixture";
import { TagsState } from "./tagsState.svelte";
import { buildTagTree, findTag, tagKey, visibleTagRows } from "./tagTree";

describe("buildTagTree", () => {
  const entries: TagEntry[] = [
    { tag: "Work", count: 3, notes: ["a.md", "b.md", "c.md"] },
    { tag: "Work/Meeting", count: 2, notes: ["b.md", "c.md"] },
    { tag: "Work/Meeting/週次", count: 1, notes: ["c.md"] },
    { tag: "見本", count: 1, notes: ["a.md"] },
    { tag: "Alpha", count: 1, notes: ["d.md"] },
  ];

  it("階層タグを親の下に置き、件数と notes は Rust の値をそのまま使う", () => {
    const tree = buildTagTree(entries);
    expect(tree.map((n) => n.tag)).toEqual(["Alpha", "Work", "見本"]);
    const work = tree[1];
    expect(work.count).toBe(3);
    expect(work.children.map((c) => [c.name, c.tag, c.count])).toEqual([["Meeting", "Work/Meeting", 2]]);
    expect(work.children[0].children[0].name).toBe("週次");
    expect(work.children[0].children[0].key).toBe("work/meeting/週次");
  });

  it("キーは大文字・小文字を区別しない", () => {
    const tree = buildTagTree(entries);
    expect(findTag(tree, tagKey("WORK/meeting"))?.tag).toBe("Work/Meeting");
    expect(findTag(tree, "無い")).toBeNull();
  });

  it("親が欠けていたら子のノートを合わせて補う", () => {
    const tree = buildTagTree([
      { tag: "p/x", count: 2, notes: ["a.md", "b.md"] },
      { tag: "p/y", count: 2, notes: ["B.md", "c.md"] },
    ]);
    expect(tree).toHaveLength(1);
    expect(tree[0].tag).toBe("p");
    expect(tree[0].notes).toEqual(["a.md", "B.md", "c.md"]);
    expect(tree[0].count).toBe(3);
  });

  it("開いた階層の子だけを行にする", () => {
    const tree = buildTagTree(entries);
    expect(visibleTagRows(tree, new Set()).map((r) => r.node.tag)).toEqual(["Alpha", "Work", "見本"]);
    const rows = visibleTagRows(tree, new Set(["work", "work/meeting"]));
    expect(rows.map((r) => [r.node.tag, r.depth])).toEqual([
      ["Alpha", 0],
      ["Work", 0],
      ["Work/Meeting", 1],
      ["Work/Meeting/週次", 2],
      ["見本", 0],
    ]);
  });
});

function makeState(f: PaneFixture, getTags?: () => Promise<TagEntry[]>): { state: TagsState; opened: string[]; calls: () => number } {
  const opened: string[] = [];
  let n = 0;
  const state = new TagsState({
    cache: f.cache,
    getTags: () => {
      n++;
      return getTags ? getTags() : f.mock.invoke("get_tags", null);
    },
    openNote: (path) => {
      opened.push(path);
      return f.open(path);
    },
    describeError,
  });
  return { state, opened, calls: () => n };
}

const FILES = {
  "a.md": "#Work と #見本\n",
  "b.md": "#work/Meeting\n",
  "仕事/c.md": "#WORK/meeting と #work\n",
  "d.md": "タグなし\n",
};

describe("TagsState", () => {
  it("索引の作成中は unavailable。使えるようになったら取り、キャッシュに入れる", async () => {
    const f = await paneFixture(FILES, false);
    const { state, calls } = makeState(f);
    const stop = state.watch(0);
    try {
      await flush();
      expect(state.view.kind).toBe("unavailable");
      expect(calls()).toBe(0);
      f.mock.completeIndexing();
      f.cache.setStatus("ready");
      expect(state.view.kind).toBe("loading");
      await flush();
      const v = state.view;
      if (v.kind !== "ready") throw new Error(v.kind);
      expect(f.cache.tags).not.toBeNull();
      // 件数はノートの数（同じノートの重複は 1 件）、大文字・小文字を区別しない
      expect(v.tree.map((n) => [n.tag, n.count])).toEqual([
        ["Work", 3],
        ["見本", 1],
      ]);
      expect(v.tree[0].children.map((n) => [n.tag, n.count])).toEqual([["Work/Meeting", 2]]);
    } finally {
      stop();
    }
  });

  it("タグを選ぶと、そのタグ（子孫を含む）を持つノートの一覧。クリックで開く", async () => {
    const f = await paneFixture(FILES);
    const { state, opened } = makeState(f);
    await state.sync();
    state.select(tagKey("work"));
    expect(state.selected?.notes).toEqual(["a.md", "b.md", "仕事/c.md"]);
    state.select(tagKey("Work/Meeting"));
    expect(state.selected?.notes).toEqual(["b.md", "仕事/c.md"]);
    state.openNote("仕事/c.md");
    await flush();
    expect(opened).toEqual(["仕事/c.md"]);
    expect(f.ctx.tabs.activeTab?.path).toBe("仕事/c.md");
  });

  it("開閉は行に表れる", async () => {
    const f = await paneFixture(FILES);
    const { state } = makeState(f);
    await state.sync();
    expect(state.rows.map((r) => r.node.tag)).toEqual(["Work", "見本"]);
    state.toggle("work");
    expect(state.rows.map((r) => r.node.tag)).toEqual(["Work", "Work/Meeting", "見本"]);
    state.setExpanded("work", false);
    expect(state.rows).toHaveLength(2);
  });

  it("vault-changed（generation）で取り直し、選んだタグはキーで保つ。無くなったら選んでいない", async () => {
    const f = await paneFixture(FILES);
    const { state, calls } = makeState(f);
    const stop = state.watch(0);
    try {
      await flush();
      state.select(tagKey("見本"));
      expect(state.selected?.count).toBe(1);
      f.mock.externalWrite("d.md", "#見本 を足した\n");
      f.cache.invalidate();
      await flush();
      expect(calls()).toBe(2);
      expect(state.selected?.notes).toEqual(["a.md", "d.md"]);
      f.mock.externalWrite("a.md", "#Work だけ\n");
      f.mock.externalWrite("d.md", "なし\n");
      f.cache.invalidate();
      await flush();
      expect(state.selected).toBeNull();
    } finally {
      stop();
    }
  });

  it("取得中に generation が変わったら、その結果は入れずに取り直す", async () => {
    const f = await paneFixture(FILES);
    const first = deferred<TagEntry[]>();
    let n = 0;
    const { state } = makeState(f, () => (n++ === 0 ? first.promise : f.mock.invoke("get_tags", null)));
    const p = state.sync();
    f.cache.invalidate();
    first.resolve([{ tag: "古い", count: 1, notes: ["x.md"] }]);
    await p;
    expect(f.cache.tags).toBeNull();
    await state.sync();
    expect(f.cache.tags?.map((t) => t.tag)).toEqual(["Work", "Work/Meeting", "見本"]);
  });

  it("Vault を開き直したら選択と開いた階層を消す", async () => {
    const f = await paneFixture(FILES);
    const { state } = makeState(f);
    const stop = state.watch(0);
    try {
      await flush();
      state.select("work");
      state.toggle("work");
      f.cache.setStatus("building");
      await flush();
      f.cache.setStatus("ready");
      await flush();
      expect(state.selected).toBeNull();
      expect(state.expanded.size).toBe(0);
    } finally {
      stop();
    }
  });

  it("エラーは文言を出す（indexNotReady は出さない）", async () => {
    const f = await paneFixture(FILES);
    f.mock.failNext("get_tags", { kind: "io", path: null, message: "x" });
    const { state } = makeState(f);
    await state.sync();
    expect(state.view.kind).toBe("error");
    const g = await paneFixture(FILES, false);
    g.cache.setStatus("ready");
    const { state: s2 } = makeState(g);
    await s2.sync();
    expect(s2.view.kind).toBe("loading");
  });
});
