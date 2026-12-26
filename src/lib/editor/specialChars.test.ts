// @vitest-environment jsdom
// 制御文字・双方向の制御文字を目に見える印で示すこと（Q2 の安全性試験で見つけた不具合の修正。setup.ts の specialChars）。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { createEditorState } from "./setup";
import { patchLayoutApis } from "./testing/jsdom";

beforeAll(patchLayoutApis);
afterEach(() => document.body.replaceChildren());

function mount(text: string): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ state: createEditorState({ docId: "d1", path: "a.md", text, readOnly: false }), parent });
}

/** 文字コードから 1 文字 */
const ch = (code: number): string => String.fromCharCode(code);

describe("特殊文字の印（specialChars）", () => {
  it("双方向の制御文字（埋め込み・上書き・分離のすべて）に印を付ける", () => {
    const bidi = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c];
    const view = mount(bidi.map((c) => `[${ch(c)}]`).join(""));
    const marks = [...view.contentDOM.querySelectorAll(".cm-specialChar")];
    expect(marks).toHaveLength(bidi.length);
    // 印の title で、どの文字か分かる（CodeMirror の名前か文字コード）
    expect(marks.map((m) => m.getAttribute("title"))).toContain("制御文字 right-to-left override");
    view.destroy();
  });

  it("RLO で見かけを入れ替えたリンクにも印が付き、本文は変わらない", () => {
    const text = `[[${ch(0x202e)}exe.txt${ch(0x202c)}]] と [安全${ch(0x202e)}.exe](files/x.exe)\n`;
    const view = mount(text);
    expect(view.contentDOM.querySelectorAll(".cm-specialChar")).toHaveLength(3);
    expect(view.state.doc.toString()).toBe(text);
    view.destroy();
  });

  it("C0・C1 の制御文字に印を付ける（タブと改行は除く）", () => {
    const controls = [0x00, 0x01, 0x07, 0x08, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x85, 0x9b];
    const view = mount(`a\tb${controls.map(ch).join("")}c\n`);
    expect(view.contentDOM.querySelectorAll(".cm-specialChar")).toHaveLength(controls.length);
    view.destroy();
  });

  it("日本語・絵文字（ZWJ の連結を含む）・ふつうの記号には印を付けない", () => {
    const view = mount(`日本語のノート 👨\u200d👩\u200d👧 «引用» – — …\n`);
    expect(view.contentDOM.querySelectorAll(".cm-specialChar")).toHaveLength(0);
    view.destroy();
  });
});
