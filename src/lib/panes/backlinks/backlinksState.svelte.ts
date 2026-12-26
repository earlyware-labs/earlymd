/**
 * バックリンクのペインの状態（E5。設計書 12.1、L-05、契約 frontend.md 2.4・ipc.md の get_backlinks）。
 *
 * - 前面のノートのバックリンクを get_backlinks で取り、indexCache.setBacklinks（【E5】。1 ノート分だけ覚える）で入れる。
 * - 前面のノートが変わる・generation が変わる（vault-changed・index-ready。E1 が session を照合して当てはめる）と、
 *   少し待ってから取り直す。取り直している間に前面のノートが変わったら、その結果は入れない。
 * - リンク元のクリックでそのノートを開き、リンクの行のクリックでその行へ移動する（行は行番号と行の文字列で探し直す）。
 */
import type { DocId, RevealTarget } from "../../editor/api";
import type { LineRef, LinkSource, VaultPath } from "../../ipc/generated/contract";
import { sameVaultPath, vaultPathKey } from "../../ipc/path";
import { isIndexNotReady } from "../shared/indexNotice";
import type { IndexCacheStore } from "../../stores/indexCache.svelte";
import { locateMatch } from "../search/locate";

/** 取り直しを待つ時間（ミリ秒）。 */
export const BACKLINKS_DELAY_MS = 150;

export interface BacklinksDeps {
  readonly cache: IndexCacheStore;
  readonly getBacklinks: (path: VaultPath) => Promise<LinkSource[]>;
  /** 前面のノートのパス（無ければ null）。$state から読むこと（変化を追う）。 */
  readonly activePath: () => VaultPath | null;
  /** ノートを開いて前面に出す（E1 の openNote）。開けたら DocId。 */
  readonly openNote: (path: VaultPath) => Promise<DocId | null>;
  readonly activeDocId: () => DocId | null;
  readonly getText: (docId: DocId) => string | null;
  readonly reveal: (docId: DocId, target: RevealTarget) => void;
  readonly describeError: (error: unknown) => string;
}

export type BacklinksView =
  | { readonly kind: "no-note" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading"; readonly path: VaultPath }
  | { readonly kind: "error"; readonly path: VaultPath; readonly message: string }
  | { readonly kind: "ready"; readonly path: VaultPath; readonly sources: readonly LinkSource[] };

export class BacklinksState {
  readonly #deps: BacklinksDeps;
  #error = $state<{ readonly key: string; readonly message: string } | null>(null);
  /** 取得中のもの（generation とパスのキー） */
  #inflight: string | null = null;

  constructor(deps: BacklinksDeps) {
    this.#deps = deps;
  }

  get view(): BacklinksView {
    const path = this.#deps.activePath();
    if (path === null) return { kind: "no-note" };
    const cache = this.#deps.cache;
    if (!cache.usable) return { kind: "unavailable" };
    const sources = cache.backlinksOf(path);
    if (sources !== null) return { kind: "ready", path, sources };
    const error = this.#error;
    if (error !== null && error.key === this.#key(cache.generation, path)) {
      return { kind: "error", path, message: error.message };
    }
    return { kind: "loading", path };
  }

  #key(generation: number, path: VaultPath): string {
    return `${generation}:${vaultPathKey(path)}`;
  }

  /** キャッシュと前面のノートに合わせて、必要なら取り直す。終わるまで待てる。 */
  async sync(): Promise<void> {
    const cache = this.#deps.cache;
    const path = this.#deps.activePath();
    if (path === null || !cache.usable || cache.backlinksOf(path) !== null) return;
    const generation = cache.generation;
    const key = this.#key(generation, path);
    if (this.#inflight === key) return;
    this.#inflight = key;
    try {
      const sources = await this.#deps.getBacklinks(path);
      // 取り直している間に前面のノートが変わった（名前変更でパスが変わったときを含む）：入れない
      const now = this.#deps.activePath();
      if (now === null || !sameVaultPath(now, path)) return;
      cache.setBacklinks(generation, path, sources);
    } catch (error) {
      if (!isIndexNotReady(error)) this.#error = { key, message: this.#deps.describeError(error) };
    } finally {
      if (this.#inflight === key) this.#inflight = null;
    }
  }

  /** キャッシュと前面のノートの変化を見て取り直す（$effect.root）。戻り値を呼ぶと止める。 */
  watch(delayMs = BACKLINKS_DELAY_MS): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = $effect.root(() => {
      $effect(() => {
        const cache = this.#deps.cache;
        void cache.generation;
        void cache.status;
        const path = this.#deps.activePath();
        if (path !== null) void cache.backlinksOf(path);
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          void this.sync();
        }, delayMs);
      });
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      stop();
    };
  }

  /** リンク元のノートを開く。 */
  async openSource(path: VaultPath): Promise<boolean> {
    return (await this.#deps.openNote(path)) !== null;
  }

  /** リンク元のノートを開き、リンクの行へ移動する（行は行番号と行の文字列で探し直す）。 */
  async openLink(path: VaultPath, at: LineRef): Promise<boolean> {
    const docId = await this.#deps.openNote(path);
    if (docId === null || this.#deps.activeDocId() !== docId) return false;
    const text = this.#deps.getText(docId);
    if (text === null) return false;
    this.#deps.reveal(docId, locateMatch(text, at, [], ""));
    return true;
  }
}
