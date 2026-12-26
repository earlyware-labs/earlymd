/**
 * ファイルモードのウィンドウの状態（設計書 12.6.6。FM1）。
 *
 * - session：ファイルモードのウィンドウの番号（`take_file_window_requests` が返す。`file-changed` の照合に使う）
 * - inVault：登録したファイルのうち、今の Vault の中のノート（帯と「Vault のウィンドウで開く」を出す）
 * - handingOver：Vault のウィンドウへの引き継ぎ中のファイル（パスのキー → 頼みの番号。結果を待つ）
 */
import { vaultPathKey } from "../ipc/path";

class FileWindowState {
  #session = $state(0);
  #inVault = $state<ReadonlySet<string>>(new Set());
  #handingOver = $state<ReadonlyMap<string, number | null>>(new Map());

  get session(): number {
    return this.#session;
  }

  setSession(session: number): void {
    this.#session = session;
  }

  /** 今の Vault の中のノートか */
  isInVault(path: string): boolean {
    return this.#inVault.has(vaultPathKey(path));
  }

  setInVault(paths: readonly string[]): void {
    this.#inVault = new Set(paths.map(vaultPathKey));
  }

  /** 引き継ぎ中か */
  isHandingOver(path: string): boolean {
    return this.#handingOver.has(vaultPathKey(path));
  }

  /** 引き継ぎの頼みの番号（引き継ぎ中でなければ undefined） */
  handOverId(path: string): number | null | undefined {
    return this.#handingOver.get(vaultPathKey(path));
  }

  startHandOver(path: string, id: number | null): void {
    // 置き換えで変化を知らせる（中身を直接変えない）ので、ふつうの Map でよい
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const next = new Map(this.#handingOver);
    next.set(vaultPathKey(path), id);
    this.#handingOver = next;
  }

  endHandOver(path: string): void {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const next = new Map(this.#handingOver);
    next.delete(vaultPathKey(path));
    this.#handingOver = next;
  }

  /** テスト用 */
  reset(): void {
    this.#session = 0;
    this.#inVault = new Set();
    this.#handingOver = new Map();
  }
}

export const fileWindow = new FileWindowState();
