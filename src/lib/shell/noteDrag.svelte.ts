/**
 * タブからファイルツリーへのノートのドラッグ（FX3）。
 *
 * タブ（TabBar.svelte）をつかんでツリーのフォルダへ落とすと、そのノートをフォルダへ移動する。
 * `dataTransfer.getData` は `dragover` の間は読めないので、ツリーは次の 2 つで判別する。
 * - `dataTransfer.types` に `TAB_NOTE_DRAG_TYPE` がある（ほかのドラッグ・別のウィンドウからのドラッグと区別する）
 * - ドラッグ中のタブの DocId（この共有の状態）。パスは落とす時点のタブから引く（ドラッグの間に付け替わってもよい）
 *
 * `text/plain` は入れない（エディタなどに落としたとき、パスが文字列として挿入されないように）。
 */
import type { VaultPath } from "../ipc/generated/contract";
import type { DocId } from "../stores/tabs.svelte";

/** タブバーの中での並べ替えに使うデータの種類（値は DocId） */
export const TAB_DRAG_TYPE = "application/x-earlymd-tab";
/** ツリーへ落とせるノートのタブであることを示すデータの種類（値はドラッグを始めたときのパス） */
export const TAB_NOTE_DRAG_TYPE = "application/x-earlymd-tab-note";

class TabDragState {
  #docId = $state<DocId | null>(null);

  /** ドラッグ中のタブ。ドラッグ中でなければ null */
  get docId(): DocId | null {
    return this.#docId;
  }

  /** 【TabBar】dragstart で設定し、dragend で消す。 */
  set(docId: DocId | null): void {
    this.#docId = docId;
  }
}

/** アプリ全体で 1 つのドラッグ中のタブ。 */
export const tabDrag = new TabDragState();

/** タブがツリーへ落とせるノートを持つかを調べるのに使う、タブの状態の引き方。 */
export interface TabNoteLookup {
  /** タブのパス（タブが無ければ null） */
  readonly pathOf: (docId: DocId) => VaultPath | null;
  /** ノートを読み込み終えているか（読み込み中のタブは落とせない） */
  readonly isLoaded: (docId: DocId) => boolean;
}

/**
 * ツリーへ落とせるタブのノートのパス。タブのドラッグでない・タブが無い・パスが無い・読み込み中なら null。
 * types はドラッグの `dataTransfer.types`。
 */
export function tabNoteSource(types: readonly string[], docId: DocId | null, lookup: TabNoteLookup): VaultPath | null {
  if (docId === null || !types.includes(TAB_NOTE_DRAG_TYPE)) return null;
  const path = lookup.pathOf(docId);
  if (path === null || path === "") return null;
  if (!lookup.isLoaded(docId)) return null;
  return path;
}
