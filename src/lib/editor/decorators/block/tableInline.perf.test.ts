// 表のセルの中の組み立ての計算量（TB1、設計書 9.3.1 の 6、実装計画 TB1 の自動テスト 11）。
// 1,000 行 × 5 列（各セルにリンク・強調・タグ）の表の装飾の計算（部品の計画を作るまで。DOM を除く）が 200 ミリ秒以内。
import { syntaxTree } from "@codemirror/language";
import { describe, expect, it } from "vitest";
import { d2State } from "../inline/testing";
import { tableDecorator } from "./table";
import { TableWidget } from "../../widgets/table";

describe("表のセルの中の組み立ての性能", () => {
  it("1,000 行 × 5 列の表の装飾の計算が 200 ミリ秒以内", () => {
    const cell = (r: number, c: number) => `[[ノート${r}]] **強${c}** #タグ${c}`;
    const rows: string[] = ["| a | b | c | d | e |", "| - | - | - | - | - |"];
    for (let r = 0; r < 1000; r++) rows.push(`| ${[0, 1, 2, 3, 4].map((c) => cell(r, c)).join(" | ")} |`);
    const doc = `${rows.join("\n")}\n\n後`;
    const state = d2State(doc, doc.length);
    const node = syntaxTree(state).topNode.firstChild;
    if (!node || node.name !== "Table") throw new Error("表が無い");
    const run = () => tableDecorator.decorate(node, { state, revealed: false, from: node.from, to: node.to });
    run(); // 準備（JIT）
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      const out = run();
      times.push(performance.now() - t);
      const widget = (out[0]?.value.spec as { widget?: unknown }).widget;
      expect(widget).toBeInstanceOf(TableWidget);
      expect((widget as TableWidget).model.rows).toHaveLength(1000);
    }
    times.sort((a, b) => a - b);
    expect(times[1]).toBeLessThan(200);
  });
});
