// @vitest-environment jsdom
// チェックボックス（D5、X-01）の完了条件を確かめる。
// - クリックで `[ ]` と `[x]` の中の 1 文字だけが変わる（ほかの文字・行末・改行は変わらない）
// - 元に戻す 1 回で戻る（続けて 2 回切り替えても、元に戻すは 1 回ずつ）
// - 読み取り専用のノートでは変わらない。IME 変換中は何もしない
// - タスクリストでない `[ ]`（コードブロックの中など）は対象にしない
// 見た目の確認は D5 の記録。
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import type { ChangeSet, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { EditorEvent } from "../api";
import { createCodeMirrorController } from "../codemirror";
import { decos, d2State } from "../decorators/inline/testing";
import { noopEditorHooks } from "../hooks";
import { setComposing } from "../livepreview";
import { parseToEnd, patchLayoutApis, tick } from "../testing/jsdom";
import { TASK_CLASS, toggleTaskSpec } from "./checkbox";

beforeAll(patchLayoutApis);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.replaceChildren();
});

/** 文書の中の各タスクの部品が置き換える原文（D2 の `•` の部品は除く）。 */
function widgetTexts(state: EditorState): string[] {
  return decos(state)
    .filter((d) => d.kind === "widget" && d.text.includes("["))
    .map((d) => d.text);
}

/** 文書の中のすべての `[` の位置（toggleTaskSpec に渡して、切り替えられるかを調べる）。 */
function bracketPositions(doc: string): number[] {
  const out: number[] = [];
  for (let i = doc.indexOf("["); i >= 0; i = doc.indexOf("[", i + 1)) out.push(i);
  return out;
}

/** 切り替えた後の文書（切り替えられなければ null）。 */
function toggled(state: EditorState, from: number): string | null {
  const spec = toggleTaskSpec(state, from);
  return spec ? state.update(spec).state.doc.toString() : null;
}

describe("タスクリストの項目を部品にする（GFM の規則どおり）", () => {
  it("-・*・+・番号付き・引用の中・ネストの中を部品にする", () => {
    const doc = [
      "- [ ] ハイフン",
      "* [x] 星",
      "+ [X] プラス",
      "1. [ ] 番号",
      "2) [x] 括弧の番号",
      "> - [ ] 引用の中",
      "- 親",
      "  - [ ] ネスト",
      "    1. [x] 深いネスト",
      "",
      "末尾",
    ].join("\n");
    const state = d2State(doc);
    // 記号つきのリストは `- ` ごと、番号付きは `[ ]` だけを置き換える
    expect(widgetTexts(state)).toEqual(["- [ ]", "* [x]", "+ [X]", "[ ]", "[x]", "- [ ]", "- [ ]", "[x]"]);
  });

  it("カーソルのある行は原文のまま（9.1）", () => {
    const doc = "- [ ] 一\n- [x] 二";
    const state = d2State(doc, 2);
    expect(widgetTexts(state)).toEqual(["- [x]"]);
  });

  it("タスクリストでない `[ ]` は部品にせず、切り替えもしない", () => {
    const doc = [
      "```",
      "- [ ] フェンスの中",
      "```",
      "",
      "    - [ ] インデントのコード",
      "",
      "[ ] リストでない",
      "",
      "- [y] 中の文字が違う",
      "-[ ] 空白が無い",
      "- [ ]",
      "- [  ] 空白が 2 つ",
      "- `[ ]` インラインコード",
      "- 本文の途中の [ ] と [x]",
      "",
      "| a | b |",
      "|---|---|",
      "| - [ ] | x |",
      "",
      "末尾",
    ].join("\n");
    const state = d2State(doc);
    expect(widgetTexts(state)).toEqual([]);
    for (const pos of bracketPositions(doc)) expect(toggled(state, pos)).toBeNull();
  });

  it("フロントマターの中の `- [ ]` は対象にしない", () => {
    const doc = "---\ntodo:\n- [ ] 値\n---\n\n- [ ] 本文\n\n末尾";
    const state = d2State(doc);
    expect(widgetTexts(state)).toEqual(["- [ ]"]);
    expect(toggled(state, doc.indexOf("[ ] 値"))).toBeNull();
    expect(toggled(state, doc.lastIndexOf("["))).toBe("---\ntodo:\n- [ ] 値\n---\n\n- [x] 本文\n\n末尾");
  });
});

describe("1 文字だけの書き換え（toggleTaskSpec）", () => {
  it("空白 → x、x → 空白、大文字の X → 空白。ほかの文字は変えない", () => {
    const doc = "- [ ] a\n- [x] b\n- [X] c\n";
    const state = d2State(doc);
    const [a, b, c] = bracketPositions(doc);
    expect(toggled(state, a)).toBe("- [x] a\n- [x] b\n- [X] c\n");
    expect(toggled(state, b)).toBe("- [ ] a\n- [ ] b\n- [X] c\n");
    expect(toggled(state, c)).toBe("- [ ] a\n- [x] b\n- [ ] c\n");
  });

  it("変更は `[` の次の 1 文字の置き換えだけ", () => {
    const doc = "前\n> 1. [ ] 項目  \n後";
    const state = d2State(doc);
    const from = doc.indexOf("[");
    const spec = toggleTaskSpec(state, from);
    expect(spec).not.toBeNull();
    const changes = state.update(spec ?? {}).changes;
    const ranges: [number, number, string][] = [];
    changes.iterChanges((fa, ta, _fb, _tb, ins) => ranges.push([fa, ta, ins.toString()]));
    expect(ranges).toEqual([[from + 1, from + 2, "x"]]);
  });

  it("読み取り専用・IME 変換中は切り替えない", () => {
    const doc = "- [ ] a";
    expect(toggleTaskSpec(d2State(doc), 2)).not.toBeNull();
    // 読み取り専用（openDocument の readOnly: true。孤立した CR のファイルなど）
    const { view } = openInController(doc, true);
    expect(toggleTaskSpec(view.state, 2)).toBeNull();
    // IME 変換中
    const composing = d2State(doc).update({ effects: setComposing.of(true) }).state;
    expect(toggleTaskSpec(composing, 2)).toBeNull();
  });
});

/** 本物の EditorController に開いて、画面と通知を返す。 */
function openInController(doc: string, readOnly = false): { view: EditorView; changes: ChangeSet[]; origins: string[] } {
  const ed = createCodeMirrorController(noopEditorHooks);
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  cleanups.push(ed.mount(parent));
  ed.openDocument("d1", { path: "a.md", text: doc, readOnly });
  ed.showDocument("d1");
  const view = ed.view;
  if (!view) throw new Error("画面が無い");
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  // カーソルをタスクの無い最後の行に置く（タスクの行を部品で表示させる）
  view.dispatch({ selection: { anchor: doc.length } });
  const changes: ChangeSet[] = [];
  const origins: string[] = [];
  cleanups.push(
    ed.subscribe((e: EditorEvent) => {
      if (e.type === "change") {
        changes.push(e.changes);
        origins.push(e.origin);
      }
    }),
  );
  return { view, changes, origins };
}

function boxes(view: EditorView): HTMLElement[] {
  return [...view.contentDOM.querySelectorAll<HTMLElement>(`.${TASK_CLASS}`)];
}

/**
 * 押下。押した後に構文解析を文末まで進める（切り替えの後の解析は実時間の上限までしか進まず、重い PC では次のタスクの
 * 部品が描かれないことがある。TF1）
 */
function click(el: HTMLElement): MouseEvent {
  // 画面は押す前に求める（押すと部品が描き直され、押した要素は文書から外れる）
  const root = el.closest<HTMLElement>(".cm-editor");
  const view = root ? EditorView.findFromDOM(root) : null;
  if (!view) throw new Error("押す要素がエディタの中に無い");
  const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(ev);
  parseToEnd(view);
  return ev;
}

describe("画面でのクリック（本物の EditorController）", () => {
  it("クリックで 1 文字だけ変わり、カーソルは動かず、通知の出どころは user", () => {
    const doc = "# 予定\n\n- [ ] 買い物\n  * [X] 掃除\n\n終わり";
    const { view, changes, origins } = openInController(doc);
    const head = view.state.selection.main.head;
    expect(boxes(view).map((b) => b.getAttribute("aria-checked"))).toEqual(["false", "true"]);

    const ev = click(boxes(view)[0]);
    expect(ev.defaultPrevented).toBe(true);
    expect(view.state.doc.toString()).toBe("# 予定\n\n- [x] 買い物\n  * [X] 掃除\n\n終わり");
    expect(view.state.selection.main.head).toBe(head);
    expect(changes).toHaveLength(1);
    expect(changes[0].length).toBe(doc.length);
    expect(changes[0].newLength).toBe(doc.length);
    expect(origins).toEqual(["user"]);
    // 部品も新しい状態で描き直される
    expect(boxes(view).map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "true"]);

    click(boxes(view)[1]);
    expect(view.state.doc.toString()).toBe("# 予定\n\n- [x] 買い物\n  * [ ] 掃除\n\n終わり");
  });

  it("元に戻す 1 回で戻る。続けて切り替えても 1 回ずつ戻る", () => {
    const doc = "- [ ] a\n- [ ] b\n\n終わり";
    const { view } = openInController(doc);
    click(boxes(view)[0]);
    click(boxes(view)[1]);
    click(boxes(view)[0]);
    expect(view.state.doc.toString()).toBe("- [ ] a\n- [x] b\n\n終わり");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("- [x] a\n- [x] b\n\n終わり");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("- [x] a\n- [ ] b\n\n終わり");
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe(doc);
    expect(undo(view)).toBe(false);
  });

  it("切り替えの後の入力は、元に戻すで切り替えと一緒に戻らない", () => {
    const doc = "- [ ] a\n\n終わり";
    const { view } = openInController(doc);
    click(boxes(view)[0]);
    // 切り替えた文字のすぐ後ろ（変更が隣り合うと、入力は前の履歴に合流しうる）
    view.dispatch({ changes: { from: 4, insert: "z" }, userEvent: "input.type" });
    undo(view);
    expect(view.state.doc.toString()).toBe("- [x] a\n\n終わり");
  });

  it("読み取り専用のノートでは変わらない", () => {
    const doc = "- [ ] a\n\n終わり";
    const { view, changes } = openInController(doc, true);
    expect(boxes(view)).toHaveLength(1);
    expect(boxes(view)[0].getAttribute("aria-disabled")).toBe("true");
    click(boxes(view)[0]);
    expect(view.state.doc.toString()).toBe(doc);
    expect(changes).toHaveLength(0);
  });

  it("IME 変換中は何もしない", () => {
    const doc = "- [ ] a\n\n終わり";
    const { view, changes } = openInController(doc);
    const box = boxes(view)[0];
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    click(box);
    expect(view.state.doc.toString()).toBe(doc);
    expect(changes).toHaveLength(0);
  });
});

describe("IME の確定と同じ押下（IM1、Q5 の 2-4）", () => {
  // Microsoft IME はボタンを押した時点で確定する：compositionend → mousedown の順に届き、mousedown の timeStamp
  // （OS の入力の時刻）は compositionend より前
  const at = <T extends Event>(ev: T, timeStamp: number): T => {
    Object.defineProperty(ev, "timeStamp", { value: timeStamp });
    return ev;
  };
  const composition = (view: EditorView, type: string, timeStamp: number): void => {
    view.contentDOM.dispatchEvent(at(new CompositionEvent(type, { bubbles: true, data: "会議" }), timeStamp));
  };
  const press = (el: HTMLElement, timeStamp: number): MouseEvent => {
    const ev = at(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }), timeStamp);
    el.dispatchEvent(ev);
    return ev;
  };
  const doc = "- [ ] 変換する行：\n- [ ] 押すタスク\n\n終わり";

  it("確定を起こした押下では切り替えない（変換の終了の検出の前でも後でも）。次のふつうの押下で 1 回切り替わる", async () => {
    for (const detectedFirst of [false, true]) {
      const { view, changes } = openInController(doc);
      composition(view, "compositionstart", 1000);
      composition(view, "compositionend", 2000.5);
      if (detectedFirst) await tick(); // setComposing(false) が mousedown より先に走った時機（rc9 で切り替わっていた）
      const ev = press(boxes(view)[1], 2000);
      expect(ev.defaultPrevented).toBe(true); // カーソルは動かさない
      expect(view.state.doc.toString()).toBe(doc);
      expect(changes).toHaveLength(0);
      await tick();
      // 変換していないときは、今までどおり 1 回のクリックで切り替わる
      press(boxes(view)[1], 3000);
      expect(view.state.doc.toString()).toBe(doc.replace("- [ ] 押す", "- [x] 押す"));
      expect(changes).toHaveLength(1);
      for (const c of cleanups.splice(0)) c();
      document.body.replaceChildren();
    }
  });

  it("確定を起こした押下の直後（80 ms 後）の、別の押下では 1 回切り替わる", async () => {
    const { view, changes } = openInController(doc);
    composition(view, "compositionstart", 1000);
    composition(view, "compositionend", 2000.5);
    await tick();
    press(boxes(view)[1], 2000);
    expect(changes).toHaveLength(0);
    press(boxes(view)[1], 2080);
    expect(view.state.doc.toString()).toBe(doc.replace("- [ ] 押す", "- [x] 押す"));
    expect(changes).toHaveLength(1);
  });

  it("変換を続けるキー（Space）の直後にマウスで確定しても切り替えない", async () => {
    const { view, changes } = openInController(doc);
    composition(view, "compositionstart", 1000);
    view.contentDOM.dispatchEvent(at(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Process", isComposing: true }), 1980));
    composition(view, "compositionend", 2000.5);
    await tick();
    press(boxes(view)[1], 2000);
    expect(view.state.doc.toString()).toBe(doc);
    expect(changes).toHaveLength(0);
  });

  it("押下の後に compositionend が来る IME（押下の時点で変換中）でも切り替えない。次の別の押下では切り替わる", async () => {
    const { view, changes } = openInController(doc);
    composition(view, "compositionstart", 1000);
    press(boxes(view)[1], 2000);
    composition(view, "compositionend", 2001);
    await tick();
    expect(view.state.doc.toString()).toBe(doc);
    expect(changes).toHaveLength(0);
    press(boxes(view)[1], 2010);
    expect(changes).toHaveLength(1);
  });

  it("確定を起こした押下が変換の終了の検出より前でも、すぐ後（10 ms 後）の別の押下では 1 回切り替わる", async () => {
    const { view, changes } = openInController(doc);
    composition(view, "compositionstart", 1000);
    composition(view, "compositionend", 2000.5);
    press(boxes(view)[1], 2000);
    await tick();
    expect(changes).toHaveLength(0);
    press(boxes(view)[1], 2010);
    expect(view.state.doc.toString()).toBe(doc.replace("- [ ] 押す", "- [x] 押す"));
    expect(changes).toHaveLength(1);
  });

  it("Enter で確定した後に押したときは、すぐ（50 ms 後）でも切り替わる", async () => {
    for (const delay of [50, 400]) {
      const { view } = openInController(doc);
      composition(view, "compositionstart", 1000);
      const enter = at(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Process", isComposing: true }), 1997);
      view.contentDOM.dispatchEvent(enter);
      composition(view, "compositionend", 2000);
      await tick();
      press(boxes(view)[1], 2000 + delay);
      expect(view.state.doc.toString(), `${delay} ms`).toBe(doc.replace("- [ ] 押す", "- [x] 押す"));
      for (const c of cleanups.splice(0)) c();
      document.body.replaceChildren();
    }
  });
});
