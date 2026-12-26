/**
 * 開いているノートのパスの付け替えと、Vault の切り替え（契約は docs/contracts/frontend.md 2.5）。
 *
 * E8（名前変更・移動）と E6（別名で保存）が共通に使う。タブ・保存状態・エディタのパスを一度に付け替え、
 * DocId は変えない（同じタブのまま、未保存の内容・元に戻すの履歴を保つ）。ディスク上のファイルには触れない。
 *
 * どちらも IPC（rename_entry・新しいパスへの書き込み）をまたぐので、IPC の前に予約を取り、
 * IPC の結果を受けてから一度だけ確定する（commit）か取り消す（release・abort）。
 * - 名前変更・移動（beginMove）：移動元の配下のタブ（読み込み中のものを含む）を対象にし、保存を一時停止し（hold）、
 *   実行中の保存の終わりを待つ。移動元と移動先（どちらも配下ごと）を予約する。
 * - 別名で保存（beginSaveAs）：保存先のパスを予約し（開こうとすると、このタブを前面にする）、保存の受付票を取る。
 * 予約・ハンドルは Vault の世代（tabs.vaultGeneration）を覚え、Vault が切り替わった後は何も変えない。
 */
import type { EditorController } from "../editor/api";
import { getEditor } from "../editor/controller";
import { documents as sharedDocuments, type DocumentsStore, type SaveTicket } from "./documents.svelte";
import { tabs as sharedTabs, type DocId, type TabsStore } from "./tabs.svelte";
import type { Fingerprint, VaultPath } from "../ipc/generated/contract";
import { sameVaultPath } from "../ipc/path";
import { isUnderVaultPath } from "./paths";

export interface RelocateContext {
  readonly tabs: TabsStore;
  readonly documents: DocumentsStore;
  readonly editor: EditorController;
}

/** アプリ全体で共有するストアとエディタ。 */
export function sharedRelocateContext(): RelocateContext {
  return { tabs: sharedTabs, documents: sharedDocuments, editor: getEditor() };
}

/**
 * 【E1】Vault の切り替え：すべてのタブ・保存状態・予約を消し、エディタのノートを閉じ、Vault の世代を進める。
 * 未保存の確認は先に済ませる。旧 Vault の待機中の処理・予約・ハンドルは、この後は何も変えない。
 */
export function resetWorkspace(ctx: RelocateContext): void {
  const docIds = ctx.tabs.tabs.map((t) => t.docId);
  ctx.tabs.clear();
  ctx.documents.clear();
  for (const id of docIds) ctx.editor.closeDocument(id);
}

let nextRelocationId = 1;

function applyPath(ctx: RelocateContext, docId: DocId, newPath: VaultPath, fingerprint?: Fingerprint): void {
  ctx.tabs.retarget(docId, newPath);
  ctx.documents.retarget(docId, newPath, fingerprint);
  ctx.editor.setDocumentPath(docId, newPath);
}

function isOpen(ctx: RelocateContext, docId: DocId): boolean {
  return ctx.documents.get(docId) !== null && ctx.tabs.get(docId) !== null;
}

// ---- 名前変更・移動（E8） ----

/** 名前変更・移動の予約。rename_entry の結果を受けて、commit か release のどちらかを一度だけ呼ぶ。 */
export interface MoveLock {
  /** 対象のタブ（移動元の配下で開いていたもの。読み込み中のタブを含む）。 */
  readonly docIds: readonly DocId[];
  /**
   * 移動が成功した。対象のタブのパスを一度だけ確定し、予約を解く（止めていた保存・読み込みが新しいパスで再開する）。
   * 読み込み中のタブはタブのパスだけを付け替える（loadTab が新しいパスで読み直す）。
   * fingerprints は Rust 側が返した移動後の指紋（変わらなければ省略）。
   * 予約の間に閉じられたタブ、別名で保存で移動元の外へ出たノートは付け替えない。
   * 確定したら true。2 回目以降・Vault の切り替え後は何もせず false。
   */
  commit(fingerprints?: ReadonlyMap<DocId, Fingerprint>): boolean;
  /** 移動が失敗した・取りやめた。パスは変えずに予約を解く。2 回目以降・Vault の切り替え後は何もせず false。 */
  release(): boolean;
}

export type BeginMoveResult =
  | { readonly ok: true; readonly lock: MoveLock }
  /** 移動元・移動先に別の付け替えが進行中。 */
  | { readonly ok: false; readonly reason: "busy" }
  /** 移動先（配下を含む）を、対象外の別のタブで開いている。 */
  | { readonly ok: false; readonly reason: "target-open"; readonly otherDocId: DocId }
  /** 実行中の保存を待つ間に Vault が切り替わった。 */
  | { readonly ok: false; readonly reason: "vault-changed" };

/**
 * 【E8】名前変更・移動を始める。rename_entry を呼ぶ前に await し、ok なら rename_entry の結果で
 * lock.commit か lock.release を呼ぶ。from・to はファイルでもフォルダでもよい。
 * 返るのは、対象のノートの実行中の保存がすべて終わってから（その間も入力は続けられる）。
 */
export async function beginMove(ctx: RelocateContext, from: VaultPath, to: VaultPath): Promise<BeginMoveResult> {
  if (ctx.tabs.reservationsTouching(from).length > 0 || ctx.tabs.reservationsTouching(to).length > 0) {
    return { ok: false, reason: "busy" };
  }
  const targets = ctx.tabs.findUnder(from); // 読み込み中（documents に未登録）のタブも含む
  const targetIds = new Set(targets.map((t) => t.docId));
  if (targets.some((t) => (ctx.documents.get(t.docId)?.heldBy ?? null) !== null)) {
    return { ok: false, reason: "busy" };
  }
  const other = ctx.tabs.findUnder(to).find((t) => !targetIds.has(t.docId));
  if (other) return { ok: false, reason: "target-open", otherDocId: other.docId };

  const id = nextRelocationId++;
  const gen = ctx.tabs.vaultGeneration;
  const newPathOf = (path: VaultPath) => to + path.slice(from.length);
  for (const t of targets) if (ctx.documents.get(t.docId)) ctx.documents.hold(t.docId, id);
  ctx.tabs.reserve({ id, path: from, kind: "under", owner: null });
  ctx.tabs.reserve({ id, path: to, kind: "under", owner: null });
  for (const t of targets) ctx.tabs.reserve({ id, path: newPathOf(t.path), kind: "exact", owner: t.docId });

  let done = false;
  const usable = () => !done && ctx.tabs.vaultGeneration === gen;
  const finish = () => {
    done = true;
    for (const t of targets) ctx.documents.release(t.docId, id);
    ctx.tabs.unreserve(id);
  };
  const lock: MoveLock = {
    docIds: targets.map((t) => t.docId),
    commit(fingerprints) {
      if (!usable()) return false;
      for (const t of targets) {
        const tab = ctx.tabs.get(t.docId);
        if (!tab) continue;
        const doc = ctx.documents.get(t.docId);
        const current = doc ? doc.path : tab.path;
        if (!isUnderVaultPath(current, from)) continue;
        if (doc) applyPath(ctx, t.docId, newPathOf(current), fingerprints?.get(t.docId));
        else ctx.tabs.retarget(t.docId, newPathOf(current)); // 読み込み中
      }
      finish();
      return true;
    },
    release() {
      if (!usable()) return false;
      finish();
      return true;
    },
  };
  await Promise.all(targets.map((t) => ctx.documents.waitUntilNotSaving(t.docId)));
  if (ctx.tabs.vaultGeneration !== gen) {
    done = true;
    return { ok: false, reason: "vault-changed" };
  }
  return { ok: true, lock };
}

// ---- 別名で保存（E6） ----

export type SaveAsCommitResult =
  | { readonly ok: true }
  /**
   * 新しいファイルはできたが、タブを付け替えられなかった（その間にノートが閉じられた・読み込み直された・
   * Vault が切り替わった）。保存は取りやめた扱いにし、元のパスを保存済みにはしない（未保存の内容は残り、
   * 再試行できる）。呼び出し側は createdFile ができたことを知らせる。
   */
  | {
      readonly ok: false;
      readonly reason: "not-open" | "stale-save" | "vault-changed";
      readonly createdFile: VaultPath;
    };

/** 別名で保存の予約。新しいパスへの書き込みの結果で、commit か abort のどちらかを一度だけ呼ぶ。 */
export interface SaveAsHandle {
  /** 書き込みに使う受付票（保存する版は ticket.version）。 */
  readonly ticket: SaveTicket;
  readonly newPath: VaultPath;
  /** 書き込みが成功した。付け替えと保存の完了を一度に行い、予約を解く。2 回目以降は前回の結果を返す。 */
  commit(fingerprint: Fingerprint): SaveAsCommitResult;
  /**
   * 書き込みが失敗した・取りやめた。保存を取りやめ（段階を元に戻し、message を lastError に入れる）、予約を解く。
   * 取りやめたら true。commit・abort の後や Vault の切り替え後は何もせず false。
   */
  abort(message: string): boolean;
}

export type BeginSaveAsResult =
  | { readonly ok: true; readonly handle: SaveAsHandle }
  | { readonly ok: false; readonly reason: "not-open" | "read-only" | "same-path" | "busy" | "vault-changed" }
  | { readonly ok: false; readonly reason: "target-open"; readonly otherDocId: DocId };

/**
 * 【E6】別名で保存を始める。新しいパスへ書き込む前に await し、ok なら書き込みの結果で
 * handle.commit か handle.abort を呼ぶ。返るのは、実行中の保存・付け替えが終わり、受付票を取れてから。
 */
export async function beginSaveAs(ctx: RelocateContext, docId: DocId, newPath: VaultPath): Promise<BeginSaveAsResult> {
  const doc = ctx.documents.get(docId);
  if (!doc || !isOpen(ctx, docId)) return { ok: false, reason: "not-open" };
  if (doc.readOnly) return { ok: false, reason: "read-only" };
  if (sameVaultPath(doc.path, newPath)) return { ok: false, reason: "same-path" };
  const other = ctx.tabs.findByPath(newPath);
  if (other) return { ok: false, reason: "target-open", otherDocId: other.docId };
  if (ctx.tabs.reservationsTouching(newPath).length > 0) return { ok: false, reason: "busy" };

  const id = nextRelocationId++;
  const gen = ctx.tabs.vaultGeneration;
  ctx.tabs.reserve({ id, path: newPath, kind: "exact", owner: docId });
  let ticket: SaveTicket | null;
  for (;;) {
    if (ctx.tabs.vaultGeneration !== gen) return { ok: false, reason: "vault-changed" };
    const current = ctx.documents.get(docId);
    if (!current || !isOpen(ctx, docId)) {
      ctx.tabs.unreserve(id);
      return { ok: false, reason: "not-open" };
    }
    if (current.readOnly) {
      ctx.tabs.unreserve(id);
      return { ok: false, reason: "read-only" };
    }
    ticket = ctx.documents.beginSave(docId);
    if (ticket) break;
    await ctx.documents.waitUntilSavable(docId);
  }
  const t = ticket;

  let result: SaveAsCommitResult | null = null;
  const handle: SaveAsHandle = {
    ticket: t,
    newPath,
    commit(fingerprint) {
      if (result) return result;
      if (ctx.tabs.vaultGeneration !== gen) {
        result = { ok: false, reason: "vault-changed", createdFile: newPath };
        return result;
      }
      if (!isOpen(ctx, docId) || !ctx.documents.isCurrent(t)) {
        const reason = isOpen(ctx, docId) ? "stale-save" : "not-open";
        if (ctx.documents.get(docId)) {
          ctx.documents.abortSave(
            t,
            `別名で保存したファイル「${newPath}」はできましたが、このタブを付け替えられませんでした。`,
          );
        }
        result = { ok: false, reason, createdFile: newPath };
      } else {
        applyPath(ctx, docId, newPath, fingerprint);
        ctx.documents.finishSave(t, fingerprint);
        result = { ok: true };
      }
      ctx.tabs.unreserve(id);
      return result;
    },
    abort(message) {
      if (result) return false;
      result = { ok: false, reason: "stale-save", createdFile: newPath };
      if (ctx.tabs.vaultGeneration !== gen) return false;
      if (ctx.documents.get(docId)) ctx.documents.abortSave(t, message);
      ctx.tabs.unreserve(id);
      return true;
    },
  };
  return { ok: true, handle };
}
