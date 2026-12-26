// Wiki リンク `[[対象#見出し|表示名]]` と埋め込み `![[対象]]` の構文拡張（設計書 9.4・11.2）。
//
// 構文木のノード：
//   WikiLink（`[[...]]`）／ WikiEmbed（`![[...]]`）
//     ├ WikiLinkMark   開き（`[[` または `![[`）と閉じ（`]]`）
//     ├ WikiLinkTarget `[[` から `|`（無ければ `]]`）までの原文（`#見出し` を含む。前後の空白も含む）
//     ├ WikiLinkPipe   表示名との区切り（`|`。表の中の `\|` は `\` を含む）
//     └ WikiLinkAlias  表示名（`|` の後ろ。空なら作らない）
//
// 境界の規則は Rust の索引（B1）に揃える（scan.ts の findWikiLink。共通のテストデータ tests/fixtures/syntax-cases.json）：
// - 改行をまたいでよい。`|` より前（無ければ中身全体）が空ならリンクにしない（`[[]]`・`[[|表示名]]`）。空白だけはリンク。
// - 中に `[[` があれば内側が優先。インラインコード・数式の中の `]]` では閉じない。
// - 最初の `|` で表示名と分ける。直前が `\` なら `\|` を区切りとする（表の中の書き方）。
// - リンク先と見出しは最初の `#` で分ける（readWikiLink）。表示名の中の数式は InlineMath・DisplayMath の子にする。
// インラインコード・コードブロック・数式の中は、それらのパーサーが先に読むので対象にならない。
// 表示・クリック・補完は D2・E7 の範囲。ここは構文木を作るだけ。
import type { InlineContext, MarkdownConfig } from "@lezer/markdown";
import type { Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { tags } from "@lezer/highlight";
import { mathElement } from "./math";
import { findWikiLink } from "./scan";

const BRACKET_OPEN = 91; // [
const BANG = 33; // !
const BACKSLASH = 92; // バックスラッシュ

function parseWiki(cx: InlineContext, start: number, openLen: number, type: "WikiLink" | "WikiEmbed"): number {
  const span = findWikiLink(cx, start, openLen);
  if (!span) return -1;
  const { innerFrom, close, pipe } = span;
  const children = [cx.elt("WikiLinkMark", start, innerFrom)];
  if (pipe < 0) {
    children.push(cx.elt("WikiLinkTarget", innerFrom, close));
  } else {
    const pipeFrom = pipe > innerFrom && cx.char(pipe - 1) === BACKSLASH ? pipe - 1 : pipe;
    if (pipeFrom > innerFrom) children.push(cx.elt("WikiLinkTarget", innerFrom, pipeFrom));
    children.push(cx.elt("WikiLinkPipe", pipeFrom, pipe + 1));
    if (close > pipe + 1) {
      children.push(cx.elt("WikiLinkAlias", pipe + 1, close, span.math.map((m) => mathElement(cx, m))));
    }
  }
  children.push(cx.elt("WikiLinkMark", close, close + 2));
  return cx.addElement(cx.elt(type, start, close + 2, children));
}

/** `[[ ]]` と `![[ ]]` を認識する @lezer/markdown の拡張。 */
export const wikiLinkSyntax: MarkdownConfig = {
  defineNodes: [
    { name: "WikiLink", style: tags.link },
    { name: "WikiEmbed", style: tags.link },
    { name: "WikiLinkMark", style: tags.processingInstruction },
    { name: "WikiLinkTarget", style: tags.link },
    { name: "WikiLinkPipe", style: tags.processingInstruction },
    { name: "WikiLinkAlias", style: tags.link },
  ],
  parseInline: [
    {
      name: "WikiLink",
      before: "Link",
      parse(cx, next, pos) {
        if (next !== BRACKET_OPEN || cx.char(pos + 1) !== BRACKET_OPEN) return -1;
        return parseWiki(cx, pos, 2, "WikiLink");
      },
    },
    {
      name: "WikiEmbed",
      before: "Image",
      parse(cx, next, pos) {
        if (next !== BANG || cx.char(pos + 1) !== BRACKET_OPEN || cx.char(pos + 2) !== BRACKET_OPEN) return -1;
        return parseWiki(cx, pos, 3, "WikiEmbed");
      },
    },
  ],
};

/** 構文木の Wiki リンクを読んだ結果。位置は文書上の位置。 */
export interface WikiLinkParts {
  readonly embed: boolean;
  /** リンク先（`#` 以降を除き、前後の空白を除いたもの）。`[[#見出し]]` なら空文字列。 */
  readonly target: string;
  /** `#` 以降（前後の空白を除く）。無ければ null。 */
  readonly heading: string | null;
  /** `|` 以降の表示名（前後の空白を除く）。無ければ null。 */
  readonly alias: string | null;
  /** リンク全体の範囲 */
  readonly from: number;
  readonly to: number;
  /** リンク先の原文の範囲（`target` の部分。名前変更での書き換え用） */
  readonly targetFrom: number;
  readonly targetTo: number;
}

/** WikiLink・WikiEmbed のノードからリンク先・見出し・表示名を読む。対象のノードでなければ null。 */
export function readWikiLink(doc: Text, node: SyntaxNode): WikiLinkParts | null {
  if (node.name !== "WikiLink" && node.name !== "WikiEmbed") return null;
  const open = node.firstChild;
  const close = node.lastChild;
  if (!open || !close || open.name !== "WikiLinkMark" || close.name !== "WikiLinkMark") return null;
  const targetNode = node.getChild("WikiLinkTarget");
  const aliasNode = node.getChild("WikiLinkAlias");
  const pipeNode = node.getChild("WikiLinkPipe");
  const rawFrom = open.to;
  const rawTo = targetNode ? targetNode.to : rawFrom;
  const raw = doc.sliceString(rawFrom, rawTo);
  const hash = raw.indexOf("#");
  const pathPart = hash < 0 ? raw : raw.slice(0, hash);
  const lead = pathPart.length - pathPart.trimStart().length;
  const target = pathPart.trim();
  return {
    embed: node.name === "WikiEmbed",
    target,
    heading: hash < 0 ? null : raw.slice(hash + 1).trim(),
    alias: pipeNode ? (aliasNode ? doc.sliceString(aliasNode.from, aliasNode.to).trim() : "") : null,
    from: node.from,
    to: node.to,
    targetFrom: rawFrom + lead,
    targetTo: rawFrom + lead + target.length,
  };
}
