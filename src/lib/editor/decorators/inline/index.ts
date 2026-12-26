// ライブプレビューのインライン装飾（D2。設計書 9.1・9.3）。
//
// D1 の共通制御（livepreview/）の inlineDecorators に登録するだけで、次が効く。
// - カーソルのある行・記法表示中のブロックの範囲では記号を隠さない（DecorateContext.revealed）
// - IME 変換中は装飾を付け直さない（9.2）
// - ソース表示（E-02、Ctrl+E）で装飾をすべて外す
//
// 生の HTML（インラインの HTML・HTML ブロック）には装飾を付けず、記法のまま表示する（設計書 6.3）。
// 表・コードブロック・画像（ブロック装飾）は D3、チェックボックスは D5、数式は D4 の範囲。
import type { Extension } from "@codemirror/state";
import { inlineDecorators } from "../../livepreview";
import type { InlineDecorator } from "../../livepreview";
import { emphasisDecorator, escapeDecorator, inlineCodeDecorator, strikeDecorator, strongDecorator } from "./emphasis";
import { atxHeadingDecorator, setextHeadingDecorator } from "./heading";
import { autolinkDecorator, bareUrlDecorator, linkClickHandler, markdownLinkDecorator, wikiLinkDecorator } from "./link";
import { linkDefinitionsField } from "./markdownLink";
import { frontmatterDecorator, horizontalRuleDecorator, listMarkDecorator, quoteDecorator } from "./structure";
import { tagDecorator } from "./tag";
import { inlineAppearance } from "./theme";

/** D2 が登録するインライン装飾（フロントマターは構文木で本文と分かれているので、中には付かない）。 */
export const d2InlineDecorators: readonly InlineDecorator[] = [
  atxHeadingDecorator,
  setextHeadingDecorator,
  strongDecorator,
  emphasisDecorator,
  strikeDecorator,
  inlineCodeDecorator,
  escapeDecorator,
  markdownLinkDecorator,
  autolinkDecorator,
  bareUrlDecorator,
  wikiLinkDecorator,
  tagDecorator,
  horizontalRuleDecorator,
  quoteDecorator,
  listMarkDecorator,
  frontmatterDecorator,
];

/** インライン装飾・リンクのクリックの検出・見た目をまとめた拡張（decorations.ts が入れる）。 */
export function inlineDecorations(): Extension {
  return [
    d2InlineDecorators.map((d) => inlineDecorators.of(d)),
    linkClickHandler,
    // 参照の定義の一覧（入力のたびに文末まで解析し直さないため。F1）
    linkDefinitionsField,
    inlineAppearance(),
  ];
}

export { activateLink, isLinkClick, linkAt, linkOfNode, LINK_CLASS } from "./link";
export { scanTags, textSegments } from "./tag";
