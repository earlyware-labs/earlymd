// IPC の送り先（実物の Tauri かモックか）の共通の形と、エラーの型。
// 契約の説明：docs/contracts/ipc.md

import type {
  CommandName,
  CommandSignatures,
  EventName,
  EventPayloads,
  IpcError,
  SaveAttachmentArgs,
  SaveFileAttachmentArgs,
  SavedFileAttachment,
  VaultPath,
} from "./generated/contract";

export type CommandArgs<K extends CommandName> = CommandSignatures[K]["args"];
export type CommandResult<K extends CommandName> = CommandSignatures[K]["result"];
export type Unlisten = () => void;

/**
 * IPC の送り先。`invoke` は失敗すると `IpcError` の形の値で reject する
 * （Tauri がコマンドの `Err` をそのまま返すのと同じ）。
 */
export interface IpcBackend {
  invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>>;
  /** `save_attachment` だけはバイト列を生のまま送るため別に持つ（docs/contracts/ipc.md） */
  saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array): Promise<VaultPath>;
  /**
   * `save_file_attachment` も同じくバイト列を生のまま送る（IPC 契約 1.8）。ファイルモードを使わない送り先
   * （Vault モードのテスト用の送り先など）は持たなくてよい（呼ばれたら `internal`）
   */
  saveFileAttachment?(args: SaveFileAttachmentArgs, bytes: Uint8Array): Promise<SavedFileAttachment>;
  listen<E extends EventName>(event: E, handler: (payload: EventPayloads[E]) => void): Promise<Unlisten>;
}

/** コマンドが失敗したときに呼び出し側へ投げる例外 */
export class IpcCallError extends Error {
  readonly command: CommandName;
  readonly detail: IpcError;

  constructor(command: CommandName, detail: IpcError) {
    super(`${command} に失敗した: ${JSON.stringify(detail)}`);
    this.name = "IpcCallError";
    this.command = command;
    this.detail = detail;
  }
}

/** 例外が、指定した種類の IPC エラーかどうか */
export function isIpcError<K extends IpcError["kind"]>(
  error: unknown,
  kind: K,
): error is IpcCallError & { detail: Extract<IpcError, { kind: K }> } {
  return error instanceof IpcCallError && error.detail.kind === kind;
}

// Record にして、Rust にエラーの種類が増えたら型検査で気付けるようにする
const ERROR_KIND_TABLE: Record<IpcError["kind"], true> = {
  noVault: true,
  invalidPath: true,
  notFound: true,
  alreadyExists: true,
  wrongKind: true,
  accessDenied: true,
  inUse: true,
  saveFailed: true,
  saveRecoveryFailed: true,
  indexNotReady: true,
  rescanning: true,
  forbiddenUrl: true,
  invalidSettings: true,
  io: true,
  internal: true,
};
const ERROR_KINDS: ReadonlySet<string> = new Set(Object.keys(ERROR_KIND_TABLE));

/**
 * reject された値を `IpcError` にする。Tauri 自体のエラー（権限で拒否された、コマンドが無いなど）は
 * 文字列で届くので `internal` にまとめる。
 */
export function toIpcError(reason: unknown): IpcError {
  if (typeof reason === "object" && reason !== null && "kind" in reason) {
    const kind = (reason as { kind: unknown }).kind;
    if (typeof kind === "string" && ERROR_KINDS.has(kind)) {
      return reason as IpcError;
    }
  }
  const message = reason instanceof Error ? reason.message : String(reason);
  return { kind: "internal", message };
}
