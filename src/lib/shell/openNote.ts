/**
 * ノートを開く（契約は docs/contracts/frontend.md 3.2・3.7 の 1）。
 *
 * E2（ファイルツリー）・E3（検索）・E4（タグ）・E5（バックリンク・アウトライン）・E7（リンク）はこれを呼ぶ。
 *
 * 流れ：tabs.open(path)
 *   → blocked なら「移動中です」と知らせて終わる
 *   → 新しいタブなら loadTab（read_note → documents.register → editor.openDocument。移動・タブを閉じる・
 *     Vault の切り替えとの交錯は loadTab が扱う）。E1 は自分で documents.register を呼ばない
 *   → 読み込み中のタブをもう一度開いたときは、同じ読み込みの完了を待つ（読み込みは DocId と Vault の世代ごとに 1 つ）
 *   → そのタブがまだ前面なら editor.showDocument → 移動先（target）があれば editor.reveal
 *     （同じ読み込みを待つ呼び出しが複数あれば、呼んだ順に当てはめるので、最後の呼び出しの移動先が残る）
 */
import type { RevealTarget } from "../editor/api";
import type { VaultPath } from "../ipc/generated/contract";
import { loadTab, type LoadTabResult } from "../stores/loadTab";
import type { DocId, TabsStore } from "../stores/tabs.svelte";
import { sharedShellContext, type ShellContext } from "./context";
import { describeError } from "./labels";
import { vaultSwitching } from "./switching.svelte";
import { closeTabNow, syncEditor } from "./tabActions";

export type OpenNoteResult =
  | { readonly ok: true; readonly docId: DocId }
  /** switching：Vault を切り替え中（古い Vault にタブを足さない）。relocating：移動中。read-failed：読み込めなかった（タブは閉じて知らせた）。closed・vault-changed：読み込みの間にタブが閉じられた・Vault が切り替わった。 */
  | {
      readonly ok: false;
      /** file-mode：そのノートはファイルモードのタブが持っている（そちらを前面にした。設計書 12.6.10） */
      readonly reason: "switching" | "relocating" | "read-failed" | "closed" | "vault-changed" | "file-mode";
    };

/** 実行中の読み込み（タブのストアごと。鍵は「Vault の世代:DocId」）。 */
const loading = new WeakMap<TabsStore, Map<string, Promise<LoadTabResult>>>();

function loadingKey(tabsStore: TabsStore, docId: DocId): string {
  return `${tabsStore.vaultGeneration}:${docId}`;
}

/** 新しいタブの読み込みを始める。失敗したらタブを閉じて 1 回だけ知らせる。 */
function startLoading(ctx: ShellContext, docId: DocId): Promise<LoadTabResult> {
  let table = loading.get(ctx.tabs);
  if (table === undefined) {
    table = new Map();
    loading.set(ctx.tabs, table);
  }
  const key = loadingKey(ctx.tabs, docId);
  const run = (async () => {
    try {
      const loaded = await loadTab(ctx, docId, ctx.readNote);
      if (!loaded.ok && loaded.reason === "read-failed") {
        closeTabNow(ctx, docId);
        ctx.notify("error", `ノートを開けませんでした：${describeError(loaded.error)}`);
      }
      return loaded;
    } finally {
      table.delete(key);
    }
  })();
  table.set(key, run);
  return run;
}

/** 実行中の読み込み（無ければ null）。 */
function pendingLoad(ctx: ShellContext, docId: DocId): Promise<LoadTabResult> | null {
  return loading.get(ctx.tabs)?.get(loadingKey(ctx.tabs, docId)) ?? null;
}

/**
 * ノートを開いて前面に出す。既に開いていれば、そのタブを前面にする。
 * target を渡すと、開いた後にその位置へ移動する（検索結果・見出しへの移動）。
 */
export async function openNote(
  path: VaultPath,
  target?: RevealTarget,
  ctx: ShellContext = sharedShellContext(),
): Promise<OpenNoteResult> {
  if (vaultSwitching.active) {
    ctx.notify("info", `ノート保管フォルダを切り替えているため開けません：${path}`);
    return { ok: false, reason: "switching" };
  }
  // 持ち主の確かめ（設計書 12.6.10）：まだタブが無く、ファイルモードのタブがそのノートを持っていれば開かない
  if (ctx.ownedByFileMode !== undefined && ctx.tabs.findByPath(path) === null) {
    const generation = ctx.tabs.vaultGeneration;
    // 確かめられなければ開かない（ファイルモードのタブが持っているかもしれないため）
    const owned = await ctx.ownedByFileMode(path, true).catch(() => null);
    if (owned === null) {
      ctx.notify("warning", `ファイルモードで開いているかを確かめられないため、開きませんでした。もう一度開いてください：${path}`);
      return { ok: false, reason: "file-mode" };
    }
    if (owned) return { ok: false, reason: "file-mode" };
    if (ctx.tabs.vaultGeneration !== generation) return { ok: false, reason: "vault-changed" };
  }
  const opened = ctx.tabs.open(path);
  if (opened.docId === null) {
    ctx.notify("info", `移動中のため開けません。移動が終わってから開き直してください：${path}`);
    return { ok: false, reason: "relocating" };
  }
  const docId = opened.docId;
  const load = opened.created ? startLoading(ctx, docId) : ctx.editor.hasDocument(docId) ? null : pendingLoad(ctx, docId);
  if (load !== null) {
    const loaded = await load;
    if (!loaded.ok) return { ok: false, reason: loaded.reason };
  } else if (!ctx.editor.hasDocument(docId)) {
    // 読み込みを記録していないのにエディタに無い（起こらないはず）。開けたことにしない
    return { ok: false, reason: "closed" };
  }
  // 読み込みの間に、利用者が別のタブへ切り替えていれば前面にしない
  syncEditor(ctx);
  if (target !== undefined && ctx.tabs.activeDocId === docId) ctx.editor.reveal(docId, target);
  return { ok: true, docId };
}
