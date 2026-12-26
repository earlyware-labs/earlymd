<!--
  ステータスバー（設計書 12.1）：左に保存の状態と索引の状態、右に行・列、表示の種類、文字コード・改行コード。
-->
<script lang="ts">
  import { displayStatus, documents, eolKind } from "../stores/documents.svelte";
  import { indexCache } from "../stores/indexCache.svelte";
  import { tabs } from "../stores/tabs.svelte";
  import { editorStatus } from "./editorStatus.svelte";
  import { cursorLabel, encodingLabel, eolLabel, indexStatusLabel, readOnlyReasonLabel, statusLabel } from "./labels";

  /** 前面のタブのファイルの絶対パスを出す（ファイルモード。同じ名前のタブを見分けるため。設計書 12.6.6） */
  let { showPath = false }: { showPath?: boolean } = $props();

  const doc = $derived(tabs.activeDocId === null ? null : documents.get(tabs.activeDocId));
  const status = $derived(doc ? displayStatus(doc) : null);
  const showCursor = $derived(doc !== null && editorStatus.shownDocId === doc.docId);
</script>

<footer class="statusbar" aria-label="ステータスバー">
  <div class="left">
    {#if tabs.activeDocId !== null && doc === null}
      <span>読み込み中…</span>
    {:else if doc && status}
      <span
        class="save-status"
        class:warn={status === "failed" || status === "conflict" || status === "missing"}
        title={doc.readOnly ? readOnlyReasonLabel(doc.readOnly) : (doc.lastError ?? undefined)}>{statusLabel(status)}</span
      >
    {/if}
    {#if showPath && tabs.activeTab}
      <span class="path" title={tabs.activeTab.path}>{tabs.activeTab.path}</span>
    {/if}
    {#if !showPath && indexStatusLabel(indexCache.status)}
      <span class="index-status">{indexStatusLabel(indexCache.status)}</span>
    {/if}
  </div>
  <div class="right">
    {#if doc}
      {#if showCursor && editorStatus.cursor}
        <span>{cursorLabel(editorStatus.cursor)}</span>
      {/if}
      {#if editorStatus.sourceMode}
        <span>ソース表示</span>
      {/if}
      <span>{encodingLabel(doc.bom)}</span>
      {#if eolLabel(eolKind(doc.eol))}
        <span>{eolLabel(eolKind(doc.eol))}</span>
      {/if}
    {/if}
  </div>
</footer>

<style>
  .statusbar {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    padding: 0 12px; /* space.3（DS3） */
    height: 24px;
    align-items: center;
    font-size: 12px; /* font.size.xs（DS3） */
    font-variant-numeric: tabular-nums; /* 数値は等幅の数字（DS3） */
    color: var(--muted);
    background: var(--pane-bg);
    border-top: 1px solid var(--border);
    white-space: nowrap;
    overflow: hidden;
  }
  .left,
  .right {
    display: flex;
    gap: 1rem;
    overflow: hidden;
  }
  .warn {
    color: var(--warn);
  }
</style>
