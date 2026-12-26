// @vitest-environment jsdom
// 本物の Mermaid で描き、無害化した結果を確かめる（MM1、設計書 6.3・9.3.3、N-09、安全性試験の悪意ある Mermaid）。
// Mermaid 13 は DOM 無しでも描ける（文字の幅は表で測る）ので、jsdom でも図の SVG ができる。
import { beforeAll, describe, expect, it } from "vitest";
import { MERMAID_SECURE_KEYS, diagramId, renderMermaid } from "./mermaidRender";
import type { MermaidOutcome, MermaidTheme } from "./mermaidRender";

const LIGHT: MermaidTheme = {
  dark: false,
  fontFamily: '"Yu Gothic UI", sans-serif',
  variables: { primaryColor: "#fbfaf5", lineColor: "#727171", primaryTextColor: "#1a1a1a" },
};
const DARK: MermaidTheme = { ...LIGHT, dark: true, variables: { primaryColor: "#1b2a4a", lineColor: "#aeb7c7" } };

// jsdom の canvas は描けない（getContext が「未実装」を出す）。null を返させ、Mermaid に表で文字の幅を測らせる
beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

function svgOf(outcome: MermaidOutcome): SVGSVGElement {
  if (outcome.kind !== "svg") throw new Error(`描けない：${outcome.message}`);
  return outcome.svg;
}

/** 無害化した SVG に、動く・移動する・読み込むものが残っていないこと */
function expectInert(svg: SVGSVGElement): void {
  const out = svg.outerHTML;
  for (const tag of ["script", "a", "image", "use", "foreignObject", "style", "iframe", "img"]) {
    expect(svg.getElementsByTagName(tag), tag).toHaveLength(0);
  }
  expect(out).not.toMatch(/\son[a-z]+=/i);
  expect(out).not.toMatch(/\s(xlink:)?href=/i);
  expect(out).not.toMatch(/javascript:/i);
  expect(out).not.toMatch(/url\(\s*['"]?(?!#)/i);
  // 外の URL は文字（<text> の中）としてだけ残ってよい。属性には残さない
  for (const el of [svg, ...svg.querySelectorAll("*")]) {
    for (const attr of el.attributes) expect(attr.value, attr.name).not.toContain("evil.example");
  }
}

describe("Mermaid の描画（本物）", () => {
  it("主な種類の図が SVG の文字で描ける（foreignObject を使わない）", async () => {
    const sources = [
      "flowchart TD\n  A[開始] --> B{判断}\n  B -->|はい| C[終了]",
      "sequenceDiagram\n  利用者->>アプリ: 開く\n  アプリ-->>利用者: 表示",
      "classDiagram\n  Animal <|-- Dog",
      "stateDiagram-v2\n  [*] --> 待機\n  待機 --> [*]",
      "gantt\n  dateFormat YYYY-MM-DD\n  section A\n  作業 :a1, 2026-01-01, 3d",
      'pie title ペット\n  "犬" : 3\n  "猫" : 5',
    ];
    for (const source of sources) {
      const svg = svgOf(await renderMermaid(source, LIGHT));
      expect(svg.localName).toBe("svg");
      expect(svg.getElementsByTagName("text").length, source).toBeGreaterThan(0);
      expectInert(svg);
    }
  });

  it("構文エラーは error で返し、行と桁を含む内容を出す", async () => {
    const outcome = await renderMermaid("flowchart LR\n  A-->", LIGHT);
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") expect(outcome.message).toMatch(/line 2/);
  });

  it("click の javascript:・call・callback は効かない（リンクも関数の呼び出しも残らない）", async () => {
    const svg = svgOf(
      await renderMermaid(
        'flowchart LR\n  A-->B\n  click A "javascript:alert(1)"\n  click B call alert(2)\n  C-->D\n  click C callback\n  click D href "javascript:alert(3)"',
        LIGHT,
      ),
    );
    expectInert(svg);
    expect(svg.outerHTML).not.toContain("alert");
  });

  it("外部へのリンク（click … href）は <a> ごと外す（文字は残す）", async () => {
    const svg = svgOf(await renderMermaid('flowchart LR\n  A[外へ]-->B\n  click A href "https://evil.example/" _blank', LIGHT));
    expectInert(svg);
    expect(svg.textContent).toContain("外へ");
  });

  it("ラベルの <script>・<img onerror> は要素にならない（文字のまま）", async () => {
    const svg = svgOf(
      await renderMermaid(
        'flowchart LR\n  A["<script>alert(1)</script>"] --> B["<img src=https://evil.example/x.png onerror=alert(2)>"]',
        LIGHT,
      ),
    );
    expectInert(svg);
  });

  it("%%{init}%% と前置きの config で securityLevel・テーマ・字を変えられない", async () => {
    const init =
      '%%{init: {"securityLevel":"loose", "theme":"dark", "themeVariables":{"primaryColor":"#ff0000"}, "fontFamily":"EvilFont", "imageLabels": true}}%%\n' +
      'flowchart LR\n  A["<img src=\'https://evil.example/a.png\'>"]-->B\n  click A call alert(1)';
    const svg = svgOf(await renderMermaid(init, LIGHT));
    expectInert(svg);
    const out = svg.outerHTML;
    expect(out).not.toContain("#ff0000");
    expect(out).not.toContain("EvilFont");
    expect(out).toContain("#fbfaf5");
    const front = '---\nconfig:\n  securityLevel: loose\n  theme: dark\n---\nflowchart LR\n  A-->B\n  click A call alert(1)';
    const svg2 = svgOf(await renderMermaid(front, LIGHT));
    expectInert(svg2);
    expect(svg2.outerHTML).toContain("#fbfaf5");
  });

  it("図の種類ごとの字の設定（journey.taskFontFamily・sequence.*FontFamily）でも字を変えられない", async () => {
    const sources = [
      "---\nconfig:\n  journey:\n    taskFontFamily: EvilFont\n---\njourney\n  title T\n  section W\n    Task: 5: Me",
      '%%{init: {"journey":{"taskFontFamily":"EvilFont"}}}%%\njourney\n  title T\n  section W\n    Task: 5: Me',
      '%%{init: {"sequence":{"actorFontFamily":"EvilFont","messageFontFamily":"EvilFont","noteFontFamily":"EvilFont"}}}%%\nsequenceDiagram\n  A->>B: hi\n  Note over A: n',
    ];
    for (const source of sources) {
      const svg = svgOf(await renderMermaid(source, LIGHT));
      expectInert(svg);
      expect(svg.outerHTML, source).not.toContain("EvilFont");
      // 根の字（エディタの字）は残る
      expect(svg.outerHTML).toContain("Yu Gothic UI");
    }
  });

  it("style・classDef で外の画像を指しても読み込まない（描けないか、url が残らない）", async () => {
    const outcome = await renderMermaid(
      "flowchart LR\n  A-->B\n  classDef x fill:#f00,stroke:url(https://evil.example/s)\n  class A x",
      LIGHT,
    );
    if (outcome.kind === "svg") expectInert(outcome.svg);
    else expect(outcome.message).not.toBe("");
  });

  it("明暗で配色が変わり、図の id は原文と明暗ごとに決まる", async () => {
    const source = "flowchart LR\n  A-->B";
    const light = svgOf(await renderMermaid(source, LIGHT)).outerHTML;
    const dark = svgOf(await renderMermaid(source, DARK)).outerHTML;
    expect(light).toContain("#fbfaf5");
    expect(dark).toContain("#1b2a4a");
    expect(diagramId(source, false)).toBe(diagramId(source, false));
    expect(diagramId(source, false)).not.toBe(diagramId(source, true));
    expect(diagramId(source, false)).not.toBe(diagramId("flowchart LR\n  A-->C", false));
  });

  it("図の文から変えさせない鍵に、Mermaid の守る鍵に足した見た目の鍵が入っている", () => {
    for (const key of ["theme", "themeVariables", "themeCSS", "fontFamily", "imageLabels", "htmlLabels"]) {
      expect(MERMAID_SECURE_KEYS).toContain(key);
    }
  });
});
