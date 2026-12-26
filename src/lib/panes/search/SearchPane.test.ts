// @vitest-environment jsdom
//
// 検索ペインの描画（F1。Q4 の 4 章の 2：一致行の多い結果の描画が重い）。
// 1 件のノートに出す一致行は最初の数行までにし、「ほか N 行を表示」で展開できること、件数の表示は隠した行も含めた
// 数のままであること、該当行への移動は畳んだ状態・展開した状態のどちらでも動くことを確かめる。
import { afterEach, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { SearchLineMatch, SearchResult } from "../../ipc/generated/contract";
import { collectUnsavedTexts } from "../../stores/unsaved";
import { describeError, flush, paneFixture, type PaneFixture } from "../testing/paneFixture";
import SearchPane from "./SearchPane.svelte";
import { MATCH_PREVIEW_LINES, previewMatches } from "./matchPreview";
import { SearchState, type SearchDeps } from "./searchState.svelte";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.replaceChildren();
});

function makeState(f: PaneFixture, search?: SearchDeps["search"]): SearchState {
  return new SearchState({
    cache: f.cache,
    search: search ?? ((args) => f.mock.invoke("search", args)),
    unsaved: () => collectUnsavedTexts(f.ctx.documents, f.editor),
    openNote: f.open,
    activeDocId: () => f.ctx.tabs.activeDocId,
    getText: (docId) => f.editor.getText(docId),
    reveal: (docId, target) => {
      f.editor.reveal(docId, target);
    },
    describeError,
  });
}

function render(state: SearchState): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const pane = mount(SearchPane, { target: host, props: { search: state } });
  cleanups.push(() => void unmount(pane));
  flushSync();
  return host;
}

async function runQuery(state: SearchState, query: string): Promise<void> {
  state.setQuery(query, 0);
  await state.run();
  flushSync();
}

function noteEl(host: HTMLElement, path: string): HTMLElement {
  const el = [...host.querySelectorAll<HTMLElement>("li.note")].find((li) => li.dataset.path === path);
  if (!el) throw new Error(`結果に ${path} がありません`);
  return el;
}

const shownLines = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("button.match")].map((b) => Number(b.dataset.line));
const moreButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>("button.more");

/** 「会議」を含む行が n 行あるノート（各行の間に関係のない行を挟む） */
function manyLines(n: number): string {
  const lines = ["# 先頭"];
  for (let i = 1; i <= n; i++) lines.push(`会議 ${i} 回目`, "関係のない行");
  return lines.join("\n") + "\n";
}

describe("previewMatches", () => {
  it("上限を超えると最初の数行だけを出し、隠した数を返す。展開していれば全部", () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    expect(previewMatches(items, false)).toEqual({ shown: items.slice(0, MATCH_PREVIEW_LINES), hidden: 10 - MATCH_PREVIEW_LINES });
    expect(previewMatches(items, true)).toEqual({ shown: items, hidden: 0 });
  });

  it("隠すのが 1 行だけなら、全部を出す（「ほか 1 行」にしない）", () => {
    const items = Array.from({ length: MATCH_PREVIEW_LINES + 1 }, (_, i) => i);
    expect(previewMatches(items, false)).toEqual({ shown: items, hidden: 0 });
    const more = Array.from({ length: MATCH_PREVIEW_LINES + 2 }, (_, i) => i);
    expect(previewMatches(more, false).hidden).toBe(2);
  });
});

describe("SearchPane：一致行の多いノート", () => {
  it("最初の数行と「ほか N 行を表示」を出し、件数は隠した行も含めて数える。展開・畳み直しができる", async () => {
    const f = await paneFixture({ "多い.md": manyLines(12), "少ない.md": "会議 だけ\n" });
    const state = makeState(f);
    const host = render(state);
    await runQuery(state, "会議");
    expect(host.querySelector(".summary")?.textContent).toContain("2 件のノート・13 行");
    const many = noteEl(host, "多い.md");
    expect(many.querySelector(".count")?.textContent).toBe("12");
    expect(shownLines(many)).toEqual([2, 4, 6]);
    expect(moreButton(many)?.textContent).toBe(`ほか ${12 - MATCH_PREVIEW_LINES} 行を表示`);
    // 少ないノートにはボタンを出さない
    const few = noteEl(host, "少ない.md");
    expect(shownLines(few)).toEqual([1]);
    expect(moreButton(few)).toBeNull();

    moreButton(many)?.click();
    flushSync();
    expect(shownLines(many)).toEqual([2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24]);
    expect(moreButton(many)?.textContent).toBe("最初の行だけを表示");
    expect(host.querySelector(".summary")?.textContent).toContain("13 行");

    moreButton(many)?.click();
    flushSync();
    expect(shownLines(many)).toEqual([2, 4, 6]);
  });

  it("展開は索引の変化での検索し直しでは保ち、検索語を変えると戻す", async () => {
    const f = await paneFixture({ "多い.md": manyLines(8) });
    const state = makeState(f);
    const host = render(state);
    await runQuery(state, "会議");
    moreButton(noteEl(host, "多い.md"))?.click();
    flushSync();
    expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(8);
    // 同じ検索語で検索し直す（自動保存の後の索引の変化など）
    await state.run();
    flushSync();
    expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(8);
    // 検索語を変える
    await runQuery(state, "回目");
    expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(MATCH_PREVIEW_LINES);
  });

  it("検索語を変えて元に戻しても（A→B→A、A→空欄→A）、展開は復活しない", async () => {
    const f = await paneFixture({ "多い.md": manyLines(8) });
    const state = makeState(f);
    const host = render(state);
    const expand = async () => {
      await runQuery(state, "会議");
      moreButton(noteEl(host, "多い.md"))?.click();
      flushSync();
      expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(8);
    };
    // A → B（B では展開しない）→ A
    await expand();
    await runQuery(state, "回目");
    expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(MATCH_PREVIEW_LINES);
    await runQuery(state, "会議");
    expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(MATCH_PREVIEW_LINES);
    // A → 空欄 → A
    await expand();
    await runQuery(state, "");
    expect(host.querySelector("li.note")).toBeNull();
    await runQuery(state, "会議");
    expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(MATCH_PREVIEW_LINES);
    // 入力を変えた直後（前の結果を出したまま）も、展開は戻す
    await expand();
    state.setQuery("会議 回目", 60_000);
    flushSync();
    expect(shownLines(noteEl(host, "多い.md"))).toHaveLength(MATCH_PREVIEW_LINES);
    state.cancelTimer();
  });

  it("該当行への移動は、畳んだ状態の行・展開して出した行のどちらでも動く", async () => {
    const f = await paneFixture({ "多い.md": manyLines(10) });
    const state = makeState(f);
    const host = render(state);
    await runQuery(state, "会議");
    const lineButton = (line: number) =>
      [...noteEl(host, "多い.md").querySelectorAll<HTMLButtonElement>("button.match")].find((b) => b.dataset.line === String(line));
    const revealed = () => {
      const last = f.editor.revealLog.at(-1);
      if (!last || "line" in last.target) throw new Error("範囲で移動していません");
      return { text: f.editor.getText(last.docId)?.slice(last.target.from, last.target.to), line: f.editor.getCursor()?.line };
    };
    lineButton(4)?.click();
    await flush();
    expect(revealed()).toEqual({ text: "会議", line: 4 });
    expect(lineButton(20)).toBeUndefined();
    moreButton(noteEl(host, "多い.md"))?.click();
    flushSync();
    lineButton(20)?.click();
    await flush();
    expect(revealed()).toEqual({ text: "会議", line: 20 });
  });

  it("5,000 件の Vault の重い結果（200 件・5,393 行）でも、描く一致行は 1 件 数行まで", async () => {
    const f = await paneFixture({ "a.md": "x\n" });
    // Q4 の `議事録 alpha rust` と同じ規模の結果（ノート 200 件、1 件あたり 26〜27 行）
    const notes = Array.from({ length: 200 }, (_, n) => {
      const count = n < 193 ? 27 : 26;
      const matches: SearchLineMatch[] = Array.from({ length: count }, (_, i) => ({
        at: { line: i * 3 + 2, lineText: `議事録 alpha と rust の行 ${i}` },
        matched: ["議事録", "alpha", "rust"],
        before: `前の行 ${i}`,
        after: `次の行 ${i}`,
      }));
      return { path: `ノート/会議/議事録 ${n}.md`, matches };
    });
    const result: SearchResult = { notes, truncated: true };
    const state = makeState(f, () => Promise.resolve(result));
    const host = render(state);
    const t0 = performance.now();
    await runQuery(state, "議事録 alpha rust");
    const ms = performance.now() - t0;
    const nodes = host.querySelectorAll("*").length;
    console.log(`検索の結果の描画（jsdom）：${ms.toFixed(0)} ms、要素 ${nodes} 個`);
    expect(host.querySelector(".summary")?.textContent).toContain("200 件のノート・5393 行");
    expect(host.querySelectorAll("button.match")).toHaveLength(200 * MATCH_PREVIEW_LINES);
    expect(host.querySelectorAll("button.more")).toHaveLength(200);
    // 全部を描くと 1 行あたり 10 個前後の要素（約 5 万個）。上限を付けて 1 万個未満
    expect(nodes).toBeLessThan(10_000);
  });
});
