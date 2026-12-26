<!--
  右ペインのバックリンク（E5。設計書 12.1、L-05）。前面のノートを指すリンクを持つノートと、そのリンクの行。
  - リンク元の名前のクリックでそのノートを開き、行のクリックでその行へ移動する
  - ノート名・行の文字列はテキストとして描画する（HTML として描画しない）
  状態は backlinksState.svelte.ts。
-->
<script lang="ts">
  import { onMount } from "svelte";
  import { indexCache } from "../../stores/indexCache.svelte";
  import { indexNotice } from "../shared/indexNotice";
  import { noteFolder, noteTitle } from "../shared/noteLabel";
  import { lineSegments } from "../search/locate";
  import { createAppBacklinks } from "./appBacklinks";
  import type { BacklinksState } from "./backlinksState.svelte";
  import { revealInvisible } from "../../shell/visibleText";

  let { backlinks = createAppBacklinks() }: { backlinks?: BacklinksState } = $props();

  const view = $derived(backlinks.view);
  const notice = $derived(indexNotice(indexCache.status) ?? "索引を作成中…");
  const linkCount = $derived(view.kind === "ready" ? view.sources.reduce((n, s) => n + s.links.length, 0) : 0);

  onMount(() => backlinks.watch());
</script>

<div class="backlinks-pane">
  {#if view.kind === "no-note"}
    <p class="notice">ノートを開くと、そのノートへのリンクを表示します。</p>
  {:else if view.kind === "unavailable"}
    <p class="notice" role="status">{notice}</p>
  {:else if view.kind === "loading"}
    <p class="notice" role="status">バックリンクを読み込み中…</p>
  {:else if view.kind === "error"}
    <p class="notice error" role="alert">バックリンクを読み込めませんでした：{view.message}</p>
  {:else if view.sources.length === 0}
    <p class="notice" role="status">「{revealInvisible(noteTitle(view.path))}」へのリンクはありません</p>
  {:else}
    <p class="summary" role="status">{view.sources.length} 件のノート・{linkCount} 件のリンク</p>
    <ul class="sources" aria-label="バックリンク">
      {#each view.sources as source (source.path)}
        <li class="source" data-path={source.path}>
          <button type="button" class="source-name" title={revealInvisible(source.path)} onclick={() => void backlinks.openSource(source.path)}>
            <span class="title">{revealInvisible(noteTitle(source.path))}</span>
            {#if noteFolder(source.path) !== ""}<span class="folder">{revealInvisible(noteFolder(source.path))}</span>{/if}
            <span class="count">{source.links.length}</span>
          </button>
          <ul class="links">
            {#each source.links as link, i (i)}
              <li>
                <button
                  type="button"
                  class="link"
                  data-line={link.line}
                  title={`${link.line} 行目`}
                  onclick={() => void backlinks.openLink(source.path, link)}
                >
                  <span class="lineno">{link.line}</span>{#each lineSegments(link.lineText, []) as seg, k (k)}{seg.text}{/each}
                </button>
              </li>
            {/each}
          </ul>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .backlinks-pane {
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  .notice,
  .summary {
    margin: 0;
    padding: 8px;
    color: var(--muted);
  }
  .error {
    color: var(--danger);
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  button {
    display: block;
    width: 100%;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    border-radius: 4px; /* radius.sm（DS3） */
  }
  button:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  .source-name {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 4px 8px;
  }
  .title {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .folder,
  .count {
    color: var(--muted);
    font-size: 12px; /* font.size.xs（DS3） */
  }
  .count {
    margin-left: auto;
    font-variant-numeric: tabular-nums; /* 数値は等幅の数字（DS3） */
  }
  .link {
    padding: 4px 8px 4px 20px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .lineno {
    display: inline-block;
    min-width: 2.5em;
    margin-right: 4px;
    color: var(--muted);
    font-size: 12px;
    font-variant-numeric: tabular-nums; /* 数値は等幅の数字（DS3） */
  }
</style>
