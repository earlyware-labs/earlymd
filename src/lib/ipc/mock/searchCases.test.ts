// 検索の正解例（src-tauri/src/index/search/cases.json）とモックの照合（B3）。
// 同じ正解例を Rust の index::search::tests::matches_mock_on_shared_cases も確かめているので、
// モックと Rust の検索（正規化・語の分け方・行の数え方・一致文字列）が食い違うとどちらかが失敗する。
// モックの規則を変えたときは、正解例を作り直して Rust の側も合わせる。

import { describe, expect, it } from "vitest";
import data from "../../../../src-tauri/src/index/search/cases.json";
import { matchedSubstrings, normalizeForSearch, searchTerms, splitLines } from "./text";

interface Case {
  name: string;
  text: string;
  query: string;
  terms: string[];
  normalized: string;
  hit: boolean;
  lines: { line: number; matched: string[] }[];
}

const cases: Case[] = data.cases;

describe("検索の正解例（Rust と共通）", () => {
  it("固定の例と乱数の例がある", () => {
    expect(cases.length).toBeGreaterThan(400);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const terms = searchTerms(c.query);
    expect(terms).toEqual(c.terms);
    const whole = normalizeForSearch(c.text).normalized;
    expect(whole).toBe(c.normalized);
    const hit = terms.length > 0 && terms.every((t) => whole.includes(t));
    expect(hit).toBe(c.hit);
    const lines: { line: number; matched: string[] }[] = [];
    if (hit) {
      splitLines(c.text).forEach((l, i) => {
        const m = matchedSubstrings(l, terms);
        if (m.length > 0) lines.push({ line: i + 1, matched: m });
      });
    }
    expect(lines).toEqual(c.lines);
  });
});
