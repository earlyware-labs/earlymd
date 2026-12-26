// @vitest-environment jsdom
// Mermaid のブロック（MM1、設計書 9.3.3、X-03）：ブロック装飾と部品の DOM（描画する口は差し替える）。
// MM1 の前は ```mermaid を普通のコードブロック（言語名のラベル）として表示していたので、図の部品を確かめる試験は落ちる。
import { ensureSyntaxTree } from "@codemirror/language";
import { Compartment } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { imeComposing, setSourceMode } from "../../livepreview";
import { createEditorState } from "../../setup";
import { patchLayoutApis, tick } from "../../testing/jsdom";
import { CodeLangWidget } from "../../widgets/code";
import {
  MERMAID_RERENDER_DELAY_MS,
  enterDiagram,
  MermaidWidget,
  rememberedMermaidHeight,
  setMermaidRenderer,
} from "../../widgets/mermaid";
import type { MermaidRenderer } from "../../widgets/mermaid";
import type { MermaidOutcome, MermaidTheme } from "../../widgets/mermaidRender";
import { blockDecorations } from ".";
import { d3State, widgets } from "./testHelpers";

beforeAll(patchLayoutApis);

const FLOW = "flowchart LR\n  A-->B";
const DOC = `前\n\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n\n後`;
const BLOCK_FROM = DOC.indexOf("```mermaid");
const BLOCK_TO = DOC.indexOf("```\n\n後") + 3;

describe("Mermaid のブロック装飾", () => {
  it("カーソルが外なら、ブロック全体（囲みの行を含む）を図の部品 1 つに置き換える", () => {
    const w = widgets(d3State(DOC, 0));
    expect(w).toHaveLength(1);
    expect(w[0].from).toBe(BLOCK_FROM);
    expect(w[0].to).toBe(BLOCK_TO);
    expect(w[0].widget).toBeInstanceOf(MermaidWidget);
    expect((w[0].widget as MermaidWidget).source).toBe(FLOW);
    expect((w[0].widget as MermaidWidget).dark).toBe(false);
  });

  it("カーソルがブロックの中・囲みの行・端に入ると、ほかのコードブロックと同じ記法表示にする", () => {
    for (const pos of [BLOCK_FROM, DOC.indexOf("A-->"), BLOCK_TO]) {
      const w = widgets(d3State(DOC, pos));
      expect(w).toEqual([]);
    }
  });

  it("言語名の大文字・小文字は区別しない。mermaid 以外・閉じていない・引用の中は普通のコードブロック", () => {
    expect(widgets(d3State("```Mermaid\nflowchart LR\n```\n\n後", 29))[0]?.widget).toBeInstanceOf(MermaidWidget);
    const notMermaid = ["前\n\n```mermaidx\nA\n```\n\n後", "前\n\n```mermaid\nflowchart LR\n  A-->B\n", "前\n\n> ```mermaid\n> flowchart LR\n> ```\n\n後"];
    for (const doc of notMermaid) {
      const w = widgets(d3State(doc, 0));
      expect(w.some((x) => x.widget instanceof MermaidWidget), doc).toBe(false);
      expect(w.some((x) => x.widget instanceof CodeLangWidget), doc).toBe(true);
    }
  });

  it("中身の無いブロックも部品にする（描くとエラーを出す）", () => {
    const w = widgets(d3State("```mermaid\n```\n\n後", 16));
    expect((w[0]?.widget as MermaidWidget).source).toBe("");
  });

  it("ソース表示では原文のまま（部品なし）", () => {
    const s = d3State(DOC, 0).update({ effects: setSourceMode.of(true) }).state;
    expect(widgets(s)).toEqual([]);
  });

  it("同じ原文・明暗の部品は同じ（eq）。原文か明暗が違えば違う", () => {
    expect(new MermaidWidget(FLOW, false).eq(new MermaidWidget(FLOW, false))).toBe(true);
    expect(new MermaidWidget(FLOW, false).eq(new MermaidWidget(FLOW, true))).toBe(false);
    expect(new MermaidWidget(FLOW, false).eq(new MermaidWidget(`${FLOW}\n  B-->C`, false))).toBe(false);
  });
});

// ---- 部品の DOM ----

/** 描画を記録し、決めた結果を返す口 */
function fakeRenderer(answer: (source: string, theme: MermaidTheme) => MermaidOutcome = () => okSvg()) {
  const calls: { source: string; theme: MermaidTheme }[] = [];
  const renderer: MermaidRenderer = {
    render: (source, theme) => {
      calls.push({ source, theme });
      return Promise.resolve(answer(source, theme));
    },
  };
  restore = setMermaidRenderer(renderer);
  return calls;
}

function okSvg(label = "図"): MermaidOutcome {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const text = document.createElementNS("http://www.w3.org/2000/svg", "text");
  text.textContent = label;
  svg.appendChild(text);
  return { kind: "svg", svg };
}

let view: EditorView | null = null;
let restore: (() => void) | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  restore?.();
  restore = null;
  document.body.innerHTML = "";
});

const darkCompartment = new Compartment();

function open(doc: string, cursor = doc.length, dark = false): EditorView {
  const state = createEditorState({
    docId: "d",
    path: "notes/n.md",
    text: doc,
    readOnly: false,
    decorations: [blockDecorations(), darkCompartment.of(EditorView.darkTheme.of(dark))],
  });
  view = new EditorView({ state, parent: document.body });
  ensureSyntaxTree(view.state, doc.length, 5000);
  view.dispatch({ selection: { anchor: cursor } });
  return view;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 描画（Promise の連なり）が終わるまで待つ */
async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await tick();
}

function diagram(v: EditorView): HTMLElement | null {
  return v.contentDOM.querySelector(".cm-lp-mermaid");
}

describe("Mermaid の部品", () => {
  it("描いた SVG を出し、ブロックの囲みの記号は見せない", async () => {
    const calls = fakeRenderer();
    const v = open(DOC);
    expect(diagram(v)?.querySelector(".cm-lp-mermaid-loading")?.textContent).toBe("図を描いています…");
    await settled();
    expect(calls.map((c) => c.source)).toEqual([FLOW]);
    expect(diagram(v)?.querySelector(".cm-lp-mermaid-svg svg text")?.textContent).toBe("図");
    expect(v.contentDOM.textContent).not.toContain("```");
    expect(v.contentDOM.textContent).not.toContain("flowchart");
  });

  it("カーソルの出入り・同じ図の部品の作り直しでは描き直さない（結果を再利用する）", async () => {
    const calls = fakeRenderer();
    const v = open(DOC);
    await settled();
    v.dispatch({ selection: { anchor: DOC.indexOf("A-->") } });
    expect(diagram(v)).toBeNull();
    expect(v.contentDOM.textContent).toContain("flowchart");
    v.dispatch({ selection: { anchor: DOC.length } });
    // 覚えた結果を部品を作るときにすぐ入れる（読み込み中の表示を挟まない）
    expect(diagram(v)?.querySelector("svg")).not.toBeNull();
    await settled();
    expect(calls).toHaveLength(1);
    // 別のエディタで同じ図を開いても描き直さない
    view?.destroy();
    const v2 = open(DOC);
    expect(diagram(v2)?.querySelector("svg")).not.toBeNull();
    await settled();
    expect(calls).toHaveLength(1);
  });

  it("表示中の図の原文が変わったら、前の図を出したまま 500 ms 待ってから描き直す", async () => {
    const calls = fakeRenderer((source) => okSvg(source.includes("C") ? "新" : "旧"));
    const v = open(DOC);
    await settled();
    // カーソルはブロックの外のまま（文末）、ブロックの中身だけを変える（置換・外からの変更と同じ）
    v.dispatch({ changes: { from: DOC.indexOf("A-->B") + 5, insert: "\n  B-->C" }, selection: { anchor: DOC.length + 7 } });
    const changed = `${FLOW}\n  B-->C`;
    expect((widgets(v.state).find((w) => w.widget instanceof MermaidWidget)?.widget as MermaidWidget).source).toBe(changed);
    await wait(MERMAID_RERENDER_DELAY_MS / 5);
    expect(calls).toHaveLength(1);
    expect(diagram(v)?.querySelector("svg text")?.textContent).toBe("旧");
    // 待っている間にもう一度変わったら、待ち直す（間の原文は描かない）
    const again = v.state.doc.toString().indexOf("B-->C") + 5;
    v.dispatch({ changes: { from: again, insert: "\n  C-->D" } });
    await wait(MERMAID_RERENDER_DELAY_MS * 0.6);
    expect(calls).toHaveLength(1);
    await wait(MERMAID_RERENDER_DELAY_MS * 0.6);
    await settled();
    expect(calls.map((c) => c.source)).toEqual([FLOW, `${changed}\n  C-->D`]);
    expect(diagram(v)?.querySelector("svg text")?.textContent).toBe("新");
  });

  it("描いている途中に明暗が変わったら、古い描画の結果は出さず、新しい描画の結果を出す", async () => {
    const pending: { dark: boolean; resolve: (o: MermaidOutcome) => void }[] = [];
    restore = setMermaidRenderer({
      render: (_source, theme) => new Promise<MermaidOutcome>((resolve) => pending.push({ dark: theme.dark, resolve })),
    });
    const v = open(DOC);
    await settled();
    expect(pending.map((p) => p.dark)).toEqual([false]);
    v.dispatch({ effects: darkCompartment.reconfigure(EditorView.darkTheme.of(true)) });
    await settled();
    // 古い（ライトの）描画を終わらせても、出すのは待ちの表示のまま
    pending[0]?.resolve(okSvg("古い"));
    await settled();
    expect(diagram(v)?.querySelector("svg")).toBeNull();
    expect(pending.map((p) => p.dark)).toEqual([false, true]);
    pending[1]?.resolve(okSvg("新しい"));
    await settled();
    expect(diagram(v)?.querySelector("svg text")?.textContent).toBe("新しい");
  });

  it("描いている途中に部品が消えても、終わった描画は何も出さない（例外にならない）", async () => {
    const pending: ((o: MermaidOutcome) => void)[] = [];
    restore = setMermaidRenderer({ render: () => new Promise<MermaidOutcome>((resolve) => pending.push(resolve)) });
    const v = open(DOC);
    await settled();
    const box = diagram(v);
    expect(box).not.toBeNull();
    // カーソルをブロックに入れる（部品が消えて記法表示）
    v.dispatch({ selection: { anchor: DOC.indexOf(FLOW) } });
    expect(diagram(v)).toBeNull();
    pending[0]?.(okSvg("古い"));
    await settled();
    expect(box?.querySelector("svg")).toBeNull();
    expect(v.contentDOM.textContent).toContain("```mermaid");
  });

  it("描いた後の高さを覚え、次に同じ図を描くまでは最初からその高さで場所を取る", async () => {
    fakeRenderer();
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      const height = this.classList.contains("cm-lp-mermaid") ? 120 : 0;
      return { x: 0, y: 0, width: 0, height, top: 0, left: 0, right: 0, bottom: height, toJSON: () => ({}) } as DOMRect;
    };
    try {
      const v = open(DOC);
      await settled();
      expect(rememberedMermaidHeight(FLOW)).toBe(120);
      expect(new MermaidWidget(FLOW, false).estimatedHeight).toBe(120);
      expect(new MermaidWidget("flowchart LR\n  X-->Y", false).estimatedHeight).toBe(-1);
      // 明暗が変わる（結果はまだ無い）：描くまでの間も覚えた高さで場所を取る
      v.dispatch({ effects: darkCompartment.reconfigure(EditorView.darkTheme.of(true)) });
      const box = diagram(v);
      expect(box?.querySelector(".cm-lp-mermaid-loading") ?? box?.querySelector("svg")).not.toBeNull();
      if (box?.querySelector(".cm-lp-mermaid-loading")) expect(box.style.minHeight).toBe("120px");
    } finally {
      Element.prototype.getBoundingClientRect = original;
    }
  });

  it("明暗が変わったらすぐ描き直す（明暗ごとの結果を覚える）", async () => {
    const calls = fakeRenderer();
    const v = open(DOC);
    await settled();
    v.dispatch({ effects: darkCompartment.reconfigure(EditorView.darkTheme.of(true)) });
    await settled();
    expect(calls.map((c) => c.theme.dark)).toEqual([false, true]);
    // ライトに戻すと、覚えた結果をそのまま使う
    v.dispatch({ effects: darkCompartment.reconfigure(EditorView.darkTheme.of(false)) });
    await settled();
    expect(calls).toHaveLength(2);
    expect(diagram(v)?.querySelector("svg")).not.toBeNull();
  });

  it("構文エラーは、エラーの内容と原文を文字として出す（HTML として解釈しない）", async () => {
    fakeRenderer(() => ({ kind: "error", message: "Error at line 2: <b>x</b>" }));
    const source = 'flowchart LR\n  A["<script>alert(1)</script>"]-->';
    const doc = `\`\`\`mermaid\n${source}\n\`\`\`\n\n後`;
    const v = open(doc);
    await settled();
    const box = diagram(v);
    expect(box?.classList.contains("cm-lp-mermaid-has-error")).toBe(true);
    expect(box?.querySelector(".cm-lp-mermaid-error-title")?.textContent).toBe("Mermaid の図を描けません");
    expect(box?.querySelector(".cm-lp-mermaid-error-message")?.textContent).toBe("Error at line 2: <b>x</b>");
    expect(box?.querySelector(".cm-lp-mermaid-source")?.textContent).toBe(source);
    expect(box?.querySelectorAll("script, b")).toHaveLength(0);
  });

  it("描画の部品を読み込めないときはその旨を出し、次の描画でもう一度読み込む", async () => {
    let fail = true;
    let loads = 0;
    restore = setMermaidRenderer(() => {
      loads++;
      return fail ? Promise.reject(new Error("chunk")) : Promise.resolve({ render: () => Promise.resolve(okSvg()) });
    });
    const v = open(DOC);
    await settled();
    expect(diagram(v)?.querySelector(".cm-lp-mermaid-error-message")?.textContent).toBe("Mermaid を読み込めません");
    fail = false;
    v.dispatch({ selection: { anchor: DOC.indexOf("A-->") } });
    v.dispatch({ selection: { anchor: DOC.length } });
    await settled();
    expect(loads).toBe(2);
    expect(diagram(v)?.querySelector("svg")).not.toBeNull();
  });

  it("図を押すと最初の内容の行の先頭にカーソルを置き、ブロックを記法表示にする", async () => {
    fakeRenderer();
    const v = open(DOC);
    await settled();
    diagram(v)?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(v.state.selection.main.head).toBe(DOC.indexOf(FLOW));
    expect(diagram(v)).toBeNull();
    expect(v.contentDOM.textContent).toContain("```mermaid");
  });

  it("変換中の文字があった状態で図を押しても、確定だけでカーソルを動かさず、図のまま（設計書 9.2。IM2）", async () => {
    fakeRenderer();
    const v = open(DOC);
    await settled();
    const end = v.state.selection.main.head;
    v.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await tick();
    expect(v.state.field(imeComposing)).toBe(true);
    diagram(v)?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(v.state.selection.main.head).toBe(end);
    expect(diagram(v)).not.toBeNull();
    v.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await tick();
    expect(v.state.field(imeComposing)).toBe(false);
    await wait(50);
    // 次の普通の押下では記法表示に入る
    diagram(v)?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(v.state.selection.main.head).toBe(DOC.indexOf(FLOW));
    expect(diagram(v)).toBeNull();
  });

  it("図のすぐ上・下の行から矢印キーでブロックの端に入り、記法表示にする（部品を飛び越さない）", async () => {
    fakeRenderer();
    const doc = `上の行\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n下の行`;
    const from = doc.indexOf("```mermaid");
    const to = doc.indexOf("```\n下") + 3;
    const v = open(doc, doc.length);
    await settled();
    // 下の行の行頭から ← ：閉じの囲みの行末へ
    v.dispatch({ selection: { anchor: doc.indexOf("下の行") } });
    expect(enterDiagram("left")(v)).toBe(true);
    expect(v.state.selection.main.head).toBe(to);
    expect(diagram(v)).toBeNull();
    // 上の行の行末から → ：開きの囲みの行頭へ
    v.dispatch({ selection: { anchor: doc.indexOf("上の行") + 3 } });
    expect(diagram(v)).not.toBeNull();
    expect(enterDiagram("right")(v)).toBe(true);
    expect(v.state.selection.main.head).toBe(from);
    expect(diagram(v)).toBeNull();
    // 図の無い所・行の途中・選択中は CodeMirror に任せる
    v.dispatch({ selection: { anchor: doc.indexOf("上の行") + 1 } });
    expect(enterDiagram("right")(v)).toBe(false);
    v.dispatch({ selection: { anchor: doc.indexOf("下の行"), head: doc.length } });
    expect(enterDiagram("left")(v)).toBe(false);
    v.dispatch({ selection: { anchor: doc.length } });
    expect(enterDiagram("down")(v)).toBe(false);
  });

  it("描画の口に渡す配色は明暗と字を含む（画面の変数が無いときはライトの値）", async () => {
    const calls = fakeRenderer();
    open(DOC);
    await settled();
    const theme = calls[0]?.theme;
    expect(theme?.dark).toBe(false);
    expect(theme?.variables.primaryColor).toBe("#fbfaf5");
    expect(theme?.variables.lineColor).toBe("#727171");
    expect(theme?.fontFamily).not.toBe("");
  });
});
