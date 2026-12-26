import { isTauri } from "../ipc/ipc";

/**
 * ファイルモードのウィンドウのタイトルを設定する（設計書 12.6.1）。`document.title` と、ネイティブのウィンドウのタイトル
 * （タスクバー・Alt+Tab に出る名前。タイトルバーには描かれない。U-09、設計書 12.10）の両方に同じ文字列を入れる。
 * Tauri の外（ブラウザでのモックの開発・試験）では `document.title` だけ。ネイティブの設定の失敗は無視する
 */
export function setWindowTitle(title: string): void {
  document.title = title;
  if (!isTauri()) return;
  void import("@tauri-apps/api/window")
    .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title))
    .catch(() => {});
}
