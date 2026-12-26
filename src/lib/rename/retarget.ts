/**
 * 名前変更・移動と、開いているタブの付け替え（E8。設計書 11.4 の 3、契約 docs/contracts/frontend.md 2.5、
 * docs/contracts/ipc.md 3.5）。
 *
 * 契約 2.5 の手順（beginMove → rename_entry → lock.commit／release）を 1 つにまとめる。E2 の名前変更・移動
 * （fileOps.ts の relocateEntry）と、E9 のリンク一括更新（updateLinks が true の移動）がこれを呼ぶ。
 * 確認ダイアログ・知らせ・ツリーの更新は呼び出し側が行う。
 *
 * - 移動元の配下で開いているタブ（読み込み中を含む）の保存を止め、実行中の保存の終わりを待ってから移動する。
 *   移動の間に始めようとした保存（自動保存・Ctrl+S・再試行・終了の保存）は待たされ、確定の後に新しいパスで始まる。
 *   失敗したら元のパスで始まる。入力は止めないので、未保存の内容・元に戻すの履歴は同じタブ（DocId）に残る。
 * - 保存の基準（指紋）は fingerprintAfterMove の規則で付け替える。タブの基準が移動直前のディスクの指紋と
 *   同じときだけ移動後の指紋にし、違えば（外部で変更されていた・競合中）元の基準を保つ（次の保存は競合になり、
 *   外部の内容を上書きしない）。
 * - 付け替えたノートは onRetargeted で知らせる（E6 の保存管理が、競合で受け取ったディスクの指紋を移動後のものに
 *   引き継ぐ）。確定と同じ同期の区間で呼ぶので、待たされていた保存が再開する前に届く。
 */
import type { Fingerprint, MovedNote, OpenNote, RenameResult, VaultPath } from "../ipc/generated/contract";
import { fingerprintAfterMove } from "../ipc/fingerprint";
import { ipc } from "../ipc/ipc";
import { sameVaultPath } from "../ipc/path";
import { hasUnsavedChanges } from "../stores/documents.svelte";
import { beginMove, type RelocateContext } from "../stores/relocate";
import type { DocId } from "../stores/tabs.svelte";

/** 付け替えたタブ（読み込み済みで、Rust が移動したと返したノート）。 */
export interface RetargetedNote {
  readonly docId: DocId;
  /** 移動前・移動後のパスと、移動の直前・直後のディスクの指紋。 */
  readonly moved: MovedNote;
}

export interface MoveEntryRequest {
  readonly from: VaultPath;
  readonly to: VaultPath;
  /** リンクも書き換えるか（E9）。E2 の名前変更・移動は false。 */
  readonly updateLinks: boolean;
}

export interface MoveEntryOptions {
  /** rename_entry の IPC（省くと本物）。 */
  readonly renameEntry?: typeof ipc.renameEntry;
  /** 付け替えを確定した直後に、付け替えたノートごとに呼ぶ（確定できなかったときは呼ばない）。 */
  readonly onRetargeted?: (note: RetargetedNote) => void;
  /**
   * rename_entry に渡す openNotes を集める（省くと collectOpenNotes）。E9 は、渡した時点の本文を覚えて
   * その後の編集を追うために、ここで本文の控えを取る（rename_entry を呼ぶ直前に同期で呼ぶ）。
   */
  readonly collectOpenNotes?: (ctx: RelocateContext) => OpenNote[];
}

export type MoveEntryResult =
  /** 移動し、タブを付け替えた。retargeted は付け替えたタブのうち読み込み済みのもの。 */
  | { readonly ok: true; readonly result: RenameResult; readonly retargeted: readonly RetargetedNote[] }
  /** 移動元・移動先で、別の移動・別名で保存が進行中（何もしていない）。 */
  | { readonly ok: false; readonly reason: "busy" }
  /** 移動先（配下を含む）を別のタブで開いている（何もしていない）。 */
  | { readonly ok: false; readonly reason: "target-open"; readonly otherDocId: DocId }
  /**
   * 待つ間に Vault が切り替わった。moved が true なら、旧 Vault では移動が済んでいる
   * （新しい Vault のタブ・ツリーには当てはめない）。
   */
  | { readonly ok: false; readonly reason: "vault-changed"; readonly moved: boolean }
  /** rename_entry が失敗した（パスは変えずに予約を解いた）。 */
  | { readonly ok: false; readonly reason: "failed"; readonly error: unknown };

/** rename_entry に渡す、タブで開いているすべてのノート（契約 ipc.md 3.5。パスは移動前）。 */
export function collectOpenNotes(ctx: RelocateContext): OpenNote[] {
  return ctx.tabs.tabs.map((t) => {
    const doc = ctx.documents.get(t.docId);
    const dirty = doc !== null && hasUnsavedChanges(doc);
    return { path: doc?.path ?? t.path, unsavedText: dirty ? ctx.editor.getText(t.docId) : null };
  });
}

/**
 * 【E2・E9】from を to へ移動し（ファイルでもフォルダでもよい）、移動したノートを開いているタブのパスと指紋を付け替える。
 * 確認ダイアログで了承を得た後に呼ぶ（待つ間は保存を止めるので、確認の間は呼ばない。契約 2.5）。
 */
export async function moveEntry(
  ctx: RelocateContext,
  request: MoveEntryRequest,
  options: MoveEntryOptions = {},
): Promise<MoveEntryResult> {
  const { from, to, updateLinks } = request;
  const renameEntry = options.renameEntry ?? ipc.renameEntry;
  // ① 予約を取り、実行中の保存の終わりを待つ
  const begun = await beginMove(ctx, from, to);
  if (!begun.ok) {
    if (begun.reason === "target-open") return { ok: false, reason: "target-open", otherDocId: begun.otherDocId };
    if (begun.reason === "vault-changed") return { ok: false, reason: "vault-changed", moved: false };
    return { ok: false, reason: "busy" };
  }
  const lock = begun.lock;
  try {
    // ② 移動。この間の保存は始まらず、待たされる
    let result: RenameResult;
    try {
      result = await renameEntry({ from, to, updateLinks, openNotes: (options.collectOpenNotes ?? collectOpenNotes)(ctx) });
    } catch (error) {
      return { ok: false, reason: "failed", error };
    }
    // ③ 確定：保存の基準を、移動直前の指紋と同じときだけ移動後の指紋にする
    const retargeted: RetargetedNote[] = [];
    const fingerprints = new Map<DocId, Fingerprint>();
    for (const docId of lock.docIds) {
      const doc = ctx.documents.get(docId);
      if (doc === null) continue; // 読み込み中・閉じられた
      const moved = result.moved.find((m) => sameVaultPath(m.from, doc.path));
      if (moved === undefined) continue; // ディスクに無かった（消失中のノートなど）。パスだけ付け替える
      fingerprints.set(docId, fingerprintAfterMove(doc.fingerprint, moved));
      retargeted.push({ docId, moved });
    }
    if (!lock.commit(fingerprints)) return { ok: false, reason: "vault-changed", moved: true };
    if (options.onRetargeted) {
      for (const note of retargeted) {
        // 予約の間に閉じられたノートには知らせない
        if (ctx.documents.get(note.docId) !== null) options.onRetargeted(note);
      }
    }
    return { ok: true, result, retargeted };
  } finally {
    // 確定していなければパスを変えずに予約を解く（確定の後は何もしない）
    lock.release();
  }
}
