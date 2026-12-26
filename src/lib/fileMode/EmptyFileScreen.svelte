<!--
  空のファイルモードのウィンドウ（設計書 12.6.6。最後のタブを閉じた後）。
  「ファイルを開く…」「新規作成」と説明を出す。ドロップでは開かない（画像のドロップのため Tauri のドロップの処理を
  切っており、画面にはファイルのパスが届かない）ので、そのことも説明に入れる。最初のフォーカスは「ファイルを開く…」。
-->
<script lang="ts">
  import { onMount } from "svelte";
  import { APP_NAME } from "../appInfo";
  import { runCommand } from "../shell/commands";

  let openButton: HTMLButtonElement | undefined = $state();

  onMount(() => {
    openButton?.focus();
  });

  /** ファイルを落としても何もしない（既定の動作でページが開かないようにする） */
  function ondragover(e: DragEvent): void {
    e.preventDefault();
  }

  function ondrop(e: DragEvent): void {
    e.preventDefault();
  }
</script>

<div class="empty" role="region" aria-label="ファイルを開いていません" {ondragover} {ondrop}>
  <h1>{APP_NAME}</h1>
  <div class="actions">
    <button type="button" class="btn btn-primary btn-lg" bind:this={openButton} onclick={() => void runCommand("file.open")}>
      ファイルを開く…（Ctrl+O）
    </button>
    <button type="button" class="btn btn-secondary btn-lg" onclick={() => void runCommand("note.new")}>新規作成（Ctrl+N）</button>
  </div>
  <p>.md ファイルをエクスプローラーでダブルクリックしても開けます。この画面にファイルを落としても開きません。「ファイルを開く…」を使ってください。</p>
</div>

<style>
  .empty {
    margin: auto;
    text-align: center;
    padding: 2rem;
    max-width: 36rem;
  }
  /* H1：留紺（ダークは胡粉）の bold・行の高さ 1.25（DS3。大きさは FS1 で 26px） */
  h1 {
    margin: 0 0 16px;
    color: var(--heading);
    font-size: 26px; /* FS1 の表の大きな字 26px（28px から。設計書 12.11.9） */
    line-height: 1.25;
  }
  .actions {
    display: flex;
    gap: 0.75rem;
    justify-content: center;
    flex-wrap: wrap;
  }
  p {
    margin-top: 1rem;
    color: var(--muted);
    font-size: 13px; /* 補足 13px（DS3） */
  }
</style>
