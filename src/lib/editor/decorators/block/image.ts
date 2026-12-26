// 画像のブロック装飾（D3、設計書 9.3・10 章、A-01）。
//
// 対象：`![[画像]]`（WikiEmbed）と `![代替](画像)`（Image）。リンク先の拡張子が画像（PNG・JPEG・GIF・
// WebP・SVG・BMP）のものと、外部 URL の `![](https://…)` だけを扱う。それ以外（ノートの埋め込み、
// 参照形式の `![a][ref]` など）は原文のまま。
//
// - カーソルが行に無い：リンクの文字列を画像の部品に置き換える（同じ行のほかの文字はそのまま）。
//   画像だけの行は、行ごとブロックの部品に置き換える。
// - カーソルが行にある：記法を表示し、画像は行の下に出す（編集中も画像が見えるように）。
// - 外部 URL：読み込まずにプレースホルダーと URL を表示する（設計書 6.1）。
// 行をまたぐ部品（block）を出すので、インライン装飾（ViewPlugin）でなくブロック装飾として登録する。
import { StateField } from "@codemirror/state";
import { Decoration } from "@codemirror/view";
import type { EditorState, Range } from "@codemirror/state";
import type { SyntaxNodeRef } from "@lezer/common";
import { refreshDecorations } from "../../livepreview";
import type { BlockDecorator } from "../../livepreview";
import { documentMeta } from "../../setup";
import { readWikiLink } from "../../syntax";
import { ImageWidget } from "../../widgets/image";
import type { ImageRef } from "../../widgets/image";

/**
 * 明示の作り直し（refreshDecorations）の世代。画像の部品の比較に含め、作り直しのときだけ解決し直させる
 * （索引の更新で見つかるようになった画像・一時的なエラーからの復旧。通常の入力では DOM を使い回す）。
 */
export const imageRefreshGeneration = StateField.define<number>({
  create: () => 0,
  update(value, tr) {
    return tr.effects.some((e) => e.is(refreshDecorations)) ? value + 1 : value;
  },
});

/** 表示する画像の拡張子（設計書 10 章。asset プロトコルの許可と同じ） */
export const IMAGE_EXTENSIONS: readonly string[] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"];

const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** パスの拡張子が画像か（`#見出し`・`?問い合わせ` は除いて見る） */
export function isImagePath(path: string): boolean {
  const bare = path.split(/[#?]/, 1)[0] ?? "";
  const dot = bare.lastIndexOf(".");
  if (dot < 0 || dot < bare.lastIndexOf("/")) return false;
  return IMAGE_EXTENSIONS.includes(bare.slice(dot + 1).toLowerCase());
}

/** 外部 URL（スキーム付き）か。`http:`・`https:` のほか `data:`・`file:`・ドライブ名も読み込まない */
export function isExternalUrl(url: string): boolean {
  return SCHEME.test(url) || url.startsWith("//");
}

/** `200` または `200x100` を大きさとして読む。大きさでなければ null */
export function parseSize(text: string): { width: number; height: number | null } | null {
  const m = /^\s*(\d{1,5})(?:\s*x\s*(\d{1,5}))?\s*$/.exec(text);
  if (!m) return null;
  return { width: Number(m[1]), height: m[2] === undefined ? null : Number(m[2]) };
}

function sourceOf(state: EditorState): string {
  return state.field(documentMeta, false)?.path ?? "";
}

/** `![[…]]` の画像を読む。画像でなければ null */
export function readWikiImage(node: SyntaxNodeRef, state: EditorState): ImageRef | null {
  const link = readWikiLink(state.doc, node.node);
  if (!link || !link.embed || link.target === "" || !isImagePath(link.target)) return null;
  const size = link.alias === null ? null : parseSize(link.alias);
  return {
    kind: "wiki",
    target: link.target,
    source: sourceOf(state),
    alt: size === null && link.alias !== null ? link.alias : link.target,
    width: size?.width ?? null,
    height: size?.height ?? null,
    external: false,
  };
}

/** `![代替](画像)` を読む。対象外（参照形式・画像でないファイル）なら null */
export function readMarkdownImage(node: SyntaxNodeRef, state: EditorState): ImageRef | null {
  const marks: { from: number; to: number }[] = [];
  let urlNode: { from: number; to: number } | null = null;
  for (let c = node.node.firstChild; c; c = c.nextSibling) {
    if (c.name === "LinkMark") marks.push({ from: c.from, to: c.to });
    else if (c.name === "URL" && urlNode === null) urlNode = { from: c.from, to: c.to };
  }
  // `![` `]` `(` … `)` の形だけを扱う
  if (urlNode === null || marks.length < 3 || state.doc.sliceString(marks[2].from, marks[2].to) !== "(") return null;
  let url = state.doc.sliceString(urlNode.from, urlNode.to).trim();
  if (url.startsWith("<") && url.endsWith(">")) url = url.slice(1, -1);
  if (url === "") return null;
  let alt = state.doc.sliceString(marks[0].to, marks[1].from);
  let size: { width: number; height: number | null } | null = null;
  const bar = alt.lastIndexOf("|");
  if (bar >= 0) {
    size = parseSize(alt.slice(bar + 1));
    // 表の中では大きさの区切りを `\|` と書く（Obsidian と同じ。設計書 9.3.1 の 5）。`\` は代替テキストに含めない
    if (size !== null) alt = alt.slice(0, alt.endsWith("\\", bar) ? bar - 1 : bar);
  }
  const external = isExternalUrl(url);
  if (!external) {
    let decoded = url;
    try {
      decoded = decodeURIComponent(url);
    } catch {
      // 不正な % の並びはそのまま見る
    }
    if (!isImagePath(decoded)) return null;
  }
  return {
    kind: "markdown",
    target: url,
    source: sourceOf(state),
    alt: alt.trim(),
    width: size?.width ?? null,
    height: size?.height ?? null,
    external,
  };
}

/** 画像のノード（`Image`・`WikiEmbed`）を読む。対象外なら null（表の部品と共有する。設計書 9.3.1 の 2） */
export function imageRefOf(node: SyntaxNodeRef, state: EditorState): ImageRef | null {
  if (node.name === "WikiEmbed") return readWikiImage(node, state);
  if (node.name === "Image") return readMarkdownImage(node, state);
  return null;
}

/** 記法表示のとき、画像をリンクのある行の下に出す部品（表の記法表示と共有する。設計書 9.3.1 の 4） */
export function imageBelowLine(ref: ImageRef, node: SyntaxNodeRef, state: EditorState): Range<Decoration> {
  const generation = state.field(imageRefreshGeneration, false) ?? 0;
  const line = state.doc.lineAt(node.to);
  return Decoration.widget({ widget: new ImageWidget(ref, "block", generation), block: true, side: 1 }).range(line.to);
}

export const imageDecorator: BlockDecorator = {
  name: "image",
  nodes: ["Image", "WikiEmbed"],
  decorate(node, { state, revealed }) {
    const ref = imageRefOf(node, state);
    if (ref === null) return [];
    const generation = state.field(imageRefreshGeneration, false) ?? 0;
    const out: Range<Decoration>[] = [];
    if (revealed) {
      // 記法表示：リンクの文字列はそのまま。画像はリンクのある行の下に出す
      out.push(imageBelowLine(ref, node, state));
    } else {
      const line = state.doc.lineAt(node.from);
      if (line.to >= node.to && line.text.trim() === state.doc.sliceString(node.from, node.to)) {
        // 画像だけの行は、行ごとブロックの部品にする（行の高さを画像に合わせ、前後の行とつながらない）
        out.push(Decoration.replace({ widget: new ImageWidget(ref, "line", generation), block: true }).range(line.from, line.to));
      } else {
        out.push(Decoration.replace({ widget: new ImageWidget(ref, "inline", generation) }).range(node.from, node.to));
      }
    }
    return out;
  },
};
