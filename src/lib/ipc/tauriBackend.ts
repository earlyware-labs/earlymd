// 実物の Tauri に送る IPC（docs/contracts/ipc.md の「呼び出しの形」）

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { CommandArgs, CommandResult, IpcBackend, Unlisten } from "./backend";
import type {
  CommandName,
  EventName,
  EventPayloads,
  SaveAttachmentArgs,
  SaveFileAttachmentArgs,
  SavedFileAttachment,
  VaultPath,
} from "./generated/contract";

/** `save_attachment` でファイル名を渡すヘッダー（URI エンコードする） */
export const ATTACHMENT_FILE_NAME_HEADER = "x-ew-file-name";
/** `save_file_attachment` で貼り付け先のファイルを渡すヘッダー（URI エンコードする。IPC 契約 1.8） */
export const ATTACHMENT_FROM_HEADER = "x-ew-from";

export function createTauriBackend(): IpcBackend {
  return {
    invoke<K extends CommandName>(command: K, args: CommandArgs<K>): Promise<CommandResult<K>> {
      // 引数のあるコマンドは { args: ... } で包む（Rust の実装は `args: XxxArgs` を受け取る）
      return args === null ? invoke(command) : invoke(command, { args });
    },
    saveAttachment(args: SaveAttachmentArgs, bytes: Uint8Array): Promise<VaultPath> {
      return invoke("save_attachment", bytes, {
        headers: { [ATTACHMENT_FILE_NAME_HEADER]: encodeURIComponent(args.fileName) },
      });
    },
    saveFileAttachment(args: SaveFileAttachmentArgs, bytes: Uint8Array): Promise<SavedFileAttachment> {
      return invoke("save_file_attachment", bytes, {
        headers: {
          [ATTACHMENT_FILE_NAME_HEADER]: encodeURIComponent(args.fileName),
          [ATTACHMENT_FROM_HEADER]: encodeURIComponent(args.from),
        },
      });
    },
    async listen<E extends EventName>(
      event: E,
      handler: (payload: EventPayloads[E]) => void,
    ): Promise<Unlisten> {
      // 自分のウィンドウあてのイベントだけを受け取る（Rust は emit_to で送る。送り先を決めない listen には
      // ほかのウィンドウあてのイベントも届くため。IPC 契約 1.8）
      return getCurrentWebviewWindow().listen<EventPayloads[E]>(event, (e) => handler(e.payload));
    },
  };
}
