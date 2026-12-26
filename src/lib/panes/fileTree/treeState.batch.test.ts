// PF1：installFileTree が vault-changed をためて 1 フレームの分をまとめて当てはめることと、Vault の切り替えでの扱い。
// E1 の openVaultAt を実際に通す（treeState.order.test.ts と同じ組み立て）。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { StubEditorController } from "../../editor/stub";
import { ipc, setIpcBackend } from "../../ipc/ipc";
import { MockBackend } from "../../ipc/mock/mockBackend";
import type { ShellContext } from "../../shell/context";
import { openVaultAt, workspace } from "../../shell/workspace.svelte";
import { DocumentsStore } from "../../stores/documents.svelte";
import { TabsStore } from "../../stores/tabs.svelte";
import { FileTreeStore, installFileTree, type FlushScheduler } from "./treeState.svelte";

const ROOT = "C:\\v";
let mock: MockBackend;
let ctx: ShellContext;
let uninstall: () => void = () => {};

beforeAll(() => {
  mock = new MockBackend({ root: ROOT, files: { "メモ.md": "メモ\n", "仕事/会議.md": "# 会議\n" }, autoIndex: false });
  setIpcBackend(mock);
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

/** 手で動かす予約 */
function manual() {
  const state = { scheduled: 0, cancelled: 0, flush: null as (() => void) | null };
  const schedule: FlushScheduler = (flush) => {
    state.scheduled++;
    state.flush = flush;
    return () => {
      if (state.flush === flush) {
        state.flush = null;
        state.cancelled++;
      }
    };
  };
  const run = () => {
    const f = state.flush;
    state.flush = null;
    f?.();
  };
  return { state, schedule, run };
}

async function install(schedule: FlushScheduler): Promise<FileTreeStore> {
  const store = new FileTreeStore(() => {}, () => {}, schedule);
  uninstall = await installFileTree(store);
  return store;
}

describe("vault-changed をためてまとめて当てはめる（PF1）", () => {
  it("開いた後に届いた vault-changed は、すぐには当てはめず 1 回の予約にまとめ、予約が動いたら届いた順に当てはめる", async () => {
    const m = manual();
    const store = await install(m.schedule);
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    const scheduledBefore = m.state.scheduled;
    mock.externalWrite("新規/a.md", "a");
    mock.externalWrite("新規/b.md", "b");
    mock.externalRemove("新規/a.md");
    expect(m.state.scheduled).toBe(scheduledBefore + 1);
    expect(m.state.flush).not.toBeNull();
    m.run();
    expect(m.state.flush).toBeNull();
    expect(store.find("新規/a.md")).toBeNull();
    expect(store.find("新規/b.md")).not.toBeNull();
    expect(store.kindOf("新規")).toBe("folder");
  });

  it("番号の違う（前の Vault の）vault-changed はためない", async () => {
    const m = manual();
    const store = await install(m.schedule);
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    const current = workspace.vault?.session ?? 0;
    const scheduledBefore = m.state.scheduled;
    mock.emitEvent("vault-changed", {
      session: current - 1,
      changes: [{ type: "created", path: "古い.md", kind: "note", origin: "external", modified: null, created: null }],
    });
    expect(m.state.scheduled).toBe(scheduledBefore);
    expect(store.find("古い.md")).toBeNull();
  });

  it("ためたまま Vault を開き直すと、ためた変更（前の一覧のもの）は捨て、予約を取り消す。新しい一覧はディスクと同じ", async () => {
    const m = manual();
    const store = await install(m.schedule);
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    const current = workspace.vault?.session ?? 0;
    mock.emitEvent("vault-changed", {
      session: current,
      changes: [{ type: "created", path: "幽霊.md", kind: "note", origin: "external", modified: null, created: null }],
    });
    expect(m.state.flush).not.toBeNull();
    const cancelledBefore = m.state.cancelled;
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    expect(m.state.cancelled).toBe(cancelledBefore + 1);
    m.run(); // 取り消した予約が残っていても何もしない
    expect(store.find("幽霊.md")).toBeNull();
    expect(store.find("メモ.md")).not.toBeNull();
  });

  it("ためた変更の後に vault-rescan の finished が届いたら、ためた分を当てはめてから一覧を置き換える（予約は取り消す）", async () => {
    const m = manual();
    const store = await install(m.schedule);
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    const current = workspace.vault?.session ?? 0;
    store.select("メモ.md");
    mock.emitEvent("vault-changed", {
      session: current,
      changes: [{ type: "renamed", from: "メモ.md", to: "仕事/メモ.md", kind: "note", origin: "external" }],
    });
    mock.emitEvent("vault-rescan", {
      phase: "finished",
      session: current,
      entries: [
        { path: "仕事", kind: "folder", modified: null, created: null },
        { path: "仕事/会議.md", kind: "note", modified: null, created: null },
        { path: "仕事/メモ.md", kind: "note", modified: null, created: null },
      ],
    });
    expect(m.state.flush).toBeNull();
    expect(store.selected).toBe("仕事/メモ.md"); // renamed で付け替えてから置き換えた
    expect(store.find("メモ.md")).toBeNull();
  });
});
