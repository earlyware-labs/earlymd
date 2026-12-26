// D2 のテストの共通部分（テストからだけ使う）。製品の装飾（editorDecorations）を入れた状態を作る。
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import type { EditorState, Extension } from "@codemirror/state";
import type { EditorHooks } from "../../api";
import { editorDecorations } from "../../decorations";
import { noopEditorHooks } from "../../hooks";
import { buildInlineDecorations } from "../../livepreview";
import { createEditorState } from "../../setup";
import { dump } from "../../testing/helpers";
import type { DecoInfo } from "../../testing/helpers";

/** 製品の装飾を入れ、構文解析を終えてからカーソルを置いた状態（cursor を省略すると文末）。 */
export function d2State(doc: string, cursor?: number, hooks: EditorHooks = noopEditorHooks, extra: Extension = []): EditorState {
  const initial = createEditorState({
    docId: "d1",
    path: "a.md",
    text: doc,
    readOnly: false,
    hooks,
    decorations: [editorDecorations(), extra],
  });
  if (!ensureSyntaxTree(initial, initial.doc.length, 5000)) throw new Error("構文解析が終わらない");
  return initial.update({ selection: EditorSelection.cursor(cursor ?? doc.length) }).state;
}

/** 文書全体のインライン装飾。 */
export function decos(state: EditorState): DecoInfo[] {
  return dump(buildInlineDecorations(state, [{ from: 0, to: state.doc.length }]), state);
}

/** 隠れる記号（部品なしの置き換え）の原文。 */
export function hiddenOf(state: EditorState): string[] {
  return decos(state)
    .filter((d) => d.kind === "hide")
    .map((d) => d.text);
}

/** class を含む文字の装飾の原文。 */
export function marked(state: EditorState, cls: string): string[] {
  return decos(state)
    .filter((d) => d.kind === "mark" && (d.cls ?? "").split(" ").includes(cls))
    .map((d) => d.text);
}

/** 行の class を持つ行の番号（1 始まり）。 */
export function linesWith(state: EditorState, cls: string): number[] {
  return decos(state)
    .filter((d) => d.kind === "line" && (d.cls ?? "").split(" ").includes(cls))
    .map((d) => state.doc.lineAt(d.from).number);
}
