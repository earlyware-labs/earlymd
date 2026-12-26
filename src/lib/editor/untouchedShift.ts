/**
 * 変更が触れない範囲の位置のずれを、変更の数によらず速く求める（F1。Q4 の 4 章の 4）。
 *
 * CodeMirror の `ChangeDesc.touchesRange`・`mapPos` は、変更の先頭から順に調べるので、変更の数に比例して時間が
 * かかる。リンクの一括書き換えのように 1 つの transaction に数千の変更があると、覚えた範囲（ブロック・参照の定義・
 * 見出し。3 MB のノートで数万個）を 1 つずつ写すだけで、範囲の数×変更の数（数億回）になり、画面が数秒止まった。
 * ここでは変更の範囲を一度だけ並べておき、範囲ごとに二分探索で調べる。
 */
import type { ChangeDesc } from "@codemirror/state";

export class UntouchedShift {
  /** 変更の範囲（変更前の位置）。並びは位置の順で、重ならない */
  readonly #fromA: number[] = [];
  readonly #toA: number[] = [];
  /** #shiftBefore[i]：i 番目より前の変更による位置のずれの合計（長さは変更の数＋1） */
  readonly #shiftBefore: number[] = [0];

  constructor(changes: ChangeDesc) {
    // individual：挿入だけの変更（長さ 0）も 1 つずつ（touchesRange と同じ単位）
    changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      this.#fromA.push(fromA);
      this.#toA.push(toA);
      this.#shiftBefore.push(this.#shiftBefore[this.#shiftBefore.length - 1] + (toB - fromB) - (toA - fromA));
    }, true);
  }

  /** 変更の数 */
  get size(): number {
    return this.#fromA.length;
  }

  /**
   * 範囲 [from, to]（変更前の位置）に変更が触れなければ（端を含む）、変更後の位置へのずれ（新しい位置 − 古い位置）。
   * 触れれば null。`changes.touchesRange(from, to) === false` のときの `changes.mapPos(from) - from` と同じ
   * （範囲の端に変更が無いので、mapPos の assoc によらない。範囲の中の位置はすべて同じだけずれる）。
   */
  shift(from: number, to: number): number | null {
    // toA が from 以上の最初の変更
    let lo = 0;
    let hi = this.#toA.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.#toA[mid] < from) lo = mid + 1;
      else hi = mid;
    }
    if (lo < this.#fromA.length && this.#fromA[lo] <= to) return null;
    return this.#shiftBefore[lo];
  }
}
