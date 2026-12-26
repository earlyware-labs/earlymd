// 利用者向けの説明（docs/release/README.txt）の表の桁がそろっていることの確かめ（RC1）。
// README.txt はメモ帳などの等幅でない表示でも読まれるが、空白で桁をそろえた表は等幅の表示（全角 2 桁・半角 1 桁）で
// そろうように書く。rc9 で「earlymd.exe」の行の説明が 1 桁ずれていた（名前が 1 文字短くなったのに空白を足さなかった）。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const README = readFileSync(join(import.meta.dirname, "..", "..", "docs", "release", "README.txt"), "utf8");

/** 全角（East Asian Width の W・F）の範囲。表の名前の側に出る字だけをまかなう */
const WIDE: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], // ハングルの字母
  [0x2e80, 0x303e], // CJK の部首・記号と句読点（全角の空白・「」・、。など）
  [0x3041, 0x33ff], // ひらがな・カタカナ・CJK の互換
  [0x3400, 0x4dbf], // CJK 統合漢字 拡張 A
  [0x4e00, 0x9fff], // CJK 統合漢字
  [0xa960, 0xa97f], // ハングルの字母 拡張 A
  [0xac00, 0xd7a3], // ハングル
  [0xf900, 0xfaff], // CJK 互換漢字
  [0xfe30, 0xfe4f], // CJK 互換形
  [0xff01, 0xff60], // 全角の英数字・記号
  [0xffe0, 0xffe6], // 全角の記号
  [0x20000, 0x3fffd], // CJK 統合漢字 拡張 B 以降
];

/**
 * 等幅の表示での桁数。ASCII の表示できる字は 1、全角は 2。
 * それ以外（幅が環境で変わる字：■・→・— など、制御文字）は null（桁をそろえる表の名前の側には使わない）
 */
function displayWidth(text: string): number | null {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x20 && cp <= 0x7e) width += 1;
    else if (WIDE.some(([lo, hi]) => cp >= lo && cp <= hi)) width += 2;
    else return null;
  }
  return width;
}

interface TableRow {
  line: number;
  /** 説明の始まる桁（0 から。等幅の表示で数える）。名前の側に幅の分からない字があれば null */
  column: number | null;
  head: string;
}

/**
 * 空白で桁をそろえた表の行を、段落（空行で区切る）と字下げごとにまとめる。
 * 表の行：字下げ＋名前（空白を 2 つ以上続けて含まない）＋空白 2 つ以上＋説明。
 */
function alignedTables(text: string): TableRow[][] {
  const groups = new Map<string, TableRow[]>();
  let paragraph = 0;
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === "") {
      paragraph += 1;
      return;
    }
    const m = /^( +)(\S(?:\S| (?! ))*) {2,}(?=\S)/.exec(line);
    if (!m) return;
    const indent = m[1] ?? "";
    const head = m[0];
    const key = `${paragraph}:${indent.length}`;
    const rows = groups.get(key) ?? [];
    rows.push({ line: i + 1, column: displayWidth(head), head });
    groups.set(key, rows);
  });
  // 1 行だけの「表」は、ほかの行とそろえる相手がいないので、空白を 2 つ続けた文として扱わない
  return [...groups.values()].filter((rows) => rows.length >= 2);
}

describe("README.txt の表の桁（RC1）", () => {
  it("等幅の表示の桁（全角 2・半角 1）の数え方", () => {
    expect(displayWidth("earlymd.exe")).toBe(11);
    expect(displayWidth("vaults\\<番号>\\state.json")).toBe(24);
    expect(displayWidth("ＡＢ　、")).toBe(8);
    expect(displayWidth("■ 同梱")).toBeNull();
  });

  it("ずれた表を見つける（rc9 の README の形）", () => {
    const tables = alignedTables(
      ["■ 同梱しているもの", "", "  earlymd.exe    アプリ本体", "  LICENSES.txt    一覧", "  README.txt      この説明", ""].join("\r\n"),
    );
    expect(tables.map((rows) => rows.map((r) => r.column))).toEqual([[17, 18, 18]]);
  });

  it("同梱しているもの・保存先の表があり、それぞれの表で説明の始まる桁がそろっている", () => {
    const tables = alignedTables(README);
    const names = tables.map((rows) => rows.map((r) => r.head.trim()));
    // 表の行をすべて名前で確かめる（1 行だけ字下げがずれると、その行が表から外れて確かめられなくなるため）
    expect(names).toContainEqual(["earlymd.exe", "LICENSES.txt", "README.txt"]);
    expect(names).toContainEqual(["settings.json", "vaults\\<番号>\\state.json", "file-mode.json", "EBWebView\\", "logs\\diagnostics.log"]);
    expect(tables).toHaveLength(2);
    for (const rows of tables) {
      const where = rows.map((r) => `${r.line} 行目「${r.head.trim()}」：${r.column ?? "幅の分からない字がある"}`).join("、");
      expect(
        rows.every((r) => r.column !== null),
        where,
      ).toBe(true);
      expect(new Set(rows.map((r) => r.column)).size, where).toBe(1);
    }
  });
});

describe("README.txt の著作権とライセンス（LC1）", () => {
  it("著作権の表示と、MIT ライセンス・全文の場所（LICENSES.txt）を書いている", () => {
    const at = README.indexOf("■ 著作権とライセンス");
    expect(at).toBeGreaterThan(0);
    const section = README.slice(at);
    expect(section).toContain("  Copyright (c) 2026 Earlyware Labs\n");
    expect(section).toContain("EarlyMD は MIT ライセンスで提供します。");
    expect(section).toContain("LICENSES.txt の先頭の\n  「EarlyMD 自身の著作権とライセンス」");
  });

  it("同梱しているものの LICENSES.txt の説明に EarlyMD 自身のライセンスがある", () => {
    expect(README).toMatch(/^ {2}LICENSES\.txt {4}EarlyMD 自身のライセンス（MIT）と、/m);
  });
});
