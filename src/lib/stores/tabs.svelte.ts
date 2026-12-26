/**
 * 共有ストア：開いているタブ（契約は docs/contracts/frontend.md 2.2）。
 *
 * - 1 つのノートは高々 1 つのタブで開く。同じノートを開こうとしたら既存のタブを前面にする。
 * - タブはパスではなく DocId で識別する。名前変更・移動でパスが変わっても DocId は変わらない。
 * - 読むのは誰でもよい。書き換えるメソッドは、メソッドごとのコメントにある担当タスクだけが呼ぶ。
 */
import type { VaultPath } from "../ipc/generated/contract";
import { sameVaultPath } from "../ipc/path";
import { isUnderVaultPath } from "./paths";

/** 開いているノートのセッション内の識別子。アプリを起動している間だけ有効。 */
export type DocId = string;

export interface Tab {
  readonly docId: DocId;
  readonly path: VaultPath;
}

/** タブの表示名（拡張子 `.md` を除いたファイル名）。 */
export function tabTitle(path: VaultPath): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.replace(/\.md$/i, "");
}

/**
 * パスの予約（relocate.ts が付け替えの IPC の間だけかける）。
 * - exact：付け替え先のパス。開こうとしたら owner のタブを前面にする（別のタブを作らない）
 * - under：移動元・移動先のパス（フォルダならその配下）。まだタブの無いノートを開こうとしたら拒否する
 * 予約は Vault の切り替え（clear）で消える。
 */
export interface PathReservation {
  readonly id: number;
  readonly path: VaultPath;
  readonly kind: "exact" | "under";
  /** exact のとき、そのパスを受け持つタブ。 */
  readonly owner: DocId | null;
}

/** open の結果。blocked は、移動中のノート・フォルダの中を開こうとした（移動が終わってから開き直す）。 */
export type OpenTabResult =
  | { readonly docId: DocId; readonly created: boolean; readonly blocked?: undefined }
  | { readonly docId: null; readonly created: false; readonly blocked: "relocating" };

export class TabsStore {
  #tabs = $state<Tab[]>([]);
  #reservations = $state<PathReservation[]>([]);
  #activeDocId = $state<DocId | null>(null);
  #vaultGeneration = $state(0);
  #nextId = 1;
  // 待っている処理の一覧は画面に出さないので、反応する状態にしない
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  #waiters = new Set<{ readonly until: () => boolean; readonly resolve: () => void }>();

  /**
   * Vault の世代。clear のたびに 1 増える。IPC を待つ処理（relocate.ts・loadTab.ts）は、始めたときの世代を覚え、
   * 変わっていたら何も変えずに終わる（旧 Vault の処理が新 Vault の状態を変えないため）。
   */
  get vaultGeneration(): number {
    return this.#vaultGeneration;
  }

  /** 並び順どおりのタブ（読み取り専用）。 */
  get tabs(): readonly Tab[] {
    return this.#tabs;
  }

  get activeDocId(): DocId | null {
    return this.#activeDocId;
  }

  get activeTab(): Tab | null {
    return this.#tabs.find((t) => t.docId === this.#activeDocId) ?? null;
  }

  get(docId: DocId): Tab | null {
    return this.#tabs.find((t) => t.docId === docId) ?? null;
  }

  /** パスでタブを探す（大文字・小文字を区別しない）。 */
  findByPath(path: VaultPath): Tab | null {
    return this.#tabs.find((t) => sameVaultPath(t.path, path)) ?? null;
  }

  /** `folder` 自身か配下のノートを開いているタブ（E2 の削除確認、E8 の付け替えで使う）。 */
  findUnder(folder: VaultPath): Tab[] {
    return this.#tabs.filter((t) => isUnderVaultPath(t.path, folder));
  }

  /**
   * 【E1】タブを開いて前面にする。既に開いていればそのタブを前面にする。
   * 付け替え先として予約されたパスなら、それを受け持つタブを前面にする。移動中のパスなら blocked を返す。
   * 戻り値の created が true のときだけ、呼び出し側が documents.register とエディタの openDocument を行う。
   */
  open(path: VaultPath): OpenTabResult {
    const existing = this.findByPath(path);
    if (existing) {
      this.#activeDocId = existing.docId;
      return { docId: existing.docId, created: false };
    }
    const reserved = this.reservationOf(path);
    if (reserved?.kind === "exact" && reserved.owner !== null && this.get(reserved.owner)) {
      this.#activeDocId = reserved.owner;
      return { docId: reserved.owner, created: false };
    }
    if (reserved) return { docId: null, created: false, blocked: "relocating" };
    const docId = `doc-${this.#nextId++}`;
    const at = this.#activeIndex();
    // 前面のタブの右隣に開く（前面が無ければ末尾）
    this.#tabs.splice(at < 0 ? this.#tabs.length : at + 1, 0, { docId, path });
    this.#activeDocId = docId;
    return { docId, created: true };
  }

  /**
   * 【E1】タブを閉じる。未保存の確認（設計書 8.2）は呼び出し側が先に済ませる。
   * 前面のタブを閉じたら、右隣（無ければ左隣）を前面にする。
   */
  close(docId: DocId): void {
    const i = this.#tabs.findIndex((t) => t.docId === docId);
    if (i < 0) return;
    this.#tabs.splice(i, 1);
    if (this.#activeDocId === docId) {
      const next = this.#tabs[Math.min(i, this.#tabs.length - 1)];
      this.#activeDocId = next ? next.docId : null;
    }
  }

  /**
   * 【E1・TC1】タブをまとめて閉じる（保存済みのタブをまとめて閉じる。設計書 12.4）。確認は呼び出し側が済ませる（または不要と判断する）。
   * 前面のタブを閉じたら、閉じる前の並びで前面より右にある残ったタブのうち最も近いもの、右に無ければ左にある
   * 最も近いものを前面にする（close の「右隣、無ければ左隣」を広げたもの。左から順に close した結果と同じ）。
   */
  closeMany(docIds: readonly DocId[]): void {
    // 呼ぶたびに作り捨てる集合なので、反応する状態にしない
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const drop = new Set(docIds);
    const before = this.#tabs;
    const remaining = before.filter((t) => !drop.has(t.docId));
    if (remaining.length === before.length) return;
    const active = this.#activeDocId;
    if (active !== null && drop.has(active)) {
      const i = this.#activeIndex();
      const right = before.slice(i + 1).find((t) => !drop.has(t.docId));
      const left = before
        .slice(0, i)
        .reverse()
        .find((t) => !drop.has(t.docId));
      this.#activeDocId = (right ?? left)?.docId ?? null;
    }
    this.#tabs = remaining;
  }

  /** 【E1】タブを前面にする。 */
  activate(docId: DocId): void {
    if (this.get(docId)) this.#activeDocId = docId;
  }

  /** 【E1】前面のタブを 1 つ右（delta=1）・左（delta=-1）へ切り替える。端では反対側へ回る。 */
  activateRelative(delta: 1 | -1): void {
    const n = this.#tabs.length;
    if (n === 0) return;
    const i = this.#activeIndex();
    const next = this.#tabs[(((i < 0 ? 0 : i) + delta) % n + n) % n];
    if (next) this.#activeDocId = next.docId;
  }

  /** 【E1】タブを並べ替える（ドラッグ）。 */
  move(docId: DocId, toIndex: number): void {
    const from = this.#tabs.findIndex((t) => t.docId === docId);
    if (from < 0) return;
    const [tab] = this.#tabs.splice(from, 1);
    if (!tab) return;
    const to = Math.max(0, Math.min(toIndex, this.#tabs.length));
    this.#tabs.splice(to, 0, tab);
  }

  /**
   * 【relocate.ts だけが呼ぶ】ノートのタブのパスを付け替える。DocId と並び順は変えない。
   * E6（別名で保存）・E8（名前変更・移動）は beginMove・beginSaveAs（relocate.ts）を使う。
   */
  retarget(docId: DocId, newPath: VaultPath): void {
    const i = this.#tabs.findIndex((t) => t.docId === docId);
    const tab = this.#tabs[i];
    if (tab) this.#tabs[i] = { ...tab, path: newPath };
  }

  /** path にかかっている予約（exact を優先）。無ければ null。 */
  reservationOf(path: VaultPath): PathReservation | null {
    return (
      this.#reservations.find((r) => r.kind === "exact" && sameVaultPath(r.path, path)) ??
      this.#reservations.find((r) => r.kind === "under" && isUnderVaultPath(path, r.path)) ??
      null
    );
  }

  /** path と重なる（どちらかがもう一方の配下にある）予約。 */
  reservationsTouching(path: VaultPath): PathReservation[] {
    return this.#reservations.filter((r) => isUnderVaultPath(r.path, path) || isUnderVaultPath(path, r.path));
  }

  /** 【relocate.ts だけが呼ぶ】予約をかける。 */
  reserve(reservation: PathReservation): void {
    this.#reservations.push(reservation);
  }

  /** 【relocate.ts だけが呼ぶ】識別子 id の予約をすべて外す。 */
  unreserve(id: number): void {
    this.#reservations = this.#reservations.filter((r) => r.id !== id);
    this.#notify();
  }

  /** path が移動中（under の予約の中）か。 */
  isRelocating(path: VaultPath): boolean {
    return this.#reservations.some((r) => r.kind === "under" && isUnderVaultPath(path, r.path));
  }

  /** path の移動が終わる（under の予約が外れる）まで待つ。Vault が切り替わっても終わる。 */
  waitUntilNotRelocating(path: VaultPath): Promise<void> {
    const gen = this.#vaultGeneration;
    const until = () => gen !== this.#vaultGeneration || !this.isRelocating(path);
    if (until()) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.add({ until, resolve }));
  }

  /**
   * Vault の世代が gen から変わったら（clear。Vault の切り替え）、listener を 1 回だけ呼ぶ。既に変わっていればすぐ呼ぶ。
   * 戻り値を呼ぶと止める（F1：旧 Vault の処理の表示を消す）。
   */
  whenVaultChanged(gen: number, listener: () => void): () => void {
    const waiter = { until: () => gen !== this.#vaultGeneration, resolve: listener };
    if (waiter.until()) {
      listener();
      return () => undefined;
    }
    this.#waiters.add(waiter);
    return () => void this.#waiters.delete(waiter);
  }

  /**
   * 【relocate.ts の resetWorkspace だけが呼ぶ】すべてのタブと予約を消し、Vault の世代を進める
   * （Vault の切り替え。未保存の確認は呼び出し側が先に済ませる）。
   */
  clear(): void {
    this.#tabs = [];
    this.#activeDocId = null;
    this.#reservations = [];
    this.#vaultGeneration += 1;
    this.#notify();
  }

  #notify(): void {
    for (const w of [...this.#waiters]) {
      if (w.until()) {
        this.#waiters.delete(w);
        w.resolve();
      }
    }
  }

  #activeIndex(): number {
    return this.#tabs.findIndex((t) => t.docId === this.#activeDocId);
  }
}

/** アプリ全体で共有するタブのストア。テストでは new TabsStore() で別に作る。 */
export const tabs = new TabsStore();
