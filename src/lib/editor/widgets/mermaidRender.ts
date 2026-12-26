// Mermaid の描画（MM1、設計書 9.3.3・6.1・6.3、X-03・N-09）。
//
// このファイルは図のあるノートを開いたときにだけ、動的 import で読み込む（mermaid.ts の loadMermaidRenderer）。
// Mermaid と DOMPurify はここからだけ import するので、起動時のチャンクには入らない（Q4 の起動の時間を延ばさない）。
//
// 設定（設計書 9.3.3）：
// - securityLevel: 'strict'。クリックの定義（click … call／callback）は Mermaid が無視し、リンク（click … href）は
//   出力の無害化（mermaidSanitize.ts）で <a> ごと消す。imageLabels は false（ラベルの <img> を描かない。読み込みが起きる）。
// - secure：図の文（%%{init: …}%%・前置きの config）から変えられない鍵。Mermaid が既に守る鍵（securityLevel など）に、
//   見た目の鍵（theme・themeVariables・fontFamily など）を足す（画面の配色と字を保ち、CSS を差し込ませない）。
// - Mermaid 13 は文字を SVG の <text> で描き（foreignObject を使わない）、CDN・Web フォント・アイコンのパックを
//   読みに行かない（アイコンのパックは登録しない。登録の無いアイコンは「?」の四角で描く）。
import mermaid from "mermaid";
import { sanitizeMermaidSvg } from "./mermaidSanitize";

/**
 * 図の字をエディタの字に固定する（設計書 9.3.3 の 5）。secure で守れるのは設定の一番上の鍵（fontFamily など）だけで、
 * 図の種類ごとの鍵（journey.taskFontFamily・sequence.actorFontFamily など）は図の文から変えられ、要素の
 * font-family（属性・style）として出る。Mermaid 自身は字を根の style の CSS 変数（var(--_ff) など）で渡すので、
 * var( で始まらない font-family を消す（要素は根の字を受け継ぐ）。字の大きさは図の種類ごとの設定のまま。
 */
export function pinFontFamily(svg: SVGSVGElement): void {
  for (const el of [svg, ...svg.querySelectorAll("*")]) {
    if (el.hasAttribute("font-family")) el.removeAttribute("font-family");
    if (el instanceof SVGElement || el instanceof HTMLElement) {
      const value = el.style.getPropertyValue("font-family").trim();
      if (value !== "" && !value.startsWith("var(")) el.style.removeProperty("font-family");
    }
  }
}

/** 図の文から変えさせない見た目の鍵（Mermaid の既定の secure に足す） */
export const MERMAID_SECURE_KEYS: readonly string[] = [
  "theme",
  "themeVariables",
  "themeCSS",
  "darkMode",
  "fontFamily",
  "altFontFamily",
  "fontSize",
  "look",
  "handDrawnSeed",
  "imageLabels",
  "htmlLabels",
  "legacyMathML",
  "forceLegacyMathML",
];

/** 描画に使う配色と字（mermaid.ts がエディタの画面の変数から作る） */
export interface MermaidTheme {
  readonly dark: boolean;
  readonly fontFamily: string;
  /** Mermaid のテーマ変数（base テーマに渡す） */
  readonly variables: Readonly<Record<string, string>>;
}

export type MermaidOutcome =
  | { readonly kind: "svg"; readonly svg: SVGSVGElement }
  | { readonly kind: "error"; readonly message: string };

let initialized = false;

function initialize(): void {
  if (initialized) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    imageLabels: false,
    suppressErrorRendering: true,
    secure: [...MERMAID_SECURE_KEYS],
    theme: "base",
  });
  initialized = true;
}

/** 図ごとの id（SVG の中の id の頭にもなる）。同じ図は同じ id（中身も同じなので重なってもよい）、違う図は違う id */
export function diagramId(source: string, dark: boolean): string {
  let h = 0x811c9dc5;
  const text = (dark ? "d" : "l") + source;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `earlymd-mermaid-${h.toString(36)}`;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error && e.message.trim() !== "") return e.message;
  return String(e);
}

/** 1 つの図を描く。失敗（構文エラー・上限を超えた・無害化で根が残らない）は error で返す（例外を投げない） */
export async function renderMermaid(source: string, theme: MermaidTheme): Promise<MermaidOutcome> {
  initialize();
  try {
    const result = await mermaid.render(diagramId(source, theme.dark), source, {
      config: {
        theme: "base",
        darkMode: theme.dark,
        fontFamily: theme.fontFamily,
        themeVariables: { ...theme.variables, fontFamily: theme.fontFamily, darkMode: theme.dark },
      },
    });
    const svg = sanitizeMermaidSvg(result.svg);
    if (svg === null) return { kind: "error", message: "描画の結果を表示できません" };
    pinFontFamily(svg);
    return { kind: "svg", svg };
  } catch (e) {
    return { kind: "error", message: errorMessage(e) };
  }
}
