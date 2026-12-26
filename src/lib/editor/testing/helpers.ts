// エディタのテストの共通部分（テストからだけ使う）。
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import type { EditorState, Extension } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import { createEditorState } from "../setup";
import { sampleDecorations } from "./sampleDecorators";

/** 本体の構成（setup.ts）にテスト用の装飾を入れた状態を作る。 */
export function createState(doc: string, extra: Extension = []): EditorState {
  return createEditorState({
    docId: "test",
    path: "test.md",
    text: doc,
    readOnly: false,
    decorations: [sampleDecorations(), extra],
  });
}

/**
 * 構文木を最後まで作り、その構文木で装飾を計算し直した状態を返す。
 * 先に構文解析を終えてから選択範囲を置く（選択範囲の変更で blockField が計算し直す）。
 * 逆の順にすると、負荷が高いときに最初の構文解析が時間切れで途中までになり、
 * 途中の構文木で計算したブロック装飾が残る（テストがときどき失敗する）。
 */
export function stateOf(doc: string, cursor?: number): EditorState {
  const initial = createState(doc);
  if (!ensureSyntaxTree(initial, initial.doc.length, 5000)) throw new Error("構文解析が終わらない");
  const selection = cursor === undefined ? initial.selection : EditorSelection.cursor(cursor);
  const state = initial.update({ selection }).state;
  if (syntaxTree(state).length < state.doc.length) throw new Error("構文木が最後まで無い");
  return state;
}

export interface DecoInfo {
  from: number;
  to: number;
  /** hide＝部品なしの置き換え、widget＝部品、mark＝文字の装飾、line＝行の装飾 */
  kind: "hide" | "widget" | "mark" | "line";
  cls?: string;
  text: string;
}

/** 装飾を比べやすい形にする */
export function dump(set: DecorationSet, state: EditorState): DecoInfo[] {
  const out: DecoInfo[] = [];
  const iter = set.iter();
  while (iter.value) {
    const v = iter.value;
    const spec = v.spec as { class?: string; widget?: unknown };
    let kind: DecoInfo["kind"];
    if (spec.widget) kind = "widget";
    else if (!v.point) kind = "mark";
    else if (iter.from === iter.to && spec.class !== undefined) kind = "line";
    else kind = "hide";
    out.push({ from: iter.from, to: iter.to, kind, cls: spec.class, text: state.doc.sliceString(iter.from, iter.to) });
    iter.next();
  }
  return out;
}

export function hidden(set: DecorationSet, state: EditorState): string[] {
  return dump(set, state)
    .filter((d) => d.kind === "hide")
    .map((d) => d.text);
}
