<script lang="ts">
  // 画面の枠は src/lib/shell/（E1）。「このアプリについて」（C5）は [≡] メニューから開く。
  // ファイルモードのウィンドウ（ラベル file）はファイルモードの枠（src/lib/fileMode/FileShell.svelte。設計書 12.6.1）
  // 右クリックのメニュー（CM1。設計書 12.7）：画面全体の取り消しと入力欄の振り分け（guard.ts）と、メニューの部品は両方のモードで共通
  // 操作の部品（ボタン・入力欄・チェックボックス、エディタの検索のパネル）の共通の見た目（DS2。設計書 12.11.7）
  import "./lib/shell/controls.css";
  // 色以外のトークン（フォント・影。DS3。設計書 12.11.8）
  import "./lib/shell/tokens.css";
  import FileShell from "./lib/fileMode/FileShell.svelte";
  import Shell from "./lib/shell/Shell.svelte";
  import ContextMenu from "./lib/contextMenu/ContextMenu.svelte";
  import { installContextMenuGuard } from "./lib/contextMenu/guard";
  import { appMode } from "./lib/shell/mode";

  const mode = appMode();

  $effect(() => installContextMenuGuard());
</script>

{#if mode === "file"}
  <FileShell />
{:else}
  <Shell />
{/if}
<ContextMenu />
