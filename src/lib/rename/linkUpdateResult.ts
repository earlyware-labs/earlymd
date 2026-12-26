/**
 * リンク一括更新の結果の示し方と「もう一度試す」（E9。設計書 11.4 の手順 5）。
 *
 * rename_entry（updateLinks が true）の結果を受け取り、開いているノートに当てはめ、
 * 書き換えなかったノートがあれば一覧（LinkUpdateDialog）に出す。すべて書き換えたら知らせるだけ。
 * 件数は「書き換えたノートの数」で示し、preview_rename の件数（変更対象を指すリンクの数）とは比べない。
 */
import type { LinkUpdateReport, VaultPath } from "../ipc/generated/contract";
import { ipc } from "../ipc/ipc";
import { vaultPathKey } from "../ipc/path";
import type { ShellContext } from "../shell/context";
import { describeError } from "../shell/labels";
import {
  applyLinkUpdateReport,
  conflictCopyLabel,
  retryLinkUpdate,
  type LinkUpdateOutcome,
  type LinkUpdateProblem,
  type OpenNoteTracker,
} from "./linkUpdate";
import { linkUpdateDialog, type LinkUpdateDialogStore } from "./linkUpdateStore.svelte";

export interface LinkUpdateUiContext extends Pick<ShellContext, "tabs" | "documents" | "editor" | "notify"> {
  /** 結果の一覧（省くとアプリ全体のもの）。 */
  readonly results?: LinkUpdateDialogStore;
  /** update_links の IPC（省くと本物）。 */
  readonly updateLinks?: typeof ipc.updateLinks;
}

/** 書き換えたノートの数の要約（preview_rename の件数とは別のもの）。 */
export function summarizeOutcome(rewritten: number, edited: number): string {
  if (rewritten === 0 && edited === 0) return "リンクを書き換えたノートはありません。";
  const parts: string[] = [];
  if (rewritten > 0) parts.push(`${rewritten} 個のノートを書き換えて保存しました`);
  if (edited > 0) parts.push(`開いている ${edited} 個のノートをエディタ上で書き換えました（自動保存で保存します。元に戻すで戻せます）`);
  return `リンクの書き換え：${parts.join("。")}。`;
}

/** 前の一覧から retried を除き、新しい問題を足す（同じノートは新しい方だけ）。 */
function mergeProblems(
  previous: readonly LinkUpdateProblem[],
  retried: readonly VaultPath[],
  fresh: readonly LinkUpdateProblem[],
): LinkUpdateProblem[] {
  const drop = new Set(retried.map(vaultPathKey));
  for (const p of fresh) drop.add(vaultPathKey(p.path));
  return [...previous.filter((p) => !drop.has(vaultPathKey(p.path))), ...fresh];
}

/**
 * rename_entry の linkUpdate を当てはめて示す。from・to は移動前・移動後のパス。tracker は openNotes を集めたもの。
 * 書き換えなかったノート・外部の内容を競合コピーに残したノートがあれば一覧を出し、無ければ知らせるだけ。
 */
export function presentLinkUpdate(
  ctx: LinkUpdateUiContext,
  from: VaultPath,
  to: VaultPath,
  report: LinkUpdateReport,
  tracker: OpenNoteTracker,
): LinkUpdateOutcome {
  const outcome = applyLinkUpdateReport(ctx, report, tracker);
  const summary = summarizeOutcome(outcome.rewritten.length, outcome.edited.length);
  if (outcome.problems.length === 0 && outcome.conflictCopies.length === 0) {
    ctx.notify("info", summary);
    return outcome;
  }
  const results = ctx.results ?? linkUpdateDialog;
  results.showResult(
    {
      from,
      to,
      vaultGeneration: ctx.tabs.vaultGeneration,
      summary,
      problems: outcome.problems,
      conflictCopies: outcome.conflictCopies,
      running: false,
      error: null,
    },
    (paths) => void retryFromResult(ctx, results, from, to, paths),
  );
  return outcome;
}

/** 一覧の「もう一度試す」。選んだノートについて update_links を呼び、一覧を書き換える。 */
export async function retryFromResult(
  ctx: LinkUpdateUiContext,
  results: LinkUpdateDialogStore,
  from: VaultPath,
  to: VaultPath,
  paths: readonly VaultPath[],
): Promise<void> {
  const view = results.result;
  if (view === null || view.from !== from || view.to !== to || view.running) return;
  if (view.vaultGeneration !== ctx.tabs.vaultGeneration) {
    results.closeResult();
    return;
  }
  results.updateResult(from, to, (v) => ({ ...v, running: true, error: null }));
  const r = await retryLinkUpdate(ctx, { from, to, notes: paths }, ctx.updateLinks ?? ipc.updateLinks);
  if (!r.ok) {
    if (r.reason === "vault-changed") {
      results.updateResult(from, to, () => null);
      return;
    }
    results.updateResult(from, to, (v) => ({ ...v, running: false, error: `もう一度試せませんでした：${describeError(r.error)}` }));
    return;
  }
  const summary = summarizeOutcome(r.outcome.rewritten.length, r.outcome.edited.length);
  let allDone = false;
  results.updateResult(from, to, (v) => {
    const problems = mergeProblems(v.problems, paths, r.outcome.problems);
    allDone = problems.length === 0;
    if (allDone) return null;
    const conflictCopies = [...(v.conflictCopies ?? []), ...r.outcome.conflictCopies];
    return { ...v, summary, problems, conflictCopies, running: false, error: null };
  });
  // 残りが無くなって一覧を閉じたら、結果を知らせる（待つ間に利用者が閉じていたら、残りの有無によらず知らせる）
  if (allDone || results.result === null) {
    const left = r.outcome.problems;
    const copies = r.outcome.conflictCopies.map(conflictCopyLabel);
    if (left.length === 0 && copies.length === 0) ctx.notify("info", summary);
    else if (left.length === 0) ctx.notify("warning", summary, { details: copies });
    else
      ctx.notify("warning", `${summary}次のノートは書き換えていません`, {
        details: [...left.map((p) => `${p.path}：${p.reasons.map((r) => r.message).join("／")}`), ...copies],
      });
  }
}
