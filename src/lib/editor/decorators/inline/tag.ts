// 本文の `#タグ`（設計書 9.3・11.2、S-03）。タグの見た目を付けるだけで、記号は隠さない。
//
// 規則は Rust の索引（src-tauri/src/index/parse.rs の scan_tags と parse_body）と同じにする。
// - タグを探すのは本文の「文字列」の部分だけ。コード・数式・リンク（Markdown・Wiki・自動リンク・画像）・
//   インラインの HTML・HTML ブロック・コードブロック・フロントマターの中は対象外。
// - 文字列の部分は、強調などの記号・除外した要素・改行で区切られる（pulldown-cmark の Text の範囲をつないだもの）。
// - `#` の直前が空白か文書の先頭ならタグの始まり。直前がそれ以外なら、文字列の部分の先頭（強調の記号などの直後）で、
//   直前が `\` でも英数字でもないときだけ始まりとする。
// - `#` の後に、文字・数字（日本語を含む）・`_`・`-`・`/` が続く範囲がタグ。数字だけのものはタグにしない。
//
// 構文拡張にはしない（構文木を変えると、ほかの装飾・色分け・アウトラインに影響するため）。
// 文字列の部分を囲む構文ノード（段落・見出し・表のセル・タスク）に装飾を登録し、中を走査する。
// 走査するのは表示範囲（DecorateContext.visible）と、その境界をまたぐタグだけ（空行の無い長い段落・長い行でも軽い）。
import { Decoration } from "@codemirror/view";
import type { Range, Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import type { InlineDecorator, Span } from "../../livepreview";

/** タグに使える文字（Rust の char::is_alphanumeric と `_` `-` `/`） */
const TAG_CHAR = /^[\p{Alphabetic}\p{N}_\-/]$/u;
/** 英数字（Rust の char::is_alphanumeric） */
const ALNUM = /^[\p{Alphabetic}\p{N}]$/u;
/** 数字（Rust の char::is_numeric） */
const NUMERIC = /^\p{N}$/u;
/** 空白（Rust の char::is_whitespace） */
const WHITESPACE = /^\p{White_Space}$/u;

/** 中を文字列として読む（区切りにならない）ノード。強調などは子の記号だけが区切りになる。 */
const TRANSPARENT = new Set(["Emphasis", "StrongEmphasis", "Strikethrough"]);
/** 文字列の一部として扱うノード（pulldown-cmark でも Text になるもの） */
const TEXT_LIKE = new Set(["Escape", "Entity", "URL"]);

/** タグを探す範囲を囲むノード */
export const TAG_CONTAINERS = [
  "Paragraph",
  "ATXHeading1",
  "ATXHeading2",
  "ATXHeading3",
  "ATXHeading4",
  "ATXHeading5",
  "ATXHeading6",
  "SetextHeading1",
  "SetextHeading2",
  "TableCell",
  "Task",
] as const;

/** 文字列の部分。start は、from が本当の文字列の部分の先頭か（表示範囲で切っただけの端なら false）。 */
export interface Segment extends Span {
  readonly start: boolean;
}

/** from〜to と重なる（端で接するものを含む）区切りの範囲を集める。 */
function collectCuts(node: SyntaxNode, from: number, to: number, out: Span[]): void {
  for (let c = node.childAfter(from - 1); c && c.from <= to; c = c.nextSibling) {
    // URL だけの文字列（GFM の自動リンク）は pulldown-cmark では文字列なので区切らない。
    // リンク・自動リンクの中の URL は、親（Link・Autolink）ごと除くのでここには来ない
    if (TEXT_LIKE.has(c.name)) continue;
    if (TRANSPARENT.has(c.name)) collectCuts(c, from, to, out);
    else out.push({ from: c.from, to: c.to });
  }
}

/**
 * ノードの中の文字列の部分（改行でも区切る）。window を渡すと、その範囲と重なる部分だけを返す
 * （範囲で切った端は start が false。区切りの直後・改行の直後・ノードの先頭なら true）。
 */
export function textSegments(doc: Text, node: SyntaxNode, window?: Span): Segment[] {
  const from = Math.max(node.from, window?.from ?? node.from);
  const to = Math.min(node.to, window?.to ?? node.to);
  if (to <= from) return [];
  const cuts: Span[] = [];
  collectCuts(node, from, to, cuts);
  cuts.sort((a, b) => a.from - b.from);
  const segs: Segment[] = [];
  const pushSplit = (segFrom: number, segTo: number, start: boolean) => {
    // 改行（pulldown-cmark の SoftBreak・HardBreak）でも区切る
    let s = segFrom;
    let isStart = start;
    const text = doc.sliceString(segFrom, segTo);
    for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
      if (segFrom + i > s) segs.push({ from: s, to: segFrom + i, start: isStart });
      s = segFrom + i + 1;
      isStart = true;
    }
    if (segTo > s) segs.push({ from: s, to: segTo, start: isStart });
  };
  let pos = from;
  let start = from === node.from || doc.sliceString(from - 1, from) === "\n";
  for (const c of cuts) {
    if (c.to <= pos) {
      if (c.to === pos) start = true;
      continue;
    }
    if (c.from > pos) pushSplit(pos, Math.min(c.from, to), start);
    pos = c.to;
    start = true;
    if (pos >= to) break;
  }
  if (to > pos) pushSplit(pos, to, start);
  return segs;
}

const LOW_SURROGATE = /[\uDC00-\uDFFF]/;
const HIGH_SURROGATE = /[\uD800-\uDBFF]/;

/** pos の直前の 1 文字（サロゲートペアは 1 文字）。文書の先頭なら null。 */
function charBefore(doc: Text, pos: number): string | null {
  if (pos <= 0) return null;
  const s = doc.sliceString(Math.max(0, pos - 2), pos);
  const last = s.slice(-1);
  if (s.length === 2 && LOW_SURROGATE.test(last) && HIGH_SURROGATE.test(s[0] ?? "")) return s;
  return last;
}

/** pos がサロゲートペアの間にあるか。 */
function splitsPair(doc: Text, pos: number): boolean {
  if (pos <= 0 || pos >= doc.length) return false;
  const s = doc.sliceString(pos - 1, pos + 1);
  return HIGH_SURROGATE.test(s[0] ?? "") && LOW_SURROGATE.test(s[1] ?? "");
}

/** pos の直後の 1 文字（サロゲートペアは 1 文字）。文書の末尾なら null。 */
function charAfter(doc: Text, pos: number): string | null {
  if (pos >= doc.length) return null;
  const s = doc.sliceString(pos, Math.min(doc.length, pos + 2));
  return String.fromCodePoint(s.codePointAt(0) ?? 0);
}

/**
 * 表示範囲の始まり pos が、タグの途中（`#` の後のタグの文字の並び）にあれば、その `#` の位置まで戻す。
 * 戻るのはタグの文字の並びと `#` だけ（min より前には戻らない）。
 */
function extendBack(doc: Text, pos: number, min: number): number {
  let p = pos;
  for (let ch = charBefore(doc, p); p > min && ch !== null && TAG_CHAR.test(ch); ch = charBefore(doc, p)) {
    p -= ch.length;
  }
  return p > min && charBefore(doc, p) === "#" ? p - 1 : pos;
}

/** 表示範囲の終わり pos が、タグの文字の並びの途中なら、並びの終わりまで進める（max まで）。 */
function extendForward(doc: Text, pos: number, max: number): number {
  let p = pos;
  for (let ch = charAfter(doc, p); p < max && ch !== null && TAG_CHAR.test(ch); ch = charAfter(doc, p)) {
    p += ch.length;
  }
  return p;
}

/** 文字列の部分 seg の中のタグの範囲（`#` を含む）。 */
export function scanTags(doc: Text, seg: Segment): Span[] {
  const text = doc.sliceString(seg.from, seg.to);
  const out: Span[] = [];
  for (let i = text.indexOf("#"); i >= 0; i = text.indexOf("#", i + 1)) {
    const abs = seg.from + i;
    const prev = charBefore(doc, abs);
    const boundary =
      prev === null || WHITESPACE.test(prev) || (i === 0 && seg.start && prev !== "\\" && !ALNUM.test(prev));
    if (!boundary) continue;
    let name = "";
    for (const ch of text.slice(i + 1)) {
      if (!TAG_CHAR.test(ch)) break;
      name += ch;
    }
    if (name.length === 0 || [...name].every((ch) => NUMERIC.test(ch))) continue;
    out.push({ from: abs, to: abs + 1 + name.length });
  }
  return out;
}

const tagMark = Decoration.mark({ class: "cm-lp-tag" });

export const tagDecorator: InlineDecorator = {
  name: "tag",
  nodes: TAG_CONTAINERS,
  decorate(node, { state, visible }) {
    const doc = state.doc;
    let window: Span | undefined;
    let shown: Span = node;
    if (visible && (visible.from > node.from || visible.to < node.to)) {
      // 表示範囲の境界をまたぐタグも含めるよう、範囲をタグの分だけ広げる（タグは行をまたがない）
      // サロゲートペアの途中で切らない
      const from = Math.max(node.from, visible.from - (splitsPair(doc, visible.from) ? 1 : 0));
      const to = Math.min(node.to, visible.to + (splitsPair(doc, visible.to) ? 1 : 0));
      shown = { from, to };
      window = {
        from: extendBack(doc, from, Math.max(node.from, doc.lineAt(from).from)),
        to: extendForward(doc, to, Math.min(node.to, doc.lineAt(to).to)),
      };
    }
    const out: Range<Decoration>[] = [];
    for (const seg of textSegments(doc, node.node, window)) {
      for (const t of scanTags(doc, seg)) {
        // 広げた分で見つかった、表示範囲にかからないタグは除く
        if (t.to > shown.from && t.from < shown.to) out.push(tagMark.range(t.from, t.to));
      }
    }
    return out;
  },
};
