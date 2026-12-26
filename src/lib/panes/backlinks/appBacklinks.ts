/**
 * アプリで使うバックリンクのペインの状態を作る（E5）。
 */
import { getEditor } from "../../editor/controller";
import { ipc } from "../../ipc/ipc";
import { describeError } from "../../shell/labels";
import { openNote } from "../../shell/openNote";
import { indexCache } from "../../stores/indexCache.svelte";
import { tabs } from "../../stores/tabs.svelte";
import { BacklinksState } from "./backlinksState.svelte";

export function createAppBacklinks(): BacklinksState {
  return new BacklinksState({
    cache: indexCache,
    getBacklinks: (path) => ipc.getBacklinks(path),
    activePath: () => tabs.activeTab?.path ?? null,
    openNote: async (path) => {
      const r = await openNote(path);
      return r.ok ? r.docId : null;
    },
    activeDocId: () => tabs.activeDocId,
    getText: (docId) => getEditor().getText(docId),
    reveal: (docId, target) => {
      getEditor().reveal(docId, target);
    },
    describeError,
  });
}
