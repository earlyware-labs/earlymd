<!--
  ファイルモードの上端の帯（設計書 12.6.6）：[≡] メニュー、前面のタブのファイル名、右ペイン（アウトライン）の開閉。
  タブが無い（空のウィンドウ）ときは、ファイル名の所に何も出さない（アプリ名も出さない。U-09、設計書 12.10.4）。
  メニュー：新規作成・ファイルを開く…（いつも有効）、このフォルダを Vault として開く（前面のタブがあるとき）、
  タブを閉じる、保存済みのタブをすべて閉じる（12.4 と同じ）、このアプリについて。Vault の操作は出さない。
-->
<script lang="ts">
  import { runCommand, type CommandId } from "../shell/commands";
  import { sharedShellContext } from "../shell/context";
  import { editorStatus } from "../shell/editorStatus.svelte";
  import { layout } from "../shell/layout.svelte";
  import { closableSavedTabs } from "../shell/tabActions";
  import { revealInvisible } from "../shell/visibleText";
  import { tabs } from "../stores/tabs.svelte";
  import { fileTabBase } from "./labels";

  let menuOpen = $state(false);
  let menuButton: HTMLButtonElement | undefined = $state();

  interface MenuItem {
    readonly command: CommandId;
    readonly label: string;
    readonly shortcut?: string;
    /** 前面のタブがあるときだけ有効 */
    readonly needsTab?: boolean;
    /** 閉じる対象のタブがあるときだけ有効（設計書 12.4） */
    readonly needsClosableTabs?: boolean;
  }

  const groups: readonly (readonly MenuItem[])[] = [
    [
      { command: "note.new", label: "新規作成", shortcut: "Ctrl+N" },
      { command: "file.open", label: "ファイルを開く…", shortcut: "Ctrl+O" },
      { command: "note.save", label: "保存", shortcut: "Ctrl+S", needsTab: true },
      { command: "file.openAsVault", label: "このフォルダをノート保管フォルダとして開く", needsTab: true },
    ],
    [
      { command: "tab.close", label: "タブを閉じる", shortcut: "Ctrl+W", needsTab: true },
      { command: "tab.closeSaved", label: "保存済みのタブをすべて閉じる", needsTab: true, needsClosableTabs: true },
    ],
    [
      { command: "editor.toggleSource", label: "ソース表示の切り替え", shortcut: "Ctrl+E", needsTab: true },
      { command: "pane.toggleRight", label: "右ペインの開閉", shortcut: "Ctrl+Shift+\\", needsTab: true },
    ],
    [{ command: "app.about", label: "このアプリについて" }],
  ];

  const hasClosableTabs = $derived(
    menuOpen && editorStatus.compositionRevision >= 0 && closableSavedTabs(sharedShellContext()).length > 0,
  );

  const title = $derived(tabs.activeTab ? fileTabBase(tabs.activeTab.path) : "");

  function disabled(item: MenuItem): boolean {
    if (item.needsTab === true && tabs.tabs.length === 0) return true;
    return item.needsClosableTabs === true && !hasClosableTabs;
  }

  function choose(command: CommandId): void {
    menuOpen = false;
    void runCommand(command);
  }

  function onwindowpointerdown(e: PointerEvent): void {
    if (!menuOpen) return;
    const target = e.target as Node | null;
    if (target && (e.currentTarget as Window).document.querySelector(".menu-root")?.contains(target)) return;
    menuOpen = false;
  }

  function onmenukeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      e.stopPropagation();
      menuOpen = false;
      menuButton?.focus();
    }
  }
</script>

<svelte:window onpointerdown={onwindowpointerdown} />

<header class="titlebar">
  <div class="menu-root">
    <button
      type="button"
      class="icon"
      bind:this={menuButton}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      aria-label="メニュー"
      title="メニュー"
      onclick={() => (menuOpen = !menuOpen)}>≡</button
    >
    {#if menuOpen}
      <div class="menu" role="menu" aria-label="メニュー" tabindex="-1" onkeydown={onmenukeydown}>
        {#each groups as group, gi (gi)}
          {#if gi > 0}<div class="sep" role="separator"></div>{/if}
          {#each group as item (item.command)}
            <button type="button" role="menuitem" disabled={disabled(item)} onclick={() => choose(item.command)}>
              <span>{item.label}</span>
              {#if item.shortcut}<span class="shortcut">{item.shortcut}</span>{/if}
            </button>
          {/each}
        {/each}
      </div>
    {/if}
  </div>
  <div class="file-name" title={revealInvisible(tabs.activeTab?.path ?? "")}>{revealInvisible(title)}</div>
  <button
    type="button"
    class="icon"
    class:off={!layout.rightOpen}
    aria-pressed={layout.rightOpen}
    aria-label="右ペインの開閉"
    title="右ペインの開閉 (Ctrl+Shift+\)"
    disabled={tabs.tabs.length === 0}
    onclick={() => layout.toggle("right")}>◨</button
  >
</header>

<style>
  .titlebar {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 34px;
    padding: 0 8px; /* space.2（DS3） */
    background: var(--pane-bg);
    border-bottom: 1px solid var(--border);
  }
  .file-name {
    flex: 1;
    text-align: center;
    font-weight: 600;
    font-size: 15px; /* font.size.base（DS3） */
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .icon {
    width: 28px;
    height: 28px; /* ボタンの sm の高さ（DS3） */
    border: 1px solid transparent;
    border-radius: 4px;
    background: transparent;
    color: var(--fg);
    cursor: pointer;
    font-size: 16px; /* アイコン 16px（DS3） */
  }
  .icon:hover:not(:disabled) {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  .icon.off {
    color: var(--muted);
  }
  .menu-root {
    position: relative;
  }
  .menu {
    position: absolute;
    top: 32px;
    left: 0;
    z-index: 40;
    min-width: 280px;
    padding: 4px;
    background: var(--raised);
    /* 中の項目の hover は、メニューの地（raised）より一段下げた地にする（ダークでは --hover が raised と同じ色のため。DS1） */
    --hover: var(--hover-raised);
    border: 1px solid var(--border);
    border-radius: 8px; /* radius.md（DS3） */
    box-shadow: var(--shadow-sm); /* shadow.sm（ドロップダウンの影。ダークは影なし。tokens.css。DS3） */
  }
  .menu button {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    width: 100%;
    padding: 8px 12px; /* space.2・space.3（DS3。ほかのメニューと同じ） */
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--fg);
    font: inherit;
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
    text-align: left;
    cursor: pointer;
  }
  .menu button:hover:not(:disabled) {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  .menu button:disabled {
    color: var(--muted);
    cursor: default;
  }
  .shortcut {
    color: var(--muted);
  }
  .sep {
    height: 1px;
    margin: 4px 0;
    background: var(--border);
  }
</style>
