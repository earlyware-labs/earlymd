/**
 * アプリで使う検索ペインの状態（E3）。ペインのタブを切り替えて部品が作り直されても、検索語と結果を保つ。
 */
import { getEditor } from "../../editor/controller";
import { ipc } from "../../ipc/ipc";
import { describeError } from "../../shell/labels";
import { openNote } from "../../shell/openNote";
import { documents } from "../../stores/documents.svelte";
import { indexCache } from "../../stores/indexCache.svelte";
import { tabs } from "../../stores/tabs.svelte";
import { collectUnsavedTexts } from "../../stores/unsaved";
import { SearchState } from "./searchState.svelte";

export const searchPane = new SearchState({
  cache: indexCache,
  search: (args) => ipc.search(args),
  unsaved: () => collectUnsavedTexts(documents, getEditor()),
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

let watching = false;

/** 索引の変化での検索し直しを始める（最初の取り付けで 1 回だけ。以後はアプリの終わりまで続ける）。 */
export function ensureSearchWatch(): void {
  if (watching) return;
  watching = true;
  searchPane.watch();
}
