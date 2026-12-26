// 表のブロック装飾（D3、設計書 9.1・9.3・9.3.1、E-06）。
// カーソルが表の外なら表全体を表の部品に置き換える。中（端を含む）に入ったら表全体を記法表示にする。
//
// 部品のセルの中は、登録済みのインライン装飾を記法表示でない文脈で呼んだ結果から組み立てる（TB1。規則は
// インライン装飾の 1 か所にだけ置き、ここは呼ぶだけ）。セルの中の参照形式のリンクは、表の外の定義の変化で
// 古くなるので、isStale で確かめる（設計書 9.3.1 の 6）。
import { Decoration } from "@codemirror/view";
import type { EditorState, Range } from "@codemirror/state";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { collectInlineDecorations } from "../../livepreview";
import type { BlockDecorator } from "../../livepreview";
import { ImageWidget } from "../../widgets/image";
import type { ImageRef } from "../../widgets/image";
import { planInline } from "../../widgets/inlineContent";
import type { InlinePiece } from "../../widgets/inlineContent";
import { TableWidget, readTable } from "../../widgets/table";
import type { TableReference } from "../../widgets/table";
import { linkDefinitions, referenceKey } from "../inline/markdownLink";
import { imageBelowLine, imageRefOf, imageRefreshGeneration } from "./image";

const sourceLine = Decoration.line({ class: "cm-lp-table-src" });

/** node の中の画像のノード（`Image`・`WikiEmbed`）と、その読み取り結果 */
function imagesIn(state: EditorState, node: SyntaxNodeRef): { node: SyntaxNode; ref: ImageRef }[] {
  const out: { node: SyntaxNode; ref: ImageRef }[] = [];
  const cur = node.node.cursor();
  const end = node.to;
  while (cur.next() && cur.from < end) {
    if (cur.name !== "Image" && cur.name !== "WikiEmbed") continue;
    const ref = imageRefOf(cur, state);
    if (ref) out.push({ node: cur.node, ref });
  }
  return out;
}

/**
 * セルの中の組み立ての計画（位置は表の先頭 base からの相対位置）。インライン装飾に、画像の部品（cell）の
 * 置き換えを足して組み立てる（画像の読み取りは画像のブロック装飾と同じ。設計書 9.3.1 の 2）。
 */
export function cellContent(state: EditorState, cell: SyntaxNode, text: string, base: number): InlinePiece[] {
  const decos = collectInlineDecorations(state, cell, false);
  const generation = state.field(imageRefreshGeneration, false) ?? 0;
  for (const { node, ref } of imagesIn(state, cell)) {
    decos.push(Decoration.replace({ widget: new ImageWidget(ref, "cell", generation) }).range(node.from, node.to));
  }
  return planInline(text, cell.from, decos, base);
}

/** 表の中の参照形式のリンクと、今の定義で解決したリンク先 */
function tableReferences(state: EditorState, node: SyntaxNodeRef): TableReference[] {
  const refs: TableReference[] = [];
  let defs: ReadonlyMap<string, string> | null = null;
  const cur = node.node.cursor();
  const end = node.to;
  while (cur.next() && cur.from < end) {
    if (cur.name !== "Link") continue;
    const key = referenceKey(state, cur.node);
    if (key === null) continue;
    defs ??= linkDefinitions(state);
    refs.push({ key, dest: defs.get(key) ?? null });
  }
  return refs;
}

export const tableDecorator: BlockDecorator = {
  name: "table",
  nodes: ["Table"],
  decorate(node, { state, revealed, from, to }) {
    if (revealed) {
      // 記法表示：行に等幅の class だけを付ける（部品は出さない）
      const out: Range<Decoration>[] = [];
      for (let pos = from; pos <= to; ) {
        const line = state.doc.lineAt(pos);
        out.push(sourceLine.range(line.from));
        pos = line.to + 1;
      }
      // 画像は表の外のカーソル行と同じく、画像のある行の下に出す（設計書 9.3.1 の 4）
      for (const { node: image, ref } of imagesIn(state, node)) out.push(imageBelowLine(ref, image, state));
      return out;
    }
    const model = readTable(node, state, from, (cell, text) => cellContent(state, cell, text, from), tableReferences(state, node));
    // 見出しの無い崩れた表は原文のまま
    if (model.header.length === 0) return [];
    return [Decoration.replace({ widget: new TableWidget(model), block: true }).range(from, to)];
  },
  isStale(values, state) {
    for (const v of values) {
      const widget: unknown = (v.spec as { widget?: unknown }).widget;
      if (!(widget instanceof TableWidget) || widget.model.refs.length === 0) continue;
      const defs = linkDefinitions(state);
      if (widget.model.refs.some((r) => (defs.get(r.key) ?? null) !== r.dest)) return true;
    }
    return false;
  },
};
