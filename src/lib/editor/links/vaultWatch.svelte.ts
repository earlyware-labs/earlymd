// リンクの操作が、クリックしたときの Vault のまま続いているかを確かめるための目印。
//
// token は「Vault の世代」で、切り替え中は null。クリックのときに覚え、各 await の後と、ノートの作成・添付を開く・
// 場所を開く・ノートを開くの直前に、同じ値のままか確かめる。変わったら（切り替えが始まった・終わった）、
// 保留中の候補選択・確認も取り消す（onChange で知らせる）。

export interface VaultWatch {
  /** 今の Vault の世代。切り替え中は null。 */
  readonly token: () => number | null;
  /** token が変わったら呼ぶ。戻り値を呼ぶと止める。 */
  readonly onChange: (listener: () => void) => () => void;
}

/**
 * read（反応する状態を読む関数）の値の変化を $effect で見張る VaultWatch を作る。起動時に 1 回だけ作る
 * （editorSetup.ts）。戻り値の stop で見張りを止める。
 */
export function createVaultWatch(read: () => number | null): VaultWatch & { readonly stop: () => void } {
  // 聞き手の一覧は画面に出さないので、反応する状態にしない
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  const listeners = new Set<() => void>();
  let last = read();
  const stop = $effect.root(() => {
    $effect(() => {
      const now = read();
      if (now === last) return;
      last = now;
      for (const l of [...listeners]) l();
    });
  });
  return {
    token: read,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop,
  };
}
