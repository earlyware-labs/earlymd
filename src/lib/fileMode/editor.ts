/**
 * ファイルモードのエディタの差し込み（設計書 12.6.5。FM1）。Vault モードの installEditor（shell/editorSetup.ts）の代わりに、
 * FileShell が部品を作る前に 1 回呼ぶ。リンクの操作はファイルモードのもの（hooks.ts）を使う。
 */
import type { EditorController } from "../editor/api";
import { createCodeMirrorController } from "../editor/codemirror";
import { getEditor, setEditor } from "../editor/controller";
import { ipc } from "../ipc/ipc";
import { tabs } from "../stores/tabs.svelte";
import { askConfirm } from "../shell/confirm.svelte";
import { GuardedEditor } from "../shell/guardedEditor";
import { vaultSwitching } from "../shell/switching.svelte";
import { fileWindow } from "./fileWindow.svelte";
import { describeError } from "../shell/labels";
import { notify } from "../shell/notifications.svelte";
import { createFileEditorHooks, type FileLinkDeps } from "./hooks";

/** アプリで使うクリックの処理の依存（呼んだ時点のエディタを使う） */
export function appFileLinkDeps(): FileLinkDeps {
  return {
    pathOf: (docId) => tabs.get(docId)?.path ?? null,
    openFileLink: (from, target) => ipc.openFileLink(from, target),
    revealFileAttachment: (from, target) => ipc.revealFileAttachment(from, target),
    openExternal: (url) => ipc.openExternal(url),
    getOutline: (docId) => getEditor().getOutline(docId),
    reveal: (docId, target) => getEditor().reveal(docId, target),
    notify: (level, message) => notify(level, message),
    confirm: (request) => askConfirm(request),
    describeError,
  };
}

let installed = false;

/** 【ファイルモードの起動で 1 回】エディタを差し込む。2 回目以降は差し込み済みのものを返す */
export function installFileEditor(): EditorController {
  if (!installed) {
    // 引き継ぎ中のタブには、API による編集（待っていた貼り付けの挿入など）も当てはめない（設計書 12.6.6）
    const inner = createCodeMirrorController(createFileEditorHooks(appFileLinkDeps));
    setEditor(
      new GuardedEditor(inner, (docId) => {
        const path = tabs.get(docId)?.path;
        return vaultSwitching.active || (path !== undefined && fileWindow.isHandingOver(path));
      }),
    );
    installed = true;
  }
  return getEditor();
}
