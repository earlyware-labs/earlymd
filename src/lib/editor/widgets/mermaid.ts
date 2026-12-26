// Mermaid 図の部品（MM1、設計書 9.3.3・9.1、X-03・N-09）。
//
// - 描画は mermaidRender.ts（Mermaid と DOMPurify を含む別のチャンク）を、最初の図を描くときに動的 import で読む。
// - 描画の結果（無害化した SVG かエラー）を、図の原文と明暗ごとに覚えて再利用する。同じ図の部品を作り直しても
//   （カーソルの出入り・スクロール・テーマの往復）描き直さない。
// - 表示中の部品の原文が変わったら（updateDOM）、前の図を出したまま 500 ms 待ってから描き直す（覚えた結果があればすぐ出す）。
// - 高さの記憶：描いた後の部品の高さを原文ごとに覚え、次に同じ図の部品を作るときは最初からその高さで場所を取る
//   （estimatedHeight と min-height。画像の部品と同じ作り。設計書 9.1）。
// - 図を押すとブロックの中（最初の内容の行の先頭）にカーソルを置く（記法表示に切り替わる）。変換中の文字があった
//   状態の押下は確定だけにする（9.2。IM2 と同じ判定）。
// - 矢印キー：CodeMirror のカーソルの動きはブロックの部品を飛び越すので、図のすぐ上・下の行から ↓・↑（行末・行頭から
//   →・←）を押したら、ブロックの端（開き・閉じの囲みの行）にカーソルを置く（記法表示に切り替わる。表の部品と同じ考え。9.3.2）。
// - 文字は textContent で入れる。SVG は mermaidSanitize.ts で無害化した DOM だけを入れる（6.3）。
import { Prec } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { WidgetType, keymap } from "@codemirror/view";
import type { Command, EditorView } from "@codemirror/view";
import { blockField, composingAtPress, imeComposing } from "../livepreview";
import type { MermaidOutcome, MermaidTheme } from "./mermaidRender";

/** 描画する口（テストでは差し替える） */
export interface MermaidRenderer {
  render(source: string, theme: MermaidTheme): Promise<MermaidOutcome>;
}

const defaultLoader = (): Promise<MermaidRenderer> =>
  import("./mermaidRender").then((m) => ({ render: m.renderMermaid }));

let loader: () => Promise<MermaidRenderer> = defaultLoader;
let loading: Promise<MermaidRenderer> | null = null;

/** 描画する口を差し替える（テスト用）。戻り値を呼ぶと元に戻し、覚えた結果と高さも捨てる */
export function setMermaidRenderer(renderer: MermaidRenderer | (() => Promise<MermaidRenderer>)): () => void {
  loader = typeof renderer === "function" ? renderer : () => Promise.resolve(renderer);
  loading = null;
  clearMermaidCaches();
  return () => {
    loader = defaultLoader;
    loading = null;
    clearMermaidCaches();
  };
}

function loadRenderer(): Promise<MermaidRenderer> {
  if (loading === null) {
    loading = loader().catch((e: unknown) => {
      // 読み込みに失敗したら、次の描画でもう一度試す
      loading = null;
      throw e;
    });
  }
  return loading;
}

/** 原文が変わってから描き直すまでの待ち（設計書 9.3） */
export const MERMAID_RERENDER_DELAY_MS = 500;

// ---- 覚えるもの ----

/** 描画の結果（原文と明暗ごと）。SVG は複製して使う */
const results = new Map<string, MermaidOutcome>();
const RESULT_CACHE_LIMIT = 64;
/** 描いた後の部品の高さ（px。原文ごと） */
const heights = new Map<string, number>();
const HEIGHT_CACHE_LIMIT = 2000;

function remember<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function resultKey(source: string, dark: boolean): string {
  return `${dark ? "dark" : "light"}\n${source}`;
}

export function clearMermaidCaches(): void {
  results.clear();
  heights.clear();
}

/** 覚えている高さ（テスト・確認用） */
export function rememberedMermaidHeight(source: string): number | undefined {
  return heights.get(source);
}

/** 描画の回数（テスト・確認用。描画する口を呼んだ回数） */
export const mermaidStats = { renders: 0 };

// ---- 配色 ----

/**
 * Mermaid のテーマ変数と、エディタの画面の変数（Shell.svelte。値は配色のトークン）の対応。
 * 画面の変数が無い（テスト）ときはライトの値にする。
 */
const THEME_VARIABLES: readonly (readonly [name: string, cssVar: string, light: string])[] = [
  ["background", "--bg", "#fffffc"],
  ["primaryColor", "--code-bg", "#fbfaf5"],
  ["mainBkg", "--code-bg", "#fbfaf5"],
  ["primaryTextColor", "--fg", "#1a1a1a"],
  ["textColor", "--fg", "#1a1a1a"],
  ["nodeTextColor", "--fg", "#1a1a1a"],
  ["primaryBorderColor", "--muted", "#727171"],
  ["nodeBorder", "--muted", "#727171"],
  ["lineColor", "--muted", "#727171"],
  ["arrowheadColor", "--muted", "#727171"],
  ["secondaryColor", "--selection-match-bg", "#e6ede9"],
  ["tertiaryColor", "--selection-bg", "#e3e7ef"],
  ["clusterBkg", "--selection-bg", "#e3e7ef"],
  ["clusterBorder", "--muted", "#727171"],
  ["edgeLabelBackground", "--bg", "#fffffc"],
  ["titleColor", "--heading", "#1b2a4a"],
  ["noteBkgColor", "--warn-bg", "#fef5db"],
  ["noteTextColor", "--fg", "#1a1a1a"],
  ["noteBorderColor", "--warn-band", "#f8b500"],
  ["errorBkgColor", "--error-bg", "#f1dbe8"],
  ["errorTextColor", "--error", "#9e005e"],
];

/**
 * 円グラフの扇・マインドマップの枝・Git の線などの色の並び（pie1〜・cScale0〜・git0〜）。Mermaid が主の色から作る並びは、
 * ライトでは淡く（扇の見分けがつかない）、ダークでは黒くなる（マインドマップの枝・箱）ので、画面の配色の色を渡す。
 * 画面の変数は明暗で値が変わる（ライトは留紺・千歳緑・縹・山吹・濃・品紅・鈍色、ダークはそれぞれのダーク用）。
 * 上の文字は --on-primary（ライトは胡粉、ダークは留紺）。
 */
const SERIES: readonly (readonly [cssVar: string, light: string])[] = [
  ["--primary", "#1b2a4a"],
  ["--secondary", "#316745"],
  ["--info", "#2792c3"],
  ["--warn", "#886400"],
  ["--error", "#9e005e"],
  ["--muted", "#727171"],
];
const SERIES_LABEL: readonly [cssVar: string, light: string] = ["--on-primary", "#fffffc"];
const SERIES_LENGTH = 12;

const FALLBACK_FONT = '"Yu Gothic UI", "Segoe UI", "Meiryo", sans-serif';

/** 今の画面の変数から、描画に使う配色と字を作る */
export function currentMermaidTheme(view: EditorView, dark: boolean): MermaidTheme {
  const style = typeof getComputedStyle === "function" ? getComputedStyle(view.dom) : null;
  const variables: Record<string, string> = {};
  const read = (cssVar: string, light: string): string => {
    const value = style?.getPropertyValue(cssVar).trim() ?? "";
    return value !== "" ? value : light;
  };
  for (const [name, cssVar, light] of THEME_VARIABLES) variables[name] = read(cssVar, light);
  const label = read(...SERIES_LABEL);
  for (let i = 0; i < SERIES_LENGTH; i++) {
    const [cssVar, light] = SERIES[i % SERIES.length] ?? SERIES_LABEL;
    const color = read(cssVar, light);
    variables[`pie${i + 1}`] = color;
    variables[`cScale${i}`] = color;
    variables[`cScaleLabel${i}`] = label;
    if (i < 8) {
      variables[`git${i}`] = color;
      variables[`gitBranchLabel${i}`] = label;
    }
  }
  variables.pieSectionTextColor = label;
  variables.pieStrokeColor = read("--bg", "#fffffc");
  variables.pieOuterStrokeColor = read("--bg", "#fffffc");
  const font = typeof getComputedStyle === "function" ? getComputedStyle(view.contentDOM).fontFamily.trim() : "";
  return { dark, fontFamily: font !== "" ? font : FALLBACK_FONT, variables };
}

// ---- 描画の順番 ----

/** 描画は 1 つずつ（重い描画を重ねない） */
let queue: Promise<void> = Promise.resolve();

interface DomState {
  /** 新しい描画の求めで増やす（古い描画の結果を捨てるため） */
  token: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** いま表示している（または描いている）原文 */
  source: string;
}

const domStates = new WeakMap<HTMLElement, DomState>();

function stateOf(dom: HTMLElement, source: string): DomState {
  let s = domStates.get(dom);
  if (s === undefined) {
    s = { token: 0, timer: null, source };
    domStates.set(dom, s);
  }
  return s;
}

function cancel(s: DomState): void {
  s.token++;
  if (s.timer !== null) clearTimeout(s.timer);
  s.timer = null;
}

export class MermaidWidget extends WidgetType {
  /**
   * @param source 図の原文（囲みの内側）
   * @param dark 明暗（EditorView.darkTheme）。変わると描き直す（結果は明暗ごとに覚える）
   */
  constructor(
    readonly source: string,
    readonly dark: boolean,
  ) {
    super();
  }

  eq(other: MermaidWidget): boolean {
    return other.source === this.source && other.dark === this.dark;
  }

  get estimatedHeight(): number {
    return heights.get(this.source) ?? -1;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-lp-mermaid";
    const s = stateOf(wrap, this.source);
    const cached = results.get(resultKey(this.source, this.dark));
    if (cached !== undefined) {
      this.#show(view, wrap, cached, false);
    } else {
      const remembered = heights.get(this.source);
      // 前に描いた高さで場所を取っておく（描き終えても下の行がずれないように）
      if (remembered !== undefined) wrap.style.minHeight = `${remembered}px`;
      const loadingBox = document.createElement("div");
      loadingBox.className = "cm-lp-mermaid-loading";
      loadingBox.textContent = "図を描いています…";
      wrap.appendChild(loadingBox);
      this.#schedule(view, wrap, s, 0);
    }
    wrap.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      // 変換中の文字があった状態の押下は、確定だけにする（カーソルを動かさない。設計書 9.2。IM2）
      if (composingAtPress(view, e)) return;
      const start = view.posAtDOM(wrap);
      const doc = view.state.doc;
      const open = doc.lineAt(Math.min(start, doc.length));
      // 最初の内容の行の先頭（無ければ開きの囲みの行の末尾）に置く。ブロックに触れるので記法表示になる
      const anchor = open.number < doc.lines ? doc.line(open.number + 1).from : open.to;
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
    });
    return wrap;
  }

  /** 同じ場所の部品の原文か明暗が変わった：同じ DOM のまま描き直す */
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    if (!dom.classList.contains("cm-lp-mermaid")) return false;
    const s = stateOf(dom, this.source);
    const sourceChanged = s.source !== this.source;
    cancel(s);
    s.source = this.source;
    const cached = results.get(resultKey(this.source, this.dark));
    if (cached !== undefined) {
      this.#show(view, dom, cached);
    } else {
      // 原文が変わったときは 500 ms 待つ（続けて変わる間は描かない）。明暗だけが変わったときはすぐ描く
      this.#schedule(view, dom, s, sourceChanged ? MERMAID_RERENDER_DELAY_MS : 0);
    }
    return true;
  }

  destroy(dom: HTMLElement): void {
    const s = domStates.get(dom);
    if (s !== undefined) cancel(s);
  }

  #schedule(view: EditorView, wrap: HTMLElement, s: DomState, delay: number): void {
    const token = ++s.token;
    const run = (): void => {
      s.timer = null;
      queue = queue.then(() => this.#render(view, wrap, s, token));
    };
    if (delay > 0) s.timer = setTimeout(run, delay);
    else run();
  }

  async #render(view: EditorView, wrap: HTMLElement, s: DomState, token: number): Promise<void> {
    if (s.token !== token) return;
    const key = resultKey(this.source, this.dark);
    let outcome = results.get(key);
    if (outcome === undefined) {
      let renderer: MermaidRenderer;
      try {
        renderer = await loadRenderer();
      } catch {
        // 読み込みの失敗は覚えない（次の描画でもう一度試す）
        if (s.token === token) this.#show(view, wrap, { kind: "error", message: "Mermaid を読み込めません" });
        return;
      }
      if (s.token !== token) return;
      mermaidStats.renders++;
      try {
        outcome = await renderer.render(this.source, currentMermaidTheme(view, this.dark));
      } catch (e) {
        outcome = { kind: "error", message: e instanceof Error ? e.message : String(e) };
      }
      remember(results, key, outcome, RESULT_CACHE_LIMIT);
    }
    if (s.token !== token) return;
    this.#show(view, wrap, outcome);
  }

  #show(view: EditorView, wrap: HTMLElement, outcome: MermaidOutcome, measure = true): void {
    if (outcome.kind === "svg") {
      wrap.classList.remove("cm-lp-mermaid-has-error");
      const box = document.createElement("div");
      box.className = "cm-lp-mermaid-svg";
      box.appendChild(outcome.svg.cloneNode(true));
      wrap.replaceChildren(box);
    } else {
      wrap.classList.add("cm-lp-mermaid-has-error");
      const title = document.createElement("div");
      title.className = "cm-lp-mermaid-error-title";
      title.textContent = "Mermaid の図を描けません";
      const message = document.createElement("pre");
      message.className = "cm-lp-mermaid-error-message";
      message.textContent = outcome.message;
      const source = document.createElement("pre");
      source.className = "cm-lp-mermaid-source";
      source.textContent = this.source;
      wrap.replaceChildren(title, message, source);
    }
    wrap.style.minHeight = "";
    // 部品を作っている途中（toDOM）は、まだ文書に入っていないので測らない（高さは前に覚えたもの）
    if (!measure) return;
    const height = wrap.getBoundingClientRect().height;
    if (height > 0) remember(heights, this.source, height, HEIGHT_CACHE_LIMIT);
    // 高さが変わったことを CodeMirror に知らせ、行の位置を測り直させる
    view.requestMeasure();
  }

  ignoreEvent(event: Event): boolean {
    // 押下は上の mousedown が受ける（図の上でエディタがカーソルを動かさない）
    return event.type === "mousedown";
  }
}

// ---- 矢印キーでブロックに入る ----

/** pos に始まる・終わる図の部品の範囲（描いている図だけ。記法表示中のブロックは部品が無いので null） */
function diagramAt(view: EditorView, pos: number): { from: number; to: number } | null {
  const decorations = view.state.field(blockField, false)?.decorations;
  if (!decorations) return null;
  let found: { from: number; to: number } | null = null;
  decorations.between(pos, pos, (from, to, deco) => {
    if ((deco.spec as { widget?: unknown }).widget instanceof MermaidWidget) {
      found = { from, to };
      return false;
    }
    return undefined;
  });
  return found;
}

/** 図のすぐ上・下の行から、矢印キーでブロックの端に入る */
export function enterDiagram(dir: "up" | "down" | "left" | "right"): Command {
  return (view) => {
    const state = view.state;
    if (view.composing || state.field(imeComposing, false) === true) return false;
    const range = state.selection.main;
    if (!range.empty || state.selection.ranges.length > 1) return false;
    const line = state.doc.lineAt(range.head);
    let target: number | null = null;
    if (dir === "down" || dir === "right") {
      if (line.number === state.doc.lines) return false;
      if (dir === "right" ? range.head !== line.to : view.moveVertically(range, true).head <= line.to) return false;
      const below = diagramAt(view, line.to + 1);
      if (below && below.from === line.to + 1) target = below.from;
    } else {
      if (line.number === 1) return false;
      if (dir === "left" ? range.head !== line.from : view.moveVertically(range, false).head >= line.from) return false;
      const above = diagramAt(view, line.from - 1);
      if (above && above.to === line.from - 1) target = above.to;
    }
    if (target === null) return false;
    view.dispatch({ selection: { anchor: target }, scrollIntoView: true, userEvent: "select" });
    return true;
  };
}

/** 矢印キーの拡張（decorators/block/index.ts の blockDecorations が入れる） */
export function mermaidKeys(): Extension {
  return Prec.high(
    keymap.of([
      { key: "ArrowDown", run: enterDiagram("down") },
      { key: "ArrowUp", run: enterDiagram("up") },
      { key: "ArrowLeft", run: enterDiagram("left") },
      { key: "ArrowRight", run: enterDiagram("right") },
    ]),
  );
}
