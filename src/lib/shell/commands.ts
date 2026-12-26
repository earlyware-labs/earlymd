/**
 * 画面全体の操作（キー操作・メニューから呼ぶもの）の登録と実行。
 *
 * - E1 は起動時に自分の担当の操作（タブ・ペイン・ソース表示など）を登録する（shell/startup.ts）。
 * - ほかのタスクの担当の操作は、そのタスクが registerCommand で差し替える：
 *   - `note.save`（Ctrl+S）：E6
 *   - `note.new`（Ctrl+N）：E2
 *   - `search.vault`（Ctrl+Shift+F）：E1 が検索ペインを開いて前面にし、入力欄へのフォーカスは E3 が
 *     layout.searchFocusRequest を見て行う
 *   登録されるまでは「準備中」と知らせる。
 */

export type CommandId =
  | "note.save"
  | "note.new"
  | "tab.close"
  | "tab.closeSaved"
  | "tab.next"
  | "tab.previous"
  | "search.vault"
  | "editor.toggleSource"
  | "pane.toggleLeft"
  | "pane.toggleRight"
  | "vault.open"
  | "app.about"
  /** ファイルモードだけ：ファイルを開く（Ctrl+O。設計書 12.6.13） */
  | "file.open"
  /** ファイルモードだけ：このフォルダを Vault として開く（設計書 12.6.6） */
  | "file.openAsVault";

export type CommandHandler = () => void | Promise<void>;

const handlers = new Map<CommandId, CommandHandler>();
let fallback: (id: CommandId) => void = () => {};
let gate: (id: CommandId) => boolean = () => true;

/** 操作を登録する（同じ操作を登録し直すと置き換わる）。戻り値を呼ぶと登録を外す。 */
export function registerCommand(id: CommandId, handler: CommandHandler): () => void {
  handlers.set(id, handler);
  return () => {
    if (handlers.get(id) === handler) handlers.delete(id);
  };
}

/** 【E1】登録の無い操作が呼ばれたときの扱い（「準備中」の通知）。 */
export function setCommandFallback(handler: (id: CommandId) => void): void {
  fallback = handler;
}

export function hasCommand(id: CommandId): boolean {
  return handlers.has(id);
}

/**
 * 【E1】操作を今実行してよいかの判定（前面のタブを読み込み中の間は、前面のノートへの操作を止める）。
 * false を返す判定は、理由を自分で知らせる。
 */
export function setCommandGate(next: (id: CommandId) => boolean): void {
  gate = next;
}

/** 操作を実行する（判定で止められたら何もしない）。例外は呼び出し側に返す。 */
export async function runCommand(id: CommandId): Promise<void> {
  if (!gate(id)) return;
  const handler = handlers.get(id);
  if (handler === undefined) {
    fallback(id);
    return;
  }
  await handler();
}

/** テスト用：登録をすべて消す。 */
export function resetCommands(): void {
  handlers.clear();
  fallback = () => {};
  gate = () => true;
}
