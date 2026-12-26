// @vitest-environment jsdom
// IM2：変換中の文字があった状態の押下では、リンク・表の部品・画像の部品を動かさず、確定だけにする（設計書 9.2）。
// 事件の順は、本物の Microsoft IME で記録したもの：ボタンを押した時点で確定し、
// compositionend → mousedown の順に届き、mousedown の timeStamp（OS の入力の時刻）は compositionend より約 0.5 ms 前。
// 確定を起こした押下の後の、別の押下は今までどおり動く（1 回の確定は 1 回の押下にだけ使う。IM1）。
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EditorHooks, EditorLink } from "./api";
import { d2State } from "./decorators/inline/testing";
import { noopEditorHooks } from "./hooks";
import { imeComposing } from "./livepreview";
import { setSourceMode } from "./livepreview/registry";
import { patchLayoutApis, tick } from "./testing/jsdom";
import { setImageSourceResolver } from "./widgets/imageSource";

beforeAll(patchLayoutApis);

const views: EditorView[] = [];
let restore: (() => void) | null = null;
let calls: { link: EditorLink; ctrlKey: boolean }[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  restore?.();
  restore = null;
  calls = [];
  document.body.replaceChildren();
});

const hooks: EditorHooks = {
  ...noopEditorHooks,
  onLinkActivate: (_d, link, e) => calls.push({ link, ctrlKey: e.ctrlKey }),
};

const DOC = [
  "# 見出し",
  "",
  "本文 [[ノート]] と [外部](https://example.com) と [md](a.md) と <https://auto.example> の行",
  "",
  "画像 ![[絵.png]] の行",
  "",
  "![[絵.png]]",
  "",
  "| 表 | 列 |",
  "| --- | --- |",
  "| [[表のノート]] | ![[絵.png]] と 文字 |",
  "",
  "最後の行：",
].join("\n");

function mount(): EditorView {
  restore = setImageSourceResolver({ resolve: (r) => Promise.resolve({ kind: "ok", url: `asset://${r.target}`, path: r.target }) });
  const view = new EditorView({ state: d2State(DOC, DOC.length, hooks), parent: document.body });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  views.push(view);
  return view;
}

const at = <T extends Event>(ev: T, timeStamp: number): T => {
  Object.defineProperty(ev, "timeStamp", { value: timeStamp });
  return ev;
};
const composition = (view: EditorView, type: string, timeStamp: number): void => {
  view.contentDOM.dispatchEvent(at(new CompositionEvent(type, { bubbles: true, data: "会議" }), timeStamp));
};
function press(el: Element, timeStamp: number, init: MouseEventInit = {}): MouseEvent {
  const ev = at(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init }), timeStamp);
  el.dispatchEvent(ev);
  return ev;
}

/** 文字が text の最も内側の要素（scope の中） */
function find(view: EditorView, scope: string, text: string): HTMLElement {
  const el = [...view.contentDOM.querySelectorAll<HTMLElement>(`${scope} *`)].filter((e) => e.textContent === text).at(-1);
  if (!el) throw new Error(`${scope} の中に ${text} が無い`);
  return el;
}
const lineLink = (view: EditorView, text: string) => find(view, ".cm-line", text);
const tableEl = (view: EditorView, text: string) => find(view, ".cm-lp-table td", text);
function lineImage(view: EditorView): HTMLElement {
  const el = view.contentDOM.querySelector<HTMLElement>(".cm-line .cm-lp-image-inline");
  if (!el) throw new Error("行の中の画像が無い");
  return el;
}
function soleImage(view: EditorView): HTMLElement {
  const el = view.contentDOM.querySelector<HTMLElement>(".cm-lp-image-line");
  if (!el) throw new Error("行の画像（1 行に画像だけ）が無い");
  return el;
}

function tableImage(view: EditorView): HTMLElement {
  const el = view.contentDOM.querySelector<HTMLElement>(".cm-lp-table .cm-lp-image");
  if (!el) throw new Error("表の中の画像が無い");
  return el;
}

/** 部品ごとに、押したときに動いたか（リンクが開いた・カーソルが動いた）を調べる */
interface Target {
  readonly name: string;
  readonly el: (view: EditorView) => HTMLElement;
  readonly init?: MouseEventInit;
  /** 変換していないときの押下で起きること */
  readonly normal: "opens" | "moves";
}

const TARGETS: readonly Target[] = [
  { name: "整形表示のウィキリンク", el: (v) => lineLink(v, "ノート"), normal: "opens" },
  { name: "整形表示の外部リンク", el: (v) => lineLink(v, "外部"), normal: "opens" },
  { name: "整形表示の Markdown のリンク", el: (v) => lineLink(v, "md"), normal: "opens" },
  { name: "自動リンク", el: (v) => lineLink(v, "https://auto.example"), normal: "opens" },
  { name: "整形表示のリンクの Ctrl ＋クリック", el: (v) => lineLink(v, "ノート"), init: { ctrlKey: true }, normal: "opens" },
  { name: "行の中の画像の部品", el: lineImage, normal: "moves" },
  { name: "行の画像の部品（1 行に画像だけ）", el: soleImage, normal: "moves" },
  { name: "表の部品の中のリンク", el: (v) => tableEl(v, "表のノート"), normal: "opens" },
  { name: "表の部品の中の画像", el: tableImage, normal: "moves" },
  { name: "表の部品の見出しのセル（リンクでない所）", el: (v) => find(v, ".cm-lp-table th", "表"), normal: "moves" },
];

function outcome(view: EditorView, head0: number): "opens" | "moves" | "nothing" {
  if (calls.length > 0) return "opens";
  if (view.state.selection.main.head !== head0) return "moves";
  return "nothing";
}

describe("変換中の文字があった状態の押下は、確定だけ（リンク・表・画像）", () => {
  it("部品の見つけ方の確かめ：変換していないときは、開く・カーソルが動く", () => {
    for (const t of TARGETS) {
      const view = mount();
      const head0 = view.state.selection.main.head;
      press(t.el(view), 5000, t.init);
      expect(outcome(view, head0), t.name).toBe(t.normal);
      calls = [];
    }
  });

  for (const t of TARGETS) {
    it(`${t.name}：変換中の押下・確定を起こした押下（終了の検出の前・後）では何も起きず、次の別の押下で動く`, async () => {
      for (const order of ["composing", "before-detect", "after-detect"] as const) {
        const view = mount();
        const head0 = view.state.selection.main.head;
        composition(view, "compositionstart", 1000);
        if (order !== "composing") composition(view, "compositionend", 2000.5);
        if (order === "after-detect") {
          await tick();
          expect(view.state.field(imeComposing)).toBe(false);
          expect(view.compositionStarted).toBe(false);
        }
        const ev = press(t.el(view), 2000, t.init);
        expect(ev.defaultPrevented, `${order}：既定の動作（カーソルの移動）も止める`).toBe(true);
        expect(outcome(view, head0), order).toBe("nothing");
        if (order === "composing") composition(view, "compositionend", 2001);
        await tick();
        // 確定の後の別の押下（80 ms 後）は今までどおり
        press(t.el(view), 2080, t.init);
        expect(outcome(view, head0), `${order}：次の押下`).toBe(t.normal);
        expect(calls.length, `${order}：開くのは 1 回だけ`).toBeLessThanOrEqual(1);
        calls = [];
        for (const v of views.splice(0)) v.destroy();
        document.body.replaceChildren();
      }
    });
  }

  // 記法表示中（カーソル行・ソース表示）のリンクの Ctrl ＋クリック。押す所は本文の行で、リンクの位置は座標から求める
  // （jsdom には配置が無いので posAtCoords を決め打ちする。ソース表示ではリンクの class が無い）
  for (const mode of ["カーソル行", "ソース表示"] as const) {
    it(`記法表示中（${mode}）のリンクの Ctrl ＋クリック：変換中の押下・確定を起こした押下では開かず、次の別の押下で開く`, async () => {
      for (const order of ["composing", "before-detect", "after-detect"] as const) {
        const view = mount();
        const line = DOC.indexOf("本文");
        const linkPos = DOC.indexOf("ノート");
        view.dispatch({ selection: { anchor: line } });
        if (mode === "ソース表示") view.dispatch({ effects: setSourceMode.of(true) });
        view.posAtCoords = (() => linkPos) as typeof view.posAtCoords;
        const lineEl = () => {
          const el = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-line")].find((e) => e.textContent?.startsWith("本文"));
          if (!el) throw new Error("本文の行が無い");
          return el;
        };
        const head0 = view.state.selection.main.head;
        composition(view, "compositionstart", 1000);
        if (order !== "composing") composition(view, "compositionend", 2000.5);
        if (order === "after-detect") await tick();
        const ev = press(lineEl(), 2000, { ctrlKey: true });
        expect(ev.defaultPrevented, `${order}：既定の動作も止める`).toBe(true);
        expect(outcome(view, head0), order).toBe("nothing");
        if (order === "composing") composition(view, "compositionend", 2001);
        await tick();
        press(lineEl(), 2080, { ctrlKey: true });
        expect(calls.map((c) => c.link.target), `${order}：次の押下で 1 回だけ開く`).toEqual(["ノート"]);
        calls = [];
        for (const v of views.splice(0)) v.destroy();
        document.body.replaceChildren();
      }
    });
  }

  it("記法表示中の行のリンクのただのクリックは、変換中の確定の押下でも開かない（カーソルの扱いは CodeMirror に任せる）", async () => {
    const view = mount();
    const line = DOC.indexOf("本文");
    view.dispatch({ selection: { anchor: line } });
    composition(view, "compositionstart", 1000);
    composition(view, "compositionend", 2000.5);
    await tick();
    press(lineLink(view, "ノート"), 2000);
    expect(calls).toEqual([]);
  });
});
