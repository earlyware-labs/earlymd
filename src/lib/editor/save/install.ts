/**
 * 保存管理（E6）をアプリにつなぐ。E1 の起動処理（shell/startup.ts）が、IPC の送り先を決めた後に 1 回呼ぶ。
 *
 * - エディタの通知を受ける（自動保存・IME の延期・タブの切り替えでの保存）
 * - 未保存の確認（setUnsavedGuard）を本物にする
 * - Ctrl+S（note.save）を登録する
 * - vault-changed を受ける（外部変更の帯・読み込み直し）
 * - ウィンドウを閉じる前に保存と確認をする（Tauri の中だけ）
 */
import type { NoteContent, SaveNoteArgs, SaveOutcome, VaultChangedPayload, VaultPath } from "../../ipc/generated/contract";
import type { FileChangedPayload } from "../../ipc/generated/contract";
import { ipc, isTauri, onEvent } from "../../ipc/ipc";
import { fileWindow } from "../../fileMode/fileWindow.svelte";
import { isFileMode } from "../../shell/mode";
import { registerCommand } from "../../shell/commands";
import { sharedShellContext } from "../../shell/context";
import { setUnsavedGuard } from "../../shell/guards";
import { describeError } from "../../shell/labels";
import { closeTab, closeTabNow, frontDocId } from "../../shell/tabActions";
import { flushVaultState, invalidateIndexAfterSave, workspace } from "../../shell/workspace.svelte";
import { fileTree } from "../../panes/fileTree/treeState.svelte";
import type { DocId } from "../../stores/tabs.svelte";
import { ownSaveHandler } from "./afterSave";
import { saveDialogs } from "./dialogs.svelte";
import { installExitHook, type ClosableWindow } from "./exit";
import { SaveManager } from "./manager";
import { saveNotices } from "./notices.svelte";

let manager: SaveManager | null = null;

/**
 * モードごとの読み書きの送り先（共有契約 1.4 の DocumentBackend。設計書 12.6.6）。
 * Vault モードは read_note・save_note、ファイルモードは read_file・save_file（パスは FilePath）
 */
export interface DocumentBackend {
  readonly readNote: (path: VaultPath) => Promise<NoteContent>;
  readonly saveNote: (args: SaveNoteArgs) => Promise<SaveOutcome>;
}

/** 【ファイルモード】保存ダイアログで選んで、別名で保存が終わっていない保存先（キー → 数） */
const pendingSaveTargets = new Map<string, number>();

/** 進めている保存先の数を増減し、増減した後の数を返す */
function holdSaveTarget(target: string, delta: number): number {
  const key = target.toLowerCase();
  const n = Math.max(0, (pendingSaveTargets.get(key) ?? 0) + delta);
  if (n === 0) pendingSaveTargets.delete(key);
  else pendingSaveTargets.set(key, n);
  return n;
}

/**
 * 【ファイルモード】使わなかった保存先の登録を消す処理。
 * Rust は保存ダイアログで選んだ時点（応答より前）で登録するので、応答を待っている保存先の選択がある間は消さずに
 * 後回しにする。また、登録を消している間は新しい保存先の選択を始めない（消す処理と登録が入れ違わないよう、
 * 画面側で一列にする）
 */
let pendingPicks = 0;
let closing: Promise<void> = Promise.resolve();
const deferredCloses = new Set<string>();

/**
 * 消している登録が無くなるまで待ってから、保存先の選択を始めたことにする（pendingPicks を増やす）。待ち終わった確かめと
 * 増やす処理を同じ続きの中で行い、その間にほかの試行が消す処理を積めないようにする。
 * 待つ間に新しく消し始めたら、それも待つ
 */
async function beginPick(): Promise<void> {
  for (;;) {
    const current = closing;
    await current;
    if (current === closing) {
      pendingPicks += 1;
      return;
    }
  }
}

/** 後回しにした登録を、選択の応答待ちが無くなってから消す（ほかの試行・タブが使っていれば消さない） */
function flushDeferredCloses(stillUsed: (target: string) => boolean): void {
  if (pendingPicks > 0) return;
  for (const target of deferredCloses) {
    if ((pendingSaveTargets.get(target.toLowerCase()) ?? 0) > 0 || stillUsed(target)) continue;
    closing = closing.then(() => ipc.closeFile(target).then(() => undefined, () => undefined));
  }
  deferredCloses.clear();
}

export function documentBackend(): DocumentBackend {
  if (isFileMode()) {
    return {
      readNote: (path) => ipc.readFile(path),
      saveNote: (args) => ipc.saveFile(args),
    };
  }
  return {
    readNote: (path) => ipc.readNote(path),
    saveNote: (args) => ipc.saveNote(args),
  };
}

/** file-changed を vault-changed の形にする（保存管理は同じ処理で扱う。設計書 12.6.7） */
export function fileChangedAsVaultChanged(payload: FileChangedPayload): VaultChangedPayload {
  return {
    session: payload.session,
    changes: payload.changes.map((c) =>
      c.type === "modified"
        ? { type: "modified", path: c.path, fingerprint: c.fingerprint, origin: "external", created: null }
        : { type: "removed", path: c.path, kind: "note", origin: "external" },
    ),
  };
}

/** アプリの保存管理（installSaveManagement の前は null）。 */
export function appSaveManager(): SaveManager | null {
  return manager;
}

/** 帯の「タブを閉じる」（未保存の確認を通す）。 */
export function closeTabFromBanner(docId: DocId): void {
  void closeTab(sharedShellContext(), docId);
}

/**
 * 終了の準備：すべて保存し、保存できなかったノートを確認し、開いているタブの一覧を保存する。
 * タブの一覧の保存を待つ間の入力・タブの変化は、prepareExit が見つけて保存と確認からやり直す。
 */
function prepareExit(m: SaveManager): Promise<boolean> {
  let warned = false;
  return m.prepareExit(async () => {
    if (!(await flushVaultState()) && !warned) {
      warned = true;
      sharedShellContext().notify("warning", "開いていたタブの一覧を保存できませんでした（次に起動したときに復元されません）");
    }
  });
}

/** 【E1 の起動処理で 1 回】保存管理をつなぐ。失敗は通知で知らせ、例外にしない。 */
export async function installSaveManagement(): Promise<SaveManager> {
  if (manager) return manager;
  const ctx = sharedShellContext();
  const fileMode = isFileMode();
  const backend = documentBackend();
  const m = new SaveManager({
    tabs: ctx.tabs,
    documents: ctx.documents,
    editor: ctx.editor,
    saveNote: (args) => backend.saveNote(args),
    readNote: (path) => backend.readNote(path),
    notify: ctx.notify,
    // ファイルモードの「別名で保存」「別の場所に保存」はネイティブの保存ダイアログ（pick_file_save_path）で選ぶ
    ui: fileMode
      ? {
          askConflict: (r) => saveDialogs.askConflict(r),
          askMissing: (r) => saveDialogs.askMissing(r),
          askUnsaved: (r) => saveDialogs.askUnsaved(r),
          withdrawMissing: (docId) => saveDialogs.withdrawMissing(docId),
          updateMissing: (docId, movedTo) => saveDialogs.updateMissing(docId, movedTo),
          askPath: async (request) => {
            // 保存ダイアログの最初のフォルダは元のファイルのフォルダ（request.source。登録したパス）。
            // 既定の名前は入力欄の候補（「名前 (コピー).md」など）のファイル名
            const from = request.source ?? request.initial;
            const name = request.initial.slice(Math.max(request.initial.lastIndexOf("\\"), request.initial.lastIndexOf("/")) + 1);
            await beginPick();
            let picked: string | null = null;
            try {
              picked = await ipc.pickFileSavePath(from, name);
            } catch (e) {
              ctx.notify("warning", `その場所には保存できません：${describeError(e)}`);
            } finally {
              pendingPicks -= 1;
              if (picked !== null) holdSaveTarget(picked, 1);
              flushDeferredCloses((t) => ctx.tabs.findByPath(t) !== null);
            }
            return picked;
          },
        }
      : saveDialogs,
    // ファイルモードは Rust が返した絶対パスを解釈せずにそのまま使い、使わなかった保存先の登録を消す
    ...(fileMode
      ? {
          normalizeSavePath: (answer: string) => (answer.trim() === "" ? null : answer),
          onSaveAsTarget: (target: VaultPath, adopted: boolean) => {
            // ほかの別名で保存が同じ保存先を選んで進めている間は、その登録を消さない
            const others = holdSaveTarget(target, -1);
            if (adopted || others > 0 || ctx.tabs.findByPath(target) !== null) return;
            deferredCloses.add(target);
            flushDeferredCloses((t) => ctx.tabs.findByPath(t) !== null);
          },
        }
      : {}),
    notices: saveNotices,
    closeTab: (docId) => closeTabNow(sharedShellContext(), docId),
    frontDocId: () => frontDocId(sharedShellContext()),
    vaultSession: () => (fileMode ? fileWindow.session : (workspace.vault?.session ?? null)),
    // 索引のキャッシュを捨て、save_note でできたノート（別名で保存・作り直し）をツリーに足す（afterSave.ts）
    onSaved: ownSaveHandler({
      currentSession: () => workspace.vault?.session ?? null,
      invalidateIndex: invalidateIndexAfterSave,
      noteSaved: (path, saved) => fileTree.noteSaved(path, saved.fingerprint, saved.created),
    }),
  });
  manager = m;
  m.attach();
  setUnsavedGuard((docIds, reason) => m.confirmLeave(docIds, reason));
  registerCommand("note.save", () => m.saveFront());
  try {
    if (fileMode) {
      await onEvent("file-changed", (payload) => m.handleVaultChanged(fileChangedAsVaultChanged(payload)));
    } else {
      await onEvent("vault-changed", (payload) => m.handleVaultChanged(payload));
    }
  } catch (e) {
    ctx.notify("error", `外部での変更の通知を受け取れません：${describeError(e)}`);
  }
  if (isTauri()) {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win: ClosableWindow = getCurrentWindow();
      await installExitHook(win, () => prepareExit(m), ctx.notify);
    } catch (e) {
      ctx.notify("warning", `終了時の保存の確認を準備できませんでした：${describeError(e)}`);
    }
  }
  return m;
}
