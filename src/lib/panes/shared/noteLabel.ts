/**
 * ペイン（検索・タグ・バックリンク）でノートを示すときの文言（E3・E4・E5 の共通）。
 * 表示は Svelte のテキストとして描画する（HTML として描画しない）。
 */
import type { VaultPath } from "../../ipc/generated/contract";

/** ノートの名前（ファイル名から `.md` を除いたもの）。 */
export function noteTitle(path: VaultPath): string {
  const slash = path.lastIndexOf("/");
  const name = slash < 0 ? path : path.slice(slash + 1);
  return /\.md$/i.test(name) ? name.slice(0, -3) : name;
}

/** ノートのあるフォルダ（最上位なら空文字列）。 */
export function noteFolder(path: VaultPath): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}
