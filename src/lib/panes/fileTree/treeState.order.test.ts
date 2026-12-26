// ファイルツリーの初期の一覧とイベントの境界（E2。ipc.md 6 章の vault-changed・vault-rescan）と、
// Vault ごとの状態の保存の結合（E1 の openTabs・activeTab と E2 の expandedFolders）のテスト。
// E1 の openVaultAt を実際に通し、応答を止められる送り先（testing/deferredBackend.ts）で順序を作る。
// アプリ全体の Vault の状態（workspace）を使うので、テストは順に Vault を開き直す。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { StubEditorController } from "../../editor/stub";
import { ipc, setIpcBackend } from "../../ipc/ipc";
import { MockBackend } from "../../ipc/mock/mockBackend";
import { openNote } from "../../shell/openNote";
import type { ShellContext } from "../../shell/context";
import { flushVaultState, openVaultAt, saveOpenTabs, updateVaultState, workspace } from "../../shell/workspace.svelte";
import { DocumentsStore } from "../../stores/documents.svelte";
import { TabsStore } from "../../stores/tabs.svelte";
import { DeferredBackend } from "./testing/deferredBackend";
import { FileTreeStore, installFileTree } from "./treeState.svelte";

const ROOT = "C:\\v";
let mock: MockBackend;
let backend: DeferredBackend;
let ctx: ShellContext;
let uninstall: () => void = () => {};

beforeAll(() => {
  mock = new MockBackend({
    root: ROOT,
    files: { "メモ.md": "メモ\n", "仕事/会議.md": "# 会議\n", "仕事/資料.md": "資料\n", "空": null },
    autoIndex: false,
  });
  backend = new DeferredBackend(mock);
  setIpcBackend(backend);
  ctx = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor: new StubEditorController(),
    readNote: (path) => ipc.readNote(path),
    notify: () => {},
  };
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
});

/** ディスク（モック）の今の一覧（モックを開き直して取るので、モックの番号 session が 1 進む。最後に呼ぶこと）。 */
async function diskEntries(): Promise<string[]> {
  const listed = await mock.invoke("open_vault", { path: ROOT }); // モックの一覧を取るだけ（イベントは起きない）
  return listed.entries.map((e) => `${e.kind}:${e.path}`).sort();
}

function treeEntries(store: FileTreeStore): string[] {
  return store.entries.map((e) => `${e.kind}:${e.path}`).sort();
}

/** 新しいツリーを、アプリと同じく Vault ごとの状態に開いているフォルダを保存するようにして、イベントにつなぐ。 */
async function install(): Promise<FileTreeStore> {
  const store = new FileTreeStore((folders) => {
    void updateVaultState({ expandedFolders: [...folders] }).catch(() => {});
  });
  uninstall = await installFileTree(store);
  return store;
}

/** setOpened が呼ばれるまでマイクロタスクを進める。 */
async function untilOpened(count: number): Promise<void> {
  for (let i = 0; i < 1000 && workspace.openCount < count; i++) await Promise.resolve();
  if (workspace.openCount < count) throw new Error("Vault が開きません");
}

describe("初期の一覧とイベントの境界", () => {
  it("open_vault の一覧を作った後・結果を受け取る前のイベントをため、初期の一覧に順に当てはめる", async () => {
    const store = await install();
    backend.hold("open_vault");
    const p = openVaultAt(ROOT, ctx);
    await backend.waitForHeld("open_vault");
    mock.externalWrite("新規/a.md", "a");
    mock.externalRemove("メモ.md");
    mock.externalRename("仕事/会議.md", "仕事/議事.md");
    backend.release("open_vault");
    expect(await p).toBe(true);
    expect(treeEntries(store)).toEqual(await diskEntries());
    expect(store.find("新規/a.md")).not.toBeNull();
    expect(store.find("メモ.md")).toBeNull();
  });

  it("結果を受け取った直後（setOpened の後、Vault ごとの状態を読む前）のイベントも消えない", async () => {
    const store = await install();
    const opened = workspace.openCount;
    backend.hold("get_vault_state");
    const p = openVaultAt(ROOT, ctx);
    await untilOpened(opened + 1);
    mock.externalWrite("直後.md", "x");
    mock.externalRename("仕事", "業務");
    await backend.waitForHeld("get_vault_state");
    mock.externalRemove("新規");
    backend.release("get_vault_state");
    expect(await p).toBe(true);
    expect(treeEntries(store)).toEqual(await diskEntries());
    expect(store.find("業務/資料.md")).not.toBeNull();
  });

  it("開く途中に届いた再走査の完了（vault-rescan の finished）も、届いた順に当てはめる", async () => {
    const store = await install();
    backend.hold("open_vault");
    const p = openVaultAt(ROOT, ctx);
    await backend.waitForHeld("open_vault");
    mock.startRescan();
    mock.externalWrite("再走査中.md", "x");
    mock.finishRescan();
    mock.externalWrite("再走査後.md", "y");
    backend.release("open_vault");
    expect(await p).toBe(true);
    expect(treeEntries(store)).toEqual(await diskEntries());
    expect(store.find("再走査後.md")).not.toBeNull();
  });

  it("setOpened の直後に届いた再走査の完了も当てはめる", async () => {
    const store = await install();
    const opened = workspace.openCount;
    const p = openVaultAt(ROOT, ctx);
    await untilOpened(opened + 1);
    mock.startRescan();
    mock.externalRemove("再走査中.md");
    mock.finishRescan();
    expect(await p).toBe(true);
    expect(treeEntries(store)).toEqual(await diskEntries());
  });

  it("開けなかったら、開く途中に届いたイベントは捨てる（次に開いたときは新しい一覧から始める）", async () => {
    const store = await install();
    mock.failNext("open_vault", { kind: "accessDenied", path: ROOT });
    backend.hold("open_vault");
    const p = openVaultAt(ROOT, ctx);
    await backend.waitForHeld("open_vault");
    mock.externalWrite("失敗中.md", "x"); // モックの Vault は開いたままなので届く
    backend.release("open_vault");
    expect(await p).toBe(false);
    expect(store.entries).toEqual([]);
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    expect(treeEntries(store)).toEqual(await diskEntries());
  });
});

describe("Vault ごとの状態の保存の結合（E1 のタブと E2 の開いているフォルダ）", () => {
  it("タブの保存とフォルダの開閉の保存を交互に行っても、互いの値を消さない", async () => {
    const store = await install();
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    await openNote("再走査後.md", undefined, ctx);
    const pending: Promise<unknown>[] = [];
    pending.push(saveOpenTabs(ctx));
    store.setExpanded("業務", true);
    await openNote("業務/資料.md", undefined, ctx);
    pending.push(saveOpenTabs(ctx));
    store.setExpanded("空", true);
    pending.push(saveOpenTabs(ctx));
    store.setExpanded("業務", false);
    await Promise.all(pending);
    await flushVaultState(ctx);
    const state = await ipc.getVaultState();
    expect(state.openTabs).toEqual(["再走査後.md", "業務/資料.md"]);
    expect(state.activeTab).toBe("業務/資料.md");
    expect(state.expandedFolders).toEqual(["空"]);
  });

  it("Vault ごとの状態の読み込みが遅れても、前回のフォルダとタブを戻し、その間に開いたフォルダも残して保存する", async () => {
    const store = await install();
    store.collapseAll();
    store.setExpanded("業務", true); // 開き直したときに戻るはずの状態
    await flushVaultState(ctx);
    expect((await ipc.getVaultState()).expandedFolders).toEqual(["業務"]);

    backend.hold("get_vault_state");
    const p = openVaultAt(ROOT, ctx);
    await backend.waitForHeld("get_vault_state");
    expect(store.expandedFolders).toEqual([]); // 開き直したので閉じた状態から
    store.setExpanded("空", true); // 読み込みを待つ間に利用者が開いた
    backend.release("get_vault_state");
    expect(await p).toBe(true);
    expect(store.expandedFolders).toEqual(["業務", "空"]);
    expect(ctx.tabs.tabs.map((t) => t.path)).toEqual(["再走査後.md", "業務/資料.md"]);
    await flushVaultState(ctx);
    const state = await ipc.getVaultState();
    expect(state.expandedFolders).toEqual(["業務", "空"]);
    expect(state.openTabs).toEqual(["再走査後.md", "業務/資料.md"]);
  });
});

describe("前の Vault のイベントを混ぜない（Vault の番号 session。ipc.md 6 章）", () => {
  it("open_vault の処理が始まる前（opening 中）に届いた前の Vault の vault-changed・vault-rescan の finished は捨てる", async () => {
    const store = await install();
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    const oldSession = mock.session;
    const existing = store.entries.find((e) => e.kind === "note");
    if (!existing) throw new Error("ノートがありません");
    backend.hold("open_vault", { beforeRun: true }); // Rust がまだ新しい Vault を開いていない区間
    const p = openVaultAt(ROOT, ctx);
    await backend.waitForHeld("open_vault");
    mock.emitEvent("vault-changed", {
      session: oldSession,
      changes: [
        { type: "removed", path: existing.path, kind: "note", origin: "external" },
        { type: "created", path: "旧/幽霊.md", kind: "note", origin: "external", modified: null, created: null },
      ],
    });
    mock.emitEvent("vault-rescan", { phase: "finished", session: oldSession, entries: [] });
    backend.release("open_vault");
    expect(await p).toBe(true);
    expect(mock.session).toBe(oldSession + 1);
    expect(treeEntries(store)).toEqual(await diskEntries());
    expect(store.find(existing.path)).not.toBeNull();
    expect(store.find("旧/幽霊.md")).toBeNull();
  });

  it("開いた後に届いた、番号の違うイベントも捨てる（番号が同じものだけ当てはめる）", async () => {
    const store = await install();
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    const current = workspace.vault?.session ?? 0;
    expect(mock.session).toBe(current);
    const before = treeEntries(store);
    mock.emitEvent("vault-changed", {
      session: current - 1,
      changes: [{ type: "created", path: "古い.md", kind: "note", origin: "external", modified: null, created: null }],
    });
    mock.emitEvent("vault-rescan", { phase: "finished", session: current - 1, entries: [] });
    expect(treeEntries(store)).toEqual(before);
    mock.externalWrite("新しい.md", "x"); // 今の番号で届く
    expect(store.find("新しい.md")).not.toBeNull();
  });
});
