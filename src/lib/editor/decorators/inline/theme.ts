// インライン装飾の見た目（外部のフォント・画像は読み込まない。設計書 6.1）。
// 色は画面全体の変数（Shell.svelte の --link など。値は配色のトークン。DS1）を使い、無ければライトの値にする。
import { HighlightStyle, defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

/**
 * 既定の色分けの色 → 画面全体の変数（Shell.svelte。ライト・ダークで値が変わる。FX1）。
 * 既定の色はライトの背景向けなので、ダークでは読めない。変数が無いときは SYNTAX_LIGHT_FALLBACK（ライトの値）にする。
 */
export const SYNTAX_COLOR_VARS: Readonly<Record<string, string>> = {
  "#404740": "--syn-meta",
  "#708": "--syn-keyword",
  "#219": "--syn-atom",
  "#164": "--syn-literal",
  "#a11": "--syn-string",
  "#e40": "--syn-regexp",
  "#00f": "--syn-definition",
  "#30a": "--syn-local",
  "#085": "--syn-type",
  "#167": "--syn-class",
  "#256": "--syn-macro",
  "#00c": "--syn-property",
  "#940": "--syn-comment",
  "#f00": "--syn-invalid",
};

/** 変数が無いときの構文の色（Shell.svelte のライトの値と同じ。theme.test.ts で確かめる。DS1） */
export const SYNTAX_LIGHT_FALLBACK: Readonly<Record<string, string>> = {
  "--syn-meta": "#404740",
  "--syn-keyword": "#770088",
  "--syn-atom": "#221199",
  "--syn-literal": "#116644",
  "--syn-string": "#aa1111",
  "--syn-regexp": "#b93a00",
  "--syn-definition": "#0000ff",
  "--syn-local": "#3300aa",
  "--syn-type": "#007a4a",
  "--syn-class": "#116677",
  "--syn-macro": "#225566",
  "--syn-property": "#0000cc",
  "--syn-comment": "#994400",
  "--syn-invalid": "#cc0000",
};

/**
 * 構文の色分け。CodeMirror の既定（defaultHighlightStyle）から、見出しの下線を外し、色を変数にしたもの。
 * setup.ts は既定の色分けを fallback（ほかに色分けが無いときだけ効く）で入れているので、
 * これを入れると既定の代わりにこれが効く（コードブロックの色分けも、色以外は既定と同じ）。
 */
export const markdownHighlightStyle = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec) => {
    const specTags = Array.isArray(spec.tag) ? spec.tag : [spec.tag];
    const colorVar = typeof spec.color === "string" ? SYNTAX_COLOR_VARS[spec.color] : undefined;
    const colored = colorVar === undefined ? spec : { ...spec, color: `var(${colorVar}, ${SYNTAX_LIGHT_FALLBACK[colorVar] ?? String(spec.color)})` };
    return specTags.includes(tags.heading) ? { ...colored, textDecoration: "none" } : colored;
  }),
);

const muted = "var(--muted, #727171)";
const border = "var(--border, #e3e3e3)";
const fg = "var(--fg, #1a1a1a)";
const heading = "var(--heading, #1b2a4a)";
const link = "var(--link, #316745)";
const linkUnderline = "var(--link, #316745)";
// インラインコード・タグの地は透過（選択範囲は文字の後ろの層に描かれるので、不透明な地では選択範囲が隠れる。DS1）
const codeInlineBg = "var(--code-inline-bg, rgb(27 42 74 / 0.12))";
const codeFg = "var(--code-fg, #111c33)";
const codeBg = "var(--code-bg, #fbfaf5)";
const tagFg = "var(--tag-fg, #254d34)";
const tagBg = "var(--tag-bg, rgb(49 103 69 / 0.12))";
/** コード・型番の字（font.family.mono に日本語の等幅を足したもの。tokens.css の --font-mono。DS3） */
export const EDITOR_FONT_MONO = 'var(--font-mono, Consolas, "BIZ UDGothic", "MS Gothic", "SFMono-Regular", Menlo, ui-monospace, monospace)';
/** コードの字の大きさ：13px（本文 16px の 0.8125 倍。見出しの中でも同じ比にする。DS3） */
const CODE_SIZE = "0.8125em";

export const inlineTheme = EditorView.theme({
  // 見出し：行の class（記法表示中も付けたまま）。大きさは FS1 の表（2026-12-18。それまでの字の大きさの段から外した。設計書 12.11.9）：
  // 本文 16px で H1 26px・H2 23px・H3 20px・H4 18px。行の高さ（H1・H2 1.25、H3 1.3）は DS3 のまま。H5・H6 は本文と同じ大きさ（H6 は補足の色）。
  // 色は H1〜H5 とも留紺（ダークは胡粉。--heading）。H4 は DS3 で千歳緑（--subheading）にしたが、H1〜H3 と同じ留紺にした
  // （LK1。2026-12-18。同じ LK1 でリンクを千歳緑にした。設計書 12.11.10）
  ".cm-lp-h": { fontWeight: "bold", lineHeight: "1.4", color: heading },
  ".cm-lp-h1": { fontSize: "1.625em", lineHeight: "1.25" },
  ".cm-lp-h2": { fontSize: "1.4375em", lineHeight: "1.25" },
  ".cm-lp-h3": { fontSize: "1.25em", lineHeight: "1.3" },
  ".cm-lp-h4": { fontSize: "1.125em" },
  ".cm-lp-h5": { fontSize: "1em" },
  ".cm-lp-h6": { fontSize: "1em", color: muted },
  ".cm-lp-setext-mark": { color: muted },
  // 記法表示中の記号
  ".cm-lp-mark": { color: muted },
  // 文字の装飾
  ".cm-lp-strong": { fontWeight: "bold" },
  ".cm-lp-em": { fontStyle: "italic" },
  ".cm-lp-strike": { textDecoration: "line-through" },
  ".cm-lp-code": {
    fontFamily: EDITOR_FONT_MONO,
    fontSize: CODE_SIZE,
    color: codeFg,
    backgroundColor: codeInlineBg,
    borderRadius: "4px", // radius.sm
    padding: "0 4px", // space.1
  },
  // リンク（存在しないリンクは薄い色と破線の下線。L-04）：千歳緑（ダークは千歳緑・ダーク用。--link）、太さは本文と同じ（太字にしない）、
  // 下線は文字と同じ色の 1px（LK1。2026-12-18 に、リンクを太字にせず、下線を 1px にすると決めた。DS3 の留紺の semibold・下線 2px から変えた。
  // 設計書 12.11.10）。下線の位置は字から 2px（DS3 の 3px は 2px の線に合わせた値。1px の細い線を離しすぎると字と別の線に見えるので、1px 寄せた）。
  // 下線の色は、もとの決まりでは茜だが、茜は 1 画面 1 点（エディタのタブのアクティブの下線）にしたので、文字と同じ色にする（DS3。設計書 12.11.8）
  ".cm-lp-link": {
    color: link,
    textDecoration: "underline",
    textDecorationColor: linkUnderline,
    textDecorationThickness: "1px",
    textUnderlineOffset: "2px",
    cursor: "pointer",
  },
  // リンクの中の構文の色分けの要素（本文の行の URL の tags.url → --syn-atom など）は、リンクの色を受け継ぐ（LK1。URL の字も千歳緑、
  // まだ無いノートへのリンクの中は鈍色にする）。cm-lp- の装飾（インラインコード・タグなど）は自分の色のまま。
  // :where で詳しさを下げ、検索の一致・同じ所の強調の中を本文の色にする指定（EDITOR_CHROME_STYLES）が勝つようにする
  ".cm-lp-link :where(:not([class*='cm-lp-']))": { color: "inherit" },
  // 薄さは opacity でなく muted の色で出す（opacity では文字と背景のコントラストが足りない。FX1）。下線も同じ色
  ".cm-lp-link-missing": { color: muted, textDecorationStyle: "dashed", textDecorationColor: muted },
  // タグ：千歳緑のチップ（極淡の地＋濃の文字・角丸 full）。字の大きさ・太さは本文のまま（本文の中で書き換える字なので。DS3）
  ".cm-lp-tag": {
    color: tagFg,
    backgroundColor: tagBg,
    borderRadius: "9999px", // radius.full
    padding: "0 8px", // space.2（チップの水平の余白 10px は段に無いので 8px）
  },
  // 水平線：記号を隠した行の中央に線を引く
  ".cm-lp-hr": {
    backgroundImage: `linear-gradient(${border}, ${border})`,
    backgroundSize: "100% 1px",
    backgroundPosition: "center",
    backgroundRepeat: "no-repeat",
  },
  ".cm-lp-hr-src": { color: muted },
  // 引用：左の線（border-width.band の 4px。DS3）
  ".cm-lp-quote": { borderLeft: `4px solid ${border}`, paddingLeft: "12px", color: muted },
  // リスト
  ".cm-lp-bullet, .cm-lp-listmark": { color: muted },
  // 番号付きリストの番号は本文の一部なので、本文と同じ色にする（薄い色では読みにくい。FX1）
  ".cm-lp-listnum": { color: fg },
  // フロントマター
  ".cm-lp-frontmatter": {
    fontFamily: EDITOR_FONT_MONO,
    fontSize: CODE_SIZE,
    color: muted,
    backgroundColor: codeBg,
  },
});

/**
 * CodeMirror の既定のテーマの色のうち、文字の背景になるもの（選択範囲・検索の一致）を変数にする（FX1）。
 * 既定のダークの色は、選択範囲が背景とほとんど区別できず、検索の一致は文字とのコントラストが足りない。
 * 既定の規則（`&light`・`&dark` が付く）と詳しさを揃えるため、`.cm-editor` を重ねている（同じ詳しさなら、こちらが勝つ）。
 */
export const EDITOR_CHROME_STYLES = {
  "&.cm-editor .cm-selectionBackground": { background: "var(--selection-bg-blur, #e3e3e3)" },
  "&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    background: "var(--selection-bg, #e3e7ef)",
  },
  "&.cm-editor .cm-searchMatch": { backgroundColor: "var(--search-match-bg, #fef5db)" },
  "&.cm-editor .cm-searchMatch-selected": { backgroundColor: "var(--search-match-selected-bg, #f8b500)" },
  // 選択した文字列と同じ所の強調（highlightSelectionMatches）。CodeMirror の既定の半透明の緑の代わりに、千歳緑・極淡（ダークは千歳緑の container）
  "&.cm-editor .cm-selectionMatch": { backgroundColor: "var(--selection-match-bg, #e6ede9)" },
  // 検索の一致の中では一致の地を見せる（CodeMirror の既定と同じ。上の指定が既定の透明を上書きしないように）
  "&.cm-editor .cm-searchMatch .cm-selectionMatch": { backgroundColor: "transparent" },
  // 一致・同じ所の強調の中の文字は、本文の色にする（補足・タグ・構文の色は、一致の地の上では AA に足りないものがある。
  // 例：ダークのタグ 2.78:1、補足の色は選択中の一致の上で 2.69:1。一致の要素が内側なら一致の要素に、外側なら中の要素に効く。DS1）
  "&.cm-editor .cm-searchMatch, &.cm-editor .cm-searchMatch *, &.cm-editor .cm-selectionMatch, &.cm-editor .cm-selectionMatch *": { color: fg },
} as const satisfies Parameters<typeof EditorView.theme>[0];
const editorChromeTheme = EditorView.theme(EDITOR_CHROME_STYLES);

/** 見た目の拡張（テーマと色分け）。 */
export function inlineAppearance(): Extension {
  return [inlineTheme, editorChromeTheme, syntaxHighlighting(markdownHighlightStyle)];
}
