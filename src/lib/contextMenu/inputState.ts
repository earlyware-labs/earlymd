/**
 * 文字の入力欄の判定と、入力欄ごとの記録（IME の変換中か・操作の世代）。設計書 12.7.1・12.7.4。CM1。
 */

/** 文字の入力欄：`<textarea>` と、文字を入力する `<input>`（type が無い・text・search）で、disabled でないもの */
export function isTextInput(target: unknown): target is HTMLInputElement | HTMLTextAreaElement {
  if (target instanceof HTMLTextAreaElement) return !target.disabled;
  if (target instanceof HTMLInputElement) return (target.type === "text" || target.type === "search") && !target.disabled;
  return false;
}

const composing = new WeakSet<Element>();
const generations = new WeakMap<Element, number>();

/** IME の変換中か（compositionstart から compositionend まで） */
export function isInputComposing(input: Element): boolean {
  return composing.has(input);
}

export function setInputComposing(input: Element, on: boolean): void {
  if (on) composing.add(input);
  else composing.delete(input);
}

/**
 * 入力欄の操作の世代。input・selectionchange・keydown・paste・cut・compositionstart と、メニューの貼り付けの開始で 1 つ増える。
 * 貼り付けで読み取りを待つ間に利用者が同じ入力欄を操作したら、古い選択範囲を戻さずにやめるために使う（12.7.4）
 */
export function inputGeneration(input: Element): number {
  return generations.get(input) ?? 0;
}

export function bumpInputGeneration(input: Element): number {
  const next = inputGeneration(input) + 1;
  generations.set(input, next);
  return next;
}
