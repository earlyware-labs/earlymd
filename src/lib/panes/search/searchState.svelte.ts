/**
 * 検索ペインの状態（E3。設計書 11.5、S-01・S-02、契約 ipc.md の search・frontend.md 3.7 の 7）。
 *
 * - 入力が止まって少し待ってから（Enter ならすぐ）`search` を呼ぶ。開いているノートの未保存の本文を `unsaved` で渡す。
 * - 索引の作成中（indexCache.usable が false、または `indexNotReady`）は結果を出さず「索引を作成中」とする。
 * - 索引が変わったら（indexCache.generation。vault-changed・index-ready を E1 が session を照合して当てはめる）、
 *   同じ検索語で検索し直す。古い応答（後から始めた検索がある）は捨てる。
 * - 結果をクリックすると、そのノートを開き（E1 の openNote）、行番号と一致文字列から位置を探し直して移動する（locate.ts）。
 */
import type { DocId, RevealTarget } from "../../editor/api";
import type { SearchArgs, SearchLineMatch, SearchResult, UnsavedNote, VaultPath } from "../../ipc/generated/contract";
import { isIndexNotReady } from "../shared/indexNotice";
import type { IndexCacheStore } from "../../stores/indexCache.svelte";
import { locateMatch } from "./locate";

/** 入力が止まってから検索するまでの時間（ミリ秒）。 */
export const SEARCH_DELAY_MS = 300;

export interface SearchDeps {
  readonly cache: IndexCacheStore;
  readonly search: (args: SearchArgs) => Promise<SearchResult>;
  /** 未保存の本文（collectUnsavedTexts）。 */
  readonly unsaved: () => UnsavedNote[];
  /** ノートを開いて前面に出す（E1 の openNote）。開けたら DocId。 */
  readonly openNote: (path: VaultPath) => Promise<DocId | null>;
  readonly activeDocId: () => DocId | null;
  readonly getText: (docId: DocId) => string | null;
  readonly reveal: (docId: DocId, target: RevealTarget) => void;
  readonly describeError: (error: unknown) => string;
}

/** 画面に出す状態。 */
export type SearchView =
  /** 索引が使えない（文言は indexNotice） */
  | { readonly kind: "unavailable" }
  /** 検索語が空 */
  | { readonly kind: "idle" }
  | { readonly kind: "searching" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "result"; readonly result: SearchResult; readonly query: string };

export class SearchState {
  readonly #deps: SearchDeps;
  #query = $state("");
  #result = $state<{ readonly result: SearchResult; readonly query: string } | null>(null);
  #searching = $state(false);
  #error = $state<string | null>(null);
  /** 検索が `indexNotReady` で断られた generation（その generation の間は「索引を作成中」） */
  #notReadyAt = $state<number | null>(null);
  /** 始めた検索の番号（古い応答を捨てる） */
  #seq = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: SearchDeps) {
    this.#deps = deps;
  }

  get query(): string {
    return this.#query;
  }

  get view(): SearchView {
    const cache = this.#deps.cache;
    if (!cache.usable || this.#notReadyAt === cache.generation) return { kind: "unavailable" };
    if (this.#query.trim() === "") return { kind: "idle" };
    if (this.#error !== null) return { kind: "error", message: this.#error };
    if (this.#result !== null) return { kind: "result", ...this.#result };
    return { kind: "searching" };
  }

  /** 検索中か（前の結果を出したまま検索し直している間も true）。 */
  get searching(): boolean {
    return this.#searching;
  }

  /** 検索語を変える（少し待ってから検索する）。 */
  setQuery(query: string, delayMs = SEARCH_DELAY_MS): void {
    if (query === this.#query) return;
    this.#query = query;
    this.schedule(delayMs);
  }

  /** 待ってから検索する（待っている検索があれば待ち直す）。 */
  schedule(delayMs = SEARCH_DELAY_MS): void {
    this.cancelTimer();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.run();
    }, delayMs);
  }

  cancelTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** 今の検索語で検索する（Enter・索引の変化）。終わるまで待てる。 */
  async run(): Promise<void> {
    this.cancelTimer();
    const seq = ++this.#seq;
    const query = this.#query.trim();
    const cache = this.#deps.cache;
    this.#error = null;
    if (query === "" || !cache.usable) {
      this.#result = null;
      this.#searching = false;
      return;
    }
    const generation = cache.generation;
    this.#searching = true;
    try {
      const result = await this.#deps.search({ query, unsaved: this.#deps.unsaved(), maxNotes: null });
      if (this.#stale(seq, generation)) return;
      this.#notReadyAt = null;
      this.#result = { result, query };
    } catch (error) {
      if (this.#stale(seq, generation)) return;
      this.#result = null;
      if (isIndexNotReady(error)) this.#notReadyAt = generation;
      else this.#error = this.#deps.describeError(error);
    } finally {
      if (seq === this.#seq) this.#searching = false;
    }
  }

  /**
   * 応答を捨てるか：後から始めた検索がある、取得を始めた後に索引の generation が変わった（vault-changed・
   * index-ready・Vault の切り替え）、または索引が使えなくなった（契約 frontend.md 2.4 の「古い結果を捨てる約束」）。
   */
  #stale(seq: number, generation: number): boolean {
    const cache = this.#deps.cache;
    return seq !== this.#seq || cache.generation !== generation || !cache.usable;
  }

  /** 索引が使えなくなった・変わった（watch から呼ぶ）。走っている検索の応答は、この時点で捨てることにする。 */
  onIndexChanged(delayMs = SEARCH_DELAY_MS): void {
    this.#seq += 1;
    if (!this.#deps.cache.usable) {
      // Vault の切り替え・索引の作り直し：前の結果は出さない
      this.cancelTimer();
      this.#result = null;
      this.#searching = false;
      this.#error = null;
      return;
    }
    if (this.#query.trim() !== "") {
      // 検索し直すまでの間は、前の generation で受け付けた結果を「更新中」として出しておく
      this.#searching = true;
      this.schedule(delayMs);
    } else {
      this.#searching = false;
    }
  }

  /**
   * 索引のキャッシュの変化を見て検索し直す（$effect.root）。戻り値を呼ぶと止める。
   * 部品の取り付けで呼び、取り外しで止める。
   */
  watch(delayMs = SEARCH_DELAY_MS): () => void {
    let first = true;
    const stop = $effect.root(() => {
      $effect(() => {
        void this.#deps.cache.generation;
        void this.#deps.cache.status;
        if (first) {
          first = false;
          return;
        }
        this.onIndexChanged(delayMs);
      });
    });
    return () => {
      this.cancelTimer();
      stop();
    };
  }

  /** 検索結果の 1 行を開く：ノートを開き、行番号と一致文字列から位置を探し直して移動する（契約 3.7 の 7）。 */
  async openMatch(path: VaultPath, match: SearchLineMatch, query: string): Promise<boolean> {
    const docId = await this.#deps.openNote(path);
    if (docId === null || this.#deps.activeDocId() !== docId) return false;
    const text = this.#deps.getText(docId);
    if (text === null) return false;
    this.#deps.reveal(docId, locateMatch(text, match.at, match.matched, query));
    return true;
  }

  /** ノートを開く（結果のノート名のクリック）。 */
  async openPath(path: VaultPath): Promise<boolean> {
    return (await this.#deps.openNote(path)) !== null;
  }
}
