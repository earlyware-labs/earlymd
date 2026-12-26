// フロントマター（先頭の `---` で囲まれた YAML）の構文拡張（設計書 11.2、S-03）。
//
// Rust の索引（src-tauri/src/index/parse.rs の find_frontmatter）は、フロントマターを除いた残りを本文として解析する。
// エディタも同じにするため、フロントマターを 1 つのブロック（Frontmatter）にして、中身を Markdown として解析しない。
// こうしないと、YAML の複数行の文字列にあるコードフェンス・HTML が、後ろの本文の解析を変えてしまう。
// 位置は原文のまま（ノードの範囲は文書上の位置）。
//
// 規則（Rust と同じ）：1 行目が `---`（行末の空白は無視）で、2 行目以降に `---` だけの行があるとき、
// 1 行目からその行までをフロントマターとする。閉じの行が無ければフロントマターではない（1 行目は水平線になる）。
//
// 構文木のノード：
//   Frontmatter
//     ├ FrontmatterMark     開きと閉じの `---`
//     └ FrontmatterContent  間の行（無ければ作らない）。子を持たず、Markdown として解析しない
//
// 増分解析での注意：閉じの `---` を後から書き足す（または消す）と、フロントマターかどうかが離れた行の編集で変わる。
// 先頭の解析結果がそのまま再利用されると古い判定が残るので、判定が変わったときは前回の解析結果を使わずに解析し直す
// （frontmatterWrap）。
import { MarkdownParser } from "@lezer/markdown";
import type { BlockContext, Line, MarkdownConfig } from "@lezer/markdown";
import type { Input, PartialParse, TreeFragment } from "@lezer/common";
import { tags } from "@lezer/highlight";

/** フロントマターの位置。 */
export interface FrontmatterSpan {
  /** 開きの行の末尾（改行の前） */
  readonly openEnd: number;
  /** 閉じの行の先頭 */
  readonly closeFrom: number;
  /** 閉じの行の末尾（改行の前）。フロントマター全体の終わり */
  readonly closeTo: number;
}

const CHUNK = 4096;

/** pos から始まる行の末尾（改行の位置。無ければ文書の末尾）。 */
function lineEnd(input: Input, pos: number): number {
  for (let p = pos; p < input.length; p += CHUNK) {
    const chunk = input.read(p, Math.min(input.length, p + CHUNK));
    const i = chunk.indexOf("\n");
    if (i >= 0) return p + i;
  }
  return input.length;
}

/** 末尾の空白（Rust の str::trim_end が除くもの＝Unicode の White_Space）だけからなる文字列 */
const TRAILING_SPACE = /^\p{White_Space}*$/u;

/** `---` と、その後ろの末尾の空白だけからなる行か（Rust の find_frontmatter の `trim_end() == "---"`）。 */
const isFence = (text: string) => text.startsWith("---") && TRAILING_SPACE.test(text.slice(3));

/** 入力の from〜to の行が isFence か。長い行（末尾の空白が長い）も、分けて読んで確かめる。 */
function isFenceAt(input: Input, from: number, to: number): boolean {
  if (to - from < 3 || input.read(from, from + 3) !== "---") return false;
  for (let p = from + 3; p < to; p += CHUNK) {
    if (!TRAILING_SPACE.test(input.read(p, Math.min(to, p + CHUNK)))) return false;
  }
  return true;
}

/** 文書の先頭のフロントマターを探す（Rust の find_frontmatter と同じ規則）。無ければ null。 */
export function findFrontmatter(input: Input): FrontmatterSpan | null {
  const openEnd = lineEnd(input, 0);
  if (openEnd >= input.length || !isFenceAt(input, 0, openEnd)) return null;
  for (let from = openEnd + 1; from <= input.length; ) {
    const to = lineEnd(input, from);
    if (isFenceAt(input, from, to)) return { openEnd, closeFrom: from, closeTo: to };
    if (to >= input.length) break;
    from = to + 1;
  }
  return null;
}

/** BlockContext の入力（型には出ていないが、@lezer/markdown 1.x の BlockContext は input を持つ）。 */
function inputOf(cx: BlockContext): Input | null {
  const input = (cx as unknown as { input?: unknown }).input;
  if (typeof input !== "object" || input === null) return null;
  const candidate = input as Partial<Input>;
  return typeof candidate.read === "function" && typeof candidate.length === "number" ? (input as Input) : null;
}

function parseFrontmatter(cx: BlockContext, line: Line): boolean {
  if (cx.lineStart !== 0 || cx.parentType().name !== "Document" || !isFence(line.text)) return false;
  const input = inputOf(cx);
  const span = input ? findFrontmatter(input) : null;
  if (!span) return false;
  const children = [cx.elt("FrontmatterMark", 0, 3)];
  if (span.closeFrom - 1 > span.openEnd + 1) {
    children.push(cx.elt("FrontmatterContent", span.openEnd + 1, span.closeFrom - 1));
  }
  children.push(cx.elt("FrontmatterMark", span.closeFrom, span.closeFrom + 3));
  // 閉じの行まで読み進め、閉じの行も読んでから要素を置く
  while (cx.lineStart < span.closeFrom) {
    if (!cx.nextLine()) break;
  }
  cx.nextLine();
  cx.addElement(cx.elt("Frontmatter", 0, span.closeTo, children));
  return true;
}

/** 前回の解析結果（先頭から再利用できる部分）でフロントマターだったか。再利用できる部分が無ければ null。 */
function reusedFrontmatter(fragments: readonly TreeFragment[]): boolean | null {
  const head = fragments.find((f) => f.from === 0 && f.to > 0);
  if (!head) return null;
  return head.tree.topNode.firstChild?.name === "Frontmatter";
}

/** フロントマターかどうかが前回の解析と変わったら、前回の結果を使わずに解析し直す。 */
function frontmatterWrap(
  inner: PartialParse,
  input: Input,
  fragments: readonly TreeFragment[],
  ranges: readonly { from: number; to: number }[],
): PartialParse {
  const reused = reusedFrontmatter(fragments);
  if (reused === null) return inner;
  const now = findFrontmatter(input) !== null;
  if (now === reused) return inner;
  const parser = markdownParserOf(inner);
  // 解析し直す（ほかのラッパーとこのラッパーも再び通るが、前回の結果を渡さないのでそのまま返る）
  return parser ? parser.startParse(input, [], ranges) : inner;
}

/**
 * 解析の元の MarkdownParser。このラッパーより先に別のラッパー（入れ子の言語の解析。@lezer/common の
 * parseMixed）があると inner はそれになるので、元の解析（baseParse）をたどる。見つからなければ null
 * （そのときは前回の結果を使う。テスト「閉じを後から書き足す・消す」で検出できる）。
 */
function markdownParserOf(parse: PartialParse): MarkdownParser | null {
  let p: unknown = parse;
  for (let i = 0; i < 8 && typeof p === "object" && p !== null; i++) {
    const { parser, baseParse } = p as { parser?: unknown; baseParse?: unknown };
    if (parser instanceof MarkdownParser) return parser;
    p = baseParse;
  }
  return null;
}

/** フロントマターを認識する @lezer/markdown の拡張。 */
export const frontmatterSyntax: MarkdownConfig = {
  defineNodes: [
    { name: "Frontmatter", block: true },
    { name: "FrontmatterMark", style: tags.processingInstruction },
    { name: "FrontmatterContent", style: tags.meta },
  ],
  parseBlock: [{ name: "Frontmatter", before: "HorizontalRule", parse: parseFrontmatter }],
  wrap: frontmatterWrap,
};
