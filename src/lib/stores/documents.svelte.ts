/**
 * 共有ストア：開いているノートごとの保存状態と編集の版番号（契約は docs/contracts/frontend.md 2.3）。
 *
 * 設計書 8.2・8.4 の状態を持つ。保存の順番待ち・再試行・自動保存の時機などの「判断」は E6 が持ち、
 * このストアは状態と、矛盾した状態にしないための最小限の規則だけを持つ。
 * - 版番号：編集のたびに editVersion を 1 増やす。savedVersion は最後に保存が終わった版。
 *   editVersion !== savedVersion なら未保存の内容がある（保存失敗・競合中を含む）。
 * - 保存はノートごとに同時に 1 つだけ。beginSave は保存の受付票（SaveTicket）を返し、保存中なら null を返す。
 * - 保存の結果（finishSave・failSave・markBlocked・abortSave）は受付票を添えて知らせる。受付票が今の保存のものでなければ
 *   （その間に読み込み直した・別の保存が始まった）、古い結果として無視して false を返す。
 * - 保存の一時停止（hold）：パスの付け替え（relocate.ts）が、移動の IPC の間、新しい保存の開始を止める。
 *   入力（markEdited）は止めない。E6 は beginSave が null のとき waitUntilSavable を待ってからやり直す。
 * 書き換えるメソッドは、メソッドごとのコメントにある担当タスクだけが呼ぶ。
 */
import type { DocId } from "./tabs.svelte";
import type { EolCounts, Fingerprint, NoteContent, ReadOnlyReason, VaultPath } from "../ipc/generated/contract";

/**
 * 保存処理の段階。未保存かどうかは版番号で別に判断する。
 * - idle：保存していない（直前の保存は成功した、またはまだ保存していない）
 * - saving：保存中
 * - failed：保存に失敗した（自動で再試行する。設計書 8.2）
 * - conflict：外部で変更されていて保存しなかった（設計書 8.4）
 * - missing：ファイルが外部で削除・移動されていて保存しなかった（設計書 8.4）
 */
export type SavePhase = "idle" | "saving" | "failed" | "conflict" | "missing";

/** タブとステータスバーに出す状態（設計書 8.2）。 */
export type DisplayStatus = "saved" | "dirty" | "saving" | "failed" | "conflict" | "missing" | "read-only";

/** 保存の受付票。beginSave が返し、結果を知らせるときに添える。 */
export interface SaveTicket {
  readonly docId: DocId;
  /** 保存の識別子（アプリ全体で重複しない）。 */
  readonly id: number;
  /** 保存する版番号（beginSave のときの editVersion）。 */
  readonly version: number;
  /** beginSave の前の段階（abortSave で戻す）。 */
  readonly previousPhase: Exclude<SavePhase, "saving">;
}

/** 保存を今始められない理由（null なら始められる）。 */
export type SaveBlocker = "saving" | "held" | "read-only";

export interface DocState {
  readonly docId: DocId;
  readonly path: VaultPath;
  /** ファイルの指紋（T02 の値をそのまま持ち、次の save_note の expected に渡す）。 */
  readonly fingerprint: Fingerprint;
  /**
   * 読み込んだ（読み込み直した）ときの改行コードごとの数。保存の基準（新しい改行の改行コード）は
   * E6 が原文（createOriginal）から決めるので、ここは表示用。表示の分類は eolKind で導出する。
   */
  readonly eol: EolCounts;
  /** 先頭に UTF-8 の BOM があったか（Rust が読み込み時に決めた値。保存時にそのまま返す）。 */
  readonly bom: boolean;
  readonly readOnly: ReadOnlyReason | null;
  /** 編集の版番号。開いた直後は 0。 */
  readonly editVersion: number;
  /** 最後に保存が終わった版番号。 */
  readonly savedVersion: number;
  /** 保存中の受付票。保存中でなければ null。 */
  readonly saving: SaveTicket | null;
  readonly phase: SavePhase;
  /** 保存の一時停止をかけている付け替えの識別子（relocate.ts）。かかっていなければ null。 */
  readonly heldBy: number | null;
  /** 未保存の編集があるときに外部で変更された（「外部で変更されました」の帯を出す。設計書 8.4）。 */
  readonly externalChange: boolean;
  /** 直前の保存失敗の理由（画面に出す文言）。 */
  readonly lastError: string | null;
}

type MutableDocState = { -readonly [K in keyof DocState]: DocState[K] };

/** 未保存の内容があるか（保存失敗・競合中を含む。設計書 8.2）。 */
export function hasUnsavedChanges(doc: DocState): boolean {
  return doc.editVersion !== doc.savedVersion;
}

/** タブとステータスバーに出す状態を決める。 */
export function displayStatus(doc: DocState): DisplayStatus {
  if (doc.readOnly) return "read-only";
  if (doc.phase === "saving") return "saving";
  if (doc.phase === "conflict" || doc.phase === "missing" || doc.phase === "failed") return doc.phase;
  return hasUnsavedChanges(doc) ? "dirty" : "saved";
}

/** ステータスバーに出す改行コードの分類（none は改行が無い。mixed は 2 種類以上が混ざる）。 */
export type EolKind = "lf" | "crlf" | "cr" | "mixed" | "none";

export function eolKind(eol: EolCounts): EolKind {
  const kinds = (["lf", "crlf", "cr"] as const).filter((k) => (k === "cr" ? eol.loneCr : eol[k]) > 0);
  if (kinds.length === 0) return "none";
  if (kinds.length > 1) return "mixed";
  return kinds[0] ?? "none";
}

let nextTicketId = 1;

interface Waiter {
  readonly docId: DocId;
  readonly until: (d: DocState) => boolean;
  readonly resolve: () => void;
}

export class DocumentsStore {
  #docs = $state<Record<DocId, MutableDocState>>({});
  // 待っている処理の一覧は画面に出さないので、反応する状態にしない
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  #waiters = new Set<Waiter>();
  // 読み込んだ本文（E6 が原文を作るのに使う）。大きいので反応する状態にしない
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  #loadedTexts = new Map<DocId, string>();

  get(docId: DocId): DocState | null {
    return this.#docs[docId] ?? null;
  }

  all(): DocState[] {
    return Object.values(this.#docs);
  }

  /** 未保存の内容があるノート（終了・Vault 切り替えの確認、全文検索に渡す本文の収集に使う）。 */
  unsaved(): DocState[] {
    return this.all().filter(hasUnsavedChanges);
  }

  /** 受付票が、そのノートの今の保存のものか。 */
  isCurrent(ticket: SaveTicket): boolean {
    return this.#docs[ticket.docId]?.saving?.id === ticket.id;
  }

  /**
   * 最後に読み込んだ（register・markReloaded の）本文。BOM を除き、改行コードは原文のまま。開いていなければ null。
   * E6 は原文を createOriginal(loadedText, doc.bom) で作る（parseOriginal に渡さない。docs/contracts/ipc.md）。
   * 保存した後の原文は E6 が自分で持つ（rebase）。この値は読み込み直すまで変わらない。
   */
  loadedText(docId: DocId): string | null {
    return this.#loadedTexts.get(docId) ?? null;
  }

  /** 【loadTab.ts だけが呼ぶ】ノートを読み込んだときに登録する。 */
  register(docId: DocId, loaded: NoteContent): void {
    this.#loadedTexts.set(docId, loaded.text);
    this.#docs[docId] = {
      docId,
      path: loaded.path,
      fingerprint: loaded.fingerprint,
      eol: loaded.eol,
      bom: loaded.bom,
      readOnly: loaded.readOnly,
      editVersion: 0,
      savedVersion: 0,
      saving: null,
      phase: "idle",
      heldBy: null,
      externalChange: false,
      lastError: null,
    };
  }

  /** 【E1】タブを閉じたときに消す。 */
  unregister(docId: DocId): void {
    this.#docs = Object.fromEntries(Object.entries(this.#docs).filter(([id]) => id !== docId));
    this.#loadedTexts.delete(docId);
    this.#notify();
  }

  /** 【E6】エディタの変更通知（origin が "user" か "api"）を受けて版番号を 1 増やす。新しい版番号を返す。 */
  markEdited(docId: DocId): number {
    const d = this.#must(docId);
    d.editVersion += 1;
    return d.editVersion;
  }

  /** 保存を今始められない理由。null なら始められる。 */
  saveBlocker(docId: DocId): SaveBlocker | null {
    const d = this.#must(docId);
    if (d.readOnly) return "read-only";
    if (d.phase === "saving") return "saving";
    if (d.heldBy !== null) return "held";
    return null;
  }

  /**
   * 【E6・relocate.ts】保存を始め、受付票を返す。保存する版は、そのときの editVersion。
   * 保存中・一時停止中・読み取り専用なら null を返す（saveBlocker で理由が分かる）。
   * 保存中・一時停止中なら、E6 は waitUntilSavable を待ってからもう一度呼ぶ（Ctrl+S・自動保存の要求は失わない）。
   */
  beginSave(docId: DocId): SaveTicket | null {
    const d = this.#must(docId);
    if (this.saveBlocker(docId) !== null) return null;
    const previousPhase = d.phase === "saving" ? "idle" : d.phase;
    const ticket: SaveTicket = { docId, id: nextTicketId++, version: d.editVersion, previousPhase };
    d.phase = "saving";
    d.saving = ticket;
    return ticket;
  }

  /**
   * 【E6】保存が成功した。受付票が今の保存のものでなければ何もせず false を返す。
   * 保存中にさらに編集があれば（editVersion > ticket.version）、未保存のまま残る。E6 がもう一度保存する。
   */
  finishSave(ticket: SaveTicket, fingerprint: Fingerprint): boolean {
    const d = this.#current(ticket);
    if (!d) return false;
    d.savedVersion = Math.max(d.savedVersion, ticket.version);
    d.saving = null;
    d.phase = "idle";
    d.fingerprint = fingerprint;
    d.externalChange = false;
    d.lastError = null;
    this.#notify();
    return true;
  }

  /**
   * 【relocate.ts】保存を取りやめる（別名で保存の付け替えに失敗した場合の回復）。保存済みの版は変えず
   * （未保存の内容は残る）、段階を beginSave の前に戻し、文言を lastError に入れる。古い受付票なら false。
   */
  abortSave(ticket: SaveTicket, message: string): boolean {
    const d = this.#current(ticket);
    if (!d) return false;
    d.saving = null;
    d.phase = ticket.previousPhase;
    d.lastError = message;
    this.#notify();
    return true;
  }

  /** 【E6】保存に失敗した。受付票が今の保存のものでなければ何もせず false を返す。 */
  failSave(ticket: SaveTicket, message: string): boolean {
    const d = this.#current(ticket);
    if (!d) return false;
    d.saving = null;
    d.phase = "failed";
    d.lastError = message;
    this.#notify();
    return true;
  }

  /**
   * 【E6】保存しようとしたら外部で変更されていた（競合）、または消えていた。
   * 受付票が今の保存のものでなければ何もせず false を返す。
   */
  markBlocked(ticket: SaveTicket, phase: "conflict" | "missing"): boolean {
    const d = this.#current(ticket);
    if (!d) return false;
    d.saving = null;
    d.phase = phase;
    this.#notify();
    return true;
  }

  /** 【E6】未保存の編集があるときに外部変更の通知を受けた（帯の表示）。 */
  setExternalChange(docId: DocId, value: boolean): void {
    this.#must(docId).externalChange = value;
  }

  /**
   * 【E6】ディスクの内容を読み込み直した（外部変更の自動読み込み、競合で「外部の内容を読み込む」）。
   * エディタの本文も E6 が replaceDocument で差し替える。未保存の内容は無くなる。
   * 保存中に呼んではいけない（E6 は保存の終了を待つ。契約 2.3）。万一呼ばれた場合は、保存中の受付票を
   * 無効にし、その保存の結果は古い結果として無視される。
   */
  markReloaded(docId: DocId, loaded: NoteContent): void {
    const d = this.#must(docId);
    this.#loadedTexts.set(docId, loaded.text);
    d.path = loaded.path;
    d.fingerprint = loaded.fingerprint;
    d.eol = loaded.eol;
    d.bom = loaded.bom;
    d.readOnly = loaded.readOnly;
    d.savedVersion = d.editVersion;
    d.saving = null;
    d.phase = "idle";
    d.externalChange = false;
    d.lastError = null;
    this.#notify();
  }

  /**
   * 【relocate.ts だけが呼ぶ】保存の一時停止をかける。既に別の付け替えがかけていれば false。
   * 実行中の保存は止めない（呼び出し側が waitUntilNotSaving で終わりを待つ）。
   */
  hold(docId: DocId, holdId: number): boolean {
    const d = this.#must(docId);
    if (d.heldBy !== null && d.heldBy !== holdId) return false;
    d.heldBy = holdId;
    return true;
  }

  /** 【relocate.ts だけが呼ぶ】保存の一時停止を解く。閉じたノートや、別の付け替えのものなら何もしない。 */
  release(docId: DocId, holdId: number): void {
    const d = this.#docs[docId];
    if (d?.heldBy !== holdId) return;
    d.heldBy = null;
    this.#notify();
  }

  /** 実行中の保存が終わるまで待つ（保存中でなければすぐ終わる。ノートが閉じられても終わる）。 */
  waitUntilNotSaving(docId: DocId): Promise<void> {
    return this.#waitFor(docId, (d) => d.phase !== "saving");
  }

  /**
   * 保存を始められる（保存中でも一時停止中でもない）まで待つ。読み取り専用・ノートが閉じられたときも終わる。
   * 終わった後は beginSave をすぐ呼ぶ（null ならもう一度待つ）。
   */
  waitUntilSavable(docId: DocId): Promise<void> {
    return this.#waitFor(docId, (d) => d.readOnly !== null || (d.phase !== "saving" && d.heldBy === null));
  }

  /**
   * 【relocate.ts だけが呼ぶ】ノートのパス（と、変わった場合は指紋）を付け替える。版番号と保存の段階は保つ。
   * E6・E8 は直接呼ばず、beginMove・beginSaveAs（relocate.ts）を使う（タブ・エディタのパスも一度に付け替えるため）。
   */
  retarget(docId: DocId, newPath: VaultPath, fingerprint?: Fingerprint): void {
    const d = this.#must(docId);
    d.path = newPath;
    if (fingerprint) d.fingerprint = fingerprint;
  }

  /** 【relocate.ts の resetWorkspace だけが呼ぶ】すべて消す（Vault の切り替え）。待っている処理も終わらせる。 */
  clear(): void {
    this.#docs = {};
    this.#loadedTexts.clear();
    this.#notify();
  }

  #waitFor(docId: DocId, until: (d: DocState) => boolean): Promise<void> {
    const d = this.#docs[docId];
    if (!d || until(d)) return Promise.resolve();
    return new Promise((resolve) => this.#waiters.add({ docId, until, resolve }));
  }

  /** 待っている処理のうち、条件を満たしたもの（またはノートが閉じられたもの）を再開させる。 */
  #notify(): void {
    for (const w of [...this.#waiters]) {
      const d = this.#docs[w.docId];
      if (!d || w.until(d)) {
        this.#waiters.delete(w);
        w.resolve();
      }
    }
  }

  #current(ticket: SaveTicket): MutableDocState | null {
    const d = this.#docs[ticket.docId];
    return d && d.saving?.id === ticket.id ? d : null;
  }

  #must(docId: DocId): MutableDocState {
    const d = this.#docs[docId];
    if (!d) throw new Error(`開いていないノートです：${docId}`);
    return d;
  }
}

/** アプリ全体で共有する保存状態のストア。テストでは new DocumentsStore() で別に作る。 */
export const documents = new DocumentsStore();
