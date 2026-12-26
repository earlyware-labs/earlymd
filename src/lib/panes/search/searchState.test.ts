// @vitest-environment jsdom
//
// 検索ペインの状態（E3。設計書 11.5、契約 ipc.md の search・frontend.md 3.7 の 7）。モックの Vault とエディタのスタブで、
// 索引の作成中の表示、未保存の本文を含めた検索、古い応答を捨てること、索引の変化での検索し直し、
// 結果のクリックで該当行（NFKC で一致した全角・半角の違う語を含む）へ移動することを確かめる。
import { describe, expect, it } from "vitest";
import type { SearchArgs, SearchResult } from "../../ipc/generated/contract";
import { collectUnsavedTexts } from "../../stores/unsaved";
import { deferred, describeError, flush, paneFixture, type PaneFixture } from "../testing/paneFixture";
import { SearchState, type SearchDeps } from "./searchState.svelte";

function makeState(f: PaneFixture, search?: SearchDeps["search"]): { state: SearchState; calls: SearchArgs[] } {
  const calls: SearchArgs[] = [];
  const state = new SearchState({
    cache: f.cache,
    search: (args) => {
      calls.push(args);
      return search ? search(args) : f.mock.invoke("search", args);
    },
    unsaved: () => collectUnsavedTexts(f.ctx.documents, f.editor),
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
  "ようこそ.md": "# ようこそ\n\n半角ｶﾞｲﾄﾞの説明\n最後の行\n",
  "仕事/会議.md": "# 会議\r\n\r\n議題：ガイドの改訂\r\n",
  "個人/メモ.md": "関係のないノート\n",
};

describe("SearchState", () => {
  it("索引の作成中は unavailable。使えるようになってから検索する", async () => {
    const f = await paneFixture(FILES, false);
    const { state, calls } = makeState(f);
    state.setQuery("ガイド", 0);
    await state.run();
    expect(state.view.kind).toBe("unavailable");
    expect(calls).toHaveLength(0);
    f.mock.completeIndexing();
    f.cache.setStatus("ready");
    await state.run();
    const v = state.view;
    if (v.kind !== "result") throw new Error(v.kind);
    expect(v.result.notes.map((n) => n.path)).toEqual(["ようこそ.md", "仕事/会議.md"]); // パスのキーの順（よ U+3088 < 仕 U+4ED5）
    expect(v.query).toBe("ガイド");
  });

  it("検索語が空なら idle（検索しない）", async () => {
    const f = await paneFixture(FILES);
    const { state, calls } = makeState(f);
    state.setQuery("   ", 0);
    await state.run();
    expect(state.view.kind).toBe("idle");
    expect(calls).toHaveLength(0);
  });

  it("indexNotReady で断られたら、その generation の間は「索引を作成中」", async () => {
    const f = await paneFixture(FILES, false);
    f.cache.setStatus("ready"); // キャッシュは ready だが、Rust の索引はまだ（イベントの行き違い）
    const { state } = makeState(f);
    state.setQuery("ガイド", 0);
    await state.run();
    expect(state.view.kind).toBe("unavailable");
    f.mock.completeIndexing();
    f.cache.invalidate(); // index-ready を E1 が当てはめた
    expect(state.view.kind).toBe("searching");
    await state.run();
    expect(state.view.kind).toBe("result");
  });

  it("ほかのエラーは文言を出す", async () => {
    const f = await paneFixture(FILES);
    f.mock.failNext("search", { kind: "io", path: null, message: "読めません" });
    const { state } = makeState(f);
    state.setQuery("ガイド", 0);
    await state.run();
    const v = state.view;
    if (v.kind !== "error") throw new Error(v.kind);
    expect(v.message).not.toBe("");
  });

  it("開いているノートの未保存の本文を unsaved で渡し、それを検索する", async () => {
    const f = await paneFixture(FILES);
    const docId = await f.open("個人/メモ.md");
    if (docId === null) throw new Error("開けません");
    f.editor.simulateInput(docId, [{ from: 0, to: 0, insert: "未保存の語 " }]);
    f.ctx.documents.markEdited(docId);
    const { state, calls } = makeState(f);
    state.setQuery("未保存の語", 0);
    await state.run();
    expect(calls[0]?.unsaved).toEqual([{ path: "個人/メモ.md", text: "未保存の語 関係のないノート\n" }]);
    const v = state.view;
    if (v.kind !== "result") throw new Error(v.kind);
    expect(v.result.notes.map((n) => n.path)).toEqual(["個人/メモ.md"]);
  });

  it("後から始めた検索があれば、前の応答は捨てる", async () => {
    const f = await paneFixture(FILES);
    const first = deferred<SearchResult>();
    let n = 0;
    const { state } = makeState(f, (args) => (n++ === 0 ? first.promise : f.mock.invoke("search", args)));
    state.setQuery("ガイド", 0);
    const p1 = state.run();
    state.setQuery("会議", 0);
    await state.run();
    first.resolve({ notes: [{ path: "古い.md", matches: [] }], truncated: false });
    await p1;
    const v = state.view;
    if (v.kind !== "result") throw new Error(v.kind);
    expect(v.query).toBe("会議");
    expect(v.result.notes.map((n) => n.path)).not.toContain("古い.md");
  });

  it("ready のまま generation が変わったら、検索し直しを待つ間に届いた古い成功の応答を表示しない", async () => {
    const f = await paneFixture(FILES);
    const old = deferred<SearchResult>();
    let n = 0;
    const { state, calls } = makeState(f, (args) => (n++ === 0 ? old.promise : f.mock.invoke("search", args)));
    const stop = state.watch(1_000); // 検索し直しの待ち時間の間に古い応答を返す
    try {
      state.setQuery("ガイド", 0);
      await flush(1);
      expect(calls).toHaveLength(1);
      f.cache.invalidate(); // vault-changed（移動・削除）
      await flush(1);
      old.resolve({ notes: [{ path: "移動前.md", matches: [] }], truncated: false });
      await flush();
      expect(state.view.kind).toBe("searching");
      expect(calls).toHaveLength(1); // まだ検索し直していない
      await state.run();
      const v = state.view;
      if (v.kind !== "result") throw new Error(v.kind);
      expect(v.result.notes.map((x) => x.path)).not.toContain("移動前.md");
    } finally {
      stop();
    }
  });

  it("ready のまま generation が変わったら、検索し直しを待つ間に届いた古いエラーも表示しない", async () => {
    const f = await paneFixture(FILES);
    const old = deferred<SearchResult>();
    let n = 0;
    const { state } = makeState(f, (args) => (n++ === 0 ? old.promise : f.mock.invoke("search", args)));
    const stop = state.watch(1_000);
    try {
      state.setQuery("ガイド", 0);
      await flush(1);
      f.cache.invalidate();
      await flush(1);
      old.reject({ kind: "io", path: null, message: "古い失敗" });
      await flush();
      expect(state.view.kind).toBe("searching");
      // 世代が変わった後の indexNotReady も、古い世代の応答としては扱わない
      const old2 = deferred<SearchResult>();
      const { state: s2 } = makeState(f, () => old2.promise);
      s2.setQuery("ガイド", 0);
      const p = s2.run();
      f.cache.invalidate();
      old2.reject({ kind: "indexNotReady" });
      await p;
      expect(s2.view.kind).toBe("searching");
    } finally {
      stop();
    }
  });

  it("索引が変わる（generation）と同じ検索語で検索し直し、使えなくなったら結果を消す", async () => {
    const f = await paneFixture(FILES);
    const { state, calls } = makeState(f);
    const stop = state.watch(0);
    try {
      state.setQuery("ガイド", 0);
      await flush();
      expect(calls).toHaveLength(1);
      f.mock.externalWrite("個人/メモ.md", "外部で書いたガイド\n");
      f.cache.invalidate(); // vault-changed を E1 が当てはめた
      await flush();
      expect(calls).toHaveLength(2);
      const v = state.view;
      if (v.kind !== "result") throw new Error(v.kind);
      expect(v.result.notes.map((n) => n.path)).toContain("個人/メモ.md");
      f.cache.setStatus("building"); // Vault を開き直した
      await flush();
      expect(state.view.kind).toBe("unavailable");
      f.cache.setStatus("ready");
      expect(state.view.kind).toBe("searching");
      await flush();
      expect(state.view.kind).toBe("result");
    } finally {
      stop();
    }
  });

  it("結果の行を開くと、NFKC で一致した全角・半角の違う語を選択して表示する", async () => {
    const f = await paneFixture(FILES);
    const { state } = makeState(f);
    state.setQuery("ガイド", 0);
    await state.run();
    const v = state.view;
    if (v.kind !== "result") throw new Error(v.kind);
    const hit = v.result.notes.find((n) => n.path === "ようこそ.md");
    const match = hit?.matches[0];
    if (!match) throw new Error("一致がありません");
    expect(match.matched).toEqual(["ｶﾞｲﾄﾞ"]);
    expect(await state.openMatch("ようこそ.md", match, v.query)).toBe(true);
    const docId = f.ctx.tabs.activeDocId;
    if (docId === null) throw new Error("開いていません");
    const last = f.editor.revealLog.at(-1);
    if (!last || "line" in last.target) throw new Error("範囲で移動していません");
    expect(last.docId).toBe(docId);
    expect(f.editor.getText(docId)?.slice(last.target.from, last.target.to)).toBe("ｶﾞｲﾄﾞ");
    expect(f.editor.getCursor()?.line).toBe(3);
  });

  it("CRLF のノートでも行番号どおりの行へ移動する", async () => {
    const f = await paneFixture(FILES);
    const { state } = makeState(f);
    state.setQuery("改訂", 0);
    await state.run();
    const v = state.view;
    if (v.kind !== "result") throw new Error(v.kind);
    const match = v.result.notes[0]?.matches[0];
    if (!match) throw new Error("一致がありません");
    await state.openMatch("仕事/会議.md", match, v.query);
    expect(f.editor.getCursor()?.line).toBe(3);
    const last = f.editor.revealLog.at(-1);
    if (!last || "line" in last.target) throw new Error("範囲で移動していません");
    expect(f.editor.getText(last.docId)?.slice(last.target.from, last.target.to)).toBe("改訂");
  });

  it("開けなかったら移動しない", async () => {
    const f = await paneFixture(FILES);
    const { state } = makeState(f);
    const ok = await state.openMatch("無い.md", { at: { line: 1, lineText: "x" }, matched: ["x"], before: null, after: null }, "x");
    expect(ok).toBe(false);
    expect(f.editor.revealLog).toHaveLength(0);
  });
});
