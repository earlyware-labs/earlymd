// 変更が触れない範囲のずれ（UntouchedShift。F1）が、CodeMirror の touchesRange・mapPos と同じ答えになることを確かめる。
import { describe, expect, it } from "vitest";
import { ChangeSet } from "@codemirror/state";
import type { ChangeSpec } from "@codemirror/state";
import { UntouchedShift } from "./untouchedShift";

/** 決まった種の乱数（mulberry32） */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("UntouchedShift", () => {
  it("乱数の変更（挿入・削除・置き換え、端で接するものを含む）と範囲で、touchesRange・mapPos と一致する", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rand = random(seed);
      const length = 50 + Math.floor(rand() * 200);
      const specs: ChangeSpec[] = [];
      let pos = 0;
      while (pos < length) {
        pos += Math.floor(rand() * 12);
        if (pos > length) break;
        const del = rand() < 0.5 ? 0 : Math.min(length - pos, Math.floor(rand() * 5));
        const insert = rand() < 0.3 ? "" : "x".repeat(1 + Math.floor(rand() * 4));
        if (del > 0 || insert !== "") specs.push({ from: pos, to: pos + del, insert });
        pos += del;
      }
      const changes = ChangeSet.of(specs, length);
      // compose したものも（複数の transaction を合わせた変更）
      const second = ChangeSet.of([{ from: 0, insert: "y" }], changes.newLength);
      for (const c of [changes, changes.compose(second), changes.desc]) {
        const shift = new UntouchedShift(c);
        for (let k = 0; k < 300; k++) {
          const from = Math.floor(rand() * (c.length + 1));
          const to = Math.min(c.length, from + Math.floor(rand() * 10));
          const expected = c.touchesRange(from, to) !== false ? null : c.mapPos(from) - from;
          expect(shift.shift(from, to), `seed ${seed} [${from}, ${to}]`).toBe(expected);
          if (expected !== null) {
            expect(c.mapPos(to, 1) - to).toBe(expected);
            expect(c.mapPos(from, 1) - from).toBe(expected);
          }
        }
      }
    }
  });

  it("変更が無ければずれは 0", () => {
    const shift = new UntouchedShift(ChangeSet.empty(10));
    expect(shift.size).toBe(0);
    expect(shift.shift(0, 10)).toBe(0);
  });
});
