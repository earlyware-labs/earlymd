// 同名のノートの候補から 1 つ選ばせる（設計書 11.3 の 4、L-07）。LinkCandidateDialog.svelte が表示する。
// 一度に 1 つだけ出す。出している間に次を尋ねたら、前のものは取りやめた（null）扱いにする。
import type { VaultPath } from "../../ipc/generated/contract";

export interface CandidateRequest {
  /** リンク先の文字列（見出しを示すため） */
  readonly link: string;
  readonly candidates: readonly VaultPath[];
}

interface Pending {
  readonly request: CandidateRequest;
  readonly resolve: (path: VaultPath | null) => void;
}

export class CandidatePickerStore {
  #pending = $state.raw<Pending | null>(null);

  get current(): CandidateRequest | null {
    return this.#pending?.request ?? null;
  }

  /** 尋ねる。signal が中断されたら（Vault の切り替え）取り下げて null で終える。 */
  ask(request: CandidateRequest, signal?: AbortSignal): Promise<VaultPath | null> {
    this.#pending?.resolve(null);
    this.#pending = null;
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const pending: Pending = { request, resolve };
      this.#pending = pending;
      signal?.addEventListener(
        "abort",
        () => {
          if (this.#pending !== pending) return;
          this.#pending = null;
          resolve(null);
        },
        { once: true },
      );
    });
  }

  /** 選んだ（null なら取りやめ）。 */
  answer(path: VaultPath | null): void {
    const p = this.#pending;
    this.#pending = null;
    p?.resolve(path);
  }
}

export const candidatePicker = new CandidatePickerStore();
