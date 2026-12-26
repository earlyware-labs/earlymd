/**
 * 確認ダイアログ（E1）。askConfirm で尋ね、ConfirmDialog.svelte が表示する。
 * 一度に 1 つだけ出す。出している間に次を尋ねたら、前のものを取りやめた（false）扱いにする。
 */

export interface ConfirmRequest {
  readonly title: string;
  readonly message: string;
  readonly details?: readonly string[];
  /** 続けるボタンの文言（既定は「続ける」）。 */
  readonly confirmLabel?: string;
  /** 取りやめるボタンの文言（既定は「キャンセル」）。 */
  readonly cancelLabel?: string;
  /** 続けると内容が失われる操作か（ボタンを警告の色にする）。 */
  readonly danger?: boolean;
}

interface Pending {
  readonly request: ConfirmRequest;
  readonly resolve: (ok: boolean) => void;
}

export class ConfirmStore {
  #pending = $state.raw<Pending | null>(null);

  get current(): ConfirmRequest | null {
    return this.#pending?.request ?? null;
  }

  /**
   * 尋ねる。signal を渡すと、中断されたときにこの確認を取り下げて false で終える
   * （E7：リンクの操作の途中で Vault が切り替わったとき）。
   */
  ask(request: ConfirmRequest, signal?: AbortSignal): Promise<boolean> {
    this.#pending?.resolve(false);
    this.#pending = null;
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const pending: Pending = { request, resolve };
      this.#pending = pending;
      signal?.addEventListener(
        "abort",
        () => {
          if (this.#pending !== pending) return;
          this.#pending = null;
          resolve(false);
        },
        { once: true },
      );
    });
  }

  answer(ok: boolean): void {
    const p = this.#pending;
    this.#pending = null;
    p?.resolve(ok);
  }
}

export const confirmDialog = new ConfirmStore();

export function askConfirm(request: ConfirmRequest, signal?: AbortSignal): Promise<boolean> {
  return confirmDialog.ask(request, signal);
}
