/**
 * ファイルモードのウィンドウの起動と、頼みの処理（設計書 12.6.2・12.6.6・12.6.13。FM1）。
 *
 * 1. IPC の送り先を決め、画像の解決をファイルモードのものにする
 * 2. 操作（キー・メニュー）を登録する（Ctrl+N は新規作成、Ctrl+O はファイルを開く。Vault の操作は何もしない）
 * 3. 保存管理（E6）をつなぐ（読み書きは read_file・save_file、外部変更は file-changed）
 * 4. 設定（自動保存の待ち時間など）とファイルモードの状態（右ペイン）を読む
 * 5. 頼みの列（window-requests）と「Vault の中」の合図（file-vault-membership）を受け、起動の最後に 1 回受け取る
 */
import { getEditor } from "../editor/controller";
import { findHeading } from "../editor/links/activate";
import { installSaveManagement, appSaveManager } from "../editor/save/install";
import { setImageSourceResolver } from "../editor/widgets/imageSource";
import type { FileWindowRequest, WindowRequestOutcome } from "../ipc/generated/contract";
import { initIpc, ipc, onEvent, type IpcMode } from "../ipc/ipc";
import { vaultPathKey } from "../ipc/path";
import { registerCommand, setCommandFallback, setCommandGate } from "../shell/commands";
import { sharedShellContext, type ShellContext } from "../shell/context";
import { editorStatus } from "../shell/editorStatus.svelte";
import { describeError } from "../shell/labels";
import { layout } from "../shell/layout.svelte";
import { notify } from "../shell/notifications.svelte";
import { openNote } from "../shell/openNote";
import { describeConfigNotice, loadSettings } from "../shell/settings";
import { closeActiveTab, closeSavedTabs, closeTabNow, cycleTab, isClosableSaved } from "../shell/tabActions";
import { fileWindow } from "./fileWindow.svelte";
import { fileImageResolver } from "./hooks";

export interface FileStartupOptions {
  readonly ipcMode?: IpcMode;
  readonly openAbout: () => void;
}

/** 前面のタブのファイル（無ければ null） */
export function activeFilePath(ctx: ShellContext = sharedShellContext()): string | null {
  return ctx.tabs.activeTab?.path ?? null;
}

/** 新規作成（設計書 12.6.13） */
export async function newFileCommand(ctx: ShellContext = sharedShellContext()): Promise<void> {
  try {
    const r = await ipc.createNewFile(activeFilePath(ctx));
    if (r.status === "alreadyOpen") {
      ctx.notify("info", "そのファイルはタブで開いています。そのタブの「元の場所に作り直す」を使ってください");
    }
  } catch (e) {
    ctx.notify("error", `新しいファイルを作れませんでした：${describeError(e)}`);
  }
}

/** ファイルを開く（設計書 12.6.13） */
export async function openFileCommand(ctx: ShellContext = sharedShellContext()): Promise<void> {
  try {
    const r = await ipc.pickFilesToOpen(activeFilePath(ctx));
    if (r.status === "done" && r.problems.length > 0) {
      ctx.notify(
        "warning",
        "開けなかったファイルがあります",
        { details: r.problems.map((p) => `${p.path}（${problemLabel(p.reason)}）`) },
      );
    }
  } catch (e) {
    ctx.notify("error", `ファイルを開けませんでした：${describeError(e)}`);
  }
}

function problemLabel(reason: string): string {
  switch (reason) {
    case "notFound":
      return "見つかりません";
    case "notMarkdown":
      return ".md のファイルではありません";
    case "obsidianFolder":
      return ".obsidian フォルダの中のファイルは開きません";
    case "isFolder":
      return "フォルダです";
    case "unreadable":
      return "読み取れません";
    case "backupNotRestored":
      return "保存の途中のバックアップが残っています";
    default:
      return "扱えないパスです";
  }
}

/** このフォルダを Vault として開く（設計書 12.6.6） */
export async function openFolderAsVaultCommand(ctx: ShellContext = sharedShellContext()): Promise<void> {
  const path = activeFilePath(ctx);
  if (path === null) return;
  try {
    await ipc.openFileFolderAsVault(path);
  } catch (e) {
    ctx.notify("error", `ノート保管フォルダとして開けませんでした：${describeError(e)}`);
  }
}

function registerFileCommands(openAbout: () => void): void {
  const ctx = () => sharedShellContext();
  registerCommand("tab.close", async () => {
    await closeActiveTab(ctx());
  });
  registerCommand("tab.closeSaved", () => {
    closeSavedTabs(ctx());
  });
  registerCommand("tab.next", () => cycleTab(ctx(), 1));
  registerCommand("tab.previous", () => cycleTab(ctx(), -1));
  registerCommand("pane.toggleRight", () => layout.toggle("right"));
  // Vault の操作はファイルモードでは何もしない（設計書 12.6.6）
  registerCommand("pane.toggleLeft", () => {});
  registerCommand("search.vault", () => {});
  registerCommand("vault.open", () => {});
  registerCommand("editor.toggleSource", () => {
    const editor = getEditor();
    editor.setSourceMode(!editor.sourceMode);
    editorStatus.refreshSourceMode(editor);
    notify("info", editor.sourceMode ? "ソース表示にしました" : "ライブプレビューにしました", { timeoutMs: 1500 });
  });
  registerCommand("note.new", () => newFileCommand());
  registerCommand("file.open", () => openFileCommand());
  registerCommand("file.openAsVault", () => openFolderAsVaultCommand());
  registerCommand("app.about", openAbout);
  setCommandGate(() => true);
  setCommandFallback(() => {});
}

// ───────────── 頼みの処理 ─────────────

let queue: Promise<void> = Promise.resolve();

/** 頼みの列を受け取って順に処理する（イベントと起動の最後に呼ぶ。重ならないよう順に行う） */
export function processFileRequests(ctx: ShellContext = sharedShellContext()): Promise<void> {
  queue = queue.then(async () => {
    let taken;
    try {
      taken = await ipc.takeFileWindowRequests();
    } catch (e) {
      ctx.notify("error", `開くファイルを受け取れませんでした：${describeError(e)}`);
      return;
    }
    fileWindow.setSession(taken.session);
    fileWindow.setInVault(taken.inVault);
    for (const request of taken.requests) {
      await handleRequest(request, ctx);
    }
  });
  return queue;
}

async function handleRequest(request: FileWindowRequest, ctx: ShellContext): Promise<void> {
  switch (request.kind) {
    case "openTab":
      await openFileTab(request.path, request.heading, ctx);
      return;
    case "startHandOver":
      void handOverToVault(request.path, ctx);
      return;
    case "handOverFinished":
      finishHandOver(request.path, request.id, request.outcome, ctx);
      return;
  }
}

/** ファイルのタブを開く（開いていれば前面）。見出しがあれば移動する */
export async function openFileTab(path: string, heading: string | null, ctx: ShellContext = sharedShellContext()): Promise<void> {
  const r = await openNote(path, undefined, ctx);
  if (!r.ok || heading === null || heading.trim() === "") return;
  const found = findHeading(ctx.editor.getOutline(r.docId) ?? [], heading);
  if (found === null) {
    ctx.notify("info", `見出しが見つかりません：#${heading}`);
    return;
  }
  ctx.editor.reveal(r.docId, { line: found.line });
}

/** 引き継ぎの保存の一時停止に使う番号（relocate の番号と重ならないよう負にする） */
let nextHoldId = -1;

/** 引き継ぎの試行（タブ 1 つにつき高々 1 つ） */
interface HandOverAttempt {
  readonly attempt: number;
  readonly path: string;
  readonly docId: string;
  readonly holdId: number;
  /** 引き継ぎを始めたときの編集の版 */
  readonly version: number;
  /** Rust が返した頼みの番号（開始の応答を待っている間は null） */
  id: number | null;
  /** 開始の応答より先に届いた結果 */
  early: WindowRequestOutcome | null;
}

let nextAttempt = 1;
const attempts = new Map<string, HandOverAttempt>();
/** 開始の応答より先に届いた結果（頼みの番号 → 結果） */
const earlyResults = new Map<number, { path: string; outcome: WindowRequestOutcome }>();

/** テスト用：今の引き継ぎの試行 */
export function handOverAttemptOf(path: string): Readonly<HandOverAttempt> | undefined {
  return attempts.get(vaultPathKey(path));
}

/**
 * Vault のウィンドウへ引き継ぐ（設計書 12.6.6 の引き継ぎの手順）。保存を済ませ、保存を止め、タブと登録を残したまま
 * 頼む。結果（handOverFinished）が、この試行の頼みの番号で opened のときだけ閉じる
 */
export async function handOverToVault(path: string, ctx: ShellContext = sharedShellContext()): Promise<void> {
  const key = vaultPathKey(path);
  if (attempts.has(key)) return;
  const tab = ctx.tabs.findByPath(path);
  if (!tab) return;
  const docId = tab.docId;
  const m = appSaveManager();
  try {
    if (m !== null && ctx.documents.get(docId) !== null) await m.flush(docId);
  } catch {
    // 保存の失敗は下の確かめで扱う
  }
  if (ctx.tabs.get(docId)?.path !== tab.path || attempts.has(key)) return;
  if (!isClosableSaved(ctx, docId)) {
    ctx.notify(
      "warning",
      "保存できていない（または読み込み中の）ため、ノート保管フォルダのウィンドウへ移せませんでした。保存してからもう一度試してください",
    );
    return;
  }
  const doc = ctx.documents.get(docId);
  if (doc === null) return;
  const holdId = nextHoldId--;
  ctx.documents.hold(docId, holdId);
  const attempt: HandOverAttempt = {
    attempt: nextAttempt++,
    path: tab.path,
    docId,
    holdId,
    version: doc.editVersion,
    id: null,
    early: null,
  };
  attempts.set(key, attempt);
  fileWindow.startHandOver(path, null);
  let id: number;
  try {
    id = (await ipc.handOverFileToVault(path)).id;
  } catch (e) {
    if (attempts.get(key) === attempt) endAttempt(attempt, ctx);
    ctx.notify("error", `ノート保管フォルダのウィンドウで開けませんでした：${describeError(e)}`);
    return;
  }
  // 応答を待つ間に終わった（タブを閉じた・別の試行になった）なら何もしない
  if (attempts.get(key) !== attempt) return;
  attempt.id = id;
  fileWindow.startHandOver(path, id);
  const early = earlyResults.get(id);
  if (early !== undefined) {
    earlyResults.delete(id);
    finishHandOver(path, id, early.outcome, ctx);
  }
}

/** 試行を終える（保存の一時停止を解き、引き継ぎ中を消す） */
function endAttempt(attempt: HandOverAttempt, ctx: ShellContext): void {
  attempts.delete(vaultPathKey(attempt.path));
  if (ctx.documents.get(attempt.docId) !== null) ctx.documents.release(attempt.docId, attempt.holdId);
  fileWindow.endHandOver(attempt.path);
}

/**
 * 引き継ぎの結果。今の試行の頼みの番号と同じときだけ当てはめ、opened なら、その試行のタブ（DocId）が同じパスのまま
 * 編集されていないときだけ閉じる（最後のタブなら空のウィンドウになる）
 */
export function finishHandOver(path: string, id: number, outcome: WindowRequestOutcome, ctx: ShellContext = sharedShellContext()): void {
  const attempt = attempts.get(vaultPathKey(path));
  if (attempt === undefined) return;
  if (attempt.id === null) {
    // 開始の応答より先に届いた：応答で番号が分かってから当てはめる
    earlyResults.set(id, { path, outcome });
    return;
  }
  if (attempt.id !== id) return;
  endAttempt(attempt, ctx);
  const tab = ctx.tabs.get(attempt.docId);
  if (!tab || vaultPathKey(tab.path) !== vaultPathKey(attempt.path)) return;
  if (outcome !== "opened") {
    ctx.notify("warning", "ノート保管フォルダのウィンドウで開けませんでした。このタブはそのまま残ります");
    return;
  }
  const doc = ctx.documents.get(attempt.docId);
  if (doc === null || doc.editVersion !== attempt.version) {
    // 引き継ぐ間に編集された：失わないよう閉じない（両方のウィンドウの保存は外部の変更として扱われる。設計書 8.4）
    ctx.notify("warning", "引き継ぐ間に編集されたため、このタブを閉じませんでした。保存してから閉じてください");
    return;
  }
  closeTabNow(ctx, attempt.docId);
}

/** タブが閉じられた・付け替えられたら、そのタブの引き継ぎの試行を無効にする（FileShell が呼ぶ） */
export function dropStaleHandOvers(ctx: ShellContext = sharedShellContext()): void {
  for (const attempt of [...attempts.values()]) {
    const tab = ctx.tabs.get(attempt.docId);
    if (!tab || vaultPathKey(tab.path) !== vaultPathKey(attempt.path)) endAttempt(attempt, ctx);
  }
}

// ───────────── 起動 ─────────────

/** 起動する。失敗は通知で知らせ、例外にしない */
export async function startFileApp(options: FileStartupOptions): Promise<void> {
  try {
    await initIpc(options.ipcMode ?? "auto");
  } catch (e) {
    notify("error", `起動に失敗しました：${describeError(e)}`);
    return;
  }
  setImageSourceResolver(fileImageResolver());
  registerFileCommands(options.openAbout);
  await installSaveManagement();
  try {
    const { notices } = await loadSettings();
    for (const notice of notices) {
      const { message, details } = describeConfigNotice(notice);
      notify("warning", message, { details });
    }
  } catch (e) {
    notify("warning", `設定を読み込めませんでした。既定の設定で起動します：${describeError(e)}`);
  }
  try {
    const state = await ipc.getFileModeState();
    layout.load({ leftOpen: false, leftWidth: 0, rightOpen: state.layout.rightOpen, rightWidth: state.layout.rightWidth });
  } catch {
    layout.load({ leftOpen: false, leftWidth: 0 });
  }
  layout.showRightTab("outline");
  try {
    await onEvent("window-requests", () => void processFileRequests());
    await onEvent("file-vault-membership", () => void processFileRequests());
  } catch (e) {
    notify("error", `開くファイルの知らせを受け取れません：${describeError(e)}`);
  }
  await processFileRequests();
}
