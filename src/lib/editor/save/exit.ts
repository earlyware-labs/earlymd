/**
 * アプリの終了（E6。設計書 8.2「終了時は全タブを保存する。保存できなかったタブがあれば終了を止めて確認ダイアログを出す」）。
 *
 * ウィンドウを閉じる要求（Tauri の close-requested）をいったん止め、保存と確認を済ませてからウィンドウを閉じる。
 * ウィンドウを閉じられなかった（権限が無いなど）場合は知らせるが、受け取りは続ける（その後の編集を確認なしに
 * 閉じないため）。次の閉じる要求でも保存と確認をやり直してから閉じる。
 */
import type { NotificationLevel } from "../../shell/notifications.svelte";

/** 閉じる要求を受け取れるウィンドウ（Tauri の Window のうち、使うところだけ）。 */
export interface ClosableWindow {
  onCloseRequested(handler: (event: { preventDefault(): void }) => void | Promise<void>): Promise<() => void>;
  destroy(): Promise<void>;
}

/**
 * 閉じる要求を受け取り始める。prepare は保存と確認を済ませ、閉じてよければ true を返す。
 * 戻り値を呼ぶと受け取りをやめる。
 */
export async function installExitHook(
  win: ClosableWindow,
  prepare: () => Promise<boolean>,
  notify: (level: NotificationLevel, message: string) => void,
): Promise<() => void> {
  let busy = false;
  const unlisten = await win.onCloseRequested(async (event) => {
    // いったん止め、保存の後で自分で閉じる（Tauri の既定の閉じる処理に任せない）
    event.preventDefault();
    if (busy) return;
    busy = true;
    try {
      if (!(await prepare())) return;
      try {
        await win.destroy();
      } catch (e) {
        notify(
          "error",
          `ウィンドウを閉じられませんでした。保存は済んでいます（${e instanceof Error ? e.message : String(e)}）`,
        );
      }
    } catch (e) {
      notify("error", `終了の準備に失敗しました（${e instanceof Error ? e.message : String(e)}）`);
    } finally {
      busy = false;
    }
  });
  return () => unlisten();
}
