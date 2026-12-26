// @vitest-environment jsdom
// 表のセルの中のインライン記法（TB1、設計書 9.3.1）。実際の EditorView に製品の装飾を入れ、カーソルが表の外のとき、
// セルの中が表の外の段落と同じ規則・同じ要素の形で組み立てられることを確かめる（実装計画 TB1 の自動テスト 1〜4・8・8a・9・11）。
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EditorHooks, EditorLink, LinkStatus } from "../../api";
import { noopEditorHooks } from "../../hooks";
import { buildInlineDecorations, buildStats, collectInlineDecorations, refreshDecorations } from "../../livepreview";
import { patchLayoutApis } from "../../testing/jsdom";
import { dump } from "../../testing/helpers";
import { d2State } from "../inline/testing";
import { TableWidget } from "../../widgets/table";
import { widgets } from "./testHelpers";

beforeAll(patchLayoutApis);

/** バックスラッシュ（テストの文字列で取り違えないよう名前で書く） */
const B = String.fromCharCode(92);

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
});

/** 「ある」で始まるリンク先は存在する、「ない」で始まるものは未作成、それ以外は不明 */
let statusOf = (link: EditorLink): LinkStatus =>
  link.target.startsWith("ある") ? "exists" : link.target.startsWith("ない") ? "missing" : "unknown";

const hooks: EditorHooks = { ...noopEditorHooks, linkStatus: (_d, link) => statusOf(link) };

function mount(doc: string, cursor = doc.length): EditorView {
  const view = new EditorView({ state: d2State(doc, cursor, hooks), parent: document.body });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  views.push(view);
  return view;
}

/** 表示される各文字と、それを囲む要素の cm-lp-* の class（root の中だけ。外側から並べる） */
function charClasses(root: Element): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const chain: string[] = [];
    for (let e = n.parentElement; e && e !== root; e = e.parentElement) {
      const cls = [...e.classList].filter((c) => c.startsWith("cm-lp-")).sort().join(".");
      if (cls) chain.unshift(cls);
    }
    for (const ch of n.textContent ?? "") out.push(`${ch}:${chain.join(">")}`);
  }
  return out;
}

/** 同じ記法を段落と表のセルに書いた文書（カーソルは文末の段落）。 */
function both(src: string): { view: EditorView; para: Element; cell: Element } {
  const doc = `${src}\n\n| 見出し |\n| --- |\n| ${src} |\n\n後`;
  const view = mount(doc);
  const para = view.contentDOM.querySelector(".cm-line");
  const cell = view.contentDOM.querySelector(".cm-lp-table td");
  if (!para || !cell) throw new Error("段落か表のセルが無い");
  return { view, para, cell };
}

describe("共通部分（collectInlineDecorations）", () => {
  it("カーソルの無い段落で buildInlineDecorations と同じ装飾を返す", () => {
    const doc = `**太字** と [[あるノート${B}|表示]] #タグ ~~消~~ \`c\`\n\n後`;
    const state = d2State(doc, doc.length, hooks);
    const para = { from: 0, to: doc.indexOf("\n") };
    const whole = dump(buildInlineDecorations(state, [para]), state);
    const node = syntaxTree(state).topNode.firstChild;
    if (node?.name !== "Paragraph") throw new Error("段落が無い");
    const cell = collectInlineDecorations(state, node, false);
    expect(cell.map((r) => [r.from, r.to, r.value.spec.class ?? null])).toEqual(
      whole.map((d) => [d.from, d.to, d.cls ?? null]),
    );
  });
});

describe("セルの組み立て（表の外と同じ規則・同じ要素の形）", () => {
  const cases: [string, string][] = [
    ["[[あるノート]]", "あるノート"],
    [`[[あるノート${B}|表示]]`, "表示"],
    [`[[ないノート#見出し${B}|表示]]`, "表示"],
    ["[表示](ある.md)", "表示"],
    ["<https://example.com>", "https://example.com"],
    ["https://example.com", "https://example.com"],
    ["**太字**", "太字"],
    ["*斜体*", "斜体"],
    ["~~取り消し~~", "取り消し"],
    ["`コード`", "コード"],
    [`${B}*`, "*"],
    ["#タグ と #仕事/会議", "#タグ と #仕事/会議"],
    [`a ${B}| b`, "a | b"],
    ["~~[表示](ある.md)~~", "表示"],
    ["**[表示](ない.md)**", "表示"],
    ["[**太字**](ある.md)", "太字"],
    ["前 [[ある]] 中 **強** 後", "前 ある 中 強 後"],
  ];
  for (const [src, shown] of cases) {
    it(`${src} → ${shown}`, () => {
      const { para, cell } = both(src);
      expect(cell.textContent).toBe(shown);
      expect(para.textContent).toBe(shown);
      expect(charClasses(cell)).toEqual(charClasses(para));
    });
  }

  it("参照形式のリンク（定義あり）も表の外と同じ", () => {
    const doc = "[表示][id]\n\n| 見出し |\n| --- |\n| [表示][id] |\n\n[id]: ある.md\n\n後";
    const view = mount(doc);
    const para = view.contentDOM.querySelector(".cm-line");
    const cell = view.contentDOM.querySelector(".cm-lp-table td");
    if (!para || !cell) throw new Error("無い");
    expect(cell.textContent).toBe("表示");
    expect(charClasses(cell)).toEqual(charClasses(para));
    expect(cell.querySelector(".cm-lp-link-exists")).not.toBeNull();
  });

  it("リンクの存在の状態の class が付く（L-04）", () => {
    const { cell } = both("[[あるノート]] [[ないノート]] [[ほか]]");
    expect([...cell.querySelectorAll(".cm-lp-link")].map((e) => [e.textContent, e.className])).toEqual([
      ["あるノート", "cm-lp-link cm-lp-link-wiki cm-lp-link-exists"],
      ["ないノート", "cm-lp-link cm-lp-link-wiki cm-lp-link-missing"],
      ["ほか", "cm-lp-link cm-lp-link-wiki cm-lp-link-unknown"],
    ]);
  });

  it("取り消し線・強調とリンクは別の要素で入れ子になる", () => {
    const { cell } = both("~~[表示](ある.md)~~");
    const link = cell.querySelector(".cm-lp-link");
    expect(link?.closest(".cm-lp-strike")).not.toBeNull();
    expect(link?.classList.contains("cm-lp-strike")).toBe(false);
  });

  it("表のセルの中のコードの \\| は | と出し、コードの要素は 1 つのまま。表の外のコードは原文のまま", () => {
    const src = `\`a${B}|b\``;
    const { para, cell } = both(src);
    expect(para.textContent).toBe(`a${B}|b`);
    expect(cell.textContent).toBe("a|b");
    const codes = cell.querySelectorAll(".cm-lp-code");
    expect(codes).toHaveLength(1);
    expect(codes[0].textContent).toBe("a|b");
  });
});

describe("HTML として解釈しない（6.3）", () => {
  it("セルの HTML は要素にならず、文字は表の外と同じ", () => {
    const src = "<b>x</b> <img src=x onerror=alert(1)> &lt; <script>a</script>";
    const { para, cell } = both(src);
    expect(cell.querySelectorAll("b, img, script")).toHaveLength(0);
    expect(cell.textContent).toBe(para.textContent);
  });
});

describe("崩れた記法は表の外と同じく原文のまま", () => {
  for (const src of ["**閉じない", "[[]]", "[表示][定義なし]"]) {
    it(src, () => {
      const { para, cell } = both(src);
      expect(cell.textContent).toBe(src);
      expect(charClasses(cell)).toEqual(charClasses(para));
      expect(cell.querySelector(".cm-lp-link")).toBeNull();
    });
  }

  it("バックスラッシュの無い [[ノート|表示]] は列が分かれ、どちらのセルもリンクにならない", () => {
    const view = mount("| a | b |\n| - | - |\n| [[あるノート|表示]] |\n\n後");
    const cells = [...view.contentDOM.querySelectorAll(".cm-lp-table td")].map((c) => c.textContent);
    expect(cells).toEqual(["[[あるノート", "表示]]"]);
    expect(view.contentDOM.querySelector(".cm-lp-table .cm-lp-link")).toBeNull();
  });
});

describe("部品の再利用と存在の変化", () => {
  const doc = "前の行\n\n| a |\n| - |\n| [[ないノート]] |\n\n後";

  it("表の前の行の編集では表の DOM を作り直さず、セルの文字を変えると同じ DOM の中身を直す（TE1 の updateDOM）", () => {
    const view = mount(doc);
    const before = view.contentDOM.querySelector(".cm-lp-table");
    view.dispatch({ changes: { from: 0, insert: "追加" } });
    expect(view.contentDOM.querySelector(".cm-lp-table")).toBe(before);
    const at = view.state.doc.toString().indexOf("ないノート");
    view.dispatch({ changes: { from: at, to: at + 2, insert: "ある" }, selection: { anchor: view.state.doc.length } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({});
    const after = view.contentDOM.querySelector(".cm-lp-table");
    // TE1 から、部品の DOM は作り直さずに updateDOM でその場で直す（セルのエディタを保つため。設計書 9.3.2 の 3）
    expect(after).toBe(before);
    expect(after?.querySelector(".cm-lp-link-exists")?.textContent).toBe("あるノート");
  });

  it("linkStatus の答えが変わり refreshDecorations が出ると、表の中のリンクの class が変わる", () => {
    const original = statusOf;
    try {
      const view = mount(doc);
      expect(view.contentDOM.querySelector(".cm-lp-table .cm-lp-link-missing")).not.toBeNull();
      statusOf = () => "exists";
      view.dispatch({ effects: refreshDecorations.of(null) });
      expect(view.contentDOM.querySelector(".cm-lp-table .cm-lp-link-missing")).toBeNull();
      expect(view.contentDOM.querySelector(".cm-lp-table .cm-lp-link-exists")?.textContent).toBe("ないノート");
    } finally {
      statusOf = original;
    }
  });
});

describe("参照の定義の変化（isStale）", () => {
  const doc = "| a |\n| - |\n| [表示][id] |\n\n[表示][id]\n\n[id]: ある.md\n\n後";

  function cellAndPara(view: EditorView): { cell: Element; para: Element } {
    const cell = view.contentDOM.querySelector(".cm-lp-table td");
    const lines = [...view.contentDOM.querySelectorAll(".cm-line")];
    const para = lines.find((l) => l.textContent?.includes("表示"));
    if (!cell || !para) throw new Error("無い");
    return { cell, para };
  }

  function replaceDef(view: EditorView, text: string): void {
    const s = view.state.doc.toString();
    const from = s.indexOf("[id]:");
    const to = from >= 0 ? s.indexOf("\n", from) : -1;
    if (from >= 0) view.dispatch({ changes: { from, to, insert: text } });
    else view.dispatch({ changes: { from: s.length - 1, insert: `${text}\n\n` } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({});
  }

  it("定義を変える・消す・足すたびに、表の中の表示が表の外と揃う", () => {
    const view = mount(doc);
    const check = (link: boolean, status: string | null) => {
      const { cell, para } = cellAndPara(view);
      expect(charClasses(cell)).toEqual(charClasses(para));
      expect(cell.querySelector(".cm-lp-link") !== null).toBe(link);
      if (status) expect(cell.querySelector(`.cm-lp-link-${status}`)).not.toBeNull();
    };
    check(true, "exists");
    replaceDef(view, "[id]: ない.md");
    check(true, "missing");
    replaceDef(view, "");
    check(false, null);
    replaceDef(view, "[id]: ある2.md");
    check(true, "exists");
  });

  it("参照形式のリンクの無い表は、定義の変化で装飾関数を呼び直さない", () => {
    const view = mount("| a |\n| - |\n| [[ある]] |\n\n[表示][id]\n\n[id]: ある.md\n\n後");
    const before = buildStats.blockDecorate;
    replaceDef(view, "[id]: ない.md");
    expect(buildStats.blockDecorate).toBe(before);
  });
});

describe("高さの見積もり（文字だけの表）", () => {
  it("画像の無い表は今と同じ値（行の数 × 31 + 16）", () => {
    const view = mount("| a |\n| - |\n| **b** |\n| c |\n\n後");
    const table = widgets(view.state).find((w) => w.widget instanceof TableWidget)?.widget as TableWidget;
    expect(table.estimatedHeight).toBe(3 * 31 + 16);
  });
});
