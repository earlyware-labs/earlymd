/**
 * ファイルツリーの状態（E2。設計書 12.1、F-03。契約 docs/contracts/frontend.md 2.7：ファイル一覧は E2 が持つ）。
 *
 * - 一覧：Vault を開いたら open_vault の entries で作り直し、以後は vault-changed（作成・削除・名前変更・日時）と
 *   vault-rescan の finished（一覧の置き換え）で更新する。左ペインが閉じていても更新するよう、部品ではなく
 *   ここ（installFileTree）でイベントを受ける。初期の一覧とイベントの境界は installFileTree の説明のとおり。
 *   vault-changed は 1 フレームの分をためてまとめて当てはめる（PF1。FileTreeStore.queueChanges）。
 * - 開いているフォルダ：Vault ごとの状態の expandedFolders に保存する（updateVaultState。E1 の書き込みと混ざらない）。
 *   Vault を開いたときは、読み込んだ Vault ごとの状態から戻す。
 * - 選んでいる項目・名前の入力中の行（作成・名前変更）。
 * - 並び順（TS1。設計書 12.5）：Vault ごとの状態の fileSortOrder に保存し、Vault を開いたときに戻す。
 *   日時が変われば行はすぐに並び直る（rows は一覧・日時・並び順から作る派生の値）。ただし、ドラッグ中・名前の入力中は、
 *   日時の変化による並べ直しを止める（止めたときの日時で並べ続ける）。項目の増減・名前変更・並び順の変更はその間も当てはめる。
 */
import type { EntryKind, FileEntry, FileSortOrder, Fingerprint, VaultChange, VaultPath } from "../../ipc/generated/contract";
import { onEvent, type Unlisten } from "../../ipc/ipc";
import { sameVaultPath, vaultPathKey } from "../../ipc/path";
import { isUnderVaultPath } from "../../stores/paths";
import { onVaultLifecycle, updateVaultState, workspace } from "../../shell/workspace.svelte";
import {
  applyChanges,
  applyChangesToFolders,
  buildRows,
  isTimeOrder,
  parentOf,
  keepTimesOf,
  relocateTimes,
  renamedPath,
  timesSnapshot,
  updateTimes,
  type EntryTimes,
  type TreeRow,
} from "./treeModel";

/** 並べ直しを止める理由（設計書 12.5）。名前の入力中は editing から決まるので、ここには入れない。 */
export type FreezeReason = "treeDrag" | "tabDrag";

/** 名前の入力中の行。create は folder（空文字列は最上位）の中に新しく作る、rename は path の名前を変える。 */
export type TreeEditing =
  | { readonly mode: "create"; readonly kind: "note" | "folder"; readonly folder: VaultPath }
  | { readonly mode: "rename"; readonly path: VaultPath };

function sameList(a: readonly VaultPath[], b: readonly VaultPath[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * ためた変更を当てはめる時を決める処理。flush を後で 1 回呼ぶよう予約し、予約を取り消す関数を返す（テストでは差し替える）。
 */
export type FlushScheduler = (flush: () => void) => () => void;

/** 当てはめを待つ時間の上限（ミリ秒）。ウィンドウが表示されていないと requestAnimationFrame が呼ばれないため。 */
export const FLUSH_FALLBACK_MS = 100;

/**
 * 既定の予約：次の描画の前（requestAnimationFrame）か、FLUSH_FALLBACK_MS ミリ秒後の早い方。
 * 同じフレームの間に届いたイベントは、まとめて 1 回で当てはめる（PF1）。
 */
export const frameScheduler: FlushScheduler = (flush) => {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    flush();
  };
  const frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : null;
  const timer = setTimeout(run, FLUSH_FALLBACK_MS);
  return () => {
    done = true;
    if (frame !== null) cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
};

export class FileTreeStore {
  #entries = $state.raw<readonly FileEntry[]>([]);
  #expanded = $state.raw<readonly VaultPath[]>([]);
  #selected = $state<VaultPath | null>(null);
  #editing = $state.raw<TreeEditing | null>(null);
  // 開いているフォルダのキー（作り直すだけで書き換えないので、反応する Set にしない）
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  #expandedKeys = $derived(new Set(this.#expanded.map(vaultPathKey)));
  #order = $state<FileSortOrder>("nameAsc");
  /** Vault を開いてから利用者が並び順を選んだか（状態を読み込む前に選んだ並び順を、読み込んだ値で上書きしない） */
  #orderChosen = false;
  /** ドラッグによる並べ直しの停止の理由 */
  #freezes = $state.raw<readonly FreezeReason[]>([]);
  /** 止めている間の、止めたときの日時（止めていなければ null） */
  #frozenTimes = $state.raw<Map<string, EntryTimes> | null>(null);
  #rows = $derived(
    buildRows(this.#entries, this.#expandedKeys, this.#order, isTimeOrder(this.#order) ? this.#frozenTimes : null),
  );
  /** 開いているフォルダを保存する処理（テストでは差し替える）。 */
  readonly #persist: (folders: readonly VaultPath[]) => void;
  /** 並び順を保存する処理（テストでは差し替える）。 */
  readonly #persistOrder: (order: FileSortOrder) => void;
  /** ためた変更を当てはめる時を決める処理（テストでは差し替える）。 */
  readonly #schedule: FlushScheduler;
  /**
   * vault-changed で届き、まだ当てはめていない変更（届いた順。PF1）。リンクの書き換えはノート 1 件ごとにイベントが届くので、
   * 1 件ずつ一覧を作り直すと画面が追いつかない。反応しない値（ためるだけでは画面を作り直さない）。
   */
  #pending: VaultChange[] = [];
  /** 当てはめの予約の取り消し（予約が無ければ null） */
  #cancelFlush: (() => void) | null = null;

  constructor(
    persist: (folders: readonly VaultPath[]) => void = () => {},
    persistOrder: (order: FileSortOrder) => void = () => {},
    schedule: FlushScheduler = frameScheduler,
  ) {
    this.#persist = persist;
    this.#persistOrder = persistOrder;
    this.#schedule = schedule;
  }

  /**
   * vault-changed の変更をためて、次のフレーム（frameScheduler）にまとめて当てはめる（PF1）。
   * ためた変更は、画面が自分で一覧・選択・開いているフォルダなどを変える前（各メソッドの最初）にも当てはめるので、
   * イベントと画面の操作の順番は変わらない。新しい一覧で作り直す（reset）ときは捨てる。
   */
  queueChanges(changes: readonly VaultChange[]): void {
    if (changes.length === 0) return;
    this.#pending.push(...changes);
    this.#cancelFlush ??= this.#schedule(() => {
      this.#cancelFlush = null;
      this.flushPending();
    });
  }

  /** ためた変更があれば、今すぐ当てはめる。 */
  flushPending(): void {
    this.#cancelFlush?.();
    this.#cancelFlush = null;
    if (this.#pending.length === 0) return;
    const changes = this.#pending;
    this.#pending = [];
    this.#apply(changes);
  }

  /** ためた変更を捨てる（予約も取り消す）。 */
  #discardPending(): void {
    this.#cancelFlush?.();
    this.#cancelFlush = null;
    this.#pending = [];
  }

  /**
   * 読む前に、ためた変更を当てはめる（ファイル操作など、画面の処理から読むとき）。描画・派生の値の中
   * （$effect.tracking() が真）では状態を書き換えられないので当てはめない（次のフレームまでの遅れは許す）。
   */
  #settle(): void {
    if (this.#pending.length > 0 && !$effect.tracking()) this.flushPending();
  }

  /** 今の並び順。 */
  get sortOrder(): FileSortOrder {
    return this.#order;
  }

  /** 日時の変化による並べ直しを止めているか（ドラッグ中・名前の入力中）。 */
  get frozen(): boolean {
    return this.#frozenTimes !== null;
  }

  /** 利用者が並び順を選んだ。同じ並び順なら何もしない（保存もしない）。 */
  setSortOrder(order: FileSortOrder): void {
    this.#orderChosen = true;
    if (order === this.#order) return;
    this.#order = order;
    this.#persistOrder(order);
  }

  /**
   * Vault を開いたときに読み込んだ並び順を戻す。読み込む前に利用者が選んでいれば、利用者の選んだ方を残して保存し直す
   * （開いているフォルダの戻し方と同じ。設計書 12.5）。
   */
  restoreSortOrder(order: FileSortOrder): void {
    if (this.#orderChosen) {
      this.#persistOrder(this.#order);
      return;
    }
    this.#order = order;
  }

  /** 並べ直しを止める（理由ごと。最初の理由で、その時点の日時を写す）。 */
  freeze(reason: FreezeReason): void {
    this.flushPending();
    if (this.#freezes.includes(reason)) return;
    this.#freezes = [...this.#freezes, reason];
    this.#updateFrozen();
  }

  /** 並べ直しの停止を解く（理由が無くなれば、最新の日時で並べ直す）。 */
  unfreeze(reason: FreezeReason): void {
    this.flushPending();
    if (!this.#freezes.includes(reason)) return;
    this.#freezes = this.#freezes.filter((r) => r !== reason);
    this.#updateFrozen();
  }

  /** 止める理由（ドラッグ・名前の入力中）の有無に合わせて、止めたときの日時の写しを作る・捨てる。 */
  #updateFrozen(): void {
    const shouldFreeze = this.#freezes.length > 0 || this.#editing !== null;
    if (shouldFreeze && this.#frozenTimes === null) this.#frozenTimes = timesSnapshot(this.#entries);
    else if (!shouldFreeze && this.#frozenTimes !== null) this.#frozenTimes = null;
  }

  /** Vault 内の項目（平らな一覧）。 */
  get entries(): readonly FileEntry[] {
    this.#settle();
    return this.#entries;
  }

  /** 画面に出す行（開いているフォルダの中身だけ）。 */
  get rows(): readonly TreeRow[] {
    return this.#rows;
  }

  /** 開いているフォルダ。 */
  get expandedFolders(): readonly VaultPath[] {
    return this.#expanded;
  }

  get selected(): VaultPath | null {
    this.#settle();
    return this.#selected;
  }

  get editing(): TreeEditing | null {
    this.#settle();
    return this.#editing;
  }

  /** 項目を探す（大文字・小文字を区別しない）。 */
  find(path: VaultPath): FileEntry | null {
    this.#settle();
    return this.#entries.find((e) => sameVaultPath(e.path, path)) ?? null;
  }

  /** 種類（一覧に無ければ null）。 */
  kindOf(path: VaultPath): EntryKind | null {
    return this.find(path)?.kind ?? null;
  }

  isExpanded(folder: VaultPath): boolean {
    return this.#expandedKeys.has(vaultPathKey(folder));
  }

  /** 新しい Vault の一覧で作り直す（開いているフォルダ・選択・入力中の行・並び順も消す。保存はしない）。 */
  reset(entries: readonly FileEntry[]): void {
    // ためた変更は前の一覧（閉じた・切り替える前の Vault）のものなので捨てる
    this.#discardPending();
    this.#entries = entries;
    this.#expanded = [];
    this.#selected = null;
    this.#editing = null;
    this.#order = "nameAsc";
    this.#orderChosen = false;
    this.#freezes = [];
    this.#frozenTimes = null;
  }

  /**
   * Vault を開いたときに読み込んだ、開いていたフォルダを戻す（今あるフォルダだけ）。
   * 読み込む前に利用者が開いたフォルダがあれば、それも残して保存し直す。
   */
  restoreExpanded(folders: readonly VaultPath[]): void {
    this.flushPending();
    const before = this.#expanded;
    const merged = folders.filter((f) => this.kindOf(f) === "folder");
    for (const f of before) if (!merged.some((m) => sameVaultPath(m, f))) merged.push(f);
    this.#expanded = merged;
    if (before.length > 0) this.#persist(merged);
  }

  /**
   * 変更を今すぐ当てはめる（画面が自分で起こした変更。ためた変更があれば先に当てはめる）。
   * vault-changed で届いた変更は queueChanges でためる。
   */
  applyChanges(changes: readonly VaultChange[]): void {
    this.flushPending();
    this.#apply(changes);
  }

  /** 変更を当てはめる（modified は日時だけを更新する。設計書 12.5）。 */
  #apply(changes: readonly VaultChange[]): void {
    if (changes.length === 0) return;
    this.#entries = applyChanges(this.#entries, changes);
    if (this.#frozenTimes !== null) this.#frozenTimes = relocateTimes(this.#frozenTimes, changes);
    if (!changes.some((c) => c.type !== "modified")) return;
    const folders = applyChangesToFolders(this.#expanded, changes);
    if (!sameList(folders, this.#expanded)) {
      this.#expanded = folders;
      this.#persist(folders);
    }
    for (const c of changes) {
      const e = this.#editing;
      // 入力中の行が指している項目（作成なら作る場所のフォルダ。最上位は消えない）
      const editTarget = e === null ? null : e.mode === "rename" ? e.path : e.folder === "" ? null : e.folder;
      if (c.type === "removed") {
        if (this.#selected !== null && isUnderVaultPath(this.#selected, c.path)) this.#selected = null;
        if (editTarget !== null && isUnderVaultPath(editTarget, c.path)) {
          this.#editing = null;
          // 入力が終わったので、ドラッグ中でなければ最新の日時で並べ直す
          this.#updateFrozen();
        }
      } else if (c.type === "renamed") {
        if (this.#selected !== null) this.#selected = renamedPath(this.#selected, c.from, c.to) ?? this.#selected;
        if (e !== null && editTarget !== null) {
          const moved = renamedPath(editTarget, c.from, c.to);
          if (moved !== null) this.#editing = e.mode === "rename" ? { mode: "rename", path: moved } : { ...e, folder: moved };
        }
      }
    }
  }

  /**
   * 自分の保存（save_note）が書いたノートを、一覧に無ければ足す。save_note は vault-changed を出さず、監視も自分の書き込みとして
   * 通知しない（契約 ipc.md 6 章）ので、別名で保存・元の場所に作り直すでできたファイルは、E6 の onSaved から知らせる（I2）。
   */
  noteSaved(path: VaultPath, fingerprint?: Fingerprint, created: string | null = null): void {
    this.flushPending();
    const modified = fingerprint?.modified ?? null;
    if (this.find(path) !== null) {
      // 自分の保存で変わった日時（更新日時は保存の結果の指紋、作成日時は保存の結果の実際の値。設計書 12.5）
      if (modified !== null || created !== null) this.#entries = updateTimes(this.#entries, path, modified, created);
      return;
    }
    this.applyChanges([{ type: "created", path, kind: "note", origin: "app", modified, created }]);
  }

  /** 一覧を置き換える（vault-rescan の finished）。無くなったフォルダは開いている一覧から除く。 */
  replaceAll(entries: readonly FileEntry[]): void {
    // 置き換える一覧は、先に届いた変更の後の状態。ためた変更を先に当てはめ、選択・入力中の行などの付け替えを済ませる
    this.flushPending();
    this.#entries = entries;
    if (this.#frozenTimes !== null) this.#frozenTimes = keepTimesOf(this.#frozenTimes, entries);
    const folders = this.#expanded.filter((f) => this.kindOf(f) === "folder");
    if (!sameList(folders, this.#expanded)) {
      this.#expanded = folders;
      this.#persist(folders);
    }
    if (this.#selected !== null && this.find(this.#selected) === null) this.#selected = null;
    const e = this.#editing;
    if (e !== null && e.mode === "rename" && this.find(e.path) === null) {
      this.#editing = null;
      this.#updateFrozen(); // 入力が終わった
    }
  }

  /** フォルダを開く・閉じる。 */
  toggle(folder: VaultPath): void {
    this.setExpanded(folder, !this.isExpanded(folder));
  }

  setExpanded(folder: VaultPath, open: boolean): void {
    this.flushPending();
    if (this.isExpanded(folder) === open) return;
    const next = open ? [...this.#expanded, folder] : this.#expanded.filter((f) => !sameVaultPath(f, folder));
    this.#expanded = next;
    this.#persist(next);
  }

  /** path が見えるよう、親のフォルダをすべて開く。 */
  reveal(path: VaultPath): void {
    this.flushPending();
    const missing: VaultPath[] = [];
    for (let p = parentOf(path); p !== ""; p = parentOf(p)) if (!this.isExpanded(p)) missing.push(p);
    if (missing.length === 0) return;
    const next = [...this.#expanded, ...missing.reverse()];
    this.#expanded = next;
    this.#persist(next);
  }

  /** すべてのフォルダを閉じる。 */
  collapseAll(): void {
    this.flushPending();
    if (this.#expanded.length === 0) return;
    this.#expanded = [];
    this.#persist([]);
  }

  select(path: VaultPath | null): void {
    this.flushPending();
    this.#selected = path;
  }

  /** 新しく作る場所：選んでいる項目がフォルダならその中、ファイルならその親、何も選んでいなければ最上位（空文字列）。 */
  targetFolder(): VaultPath {
    this.#settle();
    const sel = this.#selected === null ? null : this.find(this.#selected);
    if (sel === null) return "";
    return sel.kind === "folder" ? sel.path : parentOf(sel.path);
  }

  /** 名前の入力を始める（作成なら作る場所のフォルダを開く）。入力中は日時の変化による並べ直しを止める。 */
  startEditing(editing: TreeEditing): void {
    this.flushPending();
    if (editing.mode === "create" && editing.folder !== "") {
      this.reveal(editing.folder);
      this.setExpanded(editing.folder, true);
    }
    this.#editing = editing;
    this.#updateFrozen();
  }

  endEditing(): void {
    this.flushPending();
    this.#editing = null;
    this.#updateFrozen();
  }
}

/** アプリ全体のファイルツリー。開いているフォルダは Vault ごとの状態に保存する。 */
export const fileTree = new FileTreeStore(
  (folders) => {
    updateVaultState({ expandedFolders: [...folders] }).catch(() => {
      // 開いているフォルダは次に開いたときの見た目だけなので、保存できなくても知らせない
    });
  },
  (order) => {
    updateVaultState({ fileSortOrder: order }).catch(() => {
      // 並び順も見た目だけなので、保存できなくても知らせない（設計書 12.5）
    });
  },
);

/** 受け取ったイベント（session はそのイベントを起こした Vault の番号。VaultInfo.session）。 */
type TreeEvent =
  | { readonly kind: "changes"; readonly session: number; readonly changes: readonly VaultChange[] }
  | { readonly kind: "rescan"; readonly session: number; readonly entries: readonly FileEntry[] };

/**
 * 【E1 の起動処理で 1 回】ファイルツリーをイベントと Vault の切り替えにつなぐ。
 * IPC の初期化（initIpc）の後、Vault を開く前に呼ぶ。戻り値を呼ぶとやめる。
 *
 * 初期の一覧とイベントの境界（E1 の Vault を開く処理の段階 onVaultLifecycle と、Vault の番号 session に合わせる。ipc.md 6 章）：
 * - 当てはめるのは、自分が開いた Vault の番号（open_vault の vault.session）と一致するイベントだけ。
 *   番号が違うもの（前の Vault の遅れたイベントなど）は捨てる。
 * - 閉じている間（closed）のイベントは捨てる。
 * - open_vault を呼んでから結果を受け取るまで（opening）は番号が分からないので、イベントを届いた順にためておく
 *   （vault-changed も vault-rescan の finished も）。
 * - 結果を受け取ったら（opened。workspace.setOpened の前）、同期的に初期の一覧を設定し、ためたイベントのうち
 *   番号が一致するものを順に当てはめる。以後のイベントは番号を確かめて当てはめる。
 * - vault-changed の変更は、すぐに当てはめず queueChanges でため、次のフレームにまとめて 1 回で当てはめる（PF1：リンクの
 *   書き換えは書き換えたノート 1 件ごとにイベントが届き、1 件ずつ一覧を作り直すと画面が追いつかない）。ためた変更は、
 *   一覧の置き換え・画面が自分で起こす変更の前に先に当てはめる。Vault を閉じた・開き終えた・開けなかったとき（reset）は捨てる。
 *   初期化を $effect に任せないので、設定した後の変更が作り直しで消えることはない。
 */
export async function installFileTree(store: FileTreeStore = fileTree): Promise<Unlisten> {
  let phase: "closed" | "opening" | "open" = workspace.vault === null ? "closed" : "open";
  let session: number | null = workspace.vault?.session ?? null;
  let buffer: TreeEvent[] = [];
  const apply = (e: TreeEvent) => {
    if (e.session !== session) return;
    // 変更はためて、次のフレームにまとめて当てはめる（PF1）。一覧の置き換えは、ためた変更を当てはめてからすぐ行う
    if (e.kind === "changes") store.queueChanges(e.changes);
    else store.replaceAll(e.entries);
  };
  const receive = (e: TreeEvent) => {
    if (phase === "open") apply(e);
    else if (phase === "opening") buffer.push(e);
  };
  // Vault を開いた後に呼ばれた場合（テストなど）は、今の一覧から始める
  if (phase === "open") {
    store.reset(workspace.entries);
    const state = workspace.restoredVaultState;
    if (workspace.vaultStateReady && state !== null) {
      store.restoreExpanded(state.expandedFolders);
      store.restoreSortOrder(state.fileSortOrder);
    }
  }
  const offLifecycle = onVaultLifecycle({
    closed: () => {
      phase = "closed";
      session = null;
      buffer = [];
      store.reset([]);
    },
    opening: () => {
      phase = "opening";
      session = null;
      buffer = [];
    },
    opened: (result) => {
      session = result.vault.session;
      store.reset(result.entries);
      const pending = buffer;
      buffer = [];
      phase = "open";
      for (const e of pending) apply(e);
    },
    failed: () => {
      phase = "closed";
      session = null;
      buffer = [];
      store.reset([]);
    },
    stateLoaded: (state) => {
      store.restoreExpanded(state.expandedFolders);
      store.restoreSortOrder(state.fileSortOrder);
    },
  });
  let offs: Unlisten[];
  try {
    offs = await Promise.all([
      onEvent("vault-changed", (payload) =>
        receive({ kind: "changes", session: payload.session, changes: payload.changes }),
      ),
      onEvent("vault-rescan", (payload) => {
        if (payload.phase === "finished") receive({ kind: "rescan", session: payload.session, entries: payload.entries });
      }),
    ]);
  } catch (e) {
    offLifecycle();
    throw e;
  }
  return () => {
    offLifecycle();
    for (const off of offs) off();
  };
}
