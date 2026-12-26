// インライン装飾の結果を、部品の中の要素に写す（TB1、設計書 9.3.1 の 2）。
//
// 表のセルの中は CodeMirror の行ではないので、インライン装飾（ViewPlugin）が届かない。そこで、同じ装飾関数が
// 返した装飾の並び（collectInlineDecorations）から、次の規則で要素を組み立てる。規則（何を隠すか・どの class を
// 付けるか）は装飾関数の側にだけあり、ここは並びを写すだけ。
// - 文字は textContent で入れ、HTML として解釈しない（設計書 6.3）。
// - 文字の装飾（mark）は装飾ごとに要素を 1 つ作り、範囲の包含に従って入れ子にする（CodeMirror の中と同じ。
//   1 つの要素に class をまとめると、取り消し線と下線の text-decoration が打ち消し合う）。範囲が交差するときだけ、
//   内側の装飾を境目で分ける。
// - 部品なしの置き換え（記号を隠す）は、外側の装飾の要素を分けずに、その文字を出さないだけ。
// - 部品付きの置き換えは、その部品の toDOM を置く（部品は posAtDOM に頼らないこと。位置は data-pos で渡す）。
// - 行の装飾（Decoration.line）は使わない。
// - 文字を直接持つ要素に、基準の位置（表の先頭）からの相対位置 data-pos を付ける（クリックに使う）。
import type { Range } from "@codemirror/state";
import type { Decoration, EditorView, WidgetType } from "@codemirror/view";

/** 組み立ての計画の 1 つ。位置は基準の位置からの相対位置。 */
export type InlinePiece =
  | { readonly kind: "text"; readonly text: string; readonly pos: number }
  | {
      readonly kind: "mark";
      readonly cls: string;
      readonly attrs: Readonly<Record<string, string>> | null;
      readonly tag: string | null;
      readonly children: readonly InlinePiece[];
    }
  | { readonly kind: "widget"; readonly widget: WidgetType; readonly pos: number };

interface MarkSpan {
  readonly from: number;
  readonly to: number;
  readonly cls: string;
  readonly attrs: Readonly<Record<string, string>> | null;
  readonly tag: string | null;
}

interface ReplaceSpan {
  readonly from: number;
  readonly to: number;
  readonly widget: WidgetType | null;
}

interface MarkSpec {
  readonly class?: string;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly tagName?: string;
}

/** 外側から先に並べる（始まりの早い順、同じなら長い順。同じ範囲なら元の順） */
function outerFirst(a: MarkSpan, b: MarkSpan): number {
  return a.from - b.from || b.to - a.to;
}

/**
 * text（文書の from〜from+text.length の文字列）に装飾の並び decos を当てはめた計画を作る。
 * base は相対位置の基準（表の先頭）。範囲の外の装飾・行の装飾は使わない。
 */
export function planInline(text: string, from: number, decos: readonly Range<Decoration>[], base: number): InlinePiece[] {
  const to = from + text.length;
  const marks: MarkSpan[] = [];
  const replaces: ReplaceSpan[] = [];
  for (const r of decos) {
    if (r.from < from || r.to > to) continue;
    const spec = r.value.spec as MarkSpec & { widget?: WidgetType };
    if (r.value.point) {
      // 点の部品（Decoration.widget）は置き換えでないので扱わない。置き換えだけ
      if (r.to > r.from || spec.widget) replaces.push({ from: r.from, to: r.to, widget: spec.widget ?? null });
    } else if (r.to > r.from && (spec.class || spec.attributes || spec.tagName)) {
      marks.push({ from: r.from, to: r.to, cls: spec.class ?? "", attrs: spec.attributes ?? null, tag: spec.tagName ?? null });
    }
  }
  // 置き換えどうしが重なれば先のものを優先する（CodeMirror も重なる置き換えは片方だけを使う）
  replaces.sort((a, b) => a.from - b.from || b.to - a.to);
  const usedReplaces: ReplaceSpan[] = [];
  let end = -1;
  for (const r of replaces) {
    if (r.from < end) continue;
    usedReplaces.push(r);
    end = Math.max(end, r.to);
  }
  marks.sort(outerFirst);
  const slice = (a: number, b: number): string => text.slice(a - from, b - from);

  /** a〜b の、装飾の要素の無い中身（置き換えを当てはめた文字と部品） */
  const leaf = (a: number, b: number, out: InlinePiece[]): void => {
    let pos = a;
    for (const r of usedReplaces) {
      if (r.from >= b) break;
      // a より前に終わるもの（長さ 0 のものは a より前にあるもの）は済んでいる
      if (r.from === r.to ? r.from < a : r.to <= a) continue;
      if (r.from > pos) out.push({ kind: "text", text: slice(pos, r.from), pos: pos - base });
      // 部品は始まりがこの範囲にあるときだけ置く（装飾の境目で分かれても 1 度だけ）
      if (r.widget && r.from >= a) out.push({ kind: "widget", widget: r.widget, pos: r.from - base });
      pos = Math.max(pos, Math.min(r.to, b));
    }
    if (b > pos) out.push({ kind: "text", text: slice(pos, b), pos: pos - base });
  };

  const build = (a: number, b: number, list: MarkSpan[]): InlinePiece[] => {
    const out: InlinePiece[] = [];
    let pos = a;
    let rest = list;
    while (rest.length > 0) {
      const [m, ...others] = rest;
      if (m.from > pos) leaf(pos, m.from, out);
      const inner: MarkSpan[] = [];
      const after: MarkSpan[] = [];
      for (const o of others) {
        if (o.from >= m.to) after.push(o);
        else if (o.to <= m.to) inner.push(o);
        else {
          // 交差：内側の装飾を m の終わりで分ける
          inner.push({ ...o, to: m.to });
          after.push({ ...o, from: m.to });
        }
      }
      const children = build(Math.max(m.from, pos), m.to, inner);
      if (children.length > 0) out.push({ kind: "mark", cls: m.cls, attrs: m.attrs, tag: m.tag, children });
      pos = Math.max(pos, m.to);
      rest = after.filter((o) => o.to > o.from).sort(outerFirst);
    }
    if (b > pos) leaf(pos, b, out);
    return out;
  };
  return build(from, to, marks);
}

/** 計画の中の部品（高さの見積もりなどに使う） */
export function widgetsOf(pieces: readonly InlinePiece[]): WidgetType[] {
  const out: WidgetType[] = [];
  const walk = (list: readonly InlinePiece[]): void => {
    for (const p of list) {
      if (p.kind === "widget") out.push(p.widget);
      else if (p.kind === "mark") walk(p.children);
    }
  };
  walk(pieces);
  return out;
}

function sameAttrs(a: Readonly<Record<string, string>> | null, b: Readonly<Record<string, string>> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/** 2 つの計画が同じか（部品は eq で比べる） */
export function samePieces(a: readonly InlinePiece[], b: readonly InlinePiece[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.kind === "text") {
      if (y.kind !== "text" || x.text !== y.text || x.pos !== y.pos) return false;
    } else if (x.kind === "mark") {
      if (y.kind !== "mark" || x.cls !== y.cls || x.tag !== y.tag || !sameAttrs(x.attrs, y.attrs)) return false;
      if (!samePieces(x.children, y.children)) return false;
    } else {
      if (y.kind !== "widget" || x.pos !== y.pos || x.widget.constructor !== y.widget.constructor || !x.widget.eq(y.widget)) {
        return false;
      }
    }
  }
  return true;
}

/** 計画から要素を作って parent に足す */
export function renderInline(pieces: readonly InlinePiece[], parent: HTMLElement, view: EditorView): void {
  for (const p of pieces) {
    if (p.kind === "text") {
      const span = document.createElement("span");
      span.textContent = p.text;
      span.dataset.pos = String(p.pos);
      parent.appendChild(span);
    } else if (p.kind === "mark") {
      const el = document.createElement(p.tag ?? "span");
      if (p.cls) el.className = p.cls;
      if (p.attrs) for (const [k, v] of Object.entries(p.attrs)) el.setAttribute(k, v);
      renderInline(p.children, el, view);
      parent.appendChild(el);
    } else {
      const dom = p.widget.toDOM(view);
      dom.dataset.pos = String(p.pos);
      parent.appendChild(dom);
    }
  }
}
