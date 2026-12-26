// @vitest-environment jsdom
// ノート内の検索・置換（search.ts、E-05・設計書 12.2）。Ctrl+H で検索パネルが開き、置換の欄にフォーカスする
// （I2 の実物の確認で、Ctrl+H に何も割り当てられていなかったのを見つけて直した）。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { noteSearch, openReplacePanel } from "./search";
import { patchLayoutApis } from "./testing/jsdom";

beforeAll(patchLayoutApis);

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
});

function makeView(readOnly = false): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({ doc: "foo bar foo", extensions: [noteSearch(), EditorState.readOnly.of(readOnly)] }),
    parent,
  });
  views.push(view);
  return view;
}

function pressCtrl(view: EditorView, key: string, code: string): boolean {
  const event = new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("ノート内の検索・置換のキー操作", () => {
  it("Ctrl+H で検索パネルを開き、置換の欄にフォーカスする", () => {
    const view = makeView();
    view.focus();
    expect(pressCtrl(view, "h", "KeyH")).toBe(true);
    expect(view.dom.querySelector(".cm-search")).not.toBeNull();
    expect(document.activeElement?.getAttribute("name")).toBe("replace");
  });

  it("Ctrl+F は従来どおり検索パネルを開く（フォーカスは CodeMirror の select による。実物の確認は I2 の CDP の確かめの T1）", () => {
    const view = makeView();
    view.focus();
    expect(pressCtrl(view, "f", "KeyF")).toBe(true);
    expect(view.dom.querySelector(".cm-search input[name=search]")).not.toBeNull();
  });

  it("検索パネルが開いている間の Ctrl+H も置換の欄へ移る", () => {
    const view = makeView();
    view.focus();
    pressCtrl(view, "f", "KeyF");
    const search = view.dom.querySelector<HTMLInputElement>(".cm-search input[name=search]");
    const event = new KeyboardEvent("keydown", { key: "h", code: "KeyH", ctrlKey: true, bubbles: true, cancelable: true });
    search?.dispatchEvent(event);
    expect(document.activeElement?.getAttribute("name")).toBe("replace");
  });

  it("読み取り専用のノートでは置換の欄が無いので、検索の欄のまま開く", () => {
    const view = makeView(true);
    expect(openReplacePanel(view)).toBe(true);
    expect(view.dom.querySelector(".cm-search input[name=replace]")).toBeNull();
    expect(view.dom.querySelector(".cm-search")).not.toBeNull();
  });
});
