<!--
  左右のペイン：上にタブ（ファイル・検索・タグ／バックリンク・アウトライン）、下に前面のタブの中身。
-->
<script lang="ts" generics="T extends string">
  import PanePlaceholder from "./PanePlaceholder.svelte";
  import type { PaneSlot } from "./paneSlots";

  let {
    label,
    slots,
    active,
    onselect,
  }: {
    /** ペイン全体の名前（読み上げ用） */
    label: string;
    slots: Record<T, PaneSlot>;
    active: T;
    onselect: (tab: T) => void;
  } = $props();

  const ids = $derived(Object.keys(slots) as T[]);
  const current = $derived(slots[active]);
</script>

<section class="pane" aria-label={label}>
  <div class="pane-tabs" role="tablist" aria-label={label}>
    {#each ids as id (id)}
      <button
        type="button"
        role="tab"
        class:active={id === active}
        aria-selected={id === active}
        onclick={() => onselect(id)}>{slots[id].label}</button
      >
    {/each}
  </div>
  <div class="pane-body" role="tabpanel" aria-label={current.label}>
    {#if current.component}
      <current.component />
    {:else}
      <PanePlaceholder title={current.label} />
    {/if}
  </div>
</section>

<style>
  .pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
    background: var(--pane-bg);
  }
  .pane-tabs {
    display: flex;
    gap: 4px;
    padding: 4px 4px 0;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }
  .pane-tabs button {
    border: none;
    background: transparent;
    padding: 4px 8px;
    border-radius: 4px 4px 0 0;
    color: var(--muted);
    cursor: pointer;
    font: inherit;
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  .pane-tabs button:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  /* アクティブ：下線型のタブ。留紺の文字と下線 2px（ダークは胡粉）。面はほかのタブと同じ（DS1 の面の違い
     1.04:1・1.19:1 では見分けられなかった）。下線は茜でなく留紺（茜はエディタのタブだけ。1 画面 1 点。DS3。設計書 12.11.8） */
  .pane-tabs button.active {
    color: var(--heading);
    box-shadow: inset 0 -2px 0 var(--heading);
  }
  /* ハイコントラスト：内側の影（下線）は描かれないので、OS の選択の色の枠で示す（透明の枠は強制色で色が付くので、アクティブだけに付ける。
     タブの段は強制色のときだけ 2px 高くなる。DS3） */
  @media (forced-colors: active) {
    .pane-tabs button.active {
      border-bottom: 2px solid Highlight;
    }
  }
  .pane-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
</style>
