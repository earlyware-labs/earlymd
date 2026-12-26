// Mermaid と DOMPurify を起動時のチャンクに入れない（MM1、設計書 9.3.3。Q4 の起動の時間を延ばさない）。
// 読み込みの入口は mermaid.ts の動的 import（import("./mermaidRender")）だけで、ほかのファイルは
// mermaidRender.ts・mermaidSanitize.ts を値として import しない（型だけはよい：出力に残らない）ことを、ソースで確かめる。
import { describe, expect, it } from "vitest";

// src の下のソース（テストを除く）。キーは src からの相対パス
const RAW: Readonly<Record<string, string>> = import.meta.glob(["/src/**/*.ts", "/src/**/*.svelte", "!/src/**/*.test.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});
const files = Object.keys(RAW);
const rel = (p: string): string => p.replace(/^\/src\//, "");
const readFileSync = (p: string): string => RAW[p] ?? "";

/** 値としての静的な import（`import type` を除く）と再輸出の、読み込み先 */
function staticImports(text: string): string[] {
  const out: string[] = [];
  const re = /^\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']/gm;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) out.push(m[1] ?? "");
  return out;
}

describe("Mermaid の読み込みは図を描くときだけ", () => {
  it("ソースを読めている", () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain("/src/lib/editor/widgets/mermaid.ts");
  });

  it("mermaid・dompurify を import するのは描画と無害化のファイルだけ", () => {
    const users = files.filter((f) => staticImports(readFileSync(f)).some((s) => s === "mermaid" || s.startsWith("mermaid/") || s === "dompurify"));
    expect(users.map(rel).sort()).toEqual(["lib/editor/widgets/mermaidRender.ts", "lib/editor/widgets/mermaidSanitize.ts"]);
  });

  it("描画のファイルを値として静的に import するファイルは無い（mermaid.ts は動的 import と型だけ）", () => {
    for (const f of files) {
      const imports = staticImports(readFileSync(f));
      const bad = imports.filter((s) => /mermaidRender$|mermaidSanitize$/.test(s));
      if (rel(f) === "lib/editor/widgets/mermaidRender.ts") expect(bad).toEqual(["./mermaidSanitize"]);
      else expect(bad, rel(f)).toEqual([]);
    }
    const widget = readFileSync("/src/lib/editor/widgets/mermaid.ts");
    expect(widget).toContain('import("./mermaidRender")');
  });
});
