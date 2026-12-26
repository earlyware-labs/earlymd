// 最近開いたノート（`[[` の補完で上位に並べる。設計書 9.4、L-03）。
// アプリを起動している間だけ覚える（保存しない）。前面に出たノートを新しい順に持つ。
import type { VaultPath } from "../../ipc/generated/contract";
import { vaultPathKey } from "../../ipc/path";

const MAX_RECENT = 100;

export class RecentNotes {
  /** 比較用のキー。先頭ほど新しい */
  #keys: string[] = [];

  /** path を最も新しいものにする。 */
  record(path: VaultPath): void {
    const key = vaultPathKey(path);
    this.#keys = [key, ...this.#keys.filter((k) => k !== key)].slice(0, MAX_RECENT);
  }

  /** 新しい順の順位（0 が最新）。覚えていなければ null。 */
  rank(path: VaultPath): number | null {
    const i = this.#keys.indexOf(vaultPathKey(path));
    return i < 0 ? null : i;
  }

  /** Vault を切り替えたときに忘れる。 */
  clear(): void {
    this.#keys = [];
  }
}
