/**
 * 開いたタブへのノートの読み込み（契約は docs/contracts/frontend.md 3.7 の 1）。
 *
 * E1 の openNote が、tabs.open で新しいタブを作った（created が true）後に呼ぶ。read_note の応答を待つ間に、
 * そのノート・親フォルダが移動（beginMove）されたり、タブが閉じられたり、Vault が切り替わったりしうるので、
 * 応答を採用する前に次を確かめる。
 * - Vault の世代が変わっていれば、何もせずに終わる（vault-changed）。
 * - タブが閉じられていれば、何もせずに終わる（closed）。
 * - タブのパスが読んだパスと違う（移動が確定した）、または今まさに移動中なら、移動が終わるのを待って、
 *   タブの今のパスで読み直す。
 * どれにも当たらなければ、タブの今のパスで documents.register と editor.openDocument を行う。
 * 移動中のタブは beginMove の対象に含まれ、確定（commit）でタブのパスだけが付け替えられる（relocate.ts）。
 */
import type { RelocateContext } from "./relocate";
import type { DocId } from "./tabs.svelte";
import type { NoteContent, VaultPath } from "../ipc/generated/contract";
import { sameVaultPath } from "../ipc/path";

export type LoadTabResult =
  | { readonly ok: true; readonly path: VaultPath }
  | { readonly ok: false; readonly reason: "closed" | "vault-changed" }
  /** 読み込みに失敗した（移動とは関係なく）。E1 はタブを閉じて知らせる。 */
  | { readonly ok: false; readonly reason: "read-failed"; readonly error: unknown };

/** 【E1】タブにノートを読み込む。read は read_note の IPC（パスを受け取って読む）。 */
export async function loadTab(
  ctx: RelocateContext,
  docId: DocId,
  read: (path: VaultPath) => Promise<NoteContent>,
): Promise<LoadTabResult> {
  const gen = ctx.tabs.vaultGeneration;
  for (;;) {
    const tab = ctx.tabs.get(docId);
    if (ctx.tabs.vaultGeneration !== gen) return { ok: false, reason: "vault-changed" };
    if (!tab) return { ok: false, reason: "closed" };
    if (ctx.tabs.isRelocating(tab.path)) {
      await ctx.tabs.waitUntilNotRelocating(tab.path);
      continue;
    }
    const path = tab.path;
    let loaded: NoteContent | null = null;
    let error: unknown = null;
    try {
      loaded = await read(path);
    } catch (e) {
      error = e;
    }
    if (ctx.tabs.vaultGeneration !== gen) return { ok: false, reason: "vault-changed" };
    const now = ctx.tabs.get(docId);
    if (!now) return { ok: false, reason: "closed" };
    if (!sameVaultPath(now.path, path) || ctx.tabs.isRelocating(now.path)) continue; // 移動した・移動中：読み直す
    if (!loaded) return { ok: false, reason: "read-failed", error };
    ctx.documents.register(docId, { ...loaded, path: now.path });
    ctx.editor.openDocument(docId, { path: now.path, text: loaded.text, readOnly: loaded.readOnly !== null });
    return { ok: true, path: now.path };
  }
}
