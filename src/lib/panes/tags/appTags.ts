/**
 * アプリで使うタグペインの状態（E4）。ペインのタブを切り替えて部品が作り直されても、選択と開いた階層を保つ。
 * 並び順（TS2。設計書 12.9.5）は Vault ごとの状態の tagSortOrder に保存し、Vault を開いたときに戻す。
 */
import { ipc } from "../../ipc/ipc";
import { describeError } from "../../shell/labels";
import { openNote } from "../../shell/openNote";
import { onVaultLifecycle, updateVaultState, workspace } from "../../shell/workspace.svelte";
import { indexCache } from "../../stores/indexCache.svelte";
import { TagsState } from "./tagsState.svelte";

export const tagsPane = new TagsState({
  cache: indexCache,
  getTags: () => ipc.getTags(),
  openNote: (path) => openNote(path),
  describeError,
  persistOrder: (order) => {
    updateVaultState({ tagSortOrder: order }).catch(() => {
      // 並び順は見た目だけなので、保存できなくても知らせない（設計書 12.9.5）
    });
  },
});

/**
 * 【E1 の起動処理で 1 回】タグのペインの並び順を Vault の開閉につなぐ。Vault を閉じた・開き始めた・開けなかったら既定に戻し
 * （前の一覧も捨てる）、Vault ごとの状態を読み終えたら保存されていた並び順にする。戻り値を呼ぶとやめる。
 */
export function installTagsOrder(state: TagsState = tagsPane): () => void {
  // Vault を開いた後に呼ばれた場合（テストなど）は、読み込んだ状態から始める
  const restored = workspace.restoredVaultState;
  if (workspace.vault !== null && workspace.vaultStateReady && restored !== null) state.restoreSortOrder(restored.tagSortOrder);
  return onVaultLifecycle({
    closed: () => state.resetForVault(),
    opening: () => state.resetForVault(),
    failed: () => state.resetForVault(),
    stateLoaded: (s) => state.restoreSortOrder(s.tagSortOrder),
  });
}

let watching = false;

/** 一覧の取り直しを始める（最初の取り付けで 1 回だけ。以後はアプリの終わりまで続ける）。 */
export function ensureTagsWatch(): void {
  if (watching) return;
  watching = true;
  tagsPane.watch();
}
