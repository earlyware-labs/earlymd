/**
 * 別名で保存の保存先のパス（E6）。パスの検証そのものは Rust が行う（設計書 6.2。違反は invalidPath）。
 * ここでは入力の表記を Vault からの相対パス（区切りは /）に揃えるだけ。
 */
import type { VaultPath } from "../../ipc/generated/contract";

/**
 * 入力を Vault からの相対パスにする。区切りの \ を / にし、先頭の / と ./ を除き、拡張子 .md が無ければ足す。
 * 空なら null。
 */
export function normalizeNotePath(input: string): VaultPath | null {
  let p = input.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  while (p.startsWith("/") || p.startsWith("./")) p = p.startsWith("/") ? p.slice(1) : p.slice(2);
  p = p.replace(/\/+$/, "");
  if (p === "") return null;
  const name = p.slice(p.lastIndexOf("/") + 1);
  if (name === "" || name === "." || name === "..") return null;
  return /\.md$/i.test(name) ? p : `${p}.md`;
}

/** 同じフォルダに「名前 (label).md」を作る候補。 */
export function suggestCopyPath(path: VaultPath, label: string): VaultPath {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const stem = /\.md$/i.test(name) ? name.slice(0, -3) : name;
  return `${dir}${stem} (${label}).md`;
}
