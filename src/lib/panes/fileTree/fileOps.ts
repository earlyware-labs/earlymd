/**
 * ファイル操作（E2。F-04・F-05・F-08、設計書 8.6・11.4）：作成・名前変更・移動・ごみ箱への削除と、その確認。
 *
 * - 名前変更・移動：preview_rename で変更対象を指すリンクの件数を示し、「リンクも書き換える／書き換えない／
 *   キャンセル」を確認する（F-07・F-08、設計書 11.4 の 2。確認ダイアログは E9 の LinkUpdateDialog）。件数が
 *   不正確・不明なら書き換えは選べない。了承の後、E8 の moveEntry（src/lib/rename/retarget.ts。契約 2.5 の
 *   beginMove → rename_entry → commit／release）で移動し、開いているタブのパスと指紋を付け替える。リンクも
 *   書き換えたら、結果を E9 の presentLinkUpdate（src/lib/rename/linkUpdateResult.ts）に渡す。
 * - ごみ箱への削除：確認 → 開いているノート（フォルダなら配下）の未保存の確認（confirmLeave の trash。E6 の
 *   ダイアログ）→ そのタブを閉じる → trash_entry。結果は設計書 8.6 と契約（trash_entry）のとおりに分けて知らせる。
 */
import type { EntryKind, RenamePreview, TrashBlockReason, TrashOutcome, VaultPath } from "../../ipc/generated/contract";
import { ipc } from "../../ipc/ipc";
import { IpcCallError } from "../../ipc/backend";
import { appSaveManager } from "../../editor/save/install";
import { moveEntry, type RetargetedNote } from "../../rename/retarget";
import {
  askRenameChoice,
  type LinkUpdateDialogStore,
  type RenameChoice,
  type RenameChoiceRequest,
} from "../../rename/linkUpdateStore.svelte";
import { OpenNoteTracker } from "../../rename/linkUpdate";
import { presentLinkUpdate } from "../../rename/linkUpdateResult";
import type { DocId } from "../../stores/tabs.svelte";
import { askConfirm, type ConfirmRequest } from "../../shell/confirm.svelte";
import { sharedShellContext, type ShellContext } from "../../shell/context";
import { confirmLeave } from "../../shell/guards";
import { describeError } from "../../shell/labels";
import { notifications } from "../../shell/notifications.svelte";
import { openNote } from "../../shell/openNote";
import { closeTabNow } from "../../shell/tabActions";
import { workspace } from "../../shell/workspace.svelte";
import { fileTree, type FileTreeStore } from "./treeState.svelte";
import { baseName, checkNameInput, displayName, fileNameFor, joinPath, parentOf, uniqueChildName } from "./treeModel";

/** ファイル操作が使うもの。アプリでは sharedFileOpsContext()、テストでは別に作る。 */
export interface FileOpsContext extends ShellContext {
  readonly tree: FileTreeStore;
  /** 確認ダイアログ（E1 の askConfirm）。 */
  readonly ask: (request: ConfirmRequest) => Promise<boolean>;
  /** 開いているノートを閉じる前の未保存の確認（E6。guards.ts の confirmLeave）。 */
  readonly confirmLeave: (docIds: readonly DocId[], reason: "trash") => Promise<boolean>;
  /** Vault を開いているか。 */
  readonly vaultOpen: () => boolean;
  /** 移動でタブを付け替えたことを保存管理（E6）に知らせる（E8。省くと知らせない）。 */
  readonly onRetargeted?: (note: RetargetedNote) => void;
  /**
   * 名前変更・移動の確認（E9 の「リンクも書き換える／書き換えない／キャンセル」）。
   * 省くと ask で尋ね、了承は「書き換えない」として扱う（リンクの書き換えは選べない）。
   */
  readonly chooseRename?: (request: RenameChoiceRequest) => Promise<RenameChoice>;
  /** リンクの書き換えの結果の一覧（E9。省くとアプリ全体のもの）。 */
  readonly linkResults?: LinkUpdateDialogStore;
  /**
   * 時間のかかる操作の間、消えない表示を出す（F1。リンクも書き換える移動）。戻り値を呼ぶと消す。
   * 省くと何も出さない。アプリでは画面右下の通知。
   */
  readonly showProgress?: (message: string) => () => void;
}

/**
 * リンクも書き換える移動・名前変更で「リンクを書き換えています…」を出すまでの時間（ミリ秒。F1。Q4 の 4 章の 3）。
 * 閉じているノートを 1 件ずつ保存するので、690 件で約 10 秒かかる。すぐ終わるときに表示がちらつかないよう、少し待ってから出す。
 */
export const LINK_UPDATE_PROGRESS_DELAY_MS = 500;

/**
 * LINK_UPDATE_PROGRESS_DELAY_MS の後に進み具合の表示を出す。戻り値を呼ぶと、出す前なら取り消し、出ていれば消す。
 * 始めたときの Vault の世代（gen）から変わったら（Vault の切り替え）、その時点で同じように取り消す・消す。
 */
function startProgress(
  ctx: FileOpsContext,
  gen: number,
  message: string,
  show: (message: string) => () => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hide: (() => void) | null = null;
  const end = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    hide?.();
    hide = null;
  };
  const stopWatch = ctx.tabs.whenVaultChanged(gen, end);
  timer = setTimeout(() => {
    timer = null;
    if (sameVault(ctx, gen)) hide = show(message);
  }, LINK_UPDATE_PROGRESS_DELAY_MS);
  return () => {
    end();
    stopWatch();
  };
}

/** 書き換えている間の表示の文言。notes はリンクを含むノートの数（preview_rename。分からなければ null）。 */
export function linkUpdateProgressLabel(notes: number | null): string {
  return notes === null ? "リンクを書き換えています…" : `リンクを書き換えています…（${notes} 個のノート）`;
}

export function sharedFileOpsContext(): FileOpsContext {
  return {
    ...sharedShellContext(),
    tree: fileTree,
    ask: askConfirm,
    confirmLeave,
    vaultOpen: () => workspace.vault !== null,
    onRetargeted: (note) => appSaveManager()?.handleRetargeted(note.docId, note.moved),
    chooseRename: askRenameChoice,
    showProgress: (message) => {
      const id = notifications.notify("info", message, { timeoutMs: 0 });
      return () => notifications.dismiss(id);
    },
  };
}

/** 新しいノートの既定の名前。 */
export const UNTITLED = "無題";

function isAlreadyExists(e: unknown): boolean {
  return e instanceof IpcCallError && e.detail.kind === "alreadyExists";
}

function requireVault(ctx: FileOpsContext): boolean {
  if (ctx.vaultOpen()) return true;
  ctx.notify("info", "ノート保管フォルダを開いていません");
  return false;
}

/**
 * 操作を始めたときの Vault のままか（gen は始めたときの tabs.vaultGeneration）。
 * IPC・確認ダイアログを待つ間に Vault が切り替わったら（resetWorkspace で世代が進む。契約 2.6）、
 * 後の変更コマンドを呼ばず、新しい Vault のツリー・タブにも結果を当てはめない（旧 Vault の操作で、
 * 新しい Vault の同じ相対パスを変えないため）。
 */
function sameVault(ctx: FileOpsContext, gen: number): boolean {
  return ctx.tabs.vaultGeneration === gen && ctx.vaultOpen();
}

// ---- 作成 ----

/**
 * フォルダ folder（空文字列は最上位）にノートを作って開く。name を省くと「無題」（同名があれば「無題 1」…）。
 * 作ったパスを返す。作れなかったら知らせて null。
 */
export async function createNoteIn(
  folder: VaultPath,
  name: string | null,
  ctx: FileOpsContext = sharedFileOpsContext(),
): Promise<VaultPath | null> {
  if (!requireVault(ctx)) return null;
  const gen = ctx.tabs.vaultGeneration;
  if (name !== null) {
    const problem = checkNameInput(name);
    if (problem !== null) {
      ctx.notify("warning", problem);
      return null;
    }
  }
  // 自動の名前は、一覧が古くて同名があったときに番号を進めてやり直す
  for (let attempt = 0; ; attempt++) {
    const fileName = name !== null ? fileNameFor("note", name) : uniqueChildName(ctx.tree.entries, folder, UNTITLED, "note");
    const path = joinPath(folder, fileName);
    try {
      const created = await ipc.createNote(path);
      if (!sameVault(ctx, gen)) return null;
      // 日時は vault-changed（created）で届く。ここでは分からないので null（届いた日時は消さない。treeModel の addEntries）
      ctx.tree.applyChanges([{ type: "created", path: created, kind: "note", origin: "app", modified: null, created: null }]);
      ctx.tree.reveal(created);
      ctx.tree.select(created);
      await openNote(created, undefined, ctx);
      return created;
    } catch (e) {
      if (!sameVault(ctx, gen)) return null;
      if (name === null && attempt < 5 && isAlreadyExists(e)) {
        ctx.tree.applyChanges([{ type: "created", path, kind: "note", origin: "app", modified: null, created: null }]);
        continue;
      }
      ctx.notify("error", `ノートを作れませんでした：${describeError(e)}`);
      return null;
    }
  }
}

/** フォルダ folder の中にフォルダを作る。作ったパスを返す。作れなかったら知らせて null。 */
export async function createFolderIn(
  folder: VaultPath,
  name: string,
  ctx: FileOpsContext = sharedFileOpsContext(),
): Promise<VaultPath | null> {
  if (!requireVault(ctx)) return null;
  const problem = checkNameInput(name);
  if (problem !== null) {
    ctx.notify("warning", problem);
    return null;
  }
  const path = joinPath(folder, name.trim());
  const gen = ctx.tabs.vaultGeneration;
  try {
    await ipc.createFolder(path);
  } catch (e) {
    if (sameVault(ctx, gen)) ctx.notify("error", `フォルダを作れませんでした：${describeError(e)}`);
    return null;
  }
  if (!sameVault(ctx, gen)) return null;
  ctx.tree.applyChanges([{ type: "created", path, kind: "folder", origin: "app", modified: null, created: null }]);
  ctx.tree.reveal(path);
  ctx.tree.select(path);
  return path;
}

/** Ctrl+N（note.new）：ツリーで選んでいる場所（無ければ最上位）に「無題」のノートを作って開く。 */
export async function newNoteCommand(ctx: FileOpsContext = sharedFileOpsContext()): Promise<void> {
  await createNoteIn(ctx.tree.targetFolder(), null, ctx);
}

// ---- 名前変更・移動 ----

/** 確認の一覧に出すリンク元の数の上限（多すぎるとダイアログに収まらない）。 */
const MAX_LISTED_SOURCES = 20;

/**
 * 名前変更・移動の確認の文面（F-07・F-08）。preview が null なら件数を確かめられなかった（previewError がその理由）。
 * 件数が 0 でも確認する（preview の件数は「変更対象を指すリンク」で、移動したノート自身の相対リンクや、索引に
 * まだない未保存の本文のリンクは数えないため。書き換えを選べるようにする）。
 * 件数は「変更対象を指すリンク」の数で、移動の後も切れないリンクを含むので、事実（指している件数）だけを示す。
 * 続けるボタン（confirmLabel）は「リンクを書き換えずに移動する」。書き換えのボタンは renameChoice が足す。
 */
export function renameWarning(
  kind: "rename" | "move",
  from: VaultPath,
  to: VaultPath,
  entryKind: EntryKind,
  preview: RenamePreview | null,
  previewError: string | null,
): ConfirmRequest {
  const verb = kind === "rename" ? "名前を変更" : "移動";
  const target = entryKind === "folder" ? `フォルダ「${baseName(from)}」の中のノート` : `「${displayName({ path: from, kind: entryKind })}」`;
  const lines: string[] = [];
  let message: string;
  if (preview === null) {
    message =
      `${target}を指すリンクの件数を確かめられませんでした（${previewError ?? "不明なエラー"}）。` +
      `リンクを書き換えずに${verb}すると、リンク切れになるリンクがあるかもしれません。${verb}しますか？`;
  } else {
    const count =
      preview.total === 0
        ? `${target}を指すリンクは見つかりませんでした`
        : `${preview.total} 件のリンク（${preview.sources.length} 個のノート）が${target}を指しています`;
    const caution = preview.accurate
      ? ""
      : "索引を作成中・ファイル一覧を再走査中のため、件数は正確でない可能性があります。";
    const noLinks =
      preview.accurate && preview.total === 0
        ? `移動するノートの中の相対リンクや、開いているノートの未保存の内容にあるリンクは、「リンクも書き換えて${verb}する」で書き換えます。`
        : "";
    message = `${count}。${caution}${noLinks}${verb}しますか？`;
    for (const s of preview.sources.slice(0, MAX_LISTED_SOURCES)) lines.push(`${s.path}（${s.links.length} 件）`);
    if (preview.sources.length > MAX_LISTED_SOURCES) lines.push(`ほか ${preview.sources.length - MAX_LISTED_SOURCES} 個のノート`);
  }
  lines.push(`${kind === "rename" ? "新しい名前" : "移動先"}：${to}`);
  return {
    title:
      preview === null
        ? "リンクの件数を確かめられませんでした"
        : !preview.accurate
          ? "リンクの件数が不正確です"
          : preview.total === 0
            ? `${verb}の確認`
            : "リンクがあります",
    message,
    details: lines,
    confirmLabel: `リンクを書き換えずに${verb}する`,
    cancelLabel: "キャンセル",
    danger: preview === null || !preview.accurate || preview.total > 0,
  };
}

/**
 * 確認の文面に「リンクも書き換える」のボタンを足す（F-07、設計書 11.4 の 2）。件数を確かめられなかった・
 * 件数が正確でない（索引の作成中・再走査中。このとき Rust も書き換えを拒否する）ときは選べない。
 */
export function renameChoice(
  kind: "rename" | "move",
  warning: ConfirmRequest,
  preview: RenamePreview | null,
): RenameChoiceRequest {
  const verb = kind === "rename" ? "名前を変更" : "移動";
  let rewriteDisabledReason: string | null = null;
  if (preview === null) {
    rewriteDisabledReason = "件数を確かめられなかったため、リンクの書き換えは選べません。";
  } else if (!preview.accurate) {
    rewriteDisabledReason =
      "件数が正確でないため、リンクの書き換えは選べません。索引の作成・再走査が終わってからもう一度操作してください。";
  }
  // 件数が 0 で正確なら、既定の選択（最初に選ばれているボタン）は「リンクも書き換える」
  const defaultChoice = preview !== null && preview.accurate && preview.total === 0 ? "rewrite" : "cancel";
  return { ...warning, rewriteLabel: `リンクも書き換えて${verb}する`, rewriteDisabledReason, defaultChoice };
}

export type RelocateEntryResult =
  | { readonly ok: true; readonly to: VaultPath }
  | { readonly ok: false; readonly reason: "cancelled" | "busy" | "target-open" | "vault-changed" | "failed" | "unchanged" };

/**
 * 名前変更・移動（from → to）。リンクの件数を示して確認し（F-07・F-08）、了承されたら移動して開いているタブを付け替える。
 * 「リンクも書き換える」が選ばれたら rename_entry を updateLinks=true で呼び、結果を示す（E9）。
 * kind は確認の文言の違い（名前変更か移動か）だけ。
 */
export async function relocateEntry(
  from: VaultPath,
  to: VaultPath,
  kind: "rename" | "move",
  ctx: FileOpsContext = sharedFileOpsContext(),
): Promise<RelocateEntryResult> {
  if (!requireVault(ctx)) return { ok: false, reason: "failed" };
  if (from === to) return { ok: false, reason: "unchanged" };
  const gen = ctx.tabs.vaultGeneration;
  const entryKind = ctx.tree.kindOf(from) ?? "note";
  // ① リンク切れになる件数（11.4 の 1。確認の間は予約しない：契約 2.5）
  let preview: RenamePreview | null = null;
  let previewError: string | null = null;
  try {
    preview = await ipc.previewRename(from, to);
  } catch (e) {
    previewError = describeError(e);
  }
  // 件数を待つ間に Vault が切り替わったら、旧 Vault の件数で確認せず、新しい Vault の同じパスも変えない
  if (!sameVault(ctx, gen)) return { ok: false, reason: "vault-changed" };
  const warning = renameWarning(kind, from, to, entryKind, preview, previewError);
  const request = renameChoice(kind, warning, preview);
  let choice: RenameChoice = ctx.chooseRename
    ? await ctx.chooseRename(request)
    : (await ctx.ask(request))
      ? "keep"
      : "cancel";
  // 選べない「リンクも書き換える」は通さない
  if (choice === "rewrite" && request.rewriteDisabledReason !== null) choice = "cancel";
  if (choice === "cancel") return { ok: false, reason: "cancelled" };
  if (!sameVault(ctx, gen)) return { ok: false, reason: "vault-changed" };
  const updateLinks = choice === "rewrite";

  // ② 移動して、開いているタブのパスと指紋を付け替える（E8。契約 2.5：予約 → rename_entry → 確定／取り消し）。
  //    リンクも書き換えるなら、タブで開いているすべてのノート（移動前のパスと未保存の本文）を openNotes で渡す
  //    （moveEntry が集める。ipc.md 3.5）
  //    渡した時点の本文を tracker が控え、その後の編集を追う（結果を当てはめるときに行の位置をたどる）
  const tracker = updateLinks ? new OpenNoteTracker(ctx.editor) : null;
  try {
    const progress = updateLinks ? linkUpdateProgressLabel(preview?.sources.length ?? null) : null;
    return await moveAndPresent(ctx, from, to, kind, entryKind, gen, tracker, progress);
  } finally {
    tracker?.dispose();
  }
}

async function moveAndPresent(
  ctx: FileOpsContext,
  from: VaultPath,
  to: VaultPath,
  kind: "rename" | "move",
  entryKind: EntryKind,
  gen: number,
  tracker: OpenNoteTracker | null,
  progress: string | null,
): Promise<RelocateEntryResult> {
  const updateLinks = tracker !== null;
  // リンクも書き換えるなら、時間がかかるときは終わるまで「リンクを書き換えています…」を出す（Rust の rename_entry は
  // 1 回の呼び出しで、途中の件数は返さない。件数はリンクを含むノートの数）
  // 表示の寿命は始めたときの Vault の世代に結び付ける（契約 frontend.md 2.6）。Vault を切り替えたら、旧 Vault の
  // 処理がまだ終わっていなくても出さない・消す
  const progressDisplay = progress !== null && ctx.showProgress !== undefined ? startProgress(ctx, gen, progress, ctx.showProgress) : null;
  let moved: Awaited<ReturnType<typeof moveEntry>>;
  try {
    moved = await moveEntry(
      ctx,
      { from, to, updateLinks },
      { onRetargeted: ctx.onRetargeted, collectOpenNotes: tracker ? (c) => tracker.collect(c) : undefined },
    );
  } finally {
    progressDisplay?.();
  }
  // 待つ間に Vault が切り替わった：旧 Vault では移動済みでも、新しい Vault のツリー・タブには当てはめず、知らせない
  if (!sameVault(ctx, gen)) return { ok: false, reason: "vault-changed" };
  if (!moved.ok) {
    if (moved.reason === "busy") {
      ctx.notify("warning", `「${baseName(from)}」か移動先で、別の移動・別名で保存が進行中です。終わってからもう一度試してください`);
    } else if (moved.reason === "target-open") {
      const other = ctx.tabs.get(moved.otherDocId);
      ctx.notify("error", `移動先のノートが既に開かれているため、中止しました：${other?.path ?? to}`);
    } else if (moved.reason === "failed") {
      const refused =
        moved.error instanceof IpcCallError &&
        (moved.error.detail.kind === "rescanning" || moved.error.detail.kind === "indexNotReady");
      ctx.notify(
        "error",
        `${kind === "rename" ? "名前を変更" : "移動"}できませんでした${refused ? "（何も移動していません）" : ""}：${describeError(moved.error)}`,
      );
    }
    return { ok: false, reason: moved.reason };
  }
  ctx.tree.applyChanges([{ type: "renamed", from, to, kind: entryKind, origin: "app" }]);
  ctx.tree.reveal(to);
  ctx.tree.select(to);
  // ③ リンクも書き換えた：開いているノートにエディタの編集として当てはめ、書き換えなかったノートを一覧に出す（E9）
  const report = moved.result.linkUpdate;
  if (tracker !== null && report !== null) presentLinkUpdate({ ...ctx, results: ctx.linkResults }, from, to, report, tracker);
  return { ok: true, to };
}

/** 名前変更（名前の入力欄から）。input はノートなら拡張子を除いた名前でよい。 */
export async function renameEntryTo(
  path: VaultPath,
  input: string,
  ctx: FileOpsContext = sharedFileOpsContext(),
): Promise<RelocateEntryResult> {
  const problem = checkNameInput(input);
  if (problem !== null) {
    ctx.notify("warning", problem);
    return { ok: false, reason: "failed" };
  }
  const kind = ctx.tree.kindOf(path) ?? "note";
  const to = joinPath(parentOf(path), fileNameFor(kind, input));
  return relocateEntry(path, to, "rename", ctx);
}

// ---- ごみ箱への削除 ----

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} バイト`;
}

/** クラウドにだけあるファイルを含むため送らなかったときの案内（IPC 契約 1.6。O1） */
const CLOUD_ONLY_LABEL =
  "OneDrive 上にだけある（このパソコンに中身が無い）ファイルを含むため、ごみ箱へ送れません。" +
  "エクスプローラーで対象を右クリック →「このデバイス上に常に保持する」にしてから、もう一度やり直してください";

/** ごみ箱へ送らなかった理由（TrashBlockReason）の説明。 */
export function trashBlockReasonLabel(reason: TrashBlockReason): string {
  switch (reason.kind) {
    case "volumeUnknown":
      return "ごみ箱を使える場所か確かめられません（ネットワーク上のフォルダや subst のドライブなど）";
    case "recycleBinDisabled":
      return "このドライブのごみ箱は、ごみ箱に入れずにすぐ削除する設定になっています";
    case "tooLarge":
      return `大きすぎてごみ箱に入りません（${formatBytes(reason.size)}。ごみ箱の上限は ${formatBytes(reason.limit)}）`;
    case "sizeUnknown":
      return `大きさ・状態、またはごみ箱の上限を確かめられませんでした（${reason.message}）`;
    case "notRecyclable":
      return "ごみ箱へ送れない項目がありました";
    case "cloudOnly":
      return CLOUD_ONLY_LABEL;
    case "changedDuringCheck":
      return `確かめている間に中身が変わりました（${reason.path}）。もう一度やり直してください`;
    case "inUse":
      return "ほかのアプリが使用中です";
    case "failed":
      return `ごみ箱へ送る操作に失敗しました（エラーコード ${reason.code}）`;
  }
}

export interface TrashNotice {
  readonly level: "info" | "warning" | "error";
  readonly message: string;
  readonly details: readonly string[];
}

/** trash_entry の結果の知らせ方（設計書 8.6、契約 ipc.md の trash_entry）。成功（trashed）なら null（表示しない）。 */
export function describeTrashOutcome(path: VaultPath, outcome: TrashOutcome): TrashNotice | null {
  const name = baseName(path);
  switch (outcome.status) {
    case "trashed":
      return null;
    case "partial":
      return {
        level: "warning",
        message: `「${name}」のうち、一部の項目をごみ箱へ送れませんでした。次の項目は残っています`,
        details: outcome.remaining,
      };
    case "notTrashed":
      return {
        level: "error",
        message:
          `「${name}」をごみ箱へ送れないため、削除を中止しました（何も削除していません）。` +
          `理由：${trashBlockReasonLabel(outcome.reason)}`,
        // cloudOnly：どのファイルが OneDrive 上にだけあるか
        details: outcome.reason.kind === "cloudOnly" ? outcome.reason.items.map((p) => `OneDrive 上にだけある：${p}`) : [],
      };
    case "unknown":
      return {
        level: "warning",
        message:
          `「${name}」をごみ箱へ送れたか確かめられませんでした。ごみ箱と元の場所をエクスプローラーで確かめてください`,
        details: [outcome.message],
      };
    case "permanentlyDeleted":
      return {
        level: "error",
        message:
          `「${name}」の削除で、ごみ箱へ送れずに完全に削除された項目があります（本来起きないことです）。` +
          "完全に削除された項目は、ごみ箱から元に戻せません",
        details: [
          ...outcome.deleted.map((p) => `完全に削除された：${p}`),
          ...outcome.remaining.map((p) => `残っている：${p}`),
        ],
      };
  }
}

export type TrashEntryResult =
  | { readonly ok: true; readonly outcome: TrashOutcome }
  /** changed：確認の間に対象が移動・削除された（送らない）。 */
  | { readonly ok: false; readonly reason: "cancelled" | "busy" | "changed" | "failed" | "vault-changed" };

/**
 * ごみ箱へ送る（F-05）。確認 → 開いているノートの未保存の確認（E6）→ そのタブを閉じる → trash_entry → 結果を知らせる。
 * ごみ箱へ送れなかった場合に完全削除へ切り替えることはしない（Rust も行わない）。
 */
export async function trashEntry(path: VaultPath, ctx: FileOpsContext = sharedFileOpsContext()): Promise<TrashEntryResult> {
  if (!requireVault(ctx)) return { ok: false, reason: "failed" };
  const gen = ctx.tabs.vaultGeneration;
  const knownKind = ctx.tree.kindOf(path);
  const kind = knownKind ?? "note";
  const name = displayName({ path, kind });
  const ok = await ctx.ask({
    title: "ごみ箱へ送る",
    message:
      kind === "folder"
        ? `フォルダ「${name}」と、その中のすべての項目をごみ箱へ送りますか？`
        : `「${name}」をごみ箱へ送りますか？`,
    confirmLabel: "ごみ箱へ送る",
    cancelLabel: "キャンセル",
    danger: true,
  });
  if (!ok) return { ok: false, reason: "cancelled" };
  // 確認を待つ間に Vault が切り替わった・対象の移動が始まった・対象が移動や削除で無くなった、なら送らない
  const stillTarget = (): TrashEntryResult | null => {
    if (!sameVault(ctx, gen)) return { ok: false, reason: "vault-changed" };
    if (ctx.tabs.reservationsTouching(path).length > 0) {
      ctx.notify("warning", `「${name}」は移動中です。終わってからもう一度試してください`);
      return { ok: false, reason: "busy" };
    }
    if (knownKind !== null && ctx.tree.kindOf(path) === null) {
      ctx.notify("info", `「${name}」は確認の間に移動・削除されたため、ごみ箱へ送りませんでした。もう一度選んでください`);
      return { ok: false, reason: "changed" };
    }
    return null;
  };
  const stop = stillTarget();
  if (stop !== null) return stop;
  // 開いているノート（フォルダなら配下）は、未保存の確認をしてから閉じる（設計書 8.2）。
  // 確認の間に対象の移動が始まったり、新しく開かれたりすることがあるので、確認の後に予約・パス・タブを確かめ直す。
  // 閉じるのは、確認を通り、今も対象（path の配下）にあるタブだけ（確認の間に移動で外へ出たタブは閉じない）
  const confirmed = new Set<DocId>();
  for (;;) {
    const unconfirmed = ctx.tabs
      .findUnder(path)
      .map((t) => t.docId)
      .filter((id) => !confirmed.has(id));
    if (unconfirmed.length === 0) break;
    if (!(await ctx.confirmLeave(unconfirmed, "trash"))) return { ok: false, reason: "cancelled" };
    const again = stillTarget();
    if (again !== null) return again;
    for (const id of unconfirmed) confirmed.add(id);
  }
  for (const t of ctx.tabs.findUnder(path)) if (confirmed.has(t.docId)) closeTabNow(ctx, t.docId);
  let outcome: TrashOutcome;
  try {
    outcome = await ipc.trashEntry(path);
  } catch (e) {
    if (!sameVault(ctx, gen)) return { ok: false, reason: "vault-changed" };
    ctx.notify("error", `「${name}」をごみ箱へ送れませんでした：${describeError(e)}`);
    return { ok: false, reason: "failed" };
  }
  const notice = describeTrashOutcome(path, outcome);
  if (!sameVault(ctx, gen)) {
    // 待つ間に Vault が切り替わった：新しい Vault のツリーは変えない。送れなかった項目があることだけは知らせる
    if (notice !== null) {
      ctx.notify(notice.level, `（前に開いていたノート保管フォルダ）${notice.message}`, { details: notice.details });
    }
    return { ok: false, reason: "vault-changed" };
  }
  if (outcome.status === "trashed") {
    ctx.tree.applyChanges([{ type: "removed", path, kind, origin: "app" }]);
  }
  // 一部だけ消えた場合などのツリーの更新は、Rust が送る vault-changed（removed）に任せる（実際の状態に合わせるため）
  if (notice !== null) ctx.notify(notice.level, notice.message, { details: notice.details });
  return { ok: true, outcome };
}
