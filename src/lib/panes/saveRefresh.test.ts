// @vitest-environment jsdom
//
// 自分の保存の後に、タグ・バックリンク・検索が新しい内容になる（E3〜E5 と E6・E1 の結合）。
// save_note は vault-changed を出さないので、保存管理（E6）の onSaved → E1 の indexInvalidatorAfterSave が
// 索引のキャッシュを捨て、各ペインが取り直す。本物の保存管理（SaveManager）とモックの save_note を使い、
// 取得 → 編集 → 実際の保存の成功 → 件数・一覧・バックリンク・検索結果の更新、を確かめる。
import { describe, expect, it } from "vitest";
import { SaveManager } from "../editor/save/manager";
import { SaveNoticeStore } from "../editor/save/notices.svelte";
import type { SaveUi } from "../editor/save/types";
import { closeTabNow } from "../shell/tabActions";
import { indexInvalidatorAfterSave } from "../shell/workspace.svelte";
import { resetWorkspace } from "../stores/relocate";
import { collectUnsavedTexts } from "../stores/unsaved";
import { BacklinksState } from "./backlinks/backlinksState.svelte";
import { SearchState } from "./search/searchState.svelte";
import { TagsState } from "./tags/tagsState.svelte";
import { tagKey } from "./tags/tagTree";
import { describeError, flush, paneFixture, type PaneFixture } from "./testing/paneFixture";

const ui: SaveUi = {
  askConflict: () => Promise.resolve("later"),
  askMissing: () => Promise.resolve("later"),
  askUnsaved: () => Promise.resolve("cancel"),
  askPath: () => Promise.resolve(null),
};

/** save_note の応答の保留：書き込みは済ませ、応答だけを release まで止める。 */
interface SaveGate {
  hold: boolean;
  /** 書き込みを済ませて応答を止めている数 */
  written: number;
  release: () => void;
}

function saveGate(): SaveGate {
  const waiting: (() => void)[] = [];
  return {
    hold: false,
    written: 0,
    release: () => waiting.splice(0).forEach((r) => r()),
    // 内部用：応答を止める
    ...{ waiting },
  } as SaveGate & { waiting: (() => void)[] };
}

function saveManager(
  f: PaneFixture,
  session: () => number | null,
  saveUi: SaveUi = ui,
  gate: SaveGate | null = null,
): SaveManager {
  const m = new SaveManager({
    tabs: f.ctx.tabs,
    documents: f.ctx.documents,
    editor: f.editor,
    saveNote: async (args) => {
      const outcome = await f.mock.invoke("save_note", args);
      if (gate?.hold) {
        gate.written++;
        await new Promise<void>((r) => (gate as SaveGate & { waiting: (() => void)[] }).waiting.push(r));
      }
      return outcome;
    },
    readNote: (path) => f.mock.invoke("read_note", { path }),
    notify: f.ctx.notify,
    ui: saveUi,
    notices: new SaveNoticeStore(),
    closeTab: () => {},
    frontDocId: () => f.editor.shownDocId,
    vaultSession: () => f.mock.session,
    onSaved: indexInvalidatorAfterSave(session, f.cache),
    autoSaveDelayMs: 60_000,
  });
  m.attach();
  return m;
}

function panes(f: PaneFixture) {
  const tags = new TagsState({ cache: f.cache, getTags: () => f.mock.invoke("get_tags", null), openNote: f.open, describeError });
  const backlinks = new BacklinksState({
    cache: f.cache,
    getBacklinks: (path) => f.mock.invoke("get_backlinks", { path }),
    activePath: () => f.ctx.tabs.activeTab?.path ?? null,
    openNote: f.open,
    activeDocId: () => f.ctx.tabs.activeDocId,
    getText: (docId) => f.editor.getText(docId),
    reveal: () => {},
    describeError,
  });
  let searches = 0;
  const search = new SearchState({
    cache: f.cache,
    search: (args) => {
      searches++;
      return f.mock.invoke("search", args);
    },
    unsaved: () => collectUnsavedTexts(f.ctx.documents, f.editor),
    openNote: f.open,
    activeDocId: () => f.ctx.tabs.activeDocId,
    getText: (docId) => f.editor.getText(docId),
    reveal: () => {},
    describeError,
  });
  const stops = [tags.watch(0), backlinks.watch(0), search.watch(0)];
  return { tags, backlinks, search, searches: () => searches, stop: () => stops.forEach((s) => s()) };
}

const FILES = {
  "a.md": "# A\n#既存\n",
  "b.md": "# B\n",
};

describe("自分の保存の後の索引のキャッシュ", () => {
  it("タグ・バックリンクを取得 → 編集 → 保存の成功 → 件数・一覧・バックリンク・検索が新しくなる", async () => {
    const f = await paneFixture(FILES);
    const m = saveManager(f, () => f.mock.session);
    const p = panes(f);
    try {
      const a = await f.open("a.md");
      await f.open("b.md"); // 前面は b（バックリンクの対象）
      if (a === null) throw new Error("開けません");
      p.search.setQuery("新しい語", 0);
      await flush();
      expect(p.tags.view.kind === "ready" && p.tags.view.tree.map((n) => n.tag)).toEqual(["既存"]);
      expect(p.backlinks.view.kind === "ready" && p.backlinks.view.sources).toEqual([]);
      const searchesBefore = p.searches();

      // 裏の a を編集する（まだ保存しない）：キャッシュは変わらない
      f.editor.simulateInput(a, [{ from: f.editor.getText(a)?.length ?? 0, to: f.editor.getText(a)?.length ?? 0, insert: "#既存 #新タグ [[b]] 新しい語\n" }]);
      await flush();
      expect(f.cache.tags).not.toBeNull();

      // 実際の保存の成功
      await m.save(a);
      expect(f.mock.fileText("a.md")).toContain("#新タグ [[b]]");
      await flush();

      const tv = p.tags.view;
      if (tv.kind !== "ready") throw new Error(tv.kind);
      expect(tv.tree.map((n) => [n.tag, n.count])).toEqual([
        ["新タグ", 1],
        ["既存", 1],
      ]);
      p.tags.select(tagKey("新タグ"));
      expect(p.tags.selected?.notes).toEqual(["a.md"]);
      const bv = p.backlinks.view;
      if (bv.kind !== "ready") throw new Error(bv.kind);
      expect(bv.sources.map((s) => [s.path, s.links.map((l) => l.line)])).toEqual([["a.md", [3]]]);
      // 検索も同じ検索語で検索し直す
      expect(p.searches()).toBeGreaterThan(searchesBefore);
      const sv = p.search.view;
      if (sv.kind !== "result") throw new Error(sv.kind);
      expect(sv.result.notes.map((n) => n.path)).toEqual(["a.md"]);
    } finally {
      p.stop();
    }
  });

  it("保存を始めたときの Vault の番号が今の Vault と違えば、キャッシュを捨てない", async () => {
    const f = await paneFixture(FILES);
    let current: number | null = f.mock.session;
    const m = saveManager(f, () => current);
    const p = panes(f);
    try {
      const a = await f.open("a.md");
      if (a === null) throw new Error("開けません");
      await flush();
      const generation = f.cache.generation;
      f.editor.simulateInput(a, [{ from: 0, to: 0, insert: "#x " }]);
      current = 999; // 保存の間に Vault が切り替わった（の代わり）
      await m.save(a);
      expect(f.cache.generation).toBe(generation);
    } finally {
      p.stop();
    }
  });

  it("保存しなかった（競合）ときはキャッシュを捨てない", async () => {
    const f = await paneFixture(FILES);
    const m = saveManager(f, () => f.mock.session);
    const p = panes(f);
    try {
      const a = await f.open("a.md");
      if (a === null) throw new Error("開けません");
      await flush();
      f.mock.externalWrite("a.md", "外部の内容\n");
      await flush();
      const generation = f.cache.generation;
      f.editor.simulateInput(a, [{ from: 0, to: 0, insert: "#x " }]);
      await m.save(a);
      expect(f.ctx.documents.get(a)?.phase).toBe("conflict");
      expect(f.cache.generation).toBe(generation);
    } finally {
      p.stop();
    }
  });

  it("別名で保存の成功でもキャッシュを捨てる", async () => {
    const f = await paneFixture(FILES);
    const m = saveManager(f, () => f.mock.session, { ...ui, askPath: () => Promise.resolve("c.md") });
    const p = panes(f);
    try {
      const a = await f.open("a.md");
      if (a === null) throw new Error("開けません");
      await flush();
      const generation = f.cache.generation;
      expect(await m.saveAs(a)).toBe(true);
      expect(f.mock.exists("c.md")).toBe(true);
      expect(f.cache.generation).toBeGreaterThan(generation);
    } finally {
      p.stop();
    }
  });

  describe("書き込みの成功の後、応答を待つ間にタブが変わっても", () => {
    /** a を開いて編集し、応答を保留する保存管理を用意する。 */
    async function held(askPath: string | null = null) {
      const f = await paneFixture(FILES);
      let current: number | null = f.mock.session;
      const gate = saveGate();
      const m = saveManager(f, () => current, { ...ui, askPath: () => Promise.resolve(askPath) }, gate);
      const p = panes(f);
      const a = await f.open("a.md");
      if (a === null) throw new Error("開けません");
      await flush();
      f.editor.simulateInput(a, [{ from: 0, to: 0, insert: "#保留中に書いた " }]);
      gate.hold = true;
      return { f, m, p, a, gate, generation: f.cache.generation, switchVault: () => (current = 999) };
    }

    async function untilWritten(gate: SaveGate): Promise<void> {
      for (let i = 0; i < 50 && gate.written === 0; i++) await flush(1);
      expect(gate.written).toBe(1);
    }

    it("通常の保存：応答の保留中にタブを閉じても、同じ Vault ならキャッシュを捨てる", async () => {
      const { f, m, p, a, gate, generation } = await held();
      try {
        const saving = m.save(a);
        await untilWritten(gate);
        closeTabNow(f.ctx, a);
        gate.release();
        await saving;
        expect(f.mock.fileText("a.md")).toContain("#保留中に書いた");
        expect(f.cache.generation).toBeGreaterThan(generation);
      } finally {
        p.stop();
      }
    });

    it("通常の保存：応答の保留中に読み込み直しても、キャッシュは捨て、タブの指紋には古い応答を当てはめない", async () => {
      const { f, m, p, a, gate, generation } = await held();
      try {
        const saving = m.save(a);
        await untilWritten(gate);
        f.mock.externalWrite("a.md", "外部の内容 #外部\n");
        const reloaded = await f.mock.invoke("read_note", { path: "a.md" });
        f.ctx.documents.markReloaded(a, reloaded);
        f.editor.replaceDocument(a, { text: reloaded.text, readOnly: false });
        gate.release();
        await saving;
        expect(f.cache.generation).toBeGreaterThan(generation);
        expect(f.ctx.documents.get(a)?.fingerprint).toEqual(reloaded.fingerprint);
      } finally {
        p.stop();
      }
    });

    it("別名で保存：応答の保留中にタブを閉じても、新しいファイルができたのでキャッシュを捨てる", async () => {
      const { f, m, p, a, gate, generation } = await held("c.md");
      try {
        const saving = m.saveAs(a);
        await untilWritten(gate);
        closeTabNow(f.ctx, a);
        gate.release();
        expect(await saving).toBe(false); // タブは付け替えられない
        expect(f.mock.exists("c.md")).toBe(true);
        expect(f.cache.generation).toBeGreaterThan(generation);
      } finally {
        p.stop();
      }
    });

    it("別名で保存：応答の保留中に読み込み直しても、キャッシュは捨て、タブは付け替えない", async () => {
      const { f, m, p, a, gate, generation } = await held("c.md");
      try {
        const saving = m.saveAs(a);
        await untilWritten(gate);
        const reloaded = await f.mock.invoke("read_note", { path: "a.md" });
        f.ctx.documents.markReloaded(a, reloaded);
        f.editor.replaceDocument(a, { text: reloaded.text, readOnly: false });
        gate.release();
        expect(await saving).toBe(false);
        expect(f.ctx.tabs.get(a)?.path).toBe("a.md");
        expect(f.mock.exists("c.md")).toBe(true);
        expect(f.cache.generation).toBeGreaterThan(generation);
      } finally {
        p.stop();
      }
    });

    it("通常の保存：応答を保留したまま Vault を切り替えたら、キャッシュを捨てない", async () => {
      const { f, m, p, a, gate, switchVault } = await held();
      try {
        const saving = m.save(a);
        await untilWritten(gate);
        resetWorkspace(f.ctx);
        switchVault();
        const generation = f.cache.generation;
        gate.release();
        await saving;
        expect(f.cache.generation).toBe(generation);
      } finally {
        p.stop();
      }
    });

    it("別名で保存：応答を保留したまま Vault を切り替えたら、キャッシュを捨てない", async () => {
      const { f, m, p, a, gate, switchVault } = await held("c.md");
      try {
        const saving = m.saveAs(a);
        await untilWritten(gate);
        resetWorkspace(f.ctx);
        switchVault();
        const generation = f.cache.generation;
        gate.release();
        expect(await saving).toBe(false);
        expect(f.cache.generation).toBe(generation);
      } finally {
        p.stop();
      }
    });
  });
});
