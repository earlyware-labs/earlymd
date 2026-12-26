// 画像の部品（D3、設計書 10 章・6.1・6.3、A-01）。
//
// - Vault 内の画像：imageSource.ts で URL（asset プロトコル）を求め、<img> で表示する。
//   SVG も <img> で表示する（<img> の中の SVG はスクリプトを実行しない。6.3）。
// - 外部 URL（スキーム付き）：読み込まない。「外部画像（読み込みません）」と URL を文字で表示する（6.1）。
//   <img> 要素自体を作らないので、CSP の手前で通信が起きない。
// - 高さの記憶：画像は読み込み後に高さが決まるので、そのままでは読み込みのたびに下の行がずれる。
//   読み込んだ後の高さを覚えておき、次に同じ画像の部品を作るときは最初からその高さで場所を取る
//   （estimatedHeight と min-height。設計書 9.1）。
import { WidgetType } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";
import type { LinkKind, VaultPath } from "../../ipc/generated/contract";
import { composingAtPress } from "../livepreview";
import { editorHooks } from "../setup";
import { imageSourceResolver } from "./imageSource";

export interface ImageRef {
  readonly kind: LinkKind;
  /** リンク先（Wiki は見出し・表示名を除いたもの、Markdown は URL の部分） */
  readonly target: string;
  /** リンク元のノート */
  readonly source: VaultPath;
  /** 代替テキスト（Markdown の `![代替](…)`） */
  readonly alt: string;
  /** 幅の指定（`![[a.png|200]]`・`![[a.png|200x100]]`・`![代替|200](a.png)`）。無ければ null */
  readonly width: number | null;
  readonly height: number | null;
  /** 外部 URL なら true（読み込まない） */
  readonly external: boolean;
}

/**
 * 部品の置き方。
 * - inline：行の途中のリンクの文字列を置き換える（同じ行のほかの文字はそのまま）
 * - line：画像だけの行を、行ごと画像の部品（ブロック）に置き換える
 * - block：記法表示中に、リンクのある行の下に出す
 * - cell：表の部品のセルの中（inline と同じ見た目。クリックは表の部品が受ける。設計書 9.3.1）
 */
export type ImageDisplay = "inline" | "line" | "block" | "cell";

/** 読み込んだ後の部品の高さ（px）。画像ごと（リンク元・リンク先・大きさの指定）に覚える */
const heights = new Map<string, number>();
const HEIGHT_CACHE_LIMIT = 2000;

export function imageKey(ref: ImageRef): string {
  return [ref.source, ref.kind, ref.target, ref.width ?? "", ref.height ?? ""].join("\n");
}

/** 覚えている高さ（テスト・確認用） */
export function rememberedImageHeight(ref: ImageRef): number | undefined {
  return heights.get(imageKey(ref));
}

/** 高さを覚える（古いものから捨てる） */
export function rememberImageHeight(ref: ImageRef, height: number): void {
  const key = imageKey(ref);
  heights.delete(key);
  heights.set(key, height);
  if (heights.size > HEIGHT_CACHE_LIMIT) {
    const oldest = heights.keys().next().value;
    if (oldest !== undefined) heights.delete(oldest);
  }
}

/** 外部画像の表示（1 行）の高さの見積もり */
const EXTERNAL_HEIGHT = 28;

/** 部品の DOM ごとの解決の番号（古い解決の結果が、後の解決の結果を上書きしないように） */
const resolveTokens = new WeakMap<HTMLElement, number>();

/** 解決した URL に、作り直しの世代を付ける（同じファイルでも明示の作り直しでは読み込み直す） */
function withGeneration(url: string, generation: number): string {
  if (generation === 0) return url;
  return `${url}${url.includes("?") ? "&" : "?"}v=${generation}`;
}

export class ImageWidget extends WidgetType {
  /**
   * @param generation 明示の作り直し（refreshDecorations）の世代。世代が変わると eq が false になり、
   *   updateDOM で同じ DOM のまま解決し直す。通常の入力では世代は変わらないので DOM を使い回す。
   */
  constructor(
    readonly ref: ImageRef,
    readonly display: ImageDisplay,
    readonly generation = 0,
  ) {
    super();
  }

  /** 世代を除いた同一性（同じなら DOM を使い回せる） */
  get identity(): string {
    return [this.display, imageKey(this.ref), this.ref.alt, this.ref.external ? "external" : ""].join("\n");
  }

  eq(other: ImageWidget): boolean {
    return this.generation === other.generation && this.identity === other.identity;
  }

  get estimatedHeight(): number {
    if (this.ref.external) return EXTERNAL_HEIGHT;
    return heights.get(imageKey(this.ref)) ?? -1;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap: HTMLElement = document.createElement(this.display === "inline" || this.display === "cell" ? "span" : "div");
    wrap.className = `cm-lp-image cm-lp-image-${this.display}`;
    wrap.dataset.identity = this.identity;
    if (this.ref.external) {
      const box = document.createElement("span");
      box.className = "cm-lp-image-external";
      const label = document.createElement("span");
      label.className = "cm-lp-image-label";
      label.textContent = "外部画像（読み込みません）";
      const url = document.createElement("span");
      url.className = "cm-lp-image-url";
      url.textContent = this.ref.target;
      box.append(label, url);
      wrap.appendChild(box);
    } else {
      const remembered = heights.get(imageKey(this.ref));
      // 前に読み込んだ高さで場所を取っておく（読み込みで下の行がずれないように）
      if (remembered !== undefined) wrap.style.minHeight = `${remembered}px`;
      this.#resolveInto(view, wrap);
    }
    // 表のセルの中（cell）は、表の部品がクリックを受けて画像の位置へカーソルを移す（posAtDOM は部品の先頭しか返さない）
    if (this.display === "inline" || this.display === "line") {
      // クリックでリンクの位置にカーソルを置く（記法表示に切り替わり、リンクを編集できる）
      wrap.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        // 変換中の文字があった状態の押下は、確定だけにする（カーソルを動かさない。設計書 9.2。IM2）
        if (composingAtPress(view, e)) return;
        const pos = view.posAtDOM(wrap);
        view.dispatch({ selection: { anchor: Math.min(pos, view.state.doc.length) } });
        view.focus();
      });
    }
    return wrap;
  }

  /** 世代だけが変わった（明示の作り直し）なら、同じ DOM のまま解決し直す。表示中の画像は新しい画像が読めるまで残す */
  updateDOM(dom: HTMLElement, view: EditorView): boolean {
    if (dom.dataset.identity !== this.identity) return false;
    if (!this.ref.external) this.#resolveInto(view, dom);
    return true;
  }

  #resolveInto(view: EditorView, wrap: HTMLElement): void {
    const ref = this.ref;
    const token = (resolveTokens.get(wrap) ?? 0) + 1;
    resolveTokens.set(wrap, token);
    const current = (): boolean => resolveTokens.get(wrap) === token;
    const showError = (message: string): void => {
      if (!current()) return;
      const box = document.createElement("span");
      box.className = "cm-lp-image-error";
      box.textContent = `${message}：${ref.target}`;
      wrap.style.minHeight = "";
      wrap.replaceChildren(box);
      view.requestMeasure();
    };
    // <img> は URL が決まってから作る（解決を待つ間に壊れた画像の印を出さない）
    const show = (url: string): void => {
      if (!current()) return;
      const img = document.createElement("img");
      img.alt = ref.alt;
      img.draggable = false;
      img.decoding = "async";
      if (ref.width !== null) img.style.width = `${ref.width}px`;
      if (ref.height !== null) img.style.height = `${ref.height}px`;
      // 既に画像を表示しているとき（作り直し）は、新しい画像が読めてから入れ替える（ちらつかせない）
      const replacing = wrap.querySelector(":scope > img") !== null;
      img.addEventListener("load", () => {
        if (!current()) return;
        if (replacing) wrap.replaceChildren(img);
        wrap.style.minHeight = "";
        const height = wrap.getBoundingClientRect().height;
        if (height > 0) rememberImageHeight(ref, height);
        // 高さが変わったことを CodeMirror に知らせ、行の位置を測り直させる
        view.requestMeasure();
      });
      img.addEventListener("error", () => showError("画像を表示できません"));
      img.src = withGeneration(url, this.generation);
      if (!replacing) wrap.replaceChildren(img);
    };

    imageSourceResolver()
      .resolve(
        { kind: ref.kind, target: ref.target, source: ref.source },
        // Vault の場所は E レーンから渡された EditorHooks から読む（契約 3.5）
        { vaultRoot: () => view.state.facet(editorHooks).vaultRoot() },
      )
      .then((result) => {
        if (result.kind === "ok") show(result.url);
        else if (result.kind === "notFound") showError("画像が見つかりません");
        else showError(`画像を表示できません（${result.message}）`);
      })
      .catch(() => showError("画像を表示できません"));
  }

  ignoreEvent(event: Event): boolean {
    // block（記法表示中に下に出すもの）はクリックをエディタに渡さない（画像の上でカーソルが飛ばないように）
    return this.display === "block" || event.type === "mousedown";
  }
}
