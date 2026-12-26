/**
 * 起動処理（E1。設計書 12.3 の 3〜5）。
 *
 * 1. IPC の送り先を決める（Tauri の中なら実物、外（npm run dev のブラウザ）なら見本の Vault のモック）
 * 2. エディタを差し込む（どのノートも開く前に 1 回。editorSetup.ts の installEditor。部品がエディタを取り付けるので、
 *    Shell.svelte が部品を作る前に呼ぶ）
 * 3. E1 の担当の操作（キー操作・メニュー）を登録する
 * 4. 設定を読み、ペインの配置を戻す。最後に開いた Vault があれば開く（無ければ「Vault を開く」画面）
 * 5. 索引のイベントを受け取る（Vault を開く前に始める）
 *
 * 2 つ目の起動の防止・WebView2 の確認（12.3 の 1・2）は Rust 側（C3）。
 */
import { getEditor } from "../editor/controller";
import { initIpc, type IpcMode } from "../ipc/ipc";
import { installSaveManagement } from "../editor/save/install";
import { registerCommand, setCommandFallback, setCommandGate, type CommandId } from "./commands";
import { sharedShellContext } from "./context";
import { commandLabel, describeError } from "./labels";
import { editorStatus } from "./editorStatus.svelte";
import { layout } from "./layout.svelte";
import { notify } from "./notifications.svelte";
import { describeConfigNotice, loadSettings } from "./settings";
import { closeActiveTab, closeSavedTabs, cycleTab, isFrontLoading } from "./tabActions";
import { installVaultEventHandlers, openVaultAt, pickAndOpenVault } from "./workspace.svelte";
import { vaultSwitching } from "./switching.svelte";
import { listenVaultRequests, markVaultRequestsReady, processVaultRequests, takeInitialVaultRequests } from "./vaultRequests";
import { installFileTree } from "../panes/fileTree/treeState.svelte";
import { installTagsOrder } from "../panes/tags/appTags";
import { newNoteCommand } from "../panes/fileTree/fileOps";

/** 「このアプリについて」を開く処理（Shell が登録する）。 */
export interface StartupOptions {
  readonly ipcMode?: IpcMode;
  readonly openAbout: () => void;
}

/** 前面のノートに対する操作（前面のタブを読み込み中の間は実行しない）。 */
const FRONT_NOTE_COMMANDS: ReadonlySet<CommandId> = new Set<CommandId>(["note.save"]);

function registerShellCommands(openAbout: () => void): void {
  const ctx = () => sharedShellContext();
  registerCommand("tab.close", async () => {
    await closeActiveTab(ctx());
  });
  registerCommand("tab.closeSaved", () => {
    closeSavedTabs(ctx());
  });
  registerCommand("tab.next", () => cycleTab(ctx(), 1));
  registerCommand("tab.previous", () => cycleTab(ctx(), -1));
  registerCommand("pane.toggleLeft", () => layout.toggle("left"));
  registerCommand("pane.toggleRight", () => layout.toggle("right"));
  registerCommand("search.vault", () => layout.requestVaultSearch());
  registerCommand("editor.toggleSource", () => {
    const editor = getEditor();
    editor.setSourceMode(!editor.sourceMode);
    editorStatus.refreshSourceMode(editor);
    notify("info", editor.sourceMode ? "ソース表示にしました" : "ライブプレビューにしました", { timeoutMs: 1500 });
  });
  registerCommand("vault.open", async () => {
    await pickAndOpenVault();
  });
  registerCommand("app.about", openAbout);
  // 前面のタブを読み込み中の間は、前面のノートへの操作を止める（前のノートに対して行わないため）
  setCommandGate((id) => {
    // Vault の切り替え中は、保存のほかは実行しない（確認の後に古い Vault を変えないため）
    if (vaultSwitching.active && id !== "note.save") {
      notify("info", "ノート保管フォルダを切り替えています。終わってからもう一度試してください", { timeoutMs: 2000 });
      return false;
    }
    if (!FRONT_NOTE_COMMANDS.has(id) || !isFrontLoading(ctx())) return true;
    notify("info", "ノートを読み込み中です。読み込みが終わってからもう一度試してください", { timeoutMs: 2000 });
    return false;
  });
  // E2（新規ノート）が登録するまで
  setCommandFallback((id) => notify("info", `「${commandLabel(id)}」はまだ使えません（準備中）`));
}

/** 起動する。失敗は通知で知らせ、例外にしない。 */
export async function startApp(options: StartupOptions): Promise<void> {
  try {
    await initIpc(options.ipcMode ?? "auto");
  } catch (e) {
    notify("error", `起動に失敗しました：${describeError(e)}`);
    return;
  }
  registerShellCommands(options.openAbout);
  // 保存管理（E6）：未保存の確認・Ctrl+S・自動保存・外部変更・終了時の保存（Vault を開く前につなぐ）
  await installSaveManagement();
  try {
    await installVaultEventHandlers();
  } catch (e) {
    notify("error", `ファイルの変更の通知を受け取れません：${describeError(e)}`);
  }
  // ファイルツリー（E2）：一覧の更新のイベントと Ctrl+N（新規ノート）
  try {
    await installFileTree();
  } catch (e) {
    notify("error", `ファイル一覧の変更の通知を受け取れません：${describeError(e)}`);
  }
  // タグのペイン（TS2）：並び順を Vault の開閉につなぐ（Vault を開く前に）
  installTagsOrder();
  registerCommand("note.new", () => newNoteCommand());
  let lastVault: string | null = null;
  try {
    const { settings, notices } = await loadSettings();
    for (const notice of notices) {
      const { message, details } = describeConfigNotice(notice);
      notify("warning", message, { details });
    }
    layout.load(settings.layout);
    lastVault = settings.lastVault;
  } catch (e) {
    notify("warning", `設定を読み込めませんでした。既定の設定で起動します：${describeError(e)}`);
  }
  // ほかのウィンドウからの頼み（設計書 12.6.2）。openVault（「このフォルダを Vault として開く」）があれば、
  // 最後の Vault の代わりにそれを開く
  try {
    await listenVaultRequests();
  } catch (e) {
    notify("error", `ほかのウィンドウからの頼みを受け取れません：${describeError(e)}`);
  }
  const initial = await takeInitialVaultRequests();
  const opensVault = initial.some((r) => r.kind === "openVault");
  if (lastVault !== null && !opensVault) await openVaultAt(lastVault);
  if (initial.length > 0) await processVaultRequests(undefined, initial);
  // 起動の間に積まれた頼みも、取り直して順に行う
  await markVaultRequestsReady();
}
