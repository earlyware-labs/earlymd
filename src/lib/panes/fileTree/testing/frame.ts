/**
 * テスト用：ファイルツリーが「次のフレーム」にまとめて当てはめる vault-changed（PF1。treeState.svelte.ts の
 * frameScheduler）を、当てはめ終わるまで待つ（TF2。製品のコードからは使わない）。
 *
 * frameScheduler は、変更が届いたときに requestAnimationFrame（と 100 ms の上限）で当てはめを予約する。jsdom の
 * requestAnimationFrame（vitest の jsdom の環境は pretendToBeVisual）は、同じフレームの呼び出しを予約した順に呼ぶ。
 * そのため、変更が届いた後に予約したフレームが来た時点で、当てはめは済んでいる（100 ms の上限が先に来たなら、それより前に
 * 済んでいる）。決まった回数の setTimeout(0) を待つ形は、ループが細かく起こされると 1 フレームより早く終わり、当てはめの
 * 前に確かめが走る。
 */
import { flushSync } from "svelte";

/**
 * 次のフレームまで待ち、画面を描き直す。変更が届いた（vault-changed を受け取った）後に呼ぶこと。届く前に呼ぶと、
 * そのフレームの後に届いた変更は当てはめていない。
 */
export async function nextFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") {
    throw new Error("requestAnimationFrame がありません（jsdom の pretendToBeVisual が要る）");
  }
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  flushSync();
}
