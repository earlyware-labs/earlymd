/**
 * 未保存の内容がある場面の確認（タブを閉じる・Vault の切り替え・ごみ箱へ送る・終了。設計書 8.2）。
 *
 * 確認ダイアログの本体（保存する／破棄する／取りやめるの選択と、保存してから続ける処理）は E6 の担当
 * （実装計画 E6「未保存時の確認」）。E6 は setUnsavedGuard で差し替える。
 * それまでは E1 の仮のもの（破棄して続けるか、取りやめるかを尋ねる）を使う。
 */
import type { DocId } from "../stores/tabs.svelte";

/**
 * 確認の理由。close-tab：タブを閉じる（E1）、switch-vault：別の Vault を開く（E1）、
 * trash：開いているノート・それを含むフォルダをごみ箱へ送る（E2）、exit：アプリを終了する（E6 の終了処理）。
 */
export type UnsavedGuardReason = "close-tab" | "switch-vault" | "trash" | "exit";

/**
 * docIds（未保存かどうかは問わない。閉じようとしているノート全部）について、続けてよいかを決める。
 * true なら続ける（必要なら保存を済ませてから true を返す）。false なら取りやめる。
 */
export type UnsavedGuard = (docIds: readonly DocId[], reason: UnsavedGuardReason) => Promise<boolean>;

let guard: UnsavedGuard = () => Promise.resolve(true);

/** 【E1（仮のもの）・E6】確認の処理を差し替える。 */
export function setUnsavedGuard(next: UnsavedGuard): void {
  guard = next;
}

/** 閉じてよいか確かめる。 */
export function confirmLeave(docIds: readonly DocId[], reason: UnsavedGuardReason): Promise<boolean> {
  return guard(docIds, reason);
}
