// @vitest-environment jsdom
// 本物のエディタ（D1 の CodeMirror）の通知で保存管理を動かす（スタブとの違いが無いことの確認）。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createCodeMirrorController, type CodeMirrorEditorController } from "../codemirror";
import { noopEditorHooks } from "../hooks";
import { patchLayoutApis } from "../testing/jsdom";
import { DocumentsStore, displayStatus } from "../../stores/documents.svelte";
import { TabsStore, type DocId } from "../../stores/tabs.svelte";
import { loadTab } from "../../stores/loadTab";
import { MockBackend } from "../../ipc/mock/mockBackend";
import { SaveManager } from "./manager";
import { SaveNoticeStore } from "./notices.svelte";
import { SaveDialogStore } from "./dialogs.svelte";

beforeAll(patchLayoutApis);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.replaceChildren();
});

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

async function setup() {
  const mock = new MockBackend({
    root: "C:\\Vault",
    files: { "mixed.md": "# 見出し\r\n本文\n末尾\r\n", "b.md": "B\n" },
    autoIndex: false,
  });
  await mock.invoke("open_vault", { path: "C:\\Vault" });
  const editor = createCodeMirrorController(noopEditorHooks);
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  cleanups.push(editor.mount(parent));
  const ctx = { tabs: new TabsStore(), documents: new DocumentsStore(), editor };
  const manager = new SaveManager({
    ...ctx,
    saveNote: (args) => mock.invoke("save_note", args),
    readNote: (path) => mock.invoke("read_note", { path }),
    notify: () => {},
    ui: new SaveDialogStore(),
    notices: new SaveNoticeStore(),
    closeTab: () => {},
    frontDocId: () => editor.shownDocId,
    vaultSession: () => mock.session,
    autoSaveDelayMs: 20,
  });
  cleanups.push(manager.attach());
  await mock.listen("vault-changed", (p) => manager.handleVaultChanged(p));
  const open = async (path: string): Promise<DocId> => {
    const { docId } = ctx.tabs.open(path);
    const r = await loadTab(ctx, must(docId), (p) => mock.invoke("read_note", { path: p }));
    if (!r.ok) throw new Error("読み込めません");
    editor.showDocument(must(docId));
    return must(docId);
  };
  return { mock, editor, ctx, manager, open };
}

function userInput(ed: CodeMirrorEditorController, from: number, to: number, insert: string): void {
  must(ed.view).dispatch({ changes: { from, to, insert }, userEvent: "input.type" });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("本物のエディタでの保存", () => {
  it("利用者の入力と API の編集を合成し、改行コードを保って自動保存する", async () => {
    const { mock, editor, ctx, open } = await setup();
    const m = await open("mixed.md");
    userInput(editor, 0, 0, "★");
    // 「本文」の行末に改行と新しい行を足す（API の編集。新しい改行は多い方の CRLF）
    const text = must(editor.getText(m));
    const at = text.indexOf("本文") + 2;
    expect(editor.applyEdits(m, [{ from: at, to: at, insert: "\n追加" }])).toEqual({ ok: true });
    expect(must(ctx.documents.get(m)).editVersion).toBe(2);
    // 自動保存（20 ms の後）が書き終わるまで待つ。今の作り（時計の中で模擬の書き込みを同期で行い、続きは microtask）では
    // 決まった 60 ms の待ちでも順は決まっているが、保存の途中に時計が 1 つでも入ると時間に頼る形になるので、条件で待つ（RC1。予防）
    await vi.waitFor(() => expect(displayStatus(must(ctx.documents.get(m)))).toBe("saved"), { timeout: 5000, interval: 5 });
    expect(mock.fileText("mixed.md")).toBe("★# 見出し\r\n本文\r\n追加\n末尾\r\n");
  });

  it("タブの切り替えで裏に回ったノートを保存し、外部変更で読み込み直す", async () => {
    const { mock, editor, open } = await setup();
    const m = await open("mixed.md");
    const b = await open("b.md");
    editor.showDocument(m);
    userInput(editor, 0, 0, "x");
    editor.showDocument(b);
    await wait(0);
    expect(mock.fileText("mixed.md")).toBe("x# 見出し\r\n本文\n末尾\r\n");
    mock.externalWrite("b.md", "外部\r\n");
    await wait(0);
    expect(editor.getText(b)).toBe("外部\n");
    // 読み込み直した内容に当てはめる
    userInput(editor, 2, 2, "!");
    await vi.waitFor(() => expect(mock.fileText("b.md")).toBe("外部!\r\n"), { timeout: 5000, interval: 5 });
  });
});
