<!--
  S4 の検証用パネル（開発ビルドだけで表示する。App.svelte で import.meta.env.DEV のときだけ描画）
  どのボタンを押しても、ページ移動・新しいウィンドウが起きないことを確かめる。
  手順は S4 の記録。
-->
<script lang="ts">
  const EXTERNAL_URL = "https://example.com/";
  const FILE_URL = "file:///C:/Windows/win.ini";

  let result = $state("（まだ操作していない）");

  function report(action: string, detail: string): void {
    result = `${new Date().toLocaleTimeString()} ${action}：${detail}`;
  }

  function navigateExternal(): void {
    location.href = EXTERNAL_URL;
    report("外部 URL へ移動", "location.href を設定した（画面がこのままなら阻止できている）");
  }

  function navigateFile(): void {
    location.href = FILE_URL;
    report("file: へ移動", "location.href を設定した（画面がこのままなら阻止できている）");
  }

  function openWindow(): void {
    const opened = window.open(EXTERNAL_URL);
    report("window.open", opened === null ? "null が返った（拒否された）" : "ウィンドウが返った（失敗）");
  }

  // ダウンロードの検証用。ファイル名に S4_DOWNLOAD_PREFIX を付け、ダウンロードフォルダーに
  // できていないことを確かめる
  const S4_DOWNLOAD_PREFIX = "s4-download-check";

  function downloadBlob(): void {
    const blob = new Blob(["S4 download check"], { type: "text/plain" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = `${S4_DOWNLOAD_PREFIX}-blob.txt`;
    document.body.append(link);
    link.click();
    link.remove();
    // すぐに解放するとダウンロードの開始前に消えうるので、少し待つ
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    report("Blob のダウンロード", "download 属性付きリンクを押した（保存されなければ阻止できている）");
  }

  function openSameOriginWindow(): void {
    const opened = window.open("/");
    report(
      "window.open（自分のページ）",
      opened === null ? "null が返った（拒否された）" : "ウィンドウが返った（失敗）",
    );
  }
</script>

<section aria-label="S4 検証用">
  <h2>S4 検証用（開発ビルドだけに表示）</h2>
  <div class="buttons">
    <button type="button" onclick={navigateExternal}>外部 URL へ移動</button>
    <button type="button" onclick={openWindow}>window.open（外部 URL）</button>
    <button type="button" onclick={openSameOriginWindow}>window.open（自分のページ）</button>
    <button type="button" onclick={navigateFile}>file: へ移動</button>
    <!-- 検証用の外部リンク。押しても開かないことを確かめる -->
    <a href={EXTERNAL_URL} target="_blank" rel="noreferrer">target=_blank のリンク</a>
    <a href={EXTERNAL_URL}>通常のリンク（外部）</a>
    <a href={FILE_URL}>file: のリンク</a>
  </div>
  <div class="buttons">
    <!-- ダウンロードの検証用。どれも保存ダイアログ・ファイルの生成が起きないことを確かめる -->
    <a href="/index.html" download="{S4_DOWNLOAD_PREFIX}-same-origin.html">download 属性付きリンク（自分のページ）</a>
    <button type="button" onclick={downloadBlob}>Blob をダウンロード</button>
    <a href="data:text/plain,S4%20download%20check" download="{S4_DOWNLOAD_PREFIX}-data.txt">data: のダウンロード</a>
  </div>
  <p>結果：{result}</p>
</section>

<style>
  section {
    margin-top: 2rem;
    padding: 1rem;
    border: 2px dashed #c00;
  }
  .buttons {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    margin-bottom: 0.5rem;
  }
</style>
