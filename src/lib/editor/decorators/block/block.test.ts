// D3 のブロック装飾（表・コードブロック・画像）の単体テスト（DOM を使わない）。
import { describe, expect, it } from "vitest";
import { revealedBlockSpans, setSourceMode } from "../../livepreview";
import { ImageWidget } from "../../widgets/image";
import { TableWidget, readAlignments } from "../../widgets/table";
import { CodeLangWidget } from "../../widgets/code";
import { MermaidWidget } from "../../widgets/mermaid";
import { isExternalUrl, isImagePath, parseSize } from ".";
import { NOTE_PATH, blocks, d3State, widgets } from "./testHelpers";

const TABLE = "| 名前 | 数 | 説明 |\n| :--- | ---: | :---: |\n| りんご | 3 | **赤い** |\n| みかん | 10 |";
const TDOC = `前の段落\n\n${TABLE}\n\n後の段落`;
const tFrom = TDOC.indexOf("| 名前");
const tTo = tFrom + TABLE.length;

describe("表", () => {
  it("カーソルが外なら表全体を表の部品に置き換え、見出し・行・配置を読む", () => {
    const s = d3State(TDOC, 0);
    const w = widgets(s);
    expect(w).toHaveLength(1);
    expect(w[0].from).toBe(tFrom);
    expect(w[0].to).toBe(tTo);
    const table = w[0].widget as TableWidget;
    expect(table).toBeInstanceOf(TableWidget);
    expect(table.model.header.map((c) => c.text)).toEqual(["名前", "数", "説明"]);
    expect(table.model.rows.map((r) => r.map((c) => c.text))).toEqual([
      ["りんご", "3", "**赤い**"],
      ["みかん", "10"],
    ]);
    expect(table.model.align).toEqual(["left", "right", "center"]);
    // セルの位置は表の先頭からの相対位置
    const apple = table.model.rows[0][0];
    expect(TDOC.slice(tFrom + apple.offset, tFrom + apple.offset + 3)).toBe("りんご");
    expect(revealedBlockSpans(s)).toEqual([]);
  });

  it("カーソルが表の中・端に入ると表全体を記法表示にする（部品なし、行の class だけ）", () => {
    for (const pos of [tFrom, TDOC.indexOf("みかん"), tTo]) {
      const s = d3State(TDOC, pos);
      expect(widgets(s)).toEqual([]);
      const lines = blocks(s).filter((d) => d.kind === "line");
      expect(lines).toHaveLength(4);
      expect(lines.every((d) => d.cls === "cm-lp-table-src")).toBe(true);
      expect(revealedBlockSpans(s)).toEqual([{ from: tFrom, to: tTo }]);
    }
  });

  it("前後の段落にカーソルがあれば部品のまま", () => {
    expect(widgets(d3State(TDOC, TDOC.length))).toHaveLength(1);
  });

  it("引用・リスト・入れ子の中の表でも、列の数とそろえ方を区切りの部分だけから読む", () => {
    const cases: [string, string][] = [
      ["引用", "> | a | b | c |\n> | ---: | :---: | :-- |\n> | 1 | 2 | 3 |"],
      ["リスト", "- 項目\n\n  | a | b | c |\n  | ---: | :---: | :-- |\n  | 1 | 2 | 3 |"],
      ["引用の中のリスト", "> - 項目\n>\n>   | a | b | c |\n>   | ---: | :---: | :-- |\n>   | 1 | 2 | 3 |"],
      ["リストの中の引用", "- 項目\n\n  > | a | b | c |\n  > | ---: | :---: | :-- |\n  > | 1 | 2 | 3 |"],
      ["二重の引用", "> > | a | b | c |\n> > | ---: | :---: | :-- |\n> > | 1 | 2 | 3 |"],
    ];
    for (const [label, table] of cases) {
      const doc = `前\n\n${table}\n\n後`;
      const w = widgets(d3State(doc, 0)).filter((x) => x.widget instanceof TableWidget);
      expect(w, label).toHaveLength(1);
      const model = (w[0].widget as TableWidget).model;
      expect(model.header.map((c) => c.text), label).toEqual(["a", "b", "c"]);
      expect(model.align, label).toEqual(["right", "center", "left"]);
      expect(model.rows.map((r) => r.map((c) => c.text)), label).toEqual([["1", "2", "3"]]);
    }
  });

  it("区切り行から配置を読む", () => {
    expect(readAlignments("| --- | :-- | --: | :-: |")).toEqual([null, "left", "right", "center"]);
    expect(readAlignments(":--|--:")).toEqual(["left", "right"]);
  });

  it("同じ内容の表の部品は eq で同じとみなす（DOM を作り直さない）", () => {
    const a = widgets(d3State(TDOC, 0))[0].widget as TableWidget;
    const b = widgets(d3State(`${TDOC}\n追記`, 0))[0].widget as TableWidget;
    expect(a.eq(b)).toBe(true);
    const c = widgets(d3State(TDOC.replace("みかん", "ぶどう"), 0))[0].widget as TableWidget;
    expect(a.eq(c)).toBe(false);
  });
});

const CODE = "```ts\nconst a = 1;\n\nlet b = `x`;\n```";
const CDOC = `前\n\n${CODE}\n\n後`;
const cFrom = CDOC.indexOf("```ts");
const cTo = cFrom + CODE.length;

describe("コードブロック", () => {
  it("カーソルが外なら、開きの囲みを言語名に置き換え、閉じの囲みを隠し、行に背景の class を付ける", () => {
    const s = d3State(CDOC, 0);
    const d = blocks(s);
    const lines = d.filter((x) => x.kind === "line");
    expect(lines).toHaveLength(5);
    expect(lines[0].cls).toBe("cm-lp-codeblock cm-lp-codeblock-begin");
    expect(lines[4].cls).toBe("cm-lp-codeblock cm-lp-codeblock-end");
    const w = widgets(s);
    expect(w).toHaveLength(1);
    expect((w[0].widget as CodeLangWidget).lang).toBe("ts");
    expect(CDOC.slice(w[0].from, w[0].to)).toBe("```ts");
    expect(d.filter((x) => x.kind === "hide").map((x) => x.text)).toEqual(["```"]);
  });

  it("カーソルがブロックの中・囲みの行に入るとブロック全体を記法表示にする（行の class は残す）", () => {
    for (const pos of [cFrom, CDOC.indexOf("let b"), cTo]) {
      const s = d3State(CDOC, pos);
      const d = blocks(s);
      expect(d.every((x) => x.kind === "line")).toBe(true);
      expect(d).toHaveLength(5);
      expect(revealedBlockSpans(s)).toEqual([{ from: cFrom, to: cTo }]);
    }
  });

  it("閉じていないコードブロックは最後の行を隠さない", () => {
    const doc = "前\n\n```js\nlet a;\nlet b;";
    const d = blocks(d3State(doc, 0));
    expect(d.filter((x) => x.kind === "hide")).toEqual([]);
    expect(d.filter((x) => x.kind === "widget")).toHaveLength(1);
  });

  it("~~~ の囲み・言語名なし・引用の中でも動く（引用の `>` は隠さない）", () => {
    const doc = "前\n\n> ~~~\n> x\n> ~~~\n\n後";
    const d = blocks(d3State(doc, 0));
    const w = d.filter((x) => x.kind === "widget");
    expect(w.map((x) => x.text)).toEqual(["~~~"]);
    expect(d.filter((x) => x.kind === "hide").map((x) => x.text)).toEqual(["~~~"]);
  });

  it("Mermaid はカーソルが外なら図の部品 1 つにする（MM1。細かい確かめは mermaid.test.ts）", () => {
    const doc = "前\n\n```mermaid\ngraph TD; A-->B\n```\n";
    const s = d3State(doc, 0);
    const w = widgets(s);
    expect(w).toHaveLength(1);
    expect(w[0].widget).toBeInstanceOf(MermaidWidget);
    expect((w[0].widget as MermaidWidget).source).toBe("graph TD; A-->B");
    expect(blocks(s).filter((x) => x.kind === "line")).toEqual([]);
  });

  it("数式ブロック（$$）は記法のまま（装飾しない）", () => {
    const doc = "前\n\n$$\nx^2\n$$\n\n後";
    expect(blocks(d3State(doc, 0))).toEqual([]);
  });

  it("インデントのコードブロックは背景の class だけ", () => {
    const doc = "前\n\n    code1\n    code2\n\n後";
    const d = blocks(d3State(doc, 0));
    expect(d.map((x) => x.kind)).toEqual(["line", "line"]);
  });

  it("コードブロックの中の表・画像の記法は装飾しない", () => {
    const doc = "前\n\n```\n| a | b |\n| - | - |\n![[x.png]]\n```\n\n後";
    const w = widgets(d3State(doc, 0));
    expect(w.map((x) => x.widget)).toEqual([expect.any(CodeLangWidget)]);
  });
});

describe("画像", () => {
  const image = (doc: string, cursor = doc.length) => {
    const s = d3State(doc, cursor);
    return widgets(s).filter((w) => w.widget instanceof ImageWidget) as { from: number; to: number; widget: ImageWidget }[];
  };

  it("![[画像]] を画像の部品に置き換える（Wiki、リンク元はノートのパス）", () => {
    const doc = "前の文 ![[attachments/a.png]] 後の文\n\n末尾";
    const w = image(doc);
    expect(w).toHaveLength(1);
    expect(doc.slice(w[0].from, w[0].to)).toBe("![[attachments/a.png]]");
    expect(w[0].widget.display).toBe("inline");
    expect(w[0].widget.ref).toMatchObject({ kind: "wiki", target: "attachments/a.png", source: NOTE_PATH, external: false });
  });

  it("![](画像) を画像の部品に置き換える（Markdown、URL はエンコードのまま渡す）", () => {
    const doc = "![図 1](../img/My%20Pic.JPG)\n\n末尾";
    const w = image(doc);
    expect(w).toHaveLength(1);
    expect(w[0].widget.ref).toMatchObject({ kind: "markdown", target: "../img/My%20Pic.JPG", alt: "図 1", external: false });
  });

  it("画像だけの行は行ごとブロックの部品にし、行の途中の画像は文字列だけを置き換える", () => {
    const doc = "前\n\n  ![[a.png]]  \n\n文 ![[b.png]]\n\n- ![[c.png]]\n\n末尾";
    const w = image(doc);
    expect(w.map((x) => [x.widget.ref.target, x.widget.display, doc.slice(x.from, x.to)])).toEqual([
      ["a.png", "line", "  ![[a.png]]  "],
      ["b.png", "inline", "![[b.png]]"],
      ["c.png", "inline", "![[c.png]]"],
    ]);
  });

  it("<…> で囲んだ URL も読む", () => {
    const w = image("![a](<my pic.png>)\n\n末尾");
    expect(w[0].widget.ref.target).toBe("my pic.png");
  });

  it("外部 URL の画像は読み込まずにプレースホルダー（external）にする", () => {
    for (const url of ["https://example.com/a.png", "http://example.com/x", "data:image/png;base64,AAAA", "//cdn.example.com/a.png", "file:///C:/a.png"]) {
      const w = image(`![外](${url})\n\n末尾`);
      expect(w).toHaveLength(1);
      expect(w[0].widget.ref.external).toBe(true);
      expect(w[0].widget.ref.target).toBe(url);
    }
  });

  it("大きさの指定（|200、|200x100）を読む", () => {
    expect(image("![[a.png|200]]\n\n末尾")[0].widget.ref).toMatchObject({ width: 200, height: null });
    expect(image("![[a.png|200x100]]\n\n末尾")[0].widget.ref).toMatchObject({ width: 200, height: 100 });
    expect(image("![[a.png|説明]]\n\n末尾")[0].widget.ref).toMatchObject({ width: null, alt: "説明" });
    expect(image("![代替|320](a.png)\n\n末尾")[0].widget.ref).toMatchObject({ width: 320, alt: "代替" });
  });

  it("画像でない埋め込み・参照形式・リンク先なしは装飾しない（原文のまま）", () => {
    expect(image("![[ノート]]\n\n末尾")).toEqual([]);
    expect(image("![[ノート.md]]\n\n末尾")).toEqual([]);
    expect(image("![[文書.pdf]]\n\n末尾")).toEqual([]);
    expect(image("![a](文書.pdf)\n\n末尾")).toEqual([]);
    expect(image("![a][ref]\n\n[ref]: a.png\n\n末尾")).toEqual([]);
    expect(image("![a]()\n\n末尾")).toEqual([]);
  });

  it("カーソルが行にあれば記法を表示し、画像は行の下に出す（block）", () => {
    const doc = "前\n![[a.png]] と ![b](b.svg)\n後";
    const line2 = doc.indexOf("![[a");
    const w = image(doc, line2 + 3);
    expect(w).toHaveLength(2);
    const lineEnd = doc.indexOf("\n後");
    for (const x of w) {
      expect(x.widget.display).toBe("block");
      expect(x.from).toBe(lineEnd);
      expect(x.to).toBe(lineEnd);
    }
    expect(w.map((x) => x.widget.ref.target)).toEqual(["a.png", "b.svg"]);
    expect(blocks(d3State(doc, line2)).filter((x) => x.kind === "hide")).toEqual([]);
  });

  it("表の中の画像は表の部品が受け持つ（別の部品を出さない）", () => {
    const doc = "| a |\n| - |\n| ![[x.png]] |\n\n後";
    const w = widgets(d3State(doc, doc.length));
    expect(w.map((x) => x.widget)).toEqual([expect.any(TableWidget)]);
  });

  it("拡張子・URL の判定", () => {
    expect(isImagePath("a/b.PNG")).toBe(true);
    expect(isImagePath("a.webp#x")).toBe(true);
    expect(isImagePath("a.bmp?v=1")).toBe(true);
    expect(isImagePath("a.png/b")).toBe(false);
    expect(isImagePath("a.md")).toBe(false);
    expect(isExternalUrl("https://x")).toBe(true);
    expect(isExternalUrl("C:\\a.png")).toBe(true);
    expect(isExternalUrl("img/a.png")).toBe(false);
    expect(parseSize("200")).toEqual({ width: 200, height: null });
    expect(parseSize(" 20 x 30 ")).toEqual({ width: 20, height: 30 });
    expect(parseSize("abc")).toBeNull();
  });
});

describe("ソース表示", () => {
  it("ソース表示では D3 の装飾をすべて外し、戻すと付け直す", () => {
    const doc = `${TDOC}\n\n${CODE}\n\n![[a.png]]\n`;
    const s0 = d3State(doc, 0);
    expect(widgets(s0).length).toBe(3);
    const s1 = s0.update({ effects: setSourceMode.of(true) }).state;
    expect(blocks(s1)).toEqual([]);
    const s2 = s1.update({ effects: setSourceMode.of(false) }).state;
    expect(widgets(s2).length).toBe(3);
  });
});
