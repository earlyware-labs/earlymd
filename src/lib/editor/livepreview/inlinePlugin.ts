// インライン装飾の共通部分（ViewPlugin）。
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Range } from "@codemirror/state";
import type { SyntaxNode, SyntaxNodeRef } from "@lezer/common";
import { Decoration, ViewPlugin } from "@codemirror/view";
import type { DecorationSet, EditorView, ViewUpdate } from "@codemirror/view";
import { revealedBlockSpans } from "./blockField";
import { compositionEnded, imeComposing } from "./ime";
import { inlineDecorators, refreshDecorations, sourceMode } from "./registry";
import type { DecorateContext, InlineDecorator } from "./registry";
import { selectionLineSpans, touches } from "./reveal";
import type { Span } from "./reveal";
import { buildStats } from "./stats";

function indexByNode<T extends { readonly nodes: readonly string[] }>(list: readonly T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const d of list) {
    for (const n of d.nodes) {
      const arr = map.get(n);
      if (arr) arr.push(d);
      else map.set(n, [d]);
    }
  }
  return map;
}

/**
 * ViewPlugin から出してよい装飾か。行をまたぐ置き換えと block: true の装飾は
 * CodeMirror が例外を出す（"Block decorations may not be specified via plugins" など）ので落とす。
 */
export function isAllowedInPlugin(state: EditorState, r: Range<Decoration>): boolean {
  if (!r.value.point) return true;
  if ((r.value.spec as { block?: unknown }).block) return false;
  return state.doc.lineAt(r.from).number === state.doc.lineAt(r.to).number;
}

/**
 * 指定範囲（通常は画面に見えている範囲）のインライン装飾を計算する。
 * DOM に依存しないので単体テストできる。
 */
export function buildInlineDecorations(state: EditorState, ranges: readonly Span[]): DecorationSet {
  if (state.field(sourceMode, false)) return Decoration.none;
  const byNode = indexByNode<InlineDecorator>(state.facet(inlineDecorators));
  if (byNode.size === 0) return Decoration.none;
  // カーソルのある行に加えて、記法表示中のブロックの範囲でも記号を隠さない
  const revealSpans = [...selectionLineSpans(state), ...revealedBlockSpans(state)];
  const out: Range<Decoration>[] = [];
  for (const range of ranges) {
    for (const r of runInlineDecorators(state, byNode, range, (from, to) => touches(revealSpans, from, to), range)) {
      if (isAllowedInPlugin(state, r)) out.push(r);
    }
  }
  buildStats.inline++;
  return Decoration.set(out, true);
}

/** 範囲 range に重なる構文ノードに、登録された装飾を呼ぶ（ViewPlugin と表の部品で共有。設計書 9.3.1 の 2）。 */
function runInlineDecorators(
  state: EditorState,
  byNode: ReadonlyMap<string, readonly InlineDecorator[]>,
  range: Span,
  revealed: (from: number, to: number) => boolean,
  visible: Span | undefined,
): Range<Decoration>[] {
  const out: Range<Decoration>[] = [];
  syntaxTree(state).iterate({
    from: range.from,
    to: range.to,
    enter(node) {
      decorateNode(byNode, node, () => ({ state, revealed: revealed(node.from, node.to), visible }), out);
    },
  });
  return out;
}

/** 1 つのノードに、そのノード名の装飾を呼ぶ（ViewPlugin と表のセルの組み立てで共有する呼び出し方） */
function decorateNode(
  byNode: ReadonlyMap<string, readonly InlineDecorator[]>,
  node: SyntaxNodeRef,
  ctx: () => DecorateContext,
  out: Range<Decoration>[],
): void {
  const list = byNode.get(node.name);
  if (!list) return;
  const c = ctx();
  for (const d of list) for (const r of d.decorate(node, c)) out.push(r);
}

const byNodeCache = new WeakMap<readonly InlineDecorator[], Map<string, InlineDecorator[]>>();

/**
 * 構文ノード node とその中のノードに、登録されたインライン装飾を呼んだ結果（表のセルの中の組み立てに使う。
 * 設計書 9.3.1 の 2）。ソース表示でも装飾を返す（呼ぶ側が判断する）。node の範囲からはみ出す装飾は除く。
 * 並びは from の順。表の行が多くても、たどるのは node の中だけ。
 */
export function collectInlineDecorations(state: EditorState, node: SyntaxNode, revealed: boolean): Range<Decoration>[] {
  const list = state.facet(inlineDecorators);
  let byNode = byNodeCache.get(list);
  if (!byNode) {
    byNode = indexByNode<InlineDecorator>(list);
    byNodeCache.set(list, byNode);
  }
  const out: Range<Decoration>[] = [];
  if (byNode.size === 0) return out;
  const ctx = (): DecorateContext => ({ state, revealed, visible: undefined });
  const cursor = node.cursor();
  const { from, to } = node;
  const found: Range<Decoration>[] = [];
  // node の部分木だけを前順にたどる（node に戻ったら終わり）
  const atRoot = (): boolean => cursor.from === from && cursor.to === to && cursor.type === node.type;
  for (;;) {
    decorateNode(byNode, cursor, ctx, found);
    if (cursor.firstChild()) continue;
    for (;;) {
      if (atRoot()) return finish();
      if (cursor.nextSibling()) break;
      if (!cursor.parent()) return finish();
    }
  }

  function finish(): Range<Decoration>[] {
    for (const r of found) if (r.from >= from && r.to <= to) out.push(r);
    return out.sort(byPos);
  }
}

function byPos(a: Range<Decoration>, b: Range<Decoration>): number {
  return a.from - b.from || a.value.startSide - b.value.startSide;
}

/** 作り直しが必要な更新か（変換中は呼ばれない） */
function needsRebuild(u: ViewUpdate): boolean {
  if (u.docChanged || u.viewportChanged || u.selectionSet) return true;
  if (syntaxTree(u.state) !== syntaxTree(u.startState)) return true;
  if (u.startState.facet(inlineDecorators) !== u.state.facet(inlineDecorators)) return true;
  return u.transactions.some(
    (tr) =>
      compositionEnded(tr) ||
      tr.effects.some((e) => e.is(refreshDecorations)) ||
      tr.startState.field(sourceMode, false) !== tr.state.field(sourceMode, false),
  );
}

export const inlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildInlineDecorations(view.state, view.visibleRanges);
    }

    update(u: ViewUpdate): void {
      // IME 変換中は計算し直さず、文書の変更に合わせて位置だけずらす（9.2）
      if (u.state.field(imeComposing) || u.view.compositionStarted) {
        this.decorations = this.decorations.map(u.changes);
        return;
      }
      if (needsRebuild(u)) {
        this.decorations = buildInlineDecorations(u.state, u.view.visibleRanges);
      } else if (u.docChanged) {
        this.decorations = this.decorations.map(u.changes);
      }
    }
  },
  { decorations: (v) => v.decorations },
);
