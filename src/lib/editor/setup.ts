/**
 * CodeMirror の構成（設計書 9 章、契約 frontend.md 4 章）。
 *
 * 1 つのノートの EditorState を作る。中身：
 * - Markdown（CommonMark ＋ GFM）と、`[[ ]]`・`![[ ]]`・`$` の構文拡張（syntax/）
 * - コードブロックの色分け（@codemirror/language-data の言語定義。すべて同梱し、使うときに読み込む。外部通信はしない）
 * - 元に戻す・やり直し（history）、ノート内の検索・置換（search.ts、日本語化）
 * - ライブプレビューの共通制御（livepreview/。D2・D3 は装飾を登録するだけ）
 * - ノートごとの情報（DocId とパス。D2・D3 が装飾で使う）と、E レーンから渡された EditorHooks
 *
 * D2〜D6 の装飾・部品は `decorations` に入れる（例：`inlineDecorators.of(...)`）。
 */
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { Language, LanguageSupport, defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { Compartment, EditorState, Facet, StateEffect, StateField } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, drawSelection, highlightSpecialChars, keymap } from "@codemirror/view";
import { GFM, MarkdownParser } from "@lezer/markdown";
import type { EditorHooks } from "./api";
import type { DocId } from "../stores/tabs.svelte";
import type { VaultPath } from "../ipc/generated/contract";
import { noopEditorHooks } from "./hooks";
import { livePreview } from "./livepreview";
import { noteSearch } from "./search";
import { obsidianSyntax } from "./syntax";
import { longParagraphSyntax } from "./syntax/longParagraph";
import { safeParser } from "./syntax/safeParser";
import type { ParseFailureHandler } from "./syntax/safeParser";

// ---- ノートごとの情報 ----

/** エディタで開いているノートの識別子とパス（D2 のリンクのクリック、D3 の相対パスの画像で使う）。 */
export interface DocumentMeta {
  readonly docId: DocId;
  readonly path: VaultPath;
}

/** ノートの情報を差し替える（パスの付け替え。setDocumentPath が使う）。 */
export const setDocumentMeta = StateEffect.define<DocumentMeta>();

/** ノートの情報。createEditorState で作った状態には必ずある。 */
export const documentMeta = StateField.define<DocumentMeta>({
  create: () => ({ docId: "", path: "" }),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setDocumentMeta)) value = e.value;
    return value;
  },
});

/** E レーンから渡された EditorHooks（D2 は `state.facet(editorHooks)` で取り出して呼ぶ）。 */
export const editorHooks = Facet.define<EditorHooks, EditorHooks>({
  combine: (values) => values[0] ?? noopEditorHooks,
});

// ---- 切り替えるもの ----

/** 元に戻すの履歴（replaceDocument で外して付け直すと、履歴が消える）。 */
export const historyCompartment = new Compartment();
/** 読み取り専用かどうか。 */
export const readOnlyCompartment = new Compartment();

export function readOnlyExtension(readOnly: boolean): Extension {
  return EditorState.readOnly.of(readOnly);
}

export function historyExtension(): Extension {
  return history();
}

/**
 * Markdown（CommonMark ＋ GFM ＋ Wiki リンク・数式）とコードブロックの色分け。
 *
 * 長い段落（2 万字以上）は、行の境目で区切って解析する（PF4。設計書 9.6、syntax/longParagraph.ts）。区切るのは
 * 構文木だけで、本文・保存は変えない。
 *
 * 解析器は safeParser で包む（F1）。解析が例外（深い入れ子でのスタックあふれなど）を投げたら、その文書は
 * 子の無い構文木（装飾なしの表示）になり、`onParseFailure` が呼ばれる。例外はエディタの外に出ない。
 */
export function markdownSupport(onParseFailure: ParseFailureHandler = () => {}): Extension {
  const base = markdown({ extensions: [GFM, obsidianSyntax, longParagraphSyntax()], codeLanguages: languages });
  const parser = base.language.parser;
  const top = parser instanceof MarkdownParser ? parser.nodeSet.types.find((t) => t.isTop) : undefined;
  if (!top) throw new Error("Markdown の解析器の最上位のノードが見つからない");
  // 言語のデータ（base.language.data）はそのまま使う（markdownLanguage.isActiveAt・補完の登録が同じに働く）
  const language = new Language(base.language.data, safeParser(parser, top, onParseFailure), [], "markdown");
  return new LanguageSupport(language, base.support);
}

/**
 * 見た目の基本（文字の大きさ・色などの細部は D2・D3・E1 が決める）。外部のフォントは読み込まない。
 * 本文は文書の本文の段（16px・行の高さ 1.7）、フォントは font.family.sans（tokens.css の --font-sans。DS3）。
 */
export const EDITOR_FONT_SANS = 'var(--font-sans, "Segoe UI", "Yu Gothic UI", "游ゴシック", "Yu Gothic", system-ui, "Noto Sans JP", sans-serif)';
const baseTheme = EditorView.theme({
  "&": { height: "100%" },
  ".cm-scroller": {
    fontFamily: EDITOR_FONT_SANS,
    fontSize: "16px",
    lineHeight: "1.7",
  },
  ".cm-content": { padding: "16px 24px" },
});

// ---- 明暗の配色（FX1） ----

const DARK_QUERY = "(prefers-color-scheme: dark)";
const colorSchemeCompartment = new Compartment();

function systemDarkQuery(): MediaQueryList | null {
  return typeof globalThis.matchMedia === "function" ? globalThis.matchMedia(DARK_QUERY) : null;
}

/**
 * CodeMirror の明暗（EditorView.darkTheme）を、画面全体の配色（Shell.svelte の prefers-color-scheme）に合わせる。
 * 合わせないと、ダークの配色でも CodeMirror はライト用の色（カーソル・選択範囲・補完の吹き出し・`&dark` の規則）を使う。
 * 配色が変わったら付け替える。別の配色のときに作った状態を setState で載せたときも、すぐに付け替える。
 */
const colorSchemeSync = ViewPlugin.fromClass(
  class {
    readonly #query = systemDarkQuery();
    readonly #onChange = (): void => this.#sync();
    #destroyed = false;

    constructor(private readonly view: EditorView) {
      this.#query?.addEventListener("change", this.#onChange);
      // 部品の作成中は dispatch できないので、作り終えてから合わせる
      if (this.#query && view.state.facet(EditorView.darkTheme) !== this.#query.matches) {
        queueMicrotask(this.#onChange);
      }
    }

    #sync(): void {
      if (this.#destroyed || !this.#query) return;
      const dark = this.#query.matches;
      if (this.view.state.facet(EditorView.darkTheme) === dark) return;
      this.view.dispatch({ effects: colorSchemeCompartment.reconfigure(EditorView.darkTheme.of(dark)) });
    }

    destroy(): void {
      this.#destroyed = true;
      this.#query?.removeEventListener("change", this.#onChange);
    }
  },
);

function colorScheme(): Extension {
  return [colorSchemeCompartment.of(EditorView.darkTheme.of(systemDarkQuery()?.matches ?? false)), colorSchemeSync];
}

export interface EditorStateConfig {
  readonly docId: DocId;
  readonly path: VaultPath;
  /** 本文。改行コードはそのままでよい（LF に揃えて持つ）。BOM は含めない。 */
  readonly text: string;
  readonly readOnly: boolean;
  /** ソース表示で開くか。 */
  readonly sourceMode?: boolean;
  readonly hooks?: EditorHooks;
  /** D2〜D6 の装飾など、足す拡張。 */
  readonly decorations?: Extension;
  /** 構文解析に失敗した（装飾なしの表示になった）ときに呼ぶ（F1。何度も呼ばれうる）。 */
  readonly onParseFailure?: ParseFailureHandler;
}

/**
 * 制御文字と双方向の制御文字（U+202A〜U+202E、U+2066〜U+2069 など）を、目に見える印（.cm-specialChar）で示す（Q2）。
 * 印が無いと、RLO などで文字の並びを見かけだけ入れ替えた本文やリンク（Trojan Source の手口）を見分けられない。
 * 本文は変えない（表示だけ。N-05a）。CodeMirror の既定の対象に、既定に無い U+202A〜U+202C・U+2068 を足す。
 */
export function specialChars(): Extension {
  return highlightSpecialChars({ addSpecialChars: /[\u202a-\u202c\u2068]/ });
}

/** 1 つのノートの EditorState を作る。 */
export function createEditorState(config: EditorStateConfig): EditorState {
  const hooks = config.hooks ?? noopEditorHooks;
  return EditorState.create({
    doc: config.text,
    extensions: [
      documentMeta.init(() => ({ docId: config.docId, path: config.path })),
      editorHooks.of(hooks),
      readOnlyCompartment.of(readOnlyExtension(config.readOnly)),
      historyCompartment.of(historyExtension()),
      drawSelection(),
      specialChars(),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ spellcheck: "false", lang: "ja" }),
      baseTheme,
      colorScheme(),
      noteSearch(),
      keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
      markdownSupport(config.onParseFailure),
      syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
      livePreview(config.sourceMode ?? false),
      config.decorations ?? [],
      hooks.extensions,
    ],
  });
}
