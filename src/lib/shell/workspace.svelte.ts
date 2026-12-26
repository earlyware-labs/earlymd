/**
 * 開いている Vault（E1。設計書 12.3、契約 docs/contracts/frontend.md 2.6・docs/contracts/ipc.md の open_vault）。
 *
 * - Vault を開く・切り替える（未保存の確認 → resetWorkspace → open_vault）
 * - 残っていた一時ファイル・バックアップ（leftovers）の通知
 * - 索引の状態（indexCache.setStatus）を index-ready・vault-rescan のイベントで変える。vault-changed で invalidate
 * - 前回開いていたタブの復元と、開いているタブの保存（Vault ごとの状態。get_vault_state・set_vault_state）
 *   Vault ごとの状態は、get_vault_state を読み終えるまで書かない（vaultStateReady）。それまでの更新は待たせ、
 *   読み込んだ状態に順に重ねて保存する。Vault を切り替える前に、最新のタブの状態を確定して保存する（flushVaultState）。
 *
 * ファイル一覧（ツリー）は E2 が持つ（契約 2.7）。E1 は open_vault が返した一覧を entries として渡すだけで、
 * その後の変化（vault-changed・vault-rescan の finished）は E2 が自分でイベントを受けて反映する。
 */
import type {
  FileEntry,
  LeftoverFile,
  OpenVaultResult,
  RestoredNote,
  VaultInfo,
  VaultPath,
  VaultState,
} from "../ipc/generated/contract";
import { ipc, onEvent, type Unlisten } from "../ipc/ipc";
import { indexCache as sharedIndexCache, type IndexCacheStore } from "../stores/indexCache.svelte";
import { resetWorkspace } from "../stores/relocate";
import { vaultPathKey } from "../ipc/path";
import { sharedShellContext, type ShellContext } from "./context";
import { confirmLeave } from "./guards";
import { describeError, leftoverLabel } from "./labels";
import { openNote } from "./openNote";
import { updateSettings } from "./settings";
import { vaultSwitching } from "./switching.svelte";
import { syncEditor } from "./tabActions";

const EMPTY_VAULT_STATE: VaultState = {
  version: 1,
  openTabs: [],
  activeTab: null,
  expandedFolders: [],
  fileSortOrder: "nameAsc",
  tagSortOrder: "nameAsc",
};

export class WorkspaceStore {
  #vault = $state<VaultInfo | null>(null);
  #entries = $state.raw<readonly FileEntry[]>([]);
  #openCount = $state(0);
  #busy = $state(false);
  #vaultStateReady = $state(false);
  #restoredVaultState = $state.raw<VaultState | null>(null);

  /** 開いている Vault（開いていなければ null）。 */
  get vault(): VaultInfo | null {
    return this.#vault;
  }

  /** 【E2 が読む】open_vault が返したファイル一覧。以後の変化は E2 がイベントで反映する。 */
  get entries(): readonly FileEntry[] {
    return this.#entries;
  }

  /** Vault を開いた回数。Vault が変わるたびに 1 増える（E2 などが作り直しの合図に使う）。 */
  get openCount(): number {
    return this.#openCount;
  }

  /** Vault を開いている途中か。 */
  get busy(): boolean {
    return this.#busy;
  }

  /**
   * 【E2 が読む】Vault ごとの状態（get_vault_state）を読み終えたか。false の間に updateVaultState を呼んでもよい
   * （読み終えるまで待ってから、読み込んだ状態に重ねて保存する）。
   */
  get vaultStateReady(): boolean {
    return this.#vaultStateReady;
  }

  /** 【E2 が読む】開いたときに読み込んだ Vault ごとの状態（読み終えるまで null）。開いていたフォルダの復元に使う。 */
  get restoredVaultState(): VaultState | null {
    return this.#restoredVaultState;
  }

  /** 【workspace.svelte.ts だけ】 */
  setVaultStateLoaded(state: VaultState | null): void {
    this.#restoredVaultState = state;
    this.#vaultStateReady = state !== null;
  }

  /** 【workspace.svelte.ts だけ】 */
  setBusy(busy: boolean): void {
    this.#busy = busy;
  }

  /** 【workspace.svelte.ts だけ】 */
  setOpened(result: OpenVaultResult | null): void {
    this.#vault = result?.vault ?? null;
    this.#entries = result?.entries ?? [];
    if (result !== null) this.#openCount += 1;
  }
}

/** アプリ全体の Vault の状態。 */
export const workspace = new WorkspaceStore();

// ---- 索引の状態 ----

/**
 * 索引の状態を決める（イベントの順序によらず正しくするため、初回の索引ができたかと再走査中かを別に覚える）。
 */
export class IndexStatusTracker {
  #built = false;
  #rescanning = false;
  readonly #cache: IndexCacheStore;

  constructor(cache: IndexCacheStore) {
    this.#cache = cache;
  }

  /** Vault を開いた（built は open_vault の indexReady）。 */
  opened(built: boolean): void {
    this.#built = built;
    this.#rescanning = false;
    this.#apply();
  }

  closed(): void {
    this.#built = false;
    this.#rescanning = false;
    this.#cache.setStatus("closed");
  }

  indexReady(): void {
    this.#built = true;
    this.#apply();
  }

  rescanStarted(): void {
    this.#rescanning = true;
    this.#apply();
  }

  rescanFinished(): void {
    this.#rescanning = false;
    this.#apply();
  }

  #apply(): void {
    this.#cache.setStatus(this.#rescanning ? "rescanning" : this.#built ? "ready" : "building");
  }
}

const indexStatus = new IndexStatusTracker(sharedIndexCache);
/**
 * open_vault の応答を待つ間に届いた index-ready の Vault の番号（届く順は保証されないため）。
 * 応答で番号が分かってから、一致するものがあれば索引ができたとみなす（契約 ipc.md 1.2 の 6 章）。
 */
let openingVault = false;
let readyWhileOpening: number[] = [];
/**
 * open_vault の応答を待つ間に届いた vault-rescan（届いた順）。応答で Vault の番号が分かってから、
 * 番号が一致するものだけを当てはめる（契約 ipc.md 6 章）。
 */
let rescanWhileOpening: { readonly session: number; readonly phase: "started" | "finished" }[] = [];

/** イベントの Vault の番号が、開いている Vault のものか（契約 ipc.md 6 章の session）。 */
function isCurrentSession(session: number): boolean {
  return workspace.vault !== null && workspace.vault.session === session;
}

function applyRescan(phase: "started" | "finished"): void {
  if (phase === "started") indexStatus.rescanStarted();
  else indexStatus.rescanFinished();
}

/**
 * 自分の保存の後に索引のキャッシュを捨てる関数を作る。save_note は vault-changed を出さない（契約 ipc.md 6 章）ので、
 * 保存管理（E6）の onSaved から呼ぶ。保存を始めたときの Vault の番号が今の Vault と一致するときだけ捨てる
 * （切り替え前の Vault の遅れた保存の完了で、新しい Vault のキャッシュを捨てない）。
 */
export function indexInvalidatorAfterSave(
  currentSession: () => number | null,
  cache: IndexCacheStore,
): (path: VaultPath, session: number | null) => void {
  return (_path, session) => {
    if (session !== null && currentSession() === session) cache.invalidate();
  };
}

/** 【E6 の onSaved】アプリの、自分の保存の後に索引のキャッシュを捨てる処理。 */
export const invalidateIndexAfterSave = indexInvalidatorAfterSave(
  () => workspace.vault?.session ?? null,
  sharedIndexCache,
);

/**
 * 【E1 の起動処理で 1 回】索引に関わるイベントを受け取る。
 * vault-changed・vault-rescan は、開いている Vault の番号（workspace.vault.session）と一致するものだけを扱う
 * （切り替え前の Vault の遅れたイベントを無視する）。index-ready も同じ（契約 1.2 で番号を付けた）。
 */
export async function installVaultEventHandlers(): Promise<Unlisten> {
  const offs = await Promise.all([
    onEvent("vault-changed", (payload) => {
      // 開いている途中のイベントは捨ててよい（開き終えたときに indexStatus.opened がキャッシュを捨てる）
      if (isCurrentSession(payload.session)) sharedIndexCache.invalidate();
    }),
    onEvent("index-ready", (payload) => {
      if (openingVault) readyWhileOpening.push(payload.session);
      else if (isCurrentSession(payload.session)) indexStatus.indexReady();
    }),
    onEvent("vault-rescan", (payload) => {
      if (openingVault) {
        rescanWhileOpening.push({ session: payload.session, phase: payload.phase });
        return;
      }
      if (isCurrentSession(payload.session)) applyRescan(payload.phase);
    }),
  ]);
  return () => {
    for (const off of offs) off();
  };
}

// ---- Vault ごとの状態（開いていたタブ） ----

/** 開いている Vault の、Vault ごとの状態の書き込みの単位（Vault を開くたびに作り直す）。 */
interface VaultStateSession {
  /** 保存したい最新の状態（読み込んだ状態に、受け付けた更新を順に重ねたもの） */
  state: VaultState;
  /** get_vault_state を読み終えた（または Vault を閉じた）ら解決する */
  readonly ready: Promise<void>;
  readonly markReady: () => void;
  /**
   * 前回のタブを復元し終えるまで（get_vault_state を読む前を含む）は、タブの状態を保存しない
   * （まだ空・途中のタブの一覧で上書きしないため）
   */
  restoring: boolean;
}

let session: VaultStateSession | null = null;
let vaultStateQueue: Promise<unknown> = Promise.resolve();

function newSession(): VaultStateSession {
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  return { state: EMPTY_VAULT_STATE, ready, markReady, restoring: true };
}

/** 今の書き込みの単位を閉じる（待っている更新は、何も書かずに終わる）。 */
function closeSession(): void {
  const s = session;
  session = null;
  s?.markReady();
  workspace.setVaultStateLoaded(null);
}

/**
 * 【E1・E2】Vault ごとの状態の一部を書き換えて保存する。E1 は openTabs・activeTab、E2 は expandedFolders を書く。
 * 互いの値を消さないよう、set_vault_state を直接呼ばずにこれを使う。
 * - 書き込みは 1 つずつ順に行う。get_vault_state を読み終える前に呼ばれたら、読み終えるまで待ってから重ねる。
 * - Vault を開いていない、または待つ間に Vault が切り替わったら何もしない。
 */
export function updateVaultState(patch: Partial<Omit<VaultState, "version">>): Promise<void> {
  const s = session;
  if (s === null) return Promise.resolve();
  const run = async () => {
    await s.ready;
    if (session !== s) return;
    s.state = { ...s.state, ...patch };
    await ipc.setVaultState(s.state);
  };
  const p = vaultStateQueue.then(run, run);
  vaultStateQueue = p.catch(() => {});
  return p;
}

/** 保存したい最新の Vault ごとの状態（Vault を開いていなければ空の状態）。 */
export function currentVaultState(): VaultState {
  return session?.state ?? EMPTY_VAULT_STATE;
}

/** 開いているタブを Vault ごとの状態に書く（タブが変わったら Shell が少し待って呼ぶ）。復元中は書かない。 */
export function saveOpenTabs(ctx: ShellContext = sharedShellContext()): Promise<void> {
  if (session === null || session.restoring) return Promise.resolve();
  return updateVaultState({
    openTabs: ctx.tabs.tabs.map((t) => t.path),
    activeTab: ctx.tabs.activeTab?.path ?? null,
  });
}

/**
 * 【E1（Vault の切り替え）・E6（終了処理）】今のタブの状態を確定して保存し、待っている書き込みがすべて終わるまで待つ。
 * Shell の遅延保存（500 ミリ秒）を待たずに書く。保存できたら true（Vault を開いていなければ true）。
 */
export async function flushVaultState(ctx: ShellContext = sharedShellContext()): Promise<boolean> {
  if (session === null) return true;
  let ok = true;
  try {
    await saveOpenTabs(ctx);
  } catch {
    ok = false;
  }
  await vaultStateQueue;
  return ok;
}

/**
 * 前回開いていたタブを開き直す。開けなかったノートはまとめて 1 回だけ知らせる。
 *
 * ファイルモードのタブが持つノートは開かない（設計書 12.6.10）。持ち主の確かめは IPC で非同期なので、保存された全タブの
 * 確かめを済ませてから、残ったタブを保存された順に作り、その後で前面のタブを決める。前面のタブを飛ばしたときは、
 * 残ったタブのうち保存された並びで次のもの（無ければ前のもの）を前面にする。確かめの途中で Vault を切り替えたら何もしない。
 */
export async function restoreTabs(state: VaultState, ctx: ShellContext = sharedShellContext()): Promise<void> {
  if (ctx.ownedByFileMode !== undefined) {
    const check = ctx.ownedByFileMode;
    const generation = ctx.tabs.vaultGeneration;
    // 確かめられなかったタブは開かない（持っているかもしれないため）
    const owned = await Promise.all(state.openTabs.map((p) => check(p, false).catch(() => null)));
    if (ctx.tabs.vaultGeneration !== generation) return;
    const unknown = state.openTabs.filter((_, i) => owned[i] === null);
    if (unknown.length > 0) {
      ctx.notify("warning", "ファイルモードで開いているかを確かめられなかったため、開かなかったタブがあります", { details: unknown });
    }
    const kept = state.openTabs.filter((_, i) => owned[i] === false);
    let active = state.activeTab;
    if (active !== null && !kept.some((p) => vaultPathKey(p) === vaultPathKey(active ?? ""))) {
      const at = state.openTabs.findIndex((p) => vaultPathKey(p) === vaultPathKey(active ?? ""));
      const after = state.openTabs.slice(at + 1).find((_, i) => owned[at + 1 + i] === false);
      const before = state.openTabs.slice(0, Math.max(at, 0)).reverse().find((p) => kept.includes(p));
      active = after ?? before ?? null;
    }
    const rest: ShellContext = { ...ctx };
    delete (rest as { ownedByFileMode?: unknown }).ownedByFileMode;
    return restoreTabs({ ...state, openTabs: kept, activeTab: active }, rest);
  }
  const failed: VaultPath[] = [];
  const quiet: ShellContext = { ...ctx, notify: () => {} };
  // openNote は最初の await の前に tabs.open を済ませるので、呼んだ順にタブが並ぶ
  const pending = state.openTabs.map(async (path) => {
    const r = await openNote(path, undefined, quiet);
    if (!r.ok && r.reason === "read-failed") failed.push(path);
  });
  if (state.activeTab !== null) {
    const active = ctx.tabs.findByPath(state.activeTab);
    if (active) ctx.tabs.activate(active.docId);
  }
  await Promise.all(pending);
  syncEditor(ctx);
  if (failed.length > 0) {
    ctx.notify("warning", "前回開いていたノートのうち、開けなかったものがあります", { details: failed });
  }
}

// ---- Vault を開く処理の段階（E2 のファイルツリーとの受け渡し） ----

/**
 * Vault を開く処理の段階を受け取る（E2 のファイルツリーが、初期の一覧とイベントの境界を合わせるのに使う）。
 * どれも同期的に呼ぶ。
 * - closed：開いていた Vault を閉じた（resetWorkspace の直後）。以後、新しい Vault を開き始めるまでのイベントは旧 Vault のもの
 * - opening：open_vault を呼ぶ直前。以後のイベントは新しい Vault のものとして、opened までためておく
 * - opened：open_vault の結果を受け取った（workspace.setOpened の直前）。初期の一覧を設定し、ためたイベントを順に当てはめる
 * - failed：開けなかった（ためたイベントは捨てる）
 * - stateLoaded：Vault ごとの状態（get_vault_state）を読み終えた（待っていた updateVaultState が動き出す直前）
 */
export interface VaultLifecycleListener {
  closed?(): void;
  opening?(): void;
  opened?(result: OpenVaultResult): void;
  failed?(): void;
  stateLoaded?(state: VaultState): void;
}

// 受け取る側の一覧は画面に出さないので、反応する状態にしない
// eslint-disable-next-line svelte/prefer-svelte-reactivity
const lifecycleListeners = new Set<VaultLifecycleListener>();

/** 【E2】Vault を開く処理の段階を受け取る。戻り値を呼ぶとやめる。 */
export function onVaultLifecycle(listener: VaultLifecycleListener): () => void {
  lifecycleListeners.add(listener);
  return () => {
    lifecycleListeners.delete(listener);
  };
}

function emitLifecycle(run: (l: VaultLifecycleListener) => void): void {
  for (const l of lifecycleListeners) run(l);
}

// ---- Vault を開く ----

/** 残っていたファイルの通知（設計書 8.3。Rust は削除しない）。 */
export function notifyLeftovers(leftovers: readonly LeftoverFile[], ctx: Pick<ShellContext, "notify">): void {
  if (leftovers.length === 0) return;
  ctx.notify(
    "warning",
    "前回の異常終了などで残った一時ファイル・バックアップがあります。このアプリは削除しません。" +
      "内容を確かめ、不要ならエクスプローラーで削除してください。",
    { details: leftovers.map(leftoverLabel) },
  );
}

/**
 * 残ったバックアップから元の名前に戻したノートの通知（設計書 8.3「置き換えの途中で強制終了した場合の復旧」。F1）。
 * 戻したのは最後に保存した版。保存しようとしていた新しい版は、一時ファイルとして残っていれば残ったファイルの通知に出る。
 */
export function notifyRestored(restored: readonly RestoredNote[], ctx: Pick<ShellContext, "notify">): void {
  if (restored.length === 0) return;
  ctx.notify(
    "warning",
    "前回、保存の途中でアプリが終了したため、元の名前のノートが無くなっていました。最後に保存した版（バックアップ）を" +
      "元の名前に戻しました。保存しようとしていた新しい版は、一時ファイルとして残っている場合があります" +
      "（残った一時ファイルの通知を確かめてください）。",
    { details: restored.map((r) => `${r.path}（${r.backup} から戻しました）`) },
  );
}

/** 未保存の確認をした時点の、タブの並び・前面のタブと、各ノートの編集の版。 */
function leaveSnapshot(ctx: ShellContext): string {
  return JSON.stringify([
    ctx.tabs.activeDocId,
    ctx.tabs.tabs.map((t) => [t.docId, t.path, ctx.documents.get(t.docId)?.editVersion ?? null]),
  ]);
}

/**
 * 未保存の確認をして、古い Vault のタブの状態を確定して保存する。取りやめたら false。
 * 保存（set_vault_state）を待つ間にタブ・編集が変わっていたら（操作を止めていてもすり抜けたもの）、
 * 確認からやり直す（変わった内容を確認なしに捨てないため）。
 */
async function confirmAndFlush(ctx: ShellContext): Promise<boolean> {
  for (;;) {
    const snapshot = leaveSnapshot(ctx);
    const ids = ctx.tabs.tabs.map((t) => t.docId);
    if (ids.length > 0 && !(await confirmLeave(ids, "switch-vault"))) return false;
    // 確認の間に変わっていれば、もう一度確認する
    if (leaveSnapshot(ctx) !== snapshot) continue;
    // 古い Vault が開いているうちに、最新のタブの状態を確定して保存する（遅延保存を待たない）
    if (!(await flushVaultState(ctx))) {
      ctx.notify("warning", "開いていたタブの一覧を保存できませんでした（次に開いたときに復元されません）");
    }
    if (leaveSnapshot(ctx) === snapshot) return true;
    ctx.notify("info", "ノート保管フォルダの切り替え中にノートが変わりました。もう一度確認します");
  }
}

/**
 * Vault を開く（開いている Vault があれば、未保存の確認をしてから閉じて切り替える。設計書 12.3）。
 * 開けたら true。取りやめた・開けなかったら false（開けなかったときは知らせる）。
 */
export async function openVaultAt(path: string, ctx: ShellContext = sharedShellContext()): Promise<boolean> {
  lastOpenOutcome = "failed";
  if (workspace.busy) return false;
  workspace.setBusy(true);
  try {
    if (workspace.vault !== null || ctx.tabs.tabs.length > 0) {
      // 確認より前から reset まで、古い Vault を変える操作を止める（switching.svelte.ts）
      vaultSwitching.set(true);
      try {
        if (!(await confirmAndFlush(ctx))) {
          lastOpenOutcome = "cancelled";
          return false;
        }
        closeSession();
        resetWorkspace(ctx);
        workspace.setOpened(null);
        indexStatus.closed();
        emitLifecycle((l) => l.closed?.());
      } finally {
        vaultSwitching.set(false);
      }
    }
    closeSession();
    let result: OpenVaultResult;
    openingVault = true;
    readyWhileOpening = [];
    rescanWhileOpening = [];
    emitLifecycle((l) => l.opening?.());
    try {
      result = await ipc.openVault(path);
    } catch (e) {
      rescanWhileOpening = [];
      emitLifecycle((l) => l.failed?.());
      ctx.notify("error", `ノート保管フォルダを開けませんでした：${describeError(e)}`);
      return false;
    } finally {
      openingVault = false;
    }
    emitLifecycle((l) => l.opened?.(result));
    workspace.setOpened(result);
    const s = newSession();
    session = s;
    indexStatus.opened(result.indexReady || readyWhileOpening.includes(result.vault.session));
    readyWhileOpening = [];
    // 開いている途中に届いた再走査のうち、この Vault のものだけを届いた順に当てはめる
    const pendingRescan = rescanWhileOpening;
    rescanWhileOpening = [];
    for (const r of pendingRescan) if (r.session === result.vault.session) applyRescan(r.phase);
    notifyRestored(result.restored ?? [], ctx);
    notifyLeftovers(result.leftovers, ctx);
    updateSettings({ lastVault: result.vault.root }).catch((e: unknown) => {
      ctx.notify("warning", `最後に開いたノート保管フォルダを設定に保存できませんでした：${describeError(e)}`);
    });
    let loaded: VaultState;
    try {
      loaded = await ipc.getVaultState();
    } catch {
      loaded = EMPTY_VAULT_STATE;
    }
    if (session !== s) return false;
    // 読み終えてから準備完了を知らせる。待っていた更新（E2 の開いていたフォルダなど）は、この状態に順に重なる
    s.state = loaded;
    workspace.setVaultStateLoaded(loaded);
    emitLifecycle((l) => l.stateLoaded?.(loaded));
    s.markReady();
    lastOpenOutcome = "opened";
    try {
      await restoreTabs(loaded, ctx);
    } finally {
      s.restoring = false;
    }
    return true;
  } finally {
    workspace.setBusy(false);
  }
}

/** 最後の openVaultAt の結果（Vault のウィンドウへの頼み openVault の結果を返すのに使う。設計書 12.6.2） */
let lastOpenOutcome: "opened" | "cancelled" | "failed" = "failed";

/** Vault を開き、頼みの結果（opened・cancelled・failed）を返す */
export async function openVaultForRequest(
  path: string,
  ctx: ShellContext = sharedShellContext(),
): Promise<"opened" | "cancelled" | "failed"> {
  const ok = await openVaultAt(path, ctx);
  return ok ? "opened" : lastOpenOutcome === "cancelled" ? "cancelled" : "failed";
}

/** フォルダを選んで Vault を開く（メニューの「Vault を開く…」）。 */
export async function pickAndOpenVault(ctx: ShellContext = sharedShellContext()): Promise<boolean> {
  let picked: string | null;
  try {
    picked = await ipc.pickVaultFolder();
  } catch (e) {
    ctx.notify("error", `フォルダを選べませんでした：${describeError(e)}`);
    return false;
  }
  return picked === null ? false : openVaultAt(picked, ctx);
}
