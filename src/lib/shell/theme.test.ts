// 配色の試験（FX1・DS1・DS2）。Shell.svelte の配色の変数（ライト・ダーク）を読み、
// (1) 値が配色のトークンか、DS1 で残すと決めた値（構文の色）であること、
// (2) 画面で実際に重なる文字と地の組み合わせ（設計書 12.11 の対応表）がどれも WCAG AA（文字 4.5:1。大きな文字・部品の線・印は 3:1）以上であること
// を確かめる。DS2 では、操作の部品（controls.css のボタン・入力欄・チェックボックス）の文字と地・枠の組み合わせと、
// controls.css が Shell.svelte の変数だけで色を指定していること、ダイアログのボタンが既定の見た目のまま残っていないことも確かめる。
// DS3 では、色以外のトークン（tokens.css のフォント・影）と、部品の CSS の文字の大きさ・角丸・影・茜の使い所がトークンの段にあることを確かめる。
import { describe, expect, it } from "vitest";
import blockThemeSource from "../editor/decorators/block/index.ts?raw";
import inlineThemeSource from "../editor/decorators/inline/theme.ts?raw";
import {
  EDITOR_CHROME_STYLES,
  SYNTAX_COLOR_VARS,
  SYNTAX_LIGHT_FALLBACK,
  markdownHighlightStyle,
} from "../editor/decorators/inline/theme";
import checkboxSource from "../editor/widgets/checkbox.ts?raw";
import setupSource from "../editor/setup.ts?raw";
import { EDITOR_FONT_MONO } from "../editor/decorators/inline/theme";
import { EDITOR_FONT_SANS } from "../editor/setup";
import SHELL from "./Shell.svelte?raw";
import CONTROLS from "./controls.css?raw";
import TOKENS_CSS from "./tokens.css?raw";

/** 画面の部品（src/lib の .svelte）の中身。ダイアログ・帯のボタンに既定の見た目が残っていないかを見る */
const SVELTE_SOURCES: Readonly<Record<string, string>> = import.meta.glob("../**/*.svelte", { query: "?raw", import: "default", eager: true });

type Rgba = readonly [number, number, number, number];
type Palette = ReadonlyMap<string, string>;

function varsIn(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of block.matchAll(/--([\w-]+):\s*([^;]+);/g)) out.set(m[1] ?? "", (m[2] ?? "").trim());
  return out;
}

/** ライト（`:root`）と、ダーク（`prefers-color-scheme: dark` の中で上書きしたもの）の変数。 */
function palettes(): { light: Palette; dark: Palette; darkOnly: Palette } {
  const lightStart = SHELL.indexOf(":global(:root) {");
  const darkStart = SHELL.indexOf("@media (prefers-color-scheme: dark)");
  if (lightStart < 0 || darkStart < 0) throw new Error("Shell.svelte に配色の変数が見つからない");
  const light = varsIn(SHELL.slice(lightStart, SHELL.indexOf("}", lightStart)));
  const darkOnly = varsIn(SHELL.slice(darkStart, SHELL.indexOf("}", SHELL.indexOf(":global(:root) {", darkStart))));
  return { light, dark: new Map([...light, ...darkOnly]), darkOnly };
}

function parseColor(value: string, palette: Palette, depth = 0): Rgba {
  const v = value.trim();
  const ref = /^var\(--([\w-]+)\)$/.exec(v);
  if (ref) {
    const target = palette.get(ref[1] ?? "");
    if (target === undefined || depth > 5) throw new Error(`変数が無い：${v}`);
    return parseColor(target, palette, depth + 1);
  }
  if (v === "white") return [255, 255, 255, 1];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = (hex[1] ?? "").length === 3 ? [...(hex[1] ?? "")].map((c) => c + c).join("") : (hex[1] ?? "");
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*(?:[/,]\s*([\d.]+))?\s*\)$/.exec(v);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])];
  throw new Error(`色として読めない：${v}`);
}

/** 半透明の色を下の色に重ねた色（不透明）。 */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [...[0, 1, 2].map((i) => (top[i] ?? 0) * a + (bottom[i] ?? 0) * (1 - a)), 1] as unknown as Rgba;
}

function luminance(c: Rgba): number {
  const ch = (x: number): number => {
    const s = x / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

// ── 配色のトークン（color.*。値は repo の中に持つ。設計書 6.1） ──
const TOKENS: Readonly<Record<string, string>> = {
  "brand.primary.strong": "#111C33",
  "brand.primary": "#1B2A4A",
  "brand.primary.soft": "#5E6B82",
  "brand.primary.subtle": "#E3E7EF",
  "brand.accent.strong": "#891E23",
  "brand.accent": "#B7282E",
  "brand.accent.soft": "#D47E82",
  "brand.accent.subtle": "#F6E5E6",
  "brand.secondary.strong": "#254D34",
  "brand.secondary": "#316745",
  "brand.secondary.soft": "#83A48F",
  "brand.secondary.subtle": "#E6EDE9",
  "semantic.success": "#009C9E",
  "semantic.success.strong": "#005657",
  "semantic.success.subtle": "#DBF1F1",
  "semantic.warning": "#F8B500",
  "semantic.warning.strong": "#886400",
  "semantic.warning.subtle": "#FEF5DB",
  "semantic.error": "#9E005E",
  "semantic.error.strong": "#570034",
  "semantic.error.subtle": "#F1DBE8",
  "semantic.info": "#2792C3",
  "semantic.info.strong": "#15506B",
  "semantic.info.subtle": "#E1F0F7",
  "neutral.text": "#1A1A1A",
  "neutral.muted": "#727171",
  "neutral.border": "#91989F",
  "neutral.border-subtle": "#E3E3E3",
  "neutral.surface": "#FBFAF5",
  "neutral.base-bg": "#FFFFFC",
  "neutral.white": "#FFFFFF",
  "neutral.on-dark": "#FFFFFC",
  "dark.background": "#111C33",
  "dark.surface": "#1B2A4A",
  "dark.surface-raised": "#233457",
  "dark.border": "#475470",
  "dark.text": "#FFFFFC",
  "dark.text-muted": "#AEB7C7",
  "dark.text-disabled": "#7C8799",
  "dark.on-light": "#1B2A4A",
  "dark.primary": "#FFFFFC",
  "dark.accent": "#D47E82",
  "dark.secondary": "#83A48F",
  "dark.warning": "#F8B500",
  "dark.warning-container": "#4C493A",
  "dark.error": "#CF80AF",
  "dark.error-container": "#38214E",
  "dark.info": "#419FCA",
  "dark.info-container": "#1E4165",
  "dark.secondary-container": "#203749",
  "dark.overlay": "rgb(5 10 22 / 0.6)",
  "focus.ring-color": "#2792C3",
  // モーダルのオーバーレイ（もともと透過の値）
  "overlay.light": "rgb(27 42 74 / 0.45)",
};

/**
 * 対応表（設計書 12.11）：変数 → ライト・ダークのトークン。
 * ダークの面は留紺の階層（2026-12-16 に灰色から変えた）。
 * "×12%" は、その色の 12% の透過（エディタの地の上で、対応する実色のトークンに近い色になる。選択範囲を透かすために透過にした）。
 */
const MAPPING: Readonly<Record<string, readonly [string, string]>> = {
  bg: ["neutral.base-bg", "dark.background"],
  "pane-bg": ["neutral.surface", "dark.surface"],
  raised: ["neutral.white", "dark.surface-raised"],
  border: ["neutral.border-subtle", "dark.border"],
  "border-strong": ["neutral.border", "dark.border"],
  hover: ["brand.primary.subtle", "dark.surface-raised"],
  "hover-raised": ["brand.primary.subtle", "dark.surface"],
  "hover-strong": ["neutral.border", "dark.border"],
  overlay: ["overlay.light", "dark.overlay"],
  fg: ["neutral.text", "dark.text"],
  muted: ["neutral.muted", "dark.text-muted"],
  "muted-hover": ["neutral.text", "dark.text-muted"],
  heading: ["brand.primary", "dark.text"],
  // DS3：ダイアログの小見出し（DS3 では H4 にも使った。LK1 で H4 は heading にした）。ダークは胡粉（千歳緑・ダーク用は選択範囲の上で 3.84:1 と足りない）
  subheading: ["brand.secondary", "dark.text"],
  "disabled-fg": ["neutral.border", "dark.text-disabled"],
  "disabled-bg": ["brand.primary.subtle", "dark.border"],
  primary: ["brand.primary", "dark.primary"],
  "on-primary": ["neutral.on-dark", "dark.on-light"],
  // DS2：ボタンの hover と補助のボタン。ダークの主ボタン（胡粉）・危険なボタン（品紅・ダーク用）には一段濃い段が無いので、明るい極淡の段にする
  "primary-hover": ["brand.primary.strong", "brand.primary.subtle"],
  secondary: ["brand.secondary", "dark.secondary"],
  "secondary-hover-bg": ["brand.secondary.subtle", "dark.secondary-container"],
  "danger-hover": ["semantic.error.strong", "semantic.error.subtle"],
  accent: ["brand.accent", "dark.accent"],
  // LK1：リンクの文字と下線は千歳緑（2026-12-18。DS3 では留紺／胡粉）
  link: ["brand.secondary", "dark.secondary"],
  "tag-fg": ["brand.secondary.strong", "dark.text"],
  "tag-bg": ["brand.secondary×12%", "dark.secondary×18%"],
  "code-fg": ["brand.primary.strong", "dark.text"],
  "code-inline-bg": ["brand.primary×12%", "dark.border×47%"],
  warn: ["semantic.warning.strong", "dark.warning"],
  "warn-band": ["semantic.warning", "dark.warning"],
  "warn-bg": ["semantic.warning.subtle", "dark.warning-container"],
  error: ["semantic.error", "dark.error"],
  "error-on-raised": ["semantic.error", "dark.text"],
  "on-error": ["neutral.on-dark", "dark.background"],
  "error-bg": ["semantic.error.subtle", "dark.error-container"],
  info: ["semantic.info", "dark.info"],
  "info-bg": ["semantic.info.subtle", "dark.info-container"],
  focus: ["focus.ring-color", "dark.info"],
  "code-bg": ["neutral.surface", "dark.surface"],
  "table-head-bg": ["neutral.surface", "dark.surface"],
  "table-border": ["neutral.border-subtle", "dark.border"],
  "selection-bg": ["brand.primary.subtle", "dark.info-container"],
  "selection-bg-blur": ["neutral.border-subtle", "dark.surface-raised"],
  "search-match-bg": ["semantic.warning.subtle", "dark.warning-container"],
  "search-match-selected-bg": ["semantic.warning", "semantic.warning.strong"],
  "highlight-bg": ["semantic.warning", "dark.warning-container"],
  "selection-match-bg": ["brand.secondary.subtle", "dark.secondary-container"],
};

/** 構文の色（DS1 の前の値。2026-12-16 に変えないと決めた） */
const SYNTAX_BEFORE: Readonly<Record<string, readonly [string, string]>> = {
  "syn-meta": ["#404740", "#b0b6bc"],
  "syn-keyword": ["#770088", "#c792ea"],
  "syn-atom": ["#221199", "#79b8ff"],
  "syn-literal": ["#116644", "#85e89d"],
  "syn-string": ["#aa1111", "#ff9492"],
  "syn-regexp": ["#b93a00", "#ffab70"],
  "syn-definition": ["#0000ff", "#82aaff"],
  "syn-local": ["#3300aa", "#b392f0"],
  "syn-type": ["#007a4a", "#4ec9b0"],
  "syn-class": ["#116677", "#4fc1ff"],
  "syn-macro": ["#225566", "#9cdcfe"],
  "syn-property": ["#0000cc", "#79b8ff"],
  "syn-comment": ["#994400", "#959da5"],
  "syn-invalid": ["#cc0000", "#ff7b72"],
};

const sameColor = (a: Rgba, b: Rgba): boolean => [0, 1, 2, 3].every((i) => Math.abs((a[i] ?? 0) - (b[i] ?? 0)) < 0.001);

/** 期待するトークン（"×12%" はその色の 12% の透過）の色 */
function tokenColor(name: string): Rgba {
  const m = /^(.+)×(\d+)%$/.exec(name);
  if (m) {
    const base = parseColor(TOKENS[m[1] ?? ""] ?? "?", new Map());
    return [base[0], base[1], base[2], Number(m[2]) / 100];
  }
  const v = TOKENS[name];
  if (v === undefined) throw new Error(`トークンが無い：${name}`);
  return parseColor(v, new Map());
}

/**
 * リンク（.cm-lp-link）が乗る地（LK1）。エディタの地（本文・引用・見出し・表のセル（td は地を持たない）・ファイルモード）、表の見出しの行（th）、
 * 選択範囲（フォーカスのあるとき・無いとき）。アクティブ行の地は無い（highlightActiveLine を使っていない）。
 * 検索の一致・選択した文字列と同じ所の強調の中の文字は本文の色にする（EDITOR_CHROME_STYLES）ので、リンクの色は乗らない。
 */
const LINK_GROUNDS = ["bg", "table-head-bg", "selection-bg", "selection-bg-blur"] as const;

interface Pair {
  readonly name: string;
  readonly fg: Rgba;
  readonly bg: Rgba;
  readonly min: number;
}

/**
 * 画面で実際に重なる文字（と印）と地の組み合わせ（設計書 12.11 のコントラスト表）。
 * 地は「変数/その下の地」のように、透過の地を下の地に重ねて測る。
 */
function pairs(p: Palette): Pair[] {
  const c = (name: string): Rgba => parseColor(`var(--${name})`, p);
  /** "a/b/c"：c の上に b、その上に a を重ねた地 */
  const ground = (spec: string): Rgba =>
    spec
      .split("/")
      .reverse()
      .reduce<Rgba | null>((under, name) => (under === null ? c(name) : over(c(name), under)), null) ?? c("bg");
  const out: Pair[] = [];
  const add = (fg: string, grounds: readonly string[], min = 4.5): void => {
    for (const g of grounds) out.push({ name: `${fg} on ${g}`, fg: c(fg), bg: ground(g), min });
  };
  const surfaces = ["bg", "pane-bg", "raised"];
  // メニューの中の hover は --hover-raised（メニューの地の上で --hover を置き換える）
  const hovered = ["hover/bg", "hover/pane-bg", "hover-raised/raised"];
  // 本文・補足（hover・選択中の行の補足は --muted-hover に替える）
  add("fg", [...surfaces, ...hovered, "hover-strong/pane-bg", "hover-strong/hover/pane-bg", "code-bg", "table-head-bg"]);
  add("muted", [...surfaces, "code-bg", "table-head-bg"]);
  add("muted-hover", hovered);
  // 見出し（エディタ。LK1 から H4 も）・開いているノートの名前（ツリー。選ばれた行の上にもなる）
  add("heading", ["bg", "pane-bg", "hover/pane-bg"]);
  // リンクが乗る地（LK1）：LINK_GROUNDS（本文・引用・見出し・表のセル＝エディタの地、表の見出しの行、選択範囲（フォーカスの有無））
  add("link", LINK_GROUNDS);
  // インラインコード・タグ（本文と表の見出しの行の上）
  add("code-fg", ["code-inline-bg/bg", "code-inline-bg/table-head-bg"]);
  add("tag-fg", ["tag-bg/bg", "tag-bg/table-head-bg"]);
  // 状態の文字（エラーはペインの上。メニュー・ダイアログの上は --error-on-raised。注意は状態の帯）
  add("error", ["bg", "pane-bg"]);
  add("error-on-raised", ["raised", "hover-raised/raised"]);
  add("danger", ["pane-bg"]);
  add("warn", ["pane-bg"]);
  // 帯（注意・エラー・知らせ）の文字
  add("fg", ["warn-bg", "error-bg", "info-bg"]);
  // ボタン（主ボタン・危険なボタン）
  add("on-primary", ["primary"]);
  add("on-error", ["error"]);
  // エディタ：選択範囲・検索の一致の上の本文・リンク・見出し。検索のペインの一致の印
  for (const g of ["selection-bg", "selection-bg-blur", "search-match-bg", "search-match-selected-bg"]) add("fg", [g]);
  // 検索の一致・選択した文字列と同じ所の強調の中の文字は、すべて本文の色にする（theme.ts。補足・タグ・構文の色は一致の地の上で足りないものがある）
  for (const g of ["search-match-bg", "search-match-selected-bg", "selection-match-bg"]) {
    add("fg", [g, `tag-bg/${g}`, `code-inline-bg/${g}`]);
  }
  add("fg", ["highlight-bg"]);
  // 構文の色分け（本文の中の URL などにも付くので、本文の背景とコードブロックの両方）。
  // 選択範囲の上の色分けは、選択中だけの一時的な表示なので対象にしない（選択範囲の上の本文の色は上で確かめる）
  for (const name of new Set(Object.values(SYNTAX_COLOR_VARS))) add(name.slice(2), ["bg", "code-bg"]);
  // 部品の線・印（3:1）：エディタのタブのアクティブの下線（茜。タブの帯の上と hover の上）、フォーカスの輪・落とす先の枠（縹）、
  // チェックボックスの枠・面・印、注意の印（タブの ⚠）
  add("accent", ["pane-bg", "hover/pane-bg"], 3);
  // DS3：ペインのタブのアクティブの下線・アウトラインとタグの選択の左の線（留紺／胡粉。ペインの段と hover の上）、リンクの下線（リンクの文字と同じ色）
  add("heading", ["pane-bg", "hover/pane-bg"], 3);
  // DS3：ダイアログの小見出し（raised の上）。LK1 で H4 は --heading にしたので、エディタの地と選択範囲の上は heading で測る。
  // 見出し・リンクの文字も選択範囲の上に乗る（選択範囲は文字の後ろの層に描かれ、選ばれた文字の色は替えられない。リンクは上の LINK_GROUNDS）
  add("subheading", ["raised"]);
  add("heading", ["selection-bg", "selection-bg-blur"]);
  // 縹の輪は、hover の行（ペイン・メニューの中）に乗ることがある（キーボードで選んだ項目にマウスも乗せたとき・ツリーの選ばれた行）
  add("focus", [...surfaces, "hover/pane-bg", "hover-raised/raised"], 3);
  add("muted", ["bg"], 3);
  add("primary", ["bg"], 3);
  add("on-primary", ["primary"], 3);
  add("warn", ["bg", "hover/pane-bg"], 3);
  // 入力欄の枠（ダイアログの入力欄は raised の上、ツリー・検索のペイン・検索のパネルの欄はペインの段の上）。
  // DS1 ではツールバー・空のファイルモードの補助・知らせの帯のボタンの枠（エディタの地・帯の地の上）にも使っていたが、
  // DS2 でボタンは ghost・secondary・outline（枠は留紺／千歳緑／胡粉）になったので、地はこの 2 つだけ
  add("border-strong", ["raised", "pane-bg"], 3);
  // 選択範囲の上の補足・タグ・インラインコードの文字（選択範囲は文字の後ろの層に描かれる）
  for (const g of ["selection-bg", "selection-bg-blur"]) {
    add("muted", [g]);
    add("tag-fg", [`tag-bg/${g}`]);
    add("code-fg", [`code-inline-bg/${g}`]);
  }

  // ── 操作の部品（DS2。controls.css。設計書 12.11.7） ──
  // ボタンの文字：primary（面と hover）・danger（面と hover）・secondary（エディタの地と hover）
  add("on-primary", ["primary-hover"]);
  add("on-error", ["danger-hover"]);
  add("secondary", ["bg", "secondary-hover-bg"]);
  // outline・ghost の文字（留紺／胡粉）：ダイアログ（raised と、その中の hover）・ツールバーと検索のパネル（ペインの段）・
  // 保存の帯・知らせの帯（帯の地）・帯やペインの中の hover（--hover は不透明）
  add("heading", ["raised", "hover-raised/raised", "hover", "warn-bg", "error-bg", "info-bg"]);
  // ボタンの縁（3:1）：outline の枠（留紺／胡粉）、secondary の枠、primary・danger の面
  add("heading", ["raised", "pane-bg", "bg", "warn-bg", "error-bg", "info-bg"], 3);
  add("secondary", ["bg"], 3);
  add("primary", ["raised", "pane-bg"], 3);
  add("error", ["raised"], 3);
  // フォーカスの輪（縹）：帯の中のボタン
  add("focus", ["warn-bg", "error-bg", "info-bg"], 3);
  // 入力欄：focus の枠（留紺／胡粉）、error の枠（品紅）。文字・プレースホルダは上の fg・muted on raised
  add("heading", ["raised"], 3);
  add("error", ["raised"], 3);
  // チェックボックス：未選択の枠（鈍色／#AEB7C7）・hover の枠・選択の面（純白・raised・ペインの段の上）
  add("muted", ["raised", "pane-bg"], 3);
  add("primary", ["raised"], 3);
  return out;
}

/**
 * 測っても AA（3:1）に足りないと分かっていて、DS1・DS2 では直さない組み合わせ（設計書 12.11.4・12.11.7 に書いた）。
 * トークンの値どうしの組み合わせで、ほかに選べる段が無いもの。
 */
const KNOWN_SHORT: ReadonlySet<string> = new Set([
  // ライトの縹（フォーカスの輪）は、留紺・極淡（hover・選択中の行）の上では 2.83:1。ツリーの行のフォーカスの線（1px）が選ばれた行の上に乗る
  "ライト：focus on hover/pane-bg",
  "ライト：focus on hover-raised/raised",
  // 選択範囲の上の補足・タグの文字：選択範囲は文字の後ろの層に描かれ、選ばれた文字の色は替えられない（選んでいる間だけの表示。本文は 4.5:1 以上）。
  // ライトの鈍色（補足の色のトークンはこれだけ）は、留紺・極淡／白鼠の上で 3.93:1・3.79:1。
  "ライト：muted on selection-bg",
  "ライト：muted on selection-bg-blur",
  // 入力欄の枠（ふだん）：ライトは銀鼠（純白の上 2.92:1・生成りの上 2.79:1。罫線の色のトークンでいちばん濃い段）、
  // ダークはダークの罫線（color.dark.border #475470。raised の上 1.63:1・surface の上 1.88:1。ダークの罫線の色はこれだけ）。
  // focus の間は留紺／胡粉の枠と縹の輪で 3:1 を超える（DS2）
  "ライト：border-strong on raised",
  "ライト：border-strong on pane-bg",
  "ダーク：border-strong on raised",
  "ダーク：border-strong on pane-bg",
  // DS2：ライトの縹（フォーカスの輪）は、品紅・極淡（エラーの帯）の上で 2.68:1。保存できなかったときの帯の「再試行」のボタンの輪。
  // 縹はトークンのフォーカスの色（ほかに選べない）。輪は 2px で、ボタンの枠（留紺）と重ねて見える
  "ライト：focus on error-bg",
  // LK1：ダークのリンク（千歳緑・ダーク用 #83A48F）は、フォーカスのある選択範囲（color.dark.info-container #1E4165）の上で 3.84:1。
  // LK1 でリンクを千歳緑にすると決めたので、色は変えていない（案は設計書 12.11.10）。選んでいる間だけの表示
  "ダーク：link on selection-bg",
]);

describe("配色（トークンの値。DS1）", () => {
  const { light, dark, darkOnly } = palettes();

  it("対応表のすべての変数がライト・ダークの両方にあり、値が対応表のトークンと同じ", () => {
    const problems: string[] = [];
    for (const [name, [lt, dt]] of Object.entries(MAPPING)) {
      const lv = light.get(name);
      const dv = darkOnly.get(name);
      if (lv === undefined) problems.push(`ライトに --${name} が無い`);
      else if (!sameColor(parseColor(lv, light), tokenColor(lt))) problems.push(`ライトの --${name}（${lv}）が ${lt} でない`);
      if (dv === undefined) problems.push(`ダークに --${name} が無い`);
      else if (!sameColor(parseColor(dv, dark), tokenColor(dt))) problems.push(`ダークの --${name}（${dv}）が ${dt} でない`);
    }
    expect(problems).toEqual([]);
  });

  it("色の変数は、対応表の変数・構文の色・別の変数の参照（--danger）だけ（対応表に無い色を作らない）", () => {
    const allowed = new Set([...Object.keys(MAPPING), ...Object.keys(SYNTAX_BEFORE), "danger"]);
    expect([...light.keys(), ...darkOnly.keys()].filter((k) => !allowed.has(k))).toEqual([]);
    expect(light.get("danger")).toBe("var(--error)");
  });

  it("構文の色（--syn-*）は DS1 の前の値のまま（ライト・ダーク）。変数が無いときの既定値はライトの値と同じ", () => {
    for (const [name, [lv, dv]] of Object.entries(SYNTAX_BEFORE)) {
      expect(light.get(name), name).toBe(lv);
      expect(darkOnly.get(name), name).toBe(dv);
      expect(SYNTAX_LIGHT_FALLBACK[`--${name}`], name).toBe(lv);
    }
  });

  it("透過の地（インラインコード・タグ）は、エディタの地の上で対応する実色のトークンに近い色になる（各成分の差 10 以内）", () => {
    for (const [palette, name, token] of [
      [light, "code-inline-bg", "brand.primary.subtle"],
      [light, "tag-bg", "brand.secondary.subtle"],
      // ダーク：インラインコードは役割のトークンの code-bg（surface-raised）、タグは千歳緑のチップの地（secondary-container）
      [dark, "code-inline-bg", "dark.surface-raised"],
      [dark, "tag-bg", "dark.secondary-container"],
    ] as const) {
      const base = parseColor(palette.get("bg") ?? "", palette);
      const solid = over(parseColor(palette.get(name) ?? "", palette), base);
      const want = tokenColor(token);
      expect(
        [0, 1, 2].every((i) => Math.abs((solid[i] ?? 0) - (want[i] ?? 0)) <= 10),
        `${name}: ${solid.map((x) => Math.round(x)).join(",")} / ${token}`,
      ).toBe(true);
    }
  });

  it("朱鷺色（ロゴ専用）と、ライトでのダーク用トーン（茜・千歳緑の淡など）を使わない", () => {
    const toki = parseColor("#F09199", new Map());
    const darkTones = ["#D47E82", "#83A48F", "#CF80AF", "#419FCA", "#1FA8AA", "#AEB7C7"].map((v) => parseColor(v, new Map()));
    for (const [k, v] of [...light, ...darkOnly]) {
      if (v.startsWith("var(")) continue;
      expect(sameColor(parseColor(v, dark), toki), k).toBe(false);
    }
    for (const [k, v] of light) {
      if (v.startsWith("var(")) continue;
      expect(darkTones.some((t) => sameColor(parseColor(v, light), t)), `ライトの --${k}`).toBe(false);
    }
  });
});

describe("配色のコントラスト（WCAG AA。FX1・DS1）", () => {
  const { light, dark } = palettes();
  for (const [scheme, palette] of [
    ["ライト", light],
    ["ダーク", dark],
  ] as const) {
    it(`${scheme}：対応表の文字と地の組み合わせがどれも 4.5:1 以上（部品の線・印は 3:1 以上）`, () => {
      const results = pairs(palette).map((pair) => ({ ...pair, ratio: contrast(pair.fg, pair.bg) }));
      const failures = results
        .filter((pair) => pair.ratio < pair.min && !KNOWN_SHORT.has(`${scheme}：${pair.name}`))
        .map((pair) => `${pair.name}: ${pair.ratio.toFixed(2)} < ${pair.min}`);
      expect(failures).toEqual([]);
      // 足りないと分かっている組み合わせは、本当に足りない（直ったら KNOWN_SHORT から外す）
      for (const known of KNOWN_SHORT) {
        if (!known.startsWith(`${scheme}：`)) continue;
        const r = results.find((pair) => `${scheme}：${pair.name}` === known);
        expect(r !== undefined && r.ratio < r.min, known).toBe(true);
      }
    });
  }

  it("ダークは、色の変数をすべてダーク用の値で上書きしている（ライトの値のまま残さない）", () => {
    // danger：ライトと同じ式（var(--error)）で、上書きした error を指す。warn-band：山吹はトークンでもダークで同じ値（color.dark.warning）
    const keep = new Set(["danger", "warn-band"]);
    const notOverridden = [...light.keys()].filter((k) => !keep.has(k) && light.get(k) === dark.get(k));
    expect(notOverridden).toEqual([]);
  });

  it("構文の色分けの色はすべて変数で、ライト・ダークの両方に定義がある", () => {
    for (const spec of markdownHighlightStyle.specs) {
      if (spec.color === undefined) continue;
      const m = /^var\(--([\w-]+), [^)]+\)$/.exec(String(spec.color));
      expect(m, String(spec.color)).not.toBeNull();
      expect(light.has(m?.[1] ?? "")).toBe(true);
      expect(dark.has(m?.[1] ?? "")).toBe(true);
    }
  });

  it("エディタのテーマに色を直書きしない（変数の既定値だけ。ダークで変わらない色を作らない）", () => {
    const files = { "inline/theme.ts": inlineThemeSource, "block/index.ts": blockThemeSource, "checkbox.ts": checkboxSource };
    for (const [f, src] of Object.entries(files)) {
      // SYNTAX_COLOR_VARS の表（既定の色の名前）は除く
      const body = src.replace(/SYNTAX_COLOR_VARS[^}]*\}/s, "").replace(/SYNTAX_LIGHT_FALLBACK[^}]*\}/s, "");
      const bare = [...body.matchAll(/(#[0-9a-fA-F]{3,6}\b|\brgba?\([^)]*\)|\bwhite\b|\bblack\b)/g)].filter((m) => {
        const before = body.slice(Math.max(0, (m.index ?? 0) - 40), m.index);
        return !/var\(--[\w-]+,\s*$/.test(before);
      });
      expect(
        bare.map((m) => m[0]),
        f,
      ).toEqual([]);
    }
  });
});

describe("操作の部品の見た目（controls.css。DS2）", () => {
  const { light, dark } = palettes();
  // forced-colors の中（OS の色の名前を使う）を除いた本体
  const forcedStart = CONTROLS.indexOf("@media (forced-colors: active)");
  const body = CONTROLS.slice(0, forcedStart).replace(/\/\*[\s\S]*?\*\//g, "");

  it("色は Shell.svelte の変数だけで指定し、色を直書きしない（新しい色を作らない）", () => {
    expect(forcedStart).toBeGreaterThan(0);
    const bare = [...body.matchAll(/(#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\([^)]*\)|\b(?:white|black|silver|gray|grey)\b(?!-))/g)].map((m) => m[0]);
    expect(bare).toEqual([]);
    const used = new Set([...body.matchAll(/var\(--([\w-]+)\)/g)].map((m) => m[1] ?? ""));
    expect(used.size).toBeGreaterThan(10);
    const tokenVars = new Set([...TOKENS_CSS.matchAll(/--([\w-]+):/g)].map((m) => m[1] ?? ""));
    for (const name of used) {
      if (tokenVars.has(name)) continue; // 色以外のトークン（tokens.css。DS3）
      expect(light.has(name), `ライトに --${name}`).toBe(true);
      expect(dark.has(name), `ダークに --${name}`).toBe(true);
    }
  });

  it("ハイコントラストでは、ボタンに OS の色の枠を付け、チェックボックスを OS の部品に戻し、リンクの候補の選択を OS の選択の色で示す", () => {
    const forced = CONTROLS.slice(forcedStart);
    expect(forced).toMatch(/\.btn,[\s\S]*?border-color: ButtonText;/);
    // 自前の形の指定（display・大きさ・枠・地）をすべて元に戻す（display: inline-grid が残ると OS の部品の大きさが 0 になる）
    const box = /input\[type="checkbox"\] \{([^}]*)\}/.exec(forced)?.[1] ?? "";
    expect(box).toContain("appearance: auto;");
    for (const prop of ["display", "width", "height", "border", "background"]) expect(box, prop).toMatch(new RegExp(`\\b${prop}: revert;`));
    expect(forced).toMatch(/:checked::after \{\s*content: none;/);
    expect(forced).toMatch(/li\[aria-selected\] \{[^}]*background: Highlight;[^}]*color: HighlightText;/);
  });

  it("使っているボタン・入力欄の種類（class）は、すべて controls.css にある", () => {
    const used = new Set<string>();
    for (const src of Object.values(SVELTE_SOURCES)) {
      for (const m of src.matchAll(/["\s](btn-[a-z]+|input-sm)\b/g)) used.add(m[1] ?? "");
    }
    expect(used.size).toBeGreaterThan(4);
    for (const name of used) expect(CONTROLS, name).toContain(`.${name}`);
  });

  // ボタンの開きタグの属性（onclick={() => …} の "=>" の ">" で切らない）
  const buttonTags = (src: string): string[] => [...src.matchAll(/<button\b((?:=>|[^>])*)>/g)].map((m) => m[1] ?? "");
  const VARIANT = /\bbtn-(?:primary|outline|ghost|secondary|danger)\b/;
  /** 種類の class を持つか（"btn btn-outline" か、{["btn", 条件 ? "btn-danger" : "btn-primary"]}。どちらの枝も種類であること） */
  const hasKind = (attrs: string): boolean => {
    const plain = /class="([^"]*)"/.exec(attrs)?.[1];
    if (plain !== undefined) return /(?:^|\s)btn(?:\s|$)/.test(plain) && VARIANT.test(plain);
    const list = /class=\{\["btn",\s*[^?]+\?\s*"([\w-]+)"\s*:\s*"([\w-]+)"\]\}/.exec(attrs);
    return list !== null && VARIANT.test(list[1] ?? "") && VARIANT.test(list[2] ?? "");
  };

  it("ダイアログ・帯・ようこそ・空のファイルモード・ツリーのツールバー・通知のボタンは、どれも btn と種類の class を持つ（既定の見た目のまま残さない）", () => {
    // ボタンがすべて操作の部品のファイル（一覧の項目・タブなど、自分で形を描くボタンのあるファイルは footer の中だけを見る）
    const whole = [
      "shell/ConfirmDialog.svelte",
      "editor/save/SaveDialogs.svelte",
      "about/AboutDialog.svelte",
      "rename/LinkUpdateDialog.svelte",
      "editor/save/SaveBanner.svelte",
      "fileMode/FileShell.svelte",
      "fileMode/EmptyFileScreen.svelte",
      "shell/WelcomeScreen.svelte",
      "shell/NotificationList.svelte",
      "panes/fileTree/FileTree.svelte",
      "panes/shared/SortMenu.svelte", // 並び順の開閉のボタン（メニューの項目は除く。下）
    ];
    const bare: string[] = [];
    let checked = 0;
    for (const [file, src] of Object.entries(SVELTE_SOURCES)) {
      if (file.includes("/debug/")) continue; // 開発ビルドだけの検証用のパネル
      // glob のキーは、同じフォルダのものが ./ConfirmDialog.svelte の形になるので、ファイル名で比べる
      const scopes = whole.some((w) => file.endsWith(`/${w.split("/").pop() ?? w}`)) ? [src] : [...src.matchAll(/<footer>([\s\S]*?)<\/footer>/g)].map((m) => m[1] ?? "");
      // メニューの項目（role="menuitemradio"）はメニューの形で描く（操作のボタンではない）
      for (const attrs of scopes.flatMap(buttonTags).filter((a) => !/role="menuitemradio"/.test(a))) {
        checked++;
        if (!hasKind(attrs)) bare.push(`${file}: ${attrs.trim().slice(0, 80)}`);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(39);
    expect(bare).toEqual([]);
  });

  it("btn を付けたボタンは、どれも種類の class も持つ（形だけで色の無いボタンを作らない）", () => {
    const missing: string[] = [];
    for (const [file, src] of Object.entries(SVELTE_SOURCES)) {
      for (const attrs of buttonTags(src)) {
        if (/class=(?:"(?:[^"]*\s)?btn(?:\s|")|\{\["btn")/.test(attrs) && !hasKind(attrs)) missing.push(`${file}: ${attrs.trim().slice(0, 80)}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("エディタの検索の一致と、選択した文字列と同じ所の強調が重なるとき（DS1）", () => {
  const styles: Readonly<Record<string, Readonly<Record<string, string>>>> = EDITOR_CHROME_STYLES;
  // 詳しさ（クラスの数）。テーマの "&" は CodeMirror がテーマのクラス 1 つに置き換える
  const classes = (selector: string): number => (selector.replace(/&/g, ".theme").match(/\./g) ?? []).length;
  const bgOf = (selector: string): string | undefined => styles[selector]?.backgroundColor;

  it("一致の中の同じ所の強調は地を透明にし、一致の地が見える（同じ所の強調の指定より詳しい）", () => {
    const inner = "&.cm-editor .cm-searchMatch .cm-selectionMatch";
    const own = "&.cm-editor .cm-selectionMatch";
    expect(bgOf(inner)).toBe("transparent");
    expect(bgOf(own)).toBe("var(--selection-match-bg, #e6ede9)");
    expect(classes(inner)).toBeGreaterThan(classes(own));
  });

  it("同じ所の強調の中の一致は、一致の地を自分で持つ", () => {
    expect(bgOf("&.cm-editor .cm-searchMatch")).toBe("var(--search-match-bg, #fef5db)");
    expect(bgOf("&.cm-editor .cm-searchMatch-selected")).toBe("var(--search-match-selected-bg, #f8b500)");
  });

  it("一致・同じ所の強調の中の文字は本文の色（どちらが外側でも）", () => {
    const colorRule = Object.entries(styles).find(([, v]) => v.color !== undefined);
    expect(colorRule?.[1].color).toBe("var(--fg, #1a1a1a)");
    const selectors = (colorRule?.[0] ?? "").split(",").map((x) => x.trim());
    for (const sel of [".cm-searchMatch", ".cm-searchMatch *", ".cm-selectionMatch", ".cm-selectionMatch *"]) {
      expect(selectors).toContain(`&.cm-editor ${sel}`);
    }
  });
});

describe("文字・角丸・影・茜の使い所（DS3。設計書 12.11.8）", () => {
  // font.family・shadow のトークンの値。repo の中に持つ（設計書 6.1）
  const SANS = ["Segoe UI", "Yu Gothic UI", "游ゴシック", "Yu Gothic", "system-ui", "Noto Sans JP", "sans-serif"];
  const MONO = ["Consolas", "SFMono-Regular", "Menlo", "ui-monospace", "monospace"];
  const SHADOW_SM = "0 1px 3px rgb(27 42 74 / 0.1)";
  const SHADOW_MD = "0 6px 20px rgb(27 42 74 / 0.16)";
  const SHADOW_DARK = "0 6px 20px rgb(0 0 0 / 0.45)";
  const lightBlock = TOKENS_CSS.slice(0, TOKENS_CSS.indexOf("@media (prefers-color-scheme: dark)"));
  const darkBlock = TOKENS_CSS.slice(TOKENS_CSS.indexOf("@media (prefers-color-scheme: dark)"));
  const light = varsIn(lightBlock.replace(/\/\*[\s\S]*?\*\//g, ""));
  const dark = varsIn(darkBlock.replace(/\/\*[\s\S]*?\*\//g, ""));
  const family = (v: string): string[] => v.split(",").map((x) => x.trim().replace(/^"|"$/g, ""));

  it("フォントは font.family.sans のまま。コードの字は font.family.mono の Consolas の次に日本語の等幅だけを足したもの", () => {
    expect(family(light.get("font-sans") ?? "")).toEqual(SANS);
    expect(family(light.get("font-mono") ?? "")).toEqual([MONO[0], "BIZ UDGothic", "MS Gothic", ...MONO.slice(1)]);
    // エディタ（CodeMirror のテーマ）は変数を使い、無いときの既定値も同じ並び
    expect(EDITOR_FONT_SANS).toBe(`var(--font-sans, ${light.get("font-sans") ?? ""})`);
    expect(EDITOR_FONT_MONO).toBe(`var(--font-mono, ${light.get("font-mono") ?? ""})`);
  });

  it("影は shadow.sm・shadow.md（ライト）。ダークは影なしで、モーダルだけ shadow.dark", () => {
    expect(light.get("shadow-sm")).toBe(SHADOW_SM);
    expect(light.get("shadow-md")).toBe(SHADOW_MD);
    expect(light.get("shadow-modal")).toBe(SHADOW_MD);
    expect(dark.get("shadow-sm")).toBe("none");
    expect(dark.get("shadow-md")).toBe("none");
    expect(dark.get("shadow-modal")).toBe(SHADOW_DARK);
  });

  it("画面の字は UI のフォント（--font-sans）の 16px（FS1）・行の高さ 1.45（body。html の字の大きさは変えず rem は 16px のまま）、エディタの本文は 16px・1.7", () => {
    const both = /:global\(html\),\s*:global\(body\) \{([^}]*)\}/.exec(SHELL)?.[1] ?? "";
    expect(both).toContain("margin: 0;");
    expect(both).not.toMatch(/font/);
    const body = /(?<!,\n) {2}:global\(body\) \{([^}]*)\}/.exec(SHELL)?.[1] ?? ""; // html と並べた規則でない、body だけの規則
    expect(body).toMatch(/font-family: var\(--font-sans\);/);
    expect(body).toMatch(/font-size: 16px;/);
    expect(body).toMatch(/line-height: 1\.45;/);
    expect(setupSource).toMatch(/fontFamily: EDITOR_FONT_SANS,\s*fontSize: "16px",\s*lineHeight: "1\.7"/);
  });

  // 部品の CSS（.svelte の <style> と controls.css）。開発ビルドだけの検証用のパネルは除く
  const styleSources = (): [string, string][] => [
    ...Object.entries(SVELTE_SOURCES)
      .filter(([file]) => !file.includes("/debug/"))
      .map(([file, src]): [string, string] => [file, [...src.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1] ?? "").join("\n")]),
    ["controls.css", CONTROLS],
  ];
  const declarations = (prop: string): string[] =>
    styleSources().flatMap(([file, css]) =>
      [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(new RegExp(`(?:^|[\\s;{])${prop}:\\s*([^;]+);`, "g"))].map((m) => `${file}: ${(m[1] ?? "").trim()}`),
    );

  it("フォントの指定は、トークンの変数か親から受け継ぐもの（inherit）だけ（古いフォントの並びを残さない）", () => {
    const bad = declarations("font-family").filter((d) => !/: (?:var\(--font-(?:sans|mono)\)|inherit)$/.test(d));
    expect(bad).toEqual([]);
    for (const src of [inlineThemeSource, blockThemeSource, setupSource, SHELL]) {
      expect(src).not.toMatch(/Meiryo|Cascadia/);
    }
  });

  it("文字の大きさは FS1 の表の値（12・13・14・15・16・26px）だけ（それまでの字の大きさの段から外した。設計書 12.11.9）", () => {
    const allowed = new Set(["12px", "13px", "14px", "15px", "16px", "26px", "inherit"]);
    const bad = declarations("font-size").filter((d) => !allowed.has(d.split(": ").pop() ?? ""));
    expect(bad).toEqual([]);
  });

  // 字の大きさの規則：ファイル → font-size の宣言の一覧（書いてある順）。1 つの宣言を「条件 セレクタ: 値」の文字列にする。
  // 条件は、規則を囲む @media などの前置き（無ければ空）。同じセレクタが何度出ても、条件が違っても、すべて残す
  interface SizeRule {
    readonly condition: string;
    readonly selector: string;
    readonly value: string;
  }
  const fontSizeRuleList = (): Record<string, SizeRule[]> => {
    const out: Record<string, SizeRule[]> = {};
    for (const [file, css] of styleSources()) {
      const name = file.split("/").pop() ?? file;
      const stack: string[] = [];
      let buffer = "";
      for (const ch of css.replace(/\/\*[\s\S]*?\*\//g, "")) {
        if (ch === "{") {
          stack.push(buffer.trim().split(/\s+/).join(" "));
          buffer = "";
        } else if (ch === "}") {
          const selector = stack.pop() ?? "";
          if (!selector.startsWith("@")) {
            const condition = stack.filter((s) => s.startsWith("@")).join(" ");
            for (const d of `;${buffer}`.matchAll(/[\s;]font-size:\s*([^;]+)(?:;|$)/g)) (out[name] ??= []).push({ condition, selector, value: (d[1] ?? "").trim() });
          }
          buffer = "";
        } else buffer += ch;
      }
    }
    return out;
  };
  const fontSizeRules = (): Record<string, string[]> =>
    Object.fromEntries(Object.entries(fontSizeRuleList()).map(([f, rules]) => [f, rules.map((r) => `${r.condition === "" ? "" : `${r.condition} `}${r.selector}: ${r.value}`)]));

  it("部品ごとの文字の大きさが FS1 の表のとおり（ファイルごとに、条件・セレクタ・値の組を書いてある順に。設計書 12.11.9）", () => {
    // コメントは FS1 の表の行
    const EXPECTED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
      // ダイアログの見出し 16（18 から）・小見出し 15・コード 13・補足 13
      "AboutDialog.svelte": { h2: "16px", h3: "15px", pre: "13px" },
      "ConfirmDialog.svelte": { h2: "16px" },
      "LinkCandidateDialog.svelte": { h2: "16px" },
      "LinkUpdateDialog.svelte": { h2: "16px", ".reason, .note": "13px" },
      "SaveDialogs.svelte": { h2: "16px", h3: "15px", ".muted": "13px", pre: "13px" },
      // 右クリック・並び順・[≡]・ファイルモードのメニュー 14（13 から）。タイトルの帯の名前 15・アイコンのボタン 16
      "ContextMenu.svelte": { ".context-menu button": "14px" },
      "SortMenu.svelte": { ".sort-menu button": "14px" },
      "TitleBar.svelte": { ".vault-name": "15px", ".icon": "16px", ".menu button": "14px" },
      "FileTitleBar.svelte": { ".file-name": "15px", ".icon": "16px", ".menu button": "14px" },
      // ペイン（ツリーの行・タグ・アウトライン・バックリンク・検索の結果）14。件数などの小さな字 12。
      // ツリーのアイコン・名前の入力欄のエラー文・空のときの補足は 13 のまま
      "FileTree.svelte": { ".file-tree": "14px", ".twisty": "12px", ".icon": "13px", ".name-error": "13px", ".empty": "13px" },
      "TagsPane.svelte": { ".tags-pane": "14px", ".count": "12px", ".folder": "12px" },
      "OutlinePane.svelte": { ".outline-pane": "14px" },
      "BacklinksPane.svelte": { ".backlinks-pane": "14px", ".folder, .count": "12px", ".lineno": "12px" },
      "SearchPane.svelte": { ".search-pane": "14px", ".folder": "12px", ".count": "12px", ".more": "12px", ".context": "12px", ".lineno": "12px" },
      "PanePlaceholder.svelte": { ".placeholder": "14px" },
      // ペインのタブ・エディタのタブ 14（タブの印は 12）。ファイルモードのペインの見出し 14・知らせの帯の文 13（補足）
      "SidePane.svelte": { ".pane-tabs button": "14px" },
      "TabBar.svelte": { ".tab": "14px", ".mark": "12px" },
      "FileShell.svelte": { ".pane-head": "14px", ".banner": "13px" },
      // 通知 14（閉じる × は 16）。保存の帯の文 13（補足）。状態の帯 12
      "NotificationList.svelte": { ".notification": "14px", ".close": "16px" },
      "SaveBanner.svelte": { ".banner": "13px" },
      "StatusBar.svelte": { ".statusbar": "12px" },
      // 画面の本文 16（15 から）。ようこそ・空のファイルの大きな字 26（28 から）。空状態の補足 13
      "Shell.svelte": { ":global(body)": "16px" },
      "WelcomeScreen.svelte": { h1: "26px" },
      "EmptyFileScreen.svelte": { h1: "26px", p: "13px" },
      "EditorHost.svelte": { ".hint": "13px" },
      // ボタン（既定 14・sm 13・lg 15）・入力欄（既定 14・sm 13）・検索のパネルのラベル 13・閉じる 16 は変えない。
      // リンクの候補の一覧はメニューと同じ 14（13 から）
      "controls.css": {
        ".btn, .cm-editor .cm-panels .cm-button": "14px",
        ".btn-sm, .cm-editor .cm-panels .cm-button": "13px",
        ".btn-lg": "15px",
        ".input, .cm-editor .cm-panels .cm-textfield": "14px",
        ".input-sm, .cm-editor .cm-panels .cm-textfield": "13px",
        ".cm-editor .cm-panel.cm-search label": "13px",
        '.cm-editor .cm-panel.cm-search button[name="close"]': "16px",
        '.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul[role="listbox"]': "14px",
      },
    };
    // 期待は、条件の無い規則を書いてある順に並べたもの（今は @media の中に字の大きさの指定は無い。足したら落ちる）
    expect(fontSizeRules()).toEqual(Object.fromEntries(Object.entries(EXPECTED).map(([f, rules]) => [f, Object.entries(rules).map(([s, v]) => `${s}: ${v}`)])));
  });

  it("字の大きさの規則のセレクタの class は、その部品の画面（マークアップ）にある（規則が当たらないまま値だけ合っている、を防ぐ）", () => {
    const missing: string[] = [];
    for (const [name, rules] of Object.entries(fontSizeRuleList())) {
      if (!name.endsWith(".svelte")) continue;
      const src = SVELTE_SOURCES[Object.keys(SVELTE_SOURCES).find((f) => f.endsWith(`/${name}`)) ?? ""] ?? "";
      const markup = src.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script[\s\S]*?<\/script>/g, "");
      for (const { selector } of rules) {
        for (const cls of selector.matchAll(/\.([\w-]+)/g)) {
          const c = cls[1] ?? "";
          if (!new RegExp(`class="[^"]*(?<![\\w-])${c}(?![\\w-])|class:${c}(?![\\w-])`).test(markup)) missing.push(`${name}: ${selector}（.${c}）`);
        }
        // 要素のセレクタ（h1・h2・h3・p・pre・button）は、その要素がマークアップにある
        for (const el of selector.split(/[\s,>]+/).filter((t) => /^[a-z][a-z0-9]*$/.test(t))) {
          if (!new RegExp(`<${el}[\\s>]`).test(markup)) missing.push(`${name}: ${selector}（<${el}>）`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("エディタの見出しは本文 16px で H1 26・H2 23・H3 20・H4 18px（em で書く）。H5・H6・本文・コードは今のまま（FS1）", () => {
    const size = (h: string): string | undefined => new RegExp(`"\\.cm-lp-${h}": \\{ fontSize: "([^"]+)"`).exec(inlineThemeSource)?.[1];
    const px = (em: string | undefined): number => Number((em ?? "").replace(/em$/, "")) * 16;
    expect(["h1", "h2", "h3", "h4", "h5", "h6"].map(size)).toEqual(["1.625em", "1.4375em", "1.25em", "1.125em", "1em", "1em"]);
    expect(["h1", "h2", "h3", "h4"].map((h) => px(size(h)))).toEqual([26, 23, 20, 18]);
    expect(setupSource).toMatch(/fontSize: "16px"/);
    expect(inlineThemeSource).toMatch(/const CODE_SIZE = "0\.8125em";/); // 本文 16px で 13px
  });

  it("角丸は radius の段（4・8・12・full）だけ。影はトークンの変数か、線を描く内側の影（inset）だけ", () => {
    const radius = /^(?:(?:0|4px|8px|12px|9999px)(?:\s+|$))+$/;
    expect(declarations("border-radius").filter((d) => !radius.test(d.split(": ").pop() ?? "") && !d.endsWith("revert"))).toEqual([]);
    const shadow = /^(?:var\(--shadow-(?:sm|md|modal)\)|inset [^,]+|none)$/;
    expect(declarations("box-shadow").filter((d) => !shadow.test(d.split(": ").pop() ?? ""))).toEqual([]);
  });

  it("茜（--accent）を使うのは、エディタのタブのアクティブの下線だけ（1 画面 1 点）", () => {
    const users = [
      ...Object.entries(SVELTE_SOURCES).filter(([, src]) => src.includes("var(--accent")).map(([file]) => file.split("/").pop()),
      ...(CONTROLS.includes("var(--accent") ? ["controls.css"] : []),
      ...(inlineThemeSource.includes("var(--accent") ? ["inline/theme.ts"] : []),
      ...(blockThemeSource.includes("var(--accent") ? ["block/index.ts"] : []),
      ...(checkboxSource.includes("var(--accent") ? ["checkbox.ts"] : []),
    ];
    expect(users).toEqual(["TabBar.svelte"]);
    const tab = SVELTE_SOURCES[Object.keys(SVELTE_SOURCES).find((f) => f.endsWith("/TabBar.svelte")) ?? ""] ?? "";
    // TabBar の中でも 1 か所だけで、それはアクティブのタブの下線（下に 2px。上の線にしない）
    expect(tab.match(/var\(--accent/g)?.length).toBe(1);
    expect(tab).toMatch(/\.tab\.active \{[^}]*box-shadow: inset 0 -2px 0 var\(--accent\);/);
  });

  it("H4 は H1〜H3 と同じ --heading（ライト 留紺、ダーク 胡粉）。ダイアログの小見出しは --subheading（ライト 千歳緑、ダーク 胡粉）のまま（LK1）", () => {
    // H4 の規則は大きさだけで、色は .cm-lp-h（--heading）から受ける。エディタのテーマは --subheading を使わない
    expect(inlineThemeSource).toMatch(/"\.cm-lp-h": \{ fontWeight: "bold", lineHeight: "1.4", color: heading \}/);
    expect(inlineThemeSource).toMatch(/const heading = "var\(--heading, #1b2a4a\)";/);
    expect(inlineThemeSource).toMatch(/"\.cm-lp-h4": \{ fontSize: "1.125em" \}/);
    const { light, darkOnly } = palettes();
    expect(inlineThemeSource).not.toMatch(/var\(--subheading|const subheading|color: subheading/);
    expect(blockThemeSource).not.toMatch(/var\(--subheading/);
    // 使う所は 2 つのダイアログの h3 だけ
    const users = Object.entries(SVELTE_SOURCES)
      .filter(([, src]) => src.includes("var(--subheading"))
      .map(([file]) => file.split("/").pop());
    expect(users.sort()).toEqual(["AboutDialog.svelte", "SaveDialogs.svelte"]);
    expect(CONTROLS).not.toMatch(/var\(--subheading/);
    // ライトの H4 は留紺（H1〜H3 と同じ）、ダークは胡粉のまま。ライトの小見出しは千歳緑のまま
    expect(light.get("heading")).toBe("#1b2a4a");
    expect(darkOnly.get("heading")).toBe("#fffffc");
    expect(light.get("subheading")).toBe("#316745");
    expect(darkOnly.get("subheading")).toBe("#fffffc");
    for (const name of ["SaveDialogs.svelte", "AboutDialog.svelte"]) {
      const src = SVELTE_SOURCES[Object.keys(SVELTE_SOURCES).find((f) => f.endsWith(`/${name}`)) ?? ""] ?? "";
      expect(/\n {2}h3 \{[^}]*color: var\(--subheading\);/.test(src), name).toBe(true);
    }
  });

  it("並び順のメニューの今の項目は、キーボードで選んでいる間は地を付けない（縹の輪を留紺・極淡の上に描かない）", () => {
    const src = SVELTE_SOURCES[Object.keys(SVELTE_SOURCES).find((f) => f.endsWith("/SortMenu.svelte")) ?? ""] ?? "";
    expect(src).toMatch(/\[aria-checked="true"\]:focus-visible \{\s*background: transparent;/);
  });

  it("リンクは本文と同じ太さ・千歳緑・文字と同じ色の下線 1px（LK1。茜にしない）", () => {
    const rule = /"\.cm-lp-link": \{([^}]*)\}/.exec(inlineThemeSource)?.[1] ?? "";
    // 太さを指定しない（本文・見出し・表の見出しの行の中では、その太さのまま）
    expect(rule).not.toMatch(/fontWeight/);
    expect(rule).toMatch(/color: link,/);
    expect(rule).toMatch(/textDecoration: "underline"/);
    expect(rule).toMatch(/textDecorationColor: linkUnderline,/);
    expect(rule).toMatch(/textDecorationThickness: "1px"/);
    expect(rule).toMatch(/textUnderlineOffset: "2px"/);
    // 文字と下線は同じ変数（--link）。変数が無いときの既定値はライトの千歳緑
    expect(inlineThemeSource).toMatch(/const link = "var\(--link, #316745\)";/);
    expect(inlineThemeSource).toMatch(/const linkUnderline = "var\(--link, #316745\)";/);
    // リンクの中の構文の色分けの要素（本文の行の URL など）はリンクの色を受け継ぐ。詳しさは :where で下げる（検索の一致の中の本文の色が勝つ）
    expect(inlineThemeSource).toMatch(/"\.cm-lp-link :where\(:not\(\[class\*='cm-lp-'\]\)\)": \{ color: "inherit" \}/);
    // まだ無いノートへのリンクは鈍色・破線のまま（太さは本文と同じ）
    expect(inlineThemeSource).toMatch(/"\.cm-lp-link-missing": \{ color: muted, textDecorationStyle: "dashed", textDecorationColor: muted \}/);
    // リンクの太さを指定する規則がほかに無い（.cm-lp-link を含む規則の中に fontWeight が無い）
    for (const m of inlineThemeSource.matchAll(/"([^"]*cm-lp-link[^"]*)": \{([^}]*)\}/g)) expect(m[2] ?? "", m[1]).not.toMatch(/fontWeight/);
    // 値：ライト 千歳緑 #316745（brand.secondary）、ダーク 千歳緑・ダーク用 #83A48F（color.dark.secondary）
    const { light, darkOnly } = palettes();
    expect(light.get("link")).toBe("#316745");
    expect(darkOnly.get("link")).toBe("#83a48f");
  });

  it("--link を使う所は、エディタのリンクの規則だけ（LK1）", () => {
    const users = [
      ...Object.entries(SVELTE_SOURCES).filter(([, src]) => src.includes("var(--link")).map(([file]) => file.split("/").pop()),
      ...(CONTROLS.includes("var(--link") ? ["controls.css"] : []),
      ...(TOKENS_CSS.includes("var(--link") ? ["tokens.css"] : []),
      ...(blockThemeSource.includes("var(--link") ? ["block/index.ts"] : []),
      ...(checkboxSource.includes("var(--link") ? ["checkbox.ts"] : []),
      ...(setupSource.includes("var(--link") ? ["setup.ts"] : []),
    ];
    expect(users).toEqual([]);
    expect(inlineThemeSource.match(/var\(--link/g)?.length).toBe(2);
  });

  it("リンクの色 × リンクが乗る地のコントラスト（LK1。ダークの選択範囲の上だけ 4.5:1 に足りない）", () => {
    const { light, dark } = palettes();
    const measured: Record<string, string> = {};
    for (const [scheme, palette] of [
      ["ライト", light],
      ["ダーク", dark],
    ] as const) {
      for (const g of LINK_GROUNDS) {
        measured[`${scheme}：link on ${g}`] = contrast(parseColor("var(--link)", palette), parseColor(`var(--${g})`, palette)).toFixed(2);
      }
    }
    // 設計書 12.11.10 の表と同じ値
    expect(measured).toEqual({
      "ライト：link on bg": "6.64",
      "ライト：link on table-head-bg": "6.37",
      "ライト：link on selection-bg": "5.37",
      "ライト：link on selection-bg-blur": "5.18",
      "ダーク：link on bg": "6.20",
      "ダーク：link on table-head-bg": "5.20",
      "ダーク：link on selection-bg": "3.84",
      "ダーク：link on selection-bg-blur": "4.51",
    });
    // 足りない組み合わせは KNOWN_SHORT に載せたこの 1 つだけ
    expect([...KNOWN_SHORT].filter((k) => k.includes("link on"))).toEqual(["ダーク：link on selection-bg"]);
  });
});
