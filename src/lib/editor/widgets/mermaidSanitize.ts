// Mermaid が出力した SVG の無害化（MM1、設計書 6.3・9.3.3、N-09）。
//
// Mermaid は securityLevel: 'strict' で描くが、出力をそのまま信じず、DOMPurify にもう一度通す（二重の守り）。
// 残すのは図を描く SVG の要素と属性だけ。次のものは必ず消す：
// - スクリプトを動かせるもの：<script>・イベント属性（on…）・javascript: などの URL（DOMPurify の既定）
// - 移動・読み込みを起こせるもの：<a>（中の図形と文字は残す）・<image>・<use>・<foreignObject>・<style>・
//   アニメーション（<animate> など。属性を後から書き換えられる）・<feImage>、href／xlink:href の属性、
//   `#` で始まらない url(…) を含む属性（fill="url(https://…)" など。CSS のエスケープ \75 rl( も見る）
// Mermaid 13 の出力は、どの図の種類でも <style>・<foreignObject>・<a> を使わない（文字は SVG の <text>。設計書 9.3.3）。
// <a> はクリックの定義（click … href）から作られるので、消してリンクを効かなくする。
import DOMPurify from "dompurify";
import type { Config, DOMPurify as DOMPurifyInstance, UponSanitizeAttributeHook } from "dompurify";

const FORBID_TAGS = [
  "a",
  "image",
  "use",
  "foreignObject",
  "style",
  "script",
  "animate",
  "animateMotion",
  "animateTransform",
  "animateColor",
  "set",
  "feImage",
  "iframe",
  "object",
  "embed",
];

const FORBID_ATTR = ["href", "xlink:href", "src", "srcset", "action", "formaction", "background", "ping"];

/** CSS のエスケープ（`\75` や `\u` の形）を戻す。url( の判定を逃れる書き方を見逃さないため */
export function decodeCssEscapes(text: string): string {
  return text.replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/gs, (_m, hex: string | undefined, ch: string | undefined) => {
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
    }
    return ch ?? "";
  });
}

/**
 * 属性の値が外のものを読み込みうるか。url(…) は `#` で始まる文書の中の参照（矢印の印・グラデーション）だけを許す。
 * image-set( など url( を書かずに読み込む書き方と、@import・expression( も拒む。
 */
export function referencesExternal(value: string): boolean {
  const text = decodeCssEscapes(value).replace(/\/\*[\s\S]*?\*\//g, "").toLowerCase();
  if (/@import|expression\s*\(|image-set\s*\(|image\s*\(|cross-fade\s*\(|element\s*\(|src\s*\(/.test(text)) return true;
  const re = /url\s*\(\s*(['"]?)\s*([^'")\s]*)/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    if (!(m[2] ?? "").startsWith("#")) return true;
  }
  return false;
}

const attributeHook: UponSanitizeAttributeHook = (_node, data) => {
  if (referencesExternal(data.attrValue)) data.keepAttr = false;
};

const CONFIG: Config = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS,
  FORBID_ATTR,
  ALLOW_DATA_ATTR: true,
  ALLOW_UNKNOWN_PROTOCOLS: false,
};

const SVG_NS = "http://www.w3.org/2000/svg";

/** ウィンドウごとの DOMPurify（フックを 1 度だけ付ける） */
const purifiers = new WeakMap<Window, DOMPurifyInstance>();

/**
 * SVG の文字列を無害化し、今の文書の <svg> 要素にして返す。根が <svg> でなければ null（描けない扱い）。
 * 文字列に戻さず DOM のまま渡す（文字列をもう一度 HTML として解釈させない）。
 */
export function sanitizeMermaidSvg(svg: string, win: Window & typeof globalThis = window): SVGSVGElement | null {
  let purify = purifiers.get(win);
  if (purify === undefined) {
    purify = DOMPurify(win);
    purify.addHook("uponSanitizeAttribute", attributeHook);
    purifiers.set(win, purify);
  }
  const fragment = purify.sanitize(svg, { ...CONFIG, RETURN_DOM_FRAGMENT: true });
  // 型の上では null がありうる（DOMPurify が使えない環境）。そのときも描かない
  if (fragment === null || fragment.childElementCount !== 1) return null;
  const root = fragment.firstElementChild;
  if (root === null || root.namespaceURI !== SVG_NS || root.localName !== "svg") return null;
  return root as SVGSVGElement;
}
