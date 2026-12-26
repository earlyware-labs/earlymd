/**
 * E1 の処理が使うストア・エディタ・IPC のまとまり。
 * アプリでは sharedShellContext() で共有のものを使い、テストでは別に作って渡す。
 */
import type { FileContent, NoteContent, VaultPath } from "../ipc/generated/contract";
import { ipc, isTauri } from "../ipc/ipc";
import { isFileMode } from "./mode";
import { sharedRelocateContext, type RelocateContext } from "../stores/relocate";
import { notify, type NotificationLevel, type NotifyOptions } from "./notifications.svelte";

export interface ShellContext extends RelocateContext {
  /** read_note の IPC（ファイルモードでは read_file）。 */
  readonly readNote: (path: VaultPath) => Promise<NoteContent>;
  /**
   * 【Vault のウィンドウ】ノートの実体をファイルモードのタブが持っていれば true（focus_if_open_in_file_mode。設計書 12.6.10）。
   * 無ければ確かめない（ファイルモードのウィンドウ・テスト）。
   */
  readonly ownedByFileMode?: (path: VaultPath, focus: boolean) => Promise<boolean>;
  readonly notify: (level: NotificationLevel, message: string, options?: NotifyOptions) => void;
}

/**
 * ファイルモードで開いたファイルの、残った一時ファイル・バックアップと、バックアップから戻したことを知らせる
 * （設計書 12.6.4。Vault モードの open_vault の知らせと同じ文言）
 */
function reportFileNotices<T extends FileContent>(content: T): T {
  if (content.restoredFrom !== null) {
    notify(
      "warning",
      "前回、保存の途中でアプリが終了したため、元の名前のファイルが無くなっていました。最後に保存した版（バックアップ）を" +
        "元の名前に戻しました。保存しようとしていた新しい版は、一時ファイルとして残っている場合があります。",
      { details: [`${content.path}（${content.restoredFrom} から戻しました）`] },
    );
  }
  if (content.leftovers.length > 0) {
    notify(
      "warning",
      "前回の異常終了などで残った一時ファイル・バックアップがあります。このアプリは削除しません。" +
        "内容を確かめ、不要ならエクスプローラーで削除してください。",
      { details: content.leftovers.map((l) => l.path) },
    );
  }
  return content;
}

/** アプリ全体で共有するストア・エディタ・IPC。エディタは呼んだ時点のもの（setEditor の後に呼ぶ）。 */
export function sharedShellContext(): ShellContext {
  return {
    ...sharedRelocateContext(),
    readNote: (path) => (isFileMode() ? ipc.readFile(path).then((c) => reportFileNotices(c)) : ipc.readNote(path)),
    // 実物の Vault のウィンドウだけ確かめる（モックで動くテスト・ブラウザの開発では確かめない）
    ...(isTauri() && !isFileMode()
      ? { ownedByFileMode: (path: VaultPath, focus: boolean) => ipc.focusIfOpenInFileMode(path, focus) }
      : {}),
    notify: (level, message, options) => {
      notify(level, message, options);
    },
  };
}
