// Vault を開く・切り替える流れ（設計書 12.3、契約 frontend.md 2.6・ipc.md 3.6）。
// アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setEditor } from "../editor/controller";
import { createAppEditorHooks, guardEditor } from "./editorSetup";
import { vaultSwitching } from "./switching.svelte";
import { StubEditorController } from "../editor/stub";
import type { CommandArgs, CommandResult, IpcBackend, Unlisten } from "../ipc/backend";
import type { CommandName, EventName, EventPayloads, SaveAttachmentArgs, VaultPath } from "../ipc/generated/contract";
import { setIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import { documents } from "../stores/documents.svelte";
import { indexCache, IndexCacheStore } from "../stores/indexCache.svelte";
import { tabs } from "../stores/tabs.svelte";
import { activateTab, moveTab } from "./tabActions";
import { sharedShellContext, type ShellContext } from "./context";
import { setUnsavedGuard } from "./guards";
import { openNote } from "./openNote";
import { loadSettings, resetSettingsCache } from "./settings";
import {
  currentVaultState,
  flushVaultState,
  IndexStatusTracker,
  installVaultEventHandlers,
  notifyRestored,
  openVaultAt,
  saveOpenTabs,
  updateVaultState,
  workspace,
} from "./workspace.svelte";

const editor = new StubEditorController();
const notes: { level: string; message: string; details: readonly string[] }[] = [];
let ctx: ShellContext;
let unlisten: () => void = () => {};

const ROOT_A = "C:\\Vault\\A";
const ROOT_B = "C:\\Vault\\B";
let mock: MockBackend;

beforeAll(async () => {
  setEditor(guardEditor(editor));
  mock = new MockBackend({
    root: ROOT_A,
    autoIndex: false,
    files: {
      "a.md": "# A\n",
      "b.md": "B\n",
      "仕事/.会議.md.k3j9.tmp": "書きかけ",
      "仕事/会議.md": "会議\n",
    },
  });
  setIpcBackend(mock);
  ctx = {
    ...sharedShellContext(),
    notify: (level, message, options) => notes.push({ level, message, details: options?.details ?? [] }),
  };
  unlisten = await installVaultEventHandlers();
  await loadSettings();
});

afterAll(() => {
  unlisten();
  resetSettingsCache();
});

describe("Vault を開く", () => {
  it("開くと Vault 名・ファイル一覧を持ち、索引は作成中になる。残ったファイルを知らせる", async () => {
    expect(await openVaultAt(ROOT_A, ctx)).toBe(true);
    expect(workspace.vault?.name).toBe("A");
    expect(workspace.entries.some((e) => e.path === "a.md")).toBe(true);
    expect(indexCache.status).toBe("building");
    const leftover = notes.find((n) => n.level === "warning");
    expect(leftover?.message).toContain("残った一時ファイル・バックアップ");
    expect(leftover?.message).toContain("削除しません");
    expect(leftover?.details).toEqual(["仕事/.会議.md.k3j9.tmp（仕事/会議.md の一時ファイル）"]);
  });

  it("エディタに渡す EditorHooks の vaultRoot は、開いている Vault のフォルダを返す（契約 3.5。D3 の画像）", () => {
    // 前のテストで ROOT_A を開いている
    const hooks = createAppEditorHooks();
    expect(hooks.vaultRoot()).toBe(workspace.vault?.root ?? null);
    expect(hooks.vaultRoot()).toBe(ROOT_A);
  });

  it("最後に開いた Vault を設定に保存する", async () => {
    await new Promise((r) => setTimeout(r, 0));
    const { settings } = await mock.invoke("get_settings", null);
    expect(settings.lastVault).toBe(ROOT_A);
  });

  it("index-ready で索引が使えるようになり、再走査の間は rescanning になる", () => {
    mock.completeIndexing();
    expect(indexCache.status).toBe("ready");
    mock.startRescan();
    expect(indexCache.status).toBe("rescanning");
    mock.finishRescan();
    expect(indexCache.status).toBe("ready");
  });

  it("vault-changed で索引のキャッシュを捨てる", () => {
    const gen = indexCache.generation;
    mock.externalWrite("b.md", "変更\n");
    expect(indexCache.generation).toBeGreaterThan(gen);
  });

  it("違う Vault の番号（session）の vault-changed・vault-rescan は無視する（C2）", () => {
    const other = mock.session + 1000;
    const gen = indexCache.generation;
    mock.emitEvent("vault-changed", {
      session: other,
      changes: [{ type: "created", path: "z.md", kind: "note", origin: "external", modified: null, created: null }],
    });
    expect(indexCache.generation).toBe(gen);
    mock.emitEvent("vault-rescan", { phase: "started", session: other, reason: { kind: "overflow" } });
    expect(indexCache.status).toBe("ready");
    // 開いている Vault の番号なら当てはめる
    mock.emitEvent("vault-rescan", { phase: "started", session: mock.session, reason: { kind: "overflow" } });
    expect(indexCache.status).toBe("rescanning");
    mock.emitEvent("vault-rescan", { phase: "finished", session: other, entries: [] });
    expect(indexCache.status).toBe("rescanning");
    mock.emitEvent("vault-rescan", { phase: "finished", session: mock.session, entries: [] });
    expect(indexCache.status).toBe("ready");
  });

  it("開いているタブを Vault ごとの状態に保存し、開き直すと復元する", async () => {
    await openNote("a.md", undefined, ctx);
    await openNote("仕事/会議.md", undefined, ctx);
    const a = tabs.findByPath("a.md");
    if (!a) throw new Error("開けません");
    tabs.activate(a.docId);
    await saveOpenTabs(ctx);
    const state = await mock.invoke("get_vault_state", null);
    expect(state.openTabs).toEqual(["a.md", "仕事/会議.md"]);
    expect(state.activeTab).toBe("a.md");

    // 開き直す（同じ Vault）：タブを閉じてから、保存していたタブを復元する
    mock.externalRemove("仕事/会議.md");
    notes.length = 0;
    expect(await openVaultAt(ROOT_A, ctx)).toBe(true);
    expect(tabs.tabs.map((t) => t.path)).toEqual(["a.md"]);
    expect(tabs.activeTab?.path).toBe("a.md");
    expect(editor.shownDocId).toBe(tabs.activeDocId);
    expect(notes.find((n) => n.message.includes("開けなかった"))?.details).toEqual(["仕事/会議.md"]);
  });
});

describe("残ったバックアップから元に戻したノートの通知（設計書 8.3。F1）", () => {
  it("戻したノートと戻したバックアップを示し、新しい版が一時ファイルに残っている場合があると知らせる。無ければ何も出さない", () => {
    const got: { level: string; message: string; details: readonly string[] }[] = [];
    const notify: ShellContext["notify"] = (level, message, options) => void got.push({ level, message, details: options?.details ?? [] });
    notifyRestored([], { notify });
    expect(got).toEqual([]);
    notifyRestored([{ path: "仕事/会議.md", backup: "仕事/.会議.md.k3j9.bak" }], { notify });
    expect(got).toHaveLength(1);
    expect(got[0].level).toBe("warning");
    expect(got[0].message).toContain("最後に保存した版（バックアップ）を元の名前に戻しました");
    expect(got[0].message).toContain("一時ファイル");
    expect(got[0].details).toEqual(["仕事/会議.md（仕事/.会議.md.k3j9.bak から戻しました）"]);
  });
});

describe("Vault の切り替え（契約 2.6）", () => {
  it("未保存の確認で取りやめたら、今の Vault のまま", async () => {
    const docId = tabs.activeDocId;
    if (docId === null) throw new Error("タブがありません");
    documents.markEdited(docId);
    setUnsavedGuard((ids) => Promise.resolve(!ids.some((id) => documents.get(id)?.editVersion)));
    try {
      expect(await openVaultAt(ROOT_B, ctx)).toBe(false);
      expect(workspace.vault?.root).toBe(ROOT_A);
      expect(tabs.tabs).toHaveLength(1);
    } finally {
      setUnsavedGuard(() => Promise.resolve(true));
    }
  });

  it("切り替えると、タブ・保存状態・エディタのノートを消し、Vault の世代を進める。開けなければ知らせる", async () => {
    const gen = tabs.vaultGeneration;
    const docId = tabs.activeDocId;
    if (docId === null) throw new Error("タブがありません");
    notes.length = 0;
    // モックは ROOT_A しか開けないので、ROOT_B は notFound になる
    expect(await openVaultAt(ROOT_B, ctx)).toBe(false);
    expect(tabs.tabs).toHaveLength(0);
    expect(tabs.vaultGeneration).toBe(gen + 1);
    expect(documents.get(docId)).toBeNull();
    expect(editor.hasDocument(docId)).toBe(false);
    expect(workspace.vault).toBeNull();
    expect(indexCache.status).toBe("closed");
    expect(notes).toEqual([
      { level: "error", message: `ノート保管フォルダを開けませんでした：見つかりません：${ROOT_B}`, details: [] },
    ]);
  });
});

describe("IndexStatusTracker", () => {
  it("初回の索引の前に再走査が終わっても ready にしない", () => {
    const cache = new IndexCacheStore();
    const t = new IndexStatusTracker(cache);
    t.opened(false);
    t.rescanStarted();
    t.rescanFinished();
    expect(cache.status).toBe("building");
    t.rescanStarted();
    t.indexReady();
    expect(cache.status).toBe("rescanning");
    t.rescanFinished();
    expect(cache.status).toBe("ready");
    t.closed();
    expect(cache.status).toBe("closed");
  });
});

/**
 * 2 つの Vault を持つ送り先（open_vault の path で、どちらのモックに送るかを切り替える）。
 * holdVaultState() の間は get_vault_state の応答を止める。
 */
class TwoVaults implements IpcBackend {
  #current: MockBackend;
  #hold: Promise<void> | null = null;
  #release: () => void = () => {};
  #setHold: Promise<void> | null = null;
  /** set_vault_state を止めている間に、届いた書き込みがあるか */
  setPending = false;

  constructor(readonly vaults: Readonly<Record<string, MockBackend>>, first: MockBackend) {
    this.#current = first;
  }

  holdVaultState(): () => void {
    this.#hold = new Promise((resolve) => (this.#release = resolve));
    return () => {
      this.#hold = null;
      this.#release();
    };
  }

  /** set_vault_state の応答を止める（戻り値を呼ぶと流す）。 */
  holdSetVaultState(): () => void {
    let release: () => void = () => {};
    this.#setHold = new Promise((resolve) => (release = resolve));
    return () => {
      this.#setHold = null;
      release();
    };
  }

  async invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
    if (command === "set_vault_state" && this.#setHold) {
      const target = this.#current;
      this.setPending = true;
      await this.#setHold;
      this.setPending = false;
      return target.invoke(command, args);
    }
    if (command === "open_vault") {
      const next = this.vaults[(args as CommandArgs<"open_vault">).path];
      if (next) this.#current = next;
    }
    if (command === "get_vault_state" && this.#hold) {
      const target = this.#current;
      await this.#hold;
      return target.invoke(command, args);
    }
    return this.#current.invoke(command, args);
  }

  saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array): Promise<VaultPath> {
    return this.#current.saveAttachment(args, bytes);
  }

  async listen<E extends EventName>(event: E, handler: (payload: EventPayloads[E]) => void): Promise<Unlisten> {
    const offs = await Promise.all(Object.values(this.vaults).map((m) => m.listen(event, handler)));
    return () => offs.forEach((off) => off());
  }
}

describe("Vault ごとの状態の保存（切り替え・読み込みの遅れ）", () => {
  const vaultA = new MockBackend({ root: ROOT_A, autoIndex: false, files: { "a.md": "A", "b.md": "B", "c.md": "C", "d.md": "D" } });
  const vaultB = new MockBackend({
    root: ROOT_B,
    autoIndex: false,
    files: { "x.md": "X", "y.md": "Y", "フォルダ/z.md": "Z" },
  });
  const router = new TwoVaults({ [ROOT_A]: vaultA, [ROOT_B]: vaultB }, vaultA);
  const paths = () => tabs.tabs.map((t) => t.path);

  beforeAll(async () => {
    setIpcBackend(router);
    await loadSettings();
  });

  it("遅延保存（500 ミリ秒）を待たずに切り替えて戻っても、タブの一覧・順序・前面のタブが戻る", async () => {
    expect(await openVaultAt(ROOT_A, ctx)).toBe(true);
    for (const p of ["a.md", "b.md", "c.md"]) await openNote(p, undefined, ctx);
    const c = tabs.findByPath("c.md");
    const b = tabs.findByPath("b.md");
    if (!c || !b) throw new Error("開けません");
    moveTab(ctx, c.docId, 0); // c, a, b
    activateTab(ctx, b.docId);
    // saveOpenTabs を呼ばずに（遅延保存の前に）すぐ切り替える
    expect(await openVaultAt(ROOT_B, ctx)).toBe(true);
    expect((await vaultA.invoke("get_vault_state", null)).openTabs).toEqual(["c.md", "a.md", "b.md"]);
    await openNote("y.md", undefined, ctx);
    await openNote("x.md", undefined, ctx);
    const y = tabs.findByPath("y.md");
    if (!y) throw new Error("開けません");
    activateTab(ctx, y.docId);

    expect(await openVaultAt(ROOT_A, ctx)).toBe(true);
    expect(paths()).toEqual(["c.md", "a.md", "b.md"]);
    expect(tabs.activeTab?.path).toBe("b.md");
    expect(editor.shownDocId).toBe(tabs.activeDocId);

    expect(await openVaultAt(ROOT_B, ctx)).toBe(true);
    expect(paths()).toEqual(["y.md", "x.md"]);
    expect(tabs.activeTab?.path).toBe("y.md");
  });

  it("flushVaultState（E6 の終了処理からも呼ぶ）は、今のタブの状態をすぐに保存して書き込みの終わりを待つ", async () => {
    const x = tabs.findByPath("x.md");
    if (!x) throw new Error("開けません");
    activateTab(ctx, x.docId);
    expect(await flushVaultState(ctx)).toBe(true);
    const saved = await vaultB.invoke("get_vault_state", null);
    expect(saved).toMatchObject({ openTabs: ["y.md", "x.md"], activeTab: "x.md" });
    expect(saved).toEqual(currentVaultState());
  });

  it("get_vault_state の応答が遅れている間の更新は、読み終えるまで待って読み込んだ状態に重ねる", async () => {
    // 前回の E2 の書き込み（B を開いている今のうちに）
    await updateVaultState({ expandedFolders: ["古いフォルダ"] });
    const release = router.holdVaultState();
    const count = workspace.openCount;
    const opening = openVaultAt(ROOT_B, ctx);
    for (let i = 0; i < 20 && workspace.openCount === count; i++) await new Promise((r) => setTimeout(r, 0));
    expect(workspace.vault?.root).toBe(ROOT_B);
    expect(workspace.vaultStateReady).toBe(false);
    expect(workspace.restoredVaultState).toBeNull();

    // E2 が開いていたフォルダを書く（同時に 2 回）。タブの保存も同時に来る
    const writes = [
      updateVaultState({ expandedFolders: ["フォルダ"] }),
      saveOpenTabs(ctx),
      updateVaultState({ expandedFolders: ["フォルダ", "フォルダ/下"] }),
    ];
    await new Promise((r) => setTimeout(r, 0));
    // まだ何も書いていない（空のタブ一覧で上書きしていない）
    expect((await vaultB.invoke("get_vault_state", null)).expandedFolders).toEqual(["古いフォルダ"]);

    release();
    expect(await opening).toBe(true);
    await Promise.all(writes);
    expect(workspace.vaultStateReady).toBe(true);
    expect(workspace.restoredVaultState?.expandedFolders).toEqual(["古いフォルダ"]);
    expect(paths()).toEqual(["y.md", "x.md"]);
    const saved = await vaultB.invoke("get_vault_state", null);
    expect(saved).toEqual({
      version: 1,
      openTabs: ["y.md", "x.md"],
      activeTab: "x.md",
      expandedFolders: ["フォルダ", "フォルダ/下"],
      fileSortOrder: "nameAsc",
      tagSortOrder: "nameAsc",
    });
    expect(currentVaultState()).toEqual(saved);
  });

  it("Vault を切り替えると、古い Vault の待っている更新は新しい Vault に書かない", async () => {
    const release = router.holdVaultState();
    const count = workspace.openCount;
    const opening = openVaultAt(ROOT_A, ctx);
    for (let i = 0; i < 20 && workspace.openCount === count; i++) await new Promise((r) => setTimeout(r, 0));
    expect(workspace.vault?.root).toBe(ROOT_A);
    const stale = updateVaultState({ expandedFolders: ["A のフォルダ"] });
    // 読み込みの遅れている間に、もう一度 B へ切り替える（busy なので受け付けない）
    expect(await openVaultAt(ROOT_B, ctx)).toBe(false);
    release();
    await opening;
    await stale;
    expect((await vaultA.invoke("get_vault_state", null)).expandedFolders).toEqual(["A のフォルダ"]);
    expect((await vaultB.invoke("get_vault_state", null)).expandedFolders).toEqual(["フォルダ", "フォルダ/下"]);
  });

  async function waitFor(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 0));
    expect(cond()).toBe(true);
  }

  it("切り替えの保存（set_vault_state）を待つ間は、ノートを開く・API の編集・保存以外の操作を断り、すり抜けた編集は確認し直す。取りやめると本文が残る", async () => {
    expect(workspace.vault?.root).toBe(ROOT_A);
    const r = await openNote("a.md", undefined, ctx);
    if (!r.ok) throw new Error("開けません");
    const before = paths();
    let asks = 0;
    setUnsavedGuard(() => Promise.resolve(++asks === 1)); // 1 回目は了承、2 回目は取りやめ
    const release = router.holdSetVaultState();
    try {
      const switching = openVaultAt(ROOT_B, ctx);
      await waitFor(() => router.setPending);
      expect(vaultSwitching.active).toBe(true);
      expect(await openNote("d.md", undefined, ctx)).toEqual({ ok: false, reason: "switching" });
      expect(ctx.editor.applyEdits(r.docId, [{ from: 0, to: 0, insert: "API" }])).toEqual({
        ok: false,
        reason: "read-only",
      });
      expect(paths()).toEqual(before);
      // 入力が止めをすり抜けた（E6 が change を受けて版を進めた）とする
      editor.simulateInput(r.docId, [{ from: 0, to: 0, insert: "追記" }]);
      documents.markEdited(r.docId);
      release();
      expect(await switching).toBe(false);
      expect(asks).toBe(2);
      expect(workspace.vault?.root).toBe(ROOT_A);
      expect(vaultSwitching.active).toBe(false);
      expect(editor.getText(r.docId)).toBe("追記A");
      expect(paths()).toEqual(before);
    } finally {
      release();
      setUnsavedGuard(() => Promise.resolve(true));
    }
  });

  it("保存を待つ間にタブが増えたら確認し直し、保存したタブの一覧は最後の状態と一致する", async () => {
    let asks = 0;
    setUnsavedGuard(() => {
      asks += 1;
      return Promise.resolve(true);
    });
    const release = router.holdSetVaultState();
    try {
      const switching = openVaultAt(ROOT_B, ctx);
      await waitFor(() => router.setPending);
      // 止めをすり抜けてタブが増えたとする
      tabs.open("d.md");
      const expected = { openTabs: paths(), activeTab: "d.md" };
      release();
      expect(await switching).toBe(true);
      expect(asks).toBe(2);
      expect(workspace.vault?.root).toBe(ROOT_B);
      expect(await vaultA.invoke("get_vault_state", null)).toMatchObject(expected);
      expect(expected.openTabs).toContain("d.md");
    } finally {
      release();
      setUnsavedGuard(() => Promise.resolve(true));
    }
  });
});

/** open_vault の応答を止められる送り先（ほかのコマンドとイベントはそのままモックに送る）。 */
class HeldOpen implements IpcBackend {
  #hold: Promise<void> | null = null;
  /** open_vault を止めている間に、届いた呼び出しがあるか */
  openPending = false;

  constructor(readonly inner: MockBackend) {}

  /** open_vault の応答を止める（戻り値を呼ぶと流す）。 */
  holdOpen(): () => void {
    let release: () => void = () => {};
    this.#hold = new Promise((resolve) => (release = resolve));
    return () => {
      this.#hold = null;
      release();
    };
  }

  async invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
    if (command === "open_vault" && this.#hold) {
      this.openPending = true;
      await this.#hold;
      this.openPending = false;
    }
    return this.inner.invoke(command, args);
  }

  saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array): Promise<VaultPath> {
    return this.inner.saveAttachment(args, bytes);
  }

  listen<E extends EventName>(event: E, handler: (payload: EventPayloads[E]) => void): Promise<Unlisten> {
    return this.inner.listen(event, handler);
  }
}

describe("open_vault の応答を待つ間の vault-rescan（C2、契約 ipc.md 6 章の session）", () => {
  // 最初の beforeAll の installVaultEventHandlers は mock のイベントを受けているので、mock を包んで使う
  let held: HeldOpen;

  beforeAll(async () => {
    held = new HeldOpen(mock);
    setIpcBackend(held);
    setUnsavedGuard(() => Promise.resolve(true));
    expect(await openVaultAt(ROOT_A, ctx)).toBe(true);
    mock.completeIndexing();
    expect(indexCache.status).toBe("ready");
  });

  async function untilOpenPending(): Promise<void> {
    for (let i = 0; i < 50 && !held.openPending; i++) await new Promise((r) => setTimeout(r, 0));
    expect(held.openPending).toBe(true);
  }

  it("旧・新の番号の started・finished が混ざって届いても、新しい番号のものだけを届いた順に当てはめる", async () => {
    const oldSession = mock.session;
    const newSession = oldSession + 1; // モックは open_vault のたびに 1 増やす
    const release = held.holdOpen();
    const opening = openVaultAt(ROOT_A, ctx);
    await untilOpenPending();
    // 届く順：旧 started → 新 finished → 新 started → 旧 finished
    // 新しい番号のものだけを順に当てはめれば rescanning（旧を当てはめる・順を逆にすると rescanning にならない）
    mock.emitEvent("vault-rescan", { phase: "started", session: oldSession, reason: { kind: "overflow" } });
    mock.emitEvent("vault-rescan", { phase: "finished", session: newSession, entries: [] });
    mock.emitEvent("vault-rescan", { phase: "started", session: newSession, reason: { kind: "overflow" } });
    mock.emitEvent("vault-rescan", { phase: "finished", session: oldSession, entries: [] });
    release();
    expect(await opening).toBe(true);
    expect(workspace.vault?.session).toBe(newSession);
    expect(indexCache.status).toBe("rescanning");
    // その後の新しい番号の finished で再走査が終わる（初回の索引はまだ）
    mock.emitEvent("vault-rescan", { phase: "finished", session: newSession, entries: [] });
    expect(indexCache.status).toBe("building");
  });

  it("開けなかったら、待つ間に届いたイベントを次に開いたときに持ち越さない", async () => {
    const nextSession = mock.session + 1; // 失敗した open では番号は増えない。次に開いたときの番号
    const release = held.holdOpen();
    // モックは ROOT_A しか開けないので、ROOT_B は notFound で失敗する
    const failing = openVaultAt(ROOT_B, ctx);
    await untilOpenPending();
    mock.emitEvent("vault-rescan", { phase: "started", session: nextSession, reason: { kind: "overflow" } });
    release();
    expect(await failing).toBe(false);
    expect(indexCache.status).toBe("closed");

    expect(await openVaultAt(ROOT_A, ctx)).toBe(true);
    expect(workspace.vault?.session).toBe(nextSession);
    // 持ち越していれば rescanning になる
    expect(indexCache.status).toBe("building");
  });

  it("index-ready も番号を照合する：待つ間に届いた前の Vault のものでは索引ができたとみなさない（契約 1.2）", async () => {
    const oldSession = mock.session;
    const newSession = oldSession + 1;
    const release = held.holdOpen();
    const opening = openVaultAt(ROOT_A, ctx);
    await untilOpenPending();
    mock.emitEvent("index-ready", { session: oldSession, noteCount: 3 });
    release();
    expect(await opening).toBe(true);
    expect(workspace.vault?.session).toBe(newSession);
    expect(indexCache.status).toBe("building");
    // 開いた後も、違う番号のものは無視し、今の番号のもので ready になる
    mock.emitEvent("index-ready", { session: oldSession, noteCount: 3 });
    expect(indexCache.status).toBe("building");
    mock.emitEvent("index-ready", { session: newSession, noteCount: 3 });
    expect(indexCache.status).toBe("ready");
  });

  it("待つ間に届いた今の Vault の index-ready は、開いた後に当てはめる", async () => {
    const release = held.holdOpen();
    const opening = openVaultAt(ROOT_A, ctx);
    await untilOpenPending();
    mock.emitEvent("index-ready", { session: mock.session + 1, noteCount: 3 }); // 開いた後の番号
    release();
    expect(await opening).toBe(true);
    expect(indexCache.status).toBe("ready");
  });
});
