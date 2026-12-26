// @vitest-environment jsdom
// 表のセルの中のクリック・画像・記法表示・IME（TB1、設計書 9.3.1 の 3〜6。実装計画 TB1 の自動テスト 5〜10・8a）。
// エディタはファイルモードかどうかを区別しない（開くかどうかは E7 の EditorHooks.onLinkActivate が決める）ので、
// ここでは表の中のリンクが表の外の同じリンクと同じ引数で onLinkActivate を呼ぶことを確かめる。
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EditorHooks, EditorLink } from "../../api";
import { noopEditorHooks } from "../../hooks";
import { buildStats, imeComposing, refreshDecorations, setSourceMode } from "../../livepreview";
import { parseToEnd, patchLayoutApis, tick } from "../../testing/jsdom";
import { d2State } from "../inline/testing";
import { ImageWidget, rememberImageHeight } from "../../widgets/image";
import { setImageSourceResolver } from "../../widgets/imageSource";
import type { ImageRequest } from "../../widgets/imageSource";
import { TableWidget } from "../../widgets/table";
import { widgets } from "./testHelpers";
import { readMarkdownImage } from "./image";

beforeAll(patchLayoutApis);

const B = String.fromCharCode(92);

const views: EditorView[] = [];
let restore: (() => void) | null = null;
let calls: { link: EditorLink; ctrlKey: boolean }[] = [];
let resolved: ImageRequest[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  restore?.();
  restore = null;
  calls = [];
  resolved = [];
  document.body.replaceChildren();
});

const hooks: EditorHooks = {
  ...noopEditorHooks,
  onLinkActivate: (_d, link, e) => calls.push({ link, ctrlKey: e.ctrlKey }),
};

function mount(doc: string, cursor = doc.length): EditorView {
  restore = setImageSourceResolver({
    resolve: (r) => {
      resolved.push(r);
      return Promise.resolve({ kind: "ok", url: `asset://${r.target}`, path: r.target });
    },
  });
  const view = new EditorView({ state: d2State(doc, cursor, hooks), parent: document.body });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  views.push(view);
  return view;
}

/** 押下。timeStamp を省くと、作った時刻の 1 秒後（変換の確定を起こした押下に見えないように。IM2） */
function press(el: Element, init: MouseEventInit = {}, timeStamp?: number): void {
  const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init });
  Object.defineProperty(ev, "timeStamp", { value: timeStamp ?? ev.timeStamp + 1000 });
  el.dispatchEvent(ev);
}

/** 表の部品の中の、文字が text の最も内側の要素 */
function inTable(view: EditorView, text: string): HTMLElement {
  const el = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-lp-table td *, .cm-lp-table th *")]
    .filter((e) => e.textContent === text)
    .at(-1);
  if (!el) throw new Error(`表の中に ${text} が無い`);
  return el;
}

/** 表の外の段落の、文字が text のリンクの最も内側の要素 */
function inParagraph(view: EditorView, text: string): HTMLElement {
  const el = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-line .cm-lp-link *")].filter((e) => e.textContent === text).at(-1);
  if (!el) throw new Error(`段落に ${text} が無い`);
  return el;
}

describe("リンクのクリック（カーソルが表の外）", () => {
  const doc = `前の行\n\n| a | b |\n| - | - |\n| 文字 [[ノート#見出し${B}|表示]] | [外](https://example.com) #タグ \`c\` |\n\n[[ノート#見出し|表示]] [外](https://example.com)\n\n後`;

  it("Ctrl の有無を問わず、表の外の同じリンクと同じ種類・リンク先・見出しで onLinkActivate を呼び、選択範囲は変えない", () => {
    const view = mount(doc);
    const sel = view.state.selection.main.head;
    press(inTable(view, "表示"));
    press(inTable(view, "外"), { ctrlKey: true });
    expect(view.state.selection.main.head).toBe(sel);
    const inside = calls.splice(0);
    press(inParagraph(view, "表示"));
    press(inParagraph(view, "外"), { ctrlKey: true });
    const outside = calls.splice(0);
    const shape = (c: { link: EditorLink; ctrlKey: boolean }) => [c.link.kind, c.link.target, c.link.heading, c.ctrlKey];
    expect(inside.map(shape)).toEqual(outside.map(shape));
    expect(inside.map(shape)).toEqual([
      ["wiki", "ノート", "見出し", false],
      ["external", "https://example.com", null, true],
    ]);
    // 位置は表の中の文書の位置
    const text = view.state.doc.toString();
    expect(view.state.doc.sliceString(inside[0].link.from, inside[0].link.to)).toBe(`[[ノート#見出し${B}|表示]]`);
    expect(inside[0].link.from).toBe(text.indexOf("[[ノート#見出し"));
  });

  it("表の前の行を編集した後も、正しい文書の位置のリンクを渡す", () => {
    const view = mount(doc);
    view.dispatch({ changes: { from: 0, insert: "追加した行\n" } });
    // 変更の後の解析は実時間の上限までしか進まず、重い PC では表まで届かないことがある（TF1）
    parseToEnd(view);
    press(inTable(view, "表示"));
    const link = calls[0].link;
    expect(view.state.doc.sliceString(link.from, link.to)).toBe(`[[ノート#見出し${B}|表示]]`);
  });

  it("Shift・Alt 付き・左以外のボタン・IME の変換中は呼ばない（Shift・Alt はそのセルの編集を始め、変換中はカーソルも動かさない）", async () => {
    const view = mount(doc);
    const cellEnd = view.state.doc.toString().indexOf(" | [外]");
    press(inTable(view, "表示"), { shiftKey: true });
    expect(view.state.selection.main.head).toBe(cellEnd);
    expect(view.contentDOM.querySelector(".cm-lp-cell-editing")).not.toBeNull();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    press(inTable(view, "表示"), { altKey: true });
    expect(view.state.selection.main.head).toBe(cellEnd);
    expect(view.contentDOM.querySelector(".cm-lp-table")).not.toBeNull();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    const end = view.state.doc.length;
    press(inTable(view, "表示"), { button: 1 });
    press(inTable(view, "表示"), { button: 2 });
    expect(view.state.selection.main.head).toBe(end);
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await tick();
    expect(view.state.field(imeComposing)).toBe(true);
    press(inTable(view, "表示"));
    expect(calls).toEqual([]);
    // 変換中の文字があった状態の押下は確定だけ（設計書 9.2。IM2）
    expect(view.state.selection.main.head).toBe(end);
  });

  it("リンク以外（文字・タグ・コード）のクリックはそのセルの編集を始める（表は部品のまま。TE1）", () => {
    const view = mount(doc);
    const text = view.state.doc.toString();
    const second = text.indexOf("[外]");
    const secondEnd = text.indexOf("`c`") + 3;
    press(inTable(view, "文字 "));
    expect(view.state.selection.main.head).toBe(text.indexOf(" | [外]"));
    view.dispatch({ selection: { anchor: text.length } });
    press(inTable(view, "#タグ"));
    expect(view.state.selection.main.head).toBe(secondEnd);
    view.dispatch({ selection: { anchor: text.length } });
    press(inTable(view, "c"));
    expect(view.state.selection.main.head).toBe(secondEnd);
    expect(view.state.selection.main.head).toBeGreaterThan(second);
    expect(view.contentDOM.querySelector(".cm-lp-table-src")).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("記法表示（カーソルが表の中）", () => {
  const doc = `| a | b |\n| - | - |\n| [[ノート${B}|表示]] | x ![[図.png]] y |\n\n後`;

  const linkEl = (view: EditorView): HTMLElement => {
    const el = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-line .cm-lp-link *")].at(-1);
    if (!el) throw new Error("リンクが無い");
    return el;
  };

  it("ただのクリックでは呼ばない（カーソルを置く）", () => {
    const view = mount(doc, doc.indexOf("x "));
    expect(view.contentDOM.querySelector(".cm-lp-table")).toBeNull();
    expect(linkEl(view).textContent).toBe("表示");
    expect(view.contentDOM.querySelector(".cm-line .cm-lp-mark")?.textContent).toBe("[[");
    press(linkEl(view));
    expect(calls).toEqual([]);
  });

  it("Ctrl ＋クリックで呼ぶ", () => {
    // jsdom では、ただのクリックで CodeMirror のマウスの選択が始まり、続くクリックが届かないので別の EditorView で試す
    const view = mount(doc, doc.indexOf("x "));
    press(linkEl(view), { ctrlKey: true });
    expect(calls.map((c) => [c.link.target, c.ctrlKey])).toEqual([["ノート", true]]);
  });

  it("画像は行の下に出し（block）、表の外へ出るとセルの中（cell）に戻る", () => {
    const view = mount(doc, doc.indexOf("x "));
    const blockImages = widgets(view.state).filter((w) => w.widget instanceof ImageWidget);
    expect(blockImages.map((w) => (w.widget as ImageWidget).display)).toEqual(["block"]);
    const rowEnd = doc.indexOf("\n", doc.indexOf("x "));
    expect(blockImages[0].from).toBe(rowEnd);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(widgets(view.state).some((w) => w.widget instanceof ImageWidget)).toBe(false);
    expect(view.contentDOM.querySelector(".cm-lp-table .cm-lp-image-cell")).not.toBeNull();
  });

  it("ソース表示では表の部品も画像も出ない", () => {
    const view = mount(doc);
    view.dispatch({ effects: setSourceMode.of(true) });
    expect(view.contentDOM.querySelector(".cm-lp-table, .cm-lp-image")).toBeNull();
  });
});

describe("セルの中の画像", () => {
  it("![[a.png]]・![](a.png)・大きさ付き（\\|）が画像の部品（cell）になり、外部画像は img を作らない", async () => {
    const doc = `| a | b | c |\n| - | - | - |\n| 前 ![[a.png]] 後 | ![](b.png) | ![[c.png${B}|100]] ![代替${B}|120](d.png) |\n| ![](https://example.com/x.png) | ![[ノート]] | z |\n\n後`;
    const view = mount(doc);
    await tick();
    const rows = [...view.contentDOM.querySelectorAll(".cm-lp-table tbody tr")];
    expect(rows[0].querySelectorAll("td").length).toBe(3);
    const imgs = [...view.contentDOM.querySelectorAll<HTMLImageElement>(".cm-lp-table .cm-lp-image-cell img")];
    expect(imgs.map((i) => i.getAttribute("src"))).toEqual(["asset://a.png", "asset://b.png", "asset://c.png", "asset://d.png"]);
    expect(imgs.map((i) => i.style.width)).toEqual(["", "", "100px", "120px"]);
    expect(imgs[3].alt).toBe("代替");
    expect(rows[0].querySelector("td")?.textContent).toBe("前  後");
    // 外部画像は読み込まず、プレースホルダー
    const ext = rows[1].querySelector("td");
    expect(ext?.querySelector("img")).toBeNull();
    expect(ext?.querySelector(".cm-lp-image-external")?.textContent).toContain("https://example.com/x.png");
    // 画像でない埋め込みは原文のまま
    expect(rows[1].querySelectorAll("td")[1].textContent).toBe("![[ノート]]");
    expect(resolved.map((r) => r.target)).toEqual(["a.png", "b.png", "c.png", "d.png"]);
  });

  it("バックスラッシュの無い ![[a.png|100]] は列が分かれて画像にならない", () => {
    const view = mount("| a | b |\n| - | - |\n| ![[a.png|100]] |\n\n後");
    expect([...view.contentDOM.querySelectorAll(".cm-lp-table td")].map((c) => c.textContent)).toEqual(["![[a.png", "100]]"]);
    expect(view.contentDOM.querySelector(".cm-lp-table .cm-lp-image")).toBeNull();
  });

  it("表の外の ![代替\\|100](a.png) も代替テキストは「代替」、幅 100", () => {
    const doc = `![代替${B}|100](a.png)`;
    const state = d2State(doc, doc.length);
    let node = null;
    for (let n = syntaxTree(state).topNode.firstChild?.firstChild ?? null; n; n = n.nextSibling) if (n.name === "Image") node = n;
    expect(node).not.toBeNull();
    if (!node) return;
    const ref = readMarkdownImage(node, state);
    expect([ref?.alt, ref?.width]).toEqual(["代替", 100]);
  });

  it("画像のクリックで画像のリンクの先頭へカーソルを移す（二重に動かない）", () => {
    const doc = "| a |\n| - |\n| 前 ![[a.png]] |\n\n後";
    const view = mount(doc);
    const img = view.contentDOM.querySelector(".cm-lp-table .cm-lp-image-cell");
    if (!img) throw new Error("画像が無い");
    let dispatches = 0;
    const original = view.dispatch.bind(view);
    view.dispatch = ((...args: Parameters<typeof view.dispatch>) => {
      dispatches++;
      original(...args);
    }) as typeof view.dispatch;
    press(img);
    expect(view.state.selection.main.head).toBe(doc.indexOf("![[a.png]]"));
    expect(dispatches).toBe(1);
    expect(calls).toEqual([]);
  });

  it("作り直しの世代が変わると画像を解決し直す", async () => {
    const view = mount("| a |\n| - |\n| ![[a.png]] |\n\n後");
    await tick();
    expect(resolved).toHaveLength(1);
    view.dispatch({ effects: refreshDecorations.of(null) });
    await tick();
    expect(resolved).toHaveLength(2);
  });
});

describe("高さの見積もり（画像）", () => {
  it("覚えた高さのある画像を含む行はその分だけ増え、分からない画像は 1 行", () => {
    const doc = "| a |\n| - |\n| ![[高い.png]] |\n| ![[未知.png]] |\n\n後";
    const view = mount(doc);
    const table = () => widgets(view.state).find((w) => w.widget instanceof TableWidget)?.widget as TableWidget;
    expect(table().estimatedHeight).toBe(3 * 31 + 16);
    rememberImageHeight({ kind: "wiki", target: "高い.png", source: "a.md", alt: "高い.png", width: null, height: null, external: false }, 200);
    view.dispatch({ effects: refreshDecorations.of(null) });
    expect(table().estimatedHeight).toBe(31 + (200 + 8) + 31 + 16);
  });
});

describe("IME（9.2）", () => {
  it("画像を含む表の中で変換を始めてカーソルを動かしても、ブロック装飾を計算し直さない", async () => {
    const doc = "| a |\n| - |\n| x ![[a.png]] |\n\n本文";
    const view = mount(doc, doc.indexOf("x "));
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await tick();
    const before = buildStats.blockDecorate;
    view.dispatch({ changes: { from: doc.indexOf("x ") + 1, insert: "にほん" }, userEvent: "input.type.compose" });
    // 変換の終了の作り直しが文末までの構文木を使えるように、解析を進めておく（TF1。transaction は送らない）
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    await tick();
    expect(buildStats.blockDecorate).toBe(before);
    view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await tick();
    expect(view.state.field(imeComposing)).toBe(false);
    expect(buildStats.blockDecorate).toBeGreaterThan(before);
    expect(view.contentDOM.querySelector(".cm-lp-table .cm-lp-image-cell")).not.toBeNull();
  });

  it("表から離れた定義を変換中に変えても呼び直さず、文書の変更の無い変換の終了で表示が揃う", async () => {
    const doc = "| a |\n| - |\n| [表示][id] |\n\n本文\n\n[id]: ある.md\n\n後";
    const view = mount(doc);
    view.dispatch({ selection: { anchor: doc.indexOf("ある.md") } });
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await tick();
    const before = buildStats.blockDecorate;
    const at = view.state.doc.toString().indexOf("ある.md");
    view.dispatch({ changes: { from: at, to: at + 2, insert: "ない" }, userEvent: "input.type.compose" });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({});
    expect(buildStats.blockDecorate).toBe(before);
    const table = () => widgets(view.state).find((w) => w.widget instanceof TableWidget)?.widget as TableWidget;
    expect(table().model.refs).toEqual([{ key: "id", dest: "ある.md" }]);
    // 文書の変更を伴わない終了（imeWatcher が setComposing(false) だけを出す）
    view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await tick();
    expect(view.state.field(imeComposing)).toBe(false);
    expect(table().model.refs).toEqual([{ key: "id", dest: "ない.md" }]);
  });
});

describe("参照の定義の変化の後のクリック（自動テスト 8a）", () => {
  const doc = "| a |\n| - |\n| [表示][id] |\n\n[表示][id]\n\n[id]: ある.md\n\n後";

  function replaceDef(view: EditorView, text: string): void {
    const s = view.state.doc.toString();
    const from = s.indexOf("[id]:");
    if (from >= 0) view.dispatch({ changes: { from, to: s.indexOf("\n", from), insert: text } });
    else view.dispatch({ changes: { from: s.length - 1, insert: `${text}\n\n` } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({});
  }

  /** 表の中と表の外の段落の「表示」を押したときに渡るリンク（リンクでなければ null） */
  function clickBoth(view: EditorView): [EditorLink | null, EditorLink | null] {
    const result: (EditorLink | null)[] = [];
    for (const sel of [".cm-lp-table td *", ".cm-line .cm-lp-link *"]) {
      const el = [...view.contentDOM.querySelectorAll<HTMLElement>(sel)].filter((e) => e.textContent === "表示").at(-1);
      calls = [];
      if (el) press(el);
      result.push(calls[0]?.link ?? null);
    }
    calls = [];
    return [result[0], result[1]];
  }

  it("定義を変える・消す・足すたびに、表の中のクリックで渡るリンクが表の外と同じ種類・リンク先", () => {
    const view = mount(doc);
    const shape = (l: EditorLink | null) => (l ? [l.kind, l.target] : null);
    for (const [def, expected] of [
      [null, ["markdown", "ある.md"]],
      ["[id]: ない.md", ["markdown", "ない.md"]],
      ["", null],
      ["[id]: https://example.com", ["external", "https://example.com"]],
    ] as const) {
      if (def !== null) replaceDef(view, def);
      const [inside, outside] = clickBoth(view);
      expect(shape(inside)).toEqual(expected);
      expect(shape(outside)).toEqual(expected);
      if (inside) expect(view.state.doc.sliceString(inside.from, inside.to)).toBe("[表示][id]");
    }
  });

  it("IME の変換で定義を変えると、文書の変更の無い終了の直後に、表の中の表示とクリックが表の外と揃う", async () => {
    // 存在の状態を区別する（ある.md だけが存在する）
    const statusHooks: EditorHooks = { ...hooks, linkStatus: (_d, link) => (link.target === "ある.md" ? "exists" : "missing") };
    restore = setImageSourceResolver({ resolve: () => Promise.resolve({ kind: "error", message: "なし" }) });
    const view = new EditorView({ state: d2State(doc, doc.length, statusHooks), parent: document.body });
    views.push(view);
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    const linkIn = (sel: string) => [...view.contentDOM.querySelectorAll<HTMLElement>(`${sel} .cm-lp-link`)].find((e) => e.textContent === "表示");
    const classes = () => ({ inside: linkIn(".cm-lp-table td")?.className, outside: linkIn(".cm-line")?.className });
    expect(classes().inside).toContain("cm-lp-link-exists");
    expect(classes().outside).toBe(classes().inside);

    // 定義の行（表の外）で変換を始め、変換中に定義のリンク先を変える
    view.dispatch({ selection: { anchor: doc.indexOf("ある.md") } });
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await tick();
    const at = view.state.doc.toString().indexOf("ある.md");
    view.dispatch({ changes: { from: at, to: at + 2, insert: "ない" }, userEvent: "input.type.compose" });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    // 変換の終了（文書の変更は無い）。ほかの transaction は送らない
    view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await tick();
    expect(view.contentDOM.querySelector(".cm-lp-table")).not.toBeNull();
    expect(classes().inside).toContain("cm-lp-link-missing");
    expect(classes().outside).toBe(classes().inside);

    // そのまま表の中のリンクを押すと、新しいリンク先と表の中のリンクの位置を渡す
    const el = linkIn(".cm-lp-table td")?.querySelector<HTMLElement>("[data-pos]") ?? linkIn(".cm-lp-table td");
    if (!el) throw new Error("表の中のリンクが無い");
    press(el);
    expect(calls.map((c) => [c.link.kind, c.link.target])).toEqual([["markdown", "ない.md"]]);
    const link = calls[0].link;
    expect([link.from, link.to]).toEqual([doc.indexOf("[表示][id]"), doc.indexOf("[表示][id]") + "[表示][id]".length]);
  });
});

describe("解析が届いていない位置の表", () => {
  it("定義が変わっても、解析が届くまで表の部品を消さず、届いたら作り直す", () => {
    const doc = `[id]: a.md\n\n${"text *abc* text **def** ".repeat(45000)}\n\n| a |\n| - |\n| [表示][id] |\n`;
    const state = d2State(doc, 0, hooks);
    const tableOf = (s: typeof state) => widgets(s).find((w) => w.widget instanceof TableWidget)?.widget as TableWidget | undefined;
    expect(tableOf(state)?.model.refs).toEqual([{ key: "id", dest: "a.md" }]);
    const next = state.update({ changes: [{ from: 6, to: 7, insert: "b" }, { from: 15, insert: "more" }] }).state;
    // 解析が文末に届いていない状態を作れたことを確かめる（届いていれば、このテストの前提が崩れている）
    expect(syntaxTree(next).length).toBeLessThan(next.doc.length);
    expect(tableOf(next)).toBeDefined();
    ensureSyntaxTree(next, next.doc.length, 10000);
    const settled = next.update({}).state;
    expect(tableOf(settled)?.model.refs).toEqual([{ key: "id", dest: "b.md" }]);
  }, 60000);
});
