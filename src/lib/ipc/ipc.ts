// IPC 呼び出しの型付きラッパー（設計書 4 章の ipc.ts、実装計画 T02）
//
// 画面のコードは Tauri の invoke を直接呼ばず、ここの `ipc` だけを使う。
// 送り先は実物（Tauri）とモックを切り替えられる：
//   - `initIpc("auto")`：Tauri の中で動いていれば実物、そうでなければ見本の Vault を持つモック
//   - `initIpc("mock")` / `setIpcBackend(new MockBackend(...))`：モック（テスト・ブラウザでの開発）
// 契約の説明：docs/contracts/ipc.md

import { IpcCallError, toIpcError } from "./backend";
import type { CommandArgs, CommandResult, IpcBackend, Unlisten } from "./backend";
import type {
  CommandName,
  EventName,
  EventPayloads,
  FileModeState,
  FilePath,
  Fingerprint,
  LinkKind,
  WindowRequestOutcome,
  RenameEntryArgs,
  SaveNoteArgs,
  SearchArgs,
  Settings,
  UpdateLinksArgs,
  VaultPath,
  VaultState,
} from "./generated/contract";

export type { IpcBackend, Unlisten } from "./backend";
export { IpcCallError, isIpcError } from "./backend";
export type * from "./generated/contract";
export { COMMAND_NAMES, EVENT_NAMES } from "./generated/contract";
export { compareVaultPath, sameVaultPath, vaultPathKey } from "./path";
export { fingerprintAfterMove, sameFingerprint } from "./fingerprint";

let current: IpcBackend | null = null;

/** 送り先を差し替える（テストではモックを渡す） */
export function setIpcBackend(backend: IpcBackend): void {
  current = backend;
}

/** 今の送り先。未設定なら例外（起動時に `initIpc` を呼ぶ） */
export function getIpcBackend(): IpcBackend {
  if (current === null) {
    throw new Error("IPC の送り先が未設定。起動時に initIpc() を呼ぶ");
  }
  return current;
}

/** Tauri の WebView の中で動いているか */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** `keep`：既に送り先が設定されていればそれを使う（テストで決めたモックを使う。無ければ auto と同じ） */
export type IpcMode = "auto" | "tauri" | "mock" | "keep";

/**
 * 送り先を決めて設定する。モックと見本のデータは動的に読み込むので、
 * 実物で動くときは使われない。
 */
export async function initIpc(mode: IpcMode = "auto"): Promise<IpcBackend> {
  if (mode === "keep" && current !== null) return current;
  const useMock = mode === "mock" || ((mode === "auto" || mode === "keep") && !isTauri());
  if (useMock) {
    const { createSampleMock } = await import("./mock/sample");
    current = createSampleMock();
  } else {
    const { createTauriBackend } = await import("./tauriBackend");
    current = createTauriBackend();
  }
  return current;
}

async function call<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
  try {
    return await getIpcBackend().invoke(command, args);
  } catch (reason) {
    throw new IpcCallError(command, toIpcError(reason));
  }
}

/**
 * 型付きの呼び出し。失敗すると `IpcCallError`（`detail` が `IpcError`）を投げる。
 * 想定どおりの分岐（競合・ごみ箱へ送れない等）は例外にならず、戻り値で返る。
 */
export const ipc = {
  openVault: (path: string) => call("open_vault", { path }),
  pickVaultFolder: () => call("pick_vault_folder", null),
  readNote: (path: VaultPath) => call("read_note", { path }),
  saveNote: (args: SaveNoteArgs) => call("save_note", args),
  createNote: (path: VaultPath) => call("create_note", { path }),
  createFolder: (path: VaultPath) => call("create_folder", { path }),
  renameEntry: (args: RenameEntryArgs) => call("rename_entry", args),
  updateLinks: (args: UpdateLinksArgs) => call("update_links", args),
  previewRename: (from: VaultPath, to: VaultPath) => call("preview_rename", { from, to }),
  trashEntry: (path: VaultPath) => call("trash_entry", { path }),
  async saveAttachment(fileName: string, bytes: Uint8Array): Promise<VaultPath> {
    try {
      return await getIpcBackend().saveAttachment({ fileName }, bytes);
    } catch (reason) {
      throw new IpcCallError("save_attachment", toIpcError(reason));
    }
  },
  openAttachment: (path: VaultPath) => call("open_attachment", { path }),
  revealInExplorer: (path: VaultPath) => call("reveal_in_explorer", { path }),
  openExternal: (url: string) => call("open_external", { url }),
  search: (args: SearchArgs) => call("search", args),
  getTags: () => call("get_tags", null),
  getBacklinks: (path: VaultPath) => call("get_backlinks", { path }),
  resolveLink: (target: string, kind: LinkKind, source: VaultPath) =>
    call("resolve_link", { target, kind, source }),
  listNoteNames: () => call("list_note_names", null),
  getSettings: () => call("get_settings", null),
  setSettings: (settings: Settings) => call("set_settings", { settings }),
  getVaultState: () => call("get_vault_state", null),
  setVaultState: (state: VaultState) => call("set_vault_state", { state }),
  // ───── ファイルモード（IPC 契約 1.8） ─────
  takeFileWindowRequests: () => call("take_file_window_requests", null),
  readFile: (path: FilePath) => call("read_file", { path }),
  saveFile: (args: { path: FilePath; text: string; bom: boolean; expected: Fingerprint | null }) =>
    call("save_file", args),
  pickFileSavePath: (from: FilePath, suggestedName: string) => call("pick_file_save_path", { from, suggestedName }),
  closeFile: (path: FilePath) => call("close_file", { path }),
  async saveFileAttachment(from: FilePath, fileName: string, bytes: Uint8Array): Promise<string> {
    try {
      const backend = getIpcBackend();
      if (backend.saveFileAttachment === undefined) {
        throw { kind: "internal", message: "この送り先は save_file_attachment を持たない" };
      }
      return (await backend.saveFileAttachment({ from, fileName }, bytes)).name;
    } catch (reason) {
      throw new IpcCallError("save_file_attachment", toIpcError(reason));
    }
  },
  openFileLink: (from: FilePath, target: string) => call("open_file_link", { from, target }),
  resolveFileImage: (from: FilePath, target: string) => call("resolve_file_image", { from, target }),
  revealFileAttachment: (from: FilePath, target: string) => call("reveal_file_attachment", { from, target }),
  openFileFolderAsVault: (path: FilePath) => call("open_file_folder_as_vault", { path }),
  handOverFileToVault: (path: FilePath) => call("hand_over_file_to_vault", { path }),
  pickFilesToOpen: (from: FilePath | null) => call("pick_files_to_open", { from }),
  createNewFile: (from: FilePath | null) => call("create_new_file", { from }),
  getFileModeState: () => call("get_file_mode_state", null),
  setFileModeState: (state: FileModeState) => call("set_file_mode_state", { state }),
  takeVaultWindowRequests: () => call("take_vault_window_requests", null),
  reportVaultWindowRequest: (id: number, outcome: WindowRequestOutcome) =>
    call("report_vault_window_request", { id, outcome }),
  focusIfOpenInFileMode: (path: VaultPath, focus: boolean) => call("focus_if_open_in_file_mode", { path, focus }),
} as const;

/** コマンド名から `ipc` のメソッド名への対応（全コマンドにラッパーがあることを型で確かめる） */
export const COMMAND_METHODS: Record<CommandName, keyof typeof ipc> = {
  open_vault: "openVault",
  pick_vault_folder: "pickVaultFolder",
  read_note: "readNote",
  save_note: "saveNote",
  create_note: "createNote",
  create_folder: "createFolder",
  rename_entry: "renameEntry",
  update_links: "updateLinks",
  preview_rename: "previewRename",
  trash_entry: "trashEntry",
  save_attachment: "saveAttachment",
  open_attachment: "openAttachment",
  reveal_in_explorer: "revealInExplorer",
  open_external: "openExternal",
  search: "search",
  get_tags: "getTags",
  get_backlinks: "getBacklinks",
  resolve_link: "resolveLink",
  list_note_names: "listNoteNames",
  get_settings: "getSettings",
  set_settings: "setSettings",
  get_vault_state: "getVaultState",
  set_vault_state: "setVaultState",
  take_file_window_requests: "takeFileWindowRequests",
  read_file: "readFile",
  save_file: "saveFile",
  pick_file_save_path: "pickFileSavePath",
  close_file: "closeFile",
  save_file_attachment: "saveFileAttachment",
  open_file_link: "openFileLink",
  resolve_file_image: "resolveFileImage",
  reveal_file_attachment: "revealFileAttachment",
  open_file_folder_as_vault: "openFileFolderAsVault",
  hand_over_file_to_vault: "handOverFileToVault",
  pick_files_to_open: "pickFilesToOpen",
  create_new_file: "createNewFile",
  get_file_mode_state: "getFileModeState",
  set_file_mode_state: "setFileModeState",
  take_vault_window_requests: "takeVaultWindowRequests",
  report_vault_window_request: "reportVaultWindowRequest",
  focus_if_open_in_file_mode: "focusIfOpenInFileMode",
};

/** イベントを受け取る。戻り値を呼ぶと受け取りをやめる */
export function onEvent<E extends EventName>(
  event: E,
  handler: (payload: EventPayloads[E]) => void,
): Promise<Unlisten> {
  return getIpcBackend().listen(event, handler);
}

