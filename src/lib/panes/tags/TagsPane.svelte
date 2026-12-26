<!--
  左ペインのタグ（E4。設計書 11.6・12.1、S-04・S-05）。
  - 上：タグの木（階層タグは親の下に子。件数はそのタグか子孫のタグを持つノートの数）
  - 下：選んだタグ（子孫を含む）を持つノートの一覧。クリックで開く
  - タグ・ノート名はテキストとして描画する（HTML として描画しない）
  - タグ名の先頭に # を付けない（行・行のツールチップ・選んだタグの見出し。TG1）
  - 上の欄の「並び順」のボタンでタグの並び順を選ぶ（TS2。設計書 12.9。共通の部品 ../shared/SortMenu.svelte）
  - 一覧を取り直して行が差し替わっても、木の欄のスクロールの位置とタグの行のフォーカスを保つ（設計書 12.9.4）
  状態は tagsState.svelte.ts（アプリでは appTags.ts の tagsPane）。
-->
<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { indexCache } from "../../stores/indexCache.svelte";
  import { indexNotice } from "../shared/indexNotice";
  import { noteFolder, noteTitle } from "../shared/noteLabel";
  import { ensureTagsWatch, tagsPane } from "./appTags";
  import type { TagsState } from "./tagsState.svelte";
  import { TAG_SORT_ORDERS, type TagRow } from "./tagTree";
  import { revealInvisible } from "../../shell/visibleText";
  import SortMenu from "../shared/SortMenu.svelte";

  let { tags = tagsPane }: { tags?: TagsState } = $props();

  const view = $derived(tags.view);
  const rows = $derived(tags.rows);
  const selected = $derived(tags.selected);
  const notice = $derived(indexNotice(indexCache.status) ?? "索引を作成中…");

  onMount(() => {
    if (tags === tagsPane) ensureTagsWatch();
  });

  let paneEl: HTMLDivElement | undefined = $state();
  let treeEl: HTMLUListElement | undefined = $state();

  /** 差し替えの直前に覚えたもの（設計書 12.9.4） */
  let before: { readonly scrollTop: number | null; readonly focusedKey: string | null; readonly focusInTree: boolean } | null = null;

  function rowElement(key: string): HTMLElement | null {
    if (!treeEl?.isConnected) return null;
    for (const el of treeEl.querySelectorAll<HTMLElement>("[role='treeitem']")) if (el.dataset.key === key) return el;
    return null;
  }

  // 表示が変わる直前（DOM を書き換える前）に、木の欄のスクロールの位置とフォーカスのあるタグの行を覚える
  $effect.pre(() => {
    void view;
    void rows;
    untrack(() => {
      const active = document.activeElement;
      // フォーカスがツリーの中（ツリー自体を含む）にあるか。行にあればそのタグのキーも覚える
      const inTree = active instanceof HTMLElement && (treeEl?.contains(active) ?? false);
      const row = inTree ? active.closest<HTMLElement>("[role='treeitem']") : null;
      before = { scrollTop: treeEl ? treeEl.scrollTop : null, focusedKey: row?.dataset.key ?? null, focusInTree: inTree };
    });
  });

  // 書き換えた後：スクロールの位置を戻し（行が減って届かなければブラウザが一番下に収める）、フォーカスを戻す・移す
  $effect(() => {
    void view;
    void rows;
    untrack(() => {
      const b = before;
      before = null;
      if (b === null) return;
      const tree = treeEl?.isConnected ? treeEl : null;
      if (tree && b.scrollTop !== null && tree.scrollTop !== b.scrollTop) tree.scrollTop = b.scrollTop;
      if (!b.focusInTree) return;
      const active = document.activeElement;
      // フォーカスが落ちた（body）ときだけ動かす。利用者がほかの所（エディタ・メニュー・ほかのペイン・ほかの行）へ移していたら奪わない
      if (active !== null && active !== document.body) return;
      const row = b.focusedKey === null ? null : rowElement(b.focusedKey);
      if (row !== null) {
        row.focus({ preventScroll: true });
      } else if (tree) {
        tree.focus({ preventScroll: true });
      } else {
        paneEl?.querySelector<HTMLElement>(".sort-button")?.focus({ preventScroll: true });
      }
    });
  });

  function onRowKey(event: KeyboardEvent, row: TagRow): void {
    const hasChildren = row.node.children.length > 0;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      tags.select(row.node.key);
    } else if (event.key === "ArrowRight" && hasChildren) {
      event.preventDefault();
      tags.setExpanded(row.node.key, true);
    } else if (event.key === "ArrowLeft" && hasChildren) {
      event.preventDefault();
      tags.setExpanded(row.node.key, false);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = [...(event.currentTarget as HTMLElement).parentElement?.children ?? []] as HTMLElement[];
      const i = items.indexOf(event.currentTarget as HTMLElement);
      items[event.key === "ArrowDown" ? i + 1 : i - 1]?.focus();
    }
  }
</script>

<div class="tags-pane" bind:this={paneEl}>
  {#if tags.vaultOpen}
    <div class="toolbar">
      <SortMenu order={tags.sortOrder} options={TAG_SORT_ORDERS} menuLabel="タグの並び順" onselect={(order) => tags.setSortOrder(order)} />
    </div>
  {/if}
  {#if view.kind === "unavailable"}
    <p class="notice" role="status">{notice}</p>
  {:else if view.kind === "loading"}
    <p class="notice" role="status">タグを読み込み中…</p>
  {:else if view.kind === "error"}
    <p class="notice error" role="alert">タグを読み込めませんでした：{view.message}</p>
  {:else if view.tree.length === 0}
    <p class="notice" role="status">タグはありません</p>
  {:else}
    <ul class="tag-tree" role="tree" aria-label="タグ" tabindex="-1" bind:this={treeEl}>
      {#each rows as row (row.node.key)}
        {@const hasChildren = row.node.children.length > 0}
        {@const open = tags.expanded.has(row.node.key)}
        <li
          role="treeitem"
          tabindex="0"
          class="tag-row"
          class:selected={selected?.key === row.node.key}
          aria-level={row.depth + 1}
          aria-selected={selected?.key === row.node.key}
          aria-expanded={hasChildren ? open : undefined}
          data-tag={row.node.tag}
          data-key={row.node.key}
          style:padding-left={`${4 + row.depth * 16}px`}
          onclick={() => tags.select(row.node.key)}
          onkeydown={(e) => onRowKey(e, row)}
        >
          {#if hasChildren}
            <button
              type="button"
              class="twisty"
              tabindex="-1"
              aria-label={open ? "畳む" : "開く"}
              onclick={(e) => {
                e.stopPropagation();
                tags.toggle(row.node.key);
              }}>{open ? "▾" : "▸"}</button
            >
          {:else}
            <span class="twisty"></span>
          {/if}
          <span class="name" title={row.node.tag}>{row.node.name}</span>
          <span class="count">{row.node.count}</span>
        </li>
      {/each}
    </ul>
    <section class="tag-notes" aria-label="タグを持つノート">
      {#if selected === null}
        <p class="notice">タグを選ぶと、そのタグを持つノートを表示します。</p>
      {:else}
        <p class="heading">
          <span class="name">{selected.tag}</span>
          <span class="count">{selected.count} 件のノート</span>
        </p>
        <ul class="notes">
          {#each selected.notes as path (path)}
            <li>
              <button type="button" class="note" title={revealInvisible(path)} data-path={path} onclick={() => tags.openNote(path)}>
                <span class="title">{revealInvisible(noteTitle(path))}</span>
                {#if noteFolder(path) !== ""}<span class="folder">{revealInvisible(noteFolder(path))}</span>{/if}
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}
</div>

<style>
  .tags-pane {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  .notice {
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
  .toolbar {
    display: flex;
    gap: 4px;
    padding: 4px;
    border-bottom: 1px solid var(--border);
  }
  .tag-tree {
    flex: 1 1 60%;
    min-height: 0;
    overflow: auto;
    /* 行の差し替えでブラウザがスクロールの位置を補正しない（設計書 12.9.4。位置は自分で戻す） */
    overflow-anchor: none;
    padding: 4px 0;
    outline: none;
  }
  .tag-row {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px 4px 4px;
    cursor: pointer;
    border-radius: 4px; /* radius.sm */
  }
  .tag-row:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  /* 選んだタグ：サイドバーのアクティブ（留紺・極淡の地＋留紺の bold＋左に 3px の線）。線は茜でなく留紺
     （ダークは胡粉。茜はエディタのタブだけ。1 画面 1 点。DS3。設計書 12.11.8） */
  .tag-row.selected {
    border-radius: 0 4px 4px 0; /* 左の線をまっすぐに描く（角丸の内側の影は線が曲がる） */
    background: var(--hover);
    --muted: var(--muted-hover);
    box-shadow: inset 3px 0 0 var(--heading);
    color: var(--heading);
    font-weight: 700;
  }
  .twisty {
    display: inline-block;
    width: 1.2em;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--muted);
    font: inherit;
    cursor: pointer;
  }
  .name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    color: var(--muted);
    font-size: 12px; /* font.size.xs（DS3） */
    font-variant-numeric: tabular-nums; /* 数値は等幅の数字（DS3） */
  }
  .tag-notes {
    flex: 1 1 40%;
    min-height: 0;
    overflow: auto;
    border-top: 1px solid var(--border);
  }
  .heading {
    display: flex;
    gap: 8px;
    margin: 0;
    padding: 8px 8px 4px;
    font-weight: 600;
  }
  .heading .count {
    font-weight: normal;
  }
  .note {
    display: block;
    width: 100%;
    padding: 4px 8px 4px 16px;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .note:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  .folder {
    margin-left: 8px;
    color: var(--muted);
    font-size: 12px; /* font.size.xs（DS3） */
  }
</style>
