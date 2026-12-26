// 保存済みのタブをまとめて閉じる（U-06。設計書 12.4。TC1）の、対象の選び方・前面のタブの決め方・後始末のテスト。
// 画面（メニュー）・Vault ごとの状態への反映・Vault の切り替え中の扱いは Shell.test.ts で確かめる。
import { describe, expect, it, vi } from "vitest";
import { StubEditorController } from "../editor/stub";
import type { NoteContent, VaultPath } from "../ipc/generated/contract";
import { MockBackend } from "../ipc/mock/mockBackend";
import { DocumentsStore, displayStatus } from "../stores/documents.svelte";
import { TabsStore, type DocId } from "../stores/tabs.svelte";
import type { ShellContext } from "./context";
import { setUnsavedGuard } from "./guards";
import { openNote } from "./openNote";
import { closableSavedTabs, closeSavedTabs } from "./tabActions";

const FILES = {
  "a.md": "A",
  "b.md": "B",
  "c.md": "C",
  "d.md": "D",
  "e.md": "E",
  "f.md": "F",
  "g.md": "G",
  "h.md": "H",
  "壊れた.md": { text: "X", invalidUtf8: true },
};

interface Fixture {
  readonly ctx: ShellContext;
  readonly editor: StubEditorController;
  readonly mock: MockBackend;
  /** パスからタブの DocId */
  readonly id: (path: VaultPath) => DocId;
  /** 並び順どおりのタブのパス */
  readonly paths: () => string[];
  readonly activePath: () => string | null;
}

async function fixture(open: readonly VaultPath[], read?: (path: VaultPath) => Promise<NoteContent>): Promise<Fixture> {
  const mock = new MockBackend({ root: "C:\\v", files: FILES, autoIndex: false });
  await mock.invoke("open_vault", { path: "C:\\v" });
  const editor = new StubEditorController();
  const ctx: ShellContext = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor,
    readNote: read ?? ((path) => mock.invoke("read_note", { path })),
    notify: () => undefined,
  };
  for (const p of open) {
    const r = await openNote(p, undefined, ctx);
    if (!r.ok) throw new Error(`開けません：${p}`);
  }
  const id = (path: VaultPath): DocId => {
    const t = ctx.tabs.findByPath(path);
    if (!t) throw new Error(`タブがありません：${path}`);
    return t.docId;
  };
  return {
    ctx,
    editor,
    mock,
    id,
    paths: () => ctx.tabs.tabs.map((t) => t.path),
    activePath: () => ctx.tabs.activeTab?.path ?? null,
  };
}

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

describe("保存済みのタブをまとめて閉じる：対象の選び方（設計書 12.4）", () => {
  it("保存済みと読み取り専用のタブだけを閉じ、未保存・保存中・保存失敗・競合・削除された・付け替えの途中のタブは残す", async () => {
    const f = await fixture(["a.md", "b.md", "c.md", "d.md", "e.md", "f.md", "g.md", "h.md", "壊れた.md"]);
    const { documents } = f.ctx;
    // a：保存済み（そのまま）
    // b：未保存（自動保存の待ち時間の途中）
    documents.markEdited(f.id("b.md"));
    // c：保存中
    documents.markEdited(f.id("c.md"));
    must(documents.beginSave(f.id("c.md")));
    // d：保存失敗
    documents.markEdited(f.id("d.md"));
    documents.failSave(must(documents.beginSave(f.id("d.md"))), "失敗");
    // e：競合、f：削除された
    documents.markEdited(f.id("e.md"));
    documents.markBlocked(must(documents.beginSave(f.id("e.md"))), "conflict");
    documents.markEdited(f.id("f.md"));
    documents.markBlocked(must(documents.beginSave(f.id("f.md"))), "missing");
    // g：付け替えの途中（未保存の変更は無い）
    expect(documents.hold(f.id("g.md"), 99)).toBe(true);
    // h：保存済み、壊れた：読み取り専用（未保存の変更は無い）
    expect(displayStatus(must(documents.get(f.id("壊れた.md"))))).toBe("read-only");
    expect(displayStatus(must(documents.get(f.id("h.md"))))).toBe("saved");

    expect(closableSavedTabs(f.ctx)).toEqual([f.id("a.md"), f.id("h.md"), f.id("壊れた.md")]);
    const closed = closeSavedTabs(f.ctx);
    expect(closed).toHaveLength(3);
    expect(f.paths()).toEqual(["b.md", "c.md", "d.md", "e.md", "f.md", "g.md"]);
  });

  it("保存が失敗した後に版が追いついても、phase が idle に戻るまでは残す（保存の失敗中）", async () => {
    const f = await fixture(["a.md"]);
    const { documents } = f.ctx;
    documents.markEdited(f.id("a.md"));
    const ticket = must(documents.beginSave(f.id("a.md")));
    documents.failSave(ticket, "失敗");
    expect(closableSavedTabs(f.ctx)).toEqual([]);
  });

  it("IME の変換中の前面のノートは残す（変換を始めた直後で、版番号が一致していても）", async () => {
    const f = await fixture(["a.md", "b.md"]);
    f.editor.simulateComposition(f.id("b.md"), true);
    expect(must(f.ctx.documents.get(f.id("b.md"))).editVersion).toBe(0);
    closeSavedTabs(f.ctx);
    expect(f.paths()).toEqual(["b.md"]);
  });

  it("前面のタブが読み込み中の間、エディタに残った直前のノートが保存済みで変換中なら残す。読み込み中のタブも残す", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const mock = new MockBackend({ root: "C:\\v", files: FILES, autoIndex: false });
    await mock.invoke("open_vault", { path: "C:\\v" });
    const f = await fixture(["a.md", "b.md"], async (path) => {
      if (path === "c.md") await gate;
      return mock.invoke("read_note", { path });
    });
    f.editor.simulateComposition(f.id("b.md"), true);
    const pending = openNote("c.md", undefined, f.ctx);
    // 前面は読み込み中の c、エディタには変換中の b が残っている
    expect(f.activePath()).toBe("c.md");
    expect(f.editor.shownDocId).toBe(f.id("b.md"));
    const a = f.id("a.md");
    const closed = closeSavedTabs(f.ctx);
    expect(closed).toEqual([a]);
    expect(f.paths()).toEqual(["b.md", "c.md"]);
    expect(f.activePath()).toBe("c.md");
    release();
    await pending;
    expect(f.editor.shownDocId).toBe(f.id("c.md"));
  });

  it("実行した時点の状態で選ぶ（選べるか確かめた後に編集・保存・付け替えが始まったタブは閉じない）", async () => {
    const f = await fixture(["a.md", "b.md", "c.md", "d.md"]);
    expect(closableSavedTabs(f.ctx)).toHaveLength(4);
    const { documents } = f.ctx;
    documents.markEdited(f.id("a.md"));
    documents.markEdited(f.id("b.md"));
    must(documents.beginSave(f.id("b.md")));
    documents.hold(f.id("c.md"), 1);
    closeSavedTabs(f.ctx);
    expect(f.paths()).toEqual(["a.md", "b.md", "c.md"]);
  });
});

describe("保存済みのタブをまとめて閉じる：閉じ方", () => {
  it("未保存の確認と保存の IPC を呼ばない", async () => {
    const f = await fixture(["a.md", "b.md"]);
    const guard = vi.fn(() => Promise.resolve(true));
    setUnsavedGuard(guard);
    try {
      const before = f.mock.calls.length;
      closeSavedTabs(f.ctx);
      expect(f.paths()).toEqual([]);
      expect(guard).not.toHaveBeenCalled();
      expect(f.mock.calls.slice(before)).toEqual([]);
    } finally {
      setUnsavedGuard(() => Promise.resolve(true));
    }
  });

  it("前面のタブが残れば前面を変えない", async () => {
    const f = await fixture(["a.md", "b.md", "c.md"]);
    f.ctx.tabs.activate(f.id("b.md"));
    f.ctx.editor.showDocument(f.id("b.md"));
    f.ctx.documents.markEdited(f.id("b.md"));
    const show = vi.spyOn(f.editor, "showDocument");
    closeSavedTabs(f.ctx);
    expect(f.paths()).toEqual(["b.md"]);
    expect(f.activePath()).toBe("b.md");
    expect(f.editor.shownDocId).toBe(f.id("b.md"));
    expect(show).not.toHaveBeenCalled();
  });

  it("前面のタブを閉じたら、閉じる前の並びで右にある最も近い残ったタブを前面にし、エディタは 1 回だけ切り替える", async () => {
    // 並び：a b(前面) c d(未保存) e(未保存)
    const f = await fixture(["a.md", "b.md", "c.md", "d.md", "e.md"]);
    f.ctx.documents.markEdited(f.id("d.md"));
    f.ctx.documents.markEdited(f.id("e.md"));
    f.ctx.tabs.activate(f.id("b.md"));
    f.ctx.editor.showDocument(f.id("b.md"));
    const show = vi.spyOn(f.editor, "showDocument");
    closeSavedTabs(f.ctx);
    expect(f.paths()).toEqual(["d.md", "e.md"]);
    expect(f.activePath()).toBe("d.md");
    expect(f.editor.shownDocId).toBe(f.id("d.md"));
    expect(show.mock.calls).toEqual([[f.id("d.md")]]);
  });

  it("右に残ったタブが無ければ、左にある最も近い残ったタブを前面にする", async () => {
    // 並び：a(未保存) b(未保存) c d(前面) e
    const f = await fixture(["a.md", "b.md", "c.md", "d.md", "e.md"]);
    f.ctx.documents.markEdited(f.id("a.md"));
    f.ctx.documents.markEdited(f.id("b.md"));
    f.ctx.tabs.activate(f.id("d.md"));
    f.ctx.editor.showDocument(f.id("d.md"));
    closeSavedTabs(f.ctx);
    expect(f.paths()).toEqual(["a.md", "b.md"]);
    expect(f.activePath()).toBe("b.md");
    expect(f.editor.shownDocId).toBe(f.id("b.md"));
  });

  it("左から順に 1 つずつ閉じた結果と同じ前面になる", async () => {
    const order = ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"];
    const dirtySets = [["a.md"], ["c.md"], ["f.md"], ["a.md", "f.md"], ["b.md", "e.md"], []];
    for (const dirty of dirtySets) {
      for (const front of order) {
        const f = await fixture(order);
        for (const p of dirty) f.ctx.documents.markEdited(f.id(p));
        f.ctx.tabs.activate(f.id(front));
        const one = new TabsStore();
        for (const p of order) one.open(p);
        one.activate(must(one.findByPath(front)).docId);
        for (const p of order) if (!dirty.includes(p)) one.close(must(one.findByPath(p)).docId);
        closeSavedTabs(f.ctx);
        expect(f.activePath()).toBe(one.activeTab?.path ?? null);
      }
    }
  });

  it("すべて閉じたらタブが無くなり、エディタにノートを表示しない。閉じたタブの保存の状態とエディタのノートを捨てる", async () => {
    const f = await fixture(["a.md", "b.md"]);
    const ids = [f.id("a.md"), f.id("b.md")];
    closeSavedTabs(f.ctx);
    expect(f.paths()).toEqual([]);
    expect(f.ctx.tabs.activeDocId).toBeNull();
    expect(f.editor.shownDocId).toBeNull();
    for (const id of ids) {
      expect(f.ctx.documents.get(id)).toBeNull();
      expect(f.editor.hasDocument(id)).toBe(false);
    }
  });

  it("閉じる対象が無ければ何も変えない", async () => {
    const f = await fixture(["a.md", "b.md"]);
    f.ctx.documents.markEdited(f.id("a.md"));
    f.ctx.documents.markEdited(f.id("b.md"));
    const before = f.paths();
    const active = f.ctx.tabs.activeDocId;
    expect(closeSavedTabs(f.ctx)).toEqual([]);
    expect(f.paths()).toEqual(before);
    expect(f.ctx.tabs.activeDocId).toBe(active);
    // タブが無いときも
    const empty = await fixture([]);
    expect(closeSavedTabs(empty.ctx)).toEqual([]);
  });
});

describe("TabsStore.closeMany", () => {
  it("無い DocId は無視し、何も閉じなければ並びも前面も変えない", () => {
    const t = new TabsStore();
    const a = must(t.open("a.md").docId);
    const b = must(t.open("b.md").docId);
    t.closeMany(["doc-999"]);
    expect(t.tabs.map((x) => x.docId)).toEqual([a, b]);
    expect(t.activeDocId).toBe(b);
    t.closeMany([a, b]);
    expect(t.tabs).toEqual([]);
    expect(t.activeDocId).toBeNull();
  });
});
