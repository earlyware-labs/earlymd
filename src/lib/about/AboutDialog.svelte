<script lang="ts">
  // 「このアプリについて」画面（N-10、設計書 14 章）。
  // ライセンス一覧は、製品ビルドの中で作った本文を仮想モジュール virtual:earlymd-licenses として埋め込む
  // （scripts/licenses/plugin.ts）。実行時にファイルを読みに行かない（ファイル操作は Rust 側だけで行う決まり。設計書 6.2）。
  // 一覧は約 450 KB あるので、起動を軽くするため別の塊（exe に同梱される）に分け、初めて開いたときに読み込む。
  // EarlyMD 自身の著作権の表示とライセンス（MIT。LC1）は見出しの下に出し、MIT の本文は一覧の先頭の節で読める
  // （LICENSES.txt と同じ。scripts/licenses/render.ts の renderOwnLicense）。
  import { APP_NAME, APP_DISPLAY_VERSION, APP_LICENSE, COPYRIGHT_DISPLAY } from "../appInfo";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  let dialog: HTMLDialogElement | undefined = $state();
  let licensesText: string | null = $state(null);

  async function loadLicenses(): Promise<void> {
    try {
      const module = await import("virtual:earlymd-licenses");
      licensesText = module.default;
    } catch (e) {
      licensesText = `ライセンス一覧を読み込めなかった：${String(e)}`;
    }
  }

  $effect(() => {
    if (dialog === undefined) {
      return;
    }
    if (open && !dialog.open) {
      dialog.showModal();
      if (licensesText === null) {
        void loadLicenses();
      }
    } else if (!open && dialog.open) {
      dialog.close();
    }
  });
</script>

<dialog bind:this={dialog} aria-labelledby="about-title" onclose={() => (open = false)}>
  <header>
    <h2 id="about-title">{APP_NAME}</h2>
    <p>版 {APP_DISPLAY_VERSION}</p>
    <p>{COPYRIGHT_DISPLAY}</p>
    <p>{APP_LICENSE} ライセンスで提供しています（本文は下の一覧の先頭）。</p>
  </header>
  <h3>ライセンス（EarlyMD 自身と、利用しているライブラリ）</h3>
  <pre>{licensesText ?? "読み込み中…"}</pre>
  <footer>
    <button type="button" class="btn btn-outline" onclick={() => (open = false)}>閉じる</button>
  </footer>
</dialog>

<style>
  dialog {
    width: min(48rem, 90vw);
    max-height: 85vh;
    padding: 24px;
    box-sizing: border-box;
    /* モーダル：角丸 12px・影（ダークは shadow.dark）。枠はほかのダイアログと同じ（DS3） */
    border: 1px solid var(--border);
    border-radius: 12px;
    box-shadow: var(--shadow-modal);
    flex-direction: column;
    gap: 0.75rem;
    background: var(--raised);
    color: var(--fg);
  }
  dialog[open] {
    display: flex;
  }
  h2,
  h3,
  p {
    margin: 0;
  }
  /* タイトル：留紺の bold（モーダルのタイトル。大きさは下の FS1 の値）。小見出し：千歳緑の 15px bold（H4）。DS3 */
  h2 {
    color: var(--heading);
    font-size: 16px; /* FS1 の表のダイアログの見出し 16px（18px から。設計書 12.11.9） */
    line-height: 1.3;
  }
  h3 {
    color: var(--subheading);
    font-size: 15px;
    line-height: 1.4;
  }
  pre {
    flex: 1;
    min-height: 0;
    margin: 0;
    padding: 0.5rem;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 4px;
    font-family: var(--font-mono);
    font-size: 13px; /* コードの字 13px（DS3） */
    white-space: pre-wrap;
  }
  footer {
    display: flex;
    justify-content: flex-end;
  }
</style>
