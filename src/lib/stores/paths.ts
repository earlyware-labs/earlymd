/**
 * 共有ストアが使うパスの判定（比較の規則は src/lib/ipc/path.ts の vaultPathKey に従う）。
 */
import type { VaultPath } from "../ipc/generated/contract";
import { vaultPathKey } from "../ipc/path";

/** `folder` 自身か、その配下のパスか（大文字・小文字を区別しない）。 */
export function isUnderVaultPath(path: VaultPath, folder: VaultPath): boolean {
  const p = vaultPathKey(path);
  const f = vaultPathKey(folder).replace(/\/+$/, "");
  return p === f || p.startsWith(`${f}/`);
}
