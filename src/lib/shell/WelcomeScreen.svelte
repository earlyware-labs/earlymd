<!--
  「Vault を開く」画面（設計書 12.3 の 3。最後に開いた Vault が無いとき）。
-->
<script lang="ts">
  import { APP_NAME } from "../appInfo";
  import { runCommand } from "./commands";
  import { workspace } from "./workspace.svelte";
</script>

<div class="welcome">
  <h1>{APP_NAME}</h1>
  <p>ノート保管フォルダ（Markdown のノートを入れたフォルダ）を開いてください。</p>
  <button type="button" class="btn btn-primary btn-lg" disabled={workspace.busy} onclick={() => void runCommand("vault.open")}>
    {workspace.busy ? "開いています…" : "ノート保管フォルダを開く…"}
  </button>
</div>

<style>
  .welcome {
    margin: auto;
    text-align: center;
    padding: 2rem;
  }
  /* H1：留紺（ダークは胡粉）の bold・行の高さ 1.25（DS3。大きさは FS1 で 26px） */
  h1 {
    margin: 0 0 8px;
    color: var(--heading);
    font-size: 26px; /* FS1 の表の大きな字 26px（28px から。設計書 12.11.9） */
    line-height: 1.25;
  }
  p {
    color: var(--muted);
  }
  .btn {
    margin-top: 0.5rem;
  }
</style>
