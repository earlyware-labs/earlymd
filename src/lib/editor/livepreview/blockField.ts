// ブロック装飾の共通部分（StateField。設計書 9.1）。
//
// 差分更新（D3）：
// - ブロックごとに「どの装飾がどの範囲に何を返したか」（BlockEntry）を覚えておく。装飾の位置は
//   ブロックの先頭からの相対位置で持つので、前のブロックの編集では作り直さず、位置をずらすだけで済む。
// - 作り直すときに構文木をたどるのは、変わったかもしれない範囲だけ（F1。以前は操作のたびに文書全体を
//   たどり、1 MB を超えるノートで入力・カーソル移動が重くなっていた）。変わったかもしれない範囲は次のとおり：
//   - 構文木の最上位のブロックの並びが、前の構文木と違いうる範囲（treeDiff.ts）。構文の変化が編集の範囲の
//     外に及ぶ場合（例：``` を打つと後ろ全体がコードブロックになる）も含む。比べる前の構文木は、解析がいちばん
//     進んでいたもの（BlockState.base）。
//   - 文書の変更の範囲、変更が触れたブロック、IME 変換中にためた範囲（pendingDirty）
//   - 選択範囲が変わりうるときは、前後の選択範囲（記法表示かどうかが変わりうるブロック）
//   範囲は行の境界まで、また範囲に重なる覚えたブロックの全体まで広げる。範囲の外の覚えたブロックは、位置を
//   ずらしてそのまま使う。構文木の解析がまだ届いていない位置（構文木の長さより後ろ）は、覚えたものを残す。
// - 各ブロックで装飾関数（decorate）を呼ぶのは、次のどれかに当たるときだけ：前回に同じブロック（同じ
//   ノード名・範囲・装飾）が無い／変更がブロックに触れた（端を含む）／記法表示かどうかが変わった。
// - 外から全体の作り直しを求められたとき（refreshDecorations、構成の変更、ソース表示の切り替え）は、
//   覚えたものを捨てて全部作り直す（このときは文書全体をたどる）。
// - IME 変換中は計算し直さず、装飾と覚えたブロックの位置をずらすだけ（9.2）。変換中に変更が触れた
//   ブロックは覚えたものから外し、その範囲を「確定後に入れ替える範囲」（pendingDirty）としてためておく
//   （ブロックの記法が消えた場合も、確定後に古い装飾を必ず除くため）。変換中に全体の作り直しが必要に
//   なったとき（refreshDecorations・構成の変更・ソース表示の切り替え）は pendingFull を立て、確定後に
//   全体を作り直す。
import { syntaxTree } from "@codemirror/language";
import { ChangeSet, StateField } from "@codemirror/state";
import type { ChangeDesc, EditorState, Range, Transaction } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import type { DecorationSet } from "@codemirror/view";
import type { SyntaxNodeRef, Tree } from "@lezer/common";
import { compositionEnded, imeComposing } from "./ime";
import { blockDecorators, refreshDecorations, sourceMode } from "./registry";
import type { BlockDecorator } from "./registry";
import { isBlockRevealed } from "./reveal";
import { changedTopLevelRegion } from "./treeDiff";
import type { Span } from "./reveal";
import { buildStats } from "./stats";
import { UntouchedShift } from "../untouchedShift";

/**
 * 変更の数がこれ以上の transaction では、前回の装飾の集合を写像せず、覚えたブロックから集合を組み立て直す
 * （F1。Q4 の 4 章の 4）。CodeMirror の RangeSet.map は、変更が触れる塊の装飾を 1 つずつ変更の先頭から写すので、
 * 文書じゅうに数千の変更がある（リンクの一括書き換え）と、装飾の数×変更の数になる。組み立て直しは装飾の数に比例する。
 */
const REASSEMBLE_MIN_CHANGES = 200;

/** ブロックの先頭からの相対位置で持つ装飾 */
interface RelRange {
  readonly from: number;
  readonly to: number;
  readonly value: Decoration;
}

/** 1 つのブロック（構文ノード × 装飾）について覚えておくもの */
export interface BlockEntry {
  /** 登録された装飾の並び（facet）の中の番号 */
  readonly decorator: number;
  readonly nodeName: string;
  readonly nodeFrom: number;
  readonly nodeTo: number;
  /** ブロックの範囲（記法表示の判定に使ったもの） */
  readonly from: number;
  readonly to: number;
  readonly revealed: boolean;
  /** 装飾がすべてブロックの範囲の中にあるか（差分での入れ替えができるか） */
  readonly contained: boolean;
  /** 装飾（from からの相対位置。from・startSide の順に並べたもの） */
  readonly ranges: readonly RelRange[];
}

export interface BlockState {
  readonly decorations: DecorationSet;
  /**
   * 記法表示になっているブロックの範囲。インライン装飾もこの範囲では記号を隠さない
   * （例：表の中にカーソルがあるとき、表の別の行の `**` も表示する）。
   */
  readonly revealedSpans: readonly Span[];
  /** 差分更新のために覚えておくブロック（文書の順）。 */
  readonly entries: readonly BlockEntry[];
  /** IME 変換中に無効になったブロックの範囲（今の文書の位置）。確定後の作り直しで、この範囲の装飾を入れ替える */
  readonly pendingDirty: readonly Span[];
  /** IME 変換中に全体の作り直しが必要になった（確定後に全体を作り直す） */
  readonly pendingFull: boolean;
  /**
   * 覚えたブロックの元にした構文木のうち、いちばん解析が進んでいたもの（base.tree）と、その後の文書の変更
   * （base.changes。base.tree の文書から今の文書への変更）。変わったかもしれない範囲は、今の構文木をこれと比べて
   * 決める（F1）。解析の途中の短い構文木と比べると、解析が進んだときに、前から分かっていた範囲まで変わったと
   * 見なしてたどり直してしまうため。ブロック装飾が無いときは null。
   */
  readonly base: TreeBase | null;
}

interface TreeBase {
  readonly tree: Tree;
  readonly changes: ChangeDesc;
}

const EMPTY: BlockState = {
  decorations: Decoration.none,
  revealedSpans: [],
  entries: [],
  pendingDirty: [],
  pendingFull: false,
  base: null,
};

/** 今の構文木を base にする */
function freshBase(state: EditorState): TreeBase {
  return { tree: syntaxTree(state), changes: ChangeSet.empty(state.doc.length).desc };
}

/** base に変更を足す */
function composeBase(base: TreeBase | null, changes: ChangeDesc): TreeBase | null {
  return base === null || changes.empty ? base : { tree: base.tree, changes: base.changes.composeDesc(changes) };
}

/**
 * 差分更新の後の base：今の構文木の解析が base（写像した長さ）以上に進んでいれば今の構文木、
 * そうでなければ（解析の途中で短い）前の base に変更を足したもの。
 */
function nextBase(base: TreeBase, state: EditorState): TreeBase {
  const tree = syntaxTree(state);
  if (tree === base.tree) return base.changes.empty ? base : freshBase(state);
  return tree.length >= base.changes.mapPos(base.tree.length, 1) ? freshBase(state) : base;
}

function entryKey(decorator: number, name: string, from: number, to: number): string {
  return `${decorator}:${name}:${from}:${to}`;
}

function byPosition(a: Range<Decoration>, b: Range<Decoration>): number {
  return a.from - b.from || a.value.startSide - b.value.startSide;
}

/** ブロックをたどった結果 */
interface Collected {
  readonly entries: readonly BlockEntry[];
  /** 今回、装飾関数を呼んで作ったブロック */
  readonly fresh: ReadonlySet<BlockEntry>;
}

type DecoratorIndex = ReadonlyMap<string, readonly { d: BlockDecorator; index: number }[]>;

/** ノード名 → 登録された装飾。装飾が無い（ソース表示・登録なし）なら null */
function decoratorIndex(state: EditorState): DecoratorIndex | null {
  if (state.field(sourceMode, false)) return null;
  const decorators = state.facet(blockDecorators);
  if (decorators.length === 0) return null;
  const byNode = new Map<string, { d: BlockDecorator; index: number }[]>();
  decorators.forEach((d, index) => {
    for (const n of d.nodes) byNode.set(n, [...(byNode.get(n) ?? []), { d, index }]);
  });
  return byNode;
}

/**
 * 構文木をたどってブロックを集める。`ranges`（並べて重ならないもの）を渡せば、その範囲に重なるノードだけを見る。
 * `previous`（今の文書に写像済み）に同じブロックがあれば使い回し、無ければ装飾関数を呼ぶ。
 */
function walk(
  state: EditorState,
  byNode: DecoratorIndex,
  previous: readonly BlockEntry[],
  ranges: readonly Span[] | null,
): Collected {
  const reusable = new Map<string, BlockEntry>();
  for (const e of previous) reusable.set(entryKey(e.decorator, e.nodeName, e.nodeFrom, e.nodeTo), e);

  const entries: BlockEntry[] = [];
  const fresh = new Set<BlockEntry>();
  // 範囲の境目にまたがるノードを 2 度数えないため（範囲を渡したときだけ使う）
  const seen = new Set<string>();
  const enter = (node: SyntaxNodeRef): false | undefined => {
    buildStats.blockVisited++;
    const list = byNode.get(node.name);
    if (!list) return undefined;
    if (ranges !== null) {
      const key = `${node.name}:${node.from}:${node.to}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
    for (const { d, index } of list) {
      const range = d.blockRange
        ? d.blockRange(node, state)
        : { from: state.doc.lineAt(node.from).from, to: state.doc.lineAt(node.to).to };
      const revealed = isBlockRevealed(state, range.from, range.to);
      const old = reusable.get(entryKey(index, node.name, node.from, node.to));
      if (old && old.from === range.from && old.to === range.to && old.revealed === revealed) {
        entries.push(old);
        continue;
      }
      buildStats.blockDecorate++;
      const ranges = [...d.decorate(node, { state, revealed, from: range.from, to: range.to })].sort(byPosition);
      const entry: BlockEntry = {
        decorator: index,
        nodeName: node.name,
        nodeFrom: node.from,
        nodeTo: node.to,
        from: range.from,
        to: range.to,
        revealed,
        contained: ranges.every((r) => r.from >= range.from && r.to <= range.to),
        ranges: ranges.map((r) => ({ from: r.from - range.from, to: r.to - range.from, value: r.value })),
      };
      entries.push(entry);
      fresh.add(entry);
    }
    // ブロックの中にブロックは置かない（表の中の表などは扱わない）
    return false;
  };
  const tree = syntaxTree(state);
  if (ranges === null) tree.iterate({ enter });
  else for (const r of ranges) tree.iterate({ from: r.from, to: r.to, enter });
  buildStats.block++;
  return { entries, fresh };
}

/** 文書全体をたどってブロックを集める。装飾が無い（ソース表示・登録なし）なら null */
function collect(state: EditorState, previous: readonly BlockEntry[]): Collected | null {
  const byNode = decoratorIndex(state);
  return byNode === null ? null : walk(state, byNode, previous, null);
}

/**
 * 文書全体のブロック装飾を計算する。DOM に依存しないので単体テストできる。
 * `previous` を渡すと、変わっていないブロックはその装飾を使い回す（装飾関数を呼ばない）。
 * `previous` の位置は今の文書に合わせて写像済みであること（mapEntries）。
 */
export function buildBlockState(state: EditorState, previous: readonly BlockEntry[] = []): BlockState {
  const c = collect(state, previous);
  return c === null ? EMPTY : assemble(c.entries, freshBase(state));
}

function absolute(e: BlockEntry, out: Range<Decoration>[]): void {
  for (const r of e.ranges) out.push(r.value.range(e.from + r.from, e.from + r.to));
}

function revealedOf(entries: readonly BlockEntry[]): Span[] {
  const spans: Span[] = [];
  for (const e of entries) if (e.revealed) spans.push({ from: e.from, to: e.to });
  return spans;
}

/** 覚えたブロックから装飾の集合を組み立てる */
function assemble(entries: readonly BlockEntry[], base: TreeBase): BlockState {
  const out: Range<Decoration>[] = [];
  for (const e of entries) absolute(e, out);
  let sorted = true;
  for (let i = 1; i < out.length && sorted; i++) if (byPosition(out[i - 1], out[i]) > 0) sorted = false;
  // ブロックは重ならず文書の順に並ぶので、通常は並べ替え不要。登録した装飾が範囲の外に
  // 装飾を返した場合だけ並べ替える。
  return {
    decorations: Decoration.set(out, !sorted),
    revealedSpans: revealedOf(entries),
    entries,
    pendingDirty: [],
    pendingFull: false,
    base,
  };
}

/** 重なる・接する範囲をまとめ、順に並べる */
function mergeSpans(spans: Span[]): Span[] {
  spans.sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last !== undefined && s.from <= last.to + 1) out[out.length - 1] = { from: last.from, to: Math.max(last.to, s.to) };
    else out.push({ from: s.from, to: s.to });
  }
  return out;
}

// ───────────── 変わったかもしれない範囲（F1） ─────────────

/** ブロックが関わる範囲（記法表示の判定の範囲とノードの範囲を合わせたもの） */
function extentOf(e: BlockEntry): Span {
  return { from: Math.min(e.from, e.nodeFrom), to: Math.max(e.to, e.nodeTo) };
}

/** 範囲（並べて重ならないもの）のうち、終わりが pos 以上の最初のものの添字。二分探索 */
function firstEndingAtOrAfter(spans: readonly Span[], pos: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].to < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 範囲（並べて重ならないもの）のどれかに重なる（端を含む）か */
function hitsAny(spans: readonly Span[], r: Span): boolean {
  const i = firstEndingAtOrAfter(spans, r.from);
  return i < spans.length && spans[i].from <= r.to;
}

/** r が、重なる範囲（並べて重ならないもの）からはみ出しているか */
function sticksOut(spans: readonly Span[], r: Span): boolean {
  for (let i = firstEndingAtOrAfter(spans, r.from); i < spans.length && spans[i].from <= r.to; i++) {
    if (r.from < spans[i].from || r.to > spans[i].to) return true;
  }
  return false;
}

/** 構文木の解析を当てにできる範囲の終わり（文末まで届いていなければ、最後の最上位のブロックの先頭） */
function reliableEnd(state: EditorState): number {
  const tree = syntaxTree(state);
  if (tree.length >= state.doc.length) return state.doc.length;
  return tree.topNode.lastChild?.from ?? 0;
}

/** 変わったかもしれない範囲（今の文書の位置。広げる前）。base は今の文書まで変更を足したもの */
function dirtySpans(value: BlockState, tr: Transaction, base: TreeBase): Span[] {
  const changes = tr.changes;
  const spans: Span[] = [...mapSpans(value.pendingDirty, changes), ...touchedSpans(value.entries, changes)];
  changes.iterChangedRanges((_fromA, _toA, fromB, toB) => spans.push({ from: fromB, to: toB }));
  const newTree = syntaxTree(tr.state);
  if (base.tree !== newTree || !base.changes.empty) {
    const region = changedTopLevelRegion(base.tree, newTree, base.changes);
    if (region) spans.push(region);
  }
  // 記法表示かどうかが変わりうるブロック：前回の作り直しで記法表示にしたブロックと、今の選択範囲に触れるブロック
  // （IME 変換中に選択範囲が動いた場合も、確定後の作り直しで直す）
  spans.push(...mapSpans(value.revealedSpans, changes));
  for (const r of tr.state.selection.ranges) spans.push({ from: r.from, to: r.to });
  return spans;
}

/**
 * 範囲を行の境界まで、また重なる覚えたブロックの全体まで広げ、まとめて並べる。
 * 広げた結果がさらに別のブロックに重なれば、はみ出さなくなるまで繰り返す。
 */
function expandSpans(state: EditorState, spans: readonly Span[], kept: readonly BlockEntry[]): Span[] {
  const doc = state.doc;
  let out = mergeSpans(
    spans.map((s) => {
      const from = Math.max(0, Math.min(s.from, doc.length));
      const to = Math.max(from, Math.min(s.to, doc.length));
      return { from: doc.lineAt(from).from, to: doc.lineAt(to).to };
    }),
  );
  for (;;) {
    const more: Span[] = [];
    for (const e of kept) {
      const r = extentOf(e);
      if (hitsAny(out, r) && sticksOut(out, r)) more.push(r);
    }
    if (more.length === 0) return out;
    out = mergeSpans([...out, ...more]);
  }
}

function sameSpans(a: readonly Span[], b: readonly Span[]): boolean {
  return a.length === b.length && a.every((s, i) => s.from === b[i].from && s.to === b[i].to);
}

/**
 * 変わったかもしれない範囲だけをたどってブロックを集め、範囲の外の覚えたブロック（写像済み）と合わせる。
 * 範囲の中の覚えたブロックで、たどって見つからなかったもの（消えたブロック）は外れる。
 * 装飾が無い（ソース表示・登録なし）なら null。
 */
function collectChanged(state: EditorState, kept: readonly BlockEntry[], spans: readonly Span[]): Collected | null {
  const byNode = decoratorIndex(state);
  if (byNode === null) return null;
  if (spans.length === 0) return { entries: kept, fresh: new Set() };
  let ranges = expandSpans(state, spans, kept);
  for (;;) {
    const inside = kept.filter((e) => hitsAny(ranges, extentOf(e)));
    const c = walk(state, byNode, inside, ranges);
    // 見つけたブロックが範囲からはみ出して、範囲の外の覚えたブロックに重なりうるなら、広げてたどり直す
    const extra: Span[] = [];
    for (const e of c.entries) if (sticksOut(ranges, extentOf(e))) extra.push(extentOf(e));
    const widened = extra.length > 0 ? expandSpans(state, [...ranges, ...extra], kept) : ranges;
    if (sameSpans(widened, ranges)) {
      const outside = kept.filter((e) => !hitsAny(ranges, extentOf(e)));
      return { entries: mergeEntries(outside, c.entries), fresh: c.fresh };
    }
    ranges = widened;
  }
}

/** 文書の順（ノードの位置、同じノードなら登録の順）に 2 つの並びを合わせる */
function mergeEntries(a: readonly BlockEntry[], b: readonly BlockEntry[]): BlockEntry[] {
  const out: BlockEntry[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    if (y === undefined || (x !== undefined && (x.nodeFrom - y.nodeFrom || x.decorator - y.decorator) <= 0)) {
      out.push(x);
      i++;
    } else {
      out.push(y);
      j++;
    }
  }
  return out;
}

/**
 * 差分更新：前回の装飾の集合を写像し、変わったブロックの範囲だけ装飾を入れ替える。
 * 変わらない部分は前回の集合の塊をそのまま共有するので、組み立て直しも、画面側の比較（RangeSet.compare）も軽い。
 */
function updateIncrementally(value: BlockState, tr: Transaction): BlockState {
  const changes = tr.changes;
  const shift = new UntouchedShift(changes);
  const { kept, stale } = dropStale(mapEntries(value.entries, changes, shift), tr);
  const base = composeBase(value.base, changes) ?? freshBase(tr.state);
  // 解析が届いていない位置（解析の途中の構文木では、最後のブロックも途中で切れうるので、その先頭から後ろ）の
  // 範囲は、今はたどれない。pendingDirty に回し、解析が届いた後の作り直しで処理する（そこにある覚えたブロックは
  // それまで残す）
  const within: Span[] = [];
  const beyond: Span[] = [];
  const reliableTo = reliableEnd(tr.state);
  for (const s of [...dirtySpans(value, tr, base), ...stale]) {
    if (s.to <= reliableTo) within.push(s);
    else {
      if (s.from < reliableTo) within.push({ from: s.from, to: reliableTo });
      beyond.push({ from: Math.max(s.from, reliableTo), to: s.to });
    }
  }
  const c = collectChanged(tr.state, kept, within);
  if (c === null) return EMPTY;
  const after = nextBase(base, tr.state);
  // 範囲の外に装飾を返す登録があれば、部分的な入れ替えはできないので全体を組み立てる
  if (c.entries.some((e) => !e.contained)) return assemble(c.entries, after);
  // 変更が多ければ、写像（変更の数に比例）より組み立て直しが速い。解析待ちの範囲は覚えたまま回す
  if (shift.size >= REASSEMBLE_MIN_CHANGES) return { ...assemble(c.entries, after), pendingDirty: mergeSpans(beyond) };

  // 入れ替える範囲：変換中に無効になったブロック・変更が触れて捨てたブロック（写像した範囲）・
  // 今回使わなかったブロック・新しく作ったブロック
  const dirty: Span[] = [...mapSpans(value.pendingDirty, changes), ...touchedSpans(value.entries, changes, shift), ...stale];
  const keptSet = new Set(kept);
  const used = new Set(c.entries);
  for (const e of keptSet) if (!used.has(e)) dirty.push({ from: e.from, to: e.to });
  for (const e of c.fresh) dirty.push({ from: e.from, to: e.to });

  const mapped = value.decorations.map(changes);
  const done = {
    revealedSpans: revealedOf(c.entries),
    entries: c.entries,
    pendingDirty: mergeSpans(beyond),
    pendingFull: false,
    base: after,
  };
  if (dirty.length === 0) return { decorations: mapped, ...done };
  // 入れ替える範囲は、重なるブロックの全体まで広げる（範囲の中の装飾を消して、重なるブロックの装飾を足すので、
  // ブロックの一部だけが範囲に入ると、範囲の外の装飾が二重になる。解析待ちで回した範囲はブロックの境目と揃わない）
  let regions = mergeSpans(dirty);
  for (;;) {
    const more: Span[] = [];
    for (const e of c.entries) if (hitsAny(regions, e) && sticksOut(regions, e)) more.push({ from: e.from, to: e.to });
    if (more.length === 0) break;
    regions = mergeSpans([...regions, ...more]);
  }
  const inRegion = (pos: number): boolean => hitsAny(regions, { from: pos, to: pos });
  const add: Range<Decoration>[] = [];
  for (const e of c.entries) if (hitsAny(regions, { from: e.from, to: e.to })) absolute(e, add);
  const decorations = mapped.update({
    filter: (from) => !inRegion(from),
    filterFrom: regions[0].from,
    filterTo: regions[regions.length - 1].to,
    add,
    sort: true,
  });
  return { decorations, ...done };
}

/**
 * 使い回そうとしたブロックのうち、装飾が古くなったと答えたもの（BlockDecorator.isStale）を外す（設計書 9.3.1 の 6）。
 * 外したブロックの範囲は、変わったかもしれない範囲として作り直す（差分更新でたどる範囲の外のブロックも問う）。
 * 問うのは文書か構文木が変わった transaction と、IME の変換の終了（effect だけのことがある）だけ。
 * 構文木の解析が届いていない位置のブロックは問わずに残す（今は作り直せないので、外すと装飾が消える）。解析が
 * 進めば構文木が変わるので、そのときに問い直す。
 */
function dropStale(entries: readonly BlockEntry[], tr: Transaction): { kept: readonly BlockEntry[]; stale: Span[] } {
  const stale: Span[] = [];
  if (!tr.docChanged && syntaxTree(tr.state) === syntaxTree(tr.startState) && !compositionEnded(tr)) {
    return { kept: entries, stale };
  }
  const decorators = tr.state.facet(blockDecorators);
  if (!decorators.some((d) => d.isStale)) return { kept: entries, stale };
  const kept: BlockEntry[] = [];
  const reliableTo = reliableEnd(tr.state);
  for (const e of entries) {
    const d = decorators[e.decorator];
    if (extentOf(e).to <= reliableTo && d?.isStale?.(e.ranges.map((r) => r.value), tr.state)) stale.push({ from: e.from, to: e.to });
    else kept.push(e);
  }
  return stale.length === 0 ? { kept: entries, stale } : { kept, stale };
}

function mapSpans(spans: readonly Span[], changes: ChangeDesc): Span[] {
  return spans.map((s) => ({ from: changes.mapPos(s.from, -1), to: changes.mapPos(s.to, 1) }));
}

/** 変更が触れた（端を含む）ブロックの範囲を、変更後の位置に写像したもの */
function touchedSpans(entries: readonly BlockEntry[], changes: ChangeDesc, shift = new UntouchedShift(changes)): Span[] {
  if (changes.empty) return [];
  const out: Span[] = [];
  for (const e of entries) {
    if (shift.shift(e.from, e.to) === null) out.push({ from: changes.mapPos(e.from, -1), to: changes.mapPos(e.to, 1) });
  }
  return out;
}

/**
 * 覚えたブロックの位置を変更に合わせてずらす。変更が触れた（端を含む）ブロックは、
 * 中の相対位置が変わりうるので捨てる（次の作り直しで計算する）。
 */
export function mapEntries(
  entries: readonly BlockEntry[],
  changes: ChangeDesc,
  shift = new UntouchedShift(changes),
): readonly BlockEntry[] {
  if (changes.empty) return entries;
  const out: BlockEntry[] = [];
  for (const e of entries) {
    // touchesRange・mapPos を 1 つずつ呼ぶと、変更の数に比例する（UntouchedShift）
    const delta = shift.shift(e.from, e.to);
    if (delta === null) continue;
    out.push(
      delta === 0
        ? e
        : { ...e, from: e.from + delta, to: e.to + delta, nodeFrom: e.nodeFrom + delta, nodeTo: e.nodeTo + delta },
    );
  }
  return out;
}

/**
 * 計算し直さずに位置だけずらす（IME 変換中など）。変更が触れて捨てたブロックの範囲は pendingDirty にためる。
 * `deferFull` が true なら、全体の作り直しが必要になったことを覚えておく（確定後に行う）。
 */
function mapState(value: BlockState, changes: ChangeDesc, deferFull = false): BlockState {
  const pendingFull = value.pendingFull || deferFull;
  if (changes.empty) return pendingFull === value.pendingFull ? value : { ...value, pendingFull };
  const shift = new UntouchedShift(changes);
  return {
    decorations: value.decorations.map(changes),
    revealedSpans: mapSpans(value.revealedSpans, changes),
    entries: mapEntries(value.entries, changes, shift),
    pendingDirty: [...mapSpans(value.pendingDirty, changes), ...touchedSpans(value.entries, changes, shift)],
    pendingFull,
    base: composeBase(value.base, changes),
  };
}

/** 覚えたものを捨てて全部作り直すべきか（外部の情報・構成・表示モードが変わった） */
function needsFullRebuild(tr: Transaction): boolean {
  if (tr.reconfigured) return true;
  if (tr.startState.field(sourceMode, false) !== tr.state.field(sourceMode, false)) return true;
  return tr.effects.some((e) => e.is(refreshDecorations));
}

function needsRebuild(tr: Transaction): boolean {
  if (tr.docChanged || tr.selection !== undefined) return true;
  if (syntaxTree(tr.state) !== syntaxTree(tr.startState)) return true;
  return compositionEnded(tr);
}

export const blockField = StateField.define<BlockState>({
  create: (state) => buildBlockState(state),
  update(value, tr) {
    // IME 変換中は計算し直さず、位置だけずらす（9.2）。全体の作り直しの要求は確定後まで覚えておく
    if (tr.state.field(imeComposing, false)) return mapState(value, tr.changes, needsFullRebuild(tr));
    if (needsFullRebuild(tr) || value.pendingFull) return buildBlockState(tr.state);
    if (needsRebuild(tr)) return updateIncrementally(value, tr);
    return mapState(value, tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decorations),
});

/** 記法表示になっているブロックの範囲（ブロック装飾が無ければ空） */
export function revealedBlockSpans(state: EditorState): readonly Span[] {
  return state.field(blockField, false)?.revealedSpans ?? [];
}
