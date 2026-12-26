/**
 * タブの操作（E1。設計書 12.1・12.2、U-02）。
 *
 * タブのストア（tabs）を書き換えたら、エディタの前面のノートをそれに合わせる（syncEditor）。
 * 読み込み中のタブ（まだエディタに無いノート）が前面のときは、読み込みが終わったところで openNote が前面に出す。
 */
import { hasUnsavedChanges } from "../stores/documents.svelte";
import type { DocId } from "../stores/tabs.svelte";
import { confirmLeave } from "./guards";
import type { ShellContext } from "./context";

/**
 * 前面のタブのノートがエディタに表示されているなら、その DocId。前面のタブがまだ読み込み中
 * （エディタには前のノートが残っている）か、タブが無ければ null。
 * 前面のノートへの操作（入力・保存・移動など）は、これが null でないときだけ行う。
 */
export function frontDocId(ctx: Pick<ShellContext, "tabs" | "editor">): DocId | null {
  const active = ctx.tabs.activeDocId;
  return active !== null && ctx.editor.shownDocId === active ? active : null;
}

/** 前面のタブが読み込み中か（エディタを隠して「読み込み中」を出す）。 */
export function isFrontLoading(ctx: Pick<ShellContext, "tabs" | "editor">): boolean {
  return ctx.tabs.activeDocId !== null && frontDocId(ctx) === null;
}

/** エディタの前面のノートを、タブの前面に合わせる。 */
export function syncEditor(ctx: ShellContext): void {
  const active = ctx.tabs.activeDocId;
  if (active !== null && ctx.editor.hasDocument(active) && ctx.editor.shownDocId !== active) {
    ctx.editor.showDocument(active);
  }
}

export function activateTab(ctx: ShellContext, docId: DocId): void {
  ctx.tabs.activate(docId);
  syncEditor(ctx);
}

/** Ctrl+Tab（delta=1）・Ctrl+Shift+Tab（delta=-1）。 */
export function cycleTab(ctx: ShellContext, delta: 1 | -1): void {
  ctx.tabs.activateRelative(delta);
  syncEditor(ctx);
}

/** ドラッグでの並べ替え。toIndex は、動かすタブを取り除く前の並びでの挿入位置（落とした場所の左のタブ数）。 */
export function moveTab(ctx: ShellContext, docId: DocId, toIndex: number): void {
  const from = ctx.tabs.tabs.findIndex((t) => t.docId === docId);
  if (from < 0) return;
  // 取り除くと右側のタブが 1 つずつ左へずれるので、右へ動かすときは 1 引く
  const to = toIndex > from ? toIndex - 1 : toIndex;
  if (to !== from) ctx.tabs.move(docId, to);
}

/**
 * タブを閉じる。未保存の確認（guards.ts）で取りやめたら false。
 * 閉じたら、保存状態とエディタのノートも捨て、新しく前面になったタブをエディタに出す。
 */
export async function closeTab(ctx: ShellContext, docId: DocId): Promise<boolean> {
  if (ctx.tabs.get(docId) === null) return false;
  if (!(await confirmLeave([docId], "close-tab"))) return false;
  // 確認の間に閉じられていれば何もしない
  if (ctx.tabs.get(docId) === null) return false;
  closeTabNow(ctx, docId);
  return true;
}

/** 確認をせずにタブを閉じる（読み込みに失敗したタブなど）。 */
export function closeTabNow(ctx: ShellContext, docId: DocId): void {
  ctx.tabs.close(docId);
  if (ctx.documents.get(docId) !== null) ctx.documents.unregister(docId);
  ctx.editor.closeDocument(docId);
  syncEditor(ctx);
}

/**
 * 保存済みのタブをまとめて閉じるときに閉じてよいか（U-06。設計書 12.4 の「閉じる対象」）。
 * 読み込みが終わっていて、未保存の変更が無く、保存中・保存失敗・競合・削除された（phase が idle 以外）でなく、
 * 付け替えの途中（heldBy）でなく、IME の変換中でないこと。読み取り専用かどうかは問わない（2026-12-01 に決めた）。
 * IME は前面のタブに限らず確かめる（前面が読み込み中の間は、エディタに直前のノートが残っていて変換中のことがある）。
 */
export function isClosableSaved(ctx: Pick<ShellContext, "documents" | "editor">, docId: DocId): boolean {
  const doc = ctx.documents.get(docId);
  if (doc === null) return false;
  return !hasUnsavedChanges(doc) && doc.phase === "idle" && doc.heldBy === null && !ctx.editor.isComposing(docId);
}

/** 保存済みのタブをまとめて閉じるときに閉じるタブ（並び順）。メニューの有効・無効にも使う。 */
export function closableSavedTabs(ctx: Pick<ShellContext, "tabs" | "documents" | "editor">): DocId[] {
  return ctx.tabs.tabs.filter((t) => isClosableSaved(ctx, t.docId)).map((t) => t.docId);
}

/**
 * 保存済みのタブをまとめて閉じる（U-06。設計書 12.4）。閉じたタブの DocId を返す（無ければ空で、何も変えない）。
 * 実行した時点の状態で対象を選び、待たずにまとめて閉じる。未保存の確認と保存はしない（保存済みのものしか閉じないため）。
 * エディタの前面のノートは最後に 1 回だけ合わせる（途中のタブを表示しない）。
 */
export function closeSavedTabs(ctx: ShellContext): DocId[] {
  const ids = closableSavedTabs(ctx);
  if (ids.length === 0) return ids;
  ctx.tabs.closeMany(ids);
  for (const id of ids) {
    if (ctx.documents.get(id) !== null) ctx.documents.unregister(id);
    ctx.editor.closeDocument(id);
  }
  syncEditor(ctx);
  return ids;
}

/** Ctrl+W：前面のタブを閉じる。 */
export async function closeActiveTab(ctx: ShellContext): Promise<boolean> {
  const active = ctx.tabs.activeDocId;
  return active === null ? false : closeTab(ctx, active);
}
