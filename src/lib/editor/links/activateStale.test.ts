// リンクのクリックの途中で Vault が切り替わったときのテスト。
// 各段階（resolve_link の応答待ち・候補選択・作成の確認・許可外の添付の確認・添付を開く応答待ち・作成の応答待ち）で
// Vault を切り替え、後の IPC（open_attachment・create_note・reveal_in_explorer・read_note）とノートのオープンが
// 起きないことを確かめる。
import { describe, expect, it } from "vitest";
import { IpcCallError } from "../../ipc/backend";
import type { CommandName } from "../../ipc/generated/contract";
import { MockBackend } from "../../ipc/mock/mockBackend";
import { ConfirmStore } from "../../shell/confirm.svelte";
import type { ShellContext } from "../../shell/context";
import { describeError } from "../../shell/labels";
import { openNote } from "../../shell/openNote";
import { DocumentsStore } from "../../stores/documents.svelte";
import { TabsStore } from "../../stores/tabs.svelte";
import type { EditorLink } from "../api";
import { StubEditorController } from "../stub";
import { activateLink, type LinkActionDeps } from "./activate";
import { CandidatePickerStore } from "./picker.svelte";

/** 後の操作の IPC（呼ばれてはいけないもの） */
const LATER: CommandName[] = ["open_attachment", "create_note", "reveal_in_explorer", "read_note"];

interface Fixture {
  readonly mock: MockBackend;
  readonly ctx: ShellContext;
  deps: LinkActionDeps;
  readonly src: string;
  /** Vault を切り替えたことにする（null は切り替え中） */
  readonly switchVault: (token: number | null) => void;
  readonly confirms: number[];
}

async function fixture(): Promise<Fixture> {
  const mock = new MockBackend({
    root: "C:\\v",
    files: {
      "a.md": "a",
      "b.md": "b",
      "x/メモ.md": "x",
      "y/メモ.md": "y",
      "資料/報告.pdf": { bytes: new Uint8Array([1]) },
      "資料/実行.exe": { bytes: new Uint8Array([1]) },
    },
    autoIndex: false,
  });
  await mock.invoke("open_vault", { path: "C:\\v" });
  mock.completeIndexing();
  const editor = new StubEditorController();
  const ctx: ShellContext = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor,
    readNote: (path) => mock.invoke("read_note", { path }),
    notify: () => {},
  };
  const opened = await openNote("a.md", undefined, ctx);
  if (!opened.ok) throw new Error("開けません");
  const call = async <T>(command: CommandName, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw new IpcCallError(command, e as never);
    }
  };
  let token: number | null = 1;
  const listeners = new Set<() => void>();
  const confirms: number[] = [];
  const deps: LinkActionDeps = {
    ipc: {
      resolveLink: (target, kind, source) => call("resolve_link", () => mock.invoke("resolve_link", { target, kind, source })),
      createNote: (path) => call("create_note", () => mock.invoke("create_note", { path })),
      openExternal: (url) => call("open_external", () => mock.invoke("open_external", { url })),
      openAttachment: (path) => call("open_attachment", () => mock.invoke("open_attachment", { path })),
      revealInExplorer: (path) => call("reveal_in_explorer", () => mock.invoke("reveal_in_explorer", { path })),
    },
    pathOf: (docId) => ctx.tabs.get(docId)?.path ?? null,
    openNote: (path) => openNote(path, undefined, ctx),
    getOutline: (docId) => editor.getOutline(docId),
    reveal: (docId, target) => editor.reveal(docId, target),
    notify: () => {},
    confirm: () => {
      confirms.push(1);
      return Promise.resolve(true);
    },
    pickCandidate: (request) => Promise.resolve(request.candidates[0] ?? null),
    vault: {
      token: () => token,
      onChange: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    },
    describeError,
  };
  return {
    mock,
    ctx,
    deps,
    src: opened.docId,
    confirms,
    switchVault: (next) => {
      token = next;
      for (const l of [...listeners]) l();
    },
  };
}

function wiki(target: string): EditorLink {
  return { kind: "wiki", target, heading: null, from: 0, to: 1 };
}

/** since 以降に呼ばれた「後の操作」の IPC。 */
function laterCalls(f: Fixture, since: number): string[] {
  return f.mock.calls
    .slice(since)
    .map((c) => c.command)
    .filter((c) => LATER.includes(c));
}

/** resolve_link の応答を返す前に after を実行する。 */
function delayResolve(f: Fixture, after: () => void): void {
  const resolve = f.deps.ipc.resolveLink;
  f.deps = {
    ...f.deps,
    ipc: {
      ...f.deps.ipc,
      resolveLink: async (...args) => {
        const r = await resolve(...args);
        after();
        return r;
      },
    },
  };
}

describe("途中で Vault が切り替わったら、後の IPC・オープンをしない", () => {
  it.each([
    ["切り替えが終わった（世代が変わった）", 2],
    ["切り替え中", null],
  ] as const)("resolve_link の応答を待つ間に%s：添付ファイルを開かない", async (_name, token) => {
    const f = await fixture();
    delayResolve(f, () => f.switchVault(token));
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("報告.pdf"))).toEqual({ type: "stale" });
    expect(laterCalls(f, since)).toEqual([]);
    expect(f.mock.openedAttachments).toEqual([]);
  });

  it("resolve_link の応答を待つ間に切り替わったら、ノートを開かない", async () => {
    const f = await fixture();
    delayResolve(f, () => f.switchVault(2));
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("b"))).toEqual({ type: "stale" });
    expect(laterCalls(f, since)).toEqual([]);
    expect(f.ctx.tabs.findByPath("b.md")).toBeNull();
  });

  it("resolve_link の応答を待つ間に切り替わったら、作成の確認も出さない", async () => {
    const f = await fixture();
    delayResolve(f, () => f.switchVault(2));
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("新規"))).toEqual({ type: "stale" });
    expect(f.confirms).toEqual([]);
    expect(laterCalls(f, since)).toEqual([]);
  });

  it("resolve_link の応答を待つ間にリンク元のタブが閉じられたら、何もしない", async () => {
    const f = await fixture();
    delayResolve(f, () => f.ctx.tabs.close(f.src));
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("新規"))).toEqual({ type: "stale" });
    expect(f.confirms).toEqual([]);
    expect(laterCalls(f, since)).toEqual([]);
  });

  it("候補を選んでいる間に切り替わったら、選択を取り下げ、ノートを開かない", async () => {
    const f = await fixture();
    const picker = new CandidatePickerStore();
    f.deps = {
      ...f.deps,
      pickCandidate: (request, signal) => {
        const answer = picker.ask(request, signal);
        expect(picker.current).not.toBeNull();
        f.switchVault(null);
        return answer;
      },
    };
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("メモ"))).toEqual({ type: "stale" });
    expect(picker.current).toBeNull();
    // 取り下げた後に答えても何も起きない
    picker.answer("x/メモ.md");
    await new Promise((r) => setTimeout(r, 0));
    expect(laterCalls(f, since)).toEqual([]);
  });

  it("作成の確認の間に切り替わったら、確認を取り下げ、作らない", async () => {
    const f = await fixture();
    const confirm = new ConfirmStore();
    f.deps = {
      ...f.deps,
      confirm: (request, signal) => {
        const answer = confirm.ask(request, signal);
        f.switchVault(2);
        return answer;
      },
    };
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("新しいノート"))).toEqual({ type: "stale" });
    expect(confirm.current).toBeNull();
    expect(laterCalls(f, since)).toEqual([]);
    expect(f.mock.exists("新しいノート.md")).toBe(false);
  });

  it("許可外の添付ファイルの確認の間に切り替わったら、確認を取り下げ、場所を開かない", async () => {
    const f = await fixture();
    const confirm = new ConfirmStore();
    f.deps = {
      ...f.deps,
      confirm: (request, signal) => {
        const answer = confirm.ask(request, signal);
        f.switchVault(null);
        return answer;
      },
    };
    expect(await activateLink(f.deps, f.src, wiki("実行.exe"))).toEqual({ type: "stale" });
    expect(confirm.current).toBeNull();
    expect(f.mock.revealed).toEqual([]);
  });

  it("添付ファイルを開く応答を待つ間に切り替わったら、確認も場所を開く操作もしない", async () => {
    const f = await fixture();
    const open = f.deps.ipc.openAttachment;
    f.deps = {
      ...f.deps,
      ipc: {
        ...f.deps.ipc,
        openAttachment: async (path) => {
          const r = await open(path);
          f.switchVault(2);
          return r;
        },
      },
    };
    expect(await activateLink(f.deps, f.src, wiki("実行.exe"))).toEqual({ type: "stale" });
    expect(f.confirms).toEqual([]);
    expect(f.mock.revealed).toEqual([]);
  });

  it("ノートを作る応答を待つ間に切り替わったら、作ったノートを新しい Vault で開かない", async () => {
    const f = await fixture();
    const create = f.deps.ipc.createNote;
    f.deps = {
      ...f.deps,
      ipc: {
        ...f.deps.ipc,
        createNote: async (path) => {
          const r = await create(path);
          f.switchVault(2);
          return r;
        },
      },
    };
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("新しいノート"))).toEqual({ type: "stale" });
    expect(laterCalls(f, since)).toEqual(["create_note"]);
    expect(f.ctx.tabs.findByPath("新しいノート.md")).toBeNull();
  });

  it("切り替え中にクリックしたら、resolve_link も呼ばない", async () => {
    const f = await fixture();
    f.switchVault(null);
    const since = f.mock.calls.length;
    expect(await activateLink(f.deps, f.src, wiki("b"))).toEqual({ type: "stale" });
    expect(f.mock.calls.slice(since).map((c) => c.command)).toEqual([]);
  });
});
