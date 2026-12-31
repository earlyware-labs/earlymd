/**
 * 保存管理（E6。設計書 8.1・8.2・8.4、契約 docs/contracts/frontend.md 2.3・2.5・3.3・3.7）。
 *
 * - エディタの change（user・api）で版番号を進め（documents.markEdited）、ChangeSet を合成する（baseline.ts）。
 * - 自動保存の時機：入力が 2 秒止まる・タブの切り替え・終了・Ctrl+S。IME 変換中は延期し、変換を抜けたら 2 秒を数え直す。
 * - 保存はノートごとに 1 つずつ（ストアの受付票）。保存中の入力は未保存のまま残し、保存の後でもう一度保存する。
 * - 保存失敗は 5 秒後に自動で再試行する（手動の再試行は retry）。
 * - 競合・ファイルの消失は利用者に選ばせる（自分の内容で上書き／外部の内容を読み込む／別名で保存、
 *   元の場所に作り直す／別の場所に保存／破棄）。別名で保存は relocate.ts の beginSaveAs を使う（契約 2.5）。
 * - 外部変更（vault-changed の external）：未保存なら帯、そうでなければ読み込み直す。
 * - 未保存の確認（タブを閉じる・Vault の切り替え・ごみ箱・終了）：保存／別名で保存／破棄を選ばせる。
 *
 * ストアの状態の書き換えは、契約の担当表で E6 に割り当てられたメソッドだけを使う。
 */
import type { ChangeSet } from "@codemirror/state";
import type { ChangeOrigin, EditorController, EditorEvent } from "../api";
import { hasUnsavedChanges, type DocState, type DocumentsStore } from "../../stores/documents.svelte";
import type { DocId, TabsStore } from "../../stores/tabs.svelte";
import { tabTitle } from "../../stores/tabs.svelte";
import { beginSaveAs, type RelocateContext } from "../../stores/relocate";
import { isUnderVaultPath } from "../../stores/paths";
import type {
  EntryKind,
  Fingerprint,
  MovedNote,
  NoteContent,
  SaveNoteArgs,
  SaveOutcome,
  VaultChangedPayload,
  VaultPath,
} from "../../ipc/generated/contract";
import { IpcCallError, toIpcError } from "../../ipc/backend";
import { fingerprintAfterMove, sameFingerprint } from "../../ipc/fingerprint";
import { sameVaultPath } from "../../ipc/path";
import type { UnsavedGuardReason } from "../../shell/guards";
import type { NotificationLevel, NotifyOptions } from "../../shell/notifications.svelte";
import { describeError } from "../../shell/labels";
import { PrepareError, SaveBaseline } from "./baseline";
import type { SaveNoticeStore } from "./notices.svelte";
import type { SaveUi } from "./types";
import { normalizeNotePath, suggestCopyPath } from "./paths";
import { bannerActionForExternal } from "./bannerActions";
import type { SavedTimes } from "./afterSave";

/** 入力が止まってから自動保存するまで（設計書 8.2）。 */
export const AUTO_SAVE_DELAY_MS = 2000;
/** 保存失敗から自動の再試行まで（設計書 8.2）。 */
export const RETRY_DELAY_MS = 5000;

export interface SaveManagerDeps {
  readonly tabs: TabsStore;
  readonly documents: DocumentsStore;
  readonly editor: EditorController;
  readonly saveNote: (args: SaveNoteArgs) => Promise<SaveOutcome>;
  readonly readNote: (path: VaultPath) => Promise<NoteContent>;
  readonly notify: (level: NotificationLevel, message: string, options?: NotifyOptions) => void;
  readonly ui: SaveUi;
  readonly notices: SaveNoticeStore;
  /** 確認なしにタブを閉じる（消失したノートの「破棄」。E1 の closeTabNow）。 */
  readonly closeTab: (docId: DocId) => void;
  /** 前面に表示しているノート（Ctrl+S の対象。読み込み中なら null）。 */
  readonly frontDocId: () => DocId | null;
  /**
   * 開いている Vault の番号（workspace.vault.session。開いていなければ null）。
   * vault-changed は、この番号と一致するものだけを扱う（違う Vault のイベントを無視する。契約 ipc.md 6 章）。
   */
  readonly vaultSession: () => number | null;
  /**
   * save_note が書き込みに成功した（saved・savedWithConflictCopy。通常の保存・別名で保存とも）。タブの受付票・付け替えの
   * 成否（応答を待つ間にタブを閉じた・読み込み直した）にはよらない。session は保存を始めたときの Vault の番号。
   * save_note は vault-changed を出さないので、E1 はこれを受けて索引のキャッシュを捨てる（タグ・バックリンク・検索。E3〜E5）。
   * saved は保存の結果の指紋と作成日時（ファイルツリーの日時の更新に使う。TS1。設計書 12.5）。
   */
  readonly onSaved?: (path: VaultPath, session: number | null, saved: SavedTimes) => void;
  readonly autoSaveDelayMs?: number;
  readonly retryDelayMs?: number;
  /**
   * 【ファイルモード】別名で保存の答えを保存先のパスにする（既定は normalizeNotePath：Vault からの相対パスに揃える）。
   * ファイルモードは Rust が返した絶対パスを解釈せずにそのまま使う（IPC 契約 1.8。FM1）
   */
  readonly normalizeSavePath?: (answer: string) => VaultPath | null;
  /**
   * 【ファイルモード】別名で保存の保存先を選んだ後、その保存先がタブの新しいパスとして使われたか（adopted）。
   * 使われなかった保存先の登録を消すのに使う（設計書 12.6.4。FM1）
   */
  readonly onSaveAsTarget?: (target: VaultPath, adopted: boolean) => void;
}

/** 保存のきっかけ。 */
type Trigger = "auto" | "switch" | "manual" | "retry" | "flush";

/** 次の 1 回の保存で使う expected（競合の解決で使う）。 */
type ExpectedOverride = { readonly kind: "disk"; readonly fingerprint: Fingerprint } | { readonly kind: "create" };

type Timer = ReturnType<typeof setTimeout>;

/**
 * 保存の要求（要求の単位で持ち、保存の実行が 1 回取り出すたびに使い切る。保存が要らずに終わっても残さない）。
 * - force：終了・未保存の確認の保存（IME 変換中でも保存する）
 * - imeGeneration：要求したときの変換の世代。通常の保存は、待つ間に変換があれば（世代が変わっていれば）
 *   保存せず、変換を抜けてからの 2 秒の待ちに任せる
 * 実行中に重なった要求は 1 つにまとめる（force はどれか 1 つが force なら force、世代は最後の要求のもの）。
 */
interface PendingRequest {
  readonly force: boolean;
  readonly imeGeneration: number;
}

/** ノートごとの保存の実行状態。 */
interface Entry {
  readonly baseline: SaveBaseline;
  autoTimer: Timer | null;
  retryTimer: Timer | null;
  /** 溜まっている保存の要求（実行中の保存の後でもう一度保存する）。無ければ null。 */
  requested: PendingRequest | null;
  /** IME の変換に入るたびに 1 増える（待つ間に変換があったかを確かめる）。 */
  imeGeneration: number;
  /** 保存の実行（ノートごとに 1 つ）。 */
  running: Promise<void> | null;
  /** 次の保存の expected を差し替える（上書き・作り直し）。 */
  override: ExpectedOverride | null;
  /** 競合で受け取ったディスクの指紋（「自分の内容で上書き」に使う）。 */
  conflictDisk: Fingerprint | null;
  /** 保存失敗を知らせた（連続した失敗では 1 回だけ知らせる）。 */
  failNotified: boolean;
  /**
   * 未保存の確認で「破棄」を選んだときの版番号（その版のままなら保存しない）。破棄していなければ null。
   * 破棄は選んだ時点の版についてだけ有効で、その後の入力は改めて確認する。
   */
  discardedVersion: number | null;
  /** 未保存の確認を出している間は自動保存しない（破棄を選ぶ前に保存してしまわないため）。 */
  paused: number;
  /** 競合・消失の選択を尋ねている途中。 */
  prompt: Promise<BlockedResolution> | null;
}

/** 競合・消失の選択の結果。discard は「破棄」を選んだ（呼び出し側がタブを閉じる）。 */
type BlockedResolution = "resolved" | "unresolved" | "discard";

/**
 * タブごとの外部変更の状態（O1）。表示する帯（notices）とは別に持ち、
 * 通知の処理はこの 1 か所の状態と、通知を受けたときに写した値（ExternalNotice）を照合して決める。
 * - generation（通知の世代）：このタブに関わる外部変更の通知を受けるたびに（受けた時点で）1 増える。読み込み直しは
 *   始めたときの値を覚え、反映の直前に変わっていれば、その応答を捨てる（後から届いた通知の処理に任せる）。
 * - retarget（付け替えの世代）：別名で保存がタブを付け替えるたび・アプリでの移動（E8）で付け替えるたびに 1 増える。
 *   通知は受けたときの値を持ち、違えば当てはめない（a.md → b.md → a.md と別名で保存して元のパスに戻っても、
 *   前の a.md についての通知を新しい a.md に当てはめない）。E8 の移動は同じファイルが移るだけなので、処理を待っている
 *   通知を明示的に移動後のパス・新しい世代に引き継ぐ（handleRetargeted）。
 * - gone（消失の状態）：タブのパスのファイルが無くなった（外部で削除・移動された、または保存で消失を見つけた。O3）と
 *   分かっている。帯を閉じても残る。外すのは、ファイルがあると確かめられたとき（読み込み直せた・保存できた・
 *   再出現を読んで確かめた）、アプリで付け替えたとき・別名で保存したときだけ。再出現の通知を受けただけでは外さない
 *   （読み込み直しが後の通知で無効になっても、消失の解消を後の通知の処理に引き継ぐ。フォルダの移動先に目的のノートが
 *   無い場合も外さない）。
 * - away（離れた）：タブのノートが、外部の名前変更でタブのパスから離れた。消失中（gone）にだけ意味を持つ。帯を閉じても
 *   残る。離れた後に元のフォルダの名前が変わっても、タブのノートが移ったのではないので、移動元として扱わない（WX8）。
 * - movedTo（移動先）：離れたノートの、分かっている最後のパス。移動先の名前がもう一度変わったら、帯と一緒に替える。
 * - targetLost（移動先が無くなった）：移動先の項目が無くなったと分かった。その後に同じ名前で作られた項目は別のノートかも
 *   しれないので、その名前変更に帯を合わせない。
 * - removed（削除の通知）：タブのパスのノートが無くなったことを、外部の removed で知った。消失中（gone）にだけ意味を持つ。
 *   元のフォルダの名前が変わっても、ノートは一緒に移っていない。タブのパスにノートが現れた通知を受けたら、読む前に外す
 *   （読む前にフォルダの名前が変わると、現れたノートが一緒に移るため。WX10）。
 * - queue：外部変更の処理をタブごとに受けた順に 1 つずつ行う（削除の処理が保存の終わりを待つ間に、作成の処理が
 *   先に走らないように）。
 * - pending：受けたがまだ処理を終えていない通知（O3）。アプリでの移動（E8）でタブを付け替えたら、
 *   通知の対象のパスも付け替える（同じファイルが移っただけなので、通知は移動後のタブに当てはまる）。
 */
interface ExternalState {
  generation: number;
  retarget: number;
  gone: boolean;
  away: boolean;
  movedTo: VaultPath | null;
  targetLost: boolean;
  removed: boolean;
  queue: Promise<void>;
  pending: Set<ExternalNotice>;
}

/**
 * 処理を待っている 1 つの外部変更の通知（O3）。
 * - session：通知を受けたときの Vault の番号。
 * - path：通知を受けたときのタブのパス（通知が対象とするファイル）。アプリでの移動（E8）でだけ付け替える。
 * - generation：通知を受けたときの ExternalState.generation（この通知より後に届いた通知があるかを確かめる）。
 * - retarget：通知を受けたときの ExternalState.retarget。E8 の移動で引き継ぐときだけ書き換える。
 * 処理は、保存の終わりを待った後と、読み込み直した内容を採る直前に、今の Vault の番号・タブのパス・付け替えの世代と
 * 照合し、違えば何もしない（別名で保存で付け替えた後のタブに、元のパスの削除・変更を当てはめない）。
 */
interface ExternalNotice {
  readonly session: number | null;
  path: VaultPath;
  readonly generation: number;
  retarget: number;
}

/**
 * 通知を受けて 1 回だけ読んだ応答を照合した結果（試し直しはしない。#checkRead）。
 * - ok：照合を通った内容。edited は読む間に編集の版が変わった（採用せず帯にする）。
 * - absent：無い（notFound、またはノートでない：wrongKind）。
 * - unreadable：読めない（知らせて帯を出す）。
 * - moved：E8 の移動で通知が移動後に引き継がれた（移動後のパスで読み直す）。
 * - stale：通知が古くなった・タブが閉じた・保存が始まった／済んだ（黙ってやめる）。
 */
type NoticeRead =
  | { readonly kind: "ok"; readonly content: NoteContent; readonly edited: boolean }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly error: unknown }
  | { readonly kind: "moved" }
  | { readonly kind: "stale" };

/** 通知を受けて読み始めるときに固定する値（#fixRead・#checkRead）。 */
interface FixedRead {
  readonly path: VaultPath;
  readonly retarget: number;
  readonly generation: number;
  readonly session: number | null;
  readonly fingerprint: Fingerprint;
  readonly editVersion: number;
}

/** IPC のエラーの種類（ラッパーの IpcCallError と、IpcError の形の値の両方を受け付ける）。 */
function errorKind(e: unknown): string {
  return e instanceof IpcCallError ? e.detail.kind : toIpcError(e).kind;
}

export class SaveManager {
  readonly #d: SaveManagerDeps;
  readonly #entries = new Map<DocId, Entry>();
  readonly #external = new Map<DocId, ExternalState>();
  readonly #autoDelay: number;
  readonly #retryDelay: number;
  #shown: DocId | null = null;

  constructor(deps: SaveManagerDeps) {
    this.#d = deps;
    this.#autoDelay = deps.autoSaveDelayMs ?? AUTO_SAVE_DELAY_MS;
    this.#retryDelay = deps.retryDelayMs ?? RETRY_DELAY_MS;
    this.#shown = deps.editor.shownDocId;
  }

  /** エディタの通知を受け始める。戻り値を呼ぶとやめる。 */
  attach(): () => void {
    return this.#d.editor.subscribe((e) => this.handleEditorEvent(e));
  }

  // ───────────── エディタの通知 ─────────────

  handleEditorEvent(event: EditorEvent): void {
    switch (event.type) {
      case "change":
        this.#onChange(event.docId, event.origin, event.changes);
        break;
      case "composition":
        this.#onComposition(event.docId, event.composing);
        break;
      case "shown": {
        const prev = this.#shown;
        this.#shown = event.docId;
        this.#prune();
        // タブの切り替え：裏に回ったノートをすぐ保存する（設計書 8.2）
        if (prev !== null && prev !== event.docId) void this.#request(prev, "switch");
        break;
      }
      default:
        break;
    }
  }

  #onChange(docId: DocId, origin: ChangeOrigin, changes: ChangeSet): void {
    const doc = this.#d.documents.get(docId);
    if (!doc) return;
    if (origin === "reload") {
      // replaceDocument による差し替え（読み込み直し）。原文は読み込み直した内容から作る（契約 2.3 の表）
      this.#resetEntry(docId, doc);
      return;
    }
    const entry = this.#entry(docId);
    if (!entry) return;
    entry.baseline.compose(changes);
    this.#d.documents.markEdited(docId);
    entry.discardedVersion = null;
    this.#scheduleAuto(docId, entry);
  }

  #onComposition(docId: DocId, composing: boolean): void {
    const entry = this.#entries.get(docId);
    if (!entry) return;
    if (composing) {
      // 変換中は保存を延期する（E-04）。待っている通常の保存も、世代が変わったことで延期される
      entry.imeGeneration += 1;
      this.#clearAuto(entry);
      return;
    }
    // 変換を抜けたら待ち時間を数え直す
    const doc = this.#d.documents.get(docId);
    if (doc && hasUnsavedChanges(doc)) this.#scheduleAuto(docId, entry);
  }

  // ───────────── 保存の時機 ─────────────

  #scheduleAuto(docId: DocId, entry: Entry): void {
    this.#clearAuto(entry);
    if (this.#d.editor.isComposing(docId)) return; // 変換を抜けたときに数え直す
    entry.autoTimer = setTimeout(() => {
      entry.autoTimer = null;
      void this.#request(docId, "auto");
    }, this.#autoDelay);
  }

  #clearAuto(entry: Entry): void {
    if (entry.autoTimer !== null) clearTimeout(entry.autoTimer);
    entry.autoTimer = null;
  }

  #clearRetry(entry: Entry): void {
    if (entry.retryTimer !== null) clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }

  /** 保存を要求する。実行中の保存があれば、その後で最新の内容をもう一度保存する。 */
  #request(docId: DocId, trigger: Trigger): Promise<void> {
    const doc = this.#d.documents.get(docId);
    const entry = doc ? this.#entry(docId) : null;
    if (!doc || !entry) {
      this.#prune();
      return Promise.resolve();
    }
    if (doc.readOnly || isDiscarded(entry, doc)) return Promise.resolve();
    if (trigger !== "flush" && trigger !== "manual" && entry.paused > 0) return Promise.resolve();
    if (trigger !== "flush" && this.#d.editor.isComposing(docId)) {
      // 変換中は延期する（変換を抜けたら 2 秒を数え直す）
      this.#clearAuto(entry);
      return Promise.resolve();
    }
    this.#clearAuto(entry);
    this.#enqueue(entry, trigger === "flush");
    return this.#pump(docId, entry);
  }

  /** 保存の要求を溜める（実行中の要求とまとめる）。 */
  #enqueue(entry: Entry, force: boolean): void {
    entry.requested = {
      force: force || (entry.requested?.force ?? false),
      imeGeneration: entry.imeGeneration,
    };
  }

  #pump(docId: DocId, entry: Entry): Promise<void> {
    if (entry.running) return entry.running;
    const run = (async () => {
      try {
        for (let req = entry.requested; req !== null; req = entry.requested) {
          entry.requested = null;
          await this.#saveOnce(docId, entry, req);
        }
      } finally {
        entry.running = null;
      }
    })();
    entry.running = run;
    return run;
  }

  /** 1 回保存する（保存できる状態になるまで待つ）。 */
  async #saveOnce(docId: DocId, entry: Entry, req: PendingRequest): Promise<void> {
    const { documents } = this.#d;
    let doc: DocState | null;
    let ticket;
    for (;;) {
      doc = documents.get(docId);
      if (!doc || this.#entries.get(docId) !== entry || isDiscarded(entry, doc) || doc.readOnly) return;
      const blocked = doc.phase === "conflict" || doc.phase === "missing";
      if (entry.override === null && (blocked || !hasUnsavedChanges(doc))) return;
      // 待つ間に IME の変換があれば、通常の保存は延期する（E-04）。
      // - 今も変換中：変換を抜けたときに 2 秒を数え直す
      // - 変換は終わった：変換を抜けたときに予約した 2 秒の待ち（無ければ今から 2 秒）に任せる
      // 終了・未保存の確認の保存（force）と、競合の解決の保存（override）は変換中でも保存する
      if (!req.force && entry.override === null) {
        if (this.#d.editor.isComposing(docId)) {
          this.#clearAuto(entry);
          return;
        }
        if (entry.imeGeneration !== req.imeGeneration) {
          if (entry.autoTimer === null) this.#scheduleAuto(docId, entry);
          return;
        }
      }
      ticket = documents.beginSave(docId);
      if (ticket) break;
      // 保存中（別名で保存を含む）・一時停止中（移動中）：終わるのを待って、やり直す
      await documents.waitUntilSavable(docId);
    }
    const override = entry.override;
    entry.override = null;
    this.#clearRetry(entry);
    // ストアの値は反応する状態（Proxy）なので、IPC には複製を渡す（複製・直列化できない送り先があるため）
    const expected =
      override === null ? plainFingerprint(doc.fingerprint) : override.kind === "disk" ? override.fingerprint : null;
    const path = doc.path;
    const session = this.#d.vaultSession();
    // 保存を始めた時点の外部変更の世代（保存の間に届いた削除の通知を、保存の成功で打ち消さないため。O1）
    const externalGeneration = this.#externalState(docId).generation;

    let prepared;
    try {
      prepared = entry.baseline.begin(ticket.id, this.#d.editor.getText(docId) ?? "");
    } catch (e) {
      const message = e instanceof PrepareError ? e.message : describeError(e);
      if (documents.failSave(ticket, `保存する内容を作れませんでした（${message}）`)) {
        this.#d.notify("error", `「${tabTitle(path)}」を保存できませんでした。内容はエディタに残っています（${message}）`);
      }
      return;
    }

    let outcome: SaveOutcome;
    try {
      outcome = await this.#d.saveNote({ path, text: prepared.saved.body, bom: prepared.saved.bom, expected });
    } catch (e) {
      const message = describeError(e);
      if (documents.failSave(ticket, message)) {
        entry.baseline.fail(ticket.id);
        this.#onFailed(docId, entry, path, message);
      } else {
        entry.baseline.discard(ticket.id);
      }
      return;
    }

    switch (outcome.status) {
      case "saved":
      case "savedWithConflictCopy": {
        // 書き込みは済んだので、タブの受付票の成否（応答を待つ間に閉じた・読み込み直した）によらず索引のキャッシュを捨てる。
        // 古い Vault の応答かどうかは、保存を始めたときの番号で受け手（E1）が照合する
        this.#d.onSaved?.(path, session, { fingerprint: outcome.fingerprint, created: outcome.created });
        if (!documents.finishSave(ticket, outcome.fingerprint)) {
          entry.baseline.discard(ticket.id);
          return;
        }
        entry.baseline.succeed(ticket.id);
        this.#d.notices.clear(docId);
        // 保存できた＝そのパスにファイルがある（作り直し・上書きを含む）。保存の間に外部変更の通知が届いていれば、
        // そちらの方が新しいので、その処理に任せる
        const ext = this.#externalState(docId);
        ext.away = false; // 作り直したファイルは、この後のフォルダの名前変更で一緒に移る
        ext.removed = false;
        if (ext.generation === externalGeneration) ext.gone = false;
        entry.conflictDisk = null;
        if (entry.failNotified) {
          entry.failNotified = false;
          this.#d.notify("info", `「${tabTitle(path)}」を保存しました`);
        }
        if (outcome.status === "savedWithConflictCopy") {
          this.#d.notify(
            "warning",
            `「${tabTitle(path)}」を保存する直前に外部で書き換えられました。外部の内容は別のファイルに残しました`,
            { details: [outcome.conflictCopy] },
          );
        }
        // 保存中に入力があれば未保存のまま。待っている自動保存が無ければ、すぐもう一度保存する（設計書 8.2）
        const now = documents.get(docId);
        if (
          now &&
          hasUnsavedChanges(now) &&
          entry.requested === null &&
          entry.autoTimer === null &&
          !this.#d.editor.isComposing(docId)
        ) {
          this.#enqueue(entry, false);
        }
        return;
      }
      case "conflict":
      case "missing": {
        if (!documents.markBlocked(ticket, outcome.status)) {
          entry.baseline.discard(ticket.id);
          return;
        }
        entry.baseline.fail(ticket.id);
        entry.conflictDisk = outcome.status === "conflict" ? outcome.disk : null;
        if (outcome.status === "missing") {
          // 保存が確かめた消失を、パスの消失の状態にも入れる（先に removed が届いていなくても、後から届く
          // created・modified・renamed の移動先を「再び現れた」として扱うため。O3）
          const ext = this.#externalState(docId);
          if (!ext.gone) ext.away = ext.removed = false; // どこへ移ったかは、まだ分からない
          ext.gone = true;
          if (this.#d.notices.get(docId) === null) this.#d.notices.set(docId, "removed");
        }
        // 選択は保存の実行とは別に尋ねる（答えを待つ間も、この保存の要求の処理を止めないため）。
        // 未保存の確認の中（paused）では、確認の側が尋ねる
        if (entry.paused === 0) void Promise.resolve().then(() => this.resolveBlocked(docId));
        return;
      }
    }
  }

  #onFailed(docId: DocId, entry: Entry, path: VaultPath, message: string): void {
    if (!entry.failNotified) {
      entry.failNotified = true;
      this.#d.notify(
        "error",
        `「${tabTitle(path)}」を保存できませんでした。内容はエディタに残っています。${this.#retryDelay / 1000} 秒後にもう一度試します（${message}）`,
      );
    }
    this.#scheduleRetry(docId, entry);
  }

  /** 5 秒後の自動の再試行を予約する（設計書 8.2）。 */
  #scheduleRetry(docId: DocId, entry: Entry): void {
    this.#clearRetry(entry);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      const doc = this.#d.documents.get(docId);
      if (doc?.phase === "failed") void this.#request(docId, "retry");
    }, this.#retryDelay);
  }

  // ───────────── 外から呼ぶ操作 ─────────────

  /** Ctrl+S：前面のノートを保存する（競合・消失なら選択を尋ねる）。 */
  async saveFront(): Promise<void> {
    const docId = this.#d.frontDocId();
    if (docId === null) return;
    await this.save(docId);
  }

  /** ノートを今すぐ保存する（Ctrl+S・手動の再試行）。競合・消失なら選択を尋ねる。 */
  async save(docId: DocId): Promise<void> {
    const doc = this.#d.documents.get(docId);
    if (!doc) return;
    if (doc.readOnly) {
      this.#d.notify("info", "読み取り専用のノートは保存できません", { timeoutMs: 2000 });
      return;
    }
    if (doc.phase === "conflict" || doc.phase === "missing") {
      await this.resolveBlocked(docId);
      return;
    }
    await this.#request(docId, "manual");
  }

  /** 保存失敗の手動の再試行（設計書 8.2）。 */
  retry(docId: DocId): Promise<void> {
    return this.save(docId);
  }

  /**
   * 最新の版の保存が終わるまで待つ（終了・未保存の確認の「保存」）。IME 変換中でも保存する。
   * 保存中に入力があれば、それも保存する。失敗・競合・消失で止まったらそこで終わる。
   */
  async flush(docId: DocId): Promise<void> {
    for (;;) {
      const doc = this.#d.documents.get(docId);
      if (!doc || doc.readOnly || !hasUnsavedChanges(doc)) return;
      if (doc.phase === "conflict" || doc.phase === "missing") return;
      const entry = this.#entry(docId);
      if (!entry || isDiscarded(entry, doc)) return;
      const wasFailed = doc.phase === "failed";
      await this.#request(docId, "flush");
      const now = this.#d.documents.get(docId);
      if (!now || now.phase !== "idle" || wasFailed) return;
    }
  }

  /** すべてのノートの保存が終わるまで待つ。 */
  async flushAll(): Promise<void> {
    await Promise.all(this.#d.documents.all().map((d) => this.flush(d.docId)));
  }

  /**
   * 競合・消失の選択を尋ね、選ばれた操作を行う（同じノートについて同時に 1 つだけ尋ねる）。
   * withinLeave：未保存の確認の中から呼んだ（「破棄」ではタブを閉じず、呼び出し側に任せる）。
   */
  resolveBlocked(docId: DocId, withinLeave = false): Promise<BlockedResolution> {
    const entry = this.#entries.get(docId);
    if (!entry) return Promise.resolve("unresolved");
    if (entry.prompt) return entry.prompt;
    const p = this.#askBlocked(docId, entry, withinLeave).finally(() => {
      entry.prompt = null;
    });
    entry.prompt = p;
    return p;
  }

  async #askBlocked(docId: DocId, entry: Entry, withinLeave: boolean): Promise<BlockedResolution> {
    for (;;) {
      const doc = this.#d.documents.get(docId);
      if (!doc) return "unresolved";
      // 尋ねた時点の版。破棄（読み込む・破棄）はこの版についてだけ有効にする
      const shownVersion = doc.editVersion;
      if (doc.phase === "conflict") {
        let disk: string | null;
        try {
          disk = (await this.#d.readNote(doc.path)).text;
        } catch {
          disk = null;
        }
        const choice = await this.#d.ui.askConflict({
          docId,
          path: doc.path,
          mine: this.#d.editor.getText(docId) ?? "",
          disk,
        });
        if (this.#d.documents.get(docId)?.phase !== "conflict") return "unresolved";
        switch (choice) {
          case "overwrite":
            await this.#overwrite(docId, entry);
            break;
          case "reload": {
            const r = await this.reloadFromDisk(docId, { discardVersion: shownVersion });
            if (r === "edited") {
              this.#d.notify("info", "選んだ後に入力があったため、外部の内容を読み込みませんでした。もう一度選んでください", {
                timeoutMs: 4000,
              });
              continue;
            }
            break;
          }
          case "save-as":
            await this.saveAs(docId, { initial: suggestCopyPath(doc.path, "自分の版") });
            break;
          case "later":
            return "unresolved";
        }
      } else if (doc.phase === "missing") {
        // 処理を待っている外部変更の通知があれば、先に済ませてから尋ねる（保存の間に届いた作成などで、もう消失でない
        // かもしれない。取り下げる前の問いを出さないため。O3）
        const ext = this.#external.get(docId);
        if (ext && ext.pending.size > 0) {
          await ext.queue;
          continue;
        }
        const notice = this.#d.notices.get(docId);
        // 表示している間に帯の移動先が変わったら、#setNotice が差し替える
        const choice = await this.#d.ui.askMissing({
          docId,
          path: doc.path,
          movedTo: notice?.kind === "renamed" ? notice.to : null,
          withinLeave,
        });
        const now = this.#d.documents.get(docId);
        if (now?.phase !== "missing") return "unresolved";
        switch (choice) {
          case "recreate":
            entry.override = { kind: "create" };
            this.#enqueue(entry, false);
            await this.#pump(docId, entry);
            break;
          case "save-elsewhere":
            await this.saveAs(docId, { initial: doc.path });
            break;
          case "discard":
            // 尋ねている間に入力があれば、その入力は破棄の対象にしない（尋ね直す）
            if (now.editVersion !== shownVersion) continue;
            entry.discardedVersion = shownVersion;
            this.#clearAuto(entry);
            this.#clearRetry(entry);
            if (!withinLeave) this.#d.closeTab(docId);
            return "discard";
          case "later":
            return "unresolved";
        }
      } else {
        return "unresolved";
      }
      const now = this.#d.documents.get(docId);
      return now && (now.phase === "conflict" || now.phase === "missing") ? "unresolved" : "resolved";
    }
  }

  /** 自分の内容で上書きする（競合のときのディスクの指紋を expected にする）。 */
  async #overwrite(docId: DocId, entry: Entry): Promise<void> {
    let disk = entry.conflictDisk;
    if (disk === null) {
      const doc = this.#d.documents.get(docId);
      if (!doc) return;
      try {
        disk = (await this.#d.readNote(doc.path)).fingerprint;
      } catch (e) {
        this.#d.notify("error", `ディスクの内容を確かめられませんでした：${describeError(e)}`);
        return;
      }
    }
    entry.override = { kind: "disk", fingerprint: disk };
    this.#enqueue(entry, false);
    await this.#pump(docId, entry);
  }

  /**
   * ディスクの内容を読み込み直す（競合の「外部の内容を読み込む」、帯の「今すぐ確かめる」）。外部変更の通知による自動の
   * 読み込みは #onExternalPresent が行う（読んだ内容をそのまま採用する）。
   * - discardVersion：利用者が破棄を了承した版。読み込んだ内容を採用する前に版が変わっていれば（了承の後に入力・
   *   API の編集があれば）採用せず edited を返す（了承していない入力を消さないため）。
   * 読み込み直したら reloaded。閉じた・読めなければ failed（読めなければ知らせる）。保存中・アプリでの移動（E8）の間は
   * 読み始めず、終わってから今のパスで読む。読む間に、このタブの外部変更の通知が届いた（世代が変わった）・保存が済んだ
   * （指紋が変わった）・移動した・保存が始まったときは、読んだ応答を採らずに読み直す（O1）。
   */
  async reloadFromDisk(
    docId: DocId,
    options: { readonly discardVersion?: number } = {},
  ): Promise<"reloaded" | "edited" | "failed"> {
    const { documents } = this.#d;
    const changedSinceConsent = (d: DocState): boolean =>
      options.discardVersion !== undefined && d.editVersion !== options.discardVersion;
    for (;;) {
      // 保存中は読み込み直さない（契約 2.3「保存と読み込み直しの交錯」の 1）
      await documents.waitUntilNotSaving(docId);
      const doc = documents.get(docId);
      if (!doc) return "failed";
      // アプリでの移動（E8）の間は読まない（移動元のパスはもう無いかもしれない）。終わってから今のパスで読む
      if (this.#d.tabs.isRelocating(doc.path)) {
        await this.#d.tabs.waitUntilNotRelocating(doc.path);
        continue;
      }
      if (changedSinceConsent(doc)) return "edited";
      const path = doc.path;
      // 読み始めた時点の世代・指紋（反映の直前に照合する）
      const generation = this.#externalState(docId).generation;
      const retarget = this.#externalState(docId).retarget;
      const fingerprint = plainFingerprint(doc.fingerprint);
      let loaded: NoteContent | null = null;
      let error: unknown = null;
      try {
        loaded = await this.#d.readNote(path);
      } catch (e) {
        error = e;
      }
      const now = documents.get(docId);
      if (!now) return "failed"; // 閉じた
      // 読む間に移動した・移動中・付け替えた・外部変更の通知が届いた・保存が始まった／済んだ：この応答は古い（失敗を含む）
      const stale =
        !sameVaultPath(now.path, path) ||
        this.#d.tabs.isRelocating(now.path) ||
        this.#externalState(docId).retarget !== retarget ||
        this.#externalState(docId).generation !== generation ||
        !sameFingerprint(now.fingerprint, fingerprint) ||
        now.phase === "saving";
      if (stale) continue;
      if (loaded === null) {
        this.#d.notify("error", `「${tabTitle(path)}」を読み込み直せませんでした：${describeError(error)}`);
        return "failed";
      }
      if (changedSinceConsent(now)) return "edited";
      this.#applyReloaded(docId, loaded);
      return "reloaded";
    }
  }

  /**
   * 別名で保存する（契約 2.5）。保存先を尋ね、新しいパスに書き込んでタブを付け替える。保存できたら true。
   */
  async saveAs(docId: DocId, options: { initial?: VaultPath } = {}): Promise<boolean> {
    const doc = this.#d.documents.get(docId);
    if (!doc) return false;
    if (doc.readOnly) {
      this.#d.notify("info", "読み取り専用のノートは別名で保存できません", { timeoutMs: 2000 });
      return false;
    }
    const answer = await this.#d.ui.askPath({
      title: "別名で保存",
      message: "保存先を保管フォルダからの相対パスで入力してください。例：フォルダ/ノート.md",
      initial: options.initial ?? suggestCopyPath(doc.path, "コピー"),
      source: doc.path,
    });
    if (answer === null) return false;
    const newPath = (this.#d.normalizeSavePath ?? normalizeNotePath)(answer);
    if (newPath === null) {
      this.#d.notify("warning", "保存先のパスが正しくありません");
      return false;
    }
    let adopted = false;
    try {
      adopted = await this.#saveAsTo(docId, newPath);
      return adopted;
    } finally {
      this.#d.onSaveAsTarget?.(newPath, adopted);
    }
  }

  /** 別名で保存の、保存先が決まった後の部分（保存して付け替える。付け替えたら true） */
  async #saveAsTo(docId: DocId, newPath: VaultPath): Promise<boolean> {
    const r = await beginSaveAs(this.#relocateContext(), docId, newPath);
    if (!r.ok) {
      const message = saveAsRefusal(r.reason, newPath);
      if (message) this.#d.notify("warning", message);
      return false;
    }
    const handle = r.handle;
    const session = this.#d.vaultSession();
    const entry = this.#entry(docId);
    if (!entry) {
      handle.abort("ノートが閉じられました");
      return false;
    }
    this.#clearAuto(entry);
    this.#clearRetry(entry);
    let prepared;
    try {
      prepared = entry.baseline.begin(handle.ticket.id, this.#d.editor.getText(docId) ?? "");
    } catch (e) {
      const message = e instanceof PrepareError ? e.message : describeError(e);
      handle.abort(`保存する内容を作れませんでした（${message}）`);
      this.#d.notify("error", `別名で保存できませんでした（${message}）`);
      return false;
    }
    let outcome: SaveOutcome;
    try {
      outcome = await this.#d.saveNote({
        path: newPath,
        text: prepared.saved.body,
        bom: prepared.saved.bom,
        expected: null,
      });
    } catch (e) {
      const message = describeError(e);
      if (handle.abort(message)) entry.baseline.fail(handle.ticket.id);
      else entry.baseline.discard(handle.ticket.id);
      this.#d.notify("error", `別名で保存できませんでした：${message}`);
      return false;
    }
    if (outcome.status === "saved" || outcome.status === "savedWithConflictCopy") {
      // 新しいファイルはできたので、付け替えの成否によらず索引のキャッシュを捨てる（番号の照合は受け手の E1）
      this.#d.onSaved?.(newPath, session, { fingerprint: outcome.fingerprint, created: outcome.created });
      const c = handle.commit(outcome.fingerprint);
      if (c.ok) {
        entry.baseline.succeed(handle.ticket.id);
        entry.conflictDisk = null;
        entry.failNotified = false;
        // 新しいパスには今書いたファイルがある。元のパスについての消失・待たされている上書き／作り直しの指定は、
        // 新しいパスには当てはまらない（元のパスの通知も、受けたときのパスとの照合で捨てる。O3）
        entry.override = null;
        const ext = this.#externalState(docId);
        ext.gone = false;
        // 付け替えの世代を進める：元のパスについて処理を待っている通知は、これ以降どれも当てはまらない
        // （同じパスに戻ってきても）
        ext.retarget += 1;
        this.#d.notices.clear(docId);
        this.#d.notify("info", `「${newPath}」に保存しました`);
        const now = this.#d.documents.get(docId);
        if (now && hasUnsavedChanges(now)) this.#scheduleAuto(docId, entry);
        return true;
      }
      // ファイルはできたが付け替えられなかった（閉じた・読み込み直した・Vault の切り替え）
      entry.baseline.fail(handle.ticket.id);
      this.#d.notify("warning", "別名で保存したファイルはできましたが、タブを付け替えられませんでした", {
        details: [c.createdFile],
      });
      return false;
    }
    // expected が null なので conflict は「同じ名前のファイルが既にある」
    const message =
      outcome.status === "conflict" ? `「${newPath}」は既にあります。別の名前を選んでください` : `「${newPath}」に保存できませんでした`;
    if (handle.abort(message)) entry.baseline.fail(handle.ticket.id);
    else entry.baseline.discard(handle.ticket.id);
    this.#d.notify("warning", message);
    return false;
  }

  // ───────────── アプリでの名前変更・移動（E8） ─────────────

  /**
   * アプリでの名前変更・移動で、このノートのタブを付け替えた（E8 の moveEntry が、確定の直後に呼ぶ）。
   * パスと保存の基準（指紋）は共有ストアが付け替え済み。ここでは、競合で受け取ったディスクの指紋
   * （「自分の内容で上書き」の expected）を、移動後の指紋に引き継ぐ。移動で更新日時などが変わると、
   * 移動前の指紋のままでは上書きがもう一度競合になるため。
   * 引き継ぐのは、覚えている指紋が移動直前のディスクの指紋と同じときだけ（fingerprintAfterMove と同じ規則。
   * 競合の後にさらに外部で変更されていたら引き継がず、上書きは競合になって尋ね直す）。
   *
   * タブの基準が移動の後のディスクの指紋と違えば、移動の前か途中に外部が書き換えている。監視が移動後のパスで送る
   * modified は、付け替えより先に届くと捨てられる（そのパスのタブがまだ無い）。そこで、ここでも移動後のパスを確かめる。
   */
  handleRetargeted(docId: DocId, moved: MovedNote): void {
    // アプリで付け替えた先には、ファイルがある
    const ext = this.#externalState(docId);
    ext.gone = false;
    const previous = ext.retarget;
    ext.retarget += 1;
    // 処理を待っている通知のうち、移動元についてのもの（直前の付け替えの世代のもの）は、移動したファイルについてのもの。移動後のパスと新しい
    // 付け替えの世代に明示的に引き継ぐ（O3。それ以外の通知は世代が違うので当てはまらない）
    for (const n of ext.pending) {
      if (n.retarget === previous && sameVaultPath(n.path, moved.from)) {
        n.path = moved.to;
        n.retarget = ext.retarget;
      }
    }
    this.#checkAfterMove(docId, moved);
    const entry = this.#entries.get(docId);
    if (!entry) return;
    if (entry.conflictDisk !== null) entry.conflictDisk = fingerprintAfterMove(entry.conflictDisk, moved);
    if (entry.override?.kind === "disk") {
      // 「上書き」を選んだ保存が、移動の間、待たされている
      entry.override = { kind: "disk", fingerprint: fingerprintAfterMove(entry.override.fingerprint, moved) };
    }
  }

  /**
   * 移動の前か途中に外部が書き換えていれば、移動後のパスを、外部の変更の通知を受けたときと同じ処理で確かめる。
   * 移動の途中の書き換えでは、moved.after の更新日時が空になる。保存中・競合中などは、その流れが外部の変更を扱う。
   */
  #checkAfterMove(docId: DocId, moved: MovedNote): void {
    const doc = this.#d.documents.get(docId);
    if (!doc || doc.phase !== "idle") return;
    if (moved.after.modified !== "" && sameFingerprint(doc.fingerprint, moved.after)) return;
    this.#queueExternal(docId, this.#d.vaultSession(), doc.path, (n) => this.#onExternalPresent(docId, n, null));
  }

  // ───────────── 外部変更（vault-changed） ─────────────

  /**
   * vault-changed を受けた（外部の変更だけを扱う。設計書 8.4）。
   * 開いている Vault の番号と違うイベント（切り替え前の Vault の遅れたイベントなど）は無視する（契約 ipc.md 6 章）。
   */
  handleVaultChanged(payload: VaultChangedPayload): void {
    const session = payload.session;
    if (session !== this.#d.vaultSession()) return;
    for (const change of payload.changes) {
      // 帯の移動先の項目が無くなった（アプリの操作で無くなったときは、帯を替えずに追うのをやめる）
      if (change.type === "removed") this.#loseMovedTarget(session, change.path, change.origin === "external");
      else if (change.type === "renamed" && change.origin !== "external") this.#loseMovedTarget(session, change.from, false);
      if (change.origin !== "external") continue;
      switch (change.type) {
        case "modified": {
          const tab = this.#d.tabs.findByPath(change.path);
          if (tab && this.#d.documents.get(tab.docId)) {
            const docId = tab.docId;
            this.#queueNoteAppeared(docId);
            this.#queueExternal(docId, session, tab.path, (n) => this.#onExternalPresent(docId, n, change.fingerprint));
          }
          break;
        }
        case "removed":
          for (const tab of this.#d.tabs.findUnder(change.path)) {
            const docId = tab.docId;
            this.#queueExternal(docId, session, tab.path, (n) => this.#onExternalGone(docId, n, "removed", null));
          }
          break;
        case "renamed": {
          const from = this.#d.tabs.findUnder(change.from);
          // もう離れたノートのタブは、ここで移動先だけを追う（#onExternalGone は何もしない）
          this.#followMovedNotices(session, change.from, change.to);
          for (const tab of from) {
            const docId = tab.docId;
            const to = change.to + tab.path.slice(change.from.length);
            // 退避つきの保存（元のファイルを退けて、同じ名前で新しい内容を置く）の途中で通知が分かれると、退けた名前変更だけが
            // 先に届き、置いたノートはフォルダの名前変更と同じ通知の created で届く。タブのノートは置いた方である（WX8）
            const replaced = payload.changes.some(
              (c) => c.type === "created" && c.origin === "external" && c.kind === "note" && sameVaultPath(c.path, to),
            );
            this.#queueExternal(docId, session, tab.path, (n) => this.#onExternalGone(docId, n, "renamed", to, replaced));
          }
          this.#restoreMovedTarget(session, change.to, change.kind);
          // 移動先（配下を含む）にファイルが現れた（消失中のタブなら「再び現れた」。O3）。
          // 大文字・小文字だけの名前変更で移動元と重なるタブは、移動元としてだけ扱う（これまでどおり）
          for (const tab of this.#d.tabs.findUnder(change.to)) {
            if (from.some((t) => t.docId === tab.docId)) continue;
            const docId = tab.docId;
            if (change.kind === "note") this.#queueNoteAppeared(docId);
            this.#queueExternal(docId, session, tab.path, (n) => this.#onExternalPresent(docId, n, null));
          }
          break;
        }
        case "created": {
          // 外部で無くなったノートと同じパスに、ファイルが作り直された（別の PC での保存が OneDrive の同期で
          // 「消えて、作られた」として届いた場合など。O1）。帯を閉じた後でも扱う（帯ではなく gone・段階で判断する）
          this.#restoreMovedTarget(session, change.path, change.kind);
          const tab = this.#d.tabs.findByPath(change.path);
          if (tab && this.#d.documents.get(tab.docId)) {
            const docId = tab.docId;
            if (change.kind === "note") this.#queueNoteAppeared(docId);
            this.#queueExternal(docId, session, tab.path, (n) => this.#onExternalPresent(docId, n, null));
          }
          break;
        }
      }
    }
  }

  /**
   * タブのパスにノートが現れた通知を受けた。読んで確かめる前に、削除の通知の印を外す。タブの処理の列に入れるのは、
   * 先に届いた削除の処理の後に外すためである（WX10）。
   */
  #queueNoteAppeared(docId: DocId): void {
    const s = this.#externalState(docId);
    s.queue = s.queue.then(() => {
      s.removed = false;
    });
  }

  /** タブの外部変更の状態（無ければ作る）。 */
  #externalState(docId: DocId): ExternalState {
    let s = this.#external.get(docId);
    if (!s) {
      s = {
        generation: 0,
        retarget: 0,
        gone: false,
        away: false,
        movedTo: null,
        targetLost: false,
        removed: false,
        queue: Promise.resolve(),
        pending: new Set(),
      };
      this.#external.set(docId, s);
    }
    return s;
  }

  /**
   * 外部変更の処理を、タブごとに受けた順に行う。世代は受けた時点で進める（進行中の読み込み直しの応答を古くする）。
   * 通知には受けたときの Vault の番号とタブのパスを持たせる（処理の側が照合する。O3）。
   */
  #queueExternal(
    docId: DocId,
    session: number | null,
    path: VaultPath,
    task: (n: ExternalNotice) => Promise<unknown>,
  ): void {
    const s = this.#externalState(docId);
    s.generation += 1;
    const notice: ExternalNotice = { session, path, generation: s.generation, retarget: s.retarget };
    s.pending.add(notice);
    s.queue = s.queue
      .then(() => task(notice))
      .then(
        () => undefined,
        (e: unknown) => {
          this.#d.notify("error", `外部の変更を反映できませんでした：${describeError(e)}`);
        },
      )
      .finally(() => {
        s.pending.delete(notice);
      });
  }

  /**
   * 移動先を示す帯が出ているタブの移動先（配下を含む）の名前が、もう一度変わったら、帯の移動先を新しい名前にする。
   * タブのパスは元の名前のままなので、2 つ目の renamed の旧名からはタブを見つけられないか（移動先が変わった）、
   * 見つかっても移動先が違う（ノートの名前の後に、元のフォルダの名前が変わった。WX8）からである。
   * - 帯が閉じられているか、ファイルが再び現れているか、移動先の項目が無くなっていれば何もしない。
   *   移動先がタブのパスに戻るときは、離れた印（away）だけを外し、帯は再出現の処理に任せる。
   */
  #followMovedNotices(session: number, from: VaultPath, to: VaultPath): void {
    this.#queueMovedNotices(session, (docId, s, movedTo) => {
      if (s.targetLost || !isUnderVaultPath(movedTo, from)) return;
      if (this.#d.notices.get(docId)?.kind !== "renamed") return;
      const next = to + movedTo.slice(from.length);
      if (!sameVaultPath(next, this.#d.documents.get(docId)?.path ?? "")) this.#markExternal(docId, "renamed", next);
      else s.away = false; // ノートがタブのパスに戻った。この後のフォルダの名前変更では、一緒に移る
    });
  }

  /**
   * path かその配下が帯の移動先なら、移動先を追うのをやめる。その後に同じ名前で作られた項目は別のノートかもしれない
   * ので、その名前変更に帯を合わせない。外部で無くなったのなら、出ている帯を「削除された」にする（WX8）。
   */
  #loseMovedTarget(session: number, path: VaultPath, external: boolean): void {
    this.#queueMovedNotices(session, (docId, s, movedTo) => {
      if (!isUnderVaultPath(movedTo, path)) return;
      s.targetLost = true;
      if (external && this.#d.notices.get(docId)?.kind === "renamed") this.#setNotice(docId, "removed");
    });
  }

  /**
   * 外部で無くなった移動先と同じパスに、外部で項目が現れた（同期の道具や外部のエディタが、消してから作り直した場合など）。
   * 「削除された」にした帯を、移動先を示す帯に戻す。別のノートかもしれないので、その後の名前変更は追わない（WX8）。
   * - 現れたのがノートなら、同じパスのときだけ戻す（同じ名前のフォルダでは戻さない）。
   * - 移動先の上にフォルダが現れたら（名前変更では、中のノートの通知は届かない）、移動先を読んで確かめてから戻す。
   */
  #restoreMovedTarget(session: number, path: VaultPath, kind: EntryKind): void {
    this.#queueMovedNotices(session, async (docId, s, movedTo) => {
      const lost = (): boolean => s.targetLost && this.#d.notices.get(docId)?.kind === "removed";
      if (!lost()) return;
      if (kind === "note") {
        if (!sameVaultPath(movedTo, path)) return;
      } else {
        if (kind !== "folder" || sameVaultPath(movedTo, path) || !isUnderVaultPath(movedTo, path)) return;
        const retarget = s.retarget;
        if (!(await this.#noteExists(movedTo))) return;
        // 読む間に、保存・別名で保存・アプリでの移動・帯を閉じる操作が済んでいれば、何もしない
        if (this.#d.vaultSession() !== session || !this.#d.documents.get(docId)) return;
        if (!s.gone || !s.away || s.movedTo !== movedTo || s.retarget !== retarget || !lost()) return;
      }
      this.#setNotice(docId, "renamed", movedTo);
    });
  }

  /** そのパスにノートがあるか。読めなくても、無いと分かったのでなければ「ある」とする。 */
  async #noteExists(path: VaultPath): Promise<boolean> {
    try {
      await this.#d.readNote(path);
      return true;
    } catch (e) {
      const kind = errorKind(e);
      return kind !== "notFound" && kind !== "wrongKind";
    }
  }

  /**
   * ノートがタブのパスから離れたタブ（away）の、帯の移動先についての処理をする。
   * 帯は前の通知の処理が出すので、タブの処理の列に入れて、その後で見る。タブのパスのファイルについての通知ではないので、
   * 通知の世代は進めない（進めると、進行中の読み込み直しの応答を捨ててしまう）。
   */
  #queueMovedNotices(
    session: number,
    task: (docId: DocId, s: ExternalState, movedTo: VaultPath) => void | Promise<void>,
  ): void {
    for (const [docId, s] of this.#external) {
      s.queue = s.queue.then(async () => {
        if (!this.#d.documents.get(docId) || this.#d.vaultSession() !== session) return;
        if (s.gone && s.away && s.movedTo !== null) await task(docId, s, s.movedTo);
      });
    }
  }

  /**
   * 通知がまだこのタブに当てはまるか（O3）：タブが開いていて、今の Vault の番号が
   * 通知を受けたときと同じで、タブのパスが通知の対象のパスと同じで、その後にタブを付け替えていない（付け替えの世代が
   * 同じ）。保存の終わりを待った後と、読んだ内容を採る直前に確かめる。
   */
  #noticeApplies(docId: DocId, notice: ExternalNotice): boolean {
    const doc = this.#d.documents.get(docId);
    const s = this.#external.get(docId);
    return (
      doc !== null &&
      s !== undefined &&
      s.retarget === notice.retarget &&
      this.#d.vaultSession() === notice.session &&
      sameVaultPath(doc.path, notice.path)
    );
  }

  /** 通知がまだ最新で、このタブに当てはまるか（通知の世代も同じ）。 */
  #noticeCurrent(docId: DocId, notice: ExternalNotice): boolean {
    return this.#noticeApplies(docId, notice) && this.#externalState(docId).generation === notice.generation;
  }

  /**
   * 通知を受けて読み始めるときに固定する値。読み取りの応答は、呼び出し側が IPC の応答を
   * 受けた直後に、この値と今の状態を同期的に照合する（#checkRead）。照合から本文の採用・警告・帯・問いの取り下げ・
   * 保存し直しまでを、await をはさまない同じ同期の区間で行う。
   */
  #fixRead(docId: DocId, notice: ExternalNotice): FixedRead | null {
    const doc = this.#d.documents.get(docId);
    if (!doc) return null;
    return {
      path: notice.path,
      retarget: notice.retarget,
      generation: notice.generation,
      session: notice.session,
      fingerprint: plainFingerprint(doc.fingerprint),
      editVersion: doc.editVersion,
    };
  }

  /**
   * 読み取りの応答（失敗を含む）を、固定した値と今の状態に照らす（同期）。
   * - タブが閉じた・Vault の番号が変わった・後の通知が届いた（通知の世代が変わった）なら stale（黙ってやめる）。
   * - E8 の移動で通知が引き継がれた（付け替えの世代・パスが変わった）なら moved（移動後のパスで読み直す）。
   * - 保存中・保存が済んだ（基準の指紋が変わった）なら stale。
   * - 照合を通った応答だけを ok・absent（notFound・wrongKind）・unreadable で返す。
   * 呼び出し側は、移動の予約中なら予約が解けるのを待ってから（実際に付け替えられたかはこの照合が見分ける）呼ぶ。
   */
  #checkRead(
    docId: DocId,
    notice: ExternalNotice,
    fixed: FixedRead,
    content: NoteContent | null,
    error: unknown,
  ): NoticeRead {
    const now = this.#d.documents.get(docId);
    const s = this.#external.get(docId);
    if (!now || !s) return { kind: "stale" };
    if (this.#d.vaultSession() !== fixed.session || notice.session !== fixed.session) return { kind: "stale" };
    if (s.generation !== fixed.generation || notice.generation !== fixed.generation) return { kind: "stale" };
    if (s.retarget !== fixed.retarget || notice.retarget !== fixed.retarget) {
      // 通知の世代は同じ：E8 の移動で通知が引き継がれたなら、移動後のパスで読み直す
      return notice.retarget === s.retarget && sameVaultPath(notice.path, now.path) ? { kind: "moved" } : { kind: "stale" };
    }
    if (!sameVaultPath(notice.path, fixed.path) || !sameVaultPath(now.path, fixed.path)) return { kind: "stale" };
    if (now.phase === "saving" || !sameFingerprint(now.fingerprint, fixed.fingerprint)) return { kind: "stale" };
    const edited = now.editVersion !== fixed.editVersion;
    if (content !== null) return { kind: "ok", content, edited };
    const kind = errorKind(error);
    if (kind === "notFound" || kind === "wrongKind") return { kind: "absent" };
    return { kind: "unreadable", error };
  }

  /**
   * 通知を受けて読めなかったことを知らせ、帯を「外部で変更された」にする。
   * 帯の「今すぐ確かめる」（checkExternal）で、未編集なら読み込み直し、未保存の入力があれば入力を保つ競合の確認へ進む。
   * 消失で止まっている間は、消失の問いを残して知らせるだけ。
   */
  #notifyUnreadable(docId: DocId, path: VaultPath, error: unknown): void {
    const doc = this.#d.documents.get(docId);
    if (!doc) return;
    // 警告の文は、そのとき帯に出ている操作を案内する（保存失敗・競合・消失の帯が先に出る）
    const action = bannerActionForExternal(doc);
    this.#d.notify(
      "warning",
      `「${tabTitle(path)}」が外部で変更されたかもしれませんが、読み込めませんでした。帯の「${action}」から確かめられます（${describeError(error)}）`,
    );
    if (doc.phase !== "missing") this.#markExternal(docId, "modified");
  }

  /** 読み込んだ内容をタブに採用する（読み込み直し）。原文・指紋・帯・消失の状態をそろえる。 */
  #applyReloaded(docId: DocId, loaded: NoteContent): void {
    const now = this.#d.documents.get(docId);
    if (!now) return;
    this.#d.documents.markReloaded(docId, { ...loaded, path: now.path });
    const reloaded = this.#d.documents.get(docId);
    if (reloaded) this.#resetEntry(docId, reloaded);
    this.#d.notices.clear(docId);
    this.#externalState(docId).gone = false;
    this.#d.editor.replaceDocument(docId, { text: loaded.text, readOnly: loaded.readOnly !== null });
  }

  /**
   * 帯の「今すぐ確かめる」。未編集で通常の状態なら、ディスクを読み込み直す（読めるように
   * なったディスクの本文を反映する）。未保存の入力があれば（読む間に入力した場合も）保存を試し、ディスクが違えば入力を
   * 保ったまま競合の確認へ進む。競合・消失で止まっていれば、その選択を尋ねる。
   */
  async checkExternal(docId: DocId): Promise<void> {
    const doc = this.#d.documents.get(docId);
    if (!doc) return;
    // 未保存の入力が無ければ、読み取り専用のタブでも読み込み直す（読み込んだ結果で読み取り専用の状態も更新する）
    if (doc.phase === "idle" && !hasUnsavedChanges(doc)) {
      const r = await this.reloadFromDisk(docId, { discardVersion: doc.editVersion });
      if (r !== "edited") return;
    }
    await this.save(docId);
  }

  /** テスト用：外部変更の処理がすべて終わるまで待つ。 */
  async settleExternal(): Promise<void> {
    for (;;) {
      const queues = [...this.#external.values()].map((s) => s.queue);
      await Promise.all(queues);
      if ([...this.#external.values()].every((s, i) => s.queue === queues[i])) return;
    }
  }

  /**
   * タブのパスにファイルがあることを示す通知（modified・created・renamed の移動先。O3）。
   * fingerprint は modified の指紋（created・renamed は null）。
   * - 保存中・アプリでの移動の予約中（E8 の確定前）は読み始めない。待ちから戻るたびに、同期の区間で保存の状態・移動の
   *   予約・通知がまだ最新でこのタブに当てはまるかを確かめ直してから読む。古ければ黙ってやめる。
   * - 消失中でなく、modified の指紋がタブと同じなら何もしない。未保存の入力がある・通常の状態でないなら帯を出す（読まない）。
   * - 消失で止まっていて modified の指紋がある（監視が読めた）なら、読まずに再出現として扱う。
   * - それ以外はタブのパスを 1 回だけ読む。読み始めに値を固定し（#fixRead）、IPC の応答を受けた直後に同期的に照合して
   *   （#checkRead）、同じ同期の区間で判断する：
   *   - 応答のときに移動の予約中なら、予約が解けるのを待ち、実際に付け替えられたら移動後のパスで読み直す。取り消されたら
   *     手元の応答を照合して使う。
   *   - 消失中（gone）・消失で止まっている（missing）なら「再び現れた」として扱う（#reappeared）。無かったら（notFound・
   *     wrongKind）何も変えない。
   *   - 消失中でなければ、読んだ指紋がタブと同じなら何もしない。違えば、未編集なら読んだ内容をそのまま採用し、未保存の入力が
   *     あれば帯を出す。読めなければ試し直さずに知らせて帯を出す（#notifyUnreadable）。
   */
  async #onExternalPresent(docId: DocId, notice: ExternalNotice, fingerprint: Fingerprint | null): Promise<void> {
    const { documents, tabs } = this.#d;
    for (;;) {
      // 保存中なら、その結果を待ってから扱う（契約 2.3 の 1）
      await documents.waitUntilNotSaving(docId);
      // ── 同期の区間：待ちから戻ったら確かめ直す ──
      const doc = documents.get(docId);
      if (!doc || !this.#noticeCurrent(docId, notice)) return;
      if (doc.phase === "saving") continue; // 待ちの解けた直後に保存（別名で保存を含む）が始まった
      if (tabs.isRelocating(doc.path)) {
        await tabs.waitUntilNotRelocating(doc.path);
        continue;
      }
      const gone = this.#externalState(docId).gone || doc.phase === "missing";
      if (!gone && fingerprint !== null) {
        if (sameFingerprint(doc.fingerprint, fingerprint)) return; // 自分の書き込み・読み込み済み
        if (hasUnsavedChanges(doc) || doc.phase !== "idle") {
          this.#markExternal(docId, "modified");
          return;
        }
      }
      if (doc.phase === "missing" && fingerprint !== null) {
        await this.#reappeared(docId, null);
        return;
      }
      const fixed = this.#fixRead(docId, notice);
      if (!fixed) return;
      let content: NoteContent | null = null;
      let error: unknown = null;
      try {
        content = await this.#d.readNote(fixed.path);
      } catch (e) {
        error = e;
      }
      // 応答のときに移動の予約中なら、予約が解けるまで応答を保ったまま採用を保留する。待ちから戻るたびに対象のタブと
      // 今の予約を確かめ直す（取り消しの直後に次の予約が入ることがある）。実際に付け替えられたかは
      // 照合が見分ける（付け替えられたら移動後のパスで読み直し、取り消しだけなら保った応答を照合して使う）
      for (;;) {
        const at = documents.get(docId)?.path;
        if (at === undefined || !tabs.isRelocating(at)) break;
        await tabs.waitUntilNotRelocating(at);
      }
      // ── 同期の区間：IPC の応答（と移動の予約の待ち）の直後に照合し、ここから判断まで await しない ──
      const read = this.#checkRead(docId, notice, fixed, content, error);
      if (read.kind === "moved") continue;
      if (read.kind === "stale") return;
      if (read.kind === "absent") return; // 無い：消失中ならそのまま。消失中でなければ removed が続く
      if (read.kind === "unreadable") {
        this.#externalState(docId).away = false; // 読めないが、タブのパスにファイルがある
        this.#notifyUnreadable(docId, notice.path, read.error);
        return;
      }
      const now = documents.get(docId);
      if (!now) return;
      if (this.#externalState(docId).gone || now.phase === "missing") {
        await this.#reappeared(docId, read.edited ? null : read.content);
        return;
      }
      if (sameFingerprint(now.fingerprint, read.content.fingerprint)) return; // タブの基準と同じ内容
      if (read.edited || hasUnsavedChanges(now) || now.phase !== "idle") {
        this.#markExternal(docId, "modified");
        return;
      }
      this.#applyReloaded(docId, read.content);
      return;
    }
  }

  /**
   * 外部で無くなったノートが同じパスに再び現れた（O1。O3 で、保存で消失を見つけた場合と、created のほかに modified・
   * renamed の移動先で現れた場合も、ここで扱うようにした）。呼び出し側がファイルがあることを確かめ、照合を済ませている
   * （同期で呼ぶ。await をはさまない）。content は読んで照合を通った内容（採用してよいとき。それ以外は null）。
   * - 消失で止まっている（保存で消失を見つけた・消失の選択を尋ねている）なら、エディタの本文とディスクの本文の両方を
   *   保ったまま競合へ移す。前の指紋を expected にして保存し直すと、作り直されたファイルは指紋が違うので上書きせず
   *   conflict が返る（ディスクが前と同じ内容なら、そのまま保存される）。尋ねている消失の選択は取り下げる。
   *   帯は「外部で変更された」にする（ファイルはあるので「削除された」のままにしない。保存できれば消える）。
   * - 競合中・保存失敗中は、その流れの中で作り直されたファイルを見つける。帯は「削除された」のままにしない。
   * - 未保存の内容があれば読み込み直さず、帯を「外部で変更された」にする（次の保存で競合として尋ねる。8.4）。
   * - 未編集なら、読んだ内容を採用する（帯は消える）。
   */
  async #reappeared(docId: DocId, content: NoteContent | null): Promise<void> {
    const doc = this.#d.documents.get(docId);
    if (!doc) return;
    const s = this.#externalState(docId);
    s.gone = false; // ファイルがあると確かめた
    if (doc.phase === "missing") {
      const entry = this.#entry(docId);
      if (!entry) return;
      entry.override = { kind: "disk", fingerprint: plainFingerprint(doc.fingerprint) };
      this.#markExternal(docId, "modified");
      this.#d.ui.withdrawMissing?.(docId);
      this.#enqueue(entry, true);
      await this.#pump(docId, entry);
      return;
    }
    if (doc.phase !== "idle") {
      const kind = this.#d.notices.get(docId)?.kind;
      if (kind === "removed" || kind === "renamed") this.#markExternal(docId, "modified");
      return;
    }
    if (content === null || hasUnsavedChanges(doc)) {
      this.#markExternal(docId, "modified");
      return;
    }
    this.#applyReloaded(docId, content);
  }

  /** タブのパスのファイルが無くなった（removed・renamed の移動元）。保存の終わりを待ち、通知を照合してから扱う。 */
  async #onExternalGone(
    docId: DocId,
    notice: ExternalNotice,
    kind: "removed" | "renamed",
    to: VaultPath | null,
    replaced = false,
  ): Promise<void> {
    await this.#d.documents.waitUntilNotSaving(docId);
    if (!this.#noticeApplies(docId, notice)) return;
    const s = this.#externalState(docId);
    // もう離れたノートは、元のフォルダの名前変更でも削除でも動かない（帯は #followMovedNotices と #loseMovedTarget が
    // 替える。WX8）
    if (s.gone && s.away && !replaced) return;
    // 消えたと分かっているノートは、元のフォルダの名前変更で一緒に移らない。フォルダの名前変更の後に移動先が消えた場合と
    // 同じ状態にし、帯は変えない（移動先にノートがあると分かれば、#restoreMovedTarget が移動先を示す帯に戻す。WX10）
    if (to !== null && s.gone && s.removed && !replaced) {
      if (sameVaultPath(to, notice.path)) return; // フォルダの大文字・小文字だけが変わった。移動先は無い
      s.away = true;
      s.movedTo = to;
      s.targetLost = true;
      return;
    }
    s.gone = true;
    this.#markExternal(docId, kind, to);
  }

  #markExternal(docId: DocId, kind: "modified" | "removed" | "renamed", to: VaultPath | null = null): void {
    if (!this.#d.documents.get(docId)) return;
    const s = this.#externalState(docId);
    s.away = kind === "renamed";
    s.movedTo = to;
    s.targetLost = false;
    s.removed = kind === "removed";
    this.#setNotice(docId, kind, to);
    this.#d.documents.setExternalChange(docId, true);
  }

  /**
   * 帯の種類と移動先を替える。消失の選択を尋ねている途中なら、その文の移動先も帯に合わせる（選択は閉じない。WX9）。
   * 移動先が無くなったら null にする（尋ね直したときと同じ、移動先の無い文になる）。
   */
  #setNotice(docId: DocId, kind: "modified" | "removed" | "renamed", to: VaultPath | null = null): void {
    this.#d.notices.set(docId, kind, to);
    this.#d.ui.updateMissing?.(docId, kind === "renamed" ? to : null);
  }

  /** 外部変更の帯を閉じる（削除・移動されたノートで、未保存の内容が無いとき）。 */
  dismissNotice(docId: DocId): void {
    this.#d.notices.clear(docId);
    if (this.#d.documents.get(docId)) this.#d.documents.setExternalChange(docId, false);
  }

  // ───────────── 未保存の確認 ─────────────

  /**
   * 未保存の確認（setUnsavedGuard に渡す。設計書 8.2）。未保存のノートごとに「保存」「別名で保存」「破棄」を選ばせる。
   * 保存・別名で保存ができなかったら、もう一度尋ねる。取りやめたら false。
   * true を返すのは、対象のどのノートも「未保存の内容が無い」か「今の版について破棄が選ばれた」ときだけ
   * （尋ねている間・保存を待つ間の入力は、もう一度確かめる）。
   */
  async confirmLeave(docIds: readonly DocId[], reason: UnsavedGuardReason): Promise<boolean> {
    // 破棄を選んだノートの、選ぶ前の値（取りやめたら戻す）
    const discardedBefore = new Map<Entry, number | null>();
    const paused = new Map<DocId, Entry>();
    const markDiscarded = (entry: Entry, version: number) => {
      if (!discardedBefore.has(entry)) discardedBefore.set(entry, entry.discardedVersion);
      entry.discardedVersion = version;
      this.#clearAuto(entry);
      this.#clearRetry(entry);
    };
    try {
      // 1 巡した後も、ほかのノートを尋ねている間の入力が無いか確かめ直す
      for (;;) {
        const targets = docIds.filter((id) => this.#needsLeaveConfirm(id));
        if (targets.length === 0) return true;
        for (const [i, docId] of targets.entries()) {
          const entry = this.#entry(docId);
          if (!entry) continue;
          if (!paused.has(docId)) {
            entry.paused += 1;
            paused.set(docId, entry);
          }
          this.#clearAuto(entry);
          for (;;) {
            const doc = this.#d.documents.get(docId);
            if (!doc || !this.#needsLeaveConfirm(docId)) break;
            const shownVersion = doc.editVersion;
            const choice = await this.#d.ui.askUnsaved({
              docId,
              path: doc.path,
              status: doc.phase === "idle" ? "dirty" : doc.phase,
              lastError: doc.lastError,
              reason,
              index: i + 1,
              total: targets.length,
            });
            if (choice === "cancel") {
              for (const [e, before] of discardedBefore) e.discardedVersion = before;
              return false;
            }
            if (choice === "discard") {
              // 尋ねている間に入力があれば、その入力は破棄の対象にしない（尋ね直す）
              if (this.#d.documents.get(docId)?.editVersion !== shownVersion) continue;
              markDiscarded(entry, shownVersion);
              break;
            }
            // 別名で保存は受付票の版までを書く。その後の入力も、新しいパスで最新の版まで保存する
            if (choice === "save-as" && !(await this.saveAs(docId))) continue;
            const before = entry.discardedVersion;
            const r = await this.#saveForLeave(docId);
            if (r === "discard") {
              // 消失の選択で破棄した（resolveBlocked が版を記録した）
              const version = entry.discardedVersion;
              entry.discardedVersion = before;
              if (version !== null) markDiscarded(entry, version);
              break;
            }
            if (r === "saved") break;
          }
        }
      }
    } finally {
      for (const [docId, e] of paused) {
        e.paused -= 1;
        if (e.paused === 0) this.#resumeAfterLeave(docId, e);
      }
    }
  }

  /** 未保存の確認が要るか（未保存の内容があり、今の版について破棄が選ばれていない）。 */
  #needsLeaveConfirm(docId: DocId): boolean {
    const d = this.#d.documents.get(docId);
    if (!d || d.readOnly !== null || !hasUnsavedChanges(d)) return false;
    const e = this.#entries.get(docId);
    return !(e && isDiscarded(e, d));
  }

  /** 未保存の確認を閉じた後、止めていた自動保存・再試行を続ける（取りやめた場合や、続けた操作が失敗した場合）。 */
  #resumeAfterLeave(docId: DocId, entry: Entry): void {
    const doc = this.#d.documents.get(docId);
    if (!doc || isDiscarded(entry, doc) || doc.readOnly || !hasUnsavedChanges(doc)) return;
    if (doc.phase === "idle") this.#scheduleAuto(docId, entry);
    else if (doc.phase === "failed" && entry.retryTimer === null) this.#scheduleRetry(docId, entry);
  }

  async #saveForLeave(docId: DocId): Promise<"saved" | "unsaved" | "discard"> {
    await this.flush(docId);
    let doc = this.#d.documents.get(docId);
    if (!doc || !hasUnsavedChanges(doc)) return "saved";
    if (doc.phase === "conflict" || doc.phase === "missing") {
      const r = await this.resolveBlocked(docId, true);
      if (r === "discard") return "discard";
      await this.flush(docId);
      doc = this.#d.documents.get(docId);
      if (!doc || !hasUnsavedChanges(doc)) return "saved";
    }
    return "unsaved";
  }

  /**
   * 終了の前に呼ぶ（設計書 8.2）：すべてのノートを保存し、保存できなかったノートがあれば確認する。
   * afterSave（開いているタブの一覧の保存など）も待つ。待つ間にタブの構成・編集の版が変わっていれば
   * （入力・API の編集・タブの追加）、保存と確認からやり直す（E1 の Vault の切り替えと同じ考え方）。
   * 終了してよければ true。
   */
  async prepareExit(afterSave?: () => Promise<void>): Promise<boolean> {
    for (;;) {
      const snapshot = this.#exitSnapshot();
      await this.flushAll();
      const remaining = this.#d.tabs.tabs.map((t) => t.docId).filter((id) => this.#needsLeaveConfirm(id));
      if (remaining.length > 0 && !(await this.confirmLeave(remaining, "exit"))) return false;
      if (afterSave) await afterSave();
      const settled = this.#d.tabs.tabs.every((t) => !this.#needsLeaveConfirm(t.docId));
      if (settled && this.#exitSnapshot() === snapshot) return true;
    }
  }

  /** 終了の確かめ直しに使う、タブの構成と編集の版。 */
  #exitSnapshot(): string {
    return JSON.stringify(
      this.#d.tabs.tabs.map((t) => [t.docId, t.path, this.#d.documents.get(t.docId)?.editVersion ?? null]),
    );
  }

  // ───────────── 内部 ─────────────

  #relocateContext(): RelocateContext {
    return { tabs: this.#d.tabs, documents: this.#d.documents, editor: this.#d.editor };
  }

  /** ノートの保存の実行状態（無ければ、読み込んだ本文から作る）。 */
  #entry(docId: DocId): Entry | null {
    const existing = this.#entries.get(docId);
    if (existing) return existing;
    const doc = this.#d.documents.get(docId);
    if (!doc) return null;
    const entry = newEntry(new SaveBaseline(this.#d.documents.loadedText(docId) ?? "", doc.bom));
    this.#entries.set(docId, entry);
    return entry;
  }

  /** 読み込み直した：原文を作り直し、溜まっている保存の時機を捨てる。 */
  #resetEntry(docId: DocId, doc: DocState): void {
    const entry = this.#entries.get(docId);
    const text = this.#d.documents.loadedText(docId) ?? "";
    if (!entry) {
      this.#entries.set(docId, newEntry(new SaveBaseline(text, doc.bom)));
      return;
    }
    entry.baseline.reset(text, doc.bom);
    this.#clearAuto(entry);
    this.#clearRetry(entry);
    entry.requested = null;
    entry.override = null;
    entry.conflictDisk = null;
    entry.failNotified = false;
    entry.discardedVersion = null;
  }

  /** 閉じたノートの状態を捨てる。 */
  #prune(): void {
    for (const [docId, entry] of this.#entries) {
      if (this.#d.documents.get(docId)) continue;
      this.#clearAuto(entry);
      this.#clearRetry(entry);
      this.#entries.delete(docId);
      this.#d.notices.clear(docId);
    }
    for (const docId of this.#external.keys()) {
      if (!this.#d.documents.get(docId)) this.#external.delete(docId);
    }
  }

  /** テスト用：保存の基準。 */
  baselineOf(docId: DocId): SaveBaseline | null {
    return this.#entries.get(docId)?.baseline ?? null;
  }
}

/** 今の版について、未保存の確認で破棄が選ばれているか。 */
function isDiscarded(entry: Entry, doc: DocState): boolean {
  return entry.discardedVersion !== null && entry.discardedVersion === doc.editVersion;
}

function plainFingerprint(fp: Fingerprint): Fingerprint {
  return { modified: fp.modified, size: fp.size, sha256: fp.sha256 };
}

function newEntry(baseline: SaveBaseline): Entry {
  return {
    baseline,
    autoTimer: null,
    retryTimer: null,
    requested: null,
    imeGeneration: 0,
    running: null,
    override: null,
    conflictDisk: null,
    failNotified: false,
    discardedVersion: null,
    paused: 0,
    prompt: null,
  };
}

function saveAsRefusal(
  reason: "not-open" | "read-only" | "same-path" | "busy" | "vault-changed" | "target-open",
  path: VaultPath,
): string | null {
  switch (reason) {
    case "target-open":
      return `「${path}」は別のタブで開いています。別の名前を選ぶか、先にそのタブを閉じてください`;
    case "same-path":
      return "今のノートと同じ場所です。別の名前を選んでください";
    case "busy":
      return `「${path}」は移動・別名で保存の途中です。終わってからもう一度試してください`;
    case "read-only":
      return "読み取り専用のノートは別名で保存できません";
    case "not-open":
      return "ノートが閉じられました";
    case "vault-changed":
      return null;
  }
}
