/**
 * 検索の結果で、1 件のノートに出す一致行の数の上限（F1。Q4 の 4 章の 2）。
 *
 * 一致行が多いノート（5,000 件の Vault で 200 件・5,393 行など）を全部描くと、DOM のノードが十数万個になり、
 * 描画に約 0.5 秒・メモリに約 270 MB かかった。最初の数行だけを出し、残りは「ほか N 行」のボタンで展開する。
 * 件数の表示（ノートごとの行数・合計の行数）は、隠した行も含めた数のまま。
 */

/** 畳んだ状態で 1 件のノートに出す一致行の数。 */
export const MATCH_PREVIEW_LINES = 3;

/**
 * 出す一致行と、隠す行の数。展開していれば全部。隠すのが 1 行だけなら、ボタンの代わりにその行を出す
 * （「ほか 1 行」のボタンは行そのものと同じ高さで、隠す意味が無い）。
 */
export function previewMatches<T>(
  matches: readonly T[],
  expanded: boolean,
  limit = MATCH_PREVIEW_LINES,
): { readonly shown: readonly T[]; readonly hidden: number } {
  if (expanded || matches.length <= limit + 1) return { shown: matches, hidden: 0 };
  return { shown: matches.slice(0, limit), hidden: matches.length - limit };
}
