// VaultPath の比較の規則（Rust の `VaultPath` の PartialEq・Hash・Ord と同じ）。
// 文字列は表示用の綴りのまま持ち、比べるときだけキーにする（docs/contracts/ipc.md 3.1）。

import type { VaultPath } from "./generated/contract";

/**
 * 比較用のキー。1 文字ずつ Unicode の小文字にする（前後の文字によらない。
 * `String.prototype.toLowerCase` を文字列全体にかけると Σ が語末で ς になり、Rust と食い違う）
 */
export function vaultPathKey(path: VaultPath): string {
  let key = "";
  for (const ch of path) {
    key += ch.toLowerCase();
  }
  return key;
}

/** 同じパスか（大文字・小文字を区別しない） */
export function sameVaultPath(a: VaultPath, b: VaultPath): boolean {
  return vaultPathKey(a) === vaultPathKey(b);
}

/** 並べ替え用の比較（キーの UTF-16 の順。Rust の Ord とは文字の順の数え方が違うので、表示の並びにだけ使う） */
export function compareVaultPath(a: VaultPath, b: VaultPath): number {
  const ka = vaultPathKey(a);
  const kb = vaultPathKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}
