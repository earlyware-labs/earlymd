/**
 * リンク一括更新のダイアログ（E9。設計書 11.4 の手順 2・5）。LinkUpdateDialog.svelte が表示する。
 *
 * - 確認（手順 2）：askRenameChoice で「リンクも書き換える／書き換えない／キャンセル」を尋ねる。
 *   件数が正確でない（再走査中・索引の作成中）・件数を確かめられなかったときは「リンクも書き換える」を選べない。
 * - 結果（手順 5）：showLinkUpdateResult で、書き換えなかったノートの一覧と「もう一度試す」を示す。
 *   外部の内容を競合コピーに残したノート（conflictCopies）も一覧に出す（F1）。
 *   一度に 1 つだけ出す（新しい結果が来たら置き換える）。
 */
import type { LinkUpdateConflictCopy, VaultPath } from "../ipc/generated/contract";
import type { ConfirmRequest } from "../shell/confirm.svelte";
import { groupProblems, type LinkUpdateProblem } from "./linkUpdate";

/** 確認の答え。rewrite：リンクも書き換えて移動、keep：書き換えずに移動、cancel：移動しない。 */
export type RenameChoice = "rewrite" | "keep" | "cancel";

export interface RenameChoiceRequest extends ConfirmRequest {
  /** 「リンクも書き換える」のボタンの文言。 */
  readonly rewriteLabel: string;
  /** 「リンクも書き換える」を選べない理由（選べるなら null）。 */
  readonly rewriteDisabledReason: string | null;
  /** 最初に選ばれている（フォーカスのある）ボタン。選べない rewrite なら cancel を使う。 */
  readonly defaultChoice: RenameChoice;
}

/** 結果の一覧（1 回の名前変更・移動ぶん）。 */
export interface LinkUpdateResultView {
  /** 移動前・移動後のパス（「もう一度試す」の update_links に渡す）。 */
  readonly from: VaultPath;
  readonly to: VaultPath;
  /** 開いたときの Vault の世代（切り替わったら閉じる）。 */
  readonly vaultGeneration: number;
  /** 見出しの下に出す結果の要約。 */
  readonly summary: string;
  readonly problems: readonly LinkUpdateProblem[];
  /** 外部の内容を競合コピーに残したノート（F1。省略は空）。 */
  readonly conflictCopies?: readonly LinkUpdateConflictCopy[];
  /** 「もう一度試す」を実行中か。 */
  readonly running: boolean;
  /** 直前の「もう一度試す」が失敗した理由（無ければ null）。 */
  readonly error: string | null;
}

interface PendingChoice {
  readonly request: RenameChoiceRequest;
  readonly resolve: (choice: RenameChoice) => void;
}

export class LinkUpdateDialogStore {
  #choice = $state.raw<PendingChoice | null>(null);
  #result = $state.raw<LinkUpdateResultView | null>(null);
  /** 「もう一度試す」の処理（LinkUpdateDialog から呼ぶ。showLinkUpdateResult で渡す）。 */
  #retry: ((paths: readonly VaultPath[]) => void) | null = null;

  get choice(): RenameChoiceRequest | null {
    return this.#choice?.request ?? null;
  }

  get result(): LinkUpdateResultView | null {
    return this.#result;
  }

  /** 尋ねる。出している間に次を尋ねたら、前のものはキャンセル扱いにする。 */
  ask(request: RenameChoiceRequest): Promise<RenameChoice> {
    this.#choice?.resolve("cancel");
    return new Promise((resolve) => {
      this.#choice = { request, resolve };
    });
  }

  answer(choice: RenameChoice): void {
    const p = this.#choice;
    this.#choice = null;
    if (p === null) return;
    // 選べない「リンクも書き換える」は選ばせない
    p.resolve(choice === "rewrite" && p.request.rewriteDisabledReason !== null ? "cancel" : choice);
  }

  /** 結果を出す（前の結果は置き換える）。retry は「もう一度試す」で選んだノートを受け取る。 */
  showResult(view: LinkUpdateResultView, retry: (paths: readonly VaultPath[]) => void): void {
    // 一覧のキーはノート（パスのキー）なので、同じノートの問題は 1 件にまとめておく
    this.#result = { ...view, problems: groupProblems(view.problems) };
    this.#retry = retry;
  }

  /** 出している結果を書き換える（同じ移動の結果のときだけ）。 */
  updateResult(from: VaultPath, to: VaultPath, update: (view: LinkUpdateResultView) => LinkUpdateResultView | null): void {
    const cur = this.#result;
    if (cur === null || cur.from !== from || cur.to !== to) return;
    const next = update(cur);
    this.#result = next === null ? null : { ...next, problems: groupProblems(next.problems) };
    if (this.#result === null) this.#retry = null;
  }

  retry(paths: readonly VaultPath[]): void {
    if (this.#result === null || this.#result.running || paths.length === 0) return;
    this.#retry?.(paths);
  }

  closeResult(): void {
    this.#result = null;
    this.#retry = null;
  }

  /** Vault の世代が変わっていたら結果を閉じる。 */
  closeIfVaultChanged(vaultGeneration: number): void {
    if (this.#result !== null && this.#result.vaultGeneration !== vaultGeneration) this.closeResult();
  }
}

export const linkUpdateDialog = new LinkUpdateDialogStore();

export function askRenameChoice(request: RenameChoiceRequest): Promise<RenameChoice> {
  return linkUpdateDialog.ask(request);
}
