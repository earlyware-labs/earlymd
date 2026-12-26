// 型付きラッパー・送り先の切り替え・実物への呼び出しの形を確かめる

import { afterEach, describe, expect, it, vi } from "vitest";
import type { CommandArgs, CommandResult, IpcBackend, Unlisten } from "./backend";
import { IpcCallError, isIpcError, toIpcError } from "./backend";
import {
  COMMAND_METHODS,
  COMMAND_NAMES,
  EVENT_NAMES,
  compareVaultPath,
  getIpcBackend,
  initIpc,
  ipc,
  onEvent,
  sameVaultPath,
  setIpcBackend,
  vaultPathKey,
} from "./ipc";
import type { CommandName, SaveAttachmentArgs, VaultPath } from "./ipc";
import { MockBackend } from "./mock/mockBackend";

const tauriCore = vi.hoisted(() => ({ invoke: vi.fn() }));
const tauriEvent = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => tauriCore);
// 1.8：イベントは自分のウィンドウあてに受け取る（getCurrentWebviewWindow().listen）
vi.mock("@tauri-apps/api/webviewWindow", () => ({ getCurrentWebviewWindow: () => tauriEvent }));

/** 呼ばれたコマンドと引数を記録するだけの送り先 */
class RecordingBackend implements IpcBackend {
  readonly calls: Array<[CommandName, unknown]> = [];
  reject: unknown = undefined;

  invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
    this.calls.push([command, args]);
    if (this.reject !== undefined) {
      return Promise.reject(this.reject);
    }
    return Promise.resolve(null as CommandResult<K>);
  }
  saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array): Promise<VaultPath> {
    this.calls.push(["save_attachment", { ...args, size: bytes.length }]);
    return Promise.resolve("attachments/x.png");
  }
  listen(): Promise<Unlisten> {
    return Promise.resolve(() => undefined);
  }
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("生成した契約", () => {
  it("コマンド名とイベント名が重複しない", () => {
    expect(new Set(COMMAND_NAMES).size).toBe(COMMAND_NAMES.length);
    expect(new Set(EVENT_NAMES).size).toBe(EVENT_NAMES.length);
    // 1.8 でファイルモードのイベント（window-requests・file-changed・file-vault-membership）を足した
    expect(EVENT_NAMES).toEqual([
      "vault-changed",
      "index-ready",
      "vault-rescan",
      "window-requests",
      "file-changed",
      "file-vault-membership",
    ]);
  });

  it("すべてのコマンドに型付きのラッパーがある", () => {
    expect(Object.keys(COMMAND_METHODS).sort()).toEqual([...COMMAND_NAMES].sort());
    for (const name of COMMAND_NAMES) {
      expect(typeof ipc[COMMAND_METHODS[name]]).toBe("function");
    }
  });
});

describe("型付きラッパー", () => {
  it("各メソッドが対応するコマンドを契約どおりの引数で呼ぶ", async () => {
    const backend = new RecordingBackend();
    setIpcBackend(backend);
    await ipc.openVault("C:\\V");
    await ipc.pickVaultFolder();
    await ipc.readNote("a.md");
    await ipc.previewRename("a.md", "b.md");
    await ipc.resolveLink("a#h", "wiki", "b.md");
    await ipc.getTags();
    await ipc.saveAttachment("x.png", new Uint8Array([1, 2]));
    expect(backend.calls).toEqual([
      ["open_vault", { path: "C:\\V" }],
      ["pick_vault_folder", null],
      ["read_note", { path: "a.md" }],
      ["preview_rename", { from: "a.md", to: "b.md" }],
      ["resolve_link", { target: "a#h", kind: "wiki", source: "b.md" }],
      ["get_tags", null],
      ["save_attachment", { fileName: "x.png", size: 2 }],
    ]);
  });

  it("失敗は IpcCallError になり、種類で見分けられる", async () => {
    const backend = new RecordingBackend();
    setIpcBackend(backend);
    backend.reject = { kind: "notFound", path: "a.md" };
    const error = await ipc.readNote("a.md").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IpcCallError);
    expect(isIpcError(error, "notFound")).toBe(true);
    expect(isIpcError(error, "io")).toBe(false);
    if (error instanceof IpcCallError) {
      expect(error.command).toBe("read_note");
      expect(error.detail).toEqual({ kind: "notFound", path: "a.md" });
    }
  });

  it("Tauri 自体のエラー（文字列）や知らない形は internal にまとめる", () => {
    expect(toIpcError("command read_note not allowed")).toEqual({
      kind: "internal",
      message: "command read_note not allowed",
    });
    expect(toIpcError({ kind: "unknownKind" })).toMatchObject({ kind: "internal" });
    expect(toIpcError(new Error("x"))).toEqual({ kind: "internal", message: "x" });
  });
});

describe("送り先の切り替え", () => {
  it("initIpc('mock') は見本の Vault を持つモックを使う", async () => {
    const backend = await initIpc("mock");
    expect(backend).toBeInstanceOf(MockBackend);
    expect(getIpcBackend()).toBe(backend);
    const opened = await ipc.openVault("C:\\Users\\me\\Notes");
    expect(opened.entries.length).toBeGreaterThan(0);
    expect(opened.leftovers).toHaveLength(1);
    expect(opened.entries.some((e) => e.path.startsWith(".obsidian"))).toBe(false);
  });

  it("Tauri の外で auto ならモックになる", async () => {
    expect(await initIpc("auto")).toBeInstanceOf(MockBackend);
  });

  it("イベントの受け取りをやめられる", async () => {
    const mock = new MockBackend({ root: "C:\\V", files: { "a.md": "x" }, autoIndex: false });
    setIpcBackend(mock);
    await ipc.openVault("C:\\V");
    const received: unknown[] = [];
    const unlisten = await onEvent("vault-changed", (p) => received.push(p));
    mock.externalWrite("a.md", "y");
    unlisten();
    mock.externalWrite("a.md", "z");
    expect(received).toHaveLength(1);
  });
});

describe("実物（Tauri）への呼び出しの形", () => {
  it("引数は { args } で包み、引数の無いコマンドは何も渡さない", async () => {
    tauriCore.invoke.mockResolvedValue("ok");
    await initIpc("tauri");
    await ipc.readNote("a.md");
    await ipc.getSettings();
    expect(tauriCore.invoke.mock.calls).toEqual([["read_note", { args: { path: "a.md" } }], ["get_settings"]]);
  });

  it("save_attachment はバイト列を生のまま送り、ファイル名をヘッダーで渡す", async () => {
    tauriCore.invoke.mockResolvedValue("attachments/図 1.png");
    await initIpc("tauri");
    const bytes = new Uint8Array([1, 2, 3]);
    expect(await ipc.saveAttachment("図 1.png", bytes)).toBe("attachments/図 1.png");
    expect(tauriCore.invoke).toHaveBeenCalledWith("save_attachment", bytes, {
      headers: { "x-ew-file-name": encodeURIComponent("図 1.png") },
    });
  });

  it("Rust の Err は IpcCallError で届く", async () => {
    tauriCore.invoke.mockRejectedValue({ kind: "rescanning" });
    await initIpc("tauri");
    await expect(
      ipc.renameEntry({ from: "a.md", to: "b.md", updateLinks: true, openNotes: [] }),
    ).rejects.toSatisfy((e: unknown) => isIpcError(e, "rescanning"));
  });

  it("save_file_attachment はバイト列を生のまま送り、ファイル名と貼り付け先をヘッダーで渡す（1.8）", async () => {
    tauriCore.invoke.mockResolvedValue({ name: "Pasted image 1.png" });
    await initIpc("tauri");
    const bytes = new Uint8Array([1]);
    expect(await ipc.saveFileAttachment("C:\\メモ\\a.md", "Pasted image 1.png", bytes)).toBe("Pasted image 1.png");
    expect(tauriCore.invoke).toHaveBeenCalledWith("save_file_attachment", bytes, {
      headers: {
        "x-ew-file-name": encodeURIComponent("Pasted image 1.png"),
        "x-ew-from": encodeURIComponent("C:\\メモ\\a.md"),
      },
    });
  });

  it("イベントは自分のウィンドウあてに受け取り、内容（payload）だけを渡す", async () => {
    let captured: ((e: { payload: unknown }) => void) | undefined;
    tauriEvent.listen.mockImplementation((_name: string, h: (e: { payload: unknown }) => void) => {
      captured = h;
      return Promise.resolve(() => undefined);
    });
    await initIpc("tauri");
    const received: unknown[] = [];
    await onEvent("index-ready", (p) => received.push(p));
    expect(tauriEvent.listen).toHaveBeenCalledWith("index-ready", expect.any(Function));
    captured?.({ payload: { session: 2, noteCount: 3 } });
    expect(received).toEqual([{ session: 2, noteCount: 3 }]);
  });
});

describe("VaultPath の比較（大文字・小文字を区別しない。Rust と同じ規則）", () => {
  it("キー・等しさ・並べ替えが同じ規則になる", () => {
    expect(vaultPathKey("仕事/Readme.MD")).toBe("仕事/readme.md");
    expect(sameVaultPath("ÄÖ/Σ.md", "äö/σ.md")).toBe(true);
    // 文字列全体の toLowerCase と違い、語末の Σ も σ にする（Rust の char::to_lowercase と同じ）
    expect(vaultPathKey("ΑΣ")).toBe("ασ");
    expect(sameVaultPath("a.md", "b.md")).toBe(false);
    expect(compareVaultPath("X.md", "x.md")).toBe(0);
    expect(["b.md", "C.md", "A.md"].sort(compareVaultPath)).toEqual(["A.md", "b.md", "C.md"]);
  });

  it("モックも同じ規則でパスを扱う", async () => {
    const mock = new MockBackend({ root: "C:\\V", files: { "Dir/Note.MD": "x" }, autoIndex: false });
    setIpcBackend(mock);
    await ipc.openVault("C:\\V");
    const note = await ipc.readNote("dir/note.md");
    expect(note.path).toBe("Dir/Note.MD"); // 表示用の綴りは保つ
    await expect(ipc.createNote("DIR/NOTE.md")).rejects.toSatisfy((e: unknown) => isIpcError(e, "alreadyExists"));
  });
});
