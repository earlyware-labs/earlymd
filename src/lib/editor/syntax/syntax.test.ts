import { describe, expect, it } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { markdownSupport } from "../setup";
import { readWikiLink } from ".";
import type { WikiLinkParts } from ".";

function parse(doc: string) {
  const state = EditorState.create({ doc, extensions: [markdownSupport()] });
  const tree = ensureSyntaxTree(state, doc.length, 5000);
  if (!tree) throw new Error("構文解析が終わらない");
  return { state, tree };
}

/** 指定した名前のノードの原文を、現れた順に返す。 */
function nodes(doc: string, ...names: string[]): string[] {
  const { tree } = parse(doc);
  const out: string[] = [];
  tree.iterate({
    enter(n) {
      if (names.includes(n.name)) out.push(`${n.name}:${doc.slice(n.from, n.to)}`);
    },
  });
  return out;
}

function wiki(doc: string): (WikiLinkParts | null)[] {
  const { state, tree } = parse(doc);
  const out: (WikiLinkParts | null)[] = [];
  tree.iterate({
    enter(n) {
      if (n.name === "WikiLink" || n.name === "WikiEmbed") out.push(readWikiLink(state.doc, n.node));
    },
  });
  return out;
}

describe("Wiki リンクと埋め込みの構文", () => {
  it("[[対象]]・[[対象|表示名]]・[[対象#見出し]]・![[画像]] を認識する", () => {
    expect(nodes("[[ノート]] と [[a|表示]] と [[b#見出し]] と ![[画像.png]]", "WikiLink", "WikiEmbed")).toEqual([
      "WikiLink:[[ノート]]",
      "WikiLink:[[a|表示]]",
      "WikiLink:[[b#見出し]]",
      "WikiEmbed:![[画像.png]]",
    ]);
    expect(nodes("[[a|表示]]", "WikiLinkMark", "WikiLinkTarget", "WikiLinkPipe", "WikiLinkAlias")).toEqual([
      "WikiLinkMark:[[",
      "WikiLinkTarget:a",
      "WikiLinkPipe:|",
      "WikiLinkAlias:表示",
      "WikiLinkMark:]]",
    ]);
  });

  it("リンク先・見出し・表示名を読む（Rust の索引と同じ規則）", () => {
    const doc = "[[ フォルダ/ノート #見出し | 表示名 ]]";
    const [p] = wiki(doc);
    expect(p).toMatchObject({ embed: false, target: "フォルダ/ノート", heading: "見出し", alias: "表示名", from: 0 });
    if (!p) throw new Error("読めない");
    expect(doc.slice(p.targetFrom, p.targetTo)).toBe("フォルダ/ノート");
    expect(wiki("[[#見出しだけ]]")[0]).toMatchObject({ target: "", heading: "見出しだけ", alias: null });
    expect(wiki("![[図.png|300]]")[0]).toMatchObject({ embed: true, target: "図.png", alias: "300" });
    expect(wiki("[[a|]]")[0]).toMatchObject({ target: "a", alias: "" });
  });

  it("表の中では \\| を区切りとし、表のセルも分かれない", () => {
    const doc = "| 列 | 説明 |\n| --- | --- |\n| [[ノート\\|表示]] | x |";
    expect(wiki(doc)[0]).toMatchObject({ target: "ノート", alias: "表示" });
    expect(nodes(doc, "TableCell").at(2)).toBe("TableCell:[[ノート\\|表示]]");
  });

  it("中に [[ があれば内側からリンクにする", () => {
    expect(nodes("[[外 [[内]]", "WikiLink")).toEqual(["WikiLink:[[内]]"]);
  });

  it("通常の Markdown リンク・画像はそのまま", () => {
    expect(nodes("[a](b.md) ![c](d.png)", "Link", "Image", "WikiLink", "WikiEmbed")).toEqual([
      "Link:[a](b.md)",
      "Image:![c](d.png)",
    ]);
  });
});

describe("数式の構文（境界は fixtures.test.ts の共通のテストデータで確かめる）", () => {
  it("$...$ は InlineMath、$$...$$ は DisplayMath で、開きと閉じに印を付ける", () => {
    expect(nodes("$a$ と $$b$$", "InlineMath", "InlineMathMark", "DisplayMath", "DisplayMathMark")).toEqual([
      "InlineMath:$a$",
      "InlineMathMark:$",
      "InlineMathMark:$",
      "DisplayMath:$$b$$",
      "DisplayMathMark:$$",
      "DisplayMathMark:$$",
    ]);
  });

  it("$$ の行で囲んだ数式は、段落の中の 1 つの DisplayMath になる", () => {
    const doc = "段落\n$$\na^2\n$$\n後";
    expect(nodes(doc, "Paragraph", "DisplayMath")).toEqual([`Paragraph:${doc}`, "DisplayMath:$$\na^2\n$$"]);
  });

  it("Wiki リンクの表示名の中の数式は、表示名の子になる", () => {
    const { tree } = parse("[[a|$x$]]");
    const alias = tree.resolveInner(5, 1);
    expect(alias.name).toBe("InlineMath");
    expect(alias.parent?.name).toBe("WikiLinkAlias");
  });
});

describe("GFM", () => {
  it("表・取り消し線・タスクリスト・自動リンクを認識し、下付き・上付き・絵文字は使わない", () => {
    const doc = "| a |\n| - |\n| b |\n\n~~消~~ ~下~ ^上^ :smile:\n\n- [ ] 未\n- [x] 済\n\nhttps://example.com";
    const names = new Set<string>();
    parse(doc).tree.iterate({ enter: (n) => void names.add(n.name) });
    for (const n of ["Table", "Strikethrough", "Task", "TaskMarker", "URL"]) expect(names).toContain(n);
    for (const n of ["Subscript", "Superscript", "Emoji"]) expect(names).not.toContain(n);
  });
});
