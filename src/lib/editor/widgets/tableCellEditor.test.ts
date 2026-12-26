// @vitest-environment jsdom
// 表のセルの中の編集（TE1、設計書 9.3.2）。セルのエディタの開始・書き戻し・位置の写像・updateDOM でエディタが残ること・
// キー・文字の扱い（`\|`・改行）・無いセル・行と列の操作・元に戻す・IME・補完・メニュー。
// TE1 の前は、セルを押すと表全体が記法表示に切り替わり、セルのエディタは無かった（下の試験はどれも落ちる）。
import { undoDepth } from "@codemirror/commands";
import { completionStatus, currentCompletions } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { MenuItemEntry } from "../../contextMenu/menuStore.svelte";
import type { EditorHooks } from "../api";
import { editorMenuContext } from "../contextMenu";
import { d2State } from "../decorators/inline/testing";
import { editorDecorations } from "../decorations";
import { noopEditorHooks } from "../hooks";
import { createEditorState } from "../setup";
import { wikiLinkCompletion } from "../links/completion";
import { imeComposing, setComposing, setSourceMode } from "../livepreview";
import { parseToEnd, patchLayoutApis, tick } from "../testing/jsdom";
import { activeCellView, cellEditing, cellEditorPlugin, cellIndexAfterOp, cleanCellText, sanitizeCellText, textDiff } from "./tableCellEditor";

beforeAll(patchLayoutApis);

const B = String.fromCharCode(92);
const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
});

function mount(doc: string, hooks: EditorHooks = noopEditorHooks): EditorView {
  const state = d2State(doc, doc.length, hooks);
  const view = new EditorView({ state, parent: document.body });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  views.push(view);
  return view;
}

/** 表の部品のセル（行 row（0 が見出し）・列 col） */
function td(view: EditorView, row: number, col: number): HTMLElement {
  const el = view.contentDOM.querySelector<HTMLElement>(`.cm-lp-table [data-row="${row}"][data-col="${col}"]`);
  if (!el) throw new Error(`セル ${row},${col} が無い`);
  return el;
}

function press(el: Element, init: MouseEventInit = {}): void {
  const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ...init });
  Object.defineProperty(ev, "timeStamp", { value: ev.timeStamp + 1000 });
  el.dispatchEvent(ev);
}

/** セルの編集を始め、セルのエディタを返す */
async function edit(view: EditorView, row: number, col: number): Promise<EditorView> {
  press(td(view, row, col));
  await tick();
  const cell = activeCellView(view);
  if (!cell) throw new Error("セルのエディタが無い");
  return cell;
}

/** セルのエディタで打つ（カーソルの位置に入れる） */
function type(cell: EditorView, text: string, userEvent = "input.type"): void {
  const sel = cell.state.selection.main;
  cell.dispatch({ changes: { from: sel.from, to: sel.to, insert: text }, selection: { anchor: sel.from + text.length }, userEvent });
}

function key(cell: EditorView, k: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  cell.contentDOM.dispatchEvent(e);
  return e;
}

const doc = "前の行\n\n| 名前 | 値 |\n| :-- | --: |\n| りんご | 120 |\n| みかん  |  80 |\n\n後の行";

describe("セルの編集を始める（9.3.2 の 1・2・5）", () => {
  it("セルを押すと、そのセルだけがセルのエディタ（記法のまま）になり、表は部品のまま", async () => {
    const view = mount(`| a | b |\n| - | - |\n| **太** [[ノート${B}|表示]] | x |\n\n後`);
    const cell = await edit(view, 1, 0);
    expect(cell.state.doc.toString()).toBe(`**太** [[ノート${B}|表示]]`);
    expect(view.contentDOM.querySelector(".cm-lp-table")).not.toBeNull();
    expect(view.contentDOM.querySelectorAll(".cm-lp-table-src")).toHaveLength(0);
    expect(td(view, 1, 0).classList.contains("cm-lp-cell-editing")).toBe(true);
    expect(td(view, 1, 0).contains(cell.dom)).toBe(true);
    // ほかのセルは整形表示のまま
    expect(td(view, 1, 1).textContent).toBe("x");
    // 本体の選択範囲はセルの範囲の中
    const v = view.state.field(cellEditing);
    expect(v).toMatchObject({ row: 1, col: 0, missing: false });
    expect(view.state.selection.main.head).toBe(v?.to);
  });

  it("空のセルも 1 列として数え、後ろのセルは正しい列に出る（TE1 の前は左に詰まった）", () => {
    const view = mount("| a | b | c |\n| - | - | - |\n| x |  | z |\n\n後");
    expect([td(view, 1, 0), td(view, 1, 1), td(view, 1, 2)].map((c) => c.textContent)).toEqual(["x", "", "z"]);
  });

  it("本文を押す（本体の選択範囲がセルの外へ動く）と編集が終わり、セルは整形表示に戻る", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    type(cell, "**");
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(view.state.field(cellEditing)).toBeNull();
    expect(activeCellView(view)).toBeNull();
    expect(td(view, 1, 0).classList.contains("cm-lp-cell-editing")).toBe(false);
    expect(td(view, 1, 0).textContent).toBe("りんご**");
  });

  it("ソース表示に切り替えると編集が終わる", async () => {
    const view = mount(doc);
    await edit(view, 1, 1);
    view.dispatch({ effects: setSourceMode.of(true) });
    expect(view.state.field(cellEditing)).toBeNull();
  });

  it("読み取り専用では編集を始めず、TE1 の前と同じくセルの先頭へカーソルを移す（表は記法表示になる）", () => {
    const state = createEditorState({ docId: "d1", path: "a.md", text: doc, readOnly: true, decorations: editorDecorations() });
    ensureSyntaxTree(state, doc.length, 5000);
    const view = new EditorView({ state, parent: document.body });
    views.push(view);
    press(td(view, 1, 0));
    expect(view.state.field(cellEditing)).toBeNull();
    expect(view.state.selection.main.head).toBe(doc.indexOf("りんご"));
  });
});

describe("書き戻し（9.3.2 の 1）：本体の文書のそのセルの範囲だけを書き換える", () => {
  it("入力ごとに、そのセルの範囲だけが変わる（列の幅のそろえ直しもしない）", async () => {
    const view = mount(doc);
    const cell = await edit(view, 2, 0);
    expect(cell.state.doc.toString()).toBe("みかん");
    type(cell, "とバナナ");
    const expected = doc.replace("| みかん  |", "| みかんとバナナ  |");
    expect(view.state.doc.toString()).toBe(expected);
    cell.dispatch({ changes: { from: 0, to: 3 }, userEvent: "delete.backward" });
    expect(view.state.doc.toString()).toBe(doc.replace("| みかん  |", "| とバナナ  |"));
    // 本体の選択範囲はセルのエディタのカーソルを写したもの
    const v = view.state.field(cellEditing);
    expect(v && view.state.selection.main.head - v.from).toBe(cell.state.selection.main.head);
  });

  it("updateDOM：書き戻しで部品が作り直されても、セルのエディタの要素は同じまま DOM に残り、ほかのセルは新しい中身になる", async () => {
    const view = mount(doc);
    const table = view.contentDOM.querySelector(".cm-lp-table");
    const cell = await edit(view, 1, 1);
    const dom = cell.dom;
    type(cell, "0");
    parseToEnd(view);
    expect(view.contentDOM.querySelector(".cm-lp-table")).toBe(table);
    expect(activeCellView(view)).toBe(cell);
    expect(dom.isConnected).toBe(true);
    expect(td(view, 1, 1).contains(dom)).toBe(true);
    // 本体から別のセルを書き換えても（検索の置換など）、セルのエディタは残り、そのセルの表示は新しくなる
    const at = view.state.doc.toString().indexOf("みかん");
    view.dispatch({ changes: { from: at, to: at + 3, insert: "ぶどう" }, selection: view.state.selection });
    parseToEnd(view);
    expect(dom.isConnected).toBe(true);
    expect(activeCellView(view)).toBe(cell);
    expect(td(view, 2, 0).textContent).toBe("ぶどう");
  });

  it("位置の写像：表の前の編集でも同じセルのまま。本体からそのセルを変えるとセルのエディタへ写す", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    view.dispatch({ changes: { from: 0, insert: "追加\n" }, selection: { anchor: view.state.selection.main.anchor + 3 } });
    parseToEnd(view);
    const v = view.state.field(cellEditing);
    expect(v && view.state.sliceDoc(v.from, v.to)).toBe("りんご");
    expect(activeCellView(view)).toBe(cell);
    // 外部からの変更（元に戻す・置換・外部の変更の取り込みと同じ経路）
    const at = view.state.doc.toString().indexOf("りんご");
    view.dispatch({ changes: { from: at + 3, insert: "飴" }, selection: { anchor: at + 4 } });
    expect(cell.state.doc.toString()).toBe("りんご飴");
    // セルが無くなると編集を終える
    const row = view.state.doc.toString().indexOf("| りんご飴");
    const line = view.state.doc.lineAt(row);
    view.dispatch({ changes: { from: line.from, to: line.to + 1 } });
    expect(view.state.field(cellEditing)).toBeNull();
  });
});

describe("文字の扱い（9.3.2 の 8）", () => {
  it("| を打つと \\| にする（エスケープ済みの \\| はそのまま）", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    type(cell, "|");
    expect(cell.state.doc.toString()).toBe(`りんご${B}|`);
    type(cell, `${B}|`);
    expect(cell.state.doc.toString()).toBe(`りんご${B}|${B}|`);
    expect(view.state.doc.toString()).toContain(`| りんご${B}|${B}| | 120 |`);
    // 表の形は崩れない（列は 2 つのまま）
    parseToEnd(view);
    expect(view.contentDOM.querySelectorAll('.cm-lp-table [data-row="1"]')).toHaveLength(2);
  });

  it("改行を含む貼り付けは改行を空白にする", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    cell.dispatch({ changes: { from: cell.state.doc.length, insert: "a\nb\r\nc" }, userEvent: "input.paste" });
    expect(cell.state.doc.toString()).toBe("りんごa b c");
    expect(view.state.doc.lines).toBe(mount(doc).state.doc.lines);
  });

  it("\\| の \\ だけを消すと | も消す（区切りが増えない）", async () => {
    const view = mount(`| a | b |\n| - | - |\n| x${B}|y | z |\n`);
    const cell = await edit(view, 1, 0);
    expect(cell.state.doc.toString()).toBe(`x${B}|y`);
    cell.dispatch({ changes: { from: 1, to: 2 }, userEvent: "delete.backward" });
    expect(cell.state.doc.toString()).toBe("xy");
    expect(view.state.doc.toString()).toBe("| a | b |\n| - | - |\n| xy | z |\n");
  });

  it("cleanCellText・cellIndexAfterOp（純粋関数）", () => {
    expect(cleanCellText("a|b", "ab")).toBe(`a${B}|b`);
    expect(cleanCellText("a\nb", "a")).toBe("a b");
    expect(cleanCellText("ab", "ab")).toBe("ab");
    const at = { op: "deleteCol" as const, table: 0, row: 1, col: 1 };
    expect(cellIndexAfterOp({ row: 2, col: 1 }, at)).toBeNull();
    expect(cellIndexAfterOp({ row: 2, col: 2 }, at)).toEqual({ row: 2, col: 1 });
    expect(cellIndexAfterOp({ row: 2, col: 1 }, { ...at, op: "colLeft" })).toEqual({ row: 2, col: 2 });
    expect(cellIndexAfterOp({ row: 2, col: 1 }, { ...at, op: "colRight" })).toEqual({ row: 2, col: 1 });
    expect(cellIndexAfterOp({ row: 1, col: 0 }, { ...at, op: "rowAbove" })).toEqual({ row: 2, col: 0 });
    expect(cellIndexAfterOp({ row: 1, col: 0 }, { ...at, op: "rowBelow" })).toEqual({ row: 1, col: 0 });
    expect(cellIndexAfterOp({ row: 1, col: 0 }, { ...at, op: "deleteRow" })).toBeNull();
    expect(cellIndexAfterOp({ row: 3, col: 0 }, { ...at, op: "deleteRow" })).toEqual({ row: 2, col: 0 });
  });

  it("sanitizeCellText・textDiff（純粋関数）", () => {
    // 入った | にだけ \ を足し、\| の前に \ を打って偶数個になった | にも足す
    expect(sanitizeCellText("a|b", [{ from: 1, to: 2 }])).toEqual([{ from: 1, insert: B }]);
    expect(sanitizeCellText(`${B}${B}|`, [{ from: 0, to: 1 }])).toEqual([{ from: 2, insert: B }]);
    expect(sanitizeCellText(`a${B}|`, [])).toEqual([]);
    expect(sanitizeCellText("a|", [])).toEqual([{ from: 1, to: 2 }]);
    expect(sanitizeCellText("a\nb", [{ from: 0, to: 3 }])).toEqual([{ from: 1, to: 2, insert: " " }]);
    expect(textDiff("abcd", "abXd")).toEqual({ from: 2, to: 3, insert: "X" });
    expect(textDiff("same", "same")).toBeNull();
  });
});

describe("キー（9.3.2 の 4）", () => {
  it("Tab・Shift+Tab で次・前のセル（行をまたぐ）。表の端では何もしない", async () => {
    const view = mount(doc);
    let cell = await edit(view, 0, 1);
    key(cell, "Tab");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 0 });
    cell = activeCellView(view) as EditorView;
    expect(cell.state.doc.toString()).toBe("りんご");
    key(cell, "Tab", { shiftKey: true });
    expect(view.state.field(cellEditing)).toMatchObject({ row: 0, col: 1 });
    cell = activeCellView(view) as EditorView;
    key(cell, "Tab", { shiftKey: true });
    key(activeCellView(view) as EditorView, "Tab", { shiftKey: true });
    expect(view.state.field(cellEditing)).toMatchObject({ row: 0, col: 0 });
  });

  it("Enter は下の行の同じ列。最後の行では表の直後（次の行の先頭）へ戻る。改行は入れない", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 1);
    key(cell, "Enter");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 2, col: 1 });
    key(activeCellView(view) as EditorView, "Enter");
    expect(view.state.field(cellEditing)).toBeNull();
    const text = view.state.doc.toString();
    expect(text).toBe(doc);
    expect(view.state.selection.main.head).toBe(text.indexOf("\n\n後の行") + 1);
    // 表の直後は表のブロックの外なので、表は部品のまま
    expect(view.contentDOM.querySelector(".cm-lp-table")).not.toBeNull();
  });

  it("Esc は表の直後へ。← → はセルの端で隣のセルへ、表の端で表の外へ", async () => {
    const view = mount(doc);
    let cell = await edit(view, 1, 0);
    cell.dispatch({ selection: { anchor: cell.state.doc.length } });
    key(cell, "ArrowRight");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 1 });
    cell = activeCellView(view) as EditorView;
    expect(cell.state.selection.main.head).toBe(0);
    key(cell, "ArrowLeft");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 0 });
    cell = activeCellView(view) as EditorView;
    expect(cell.state.selection.main.head).toBe(cell.state.doc.length);
    key(cell, "Escape");
    expect(view.state.field(cellEditing)).toBeNull();
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("");
    // 見出しの最初のセルの先頭で ← は表の直前（前の行の末尾）へ
    cell = await edit(view, 0, 0);
    cell.dispatch({ selection: { anchor: 0 } });
    key(cell, "ArrowLeft");
    expect(view.state.field(cellEditing)).toBeNull();
    expect(view.state.selection.main.head).toBe(doc.indexOf("\n\n|") + 1);
  });

  it("↑ ↓ は上下の行の同じ列。見出しから ↑ で表の直前、最後の行から ↓ で表の直後", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 1);
    key(cell, "ArrowUp");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 0, col: 1 });
    key(activeCellView(view) as EditorView, "ArrowUp");
    expect(view.state.field(cellEditing)).toBeNull();
    await edit(view, 2, 0);
    key(activeCellView(view) as EditorView, "ArrowDown");
    expect(view.state.field(cellEditing)).toBeNull();
  });

  it("本体の → で表の前の行の末尾から見出しの最初のセルへ、← で表の次の行の先頭から最後のセルへ入る", () => {
    const view = mount(doc);
    view.dispatch({ selection: { anchor: doc.indexOf("\n\n|") + 1 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(view.state.field(cellEditing)).toMatchObject({ row: 0, col: 0 });
    expect(view.contentDOM.querySelector(".cm-lp-table-src")).toBeNull();
    view.dispatch({ selection: { anchor: doc.indexOf("\n\n後の行") + 1 } });
    expect(view.state.field(cellEditing)).toBeNull();
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    expect(view.state.field(cellEditing)).toMatchObject({ row: 2, col: 1 });
  });

  it("本体の ↓ で表のすぐ上の行から見出しへ、↑ で表のすぐ下の行から最後の行へ入る。表に接していない行からは入らない", () => {
    // 本物の WebView2 では、CodeMirror の moveVertically は置き換えの部品（表）を飛び越して表の後ろの行へ行くので、
    // 動いた先ではなく、すぐ下・上の行が表かで決める（TE1 の CDP の確かめの 10 で見つけた）
    const down = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
    const view = mount(doc);
    view.dispatch({ selection: { anchor: 0 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    expect(view.state.field(cellEditing)).toBeNull();
    view.dispatch({ selection: { anchor: doc.indexOf("\n\n|") + 1 } });
    view.contentDOM.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(view.state.field(cellEditing)).toMatchObject({ row: 0 });
    view.dispatch({ selection: { anchor: doc.indexOf("\n\n後の行") + 1 } });
    expect(view.state.field(cellEditing)).toBeNull();
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    expect(view.state.field(cellEditing)).toMatchObject({ row: 2 });
    expect(view.contentDOM.querySelector(".cm-lp-table-src")).toBeNull();
  });
});

describe("元に戻す（9.3.2 の 7）：本体の履歴を 1 つにする", () => {
  it("セルでの入力は本体の履歴に入り、セルの Ctrl+Z・Ctrl+Y で戻す・やり直す（セルのエディタも追従する）", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    const before = undoDepth(view.state);
    type(cell, "x");
    type(cell, "y");
    expect(undoDepth(view.state)).toBe(before + 1);
    key(cell, "z", { ctrlKey: true });
    expect(view.state.doc.toString()).toBe(doc);
    expect(activeCellView(view)?.state.doc.toString()).toBe("りんご");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 0 });
    key(activeCellView(view) as EditorView, "y", { ctrlKey: true });
    expect(view.state.doc.toString()).toContain("| りんごxy |");
    expect(activeCellView(view)?.state.doc.toString()).toBe("りんごxy");
  });
});

describe("見出しより列の少ない行の無いセル（9.3.2 の 9）", () => {
  it("無いセルに打つと、| を補ってセルを作る。何も入れずに離れれば文書は変えない", async () => {
    const d = "| h1 | h2 | h3 |\n| - | - | - |\n| a\n\n後";
    const view = mount(d);
    let cell = await edit(view, 1, 2);
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 2, missing: true });
    key(cell, "Escape");
    expect(view.state.doc.toString()).toBe(d);
    cell = await edit(view, 1, 2);
    type(cell, "x");
    expect(view.state.doc.toString()).toBe("| h1 | h2 | h3 |\n| - | - | - |\n| a |  | x |\n\n後");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 2, missing: false });
    type(cell, "y");
    expect(view.state.doc.toString()).toBe("| h1 | h2 | h3 |\n| - | - | - |\n| a |  | xy |\n\n後");
  });

  it("無いセルに作ったセルを Ctrl+Z で戻しても、同じ無いセルの編集を続け、Ctrl+Y・入力も続けられる", async () => {
    const d = "| h1 | h2 | h3 |\n| - | - | - |\n| a\n\n後";
    const view = mount(d);
    const cell = await edit(view, 1, 2);
    type(cell, "x");
    key(cell, "z", { ctrlKey: true });
    expect(view.state.doc.toString()).toBe(d);
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 2, missing: true });
    const again = activeCellView(view) as EditorView;
    expect(again.state.doc.toString()).toBe("");
    key(again, "y", { ctrlKey: true });
    expect(view.state.doc.toString()).toBe("| h1 | h2 | h3 |\n| - | - | - |\n| a |  | x |\n\n後");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 2, missing: false });
    const last = activeCellView(view) as EditorView;
    last.dispatch({ selection: { anchor: last.state.doc.length } });
    type(last, "y");
    expect(view.state.doc.toString()).toBe("| h1 | h2 | h3 |\n| - | - | - |\n| a |  | xy |\n\n後");
  });
});

describe("IME（9.3.2 の 6）", () => {
  it("変換中は本体へ書き戻さず、セルも移らない。変換の終了でまとめて書き戻す", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    cell.dispatch({ effects: setComposing.of(true) });
    cell.dispatch({ changes: { from: 3, insert: "あ" }, selection: { anchor: 4 }, userEvent: "input.type.compose" });
    cell.dispatch({ changes: { from: 3, to: 4, insert: "亜|" }, selection: { anchor: 5 }, userEvent: "input.type.compose" });
    expect(view.state.doc.toString()).toBe(doc);
    // 変換中のキー（keyCode 229・isComposing）ではセルを移らない
    key(cell, "Tab", { isComposing: true, keyCode: 229 });
    key(cell, "Enter", { isComposing: true });
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 0 });
    cell.dispatch({ effects: setComposing.of(false) });
    expect(cell.state.field(imeComposing)).toBe(false);
    // 変換で入った | も \| にする
    expect(view.state.doc.toString()).toContain(`| りんご亜${B}| |`);
    // 本体は変換中にならない
    expect(view.state.field(imeComposing)).toBe(false);
  });

  it("変換中に本体のほかの所が変わっても、変換中の文字は消えず、変換の終了で書き戻す", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    cell.dispatch({ effects: setComposing.of(true) });
    cell.dispatch({ changes: { from: 3, insert: "会議" }, selection: { anchor: 5 }, userEvent: "input.type.compose" });
    // リンクの書き換えなど、本体の別の所への変更
    view.dispatch({ changes: { from: 0, insert: "追加" } });
    expect(cell.state.doc.toString()).toBe("りんご会議");
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 0 });
    cell.dispatch({ effects: setComposing.of(false) });
    expect(view.state.doc.toString()).toBe("追加" + doc.replace("| りんご |", "| りんご会議 |"));
  });

  it("変換中に本体でそのセルが変わり、変換を取り消したら、本体の文字を写す（ほかからの変更を戻さない）", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    cell.dispatch({ effects: setComposing.of(true) });
    cell.dispatch({ changes: { from: 3, insert: "か" }, selection: { anchor: 4 }, userEvent: "input.type.compose" });
    const at = doc.indexOf("りんご");
    view.dispatch({ changes: { from: at, to: at + 3, insert: "林檎" } });
    cell.dispatch({ changes: { from: 3, to: 4, insert: "" }, selection: { anchor: 3 }, userEvent: "input.type.compose" });
    cell.dispatch({ effects: setComposing.of(false) });
    expect(view.state.doc.toString()).toBe(doc.replace("りんご", "林檎"));
    expect(cell.state.doc.toString()).toBe("林檎");
  });

  it("変換を確定した直後（終わりの処理の前）に本文を押して閉じても、確定した文字を書き戻す", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    cell.dispatch({ effects: setComposing.of(true) });
    cell.dispatch({ changes: { from: 3, insert: "会議" }, selection: { anchor: 5 }, userEvent: "input.type.compose" });
    view.dispatch({ selection: { anchor: 0 }, userEvent: "select.pointer" });
    expect(view.state.field(cellEditing)).toBeNull();
    await tick();
    expect(view.state.doc.toString()).toBe(doc.replace("| りんご |", "| りんご会議 |"));
    expect(activeCellView(view)).toBeNull();
  });

  it("変換を確定した直後に別のセルを押しても、前のセルの確定した文字を書き戻す", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    cell.dispatch({ effects: setComposing.of(true) });
    cell.dispatch({ changes: { from: 3, insert: "|" }, selection: { anchor: 4 }, userEvent: "input.type.compose" });
    // 本物では compositionend の後の押下（変換中の押下は IME の守りが止める）。ここでは押下の受け手を直接呼ぶ
    const wrap = view.contentDOM.querySelector<HTMLElement>(".cm-lp-table");
    expect(wrap && view.plugin(cellEditorPlugin)?.press(wrap, 2, 1, 0, 0)).toBe(true);
    await tick();
    // 変換で入った | も \| にする
    expect(view.state.doc.toString()).toBe(doc.replace("| りんご |", `| りんご${B}| |`));
    expect(view.state.field(cellEditing)).toMatchObject({ row: 2, col: 1 });
  });
});

describe("行・列の操作と表を記法で編集（9.3.2 の 10・11）", () => {
  function menuItems(view: EditorView, target: Element): MenuItemEntry[] {
    for (const f of view.state.facet(editorMenuContext)) {
      const ctx = f(view, target);
      if (ctx) return (ctx.items ?? []).filter((e): e is MenuItemEntry => e.kind === "item");
    }
    return [];
  }

  it("表の部品の上では表の項目を足す。見出しでは上に行を挿入・行を削除は無効", () => {
    const view = mount(doc);
    const head = menuItems(view, td(view, 0, 0));
    expect(head.map((i) => [i.label, i.disabled])).toEqual([
      ["表を記法で編集", false],
      ["上に行を挿入", true],
      ["下に行を挿入", false],
      ["左に列を挿入", false],
      ["右に列を挿入", false],
      ["行を削除", true],
      ["列を削除", false],
    ]);
    // 表の外では足さない
    expect(menuItems(view, view.contentDOM.querySelector(".cm-line") as Element)).toEqual([]);
  });

  it("下に行を挿入・列を削除は 1 つの変更で、1 回の元に戻すで戻る", async () => {
    const view = mount(doc);
    const before = undoDepth(view.state);
    menuItems(view, td(view, 1, 0)).find((i) => i.label === "下に行を挿入")?.run(0);
    expect(view.state.doc.toString()).toBe(doc.replace("| りんご | 120 |\n", "| りんご | 120 |\n|   |   |\n"));
    expect(undoDepth(view.state)).toBe(before + 1);
    parseToEnd(view);
    menuItems(view, td(view, 0, 1)).find((i) => i.label === "列を削除")?.run(0);
    expect(view.state.doc.toString()).toBe("前の行\n\n| 名前 |\n| :-- |\n| りんご |\n|   |\n| みかん  |\n\n後の行");
  });

  it("編集中のセルの行の上に行を入れても、同じセルの編集を続ける（番号を付け直す）", async () => {
    const view = mount(doc);
    const cell = await edit(view, 2, 0);
    menuItems(view, td(view, 1, 0)).find((i) => i.label === "上に行を挿入")?.run(0);
    parseToEnd(view);
    await tick();
    expect(view.state.field(cellEditing)).toMatchObject({ row: 3, col: 0 });
    expect(activeCellView(view)).toBe(cell);
    expect(td(view, 3, 0).contains(cell.dom)).toBe(true);
    // 入れた行（2 行目）は空、元の 1 行目は 2 行目に
    expect(td(view, 1, 0).textContent).toBe("");
    expect(td(view, 2, 0).textContent).toBe("りんご");
  });

  const small = "| a | b |\n| - | - |\n| x | y |\n\n後";
  const run = (view: EditorView, row: number, col: number, label: string): void => {
    const item = menuItems(view, td(view, row, col)).find((i) => i.label === label);
    if (!item) throw new Error(label);
    item.run(0);
    parseToEnd(view);
  };

  it("編集中のセルの列を消すと編集を終える。隣の列を消せば、残るセルの編集を続ける", async () => {
    let view = mount(small);
    await edit(view, 1, 0);
    run(view, 1, 0, "列を削除");
    await tick();
    expect(view.state.doc.toString()).toBe("| b |\n| - |\n| y |\n\n後");
    expect(view.state.field(cellEditing)).toBeNull();
    expect(activeCellView(view)).toBeNull();
    view.destroy();
    view = mount(small);
    const cell = await edit(view, 1, 1);
    run(view, 1, 0, "列を削除");
    await tick();
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 0 });
    expect(activeCellView(view)).toBe(cell);
    expect(cell.state.doc.toString()).toBe("y");
    cell.dispatch({ selection: { anchor: 1 } });
    type(cell, "!");
    expect(view.state.doc.toString()).toBe("| b |\n| - |\n| y! |\n\n後");
  });

  it.each([small, "|a|b|\n|-|-|\n|x|y|\n\n後"])("編集中のセルの左に列を入れても、同じセルの編集を続ける：%j", async (d) => {
    const view = mount(d);
    const cell = await edit(view, 1, 0);
    run(view, 1, 0, "左に列を挿入");
    await tick();
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 1 });
    expect(activeCellView(view)).toBe(cell);
    expect(cell.state.doc.toString()).toBe("x");
    cell.dispatch({ selection: { anchor: 1 } });
    type(cell, "!");
    const lines = view.state.doc.toString().split("\n");
    expect(lines[2]).toMatch(/^\|\s*\|\s*x!\s*\|\s*y\s*\|$/);
  });

  it("空白の無い表でも、編集中のセルの列を消すと編集を終える", async () => {
    const view = mount("|a|b|\n|-|-|\n|x|y|\n\n後");
    await edit(view, 1, 0);
    run(view, 1, 0, "列を削除");
    await tick();
    expect(view.state.field(cellEditing)).toBeNull();
    expect(activeCellView(view)).toBeNull();
  });

  it("最後の行のセルの編集中に上の行を消しても、セルのエディタは同じ要素のままフォーカスを保つ", async () => {
    const view = mount(doc);
    const cell = await edit(view, 2, 1);
    cell.focus();
    const focused = cell.hasFocus;
    expect(focused).toBe(true);
    run(view, 1, 0, "行を削除");
    await tick();
    expect(view.state.field(cellEditing)).toMatchObject({ row: 1, col: 1 });
    expect(activeCellView(view)).toBe(cell);
    expect(td(view, 1, 1).contains(cell.dom)).toBe(true);
    expect(cell.state.doc.toString()).toBe("80");
    if (focused) expect(cell.hasFocus).toBe(true);
  });

  it("表を記法で編集：セルの編集を終え、表全体が記法表示になる", async () => {
    const view = mount(doc);
    await edit(view, 1, 1);
    menuItems(view, td(view, 1, 1)).find((i) => i.label === "表を記法で編集")?.run(0);
    expect(view.state.field(cellEditing)).toBeNull();
    expect(view.contentDOM.querySelector(".cm-lp-table")).toBeNull();
    expect(view.contentDOM.querySelectorAll(".cm-lp-table-src").length).toBeGreaterThan(0);
  });

  it("編集中のセルの上では、今の項目をセルのエディタに当てる", async () => {
    const view = mount(doc);
    const cell = await edit(view, 1, 0);
    let editView: EditorView | undefined;
    for (const f of view.state.facet(editorMenuContext)) {
      const ctx = f(view, cell.contentDOM);
      if (ctx) editView = ctx.editView;
    }
    expect(editView).toBe(cell);
  });
});

describe("補完（9.3.2 の 12）：表の外と同じ拡張をセルのエディタにも入れる", () => {
  it("セルで [[ を打つと候補が出る", async () => {
    const hooks: EditorHooks = {
      ...noopEditorHooks,
      extensions: [
        wikiLinkCompletion({
          names: () => [{ name: "会議メモ", path: "会議メモ.md" }],
          recentRank: () => null,
        }),
      ],
    };
    const view = mount(doc, hooks);
    const cell = await edit(view, 1, 0);
    type(cell, "[[会");
    for (let i = 0; i < 50 && completionStatus(cell.state) !== "active"; i++) await new Promise((r) => setTimeout(r, 20));
    expect(completionStatus(cell.state)).toBe("active");
    expect(currentCompletions(cell.state).map((c) => c.label)).toEqual(["会議メモ"]);
    // 書き戻しは本体でも input.type なので本体の補完も動き出すが、閉じる（一覧が 2 つ出ない。TE1 の CDP の確かめの 8b で見つけた）
    await new Promise((r) => setTimeout(r, 200));
    expect(completionStatus(view.state)).toBeNull();
  });
});
