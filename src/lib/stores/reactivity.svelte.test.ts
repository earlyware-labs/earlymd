// @vitest-environment jsdom
// ストアの反応のテスト（契約 docs/contracts/frontend.md 7 章）。
// 画面用（client）にコンパイルしたストアで、メソッドによる書き換えが $derived・$effect
// （コンポーネントが読む値と同じ仕組み）に伝わることを確かめる。
// ファイル名を .svelte.test.ts にすると、テストの中でも $effect などのルーンが使える。
import { afterEach, describe, expect, it } from "vitest";
import { TabsStore } from "./tabs.svelte";
import { DocumentsStore, displayStatus } from "./documents.svelte";
import { IndexCacheStore } from "./indexCache.svelte";

/** $effect の実行を待つ（effect はマイクロタスクでまとめて走る）。 */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** fn を $effect で追いかけ、走るたびの値を記録する。 */
function track<T>(fn: () => T): T[] {
  const seen: T[] = [];
  cleanups.push(
    $effect.root(() => {
      $effect(() => {
        seen.push(fn());
      });
    }),
  );
  return seen;
}

const fingerprint = { modified: "0", size: 0, sha256: "" };
const loaded = (path: string) => ({
  path,
  text: "",
  fingerprint,
  eol: { crlf: 0, lf: 0, loneCr: 0 },
  bom: false,
  readOnly: null,
});

describe("共有ストアの反応（画面用にコンパイルしたもの）", () => {
  it("tabs：開く・前面にする・閉じると、タブの一覧と前面のタブの読み手が追従する", async () => {
    const tabs = new TabsStore();
    const titles = track(() => tabs.tabs.map((t) => t.path).join(","));
    const active = track(() => tabs.activeTab?.path ?? null);
    await settle();
    const a = tabs.open("a.md");
    tabs.open("b.md");
    await settle();
    if (a.docId === null) throw new Error("開けない");
    tabs.activate(a.docId);
    await settle();
    tabs.close(a.docId);
    await settle();
    expect(titles).toEqual(["", "a.md,b.md", "b.md"]);
    expect(active).toEqual([null, "b.md", "a.md", "b.md"]);
  });

  it("documents：編集・保存で画面に出す状態（displayStatus）が追従する", async () => {
    const docs = new DocumentsStore();
    docs.register("d1", loaded("a.md"));
    const status = track(() => {
      const d = docs.get("d1");
      return d ? displayStatus(d) : null;
    });
    await settle();
    docs.markEdited("d1");
    await settle();
    const ticket = docs.beginSave("d1");
    if (!ticket) throw new Error("保存を始められない");
    await settle();
    docs.finishSave(ticket, fingerprint);
    await settle();
    docs.unregister("d1");
    await settle();
    expect(status).toEqual(["saved", "dirty", "saving", "saved", null]);
  });

  it("indexCache：状態と取得済みの結果の読み手が追従し、世代が変わると null に戻る", async () => {
    const cache = new IndexCacheStore();
    const usable = track(() => cache.usable);
    const names = track(() => cache.noteNames?.length ?? null);
    await settle();
    cache.setStatus("ready");
    await settle();
    expect(cache.setNoteNames(cache.generation, [{ name: "a", path: "a.md" }])).toBe(true);
    await settle();
    cache.invalidate();
    await settle();
    expect(usable).toEqual([false, true]);
    expect(names).toEqual([null, 1, null]);
  });
});
