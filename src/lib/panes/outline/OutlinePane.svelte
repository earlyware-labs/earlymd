<!--
  右ペインのアウトライン（E5。設計書 12.1、U-03）。前面のノートの見出しの一覧（エディタの構文木から。フロントマターの中は含めない）。
  - クリックでその見出しへ移動する。カーソルのある見出しを強調する
  - 見出しの文字列はテキストとして描画する（HTML として描画しない）
  状態は outlineState.svelte.ts。
-->
<script lang="ts">
  import { onMount } from "svelte";
  import { createAppOutline } from "./appOutline";
  import type { OutlineState } from "./outlineState.svelte";

  let { outline = createAppOutline() }: { outline?: OutlineState } = $props();

  const view = $derived(outline.view);
  const current = $derived(outline.currentIndex);
  /** 一番浅い見出しの深さ（字下げをそこから数える） */
  const minLevel = $derived(view.kind === "ready" && view.items.length > 0 ? Math.min(...view.items.map((i) => i.level)) : 1);

  onMount(() => outline.watch());
</script>

<div class="outline-pane">
  {#if view.kind === "no-note"}
    <p class="notice">ノートを開くと、見出しの一覧を表示します。</p>
  {:else if view.kind === "loading"}
    <p class="notice" role="status">読み込み中…</p>
  {:else if view.items.length === 0}
    <p class="notice" role="status">見出しはありません</p>
  {:else}
    <ul class="items" aria-label="アウトライン">
      <!-- 添字で照合する（位置 from を鍵にすると、入力のたびに後ろのすべての見出しの鍵が変わり、長いノートで
           数千の項目を作り直して入力が重くなった。F1） -->
      {#each view.items as item, i (i)}
        <li>
          <button
            type="button"
            class="item"
            class:current={i === current}
            aria-current={i === current ? "location" : undefined}
            data-line={item.line}
            data-level={item.level}
            title={`${item.line} 行目`}
            style:padding-left={`${8 + (item.level - minLevel) * 16}px`}
            onclick={() => outline.reveal(item)}>{item.text === "" ? "（空の見出し）" : item.text}</button
          >
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .outline-pane {
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  .notice {
    margin: 0;
    padding: 8px;
    color: var(--muted);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 4px 0;
  }
  .item {
    display: block;
    width: 100%;
    padding: 4px 8px;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    border-radius: 4px; /* radius.sm */
  }
  .item:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  /* カーソルのある見出し：サイドバーのアクティブ（留紺・極淡の地＋留紺の bold＋左に 3px の線）。線は茜でなく留紺
     （ダークは胡粉。茜はエディタのタブだけ。1 画面 1 点。DS3。設計書 12.11.8） */
  .item.current {
    border-radius: 0 4px 4px 0; /* 左の線をまっすぐに描く（角丸の内側の影は線が曲がる） */
    background: var(--hover);
    --muted: var(--muted-hover);
    box-shadow: inset 3px 0 0 var(--heading);
    color: var(--heading);
    font-weight: 700;
  }
</style>
