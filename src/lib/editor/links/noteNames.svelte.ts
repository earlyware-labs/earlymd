// ノート名の一覧（list_note_names）の取得と、存在表示・補完への受け渡し（契約 frontend.md 2.4・3.5）。
//
// - 索引のキャッシュ（indexCache）の generation が変わる（vault-changed・index-ready）と一覧が捨てられるので、
//   少し待ってから取り直し（保存のたびの通知をまとめる）、setNoteNames（【E7】）で入れる。
// - 取り直している間も、前の一覧で存在表示を続ける（保存のたびに表示がちらつかないため）。Vault を閉じたら捨てる。
// - 新しい一覧が入ったら refreshDecorations で存在表示を作り直させる。
import type { NoteName } from "../../ipc/generated/contract";
import type { IndexCacheStore } from "../../stores/indexCache.svelte";
import { NoteNameLookup } from "./target";

/** 取り直しを待つ時間（ミリ秒）。 */
export const NOTE_NAMES_DELAY_MS = 300;

export interface NoteNameSyncDeps {
  readonly cache: IndexCacheStore;
  readonly list: () => Promise<NoteName[]>;
  /** 新しい一覧が入った（存在表示を作り直させる）。 */
  readonly onUpdated: () => void;
}

export class NoteNameSync {
  readonly #deps: NoteNameSyncDeps;
  #names: readonly NoteName[] | null = null;
  #lookup: NoteNameLookup | null = null;
  /** 取得中の generation（同じ generation で二重に取らない） */
  #inflight: number | null = null;

  constructor(deps: NoteNameSyncDeps) {
    this.#deps = deps;
  }

  /** 補完に使う一覧（まだ無ければ null）。 */
  get names(): readonly NoteName[] | null {
    return this.#names;
  }

  /** 存在表示に使う表（まだ無ければ null）。 */
  get lookup(): NoteNameLookup | null {
    return this.#lookup;
  }

  #adopt(names: readonly NoteName[]): void {
    if (names === this.#names) return;
    this.#names = names;
    this.#lookup = new NoteNameLookup(names);
    this.#deps.onUpdated();
  }

  /** キャッシュの状態に合わせる（必要なら取り直す）。取り直しが終わるまで待つ。 */
  async sync(): Promise<void> {
    const cache = this.#deps.cache;
    // closed：Vault を閉じた。building：Vault を開き直した（前の Vault の一覧は使えない）
    if (cache.status === "closed" || cache.status === "building") {
      if (this.#names !== null) {
        this.#names = null;
        this.#lookup = null;
        this.#deps.onUpdated();
      }
      return;
    }
    const cached = cache.noteNames;
    if (cached !== null) {
      this.#adopt(cached);
      return;
    }
    const generation = cache.generation;
    if (this.#inflight === generation) return;
    this.#inflight = generation;
    try {
      const names = await this.#deps.list();
      if (cache.setNoteNames(generation, names)) this.#adopt(names);
    } catch {
      // 索引の作成中などで取れなければ、次にキャッシュが変わったときに取り直す（前の一覧はそのまま使う）
    } finally {
      if (this.#inflight === generation) this.#inflight = null;
    }
  }

  /**
   * キャッシュの変化を見て sync を呼び続ける（$effect.root）。戻り値を呼ぶと止める。
   * 起動時に 1 回だけ呼ぶ（E1 の editorSetup.ts）。
   */
  watch(delayMs = NOTE_NAMES_DELAY_MS): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = $effect.root(() => {
      $effect(() => {
        void this.#deps.cache.generation;
        void this.#deps.cache.status;
        void this.#deps.cache.noteNames;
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
}
