// ライブプレビューのブロック装飾（D3）：表・コードブロック（Mermaid の図を含む。MM1）・画像。
// 共通の仕組み（livepreview/ の blockDecorators）に登録するだけで、IME 変換中の停止・カーソル位置による
// 記法表示・ソース表示の切り替え・変わったブロックだけの作り直しが効く（設計書 9.1）。
// 見た目（色・余白）はここのテーマで決める。外部のフォント・画像は読み込まない（設計書 6.1）。
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { blockDecorators } from "../../livepreview";
import type { BlockDecorator } from "../../livepreview";
import { fencedCodeDecorator, indentedCodeDecorator } from "./code";
import { imageDecorator, imageRefreshGeneration } from "./image";
import { tableDecorator } from "./table";
import { EDITOR_FONT_MONO } from "../inline/theme";
import { tableCellEditing } from "../../widgets/tableCellEditor";
import { mermaidKeys } from "../../widgets/mermaid";

export { fencedCodeDecorator, indentedCodeDecorator } from "./code";
export {
  imageDecorator,
  imageRefOf,
  imageRefreshGeneration,
  isExternalUrl,
  isImagePath,
  parseSize,
  readMarkdownImage,
  readWikiImage,
} from "./image";
export { tableDecorator } from "./table";

export const blockDecoratorList: readonly BlockDecorator[] = [
  tableDecorator,
  fencedCodeDecorator,
  indentedCodeDecorator,
  imageDecorator,
];

// コードの字（font.family.mono。インラインコードと同じ）と大きさ（コード 13px＝本文 16px の 0.8125 倍。DS3）
const MONO = EDITOR_FONT_MONO;
const CODE_SIZE = "0.8125em";

// 色は画面全体の変数（Shell.svelte。ライト・ダークで値が変わる。値は配色のトークン。DS1）を使い、無ければライトの色にする（FX1）
const border = "var(--table-border, #e3e3e3)";
const muted = "var(--muted, #727171)";

const blockTheme = EditorView.baseTheme({
  // 表
  ".cm-lp-table": { padding: "4px 0", overflowX: "auto", cursor: "text" },
  ".cm-lp-table table": { borderCollapse: "collapse", margin: "0" },
  ".cm-lp-table th, .cm-lp-table td": {
    border: `1px solid ${border}`,
    padding: "4px 12px", // space.1・space.3（DS3）
    textAlign: "left",
    whiteSpace: "pre-wrap",
    verticalAlign: "top",
  },
  ".cm-lp-table th": { fontWeight: "600", backgroundColor: "var(--table-head-bg, #fbfaf5)" },
  ".cm-lp-table-src": { fontFamily: MONO, fontSize: CODE_SIZE },
  // コードブロック
  ".cm-lp-codeblock": { fontFamily: MONO, fontSize: CODE_SIZE, backgroundColor: "var(--code-bg, #fbfaf5)" },
  ".cm-lp-codeblock-begin": { borderTopLeftRadius: "4px", borderTopRightRadius: "4px" },
  ".cm-lp-codeblock-end": { borderBottomLeftRadius: "4px", borderBottomRightRadius: "4px" },
  ".cm-lp-codelang": { fontSize: "12px", color: muted, userSelect: "none" }, // font.size.xs（DS3）
  // Mermaid の図（MM1、設計書 9.3.3）。図の配色はテーマ変数で渡す（widgets/mermaid.ts）。エラーは品紅（semantic.error）
  ".cm-lp-mermaid": { padding: "8px 0", userSelect: "none" }, // space.2（DS3）
  ".cm-lp-mermaid-svg": { display: "flex", justifyContent: "center", overflowX: "auto" },
  ".cm-lp-mermaid-svg > svg": { display: "block", height: "auto" },
  ".cm-lp-mermaid-loading": { color: muted, fontSize: "0.8125em" }, // 補足の 13px（DS3）
  ".cm-lp-mermaid.cm-lp-mermaid-has-error": {
    border: "1px solid var(--error, #9e005e)",
    borderRadius: "4px",
    padding: "8px 12px", // space.2・space.3（DS3）
    margin: "4px 0",
    userSelect: "text",
  },
  ".cm-lp-mermaid-error-title": { color: "var(--error, #9e005e)", fontWeight: "600", fontSize: "0.8125em" },
  ".cm-lp-mermaid-error-message, .cm-lp-mermaid-source": {
    fontFamily: MONO,
    fontSize: CODE_SIZE,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    margin: "4px 0 0",
  },
  ".cm-lp-mermaid-error-message": { color: "var(--error, #9e005e)" },
  ".cm-lp-mermaid-source": { backgroundColor: "var(--code-bg, #fbfaf5)", padding: "4px 8px", borderRadius: "4px" },
  // 画像
  ".cm-lp-image": { maxWidth: "100%" },
  ".cm-lp-image img": { maxWidth: "100%", verticalAlign: "bottom" },
  ".cm-lp-image-inline, .cm-lp-image-cell": { display: "inline-block" },
  ".cm-lp-image-block, .cm-lp-image-line": { display: "block", padding: "4px 0" },
  ".cm-lp-image-external, .cm-lp-image-error": {
    display: "inline-block",
    border: `1px dashed ${border}`,
    borderRadius: "4px",
    padding: "0 8px", // space.2（DS3）
    color: muted,
    fontSize: "0.8125em", // 補足の 13px（本文 16px の 0.8125 倍。DS3）
  },
  ".cm-lp-image-label": { marginRight: "0.5em" },
  ".cm-lp-image-url": { fontFamily: MONO, wordBreak: "break-all" },
});

/** D3 のブロック装飾をすべて登録する拡張（decorations.ts が入れる） */
export function blockDecorations(): Extension {
  // 表のセルの中の編集（TE1、設計書 9.3.2）
  return [imageRefreshGeneration, blockDecoratorList.map((d) => blockDecorators.of(d)), blockTheme, tableCellEditing(), mermaidKeys()];
}
