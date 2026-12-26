// ファイルモードのモック（IPC 契約 1.8）が契約どおりに答えることを確かめる

import { describe, expect, it } from "vitest";
import { MockBackend } from "./mockBackend";
import { ipc, onEvent, setIpcBackend } from "../ipc";
import type { EventPayloads } from "../ipc";

function fileWindow(): MockBackend {
  const mock = new MockBackend({ windowLabel: "file", autoIndex: false });
  setIpcBackend(mock);
  return mock;
}

describe("ファイルモードのモック", () => {
  it("起動で開いたファイルは頼みの列に積まれ、読み書きできる", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\メモ\\a.md", "本文");
    const signals: unknown[] = [];
    await onEvent("window-requests", (p) => signals.push(p));
    expect(mock.fileMode.launch("C:\\メモ\\a.md", "C:\\メモ\\none.md")).toEqual([
      { path: "C:\\メモ\\none.md", reason: "notFound" },
    ]);
    expect(signals).toHaveLength(1);
    const reqs = await ipc.takeFileWindowRequests();
    expect(reqs.requests).toEqual([{ kind: "openTab", path: "C:\\メモ\\a.md", name: "a.md", heading: null }]);
    const note = await ipc.readFile("C:\\メモ\\a.md");
    expect(note.text).toBe("本文");
    const saved = await ipc.saveFile({ path: note.path, text: "新", bom: false, expected: note.fingerprint });
    expect(saved.status).toBe("saved");
    expect(mock.fileMode.fileText("C:\\メモ\\a.md")).toBe("新");
    // 登録していないファイルは読めない
    await expect(ipc.readFile("C:\\メモ\\b.md")).rejects.toMatchObject({
      detail: { kind: "invalidPath", violation: "notOpenedFile" },
    });
  });

  it("Vault のイベントはファイルモードのウィンドウに届かず、file-changed は届く", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\x\\a.md", "1");
    mock.fileMode.launch("C:\\x\\a.md");
    const vault: unknown[] = [];
    const files: EventPayloads["file-changed"][] = [];
    await onEvent("index-ready", (p) => vault.push(p));
    await onEvent("file-changed", (p) => files.push(p));
    mock.completeIndexing();
    mock.fileMode.externalWrite("C:\\x\\a.md", "2");
    mock.fileMode.externalRemove("C:\\x\\a.md");
    expect(vault).toEqual([]);
    expect(files.map((f) => f.changes[0]?.type)).toEqual(["modified", "removed"]);
  });

  it("Vault のウィンドウにはファイルモードのイベントが届かない", async () => {
    const mock = new MockBackend({ autoIndex: false });
    setIpcBackend(mock);
    const files: unknown[] = [];
    await onEvent("file-changed", (p) => files.push(p));
    mock.fileMode.addFile("C:\\x\\a.md", "1");
    mock.fileMode.launch("C:\\x\\a.md");
    mock.fileMode.externalWrite("C:\\x\\a.md", "2");
    expect(files).toEqual([]);
  });

  it("貼り付けは画像だけを同じフォルダに保存し、同名は連番にする", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\d\\a.md", "x");
    mock.fileMode.launch("C:\\d\\a.md");
    expect(await ipc.saveFileAttachment("C:\\d\\a.md", "p.png", new Uint8Array([1]))).toBe("p.png");
    expect(await ipc.saveFileAttachment("C:\\d\\a.md", "p.png", new Uint8Array([1]))).toBe("p 1.png");
    expect(mock.fileMode.exists("C:\\d\\p 1.png")).toBe(true);
    await expect(ipc.saveFileAttachment("C:\\d\\a.md", "doc.pdf", new Uint8Array([1]))).rejects.toMatchObject({
      detail: { kind: "invalidPath" },
    });
  });

  it("リンク・画像・添付を相対パスで解決する", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\d\\a.md", "x");
    mock.fileMode.addFile("C:\\d\\sub\\b.md", "x");
    mock.fileMode.addFile("C:\\d\\r.pdf", "x");
    mock.fileMode.addFile("C:\\d\\run.exe", "x");
    mock.fileMode.addFile("C:\\d\\img.png", "x");
    mock.fileMode.addFile("C:\\up.png", "x");
    mock.fileMode.launch("C:\\d\\a.md");
    expect(await ipc.openFileLink("C:\\d\\a.md", "sub/b#見出し")).toEqual({
      status: "openedInFileMode",
      path: "C:\\d\\sub\\b.md",
      heading: "見出し",
    });
    expect(await ipc.openFileLink("C:\\d\\a.md", "r.pdf")).toEqual({ status: "attachmentOpened" });
    expect(await ipc.openFileLink("C:\\d\\a.md", "run.exe")).toEqual({
      status: "attachmentUnsupportedType",
      extension: "exe",
    });
    expect(await ipc.openFileLink("C:\\d\\a.md", "C:/x.md")).toEqual({ status: "unsupported", reason: "absolute" });
    expect(await ipc.resolveFileImage("C:\\d\\a.md", "img.png")).toEqual({ status: "found", path: "C:\\d\\img.png" });
    expect(await ipc.resolveFileImage("C:\\d\\a.md", "../up.png")).toEqual({ status: "outside" });
    expect(mock.fileMode.openedAttachments).toEqual(["C:\\d\\r.pdf"]);
  });

  it("引き継ぎ・新規作成・Vault のウィンドウへの頼み", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\v\\n.md", "x");
    mock.fileMode.launch("C:\\v\\n.md");
    await ipc.takeFileWindowRequests();
    mock.fileMode.setInVault("C:\\v\\n.md", "n.md", 4);
    expect((await ipc.takeFileWindowRequests()).inVault).toEqual(["C:\\v\\n.md"]);
    const { id } = await ipc.handOverFileToVault("C:\\v\\n.md");
    expect(mock.fileMode.takeVaultRequests()).toEqual([
      { kind: "openNote", id, session: 4, path: "n.md", heading: null, handOver: true },
    ]);
    mock.fileMode.finishHandOver(id, "opened");
    expect((await ipc.takeFileWindowRequests()).requests).toEqual([
      { kind: "handOverFinished", id, path: "C:\\v\\n.md", outcome: "opened" },
    ]);
    mock.fileMode.setSaveDialogResult("C:\\v\\new");
    expect(await ipc.createNewFile(null)).toEqual({ status: "openedInFileMode", path: "C:\\v\\new.md" });
    mock.fileMode.setSaveDialogResult(null);
    expect(await ipc.createNewFile(null)).toEqual({ status: "cancelled" });
  });

  it("このフォルダを Vault として開く：開けたら引き継ぎを始め、キャンセルでは何も積まない", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\v\\n.md", "x");
    mock.fileMode.launch("C:\\v\\n.md");
    await ipc.takeFileWindowRequests();
    await ipc.openFileFolderAsVault("C:\\v\\n.md");
    const [req] = await ipc.takeVaultWindowRequests();
    expect(req).toMatchObject({ kind: "openVault", path: "C:\\v" });
    if (req?.kind !== "openVault") throw new Error("openVault が無い");
    await ipc.reportVaultWindowRequest(req.id, "cancelled");
    expect((await ipc.takeFileWindowRequests()).requests).toEqual([]);
    await ipc.openFileFolderAsVault("C:\\v\\n.md");
    const [again] = await ipc.takeVaultWindowRequests();
    if (again?.kind !== "openVault") throw new Error("openVault が無い");
    mock.fileMode.setInVault("C:\\v\\n.md", "n.md");
    await ipc.reportVaultWindowRequest(again.id, "opened");
    expect((await ipc.takeFileWindowRequests()).requests).toEqual([{ kind: "startHandOver", path: "C:\\v\\n.md" }]);
  });

  it("持ち主の確かめ：focus で頼みを積み、引き継ぎ中は false", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\v\\n.md", "x");
    mock.fileMode.launch("C:\\v\\n.md");
    await ipc.takeFileWindowRequests();
    mock.fileMode.setOwnedByFileMode("n.md", "C:\\v\\n.md");
    expect(await ipc.focusIfOpenInFileMode("n.md", false)).toBe(true);
    expect((await ipc.takeFileWindowRequests()).requests).toEqual([]);
    expect(await ipc.focusIfOpenInFileMode("n.md", true)).toBe(true);
    expect((await ipc.takeFileWindowRequests()).requests).toHaveLength(1);
    mock.fileMode.setInVault("C:\\v\\n.md", "n.md");
    await ipc.handOverFileToVault("C:\\v\\n.md");
    expect(await ipc.focusIfOpenInFileMode("n.md", true)).toBe(false);
    expect(await ipc.focusIfOpenInFileMode("other.md", true)).toBe(false);
  });

  it("外部で削除されたファイルのタブから別名で保存でき、登録に無い close は断る", async () => {
    const mock = fileWindow();
    mock.fileMode.addFile("C:\\d\\a.md", "x");
    mock.fileMode.launch("C:\\d\\a.md");
    await ipc.readFile("C:\\d\\a.md");
    mock.fileMode.externalRemove("C:\\d\\a.md");
    mock.fileMode.setSaveDialogResult("C:\\d\\copy");
    const chosen = await ipc.pickFileSavePath("C:\\d\\a.md", "a.md");
    expect(chosen).toBe("C:\\d\\copy.md");
    expect((await ipc.saveFile({ path: "C:\\d\\copy.md", text: "退避", bom: false, expected: null })).status).toBe("saved");
    expect(mock.fileMode.fileText("C:\\d\\copy.md")).toBe("退避");
    await ipc.closeFile("C:\\d\\copy.md");
    await expect(ipc.closeFile("C:\\d\\copy.md")).rejects.toMatchObject({ detail: { violation: "notOpenedFile" } });
    mock.fileMode.setSaveDialogResult("C:\\d\\memo.txt");
    await expect(ipc.createNewFile(null)).rejects.toMatchObject({ detail: { kind: "invalidPath" } });
  });
});
