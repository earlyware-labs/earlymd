// @vitest-environment jsdom
// NoteNameSync.watch（$effect でキャッシュの変化を見る）のテスト。effect を動かすため画面用（client）にコンパイルする。
import { describe, expect, it, vi } from "vitest";
import type { NoteName } from "../../ipc/generated/contract";
import { IndexCacheStore } from "../../stores/indexCache.svelte";
import { NoteNameSync } from "./noteNames.svelte";

const NAMES: NoteName[] = [{ name: "a", path: "a.md" }];

describe("NoteNameSync.watch", () => {
  it("キャッシュの変化を見て、待ってから取り直す。続けて変わっても 1 回にまとめる", async () => {
    vi.useFakeTimers();
    try {
      const cache = new IndexCacheStore();
      const list = vi.fn(() => Promise.resolve(NAMES));
      const onUpdated = vi.fn();
      const sync = new NoteNameSync({ cache, list, onUpdated });
      const stop = sync.watch(100);
      cache.setStatus("ready");
      await vi.advanceTimersByTimeAsync(50);
      expect(list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(list).toHaveBeenCalledTimes(1);
      expect(onUpdated).toHaveBeenCalledTimes(1);
      // 保存のたびの通知（invalidate）が続いても、まとめて 1 回だけ取る
      for (let i = 0; i < 3; i++) {
        cache.invalidate();
        await vi.advanceTimersByTimeAsync(50);
      }
      await vi.advanceTimersByTimeAsync(150);
      expect(list).toHaveBeenCalledTimes(2);
      stop();
      cache.invalidate();
      await vi.advanceTimersByTimeAsync(500);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
