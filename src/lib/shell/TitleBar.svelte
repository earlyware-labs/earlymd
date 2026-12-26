<!--
  上端の帯（設計書 12.1）：[≡] メニュー、Vault 名、左右のペインの開閉ボタン。
-->
<script lang="ts">
  import { runCommand, type CommandId } from "./commands";
  import { sharedShellContext } from "./context";
  import { closableSavedTabs } from "./tabActions";
  import { editorStatus } from "./editorStatus.svelte";
  import { layout } from "./layout.svelte";
  import { workspace } from "./workspace.svelte";
  import { revealInvisible } from "./visibleText";

  let { devTools = [] }: { devTools?: readonly { label: string; run: () => void }[] } = $props();

  let menuOpen = $state(false);
  let menuButton: HTMLButtonElement | undefined = $state();

  interface MenuItem {
    readonly command: CommandId;
    readonly label: string;
    readonly shortcut?: string;
    readonly needsVault?: boolean;
    /** 閉じる対象のタブがあるときだけ有効（保存済みのタブをすべて閉じる。設計書 12.4） */
    readonly needsClosableTabs?: boolean;
  }

  const groups: readonly (readonly MenuItem[])[] = [
    [
      { command: "vault.open", label: "ノート保管フォルダを開く…" },
      { command: "note.new", label: "新規ノート", shortcut: "Ctrl+N", needsVault: true },
      { command: "note.save", label: "保存", shortcut: "Ctrl+S", needsVault: true },
      { command: "tab.close", label: "タブを閉じる", shortcut: "Ctrl+W", needsVault: true },
      { command: "tab.closeSaved", label: "保存済みのタブをすべて閉じる", needsVault: true, needsClosableTabs: true },
    ],
    [
      { command: "search.vault", label: "保管フォルダを検索", shortcut: "Ctrl+Shift+F", needsVault: true },
      { command: "editor.toggleSource", label: "ソース表示の切り替え", shortcut: "Ctrl+E" },
      { command: "pane.toggleLeft", label: "左ペインの開閉", shortcut: "Ctrl+\\" },
      { command: "pane.toggleRight", label: "右ペインの開閉", shortcut: "Ctrl+Shift+\\" },
    ],
    [{ command: "app.about", label: "このアプリについて" }],
  ];

  // メニューを開いている間にタブ・保存の状態・IME の変換の状態が変われば追従する
  // （タブ・保存の状態のストアは反応する。変換の状態は editorStatus.compositionRevision で知る）
  const hasClosableTabs = $derived(
    menuOpen && editorStatus.compositionRevision >= 0 && closableSavedTabs(sharedShellContext()).length > 0,
  );

  function disabled(item: MenuItem): boolean {
    if (item.needsVault === true && workspace.vault === null) return true;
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
            <button
              type="button"
              role="menuitem"
              disabled={disabled(item)}
              onclick={() => choose(item.command)}
            >
              <span>{item.label}</span>
              {#if item.shortcut}<span class="shortcut">{item.shortcut}</span>{/if}
            </button>
          {/each}
        {/each}
        {#if devTools.length > 0}
          <div class="sep" role="separator"></div>
          {#each devTools as tool (tool.label)}
            <button
              type="button"
              role="menuitem"
              onclick={() => {
                menuOpen = false;
                tool.run();
              }}>{tool.label}</button
            >
          {/each}
        {/if}
      </div>
    {/if}
  </div>
  <button
    type="button"
    class="icon"
    class:off={!layout.leftOpen}
    aria-pressed={layout.leftOpen}
    aria-label="左ペインの開閉"
    title="左ペインの開閉 (Ctrl+\)"
    onclick={() => layout.toggle("left")}>◧</button
  >
  <div class="vault-name" title={revealInvisible(workspace.vault?.root ?? "")}>{workspace.vault ? revealInvisible(workspace.vault.name) : "ノート保管フォルダを開いていません"}</div>
  <button
    type="button"
    class="icon"
    class:off={!layout.rightOpen}
    aria-pressed={layout.rightOpen}
    aria-label="右ペインの開閉"
    title="右ペインの開閉 (Ctrl+Shift+\)"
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
  .vault-name {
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
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--fg);
    cursor: pointer;
    font-size: 16px; /* アイコン 16px（DS3） */
    line-height: 1;
    padding: 0;
  }
  .icon:hover {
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
    min-width: 17rem;
    padding: 4px;
    background: var(--raised);
    /* 中の項目の hover は、メニューの地（raised）より一段下げた地にする（ダークでは --hover が raised と同じ色のため。DS1） */
    --hover: var(--hover-raised);
    border: 1px solid var(--border);
    border-radius: 8px; /* radius.md（DS3） */
    box-shadow: var(--shadow-sm); /* shadow.sm（ドロップダウンの影。ダークは影なし。tokens.css。DS3） */
    display: flex;
    flex-direction: column;
  }
  .menu button {
    display: flex;
    justify-content: space-between;
    gap: 1.5rem;
    border: none;
    background: transparent;
    color: var(--fg);
    text-align: left;
    padding: 8px 12px; /* space.2・space.3（DS3） */
    border-radius: 4px;
    cursor: pointer;
    font: inherit;
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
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
