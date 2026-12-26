// @vitest-environment jsdom
// エディタ操作の API の本物（codemirror.ts）のテスト。
// 契約 3.6 のとおり stub.test.ts と同じ観点を当て、スタブと振る舞いが違わないことを確かめる。
// 同じテストを「画面なし（mount 前）」と「画面あり（EditorView に取り付け）」の両方で動かす。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { undo, redo } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import type { EditorView } from "@codemirror/view";
import { CodeMirrorEditorController, createCodeMirrorController, diffChange } from "./codemirror";
import { getEditor, setEditor } from "./controller";
import type { EditorEvent, EditorHooks } from "./api";
import { noopEditorHooks } from "./hooks";
import { editorHooks, documentMeta } from "./setup";
import { blockField, buildStats, setComposing } from "./livepreview";
import { sampleDecorations } from "./testing/sampleDecorators";
import { parseToEnd, patchLayoutApis, tick } from "./testing/jsdom";
import { DocumentsStore } from "../stores/documents.svelte";
import { collectUnsavedTexts } from "../stores/unsaved";

beforeAll(patchLayoutApis);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.replaceChildren();
});

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

function setup(withView: boolean, hooks: EditorHooks = noopEditorHooks) {
  const ed = createCodeMirrorController(hooks, { decorations: sampleDecorations() });
  const events: EditorEvent[] = [];
  ed.subscribe((e) => events.push(e));
  if (withView) {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    cleanups.push(ed.mount(parent));
  }
  return { ed, events };
}

/** 利用者の入力を起こす（前面のノートなら EditorView に、そうでなければ状態に当てはめる） */
function userInput(ed: CodeMirrorEditorController, from: number, to: number, insert: string): void {
  const view = must(ed.view);
  view.dispatch({ changes: { from, to, insert }, userEvent: "input.type" });
}

/** IME の変換に入る（CodeMirror が IME 入力に付ける userEvent で模擬する） */
function composeStart(view: EditorView): void {
  view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
}

describe.each([
  ["画面なし", false],
  ["画面あり", true],
])("CodeMirrorEditorController（%s）", (_label, withView) => {
  it("開く・前面に出す・本文を取り出す（改行は LF に揃える）", () => {
    const { ed, events } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "一行目\r\n二行目\n", readOnly: false });
    expect(ed.hasDocument("d1")).toBe(true);
    expect(ed.getText("d1")).toBe("一行目\n二行目\n");
    expect(ed.shownDocId).toBeNull();
    ed.showDocument("d1");
    expect(ed.shownDocId).toBe("d1");
    expect(events[0]).toEqual({ type: "shown", docId: "d1" });
    expect(ed.getCursor()).toEqual({ line: 1, column: 1 });
    expect(ed.getText("none")).toBeNull();
    if (withView) expect(must(ed.view).state.doc.toString()).toBe("一行目\n二行目\n");
  });

  it("編集を当てはめると、変更前の文書に対する ChangeSet を通知する", () => {
    const { ed, events } = setup(withView);
    const before = "[[古い名前]] と [[古い名前|表示]]";
    ed.openDocument("d1", { path: "a.md", text: before, readOnly: false });
    ed.showDocument("d1");
    const r = ed.applyEdits("d1", [
      { from: 13, to: 17, insert: "新しい名前", expect: "古い名前" },
      { from: 2, to: 6, insert: "新しい名前", expect: "古い名前" },
    ]);
    expect(r).toEqual({ ok: true });
    expect(ed.getText("d1")).toBe("[[新しい名前]] と [[新しい名前|表示]]");
    const change = events.find((e) => e.type === "change");
    if (change?.type !== "change") throw new Error("change が通知されていない");
    expect(change.origin).toBe("api");
    expect(change.changes.apply(Text.of([before])).toString()).toBe(ed.getText("d1"));
  });

  it("expect が一致しない・範囲が重なる・変換中・読み取り専用・開いていないときは何も変えない", () => {
    const { ed, events } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "abcdef", readOnly: false });
    ed.openDocument("ro", { path: "b.md", text: "x", readOnly: true });
    expect(ed.applyEdits("d1", [{ from: 0, to: 1, insert: "z", expect: "b" }])).toEqual({ ok: false, reason: "mismatch" });
    expect(
      ed.applyEdits("d1", [
        { from: 0, to: 3, insert: "" },
        { from: 2, to: 4, insert: "" },
      ]),
    ).toEqual({ ok: false, reason: "invalid-range" });
    expect(ed.applyEdits("d1", [{ from: 5, to: 9, insert: "" }])).toEqual({ ok: false, reason: "invalid-range" });
    expect(ed.applyEdits("d1", [{ from: -1, to: 0, insert: "" }])).toEqual({ ok: false, reason: "invalid-range" });
    expect(ed.applyEdits("ro", [{ from: 0, to: 1, insert: "y" }])).toEqual({ ok: false, reason: "read-only" });
    expect(ed.applyEdits("none", [])).toEqual({ ok: false, reason: "not-open" });
    ed.showDocument("d1");
    if (withView) {
      composeStart(must(ed.view));
      expect(ed.isComposing("d1")).toBe(true);
      expect(ed.applyEdits("d1", [{ from: 0, to: 0, insert: "z" }])).toEqual({ ok: false, reason: "composing" });
      must(ed.view).dispatch({ effects: setComposing.of(false) });
      expect(ed.isComposing("d1")).toBe(false);
    }
    expect(ed.getText("d1")).toBe("abcdef");
    expect(events.some((e) => e.type === "change")).toBe(false);
    if (withView) {
      expect(events.filter((e) => e.type === "composition").map((e) => e.type === "composition" && e.composing)).toEqual([
        true,
        false,
      ]);
    }
  });

  it("前面に出ていないノートにも編集を当てはめられ、元に戻すの履歴もノートごとに持つ", () => {
    const { ed, events } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "前面", readOnly: false });
    ed.openDocument("d2", { path: "b.md", text: "裏", readOnly: false });
    ed.showDocument("d1");
    expect(ed.applyEdits("d2", [{ from: 1, to: 1, insert: "側" }])).toEqual({ ok: true });
    expect(ed.getText("d2")).toBe("裏側");
    expect(ed.shownDocId).toBe("d1");
    expect(events.filter((e) => e.type === "change").map((e) => e.docId)).toEqual(["d2"]);
    // 裏のノートの変更では前面のカーソルの通知を出さない
    expect(events.some((e) => e.type === "cursor" && e.docId === "d2")).toBe(false);
    // 前面に出してから元に戻すと、applyEdits の 1 回分が戻る
    ed.reveal("d2", { line: 1 });
    if (withView) {
      expect(undo(must(ed.view))).toBe(true);
      expect(ed.getText("d2")).toBe("裏");
      expect(redo(must(ed.view))).toBe(true);
      expect(ed.getText("d2")).toBe("裏側");
    }
  });

  it("指定行・範囲へ移動すると、そのノートを前面に出してカーソルを置く", () => {
    const { ed } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "1\n2\n三行目の文字", readOnly: false });
    expect(ed.reveal("d1", { line: 3 })).toBe(true);
    expect(ed.shownDocId).toBe("d1");
    expect(ed.getCursor()).toEqual({ line: 3, column: 1 });
    ed.reveal("d1", { from: 8, to: 10 });
    expect(ed.getCursor()).toEqual({ line: 3, column: 7 }); // カーソルは選択範囲の終わり（to）
    expect(ed.reveal("d1", { line: 99 })).toBe(true);
    expect(ed.getCursor()).toEqual({ line: 3, column: 1 });
    expect(ed.reveal("none", { line: 1 })).toBe(false);
    if (withView) expect(must(ed.view).hasFocus || document.activeElement === must(ed.view).contentDOM).toBe(true);
  });

  it("利用者の入力は origin user、差し替えは origin reload で通知する", () => {
    const { ed, events } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.showDocument("d1");
    if (withView) userInput(ed, 3, 3, "d");
    ed.replaceDocument("d1", { text: "外部\r\nの内容", readOnly: false });
    const origins = events.flatMap((e) => (e.type === "change" ? [e.origin] : []));
    expect(origins).toEqual(withView ? ["user", "reload"] : ["reload"]);
    expect(ed.getText("d1")).toBe("外部\nの内容");
    const reload = events.filter((e) => e.type === "change").at(-1);
    if (reload?.type !== "change") throw new Error("change が無い");
    expect(reload.changes.apply(Text.of((withView ? "abcd" : "abc").split("\n"))).toString()).toBe("外部\nの内容");
  });

  it("差し替えは元に戻すの履歴を消し、カーソルはできるだけ保つ", () => {
    const { ed } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "前半\n後半の行", readOnly: false });
    ed.showDocument("d1");
    ed.applyEdits("d1", [{ from: 0, to: 0, insert: "追加" }]);
    ed.reveal("d1", { from: 8 }); // 「後半の行」の「の」の後
    ed.replaceDocument("d1", { text: "前半を書き換え\n後半の行", readOnly: false });
    expect(ed.getCursor()).toEqual({ line: 2, column: 4 });
    if (withView) {
      expect(undo(must(ed.view))).toBe(false);
      expect(ed.getText("d1")).toBe("前半を書き換え\n後半の行");
    }
  });

  it("読み込み直しで、編集できる⇔読み取り専用を両方向に切り替える", () => {
    const { ed, events } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.showDocument("d1");
    if (withView) {
      composeStart(must(ed.view));
      expect(ed.isComposing("d1")).toBe(true);
    }
    ed.replaceDocument("d1", { text: "単独CR", readOnly: true });
    expect(ed.isReadOnly("d1")).toBe(true);
    expect(ed.isComposing("d1")).toBe(false); // 変換は打ち切る
    if (withView) {
      // 変換の終了 → 差し替えの change → アウトライン → カーソル の順
      expect(events.slice(-4).map((e) => e.type)).toEqual(["composition", "change", "outline", "cursor"]);
      expect(events.at(-4)).toEqual({ type: "composition", docId: "d1", composing: false });
      expect(must(ed.view).state.readOnly).toBe(true);
    }
    expect(ed.applyEdits("d1", [{ from: 0, to: 0, insert: "x" }])).toEqual({ ok: false, reason: "read-only" });
    ed.replaceDocument("d1", { text: "直った", readOnly: false });
    expect(ed.isReadOnly("d1")).toBe(false);
    expect(ed.applyEdits("d1", [{ from: 3, to: 3, insert: "！" }])).toEqual({ ok: true });
    expect(ed.getText("d1")).toBe("直った！");
  });

  it("アウトラインはコードブロックの中の # を拾わない（構文木から作る）", () => {
    const { ed } = setup(withView);
    ed.openDocument("d1", {
      path: "a.md",
      text: "# 見出し1\n本文\n```\n# コメント\n```\n## 見出し2 ##\n#タグ",
      readOnly: false,
    });
    expect(ed.getOutline("d1")).toEqual([
      { level: 1, text: "見出し1", line: 1, from: 0 },
      { level: 2, text: "見出し2", line: 6, from: 25 },
    ]);
    expect(ed.getOutline("none")).toBeNull();
  });

  it("アウトラインは Setext 形式の見出しと、引用の中の見出しも拾う", () => {
    const { ed } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "大見出し\n二行目\n===\n\n> ### 引用 ###\n\n小見出し\n---", readOnly: false });
    expect(ed.getOutline("d1")).toEqual([
      { level: 1, text: "大見出し 二行目", line: 1, from: 0 },
      { level: 3, text: "引用", line: 5, from: 14 },
      { level: 2, text: "小見出し", line: 7, from: 28 },
    ]);
  });

  it("閉じる・パスの付け替え・ソース表示・装飾の作り直し", () => {
    const { ed, events } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "", readOnly: false });
    ed.showDocument("d1");
    ed.setDocumentPath("d1", "b/a.md");
    expect(ed.getPath("d1")).toBe("b/a.md");
    ed.setSourceMode(true);
    expect(ed.sourceMode).toBe(true);
    ed.refreshDecorations();
    ed.closeDocument("d1");
    expect(ed.hasDocument("d1")).toBe(false);
    expect(ed.shownDocId).toBeNull();
    expect(events.at(-1)).toEqual({ type: "shown", docId: null });
    expect(ed.getCursor()).toBeNull();
    if (withView) expect(must(ed.view).state.doc.length).toBe(0);
  });

  it("タブを切り替えても、ノートごとの本文・カーソルを保つ", () => {
    const { ed, events } = setup(withView);
    ed.openDocument("d1", { path: "a.md", text: "一\n二", readOnly: false });
    ed.openDocument("d2", { path: "b.md", text: "三", readOnly: false });
    ed.reveal("d1", { line: 2 });
    ed.showDocument("d2");
    expect(ed.getCursor()).toEqual({ line: 1, column: 1 });
    ed.showDocument("d1");
    expect(ed.getCursor()).toEqual({ line: 2, column: 1 });
    expect(events.filter((e) => e.type === "shown").map((e) => e.type === "shown" && e.docId)).toEqual([
      "d1",
      "d2",
      "d1",
    ]);
  });
});

describe("CodeMirrorEditorController（画面ありだけの観点）", () => {
  it("利用者の入力で change（user）・アウトライン・カーソルを通知する", () => {
    const { ed, events } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "本文", readOnly: false });
    ed.showDocument("d1");
    events.length = 0;
    userInput(ed, 2, 2, "\n# 見出し");
    expect(events.map((e) => e.type)).toEqual(["change", "outline", "cursor"]);
    expect(ed.getOutline("d1")).toEqual([{ level: 1, text: "見出し", line: 2, from: 3 }]);
  });

  it("変換中に別のタブへ切り替えると、元のノートの変換は終わったものとして通知する", () => {
    const { ed, events } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "a", readOnly: false });
    ed.openDocument("d2", { path: "b.md", text: "b", readOnly: false });
    ed.showDocument("d1");
    composeStart(must(ed.view));
    ed.showDocument("d2");
    expect(ed.isComposing("d1")).toBe(false);
    expect(events.filter((e) => e.type === "composition")).toEqual([
      { type: "composition", docId: "d1", composing: true },
      { type: "composition", docId: "d1", composing: false },
    ]);
  });

  /** d1 の変換の終了の通知の中で状態を読み、編集をやり直す受け手を付ける。 */
  function retryOnCompositionEnd(ed: CodeMirrorEditorController) {
    const seen: { composing: boolean; shown: string | null; viewMounted: boolean; result: unknown }[] = [];
    ed.subscribe((e) => {
      if (e.type !== "composition" || e.docId !== "d1" || e.composing) return;
      seen.push({
        composing: ed.isComposing("d1"),
        shown: ed.shownDocId,
        viewMounted: ed.view !== null,
        result: ed.applyEdits("d1", [{ from: 3, to: 3, insert: "X" }]),
      });
    });
    return seen;
  }

  it("タブの切り替えで変換が終わったとき、通知の中で編集をやり直すと成功し、その変更が保たれる", () => {
    const { ed } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.openDocument("d2", { path: "b.md", text: "裏", readOnly: false });
    ed.showDocument("d1");
    composeStart(must(ed.view));
    const seen = retryOnCompositionEnd(ed);
    ed.showDocument("d2");
    expect(seen).toEqual([{ composing: false, shown: "d2", viewMounted: true, result: { ok: true } }]);
    expect(ed.getText("d1")).toBe("abcX");
    expect(must(ed.view).state.doc.toString()).toBe("裏");
    ed.showDocument("d1");
    expect(must(ed.view).state.doc.toString()).toBe("abcX");
  });

  it("取り外しで変換が終わったとき、通知の中で編集をやり直すと成功し、付け直しても保たれる", () => {
    const { ed } = setup(false);
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.showDocument("d1");
    const off = ed.mount(document.body.appendChild(document.createElement("div")));
    composeStart(must(ed.view));
    const seen = retryOnCompositionEnd(ed);
    off();
    expect(seen).toEqual([{ composing: false, shown: "d1", viewMounted: false, result: { ok: true } }]);
    expect(ed.getText("d1")).toBe("abcX");
    cleanups.push(ed.mount(document.body.appendChild(document.createElement("div"))));
    expect(must(ed.view).state.doc.toString()).toBe("abcX");
  });

  it("変換中に閉じたときは、閉じた後で変換の終了を知らせる", () => {
    const { ed } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.showDocument("d1");
    composeStart(must(ed.view));
    const seen = retryOnCompositionEnd(ed);
    ed.closeDocument("d1");
    expect(seen).toEqual([{ composing: false, shown: null, viewMounted: true, result: { ok: false, reason: "not-open" } }]);
  });

  it("読み込み直しの通知の中で編集しても、その編集は保たれ、元に戻すで 1 回分だけ戻る", () => {
    const { ed } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "古い", readOnly: false });
    ed.showDocument("d1");
    const results: unknown[] = [];
    ed.subscribe((e) => {
      if (e.type === "change" && e.origin === "reload") results.push(ed.applyEdits("d1", [{ from: 2, to: 2, insert: "！" }]));
    });
    ed.replaceDocument("d1", { text: "新しい", readOnly: false });
    expect(results).toEqual([{ ok: true }]);
    expect(ed.getText("d1")).toBe("新し！い");
    expect(undo(must(ed.view))).toBe(true);
    expect(ed.getText("d1")).toBe("新しい");
    expect(undo(must(ed.view))).toBe(false);
  });

  it("applyEdits は前後の利用者の入力と「元に戻す」をまとめない", () => {
    const { ed } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.showDocument("d1");
    const view = must(ed.view);
    userInput(ed, 3, 3, "d");
    expect(ed.applyEdits("d1", [{ from: 4, to: 4, insert: "e" }])).toEqual({ ok: true });
    userInput(ed, 5, 5, "f");
    const steps: string[] = [];
    while (undo(view)) steps.push(must(ed.getText("d1")));
    expect(steps).toEqual(["abcde", "abcd", "abc"]);
    while (redo(view)) steps.push(must(ed.getText("d1")));
    expect(steps.slice(3)).toEqual(["abcd", "abcde", "abcdef"]);
  });

  it("userEvent を指定した連続の applyEdits も、呼び出し 1 回ごとに元に戻す・やり直す", () => {
    const { ed } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "[[]]", readOnly: false });
    ed.showDocument("d1");
    const view = must(ed.view);
    const opts = { userEvent: "input.type" };
    // 隣り合う位置への連続の入力（CodeMirror が 1 回の元に戻すにまとめがちな形）
    for (const [at, ch] of [[2, "a"], [3, "b"], [4, "c"]] as const) {
      expect(ed.applyEdits("d1", [{ from: at, to: at, insert: ch }], opts)).toEqual({ ok: true });
    }
    const steps: string[] = [];
    while (undo(view)) steps.push(must(ed.getText("d1")));
    expect(steps).toEqual(["[[ab]]", "[[a]]", "[[]]"]);
    while (redo(view)) steps.push(must(ed.getText("d1")));
    expect(steps.slice(3)).toEqual(["[[a]]", "[[ab]]", "[[abc]]"]);
  });

  it("IME の変換の終了（compositionend）を検出して composition を通知する", async () => {
    const { ed, events } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "a", readOnly: false });
    ed.showDocument("d1");
    const view = must(ed.view);
    composeStart(view);
    view.dispatch({ changes: { from: 1, insert: "か" }, userEvent: "input.type.compose" });
    view.contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    // 変換の終了は次のタスク（setTimeout）で検出する。決まった時間（tick の 10 ミリ秒）ではなく、検出されるまで待つ
    // （時間に頼ると、重いときにまれに落ちた。F1）
    await vi.waitFor(() => expect(ed.isComposing("d1")).toBe(false), { timeout: 5000, interval: 5 });
    expect(events.filter((e) => e.type === "composition").map((e) => e.type === "composition" && e.composing)).toEqual([
      true,
      false,
    ]);
    expect(events.find((e) => e.type === "change")).toMatchObject({ origin: "user" });
  });

  it("取り外して付け直しても、開いているノートの状態を保つ", () => {
    const { ed } = setup(false);
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.showDocument("d1");
    const p1 = document.createElement("div");
    const off = ed.mount(p1);
    must(ed.view).dispatch({ changes: { from: 3, insert: "d" } });
    off();
    expect(ed.view).toBeNull();
    expect(ed.getText("d1")).toBe("abcd");
    const p2 = document.createElement("div");
    cleanups.push(ed.mount(p2));
    expect(must(ed.view).state.doc.toString()).toBe("abcd");
    expect(p2.querySelector(".cm-editor")).not.toBeNull();
  });

  it("裏で refreshDecorations が呼ばれたノートは、前面に出すときに装飾を作り直す", () => {
    const { ed } = setup(true);
    const table = "| a |\n| - |\n| b |";
    ed.openDocument("d1", { path: "a.md", text: "x", readOnly: false });
    ed.openDocument("d2", { path: "b.md", text: `前\n\n${table}`, readOnly: false });
    // d2 の構文解析を先に文末まで済ませておく（開いたときの解析は実時間の上限までしか進まない。TF1）
    ed.showDocument("d2");
    parseToEnd(must(ed.view));
    ed.showDocument("d1");
    ed.refreshDecorations();
    // 前面に出すことで作り直したこと（覚えたブロックを捨てて装飾関数を呼び直す）を、装飾関数を呼んだ回数で確かめる
    const before = buildStats.blockDecorate;
    ed.showDocument("d2");
    expect(buildStats.blockDecorate).toBeGreaterThan(before);
    expect(must(ed.view).state.field(blockField).decorations.size).toBeGreaterThan(0);
  });

  it("EditorHooks と DocId・パスを、装飾から取り出せる", () => {
    const hooks: EditorHooks = { ...noopEditorHooks, linkStatus: () => "exists" };
    const { ed } = setup(true, hooks);
    ed.openDocument("d1", { path: "a.md", text: "", readOnly: false });
    ed.showDocument("d1");
    const state = must(ed.view).state;
    expect(state.facet(editorHooks)).toBe(hooks);
    expect(state.field(documentMeta)).toEqual({ docId: "d1", path: "a.md" });
  });
});

describe("ソース表示で全記法が編集できる（完了条件）", () => {
  const FENCE = "```";
  const doc = `# 見出し\n\n**太字** *斜体* ~~消~~ \`code\` [リンク](x.md) [[ノート]] $x$\n\n| a | b |\n| - | - |\n| c | d |\n\n${FENCE}ts\nconst a = 1;\n${FENCE}\n\n$$\ny\n$$`;

  it("ソース表示では装飾が 1 つも無く、原文がすべて画面に出て、どこでも入力できる", () => {
    const { ed } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: doc, readOnly: false });
    ed.showDocument("d1");
    const view = must(ed.view);
    // 開いたときの解析は実時間の上限までしか進まず、重い PC では下の表まで届かないことがある（TF1）
    parseToEnd(view);
    // ライブプレビューでは、テスト用の装飾で記法が隠れている
    expect(view.contentDOM.querySelector(".cm-lp-table")).not.toBeNull();
    ed.setSourceMode(true);
    expect(view.state.field(blockField).decorations.size).toBe(0);
    expect(view.contentDOM.querySelector(".cm-lp-table")).toBeNull();
    const lines = [...view.contentDOM.querySelectorAll(".cm-line")].map((l) => l.textContent);
    expect(lines.join("\n")).toBe(doc);
    // 記法の記号の中にも入力できる（各記号の位置に 1 文字ずつ入れて、原文どおりに入ることを確かめる）
    for (const mark of ["# ", "**", "~~", "`", "](", "[[", "$", "| -", FENCE, "$$"]) {
      const pos = view.state.doc.toString().indexOf(mark);
      view.dispatch({ changes: { from: pos + 1, insert: "あ" }, userEvent: "input.type" });
      expect(view.state.doc.sliceString(pos, pos + 2)).toBe(`${mark[0] ?? ""}あ`);
      expect(undo(view)).toBe(true);
    }
    expect(view.state.doc.toString()).toBe(doc);
  });

  it("ソース表示はあとから開いたノートにも効き、戻すと装飾が付く", () => {
    const { ed } = setup(true);
    ed.setSourceMode(true);
    ed.openDocument("d1", { path: "a.md", text: doc, readOnly: false });
    ed.showDocument("d1");
    // 戻した後の装飾が、文末までの構文木で作られるように（TF1。開いたときの解析は実時間の上限までしか進まない）
    parseToEnd(must(ed.view));
    expect(must(ed.view).state.field(blockField).decorations.size).toBe(0);
    ed.setSourceMode(false);
    expect(must(ed.view).state.field(blockField).decorations.size).toBeGreaterThan(0);
  });
});

describe("エディタの構成", () => {
  it("ノート内の検索・置換のパネルが日本語で出る", () => {
    const { ed } = setup(true);
    ed.openDocument("d1", { path: "a.md", text: "abc abc", readOnly: false });
    ed.showDocument("d1");
    const view = must(ed.view);
    expect(openSearchPanel(view)).toBe(true);
    const panel = must(view.dom.querySelector(".cm-search"));
    const text = panel.textContent ?? "";
    for (const word of ["次へ", "前へ", "すべて選択", "大文字・小文字を区別", "正規表現", "単語単位", "置換", "すべて置換"]) {
      expect(text).toContain(word);
    }
    const inputs = [...panel.querySelectorAll("input[placeholder]")].map((i) => i.getAttribute("placeholder"));
    expect(inputs).toEqual(["検索", "置換"]);
  });

  it("コードブロックは同梱の言語定義で色分けする（言語を後から読み込む）", async () => {
    const { ed } = setup(true);
    const FENCE = "```";
    ed.openDocument("d1", { path: "a.md", text: `${FENCE}javascript\nconst a = 1;\n${FENCE}`, readOnly: false });
    ed.showDocument("d1");
    const view = must(ed.view);
    // コードの構文木はコードブロックの中に重ねて付く（resolveInner で中に入る）
    const pos = view.state.doc.toString().indexOf("a = 1");
    const found = () => syntaxTree(view.state).resolveInner(pos, 1).name === "VariableDefinition";
    for (let i = 0; i < 100 && !found(); i++) await tick();
    expect(found()).toBe(true);
  });

  it("差分は共通の先頭・末尾を除き、サロゲートペアの途中で分けない", () => {
    expect(diffChange("abcde", "abXde")).toEqual({ from: 2, to: 3, insert: "X" });
    expect(diffChange("abc", "abc")).toEqual({ from: 3, to: 3, insert: "" });
    expect(diffChange("aaa", "aa")).toEqual({ from: 2, to: 3, insert: "" });
    expect(diffChange("😀", "😃")).toEqual({ from: 0, to: 2, insert: "😃" });
    expect(diffChange("x😀y", "x😃y")).toEqual({ from: 1, to: 3, insert: "😃" });
  });
});

describe("契約どうしのつながり（本物のエディタ）", () => {
  it("setEditor で本物に差し替えられる", () => {
    const original = getEditor();
    const ed = createCodeMirrorController();
    setEditor(ed);
    cleanups.push(() => setEditor(original));
    expect(getEditor()).toBe(ed);
    expect(ed).toBeInstanceOf(CodeMirrorEditorController);
  });

  it("変更通知で版番号を増やし（E6 の役割の最小形）、未保存の本文を検索用に集められる", () => {
    const { ed } = setup(true);
    const docs = new DocumentsStore();
    const fingerprint = { modified: "0", size: 0, sha256: "" };
    for (const [id, path] of [
      ["d1", "a.md"],
      ["d2", "b.md"],
    ] as const) {
      docs.register(id, { path, text: "", fingerprint, eol: { crlf: 0, lf: 1, loneCr: 0 }, bom: false, readOnly: null });
      ed.openDocument(id, { path, text: "本文", readOnly: false });
    }
    ed.subscribe((e) => {
      if (e.type === "change" && e.origin !== "reload") docs.markEdited(e.docId);
    });
    ed.showDocument("d2");
    userInput(ed, 2, 2, "を追加");
    expect(must(docs.get("d2")).editVersion).toBe(1);
    expect(collectUnsavedTexts(docs, ed)).toEqual([{ path: "b.md", text: "本文を追加" }]);
  });
});
