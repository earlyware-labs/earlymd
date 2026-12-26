<!--
  左ペインの検索（E3。設計書 11.5・12.1、S-01・S-02）。
  - Ctrl+Shift+F（layout.searchFocusRequest が増える）で入力欄にフォーカスする
  - 結果はノートごとにまとめ、一致した行と前後の行を出す。行のクリックでそのノートの該当位置へ移動する
  - 1 件のノートに出す一致行は最初の数行まで（matchPreview.ts。F1）。残りは「ほか N 行を表示」で展開する
  - ノート名・本文はテキストとして描画する（HTML として描画しない）
  状態は searchState.svelte.ts（アプリでは appSearch.ts の searchPane）。
-->
<script lang="ts" module>
  /** 応えた Ctrl+Shift+F の要求（部品を作り直しても、同じ要求で二度フォーカスしない） */
  let handledFocusRequest = 0;
</script>

<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { SearchLineMatch, VaultPath } from "../../ipc/generated/contract";
  import { vaultPathKey } from "../../ipc/path";
  import { layout } from "../../shell/layout.svelte";
  import { indexCache } from "../../stores/indexCache.svelte";
  import { indexNotice } from "../shared/indexNotice";
  import { noteFolder, noteTitle } from "../shared/noteLabel";
  import { ensureSearchWatch, searchPane } from "./appSearch";
  import { lineSegments } from "./locate";
  import { previewMatches } from "./matchPreview";
  import type { SearchState } from "./searchState.svelte";
  import { revealInvisible } from "../../shell/visibleText";

  let { search = searchPane }: { search?: SearchState } = $props();

  let inputEl: HTMLInputElement | undefined = $state();
  /** 畳んだノート（パスのキー） */
  const collapsed = new SvelteSet<string>();
  /** 一致行をすべて出すノート（パスのキー）。expandedQuery の検索語の結果に対するもの */
  const expanded = new SvelteSet<string>();
  /** expanded を作った検索語（検索語が変われば、展開はすべて戻す。索引の変化での検索し直しでは保つ） */
  let expandedQuery = $state("");

  // 入力の検索語が変わったら、展開をすべて捨てる（元の検索語に戻しても復活させない）。
  // 同じ検索語での検索し直し（索引の変化）では検索語が変わらないので保つ。結果の検索語（view.query）は trim 済み
  $effect.pre(() => {
    const query = search.query.trim();
    untrack(() => {
      if (query === expandedQuery) return;
      expanded.clear();
      expandedQuery = query;
    });
  });

  const view = $derived(search.view);
  const notice = $derived(indexNotice(indexCache.status) ?? "索引を作成中…");
  const lineCount = $derived(
    view.kind === "result" ? view.result.notes.reduce((n, note) => n + note.matches.length, 0) : 0,
  );

  // Ctrl+Shift+F：まだ応えていない要求があればフォーカスする（要求で検索のタブが前面になり、この部品が取り付けられる）
  $effect(() => {
    const request = layout.searchFocusRequest;
    if (request === handledFocusRequest) return;
    handledFocusRequest = request;
    void tick().then(() => {
      inputEl?.focus();
      inputEl?.select();
    });
  });

  onMount(() => {
    if (search === searchPane) ensureSearchWatch();
  });

  function onInput(event: Event): void {
    search.setQuery((event.currentTarget as HTMLInputElement).value);
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      void search.run();
    } else if (event.key === "Escape" && search.query !== "") {
      event.preventDefault();
      search.setQuery("", 0);
    }
  }

  function toggle(path: VaultPath): void {
    const key = vaultPathKey(path);
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
  }

  function isExpanded(key: string, query: string): boolean {
    return expandedQuery === query && expanded.has(key);
  }

  function setExpanded(path: VaultPath, query: string, value: boolean): void {
    if (expandedQuery !== query) {
      expanded.clear();
      expandedQuery = query;
    }
    const key = vaultPathKey(path);
    if (value) expanded.add(key);
    else expanded.delete(key);
  }

  function openMatch(path: VaultPath, match: SearchLineMatch, query: string): void {
    void search.openMatch(path, match, query);
  }
</script>

<div class="search-pane">
  <div class="search-box">
    <input
      class="input input-sm"
      bind:this={inputEl}
      type="search"
      placeholder="保管フォルダを検索 Ctrl+Shift+F"
      aria-label="ノート保管フォルダ全体を検索"
      value={search.query}
      oninput={onInput}
      onkeydown={onKey}
    />
  </div>

  {#if view.kind === "unavailable"}
    <p class="notice" role="status">{notice}</p>
  {:else if view.kind === "idle"}
    <p class="notice">検索語を入力してください。空白で区切ると、すべての語を含むノートを探します。</p>
  {:else if view.kind === "searching"}
    <p class="notice" role="status">検索中…</p>
  {:else if view.kind === "error"}
    <p class="notice error" role="alert">検索できませんでした：{view.message}</p>
  {:else if view.result.notes.length === 0}
    <p class="notice" role="status">見つかりませんでした</p>
  {:else}
    <p class="summary" role="status">
      {view.result.notes.length} 件のノート・{lineCount} 行{#if search.searching}（更新中…）{/if}
    </p>
    {#if view.result.truncated}
      <p class="notice">結果が多いため、最初の {view.result.notes.length} 件のノートだけを表示しています。</p>
    {/if}
    <ul class="results" aria-label="検索結果">
      {#each view.result.notes as note (note.path)}
        {@const key = vaultPathKey(note.path)}
        {@const open = !collapsed.has(key)}
        {@const preview = previewMatches(note.matches, isExpanded(key, view.query))}
        <li class="note" data-path={note.path}>
          <div class="note-head">
            <button
              type="button"
              class="twisty"
              aria-expanded={open}
              aria-label={open ? "畳む" : "開く"}
              onclick={() => toggle(note.path)}>{open ? "▾" : "▸"}</button
            >
            <button type="button" class="note-name" title={revealInvisible(note.path)} onclick={() => void search.openPath(note.path)}>
              <span class="title">{revealInvisible(noteTitle(note.path))}</span>
              {#if noteFolder(note.path) !== ""}<span class="folder">{revealInvisible(noteFolder(note.path))}</span>{/if}
            </button>
            <span class="count">{note.matches.length}</span>
          </div>
          {#if open}
            <ul class="matches">
              {#each preview.shown as match, i (i)}
                <li>
                  <button
                    type="button"
                    class="match"
                    data-line={match.at.line}
                    title={`${match.at.line} 行目`}
                    onclick={() => openMatch(note.path, match, view.query)}
                  >
                    {#if match.before !== null}<span class="context">{match.before}</span>{/if}
                    <span class="line"
                      ><span class="lineno">{match.at.line}</span
                      >{#each lineSegments(match.at.lineText, match.matched) as seg, k (k)}{#if seg.hit}<mark
                            >{seg.text}</mark
                          >{:else}{seg.text}{/if}{/each}</span
                    >
                    {#if match.after !== null}<span class="context">{match.after}</span>{/if}
                  </button>
                </li>
              {/each}
              {#if preview.hidden > 0}
                <li>
                  <button type="button" class="more" onclick={() => setExpanded(note.path, view.query, true)}
                    >ほか {preview.hidden} 行を表示</button
                  >
                </li>
              {:else if isExpanded(key, view.query)}
                <li>
                  <button type="button" class="more" onclick={() => setExpanded(note.path, view.query, false)}
                    >最初の行だけを表示</button
                  >
                </li>
              {/if}
            </ul>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .search-pane {
    display: flex;
    flex-direction: column;
    min-height: 0;
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  .search-box {
    padding: 8px;
    border-bottom: 1px solid var(--border);
  }
  /* 色・枠・高さは入力欄の sm（controls.css。DS2） */
  .search-box input {
    width: 100%;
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
  .note-head {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 0 4px;
  }
  button {
    font: inherit;
    color: inherit;
    background: transparent;
    border: none;
    cursor: pointer;
    text-align: left;
  }
  .twisty {
    width: 1.2em;
    padding: 0;
    color: var(--muted);
  }
  .note-name {
    flex: 1;
    min-width: 0;
    padding: 4px;
    border-radius: 4px; /* radius.sm（DS3） */
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .note-name:hover,
  .match:hover,
  .more:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  .title {
    font-weight: 600;
  }
  .folder {
    margin-left: 8px;
    color: var(--muted);
    font-size: 12px; /* font.size.xs（DS3） */
  }
  .count {
    color: var(--muted);
    font-size: 12px;
    font-variant-numeric: tabular-nums; /* 数値は等幅の数字（DS3） */
    padding: 0 4px;
  }
  .match {
    display: flex;
    flex-direction: column;
    width: 100%;
    padding: 4px 8px 4px 24px;
    border-radius: 4px;
  }
  .more {
    width: 100%;
    padding: 4px 8px 4px 24px;
    border-radius: 4px;
    color: var(--muted);
    font-size: 12px;
  }
  .context,
  .line {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .context {
    color: var(--muted);
    font-size: 12px;
  }
  .lineno {
    display: inline-block;
    min-width: 2.5em;
    margin-right: 4px;
    color: var(--muted);
    font-size: 12px;
    font-variant-numeric: tabular-nums; /* 数値は等幅の数字（DS3） */
  }
  mark {
    background: var(--highlight-bg);
    color: inherit;
    border-radius: 4px; /* radius.sm（DS3） */
  }
</style>
