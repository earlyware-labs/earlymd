// Vault のウィンドウへの頼み（設計書 12.6.2・12.6.6・12.6.13）と、持ち主の確かめ（設計書 12.6.10）。
// アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { beforeAll, describe, expect, it } from "vitest";
import { setEditor } from "../editor/controller";
import { StubEditorController } from "../editor/stub";
import type { VaultPath, VaultWindowRequest } from "../ipc/generated/contract";
import { setIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import { tabs } from "../stores/tabs.svelte";
import { sharedShellContext, type ShellContext } from "./context";
import { guardEditor } from "./editorSetup";
import { setUnsavedGuard } from "./guards";
import { openNote } from "./openNote";
import { loadSettings } from "./settings";
import {
  handleVaultRequest,
  listenVaultRequests,
  markVaultRequestsReady,
  processVaultRequests,
  resetVaultRequestsForTest,
} from "./vaultRequests";
import { installVaultEventHandlers, openVaultAt, restoreTabs, workspace } from "./workspace.svelte";

const editor = new StubEditorController();
const notes: string[] = [];
let ctx: ShellContext;
let mock: MockBackend;
const ROOT = "C:\\Vault\\R";

beforeAll(async () => {
  setEditor(guardEditor(editor));
  mock = new MockBackend({
    root: ROOT,
    autoIndex: false,
    files: { "a.md": "# A\n\n## 見出し\n", "b.md": "B\n", "c.md": "C\n", "d.md": "D\n" },
  });
  setIpcBackend(mock);
  ctx = { ...sharedShellContext(), notify: (_level, message) => void notes.push(message) };
  await installVaultEventHandlers();
  await loadSettings();
  expect(await openVaultAt(ROOT, ctx)).toBe(true);
});

function session(): number {
  return workspace.vault?.session ?? -1;
}

describe("Vault のウィンドウへの頼み", () => {
  it("openNote：番号が今の Vault と同じなら開いて見出しへ移り、opened を返す", async () => {
    const r: VaultWindowRequest = { kind: "openNote", id: 1, session: session(), path: "a.md", heading: "見出し", handOver: false };
    expect(await handleVaultRequest(r, ctx)).toBe("opened");
    expect(tabs.activeTab?.path).toBe("a.md");
    expect(mock.fileMode.reports.at(-1)).toEqual({ id: 1, outcome: "opened" });
  });

  it("openNote：番号が違えば開かずに stale を返して知らせる", async () => {
    const r: VaultWindowRequest = { kind: "openNote", id: 2, session: session() + 100, path: "b.md", heading: null, handOver: false };
    expect(await handleVaultRequest(r, ctx)).toBe("stale");
    expect(tabs.findByPath("b.md")).toBeNull();
    expect(notes.at(-1)).toContain("もう一度開いてください");
  });

  it("createNote：同じパスのタブがあれば作らずに前面にして failed、無ければ作って開く", async () => {
    const existing: VaultWindowRequest = { kind: "createNote", id: 3, session: session(), path: "a.md" };
    expect(await handleVaultRequest(existing, ctx)).toBe("failed");
    expect(notes.at(-1)).toContain("タブで開いています");
    const created: VaultWindowRequest = { kind: "createNote", id: 4, session: session(), path: "新しい.md" };
    expect(await handleVaultRequest(created, ctx)).toBe("opened");
    expect(mock.exists("新しい.md")).toBe(true);
    expect(tabs.activeTab?.path).toBe("新しい.md");
  });

  it("openVault：未保存の確認でやめたら cancelled、開けたら opened", async () => {
    setUnsavedGuard(() => Promise.resolve(false));
    try {
      expect(await handleVaultRequest({ kind: "openVault", id: 5, path: ROOT }, ctx)).toBe("cancelled");
    } finally {
      setUnsavedGuard(() => Promise.resolve(true));
    }
    expect(await handleVaultRequest({ kind: "openVault", id: 6, path: ROOT }, ctx)).toBe("opened");
    expect(await handleVaultRequest({ kind: "openVault", id: 7, path: "C:\\無い" }, ctx)).toBe("failed");
    expect(mock.fileMode.reports.slice(-3).map((r) => r.outcome)).toEqual(["cancelled", "opened", "failed"]);
    // 開き直したので元の Vault に戻す
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
  });

  it("createNote：作る間は Vault の切り替えを始めさせず、切り替えの途中に届いた頼みは作らずに stale", async () => {
    const before = session();
    const original = mock.invoke.bind(mock);
    let switchDuringCreate: boolean | null = null;
    mock.invoke = ((command, args) => {
      if (command === "create_note" && switchDuringCreate === null) {
        // 作る要求を送った後、応答の前に切り替えようとする → 始まらない（作る先の Vault は変わらない）
        return openVaultAt(ROOT, ctx).then((r) => {
          switchDuringCreate = r;
          return original(command, args);
        });
      }
      return original(command, args);
    }) as typeof mock.invoke;
    try {
      const r: VaultWindowRequest = { kind: "createNote", id: 41, session: before, path: "作る間の切り替え.md" };
      expect(await handleVaultRequest(r, ctx)).toBe("opened");
    } finally {
      mock.invoke = original;
    }
    expect(switchDuringCreate).toBe(false);
    expect(session()).toBe(before);
    expect(mock.exists("作る間の切り替え.md")).toBe(true);
    expect(workspace.busy).toBe(false);
    // 切り替えの途中（busy）に届いた頼みは作らない
    workspace.setBusy(true);
    try {
      const r: VaultWindowRequest = { kind: "createNote", id: 42, session: before, path: "切り替え中.md" };
      expect(await handleVaultRequest(r, ctx)).toBe("stale");
    } finally {
      workspace.setBusy(false);
    }
    expect(mock.exists("切り替え中.md")).toBe(false);
    expect(mock.fileMode.reports.at(-1)).toEqual({ id: 42, outcome: "stale" });
  });

  it("window-requests で積まれた頼みを順に受け取って行う", async () => {
    mock.fileMode.pushVaultRequest({ kind: "openNote", id: 8, session: session(), path: "c.md", heading: null, handOver: false });
    await processVaultRequests(ctx);
    expect(tabs.findByPath("c.md")).not.toBeNull();
  });
});

describe("持ち主の確かめ（設計書 12.6.10）", () => {
  it("ファイルモードのタブが持つノートはタブで開かない（引き継ぎの openNote は通す）", async () => {
    const owned = new Set(["d.md"]);
    const asked: Array<[VaultPath, boolean]> = [];
    const checking: ShellContext = {
      ...ctx,
      ownedByFileMode: (path, focus) => {
        asked.push([path, focus]);
        return Promise.resolve(owned.has(path));
      },
    };
    const r = await openNote("d.md", undefined, checking);
    expect(r).toEqual({ ok: false, reason: "file-mode" });
    expect(tabs.findByPath("d.md")).toBeNull();
    expect(asked).toEqual([["d.md", true]]);
    // 既にタブで開いているノートは確かめない
    asked.length = 0;
    await openNote("a.md", undefined, checking);
    expect(asked).toEqual([]);
    // 引き継ぎの openNote は確かめずに開く
    const handOver: VaultWindowRequest = { kind: "openNote", id: 9, session: session(), path: "d.md", heading: null, handOver: true };
    expect(await handleVaultRequest(handOver, checking)).toBe("opened");
    expect(tabs.findByPath("d.md")).not.toBeNull();
  });

  it("持ち主を確かめられなければ開かずに知らせる", async () => {
    for (const t of [...tabs.tabs]) tabs.close(t.docId);
    const failing: ShellContext = { ...ctx, ownedByFileMode: () => Promise.reject(new Error("IPC の失敗")) };
    const reads = mock.calls.filter((c) => c.command === "read_note").length;
    const r = await openNote("b.md", undefined, failing);
    expect(r.ok).toBe(false);
    expect(tabs.findByPath("b.md")).toBeNull();
    expect(mock.calls.filter((c) => c.command === "read_note").length).toBe(reads);
    expect(notes.at(-1)).toContain("確かめられない");
  });

  it("タブの復元：持ち主を確かめられなかったタブは開かず、残りの順と前面の選び方は保つ", async () => {
    for (const t of [...tabs.tabs]) tabs.close(t.docId);
    const checking: ShellContext = {
      ...ctx,
      ownedByFileMode: (path) => (path === "b.md" ? Promise.reject(new Error("IPC の失敗")) : Promise.resolve(false)),
    };
    await restoreTabs(
      { version: 1, openTabs: ["a.md", "b.md", "c.md"], activeTab: "b.md", expandedFolders: [], fileSortOrder: "nameAsc", tagSortOrder: "nameAsc" },
      checking,
    );
    expect(tabs.tabs.map((t) => t.path)).toEqual(["a.md", "c.md"]);
    expect(tabs.activeTab?.path).toBe("c.md");
    expect(notes.at(-1)).toContain("確かめられなかった");
  });

  it("タブの復元：応答が遅れても・逆の順でも保存された順に並び、飛ばした前面のタブの代わりに次のタブを前面にする", async () => {
    for (const t of [...tabs.tabs]) tabs.close(t.docId);
    const delays: Record<string, number> = { "a.md": 30, "b.md": 0, "c.md": 15, "d.md": 5 };
    const checking: ShellContext = {
      ...ctx,
      ownedByFileMode: (path) =>
        new Promise((resolve) => setTimeout(() => resolve(path === "b.md"), delays[path] ?? 0)),
    };
    await restoreTabs(
      { version: 1, openTabs: ["a.md", "b.md", "c.md", "d.md"], activeTab: "b.md", expandedFolders: [], fileSortOrder: "nameAsc", tagSortOrder: "nameAsc" },
      checking,
    );
    expect(tabs.tabs.map((t) => t.path)).toEqual(["a.md", "c.md", "d.md"]);
    expect(tabs.activeTab?.path).toBe("c.md");
  });
});

describe("起動の間に届いた頼み", () => {
  it("初期化が終わる前の合図では処理せず、終わったら列を取り直して到着順に行う", async () => {
    for (const t of [...tabs.tabs]) tabs.close(t.docId);
    resetVaultRequestsForTest();
    await listenVaultRequests();
    mock.fileMode.pushVaultRequest({ kind: "openNote", id: 51, session: session(), path: "c.md", heading: null, handOver: false });
    mock.fileMode.pushVaultRequest({ kind: "openNote", id: 52, session: session(), path: "a.md", heading: null, handOver: false });
    await new Promise((r) => setTimeout(r, 30));
    // 初期化の前：まだ開かない（最後の Vault の復元と順に行うため）
    expect(tabs.tabs).toHaveLength(0);
    await markVaultRequestsReady(ctx);
    expect(tabs.tabs.map((t) => t.path)).toEqual(["c.md", "a.md"]);
    expect(mock.fileMode.reports.slice(-2)).toEqual([
      { id: 51, outcome: "opened" },
      { id: 52, outcome: "opened" },
    ]);
  });
});
