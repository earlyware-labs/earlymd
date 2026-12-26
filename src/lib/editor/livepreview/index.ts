// ライブプレビューの装飾の共通制御（設計書 9.1・9.2）。
//
// エディタの構成（setup.ts）は livePreview() を 1 つ入れる。D2・D3 の装飾は
// inlineDecorators.of(...) / blockDecorators.of(...) で登録するだけで、次が効く。
// - IME 変換中の更新停止（imeComposing。インライン・ブロックの両方が同じ状態を見て止まる）
// - カーソル位置による記法表示の判定（DecorateContext.revealed）
// - 記法表示中のブロックの範囲ではインライン記号も隠さない（revealedBlockSpans）
// - ソース表示の切り替え（sourceMode / setSourceMode）と、装飾の作り直し（refreshDecorations）
import type { Extension } from "@codemirror/state";
import { blockField } from "./blockField";
import { imeExtension } from "./ime";
import { inlinePlugin } from "./inlinePlugin";
import { sourceMode } from "./registry";

/** 共通制御をひとまとめにした拡張。ソース表示で始めるときは initialSourceMode を true にする。 */
export function livePreview(initialSourceMode = false): Extension {
  return [sourceMode.init(() => initialSourceMode), imeExtension, blockField, inlinePlugin];
}

export * from "./registry";
export { imeComposing, setComposing, compositionEnded, composingAtPress, COMMIT_PRESS_MS } from "./ime";
export { buildInlineDecorations, collectInlineDecorations, isAllowedInPlugin } from "./inlinePlugin";
export { buildBlockState, blockField, mapEntries, revealedBlockSpans } from "./blockField";
export type { BlockEntry, BlockState } from "./blockField";
export { isBlockRevealed, isLineRevealed, selectionLineSpans, touches } from "./reveal";
export type { Span } from "./reveal";
export { buildStats } from "./stats";
