// 2 つの構文木の最上位のブロックの並びを比べ、違いうる範囲を求める（F1。長いノートで、操作のたびに構文木の
// 全体をたどらないため）。ブロック装飾（blockField.ts）と参照の定義の一覧（markdownLink.ts）が使う。
//
// 前の構文木（old。前の文書の上のもの）と今の構文木（new）、その間の文書の変更（changes）から、次のように決める。
// - 最初の変更より前で終わるブロックは変わらない（@lezer/markdown は前から順に解析する）。変更の直前のブロックは
//   変更で伸び縮みしうるので（段落の継続・Setext 見出しの下線など）、両方の構文木で最初の変更より前から始まる
//   最後のブロックの先頭から始める。
// - 最後の変更より後ろでは、前から順に見て、前の構文木の同じ位置（変更でずらした位置）に同じノード名・同じ長さの
//   ブロックがある最初のブロックで終える。最上位のブロックの境目では解析の状態が同じなので、そこから後ろの文字が
//   同じなら、その後ろの解析も同じになる。見つからなければ（例：``` を打って後ろ全体がコードブロックになった）
//   今の構文木の終わりまで。
// - 今の構文木の解析が届いていない位置（構文木の長さより後ろ）は含めない（呼び出し側は覚えたものを残す）。
// - 文書が変わらず構文木だけが変わった（解析が進んだ）ときは、前の構文木の終わりから今の構文木の終わりまで。
//
// - どちらかが解析の失敗の代わりの構文木（safeParser.ts）なら、今の構文木の解析が届いている全体（0 から構文木の
//   終わりまで）。代わりの木は文書全体の長さを持つがブロックを持たないので、通常の局所の編集の前提（変更の前・
//   後ろのブロックは前の木と同じ）が成り立たない。
//
// 部分木のオブジェクトが同じかどうかでは比べない（コードブロックは中の言語の解析を付けるたびに別のオブジェクトに
// なる）。ブロックの中身は、範囲と中の文字が同じなら同じに解析される。
import type { ChangeDesc } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { isFallbackTree } from "../syntax/safeParser";
import type { Span } from "./reveal";

/** 位置 pos より前から始まる最後の最上位のブロック */
function blockBefore(tree: Tree, pos: number): SyntaxNode | null {
  return pos <= 0 ? null : tree.topNode.childBefore(pos);
}

/**
 * 最上位のブロックの並びで違いうる範囲（今の文書の位置）。違いが無いか、今の構文木の解析が届いていない位置
 * だけなら null。
 */
export function changedTopLevelRegion(oldTree: Tree, newTree: Tree, changes: ChangeDesc): Span | null {
  const parsedTo = newTree.length;
  if (isFallbackTree(oldTree) || isFallbackTree(newTree)) {
    if (oldTree === newTree && changes.empty) return null;
    return parsedTo > 0 ? { from: 0, to: parsedTo } : null;
  }
  let firstA: number;
  let lastB: number;
  if (changes.empty) {
    if (oldTree === newTree || newTree.length <= oldTree.length) return null;
    firstA = oldTree.length;
    lastB = newTree.length;
  } else {
    firstA = Infinity;
    lastB = 0;
    changes.iterChangedRanges((fromA, _toA, _fromB, toB) => {
      if (fromA < firstA) firstA = fromA;
      if (toB > lastB) lastB = toB;
    });
  }
  // 最初の変更より前の位置は、前の文書と今の文書で同じ
  let from = firstA;
  for (const b of [blockBefore(oldTree, firstA), blockBefore(newTree, firstA)]) if (b && b.from < from) from = b.from;
  if (from >= parsedTo) return null;

  const delta = changes.newLength - changes.length;
  let to = parsedTo;
  const startAt = Math.max(0, lastB - 1);
  for (let n: SyntaxNode | null = newTree.topNode.childAfter(startAt); n !== null; n = n.nextSibling) {
    if (n.from < lastB || n.from <= from) continue;
    if (n.from >= parsedTo) break;
    const oldFrom = n.from - delta;
    if (oldFrom < 0 || oldFrom >= oldTree.length) break;
    const o = oldTree.topNode.childAfter(oldFrom);
    if (o && o.from === oldFrom && o.name === n.name && o.to - o.from === n.to - n.from && o.to <= oldTree.length) {
      to = n.from;
      break;
    }
  }
  return to > from ? { from, to } : null;
}
