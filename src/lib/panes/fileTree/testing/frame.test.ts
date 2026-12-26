// @vitest-environment jsdom
//
// TF2：nextFrame（testing/frame.ts）が、既定の予約（frameScheduler：次のフレームか 100 ms の早い方）で当てはめる
// vault-changed の後まで待つこと。
import { afterEach, describe, expect, it } from "vitest";
import type { FileEntry, VaultChange } from "../../../ipc/generated/contract";
import { FileTreeStore } from "../treeState.svelte";
import { nextFrame } from "./frame";

const note = (path: string): FileEntry => ({ path, kind: "note", modified: null, created: null });
const created = (path: string): VaultChange => ({ type: "created", path, kind: "note", origin: "external", modified: null, created: null });

/**
 * フレームを回し続ける（止めるまで毎フレーム rAF を予約し直す）。jsdom は rAF の予約が無くなるとフレームの時計を止め、
 * 次の予約から数え直すので、これが無いと「フレームの途中で届く」形にならない。
 */
function keepFrames(): () => void {
  let stopped = false;
  let handle = 0;
  const loop = () => {
    if (!stopped) handle = requestAnimationFrame(loop);
  };
  handle = requestAnimationFrame(loop);
  return () => {
    stopped = true;
    cancelAnimationFrame(handle);
  };
}

let stopFrames: () => void = () => {};
afterEach(() => {
  stopFrames();
  stopFrames = () => {};
});

function storeWithA(): FileTreeStore {
  const store = new FileTreeStore();
  store.reset([note("a.md")]);
  return store;
}

describe("nextFrame", () => {
  it("フレームが回っている間のどこで変更が届いても、届いた後に待てば既定の予約の当てはめが済んでいる", async () => {
    stopFrames = keepFrames();
    for (let i = 0; i < 20; i++) {
      const store = storeWithA();
      // 回っているフレーム（約 16.7 ms）の中のどこで届くかを散らす
      await new Promise((r) => setTimeout(r, i % 17));
      store.queueChanges([created("b.md")]);
      // 届いた時点ではまだ当てはめていない（rows は、読む前に当てはめない読み出し）
      expect(store.rows.map((r) => r.path)).toEqual(["a.md"]);
      await nextFrame();
      expect(store.rows.map((r) => r.path)).toEqual(["a.md", "b.md"]);
    }
  });

  it("フレームの呼び出しの中で変更が届いても、届いた後に待てば当てはめが済んでいる", async () => {
    stopFrames = keepFrames();
    for (let i = 0; i < 5; i++) {
      const store = storeWithA();
      // rAF の呼び出しの中で届く（当てはめの予約は次のフレームになる）
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => {
          store.queueChanges([created("b.md")]);
          resolve();
        }),
      );
      expect(store.rows.map((r) => r.path)).toEqual(["a.md"]);
      await nextFrame();
      expect(store.rows.map((r) => r.path)).toEqual(["a.md", "b.md"]);
    }
  });

  it("フレームが止まっている（rAF の予約が無い）ときも、届いた後に待てば当てはめが済んでいる", async () => {
    for (let i = 0; i < 5; i++) {
      const store = storeWithA();
      await new Promise((r) => setTimeout(r, i * 3));
      store.queueChanges([created("b.md")]);
      expect(store.rows.map((r) => r.path)).toEqual(["a.md"]);
      await nextFrame();
      expect(store.rows.map((r) => r.path)).toEqual(["a.md", "b.md"]);
    }
  });
});
