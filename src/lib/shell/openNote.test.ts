import { describe, expect, it } from "vitest";
import { StubEditorController } from "../editor/stub";
import { IpcCallError } from "../ipc/backend";
import type { NoteContent, VaultPath } from "../ipc/generated/contract";
import { MockBackend } from "../ipc/mock/mockBackend";
import { DocumentsStore } from "../stores/documents.svelte";
import { beginMove, resetWorkspace } from "../stores/relocate";
import { TabsStore } from "../stores/tabs.svelte";
import type { ShellContext } from "./context";
import { setUnsavedGuard } from "./guards";
import { openNote } from "./openNote";
import { activateTab, closeActiveTab, closeTab, cycleTab, frontDocId, isFrontLoading, moveTab } from "./tabActions";
import { registerCommand, resetCommands, runCommand, setCommandGate } from "./commands";

interface Fixture {
  readonly ctx: ShellContext;
  readonly editor: StubEditorController;
  readonly notes: { level: string; message: string }[];
  readonly mock: MockBackend;
}

async function fixture(read?: (path: VaultPath) => Promise<NoteContent>): Promise<Fixture> {
  const mock = new MockBackend({
    root: "C:\\v",
    files: { "a.md": "# A\n", "b.md": "B", "c.md": "C", "フォルダ/d.md": "D" },
    autoIndex: false,
  });
  await mock.invoke("open_vault", { path: "C:\\v" });
  const editor = new StubEditorController();
  const notes: { level: string; message: string }[] = [];
  const ctx: ShellContext = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor,
    readNote: read ?? ((path) => mock.invoke("read_note", { path })),
    notify: (level, message) => notes.push({ level, message }),
  };
  return { ctx, editor, notes, mock };
}

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

describe("openNote（契約 3.7 の 1）", () => {
  it("新しいタブを作って読み込み、保存状態に登録し、エディタの前面に出す", async () => {
    const { ctx, editor } = await fixture();
    const r = await openNote("a.md", undefined, ctx);
    if (!r.ok) throw new Error("開けません");
    expect(ctx.tabs.tabs.map((t) => t.path)).toEqual(["a.md"]);
    expect(ctx.documents.get(r.docId)?.path).toBe("a.md");
    expect(editor.getText(r.docId)).toBe("# A\n");
    expect(editor.shownDocId).toBe(r.docId);
  });

  it("開いているノートは同じタブを前面にする（読み込み直さない）", async () => {
    const { ctx, editor, mock } = await fixture();
    const a = await openNote("a.md", undefined, ctx);
    await openNote("b.md", undefined, ctx);
    const reads = mock.calls.filter((c) => c.command === "read_note").length;
    const again = await openNote("A.MD", undefined, ctx);
    expect(again).toEqual(a);
    expect(ctx.tabs.tabs).toHaveLength(2);
    expect(mock.calls.filter((c) => c.command === "read_note")).toHaveLength(reads);
    expect(editor.shownDocId).toBe(a.ok ? a.docId : null);
  });

  it("移動先を渡すと、開いた後にその位置へ移動する", async () => {
    const { ctx, editor } = await fixture();
    const r = await openNote("a.md", { line: 1 }, ctx);
    expect(r.ok).toBe(true);
    expect(editor.revealLog).toEqual([{ docId: r.ok ? r.docId : "", target: { line: 1 } }]);
  });

  it("読み込めなければタブを閉じて知らせる", async () => {
    const { ctx, notes } = await fixture();
    const r = await openNote("無い.md", undefined, ctx);
    expect(r).toEqual({ ok: false, reason: "read-failed" });
    expect(ctx.tabs.tabs).toHaveLength(0);
    expect(notes).toEqual([{ level: "error", message: "ノートを開けませんでした：見つかりません：無い.md" }]);
  });

  it("移動中のフォルダの中のノートは開かずに「移動中」と知らせる", async () => {
    const { ctx, notes } = await fixture();
    const move = await beginMove(ctx, "フォルダ", "別");
    expect(move.ok).toBe(true);
    const r = await openNote("フォルダ/d.md", undefined, ctx);
    expect(r).toEqual({ ok: false, reason: "relocating" });
    expect(ctx.tabs.tabs).toHaveLength(0);
    expect(notes[0]?.level).toBe("info");
    expect(notes[0]?.message).toContain("移動中");
  });

  it("読み込みの間に別のタブへ切り替えたら、読み込んだノートを前面に出さない", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const f = await fixture();
    const slowRead = async (path: VaultPath) => {
      if (path === "b.md") await gate;
      return f.mock.invoke("read_note", { path });
    };
    const ctx: ShellContext = { ...f.ctx, readNote: slowRead };
    const a = await openNote("a.md", undefined, ctx);
    const pending = openNote("b.md", undefined, ctx);
    activateTab(ctx, a.ok ? a.docId : "");
    release();
    const b = await pending;
    expect(b.ok).toBe(true);
    expect(f.editor.shownDocId).toBe(a.ok ? a.docId : null);
    expect(f.editor.hasDocument(b.ok ? b.docId : "")).toBe(true);
  });

  it("読み込みの間にタブを閉じたら、登録しない", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const f = await fixture(async (path) => {
      await gate;
      return f.mock.invoke("read_note", { path });
    });
    const pending = openNote("a.md", undefined, f.ctx);
    const docId = must(f.ctx.tabs.activeDocId);
    await closeTab(f.ctx, docId);
    release();
    expect(await pending).toEqual({ ok: false, reason: "closed" });
    expect(f.ctx.documents.get(docId)).toBeNull();
    expect(f.editor.hasDocument(docId)).toBe(false);
  });

  it("IPC の例外の文言は日本語に直して知らせる", async () => {
    const { ctx, notes } = await fixture(() =>
      Promise.reject(new IpcCallError("read_note", { kind: "accessDenied", path: "a.md" })),
    );
    await openNote("a.md", undefined, ctx);
    expect(notes[0]?.message).toBe("ノートを開けませんでした：アクセスが拒否されました：a.md");
  });
});

describe("タブの操作（U-02）", () => {
  async function threeTabs() {
    const f = await fixture();
    const ids: string[] = [];
    for (const p of ["a.md", "b.md", "c.md"]) {
      const r = await openNote(p, undefined, f.ctx);
      if (r.ok) ids.push(r.docId);
    }
    return { ...f, ids };
  }

  it("閉じると保存状態とエディタのノートも捨て、隣のタブをエディタに出す", async () => {
    const { ctx, editor, ids } = await threeTabs();
    activateTab(ctx, must(ids[1]));
    expect(await closeActiveTab(ctx)).toBe(true);
    expect(ctx.tabs.tabs.map((t) => t.path)).toEqual(["a.md", "c.md"]);
    expect(ctx.documents.get(must(ids[1]))).toBeNull();
    expect(editor.hasDocument(must(ids[1]))).toBe(false);
    expect(editor.shownDocId).toBe(ids[2]);
  });

  it("未保存の確認で取りやめたら閉じない", async () => {
    const { ctx, ids } = await threeTabs();
    const asked: string[][] = [];
    setUnsavedGuard((docIds) => {
      asked.push([...docIds]);
      return Promise.resolve(false);
    });
    try {
      expect(await closeTab(ctx, must(ids[0]))).toBe(false);
      expect(ctx.tabs.tabs).toHaveLength(3);
      expect(asked).toEqual([[ids[0]]]);
    } finally {
      setUnsavedGuard(() => Promise.resolve(true));
    }
  });

  it("Ctrl+Tab・Ctrl+Shift+Tab で切り替え、エディタの前面も合わせる", async () => {
    const { ctx, editor, ids } = await threeTabs();
    cycleTab(ctx, 1); // c → a（端で回る）
    expect(editor.shownDocId).toBe(ids[0]);
    cycleTab(ctx, -1);
    expect(editor.shownDocId).toBe(ids[2]);
  });

  it("ドラッグで並べ替える（落とした位置の左にあるタブの数で指定する）", async () => {
    const { ctx, ids } = await threeTabs();
    const paths = () => ctx.tabs.tabs.map((t) => t.path);
    moveTab(ctx, must(ids[0]), 3); // a を末尾へ
    expect(paths()).toEqual(["b.md", "c.md", "a.md"]);
    moveTab(ctx, must(ids[0]), 0); // a を先頭へ
    expect(paths()).toEqual(["a.md", "b.md", "c.md"]);
    moveTab(ctx, must(ids[0]), 2); // a を b と c の間へ
    expect(paths()).toEqual(["b.md", "a.md", "c.md"]);
    moveTab(ctx, must(ids[0]), 2); // 自分の右隣に落としても動かない
    expect(paths()).toEqual(["b.md", "a.md", "c.md"]);
  });
});

/** read_note を、指定したパスだけ release() まで止める。 */
async function gatedFixture(slowPaths: readonly VaultPath[], fail = false) {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  const f = await fixture(async (path) => {
    if (slowPaths.includes(path)) {
      reads += 1;
      await gate;
      if (fail) throw new IpcCallError("read_note", { kind: "inUse", path });
    }
    return f.mock.invoke("read_note", { path });
  });
  return { ...f, release, reads: () => reads };
}

describe("前面のタブを読み込み中の間（前のノートを操作させない）", () => {
  it("B を開いて読み込みが遅れている間は、前面のノートが無い扱いになり、完了後に B が表示される", async () => {
    const f = await gatedFixture(["b.md"]);
    const a = must((await openNote("a.md", undefined, f.ctx)).ok ? f.ctx.tabs.activeDocId : null);
    expect(frontDocId(f.ctx)).toBe(a);
    const pending = openNote("b.md", undefined, f.ctx);
    const b = must(f.ctx.tabs.activeDocId);
    expect(f.editor.shownDocId).toBe(a); // エディタには A が残っている
    expect(frontDocId(f.ctx)).toBeNull(); // A を前面のノートとして扱わない
    expect(isFrontLoading(f.ctx)).toBe(true);
    f.release();
    await pending;
    expect(f.editor.shownDocId).toBe(b);
    expect(frontDocId(f.ctx)).toBe(b);
    // A の本文は保たれている
    expect(f.editor.getText(a)).toBe("# A\n");
  });

  it("読み込み中の B をクリック・Ctrl+Tab で選んでも、A を前面のノートとして扱わない", async () => {
    const f = await gatedFixture(["b.md"]);
    await openNote("a.md", undefined, f.ctx);
    const a = must(f.ctx.tabs.activeDocId);
    const pending = openNote("b.md", undefined, f.ctx);
    const b = must(f.ctx.tabs.activeDocId);
    activateTab(f.ctx, a);
    expect(frontDocId(f.ctx)).toBe(a); // A を選び直せば A を操作できる
    activateTab(f.ctx, b); // クリックで B
    expect(f.editor.shownDocId).toBe(a);
    expect(frontDocId(f.ctx)).toBeNull();
    cycleTab(f.ctx, 1); // B → A
    expect(frontDocId(f.ctx)).toBe(a);
    cycleTab(f.ctx, 1); // Ctrl+Tab で B
    expect(frontDocId(f.ctx)).toBeNull();
    f.release();
    await pending;
    expect(f.editor.shownDocId).toBe(b);
  });

  it("読み込み中は、前面のノートへの操作（保存）を実行しない", async () => {
    const f = await gatedFixture(["b.md"]);
    await openNote("a.md", undefined, f.ctx);
    const saved: string[] = [];
    registerCommand("note.save", () => {
      saved.push(must(frontDocId(f.ctx)));
    });
    setCommandGate((id) => !(id === "note.save" && isFrontLoading(f.ctx)));
    try {
      const pending = openNote("b.md", undefined, f.ctx);
      await runCommand("note.save");
      expect(saved).toEqual([]);
      f.release();
      await pending;
      await runCommand("note.save");
      expect(saved).toEqual([f.ctx.tabs.activeDocId]);
    } finally {
      resetCommands();
    }
  });
});

describe("読み込み中のノートをもう一度開く（読み込みを共有する）", () => {
  it("2 回目以降も完了を待ち、読むのは 1 回。移動先は呼んだ順に当てはめ、最後のものが残る", async () => {
    const f = await gatedFixture(["a.md"]);
    const first = openNote("a.md", { line: 1 }, f.ctx);
    const second = openNote("a.md", { from: 2 }, f.ctx);
    const third = openNote("A.md", { from: 1, to: 3 }, f.ctx);
    f.release();
    const results = await Promise.all([first, second, third]);
    const docId = must(f.ctx.tabs.activeDocId);
    expect(results).toEqual([1, 2, 3].map(() => ({ ok: true, docId })));
    expect(f.reads()).toBe(1);
    expect(f.editor.getText(docId)).toBe("# A\n");
    expect(f.editor.revealLog.map((r) => r.target)).toEqual([{ line: 1 }, { from: 2 }, { from: 1, to: 3 }]);
    expect(f.editor.getCursor()).toEqual({ line: 1, column: 4 });
  });

  it("読み込みに失敗したら、どの呼び出しも read-failed を返し、知らせるのは 1 回", async () => {
    const f = await gatedFixture(["a.md"], true);
    const calls = [openNote("a.md", undefined, f.ctx), openNote("a.md", { line: 1 }, f.ctx)];
    f.release();
    expect(await Promise.all(calls)).toEqual([
      { ok: false, reason: "read-failed" },
      { ok: false, reason: "read-failed" },
    ]);
    expect(f.ctx.tabs.tabs).toHaveLength(0);
    expect(f.notes.filter((n) => n.level === "error")).toHaveLength(1);
    expect(f.editor.revealLog).toEqual([]);
  });

  it("待っている間にタブを閉じたら、どの呼び出しも closed を返す", async () => {
    const f = await gatedFixture(["a.md"]);
    const calls = [openNote("a.md", undefined, f.ctx), openNote("a.md", { line: 1 }, f.ctx)];
    await closeTab(f.ctx, must(f.ctx.tabs.activeDocId));
    f.release();
    expect(await Promise.all(calls)).toEqual([
      { ok: false, reason: "closed" },
      { ok: false, reason: "closed" },
    ]);
    expect(f.editor.revealLog).toEqual([]);
  });

  it("待っている間に Vault が切り替わったら、どの呼び出しも vault-changed を返す。新しい Vault では読み直す", async () => {
    const f = await gatedFixture(["a.md"]);
    const calls = [openNote("a.md", undefined, f.ctx), openNote("a.md", { line: 1 }, f.ctx)];
    resetWorkspace(f.ctx);
    // 新しい Vault で同じノートを開くと、古い読み込みを待たずに新しく読む（DocId も新しい）
    const fresh = openNote("a.md", undefined, f.ctx);
    f.release();
    expect(await Promise.all(calls)).toEqual([
      { ok: false, reason: "vault-changed" },
      { ok: false, reason: "vault-changed" },
    ]);
    const r = await fresh;
    expect(r.ok).toBe(true);
    expect(f.reads()).toBe(2);
    expect(f.ctx.tabs.tabs).toHaveLength(1);
    expect(f.editor.revealLog).toEqual([]);
  });
});
