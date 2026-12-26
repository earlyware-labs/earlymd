/**
 * タグペインの状態（E4。設計書 11.6、S-04・S-05、契約 frontend.md 2.4）。
 *
 * - 索引が使えて、キャッシュにタグの一覧が無ければ get_tags で取り、indexCache.setTags（【E4】）で入れる。
 *   generation が変わる（vault-changed・index-ready。E1 が session を照合して当てはめる）とキャッシュが捨てられるので、
 *   少し待ってから取り直す（保存のたびの通知をまとめる）。古い generation の結果は setTags が捨てる。
 * - 選んだタグ・開いた階層はキーで覚え、一覧を取り直しても保つ（無くなったタグは選んでいないことにする）。
 * - 並び順（TS2。設計書 12.9、S-06）：Vault ごとの状態の tagSortOrder に保存し（persistOrder）、Vault を開いたときに戻す。
 * - 取り直しの間（設計書 12.9.4）：同じ Vault で索引が使える間は、キャッシュに受け入れられた最後の一覧（前の木）を出し続ける。
 *   「タグを読み込み中…」は、まだ一度も一覧を受け取っていないときだけ。前の一覧は、キャッシュに受け入れられたとき（sync）に
 *   その時点の索引の状態の目印（statusChanges）と一緒に覚え、目印が変わった（索引が使えなくなった・Vault を閉じた・開いた）後は
 *   使わない（その場で効く。ペインが隠れていても同じ）。取り直しに失敗した・Vault を閉じた・開き始めた（resetForVault）ときも捨てる。
 */
import { untrack } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import type { TagEntry, TagSortOrder, VaultPath } from "../../ipc/generated/contract";
import { isIndexNotReady } from "../shared/indexNotice";
import type { IndexCacheStore } from "../../stores/indexCache.svelte";
import { buildTagTree, findTag, visibleTagRows, type TagNode, type TagRow } from "./tagTree";

/** 取り直しを待つ時間（ミリ秒）。 */
export const TAGS_DELAY_MS = 200;

export interface TagsDeps {
  readonly cache: IndexCacheStore;
  readonly getTags: () => Promise<TagEntry[]>;
  /** ノートを開く（E1 の openNote）。 */
  readonly openNote: (path: VaultPath) => Promise<unknown>;
  readonly describeError: (error: unknown) => string;
  /** 利用者が選んだ並び順を保存する（Vault ごとの状態。失敗しても知らせない）。無ければ保存しない */
  readonly persistOrder?: (order: TagSortOrder) => void;
}

export type TagsView =
  | { readonly kind: "unavailable" }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly tree: readonly TagNode[] };

export class TagsState {
  readonly #deps: TagsDeps;
  #selected = $state<string | null>(null);
  readonly #expanded = new SvelteSet<string>();
  #error = $state<{ readonly generation: number; readonly message: string } | null>(null);
  #inflight: number | null = null;
  #order = $state<TagSortOrder>("nameAsc");
  /** 今の Vault で、利用者が並び順を選んだか（状態を読み込む前に選んだ方を残すため） */
  #orderChosen = false;
  /**
   * キャッシュに受け入れられた最後の一覧（取り直しの間に出す前の木の元。設計書 12.9.4）と、受け入れたときの索引の状態の目印。
   * 書き換えるのは sync（受け入れ・失敗）と resetForVault だけ。反応する状態にはしない：書き換えるときは cache.tags・#error・
   * status のどれかも変わり、#tree が作り直される
   */
  #previous: { readonly tags: readonly TagEntry[]; readonly statusChanges: number } | null = null;
  readonly #tree = $derived.by(() => {
    const cache = this.#deps.cache;
    const tags = cache.tags;
    const order = this.#order;
    if (!cache.usable) return null;
    if (tags !== null) return buildTagTree(tags, order);
    const error = this.#error;
    if (error !== null && error.generation === cache.generation) return null;
    const previous = this.#previous;
    // 受け入れた後に索引の状態が変わっていたら（再走査・Vault の開閉）、前の一覧は使わない
    if (previous === null || previous.statusChanges !== cache.statusChanges) return null;
    return buildTagTree(previous.tags, order);
  });

  constructor(deps: TagsDeps) {
    this.#deps = deps;
  }

  get view(): TagsView {
    const cache = this.#deps.cache;
    if (!cache.usable) return { kind: "unavailable" };
    const error = this.#error;
    if (error !== null && error.generation === cache.generation) return { kind: "error", message: error.message };
    const tree = this.#tree;
    if (tree !== null) return { kind: "ready", tree };
    return { kind: "loading" };
  }

  /** Vault を開いているか（索引の状態が closed でない）。上の欄（並び順のボタン）はこの間だけ出す（設計書 12.9.3）。 */
  get vaultOpen(): boolean {
    return this.#deps.cache.status !== "closed";
  }

  /** 今の並び順。 */
  get sortOrder(): TagSortOrder {
    return this.#order;
  }

  /** 利用者が並び順を選んだ。同じ並び順なら何もしない（保存もしない）。 */
  setSortOrder(order: TagSortOrder): void {
    this.#orderChosen = true;
    if (order === this.#order) return;
    this.#order = order;
    this.#deps.persistOrder?.(order);
  }

  /**
   * Vault を開いたときに読み込んだ並び順を戻す。読み込む前に利用者が選んでいれば、利用者の選んだ方を残して保存し直す
   * （ファイルツリーの並び順と同じ。設計書 12.9.5）。
   */
  restoreSortOrder(order: TagSortOrder): void {
    if (this.#orderChosen) {
      this.#deps.persistOrder?.(this.#order);
      return;
    }
    this.#order = order;
  }

  /** Vault を閉じた・開き始めた・開けなかった：並び順を既定に戻し、前の一覧を捨てる（同期の処理の中で。設計書 12.9.4・12.9.5）。 */
  resetForVault(): void {
    this.#order = "nameAsc";
    this.#orderChosen = false;
    this.discardPrevious();
  }

  /** 前の一覧（取り直しの間に出す前の木の元）を捨てる。 */
  discardPrevious(): void {
    this.#previous = null;
  }

  /** 表示する行（開いた階層の子を含む）。 */
  get rows(): TagRow[] {
    const tree = this.#tree;
    return tree === null ? [] : visibleTagRows(tree, this.#expanded);
  }

  get expanded(): ReadonlySet<string> {
    return this.#expanded;
  }

  /** 選んでいるタグ（無ければ null。一覧に無くなったタグも null）。 */
  get selected(): TagNode | null {
    const key = this.#selected;
    const tree = this.#tree;
    if (key === null || tree === null) return null;
    return findTag(tree, key);
  }

  select(key: string | null): void {
    this.#selected = key;
  }

  toggle(key: string): void {
    if (this.#expanded.has(key)) this.#expanded.delete(key);
    else this.#expanded.add(key);
  }

  setExpanded(key: string, open: boolean): void {
    if (this.#expanded.has(key) === open) return;
    this.toggle(key);
  }

  /** 選択と開いた階層を消す（Vault の切り替え）。 */
  resetSelection(): void {
    if (this.#selected !== null) this.#selected = null;
    if (this.#expanded.size > 0) this.#expanded.clear();
  }

  openNote(path: VaultPath): void {
    void this.#deps.openNote(path);
  }

  /** キャッシュの状態に合わせて、必要なら取り直す。終わるまで待てる。 */
  async sync(): Promise<void> {
    const cache = this.#deps.cache;
    if (!cache.usable || cache.tags !== null) return;
    const generation = cache.generation;
    if (this.#inflight === generation) return;
    this.#inflight = generation;
    try {
      const tags = await this.#deps.getTags();
      // 受け入れられた一覧だけを前の一覧として覚える（古い generation の応答は setTags が捨てる）
      if (cache.setTags(generation, tags)) this.#previous = { tags, statusChanges: cache.statusChanges };
    } catch (error) {
      // 索引の作成中なら、index-ready で generation が変わったときに取り直す
      if (!isIndexNotReady(error) && generation === cache.generation) {
        this.#previous = null;
        this.#error = { generation, message: this.#deps.describeError(error) };
      }
    } finally {
      if (this.#inflight === generation) this.#inflight = null;
    }
  }

  /** キャッシュの変化を見て取り直す（$effect.root）。戻り値を呼ぶと止める。 */
  watch(delayMs = TAGS_DELAY_MS): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = $effect.root(() => {
      $effect(() => {
        void this.#deps.cache.generation;
        const status = this.#deps.cache.status;
        void this.#deps.cache.tags;
        // Vault を閉じた・開き直した：前の Vault の選択と開いた階層は使わない
        if (status === "closed" || status === "building") untrack(() => this.resetSelection());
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
