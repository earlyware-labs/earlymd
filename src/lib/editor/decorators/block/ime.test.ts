// IME 変換中の編集・要求が、確定後のブロック装飾に正しく反映されること（D3 の差分更新の回帰テスト）。
// - 変換中にブロックの記法が消えた・縮んだ：確定後に古い装飾が残らない（全体の計算と一致する）
// - 変換中の refreshDecorations・パスの変更・構成の変更：確定後に全体を作り直して反映する
// 変換中は付け直さない方針（9.2）は保つ（変換中の計算回数が増えないことも確かめる）。
import { Decoration } from "@codemirror/view";
import { Compartment, StateEffect } from "@codemirror/state";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { blockDecorators, blockField, buildBlockState, buildStats, refreshDecorations, setComposing } from "../../livepreview";
import type { BlockDecorator } from "../../livepreview";
import { setDocumentMeta } from "../../setup";
import { dump } from "../../testing/helpers";
import { ImageWidget } from "../../widgets/image";
import { d3State, settle, widgets } from "./testHelpers";

/** 変換中の 1 回の更新（CodeMirror が IME 入力に付ける userEvent） */
function compose(state: EditorState, spec: TransactionSpec): EditorState {
  return state.update({ ...spec, userEvent: "input.type.compose" }).state;
}

/** 確定する（構文解析を最後まで進めてから比べる） */
function commit(state: EditorState): EditorState {
  return settle(state.update({ effects: setComposing.of(false) }).state);
}

function expectSameAsFullBuild(state: EditorState): void {
  const full = buildBlockState(state);
  expect(dump(state.field(blockField).decorations, state)).toEqual(dump(full.decorations, state));
  expect(state.field(blockField).revealedSpans).toEqual(full.revealedSpans);
}

/** 変換中に計算し直していないことを確かめながら、編集を当てはめて確定する */
function composeAndCommit(state: EditorState, specs: TransactionSpec[]): EditorState {
  const b0 = buildStats.block;
  let s = state;
  for (const spec of specs) s = compose(s, spec);
  expect(buildStats.block - b0).toBe(0);
  return commit(s);
}

describe("変換中にブロックの記法が消える・縮む編集", () => {
  it("画像の記法を文字に置き換えると、確定後に画像の部品が残らない", () => {
    const doc = "![[a.png]]\n\nend";
    const s0 = d3State(doc, 3);
    expect(widgets(s0).some((w) => w.widget instanceof ImageWidget)).toBe(true);
    const s = composeAndCommit(s0, [{ changes: { from: 0, to: 10, insert: "text" }, selection: { anchor: 4 } }]);
    expect(widgets(s)).toEqual([]);
    expect(dump(s.field(blockField).decorations, s)).toEqual([]);
    expectSameAsFullBuild(s);
  });

  it("行の途中の画像を消しても、確定後に部品が残らない（カーソルは別の行）", () => {
    const doc = "前 ![[a.png]] 後\n\n末尾";
    const s0 = d3State(doc, doc.length);
    const at = doc.indexOf("![[");
    const s = composeAndCommit(s0, [{ changes: { from: at, to: at + 10, insert: "か" } }]);
    expect(widgets(s)).toEqual([]);
    expectSameAsFullBuild(s);
  });

  it("表の区切り行を壊して表でなくなると、確定後に表の装飾が残らない", () => {
    const doc = "| a | b |\n| --- | --- |\n| c | d |\n\nend";
    const delim = doc.indexOf("| --- |");
    const s0 = d3State(doc, delim + 2);
    expect(dump(s0.field(blockField).decorations, s0).some((d) => d.cls === "cm-lp-table-src")).toBe(true);
    const s = composeAndCommit(s0, [{ changes: { from: delim, to: delim + 13, insert: "あいう" }, selection: { anchor: delim + 3 } }]);
    expect(s.doc.line(2).text).toBe("あいう");
    expect(dump(s.field(blockField).decorations, s).some((d) => d.cls === "cm-lp-table-src")).toBe(false);
    expectSameAsFullBuild(s);
  });

  it("コードブロックの途中に閉じの囲みを入れて縮めても、確定後は全体の計算と一致する", () => {
    const doc = "```js\na\nb\nc\n```\n\nend";
    const at = doc.indexOf("b\n");
    const s0 = d3State(doc, at);
    const s = composeAndCommit(s0, [{ changes: { from: at, insert: "```\n" }, selection: { anchor: at + 4 } }]);
    expectSameAsFullBuild(s);
  });

  it("コードブロックの開きの囲みを文字に置き換えると、確定後にコードブロックの装飾が残らない", () => {
    const doc = "前\n\n```js\nlet a;\n```\n\nend";
    const at = doc.indexOf("```js");
    const s0 = d3State(doc, at + 1);
    const s = composeAndCommit(s0, [
      { changes: { from: at, to: at + 5, insert: "ｊ" }, selection: { anchor: at + 1 } },
      { changes: { from: at, to: at + 1, insert: "字" }, selection: { anchor: at + 1 } },
    ]);
    expect(dump(s.field(blockField).decorations, s).some((d) => d.cls?.startsWith("cm-lp-codeblock") && d.from === at)).toBe(false);
    expectSameAsFullBuild(s);
  });
});

describe("変換中の作り直しの要求は、確定後に反映する", () => {
  const doc = "![](a.png)\n\n末尾";

  it("変換中のパスの変更（setDocumentMeta ＋ refreshDecorations）を確定後に反映する", () => {
    const s0 = d3State(doc, doc.length);
    let s = compose(s0, { changes: { from: doc.length, insert: "か" }, selection: { anchor: doc.length + 1 } });
    const d0 = buildStats.blockDecorate;
    s = s.update({ effects: [setDocumentMeta.of({ docId: "test", path: "moved/note.md" }), refreshDecorations.of(null)] }).state;
    // 変換中は付け直さない
    expect(buildStats.blockDecorate - d0).toBe(0);
    expect((widgets(s)[0].widget as ImageWidget).ref.source).toBe("notes/note.md");
    s = commit(s);
    expect((widgets(s)[0].widget as ImageWidget).ref.source).toBe("moved/note.md");
    expectSameAsFullBuild(s);
  });

  it("変換中の refreshDecorations を確定後に反映する（画像の作り直しの世代が進む）", () => {
    const s0 = d3State(doc, doc.length);
    const g0 = (widgets(s0)[0].widget as ImageWidget).generation;
    let s = compose(s0, { changes: { from: doc.length, insert: "か" }, selection: { anchor: doc.length + 1 } });
    s = s.update({ effects: refreshDecorations.of(null) }).state;
    s = commit(s);
    expect((widgets(s)[0].widget as ImageWidget).generation).toBe(g0 + 1);
  });

  it("変換中の構成の変更（同じ位置の装飾の登録の差し替え）を確定後に反映する", () => {
    const lineClass = (cls: string): BlockDecorator => ({
      name: cls,
      nodes: ["Paragraph"],
      decorate: (_node, { from }) => [Decoration.line({ class: cls }).range(from)],
    });
    const slot = new Compartment();
    const s0 = settle(d3State(doc, doc.length).update({ effects: StateEffect.appendConfig.of(slot.of(blockDecorators.of(lineClass("cm-test-a")))) }).state);
    const classes = (s: EditorState) => dump(s.field(blockField).decorations, s).map((d) => d.cls);
    expect(classes(s0)).toContain("cm-test-a");
    let s = compose(s0, { changes: { from: doc.length, insert: "か" }, selection: { anchor: doc.length + 1 } });
    // 同じ位置（facet の同じ番号）の登録を別の装飾に差し替える
    s = s.update({ effects: slot.reconfigure(blockDecorators.of(lineClass("cm-test-b"))) }).state;
    expect(classes(s)).toContain("cm-test-a");
    s = commit(s);
    expect(classes(s)).not.toContain("cm-test-a");
    expect(classes(s)).toContain("cm-test-b");
    expectSameAsFullBuild(s);
  });
});
