// リンクの見た目とクリックの検出（設計書 9.3・9.4、契約 frontend.md 3.5）。
//
// 対象：
// - Markdown のインラインリンク `[表示](リンク先)`：カーソルの無い行では `[` と `](リンク先)` を隠す
// - 参照形式のリンク `[表示][id]`・`[表示][]`・`[表示]`（定義があるものだけ）：`[` と `][id]` などを隠す。
//   リンク先の読み取り（エスケープ・文字参照の復号、スキーム、定義の解決）は markdownLink.ts
// - 自動リンク `<https://...>`：カーソルの無い行では `<` `>` を隠す
// - URL だけの文字列（GFM の自動リンク。http・https のもの）：見た目だけ
// - Wiki リンク `[[対象#見出し|表示名]]`：カーソルの無い行では `[[`・`]]` と、表示名があれば `対象|` を隠す
//
// 対象外（原文のまま）：定義の無い参照・脚注、画像・埋め込み（`![](...)`・`![[...]]`。D3 の画像の部品）、
// 行をまたぐリンクの記号の隠し（ViewPlugin の制約。見た目だけ付ける）。
//
// リンクの存在表示（L-04）は EditorHooks.linkStatus（E7）に問い合わせる。クリックを検出したら
// EditorHooks.onLinkActivate（E7）を呼ぶ。開く・作る・候補選択・外部 URL・禁止スキームの判断はすべて E7。
import { syntaxTree } from "@codemirror/language";
import { Decoration, EditorView } from "@codemirror/view";
import type { EditorState, Extension, Range } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import type { EditorLink, LinkStatus } from "../../api";
import { composingAtPress, revealedBlockSpans, selectionLineSpans, sourceMode, touches } from "../../livepreview";
import type { InlineDecorator } from "../../livepreview";
import { documentMeta, editorHooks } from "../../setup";
import { readWikiLink } from "../../syntax";
import { childrenNamed, markClass, pushHide } from "./common";
import { readMarkdownLink, urlScheme } from "./markdownLink";

/** リンクの見た目の class（リンクの文字に付ける。クリックの検出にも使う）。 */
export const LINK_CLASS = "cm-lp-link";

const WEB_URL = /^https?:\/\//i;

/** 状態に結び付いたノートの DocId（テストなどで無ければ空文字列）。 */
function docIdOf(state: EditorState): string {
  return state.field(documentMeta, false)?.docId ?? "";
}

function statusOf(state: EditorState, link: EditorLink): LinkStatus {
  if (link.kind === "external") return "unknown";
  return state.facet(editorHooks).linkStatus(docIdOf(state), link);
}

function linkMark(link: EditorLink, status: LinkStatus): Decoration {
  return Decoration.mark({ class: `${LINK_CLASS} cm-lp-link-${link.kind} cm-lp-link-${status}` });
}

/** 自動リンク `<...>` を読む。メールアドレスは pulldown-cmark と同じく mailto: を付ける。 */
function readAutolink(state: EditorState, node: SyntaxNode): EditorLink | null {
  const url = node.getChild("URL");
  if (!url) return null;
  const raw = state.doc.sliceString(url.from, url.to);
  // 自動リンクの中はエスケープ・文字参照を解かない（CommonMark）
  const target = urlScheme(raw) === null && raw.includes("@") ? `mailto:${raw}` : raw;
  return { kind: "external", target, heading: null, from: node.from, to: node.to };
}

/** URL だけの文字列（リンク・自動リンクの中でないもの）のうち http・https のもの。 */
function readBareUrl(state: EditorState, node: SyntaxNode): EditorLink | null {
  const parent = node.parent?.name;
  // リンク・画像・自動リンクの中と、参照の定義（`[id]: URL`。定義はリンクではない）の URL は除く
  if (parent === "Link" || parent === "Image" || parent === "Autolink" || parent === "LinkReference") return null;
  const raw = state.doc.sliceString(node.from, node.to);
  if (!WEB_URL.test(raw)) return null;
  return { kind: "external", target: raw, heading: null, from: node.from, to: node.to };
}

function readWiki(state: EditorState, node: SyntaxNode): EditorLink | null {
  const parts = readWikiLink(state.doc, node);
  if (!parts || parts.embed) return null;
  return { kind: "wiki", target: parts.target, heading: parts.heading, from: parts.from, to: parts.to };
}

/** ノードがリンクなら EditorLink を返す（装飾とクリックの両方で使う）。 */
export function linkOfNode(state: EditorState, node: SyntaxNode): EditorLink | null {
  switch (node.name) {
    case "Link":
      return readMarkdownLink(state, node)?.link ?? null;
    case "Autolink":
      return readAutolink(state, node);
    case "URL":
      return readBareUrl(state, node);
    case "WikiLink":
      return readWiki(state, node);
    default:
      return null;
  }
}

/** pos にあるリンク（内側から外へたどって最初に見つかったもの）。 */
export function linkAt(state: EditorState, pos: number): EditorLink | null {
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    const link = linkOfNode(state, n);
    if (link) return link;
  }
  return null;
}

export const markdownLinkDecorator: InlineDecorator = {
  name: "markdownLink",
  nodes: ["Link"],
  decorate(node, { state, revealed }) {
    const parts = readMarkdownLink(state, node.node);
    // 表示の文字が空のもの（`[](x)`）は、隠すと何も見えなくなるので原文のまま
    if (!parts || parts.textTo <= parts.textFrom) return [];
    const out: Range<Decoration>[] = [
      linkMark(parts.link, statusOf(state, parts.link)).range(parts.textFrom, parts.textTo),
    ];
    const doc = state.doc;
    const canHide = !revealed && doc.lineAt(node.from).number === doc.lineAt(parts.closeFrom).number;
    if (canHide && pushHide(out, doc, parts.closeFrom, node.to)) {
      pushHide(out, doc, node.from, parts.textFrom);
    } else {
      out.push(markClass.range(node.from, parts.textFrom));
      out.push(markClass.range(parts.closeFrom, node.to));
    }
    return out;
  },
};

export const autolinkDecorator: InlineDecorator = {
  name: "autolink",
  nodes: ["Autolink"],
  decorate(node, { state, revealed }) {
    const link = readAutolink(state, node.node);
    const url = node.node.getChild("URL");
    if (!link || !url) return [];
    const out: Range<Decoration>[] = [linkMark(link, "unknown").range(url.from, url.to)];
    for (const [from, to] of [
      [node.from, url.from],
      [url.to, node.to],
    ] as const) {
      if (revealed || !pushHide(out, state.doc, from, to)) {
        if (to > from) out.push(markClass.range(from, to));
      }
    }
    return out;
  },
};

export const bareUrlDecorator: InlineDecorator = {
  name: "bareUrl",
  nodes: ["URL"],
  decorate(node, { state }) {
    const link = readBareUrl(state, node.node);
    return link ? [linkMark(link, "unknown").range(node.from, node.to)] : [];
  },
};

export const wikiLinkDecorator: InlineDecorator = {
  name: "wikiLink",
  nodes: ["WikiLink"],
  decorate(node, { state, revealed }) {
    const link = readWiki(state, node.node);
    const marks = childrenNamed(node, "WikiLinkMark");
    const open = marks[0];
    const close = marks[marks.length - 1];
    if (!link || !open || !close || marks.length < 2) return [];
    const alias = node.node.getChild("WikiLinkAlias");
    const pipe = node.node.getChild("WikiLinkPipe");
    // 表示する部分：表示名があれば表示名、無ければ `[[` と `]]` の間
    const showFrom = alias ? alias.from : open.to;
    const showTo = alias ? alias.to : close.from;
    const out: Range<Decoration>[] = [];
    if (showTo > showFrom) out.push(linkMark(link, statusOf(state, link)).range(showFrom, showTo));
    const doc = state.doc;
    // 行をまたぐリンクは記号を隠さない（一部だけ隠れて読めなくなるのを避ける）
    const hideRanges: [number, number][] = alias ? [[open.from, alias.from], [alias.to, close.to]] : [[open.from, open.to], [close.from, close.to]];
    const canHide = !revealed && showTo > showFrom && hideRanges.every(([f, t]) => doc.lineAt(f).number === doc.lineAt(t).number);
    if (canHide) {
      for (const [f, t] of hideRanges) pushHide(out, doc, f, t);
    } else {
      for (const m of [open, close]) out.push(markClass.range(m.from, m.to));
      if (pipe && pipe.to > pipe.from) out.push(markClass.range(pipe.from, pipe.to));
    }
    return out;
  },
};

// ---- クリックの検出 ----

/** リンクが記法表示中か（カーソル行・記法表示中のブロック・ソース表示）。 */
function linkRevealed(state: EditorState, link: EditorLink): boolean {
  if (state.field(sourceMode, false)) return true;
  return touches([...selectionLineSpans(state), ...revealedBlockSpans(state)], link.from, link.to);
}

/**
 * クリックをリンクのクリックとして扱ってよいか（左ボタン・Shift と Alt が無い・変換中の文字があった状態の押下でない）。
 * 表の部品の中のクリック（widgets/table.ts。設計書 9.3.1 の 3）と共有する。変換中か、押下が確定を起こした
 * （Microsoft IME は押した時点で確定し、compositionend が mousedown より先に届く）ときは false（設計書 9.2。IM2）。
 */
export function isLinkClick(event: MouseEvent, view: EditorView): boolean {
  if (event.button !== 0 || event.shiftKey || event.altKey) return false;
  return !composingAtPress(view, event);
}

/** リンクを開く（E7 の EditorHooks.onLinkActivate を呼ぶ。開く・作る・候補などの判断はすべて E7）。 */
export function activateLink(view: EditorView, link: EditorLink, ctrlKey: boolean): void {
  view.state.facet(editorHooks).onLinkActivate(docIdOf(view.state), link, { ctrlKey });
}

/**
 * リンクのクリックを検出して EditorHooks.onLinkActivate を呼ぶ。
 * - 整形表示のリンク：クリック（Ctrl の有無を問わない）で呼ぶ。カーソルは動かさない
 * - 記法表示中（カーソル行・ソース表示）のリンク：Ctrl ＋クリックのときだけ呼ぶ。ただのクリックは編集のためにカーソルを置く
 * - 変換中の文字があった状態の押下（変換中・押下が確定を起こした）では、開くはずだったリンクを開かず、カーソルも
 *   動かさない（確定だけ。設計書 9.2。IM2）。左ボタン以外は何もしない
 * 表の部品の中（ignoreEvent が true）のクリックはここに来ない。表の部品が isLinkClick・activateLink で同じに扱う。
 */
export const linkClickHandler: Extension = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || event.shiftKey || event.altKey) return false;
    // 同じ押下を何度問うても同じ答え（composingAtPress は 1 回の確定を 1 回の押下にだけ使う）
    const composing = !isLinkClick(event, view);
    const state = view.state;
    const target = event.target instanceof Element ? event.target : null;
    const el = target?.closest(`.${LINK_CLASS}`) ?? null;
    let pos: number | null = null;
    if (el && view.contentDOM.contains(el)) {
      pos = view.posAtDOM(el, 0);
    } else if (event.ctrlKey) {
      // ソース表示では見た目の class が無いので、座標から探す
      pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    }
    if (pos === null) return false;
    const link = linkAt(state, pos);
    if (!link) return false;
    if (linkRevealed(state, link) && !event.ctrlKey) return false;
    event.preventDefault();
    if (!composing) activateLink(view, link, event.ctrlKey);
    return true;
  },
});
