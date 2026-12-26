/**
 * Vault の切り替え中の目印（E1）。
 *
 * 切り替えを始めてから（未保存の確認より前から）、古い Vault のタブ・保存状態を消す（resetWorkspace）まで立てる。
 * 立っている間は、古い Vault の内容を変える操作を止める（確認の後の変更が、確認なしに消えないようにするため）。
 * - 画面：エディタ・タブ・ペインを inert にする（Shell.svelte・EditorHost.svelte）
 * - ノートを開く（openNote）：開かずに知らせる
 * - API による編集（applyEdits）：エディタの包み（editorSetup.ts）が当てはめずに断る
 * - 画面全体の操作：保存（note.save）以外は実行しない（startup.ts の判定）
 * それでもすり抜けた変更（入力の取りこぼしなど）は、workspace.svelte.ts が保存の後にタブと編集の版を比べて見つけ、
 * 未保存の確認からやり直す。
 */

class VaultSwitching {
  #active = $state(false);

  /** Vault を切り替えている途中か（古い Vault を変える操作を止める）。 */
  get active(): boolean {
    return this.#active;
  }

  /** 【workspace.svelte.ts だけ】 */
  set(active: boolean): void {
    this.#active = active;
  }
}

export const vaultSwitching = new VaultSwitching();
