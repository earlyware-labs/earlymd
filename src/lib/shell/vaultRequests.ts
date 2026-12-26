/**
 * Vault のウィンドウへの頼みの処理（設計書 12.6.2・12.6.6・12.6.13。FM1）。
 *
 * Rust は頼み（openNote・openVault・createNote）を列に積んで `window-requests` を送る。画面は列を受け取って順に行い、
 * 頼みごとに結果（opened・cancelled・failed・stale）を必ず返す（report_vault_window_request）。
 */
import { findHeading } from "../editor/links/activate";
import type { VaultPath, VaultWindowRequest, WindowRequestOutcome } from "../ipc/generated/contract";
import { ipc, isIpcError, onEvent } from "../ipc/ipc";
import { sharedShellContext, type ShellContext } from "./context";
import { describeError } from "./labels";
import { openNote } from "./openNote";
import { openVaultForRequest, workspace } from "./workspace.svelte";

let queue: Promise<void> = Promise.resolve();

async function report(id: number, outcome: WindowRequestOutcome, ctx: ShellContext): Promise<void> {
  try {
    await ipc.reportVaultWindowRequest(id, outcome);
  } catch (e) {
    ctx.notify("warning", `頼みの結果を返せませんでした：${describeError(e)}`);
  }
}

/** 頼み 1 つを行い、結果を返す */
export async function handleVaultRequest(request: VaultWindowRequest, ctx: ShellContext = sharedShellContext()): Promise<WindowRequestOutcome> {
  switch (request.kind) {
    case "openVault": {
      const outcome = await openVaultForRequest(request.path, ctx);
      await report(request.id, outcome, ctx);
      return outcome;
    }
    case "openNote": {
      if (workspace.vault?.session !== request.session) {
        ctx.notify("warning", `開けませんでした。もう一度開いてください：${request.path}`);
        await report(request.id, "stale", ctx);
        return "stale";
      }
      // 引き継ぎ（handOver）は持ち主の確かめを通す（ファイルモードのタブは結果を待っている）
      const openCtx: ShellContext = request.handOver ? withoutOwnerCheck(ctx) : ctx;
      const r = await openNote(request.path, undefined, openCtx);
      if (r.ok && request.heading !== null && request.heading.trim() !== "") {
        const found = findHeading(ctx.editor.getOutline(r.docId) ?? [], request.heading);
        if (found === null) ctx.notify("info", `見出しが見つかりません：#${request.heading}`);
        else ctx.editor.reveal(r.docId, { line: found.line });
      }
      const outcome: WindowRequestOutcome = r.ok || r.reason === "file-mode" ? "opened" : "failed";
      await report(request.id, outcome, ctx);
      return outcome;
    }
    case "createNote": {
      if (workspace.vault?.session !== request.session) {
        ctx.notify("warning", `作れませんでした。もう一度試してください：${request.path}`);
        await report(request.id, "stale", ctx);
        return "stale";
      }
      // 同じパスのタブがあれば作らない（外部で削除されて内容を残したタブなど。設計書 12.6.13）
      const existing = ctx.tabs.findByPath(request.path);
      if (existing !== null) {
        ctx.tabs.activate(existing.docId);
        ctx.notify("warning", "そのノートはタブで開いています。そのタブの「元の場所に作り直す」を使ってください");
        await report(request.id, "failed", ctx);
        return "failed";
      }
      // 作る間は Vault の切り替えを始めさせない（切り替えた後の Vault にファイルを作らないため）。
      // 切り替えの途中なら、この頼みは前の Vault のものなので作らない
      if (workspace.busy) {
        ctx.notify("warning", `ノート保管フォルダの切り替え中のため作りませんでした。もう一度試してください：${request.path}`);
        await report(request.id, "stale", ctx);
        return "stale";
      }
      workspace.setBusy(true);
      try {
        let created: VaultPath;
        try {
          created = await ipc.createNote(request.path);
        } finally {
          workspace.setBusy(false);
        }
        // 作る間に Vault を切り替えたら、新しい Vault のタブは開かない
        if (workspace.vault?.session !== request.session) {
          await report(request.id, "stale", ctx);
          return "stale";
        }
        const r = await openNote(created, undefined, ctx);
        const outcome: WindowRequestOutcome = r.ok ? "opened" : "failed";
        await report(request.id, outcome, ctx);
        return outcome;
      } catch (e) {
        ctx.notify(
          "error",
          isIpcError(e, "alreadyExists") ? "同じ名前のファイルがあります" : `ノートを作れませんでした：${describeError(e)}`,
        );
        await report(request.id, "failed", ctx);
        return "failed";
      }
    }
  }
}

function withoutOwnerCheck(ctx: ShellContext): ShellContext {
  const rest: ShellContext = { ...ctx };
  delete (rest as { ownedByFileMode?: unknown }).ownedByFileMode;
  return rest;
}

/** 頼みの列を受け取って順に行う（重ならないよう順に） */
export function processVaultRequests(
  ctx: ShellContext = sharedShellContext(),
  requests?: readonly VaultWindowRequest[],
): Promise<void> {
  queue = queue.then(async () => {
    let list: readonly VaultWindowRequest[];
    if (requests !== undefined) {
      list = requests;
    } else {
      try {
        list = await ipc.takeVaultWindowRequests();
      } catch (e) {
        ctx.notify("error", `ほかのウィンドウからの頼みを受け取れませんでした：${describeError(e)}`);
        return;
      }
    }
    for (const r of list) {
      await handleVaultRequest(r, ctx);
    }
  });
  return queue;
}

/** 起動のときに受け取る頼み（最後の Vault を開くより前。openVault があれば最後の Vault の代わりにそれを開く） */
export async function takeInitialVaultRequests(): Promise<readonly VaultWindowRequest[]> {
  try {
    return await ipc.takeVaultWindowRequests();
  } catch {
    return [];
  }
}

let ready = false;

/**
 * window-requests を受け取る（起動の初期化より先に購読する）。初期化が終わるまで（markVaultRequestsReady）の合図は
 * 覚えておくだけにし、終わったら列を取り直す（取りこぼさず、最後の Vault の復元と順に行う）
 */
export async function listenVaultRequests(): Promise<void> {
  await onEvent("window-requests", () => {
    // 初期化の前の合図は捨ててよい（markVaultRequestsReady で列を取り直す）
    if (ready) void processVaultRequests();
  });
}

/** 起動の初期化が終わった：以後の合図はすぐ処理し、待っていた分も列を取り直して処理する */
export function markVaultRequestsReady(ctx: ShellContext = sharedShellContext()): Promise<void> {
  ready = true;
  return processVaultRequests(ctx);
}

/** テスト用 */
export function resetVaultRequestsForTest(): void {
  ready = false;
}
