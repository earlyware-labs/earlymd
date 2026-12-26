// @vitest-environment jsdom
// 実際の EditorView（jsdom）に製品の装飾を入れて、次を確かめる。
// - 9.1：カーソルの出入りで記号の表示が切り替わる
// - 9.2：IME 変換中は装飾を付け直さず（表示を変えず）、変換の終了でまとめて付け直す
// - E-02：ソース表示の切り替え（Ctrl+E → E1 のコマンド → EditorController.setSourceMode）で装飾が外れ、戻せる
// - 6.3：生の HTML を要素として描画しない
// - リンクのクリックで EditorHooks.onLinkActivate を呼ぶ（動作そのものは E7）
// 実際の Microsoft IME での確認は Q5。
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EditorHooks, EditorLink } from "../../api";
import { createCodeMirrorController } from "../../codemirror";
import { noopEditorHooks } from "../../hooks";
import { blockDecorators, buildStats, imeComposing, setSourceMode } from "../../livepreview";
import { tableDecorator } from "../../testing/sampleDecorators";
import { parseToEnd, patchLayoutApis, tick } from "../../testing/jsdom";
import { commandForKey } from "../../../shell/keymap";
import { d2State } from "./testing";

beforeAll(patchLayoutApis);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.replaceChildren();
});

function mountView(doc: string, cursor?: number, hooks: EditorHooks = noopEditorHooks, extra: Extension = []): EditorView {
  const view = new EditorView({ state: d2State(doc, cursor, hooks, extra), parent: document.body });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  cleanups.push(() => view.destroy());
  return view;
}

/** 画面に出ている各行の文字（隠した記号は DOM に出てこない）。 */
function lineTexts(view: EditorView): string[] {
  return [...view.contentDOM.querySelectorAll(".cm-line")].map((l) => l.textContent ?? "");
}

describe("カーソルの出入りによる表示の切り替え（9.1）", () => {
  it("カーソルが入った行だけ記号を表示し、出ると隠す", () => {
    const doc = "# 見出し\n\n**太字** と [[ノート|表示]]\n\n終わり";
    const view = mountView(doc);
    expect(lineTexts(view)).toEqual(["見出し", "", "太字 と 表示", "", "終わり"]);
    view.dispatch({ selection: { anchor: doc.indexOf("太字") } });
    expect(lineTexts(view)).toEqual(["見出し", "", "**太字** と [[ノート|表示]]", "", "終わり"]);
    view.dispatch({ selection: { anchor: 2 } });
    expect(lineTexts(view)).toEqual(["# 見出し", "", "太字 と 表示", "", "終わり"]);
    // 見出しの行の class はカーソルの有無によらず付いている
    expect(view.contentDOM.querySelector(".cm-line.cm-lp-h1")?.textContent).toBe("# 見出し");
  });
});

describe("IME 変換中は装飾を付け直さない（9.2）", () => {
  it("変換中にカーソルが別の行へ動いても表示を変えず、変換の終了でまとめて付け直す", async () => {
    const doc = "**太字** #タグ\n\n本文";
    const view = mountView(doc);
    expect(lineTexts(view)[0]).toBe("太字 #タグ");

    // compositionstart（CodeMirror と imeWatcher が受け取る）→ 変換中の入力 → 1 行目へ移動
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    expect(view.state.field(imeComposing)).toBe(true);
    const before = buildStats.inline;
    view.dispatch({ changes: { from: doc.length, insert: "にほん" }, userEvent: "input.type.compose" });
    view.dispatch({ selection: { anchor: 1 } });
    await tick();
    expect(buildStats.inline).toBe(before);
    expect(view.state.field(imeComposing)).toBe(true);
    expect(lineTexts(view)).toEqual(["太字 #タグ", "", "本文にほん"]);
    // 装飾は位置だけずれて保たれる（タグの見た目はそのまま）
    expect(view.contentDOM.querySelector(".cm-lp-tag")?.textContent).toBe("#タグ");

    // 変換の終了 → まとめて付け直し、カーソルのある 1 行目は記法表示になる
    view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await tick();
    expect(view.state.field(imeComposing)).toBe(false);
    expect(buildStats.inline).toBeGreaterThan(before);
    expect(lineTexts(view)).toEqual(["**太字** #タグ", "", "本文にほん"]);
  });

  it("見出し・リスト・引用の行で変換中の入力をしても、変換中の行の表示は変わらない", async () => {
    for (const [doc, at] of [
      ["# 見出し", 5],
      ["- 項目", 4],
      ["> 引用", 4],
    ] as const) {
      const view = mountView(`${doc}\n\n終わり`, at);
      const shown = lineTexts(view)[0];
      view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      view.dispatch({ changes: { from: at, insert: "か" }, userEvent: "input.type.compose" });
      view.dispatch({ changes: { from: at, to: at + 1, insert: "漢" }, userEvent: "input.type.compose" });
      const during = lineTexts(view)[0];
      // 変換中の行はカーソル行なので記法表示のまま（記号が隠れたり出たりしない）
      expect(during).toBe(`${shown?.slice(0, at) ?? ""}漢${shown?.slice(at) ?? ""}`);
      view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
      await tick();
      expect(lineTexts(view)[0]).toBe(during);
    }
  });
});

describe("ソース表示の切り替え（E-02、Ctrl+E）", () => {
  it("Ctrl+E は E1 のコマンド editor.toggleSource になり、EditorController.setSourceMode で装飾が外れて戻る", () => {
    const key = { key: "e", code: "KeyE", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false };
    expect(commandForKey(key)).toBe("editor.toggleSource");

    // 既定の装飾（decorations.ts の editorDecorations）を入れた本物のエディタ
    const ed = createCodeMirrorController(noopEditorHooks);
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    cleanups.push(ed.mount(parent));
    const doc = "# 見出し\n\n**太字** [[ノート]] #タグ\n\n---\n\n終わり";
    ed.openDocument("d1", { path: "a.md", text: doc, readOnly: false });
    ed.showDocument("d1");
    const view = ed.view;
    if (!view) throw new Error("画面が無い");
    // 開いたときの解析は実時間の上限までしか進まないので、文末まで進めて装飾を作り直す（TF1）
    parseToEnd(view);
    view.dispatch({ selection: { anchor: doc.length } });
    expect(lineTexts(view).slice(0, 5)).toEqual(["見出し", "", "太字 ノート #タグ", "", ""]);

    // E1 のコマンドと同じ操作（editor.setSourceMode(!editor.sourceMode)）
    ed.setSourceMode(!ed.sourceMode);
    expect(ed.sourceMode).toBe(true);
    expect(lineTexts(view).join("\n")).toBe(doc);
    expect(view.contentDOM.querySelector("[class*='cm-lp-']")).toBeNull();

    ed.setSourceMode(!ed.sourceMode);
    expect(lineTexts(view).slice(0, 3)).toEqual(["見出し", "", "太字 ノート #タグ"]);
    expect(view.contentDOM.querySelector(".cm-lp-hr")).not.toBeNull();
  });
});

describe("生の HTML は描画しない（設計書 6.3）", () => {
  it("HTML のタグは要素にならず、文字として表示される", () => {
    const doc = '<script>alert(1)</script>\n\n前 <b>太</b> <img src=x onerror="alert(1)">\n\n<div>\n**中**\n</div>\n\n終わり';
    const view = mountView(doc);
    // 行の中は文字（と色分けの span）だけ
    const tagNames = new Set([...view.contentDOM.querySelectorAll(".cm-line *")].map((e) => e.tagName));
    expect([...tagNames].every((t) => t === "SPAN" || t === "BR")).toBe(true);
    expect(lineTexts(view)).toEqual([
      "<script>alert(1)</script>",
      "",
      '前 <b>太</b> <img src=x onerror="alert(1)">',
      "",
      "<div>",
      "**中**",
      "</div>",
      "",
      "終わり",
    ]);
  });
});

describe("リンクのクリック（EditorHooks.onLinkActivate を呼ぶ）", () => {
  function setupClick(doc: string, cursor?: number, extra: Extension = []) {
    const calls: { link: EditorLink; ctrlKey: boolean; docId: string }[] = [];
    const hooks: EditorHooks = {
      ...noopEditorHooks,
      onLinkActivate: (docId, link, e) => calls.push({ docId, link, ctrlKey: e.ctrlKey }),
    };
    const view = mountView(doc, cursor, hooks, extra);
    return { view, calls };
  }

  function press(view: EditorView, text: string, init: MouseEventInit = {}): void {
    // その文字だけを持ついちばん内側の要素（リンクの中の強調などを含む）を押す
    const el = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-line *")]
      .filter((e) => e.textContent === text && e.closest(".cm-lp-link") !== null)
      .at(-1);
    if (!el) throw new Error(`リンク ${text} が無い`);
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init }));
  }

  const span = (doc: string, text: string) => ({ from: doc.indexOf(text), to: doc.indexOf(text) + text.length });

  const DOC = "[[ノート#節|表示]] と [文](dir/a.md) と <https://example.com>\n\n終わり";

  it("整形表示のリンクはクリックで呼ぶ（カーソルは動かさない）", () => {
    const { view, calls } = setupClick(DOC);
    const sel = view.state.selection.main.head;
    press(view, "表示");
    press(view, "文");
    press(view, "https://example.com", { ctrlKey: true });
    expect(calls).toEqual([
      { docId: "d1", ctrlKey: false, link: { kind: "wiki", target: "ノート", heading: "節", ...span(DOC, "[[ノート#節|表示]]") } },
      { docId: "d1", ctrlKey: false, link: { kind: "markdown", target: "dir/a.md", heading: null, ...span(DOC, "[文](dir/a.md)") } },
      {
        docId: "d1",
        ctrlKey: true,
        link: { kind: "external", target: "https://example.com", heading: null, ...span(DOC, "<https://example.com>") },
      },
    ]);
    expect(view.state.selection.main.head).toBe(sel);
  });

  it("記法表示中（カーソル行）のリンクは、ただのクリックでは呼ばず（編集のためカーソルを置く）、Ctrl ＋クリックで呼ぶ", () => {
    const { view, calls } = setupClick(DOC, 1);
    press(view, "表示");
    expect(calls).toEqual([]);
    press(view, "表示", { ctrlKey: true });
    expect(calls.map((c) => [c.link.kind, c.ctrlKey])).toEqual([["wiki", true]]);
  });

  it("IME 変換中・左ボタン以外では呼ばない", () => {
    const { view, calls } = setupClick(DOC);
    press(view, "表示", { button: 2 });
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    press(view, "表示");
    expect(calls).toEqual([]);
  });

  it("Shift・Alt 付きのクリックでは呼ばない（選択範囲の操作に任せる）", () => {
    const { view, calls } = setupClick(DOC);
    press(view, "表示", { shiftKey: true });
    press(view, "表示", { altKey: true });
    press(view, "表示", { ctrlKey: true, shiftKey: true });
    expect(calls).toEqual([]);
  });

  it("ソース表示（見た目の class が無い）では、Ctrl ＋クリックの座標からリンクを探して呼ぶ。ただのクリックでは呼ばない", () => {
    const { view, calls } = setupClick(DOC);
    view.dispatch({ effects: setSourceMode.of(true) });
    expect(view.contentDOM.querySelector(".cm-lp-link")).toBeNull();
    // jsdom には配置の計算が無いので、座標から位置を求める部分だけを差し替える
    const target = DOC.indexOf("文](");
    const coords: { x: number; y: number }[] = [];
    view.posAtCoords = ((c: { x: number; y: number }) => {
      coords.push(c);
      return target;
    }) as typeof view.posAtCoords;
    const line = view.contentDOM.querySelector(".cm-line");
    if (!line) throw new Error("行が無い");
    line.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 40, clientY: 8 }));
    expect(calls).toEqual([]);
    line.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ctrlKey: true, clientX: 40, clientY: 8 }),
    );
    expect(coords).toEqual([{ x: 40, y: 8 }]);
    expect(calls).toEqual([
      { docId: "d1", ctrlKey: true, link: { kind: "markdown", target: "dir/a.md", heading: null, ...span(DOC, "[文](dir/a.md)") } },
    ]);
  });

  it("記法表示中のブロック（表）の中のリンクは、カーソルが別の行にあっても、ただのクリックでは呼ばず Ctrl ＋クリックで呼ぶ", () => {
    const doc = "| [[表のリンク]] | b |\n| - | - |\n| c | d |\n\n[[外のリンク]]\n\n終わり";
    const { view, calls } = setupClick(doc, doc.indexOf("c |"), blockDecorators.of(tableDecorator));
    // 表は記法表示（部品に置き換わっていない）、表の外のリンクは整形表示
    expect(view.contentDOM.querySelector(".cm-lp-table")).toBeNull();
    press(view, "表のリンク");
    expect(calls).toEqual([]);
    press(view, "表のリンク", { ctrlKey: true });
    press(view, "外のリンク");
    expect(calls.map((c) => [c.link.target, c.ctrlKey])).toEqual([
      ["表のリンク", true],
      ["外のリンク", false],
    ]);
  });

  it("手前に強調・斜体・コードがある行や、表示の中に強調があるリンクでも、クリックしたリンクを正しく読む", () => {
    const doc = "**強調** *斜体* `code` と [**太字**の文](a.md#節) と [[ノート|*別名*です]]\n\n終わり";
    const { view, calls } = setupClick(doc);
    press(view, "の文");
    press(view, "太字");
    // Wiki リンクの表示名の中は Markdown として解析しない（D1 の構文）ので、表示名の文字のまま
    press(view, "*別名*です");
    expect(calls.map((c) => [c.link.kind, c.link.target, c.link.heading, doc.slice(c.link.from, c.link.to)])).toEqual([
      ["markdown", "a.md", "節", "[**太字**の文](a.md#節)"],
      ["markdown", "a.md", "節", "[**太字**の文](a.md#節)"],
      ["wiki", "ノート", null, "[[ノート|*別名*です]]"],
    ]);
  });

  it("参照形式のリンクもクリックで呼ぶ", () => {
    const doc = "[参照][r] と [短縮]\n\n[r]: a.md#h\n[短縮]: https://example.com\n\n終わり";
    const { view, calls } = setupClick(doc);
    press(view, "参照");
    press(view, "短縮");
    expect(calls.map((c) => [c.link.kind, c.link.target, c.link.heading])).toEqual([
      ["markdown", "a.md", "h"],
      ["external", "https://example.com", null],
    ]);
  });
});
