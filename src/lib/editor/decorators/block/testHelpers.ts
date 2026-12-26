// D3 のテストの共通部分（テストからだけ使う。製品からは import しない）。
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import type { EditorState } from "@codemirror/state";
import { blockField } from "../../livepreview";
import { createEditorState } from "../../setup";
import { dump } from "../../testing/helpers";
import type { DecoInfo } from "../../testing/helpers";
import { blockDecorations } from ".";

export const NOTE_PATH = "notes/note.md";

/** D3 の装飾だけを入れた状態（構文解析を最後まで終えてから cursor を置く） */
export function d3State(doc: string, cursor?: number): EditorState {
  const initial = createEditorState({
    docId: "test",
    path: NOTE_PATH,
    text: doc,
    readOnly: false,
    decorations: blockDecorations(),
  });
  if (!ensureSyntaxTree(initial, initial.doc.length, 10000)) throw new Error("構文解析が終わらない");
  const selection = cursor === undefined ? EditorSelection.cursor(0) : EditorSelection.cursor(cursor);
  const state = initial.update({ selection }).state;
  if (syntaxTree(state).length < state.doc.length) throw new Error("構文木が最後まで無い");
  return state;
}

/** 構文解析を最後まで進める（編集の後。進んだら構文木の変化で blockField が作り直す） */
export function settle(state: EditorState): EditorState {
  ensureSyntaxTree(state, state.doc.length, 10000);
  // 構文木は state の中で進むので、空の transaction で blockField に気づかせる
  return state.update({}).state;
}

export function blocks(state: EditorState): DecoInfo[] {
  return dump(state.field(blockField).decorations, state);
}

/** 部品（widget）の装飾と、その部品 */
export function widgets(state: EditorState): { from: number; to: number; widget: unknown }[] {
  const out: { from: number; to: number; widget: unknown }[] = [];
  const iter = state.field(blockField).decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec as { widget?: unknown };
    if (spec.widget) out.push({ from: iter.from, to: iter.to, widget: spec.widget });
    iter.next();
  }
  return out;
}
