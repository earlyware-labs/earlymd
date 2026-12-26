// フロントマターの構文拡張（frontmatter.ts）のテスト。
import { describe, expect, it } from "vitest";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { createEditorState } from "../setup";

function parsed(state: EditorState): EditorState {
  if (!ensureSyntaxTree(state, state.doc.length, 5000)) throw new Error("構文解析が終わらない");
  // ensureSyntaxTree は解析を進めるだけで、この状態の syntaxTree() は古い（途中までの）木のまま。
  // 更新した状態を作ると、進めた木が syntaxTree() に出る（testing/helpers.ts の stateOf と同じ）
  const next = state.update({}).state;
  if (syntaxTree(next).length < next.doc.length) throw new Error("構文木が最後まで無い");
  return next;
}

function stateOf(doc: string): EditorState {
  return parsed(createEditorState({ docId: "d", path: "a.md", text: doc, readOnly: false }));
}

/** 最上位のブロックの名前と原文 */
function topBlocks(state: EditorState): [string, string][] {
  const out: [string, string][] = [];
  for (let n = syntaxTree(state).topNode.firstChild; n; n = n.nextSibling) {
    out.push([n.name, state.doc.sliceString(n.from, n.to)]);
  }
  return out;
}

function names(state: EditorState): string[] {
  const out: string[] = [];
  syntaxTree(state).iterate({ enter: (n) => void out.push(n.name) });
  return out;
}

describe("フロントマター", () => {
  it("先頭の --- から閉じの --- までを 1 つのブロックにし、中を Markdown として解析しない", () => {
    const s = stateOf("---\ntitle: **a**\n# c\n---\n\n# 本文");
    expect(topBlocks(s)).toEqual([
      ["Frontmatter", "---\ntitle: **a**\n# c\n---"],
      ["ATXHeading1", "# 本文"],
    ]);
    const fm = syntaxTree(s).topNode.firstChild;
    const children: [string, string][] = [];
    for (let c = fm?.firstChild; c; c = c.nextSibling) children.push([c.name, s.doc.sliceString(c.from, c.to)]);
    expect(children).toEqual([
      ["FrontmatterMark", "---"],
      ["FrontmatterContent", "title: **a**\n# c"],
      ["FrontmatterMark", "---"],
    ]);
  });

  it("YAML の複数行の文字列にコードフェンス・HTML があっても、後ろの本文は通常どおり解析する", () => {
    const s = stateOf("---\ndescription: |\n  ```\n  <div>\n  <!--\n---\n\n**body** #tag [[note]] [a](b.md)\n\nend");
    expect(topBlocks(s).map(([n]) => n)).toEqual(["Frontmatter", "Paragraph", "Paragraph"]);
    expect(names(s)).toEqual(expect.arrayContaining(["StrongEmphasis", "WikiLink", "Link"]));
    expect(names(s)).not.toContain("FencedCode");
    expect(names(s)).not.toContain("HTMLBlock");
  });

  it("規則は Rust の find_frontmatter と同じ（行末の空白は無視・中身が空でもよい・閉じが無ければ水平線）", () => {
    expect(topBlocks(stateOf("---  \nа: 1\n---\t\n本文"))[0]?.[0]).toBe("Frontmatter");
    expect(topBlocks(stateOf("---\n---\n本文"))[0]).toEqual(["Frontmatter", "---\n---"]);
    expect(topBlocks(stateOf("---\n本文\n"))[0]?.[0]).toBe("HorizontalRule");
    // 1 行目でなければフロントマターではない
    expect(names(stateOf("\n---\na\n---\n"))).not.toContain("Frontmatter");
    // 行頭の空白がある開きは対象外
    expect(names(stateOf(" ---\na\n---\n"))).not.toContain("Frontmatter");
  });

  it("閉じを後から書き足す・消すと、増分解析でもフロントマターかどうかが切り替わる", () => {
    const body = "**本文** の段落\n".repeat(50);
    let s = stateOf(`---\ntitle: a\n\n${body}`);
    expect(topBlocks(s)[0]?.[0]).toBe("HorizontalRule");
    // 離れた行（本文の後ろ）に閉じを足す
    const closeAt = s.doc.length;
    s = parsed(s.update({ changes: { from: closeAt, insert: "---\n\n後ろ **太字**\n" } }).state);
    expect(topBlocks(s)[0]?.[0]).toBe("Frontmatter");
    expect(topBlocks(s).at(-1)).toEqual(["Paragraph", "後ろ **太字**"]);
    // 閉じを消すと戻る
    s = parsed(s.update({ changes: { from: closeAt, to: closeAt + 4 } }).state);
    expect(topBlocks(s)[0]?.[0]).toBe("HorizontalRule");
    // 本文だけの編集では、前回の解析結果を使い続けてもフロントマターのまま
    s = parsed(stateOf(`---\na: 1\n---\n${body}`).update({ changes: { from: 20, insert: "あ" } }).state);
    expect(topBlocks(s)[0]?.[0]).toBe("Frontmatter");
  });
});

describe("閉じの行の長い末尾の空白（構文）", () => {
  it("長い末尾の空白を持つ閉じの行を認識し、その空白を編集しても増分解析で判定が保たれる", () => {
    const head = "---\na: 1\n---";
    const body = "\n\n**太字** #tag [[note]]\n";
    let s = stateOf(`${head}${" ".repeat(10000)}${body}`);
    expect(topBlocks(s)[0]?.[0]).toBe("Frontmatter");
    expect(names(s)).toEqual(expect.arrayContaining(["StrongEmphasis", "WikiLink"]));
    const mid = head.length + 5000;
    s = parsed(s.update({ changes: { from: mid, insert: "   " } }).state);
    expect(topBlocks(s)[0]?.[0]).toBe("Frontmatter");
    s = parsed(s.update({ changes: { from: mid, insert: "x" } }).state);
    expect(topBlocks(s)[0]?.[0]).toBe("HorizontalRule");
    s = parsed(s.update({ changes: { from: mid, to: mid + 1 } }).state);
    expect(topBlocks(s)[0]?.[0]).toBe("Frontmatter");
    expect(names(s)).toEqual(expect.arrayContaining(["StrongEmphasis", "WikiLink"]));
  });
});
