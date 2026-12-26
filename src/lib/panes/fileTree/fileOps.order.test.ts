// ファイル操作の待ちの間に Vault が切り替わったときのテスト（E2。契約 frontend.md 2.5・2.6）。
// 応答を止められる送り先（testing/deferredBackend.ts）で「IPC・確認を待つ間に resetWorkspace と別の Vault を開く」順序を作り、
// 旧 Vault の操作が新しい Vault の同じ相対パスを変更しないこと、新しい Vault のツリー・選択・開いているフォルダ・タブを
// 変えないことを確かめる。
import { describe, expect, it } from "vitest";
import { StubEditorController } from "../../editor/stub";
import type { CommandName, FileEntry } from "../../ipc/generated/contract";
import { onEvent, setIpcBackend } from "../../ipc/ipc";
import { MockBackend } from "../../ipc/mock/mockBackend";
import { DocumentsStore } from "../../stores/documents.svelte";
import { resetWorkspace } from "../../stores/relocate";
import { TabsStore } from "../../stores/tabs.svelte";
import { openNote } from "../../shell/openNote";
import type { DocId } from "../../stores/tabs.svelte";
import { createFolderIn, createNoteIn, relocateEntry, trashEntry, type FileOpsContext } from "./fileOps";
import { DeferredBackend } from "./testing/deferredBackend";
import { FileTreeStore } from "./treeState.svelte";

/** 切り替えた先の Vault B の一覧（Vault A と同じ相対パスを含む） */
const VAULT_B: FileEntry[] = [
  { path: "メモ.md", kind: "note", modified: null, created: null },
  { path: "仕事", kind: "folder", modified: null, created: null },
  { path: "仕事/会議.md", kind: "note", modified: null, created: null },
  { path: "空", kind: "folder", modified: null, created: null },
];

interface Fixture {
  readonly ctx: FileOpsContext;
  readonly mock: MockBackend;
  readonly backend: DeferredBackend;
  readonly tree: FileTreeStore;
  readonly notes: string[];
  /** 確認ダイアログの答え（保留したいときは Promise を差し替える） */
  ask: () => Promise<boolean>;
  /** 未保存の確認（confirmLeave）の答え */
  leave: () => Promise<boolean>;
}

async function fixture(): Promise<Fixture> {
  const mock = new MockBackend({
    root: "C:\\v",
    files: { "メモ.md": "メモ\n", "仕事/会議.md": "# 会議\n", "ようこそ.md": "[[メモ]]\n", "空": null },
    autoIndex: false,
  });
  const backend = new DeferredBackend(mock);
  setIpcBackend(backend);
  const opened = await mock.invoke("open_vault", { path: "C:\\v" });
  mock.completeIndexing();
  const tree = new FileTreeStore();
  tree.reset(opened.entries);
  await onEvent("vault-changed", (p) => tree.applyChanges(p.changes));
  const f: Fixture = {
    mock,
    backend,
    tree,
    notes: [],
    ask: () => Promise.resolve(true),
    leave: () => Promise.resolve(true),
    ctx: undefined as unknown as FileOpsContext,
  };
  const ctx: FileOpsContext = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor: new StubEditorController(),
    readNote: (path) => mock.invoke("read_note", { path }),
    notify: (_level, message) => f.notes.push(message),
    tree,
    ask: () => f.ask(),
    confirmLeave: () => f.leave(),
    vaultOpen: () => true,
  };
  (f as { ctx: FileOpsContext }).ctx = ctx;
  return f;
}

/** Vault A を閉じて Vault B を開いたことにする（E1 の openVaultAt と同じく resetWorkspace で世代を進め、ツリーを作り直す）。 */
function switchToVaultB(f: Fixture): { entries: string[]; selected: string | null; expanded: string[] } {
  resetWorkspace(f.ctx);
  f.tree.reset(VAULT_B);
  f.tree.select("仕事/会議.md");
  f.tree.setExpanded("仕事", true);
  return snapshot(f);
}

function snapshot(f: Fixture): { entries: string[]; selected: string | null; expanded: string[] } {
  return {
    entries: f.tree.entries.map((e) => `${e.kind}:${e.path}`).sort(),
    selected: f.tree.selected,
    expanded: [...f.tree.expandedFolders],
  };
}

function called(f: Fixture, command: CommandName): boolean {
  return f.mock.calls.some((c) => c.command === command);
}

describe("待つ間に Vault が切り替わったら、旧 Vault の操作は新しい Vault を変えない", () => {
  it("移動：preview_rename を待つ間に切り替わったら rename_entry を呼ばない（確認も出さない）", async () => {
    const f = await fixture();
    let asked = 0;
    f.ask = () => {
      asked++;
      return Promise.resolve(true);
    };
    f.backend.hold("preview_rename");
    const op = relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    await f.backend.waitForHeld("preview_rename");
    const b = switchToVaultB(f);
    f.backend.release("preview_rename");
    expect(await op).toEqual({ ok: false, reason: "vault-changed" });
    expect(called(f, "rename_entry")).toBe(false);
    expect(asked).toBe(0);
    expect(f.mock.exists("メモ.md")).toBe(true);
    expect(snapshot(f)).toEqual(b);
    expect(f.ctx.tabs.reservationsTouching("メモ.md")).toHaveLength(0);
  });

  it("移動：確認ダイアログの間に切り替わったら rename_entry を呼ばない", async () => {
    const f = await fixture();
    let answer: (ok: boolean) => void = () => {};
    f.ask = () => new Promise((r) => (answer = r));
    const op = relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx); // ようこそ.md から 1 件のリンクがあるので確認が出る
    await new Promise((r) => setTimeout(r, 0));
    const b = switchToVaultB(f);
    answer(true);
    expect(await op).toEqual({ ok: false, reason: "vault-changed" });
    expect(called(f, "rename_entry")).toBe(false);
    expect(snapshot(f)).toEqual(b);
  });

  it("移動：rename_entry の応答を待つ間に切り替わったら、確定（commit）できないのでツリー・選択・開いているフォルダを変えない", async () => {
    const f = await fixture();
    f.backend.hold("rename_entry");
    const op = relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    await f.backend.waitForHeld("rename_entry");
    const b = switchToVaultB(f);
    f.backend.release("rename_entry");
    expect(await op).toEqual({ ok: false, reason: "vault-changed" });
    expect(snapshot(f)).toEqual(b);
    expect(f.ctx.tabs.reservationsTouching("メモ.md")).toHaveLength(0);
  });

  it("ノートの作成：応答を待つ間に切り替わったら、新しいツリー・タブを変えない", async () => {
    const f = await fixture();
    f.backend.hold("create_note");
    const op = createNoteIn("仕事", "議事録", f.ctx);
    await f.backend.waitForHeld("create_note");
    const b = switchToVaultB(f);
    f.backend.release("create_note");
    expect(await op).toBeNull();
    expect(snapshot(f)).toEqual(b);
    expect(f.ctx.tabs.tabs).toHaveLength(0);
    expect(called(f, "read_note")).toBe(false);
  });

  it("フォルダの作成：応答を待つ間に切り替わったら、新しいツリーを変えない", async () => {
    const f = await fixture();
    f.backend.hold("create_folder");
    const op = createFolderIn("", "新しい", f.ctx);
    await f.backend.waitForHeld("create_folder");
    const b = switchToVaultB(f);
    f.backend.release("create_folder");
    expect(await op).toBeNull();
    expect(snapshot(f)).toEqual(b);
  });

  it("削除：確認の間に切り替わったら trash_entry を呼ばない", async () => {
    const f = await fixture();
    let answer: (ok: boolean) => void = () => {};
    f.ask = () => new Promise((r) => (answer = r));
    const op = trashEntry("メモ.md", f.ctx);
    await new Promise((r) => setTimeout(r, 0));
    const b = switchToVaultB(f);
    answer(true);
    expect(await op).toEqual({ ok: false, reason: "vault-changed" });
    expect(called(f, "trash_entry")).toBe(false);
    expect(f.mock.exists("メモ.md")).toBe(true);
    expect(snapshot(f)).toEqual(b);
  });

  it("削除：応答を待つ間に切り替わったら、新しいツリーを変えない（送れなかった知らせだけは出す）", async () => {
    const f = await fixture();
    f.mock.setTrashOutcome("メモ.md", { status: "notTrashed", reason: { kind: "inUse" } });
    f.backend.hold("trash_entry");
    const op = trashEntry("メモ.md", f.ctx);
    await f.backend.waitForHeld("trash_entry");
    const b = switchToVaultB(f);
    f.backend.release("trash_entry");
    expect(await op).toEqual({ ok: false, reason: "vault-changed" });
    expect(snapshot(f)).toEqual(b);
    expect(f.notes.at(-1)).toContain("（前に開いていたノート保管フォルダ）");
  });

  it("成功した削除の応答でも、切り替わった後なら新しい Vault の同じパスをツリーから消さない", async () => {
    const f = await fixture();
    f.backend.hold("trash_entry");
    const op = trashEntry("メモ.md", f.ctx);
    await f.backend.waitForHeld("trash_entry");
    const b = switchToVaultB(f);
    f.backend.release("trash_entry");
    await op;
    expect(snapshot(f)).toEqual(b);
    expect(f.tree.find("メモ.md")).not.toBeNull();
  });
});

async function openTab(f: Fixture, path: string): Promise<DocId> {
  const r = await openNote(path, undefined, f.ctx);
  if (!r.ok) throw new Error(`開けません：${path}`);
  return r.docId;
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 0));
  if (!cond()) throw new Error("条件を満たしません");
}

/** confirmLeave を保留にし、呼ばれたかと答える関数を返す。 */
function holdLeave(f: Fixture): { called: () => boolean; answer: (ok: boolean) => void } {
  let called = false;
  let answer: (ok: boolean) => void = () => {};
  f.leave = () => {
    called = true;
    return new Promise((r) => (answer = r));
  };
  return { called: () => called, answer: (ok) => answer(ok) };
}

describe("移動と削除の競合（未保存の確認を待つ間に、同じ対象の移動が進む）", () => {
  it("確認の間に移動が始まり rename_entry の応答待ちなら、タブを閉じずに busy で中止する（trash_entry を呼ばない）", async () => {
    const f = await fixture();
    const doc = await openTab(f, "メモ.md");
    f.backend.hold("preview_rename");
    const move = relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    await f.backend.waitForHeld("preview_rename");
    const leave = holdLeave(f);
    const trash = trashEntry("メモ.md", f.ctx);
    await until(leave.called);
    f.backend.hold("rename_entry");
    f.backend.release("preview_rename");
    await f.backend.waitForHeld("rename_entry");
    leave.answer(true);
    expect(await trash).toEqual({ ok: false, reason: "busy" });
    expect(called(f, "trash_entry")).toBe(false);
    expect(f.ctx.tabs.get(doc)).not.toBeNull();
    f.backend.release("rename_entry");
    expect(await move).toEqual({ ok: true, to: "空/メモ.md" });
    expect(f.ctx.tabs.get(doc)?.path).toBe("空/メモ.md");
    expect(f.mock.exists("空/メモ.md")).toBe(true);
  });

  it("確認の間に対象の移動が終わっていたら、移動先のタブを閉じず、送らない", async () => {
    const f = await fixture();
    const doc = await openTab(f, "メモ.md");
    f.backend.hold("preview_rename");
    const move = relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    await f.backend.waitForHeld("preview_rename");
    const leave = holdLeave(f);
    const trash = trashEntry("メモ.md", f.ctx);
    await until(leave.called);
    f.backend.release("preview_rename");
    expect((await move).ok).toBe(true);
    leave.answer(true);
    expect(await trash).toEqual({ ok: false, reason: "changed" });
    expect(called(f, "trash_entry")).toBe(false);
    expect(f.ctx.tabs.get(doc)?.path).toBe("空/メモ.md");
    expect(f.mock.exists("空/メモ.md")).toBe(true);
  });

  it("フォルダの削除の確認の間に、中のノートがフォルダの外へ移動したら、そのタブは閉じない", async () => {
    const f = await fixture();
    const doc = await openTab(f, "仕事/会議.md");
    const leave = holdLeave(f);
    const trash = trashEntry("仕事", f.ctx);
    await until(leave.called);
    f.leave = () => Promise.resolve(true);
    expect((await relocateEntry("仕事/会議.md", "空/会議.md", "move", f.ctx)).ok).toBe(true);
    leave.answer(true);
    expect((await trash).ok).toBe(true);
    expect(f.mock.exists("仕事")).toBe(false);
    expect(f.ctx.tabs.get(doc)?.path).toBe("空/会議.md");
  });

  it("確認の間に対象の中で新しく開かれたノートは、もう一度確認してから閉じる", async () => {
    const f = await fixture();
    await openTab(f, "仕事/会議.md");
    const leave = holdLeave(f);
    const trash = trashEntry("仕事", f.ctx);
    await until(leave.called);
    f.mock.externalWrite("仕事/後から.md", "x");
    f.tree.applyChanges([{ type: "created", path: "仕事/後から.md", kind: "note", origin: "external", modified: null, created: null }]);
    const later = await openTab(f, "仕事/後から.md");
    const asked: DocId[][] = [];
    f.leave = () => Promise.resolve(true);
    const orig = f.ctx.confirmLeave;
    (f.ctx as { confirmLeave: FileOpsContext["confirmLeave"] }).confirmLeave = (ids, reason) => {
      asked.push([...ids]);
      return orig(ids, reason);
    };
    leave.answer(true);
    expect((await trash).ok).toBe(true);
    expect(asked).toEqual([[later]]);
    expect(f.ctx.tabs.tabs).toHaveLength(0);
  });
});
