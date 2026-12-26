/**
 * 共有ストア：索引のキャッシュ（契約は docs/contracts/frontend.md 2.4）。
 *
 * Rust 側の索引（設計書 11 章）から取ってきた結果を画面側で覚えておく。
 * - status：索引の状態。building・rescanning の間は、検索・タグ・バックリンクのペインに
 *   「索引を作成中」と出す（設計書 11.1、8.5）。
 * - generation：索引が変わる（vault-changed・index-ready を受ける）たびに 1 増える。
 *   各ペインは取得を始めたときの generation を覚えておき、set* に渡す。
 *   取得中に generation が変わっていたら、古い結果として捨てる（set* が false を返す）。
 * - statusChanges：status が変わるたびに 1 増える（TS2。契約 2.4）。ペインが自分で覚えた前の結果を、索引が使えなくなった・
 *   Vault が変わったときに（その場で）使わなくするための目印。
 * 書き換えるメソッドは、メソッドごとのコメントにある担当タスクだけが呼ぶ。
 */
import type { LinkSource, NoteName, TagEntry, VaultPath } from "../ipc/generated/contract";
import { sameVaultPath } from "../ipc/path";

/**
 * - closed：Vault を開いていない
 * - building：初回の索引を作成中
 * - ready：使える
 * - rescanning：監視のあふれで走査し直している（リンク件数が不正確。名前変更時のリンク書き換えを受け付けない）
 */
export type IndexStatus = "closed" | "building" | "ready" | "rescanning";

export class IndexCacheStore {
  #status = $state<IndexStatus>("closed");
  #generation = $state(0);
  #statusChanges = $state(0);
  #noteNames = $state<readonly NoteName[] | null>(null);
  #tags = $state<readonly TagEntry[] | null>(null);
  #backlinks = $state<{ path: VaultPath; items: readonly LinkSource[] } | null>(null);

  get status(): IndexStatus {
    return this.#status;
  }

  /** status が変わった回数（TS2。ペインが覚えた前の結果が、同じ索引の状態の間のものかを見分ける）。 */
  get statusChanges(): number {
    return this.#statusChanges;
  }

  /** 検索・タグ・バックリンクを使えるか。 */
  get usable(): boolean {
    return this.#status === "ready";
  }

  get generation(): number {
    return this.#generation;
  }

  /** 補完・リンクの存在表示に使うノート名の一覧（未取得なら null）。 */
  get noteNames(): readonly NoteName[] | null {
    return this.#noteNames;
  }

  /** タグと件数の一覧（未取得なら null）。 */
  get tags(): readonly TagEntry[] | null {
    return this.#tags;
  }

  /** path のバックリンク（未取得、または別のノートの分しか無ければ null）。 */
  backlinksOf(path: VaultPath): readonly LinkSource[] | null {
    const b = this.#backlinks;
    return b && sameVaultPath(b.path, path) ? b.items : null;
  }

  /** 【E1】索引の状態を変える（index-ready、再走査の開始・終了のイベント、Vault を開く・閉じる）。 */
  setStatus(status: IndexStatus): void {
    if (status === this.#status) return;
    this.#status = status;
    this.#statusChanges += 1;
    this.invalidate();
  }

  /** 【E1】索引が変わった（vault-changed など）。覚えている結果を捨て、generation を 1 増やす。 */
  invalidate(): void {
    this.#generation += 1;
    this.#noteNames = null;
    this.#tags = null;
    this.#backlinks = null;
  }

  /** 【E7】ノート名の一覧を入れる。generation が古ければ捨てて false を返す。 */
  setNoteNames(generation: number, names: readonly NoteName[]): boolean {
    if (generation !== this.#generation) return false;
    this.#noteNames = names;
    return true;
  }

  /** 【E4】タグの一覧を入れる。generation が古ければ捨てて false を返す。 */
  setTags(generation: number, tags: readonly TagEntry[]): boolean {
    if (generation !== this.#generation) return false;
    this.#tags = tags;
    return true;
  }

  /** 【E5】path のバックリンクを入れる（覚えるのは 1 ノート分だけ）。generation が古ければ捨てて false を返す。 */
  setBacklinks(generation: number, path: VaultPath, items: readonly LinkSource[]): boolean {
    if (generation !== this.#generation) return false;
    this.#backlinks = { path, items };
    return true;
  }
}

/** アプリ全体で共有する索引のキャッシュ。テストでは new IndexCacheStore() で別に作る。 */
export const indexCache = new IndexCacheStore();
