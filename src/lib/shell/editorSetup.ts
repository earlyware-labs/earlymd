/**
 * エディタの差し替え（契約 docs/contracts/frontend.md 3.4）。起動時に、どのノートも開く前に 1 回だけ呼ぶ。
 *
 * D1 の本物（CodeMirror。createCodeMirrorController）を差し込む。hooks は E7 の本物（リンクの操作・存在表示・
 * `[[` の補完。src/lib/editor/links/）に、Vault の場所（vaultRoot。E1 が持つ）を渡したもの（契約 3.5）。
 */
import type { EditorController, EditorHooks } from "../editor/api";
import { createCodeMirrorController } from "../editor/codemirror";
import { getEditor, setEditor } from "../editor/controller";
import type { LinkActionDeps } from "../editor/links/activate";
import { createLinkHooks } from "../editor/links/hooks";
import { NoteNameSync } from "../editor/links/noteNames.svelte";
import { candidatePicker } from "../editor/links/picker.svelte";
import { RecentNotes } from "../editor/links/recent";
import { createVaultWatch } from "../editor/links/vaultWatch.svelte";
import { ipc } from "../ipc/ipc";
import { indexCache } from "../stores/indexCache.svelte";
import { tabs } from "../stores/tabs.svelte";
import { askConfirm } from "./confirm.svelte";
import { sharedShellContext } from "./context";
import { GuardedEditor } from "./guardedEditor";
import { describeError } from "./labels";
import { openNote } from "./openNote";
import { vaultSwitching } from "./switching.svelte";
import { workspace } from "./workspace.svelte";

/** 補完・存在表示に使うノート名の一覧（E7）。新しい一覧が入ったら存在表示を作り直させる。 */
const noteNames = new NoteNameSync({
  cache: indexCache,
  list: () => ipc.listNoteNames(),
  onUpdated: () => getEditor().refreshDecorations(),
});

/**
 * Vault の世代（切り替え中は null）。リンクの操作の途中で Vault が変わったら、後の IPC・オープンをしない（E7）。
 * tabs.vaultGeneration は Vault の切り替え（resetWorkspace の tabs.clear）で増える。
 */
const vaultWatch = createVaultWatch(() => (vaultSwitching.active ? null : tabs.vaultGeneration));

/** 最近開いたノート（`[[` の補完で上位に並べる。E7）。 */
const recentNotes = new RecentNotes();

/** リンクのクリックの処理に使う依存（クリックのたびに作る。エディタは呼んだ時点のもの）。 */
function linkActionDeps(): LinkActionDeps {
  const ctx = sharedShellContext();
  return {
    ipc: {
      resolveLink: (target, kind, source) => ipc.resolveLink(target, kind, source),
      createNote: (path) => ipc.createNote(path),
      openExternal: (url) => ipc.openExternal(url),
      openAttachment: (path) => ipc.openAttachment(path),
      revealInExplorer: (path) => ipc.revealInExplorer(path),
    },
    pathOf: (docId) => ctx.tabs.get(docId)?.path ?? null,
    openNote: (path) => openNote(path, undefined, ctx),
    getOutline: (docId) => ctx.editor.getOutline(docId),
    reveal: (docId, target) => ctx.editor.reveal(docId, target),
    notify: (level, message) => ctx.notify(level, message),
    confirm: (request, signal) => askConfirm(request, signal),
    pickCandidate: (request, signal) => candidatePicker.ask(request, signal),
    vault: vaultWatch,
    describeError,
  };
}

/** アプリで使う EditorHooks（E7 の本物。vaultRoot は E1 の workspace.vault.root）。 */
export function createAppEditorHooks(): EditorHooks {
  return createLinkHooks({
    actionDeps: linkActionDeps,
    pathOf: (docId) => tabs.get(docId)?.path ?? null,
    noteNames,
    recent: recentNotes,
    vaultRoot: () => workspace.vault?.root ?? null,
  });
}

/** アプリで使うエディタを作る。 */
export function createAppEditor(): EditorController {
  return createCodeMirrorController(createAppEditorHooks());
}

let installed = false;

/** Vault の切り替え中は API による編集を断る包みをかける（guardedEditor.ts）。 */
export function guardEditor(editor: EditorController): GuardedEditor {
  return new GuardedEditor(editor, () => vaultSwitching.active);
}

/** リンクの操作の裏方（ノート名の取り直し、最近開いたノートの記録。E7）を動かす。 */
function startLinkServices(editor: EditorController): void {
  noteNames.watch();
  editor.subscribe((event) => {
    if (event.type !== "shown" || event.docId === null) return;
    const path = tabs.get(event.docId)?.path;
    if (path !== undefined) recentNotes.record(path);
  });
}

/** 【E1 の起動処理で 1 回】アプリのエディタを差し込む。2 回目以降は差し込み済みのものを返す。 */
export function installEditor(): EditorController {
  if (!installed) {
    setEditor(guardEditor(createAppEditor()));
    startLinkServices(getEditor());
    installed = true;
  }
  return getEditor();
}
