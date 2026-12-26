// 共通のテストデータ（tests/fixtures/syntax-cases.json）で、数式と Wiki リンクの範囲が
// Rust の索引（src-tauri/src/index/parse/tests.rs の shared_syntax_cases_match_index）と同じになることを確かめる。
import { describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { markdownSupport } from "../setup";
import data from "../../../../tests/fixtures/syntax-cases.json";

interface SyntaxCase {
  readonly name: string;
  readonly text: string;
  readonly math: readonly string[];
  readonly links: readonly string[];
}

const cases: readonly SyntaxCase[] = (data as { cases: SyntaxCase[] }).cases;

function spans(text: string): { math: string[]; links: string[] } {
  const state = EditorState.create({ doc: text, extensions: [markdownSupport()] });
  const tree = ensureSyntaxTree(state, text.length, 5000);
  if (!tree) throw new Error("構文解析が終わらない");
  const math: string[] = [];
  const links: string[] = [];
  tree.iterate({
    enter(n) {
      if (n.name === "InlineMath" || n.name === "DisplayMath") math.push(text.slice(n.from, n.to));
      if (n.name === "WikiLink" || n.name === "WikiEmbed") links.push(text.slice(n.from, n.to));
    },
  });
  return { math, links };
}

describe("共通のテストデータ（Rust の索引と同じ境界）", () => {
  it("データがある", () => {
    expect(cases.length).toBeGreaterThan(30);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(spans(c.text)).toEqual({ math: c.math, links: c.links });
  });
});
