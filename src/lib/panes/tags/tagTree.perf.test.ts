// タグのペインの並び順（TS2。設計書 12.9.7）の性能：タグ 5,000 個で、4 つの並び順それぞれの木の組み立て（buildTagTree）と
// 行の作り直し（visibleTagRows）が 1 回 100 ミリ秒以内（遅い PC での揺れを見込んだ上限。ファイルツリーの並び順の試験と同じ考え）。
import { describe, expect, it } from "vitest";
import type { TagEntry, TagSortOrder } from "../../ipc/generated/contract";
import { buildTagTree, visibleTagRows, type TagNode } from "./tagTree";

const ORDERS: readonly TagSortOrder[] = ["nameAsc", "nameDesc", "countDesc", "countAsc"];
const LIMIT_MS = 100;

/** 決まった列の擬似乱数（件数をばらつかせる） */
function counts(n: number): number[] {
  let x = 12345;
  return Array.from({ length: n }, () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return 1 + (x % 50);
  });
}

/** 最上位だけのタグ 5,000 個 */
function flat(): TagEntry[] {
  const c = counts(5000);
  return c.map((count, i) => ({ tag: `タグ${String(i).padStart(4, "0")}`, count, notes: [`n${i}.md`] }));
}

/** 3 段の階層（20 × 20 × 12 ＝ 4,800 の葉と、その親 420 個で約 5,200 個） */
function nested(): TagEntry[] {
  const out: TagEntry[] = [];
  const c = counts(5000);
  let k = 0;
  for (let a = 0; a < 20; a++) {
    out.push({ tag: `a${a}`, count: 500, notes: [] });
    for (let b = 0; b < 20; b++) {
      out.push({ tag: `a${a}/b${b}`, count: 40, notes: [] });
      for (let d = 0; d < 12; d++) out.push({ tag: `a${a}/b${b}/c${d}`, count: c[k++ % c.length], notes: [] });
    }
  }
  return out;
}

function allKeys(nodes: readonly TagNode[], out: Set<string> = new Set()): Set<string> {
  for (const n of nodes) {
    out.add(n.key);
    allKeys(n.children, out);
  }
  return out;
}

function time(run: () => void): number {
  run(); // 最初の 1 回（JIT の準備）は数えない
  const start = performance.now();
  run();
  return performance.now() - start;
}

describe("タグの木の組み立てと行の作り直しの速さ（設計書 12.9.7）", () => {
  for (const [name, make, expandAll] of [
    ["最上位だけ 5,000 個", flat, false],
    ["3 段の階層ですべて開いている", nested, true],
  ] as const) {
    for (const order of ORDERS) {
      it(`${name}・${order}`, () => {
        const entries = make();
        let rows = 0;
        const ms = time(() => {
          const tree = buildTagTree(entries, order);
          rows = visibleTagRows(tree, expandAll ? allKeys(tree) : new Set()).length;
        });
        expect(rows).toBeGreaterThanOrEqual(5000);
        expect(ms).toBeLessThan(LIMIT_MS);
      });
    }
  }
});
