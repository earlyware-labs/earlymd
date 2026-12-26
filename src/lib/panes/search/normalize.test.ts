// 検索の正規化（E3）が、IPC 契約の規則の参照実装（モックの text.ts）と同じ結果・同じ原文の範囲になることを確かめる。
import { describe, expect, it } from "vitest";
import { normalizeForSearch } from "../../ipc/mock/text";
import { normalizeForMatch } from "./locate";
import { normalizeWithMap } from "./normalize";

/** 固定の種の擬似乱数（xorshift32） */
function rng(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

const PIECES = [
  "a", "A", "e", "Σ", "ς", "̀", "́", "̕", "̣", "̂", "̊", "ͅ",
  "ᄀ", "ᅡ", "ᆨ", "가", "ｶ", "ﾞ", "ﾟ", "ガ", "ﬃ", "㍿", "Ａ", "１", " ", "　", "😀", "େ", "ା",
];

describe("normalizeWithMap", () => {
  it("モックの normalizeForSearch と同じ正規化・同じ原文の範囲になる（固定の種のランダムな文字列 1,000 通り）", () => {
    const next = rng(20261117);
    for (let n = 0; n < 1000; n++) {
      const len = 1 + Math.floor(next() * 8);
      let s = "";
      for (let i = 0; i < len; i++) s += PIECES[Math.floor(next() * PIECES.length)];
      const mine = normalizeWithMap(s);
      const ref = normalizeForSearch(s);
      expect({ s, ...mine }).toEqual({ s, normalized: ref.normalized, starts: ref.starts, ends: ref.ends });
      // 契約の保証：単位ごとの正規化は全体の NFKC を 1 文字ずつ小文字にしたものと一致する
      expect(mine.normalized).toBe(normalizeForMatch(s));
    }
  });
});
