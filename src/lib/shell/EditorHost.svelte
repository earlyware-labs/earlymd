<!--
  中央のエディタの置き場所。エディタ（getEditor()）を EditorPane（D1）で取り付ける（契約 3.2 の mount）。
  前面のタブがまだ読み込み中（エディタには前のノートが表示されたまま）の間は、エディタを隠して操作できなくし（inert）、
  「読み込み中」を出す。前のノートの本文と編集履歴はエディタの中に残る。
  Vault の切り替え中（未保存の確認から古いタブを消すまで）も、エディタを inert にして入力を止める（表示は残す）。
-->
<script lang="ts">
  import { getEditor } from "../editor/controller";
  import EditorPane from "../editor/EditorPane.svelte";
  import SaveBanner from "../editor/save/SaveBanner.svelte";
  import { tabs } from "../stores/tabs.svelte";
  import { editorStatus } from "./editorStatus.svelte";
  import { vaultSwitching } from "./switching.svelte";

  let host: HTMLDivElement | undefined = $state();
  const editor = getEditor();

  /** 前面のタブとエディタに表示中のノートが違う（前面のタブを読み込み中） */
  const frontLoading = $derived(tabs.activeDocId !== null && editorStatus.shownDocId !== tabs.activeDocId);
  const hideEditor = $derived(tabs.tabs.length === 0 || frontLoading);
  const locked = $derived(hideEditor || vaultSwitching.active);

  // 隠す前にフォーカスを外す（隠したエディタに入力が届かないように）
  $effect(() => {
    if (locked && host?.contains(document.activeElement) && document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
</script>

<div class="editor-area">
  {#if !hideEditor}
    <!-- 保存失敗・競合・外部変更の帯（E6） -->
    <SaveBanner />
  {/if}
  <div class="editor-host" bind:this={host} class:hidden={hideEditor} inert={locked} aria-hidden={hideEditor}>
    <EditorPane {editor} />
  </div>
  {#if tabs.tabs.length === 0}
    <div class="empty">
      <p>ノートが開かれていません。</p>
      <p class="hint">左のファイルの一覧からノートを選んでください。</p>
    </div>
  {:else if frontLoading}
    <div class="loading" role="status">読み込み中…</div>
  {/if}
</div>

<style>
  .editor-area {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .editor-host {
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }
  .editor-host.hidden {
    display: none;
  }
  /* 空状態：墨の一文＋鈍色の補足（DS3） */
  .empty {
    margin: auto;
    text-align: center;
    color: var(--fg);
  }
  .loading {
    margin: auto;
    color: var(--muted);
  }
  .hint {
    color: var(--muted);
    font-size: 13px; /* 補足 13px（DS3） */
  }
</style>
