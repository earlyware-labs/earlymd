<!--
  ノートのタブ（U-02、設計書 12.1）。クリックで切り替え、× か中ボタンで閉じる、ドラッグで並べ替える。
  ツリーのフォルダへドラッグするとノートを移動する（FX3。受け付けるのは FileTree.svelte、受け渡しは noteDrag.svelte.ts）。
  未保存は ●、保存の問題（失敗・競合・削除された）は ⚠ を名前の後ろに付ける（E-07）。
  タブの右クリック（アプリケーションキー・Shift+F10）で、「ファイル名のコピー」（U-08、設計書 12.8。CN1）と「保存済みのタブをすべて閉じる」
  （U-06、設計書 12.4。TC1）のメニューを、共通の部品（contextMenu。設計書 12.7）で出す。
-->
<script lang="ts">
  import { tick, untrack } from "svelte";
  import { runCommand } from "./commands";
  import { displayStatus, documents } from "../stores/documents.svelte";
  import { tabs, tabTitle, type DocId } from "../stores/tabs.svelte";
  import { sharedShellContext } from "./context";
  import { editorStatus } from "./editorStatus.svelte";
  import { statusLabel, tabMark } from "./labels";
  import { TAB_DRAG_TYPE, TAB_NOTE_DRAG_TYPE, tabDrag } from "./noteDrag.svelte";
  import { activateTab, closableSavedTabs, closeTab, frontDocId, moveTab } from "./tabActions";
  import { revealInvisible } from "./visibleText";
  import { vaultSwitching } from "./switching.svelte";
  import { contextMenu, isMenuKey, type MenuEntry } from "../contextMenu/menuStore.svelte";
  import { nameForCopy, startNameCopy } from "../contextMenu/copyName";

  /**
   * タブの名前（既定は tabTitle：ファイル名から .md を除いたもの）。ファイルモードは同じ名前のタブにフォルダ名を足したものを
   * 渡す（設計書 12.6.6）。
   */
  let { titleOf = tabTitle }: { titleOf?: (path: string) => string } = $props();

  let dragging: DocId | null = $state(null);
  /** 落とすと入る位置（左にあるタブの数）。ドラッグ中でなければ null */
  let dropIndex: number | null = $state(null);

  function statusOf(docId: DocId) {
    const doc = documents.get(docId);
    return doc ? displayStatus(doc) : null;
  }

  function onclose(e: Event, docId: DocId): void {
    e.stopPropagation();
    void closeTab(sharedShellContext(), docId);
  }

  function onauxclick(e: MouseEvent, docId: DocId): void {
    if (e.button === 1) onclose(e, docId);
  }

  function ondragstart(e: DragEvent, docId: DocId, path: string): void {
    dragging = docId;
    tabDrag.set(docId);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(TAB_DRAG_TYPE, docId);
      // 読み込み中のタブはツリーへ落とせない（移動の確認・付け替えは読み込んだノートを前提にする）
      if (documents.get(docId) && path !== "") e.dataTransfer.setData(TAB_NOTE_DRAG_TYPE, path);
    }
  }

  /**
   * タブの上の dragenter・dragover。どちらも取り消して「落とせる」と答える（TB1）。
   * dragenter を取り消さないと、タブの子の要素（題名・印・×）の境を越えた直後に離したとき、WebView2 で drop が来ずに
   * ドラッグが取り消された（Q5 8-1：最後のタブの × の端で離すと並びが変わらない）。
   */
  function ondragover(e: DragEvent, index: number): void {
    if (dragging === null) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    const el = e.currentTarget as HTMLElement;
    const rect = el.getBoundingClientRect();
    dropIndex = e.clientX < rect.left + rect.width / 2 ? index : index + 1;
  }

  /**
   * タブバーの空いた所（最後のタブより右）：そこへ落とすと最後へ移す（TB1）。タブの上の出来事はタブの処理に任せる。
   * タブバーそのものの上でも、最後のタブの右端より左（タブの下の枠など）では受け付けず、挿入線を消す。
   */
  function pastLastTab(e: DragEvent): boolean {
    const bar = tabbarEl;
    if (!bar || e.target !== bar) return false;
    const last = bar.querySelector<HTMLElement>(":scope > .tab:last-of-type");
    return last !== null && e.clientX >= last.getBoundingClientRect().right;
  }

  function onbardragover(e: DragEvent): void {
    if (dragging === null || e.target !== tabbarEl) return;
    if (!pastLastTab(e)) {
      dropIndex = null;
      return;
    }
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    dropIndex = tabs.tabs.length;
  }

  function onbardrop(e: DragEvent): void {
    if (dragging === null || e.target !== tabbarEl) return;
    if (!pastLastTab(e)) {
      ondragend();
      return;
    }
    dropIndex = tabs.tabs.length;
    ondrop(e);
  }

  function ondrop(e: DragEvent): void {
    if (dragging === null) return;
    e.preventDefault();
    if (dropIndex !== null) moveTab(sharedShellContext(), dragging, dropIndex);
    ondragend();
  }

  /**
   * タブバーの外へ出たら挿入線を消す（タブをツリーなどへ持っていったときに残さない。FX3）。
   * タブの間・タブの子要素の間を動いただけなら消さない。ドラッグ中のタブは dragend で消す。
   */
  function ondragleave(e: DragEvent): void {
    const to = e.relatedTarget;
    if (to instanceof Node && tabbarEl?.contains(to)) return;
    dropIndex = null;
  }

  // tablist に属性のハンドラーを付けると a11y の検査がフォーカスできることを求めるので、リスナーとして付ける（タブバー自体はフォーカスさせない）
  let tabbarEl: HTMLElement | undefined = $state();
  $effect(() => {
    const el = tabbarEl;
    if (!el) return;
    el.addEventListener("dragleave", ondragleave);
    el.addEventListener("dragenter", onbardragover);
    el.addEventListener("dragover", onbardragover);
    el.addEventListener("drop", onbardrop);
    return () => {
      el.removeEventListener("dragleave", ondragleave);
      el.removeEventListener("dragenter", onbardragover);
      el.removeEventListener("dragover", onbardragover);
      el.removeEventListener("drop", onbardrop);
    };
  });

  function ondragend(): void {
    dragging = null;
    dropIndex = null;
    tabDrag.set(null);
  }

  // ---- 右クリックのメニュー（設計書 12.4・12.8。CN1 から共通の部品 contextMenu で出す） ----

  /** 開いているメニュー（共通の部品の識別子と、開いたタブ＝呼び出し元）。閉じていれば null */
  let menu: { readonly id: number; readonly invoker: DocId } | null = $state(null);
  // メニューを開いている間にタブ・保存の状態・IME の変換の状態が変われば追従する（12.4）
  const canCloseSaved = $derived(
    menu !== null && editorStatus.compositionRevision >= 0 && closableSavedTabs(sharedShellContext()).length > 0,
  );

  function tabElement(docId: DocId): HTMLElement | null {
    return tabbarEl?.querySelector<HTMLElement>(`.tab[data-doc-id="${CSS.escape(docId)}"]`) ?? null;
  }

  function menuItems(invoker: DocId, closeSavedEnabled: boolean): MenuEntry[] {
    return [
      { kind: "item", id: "tab.copyName", label: "ファイル名のコピー", disabled: false, keepOpen: true, run: (id) => copyName(invoker, id) },
      { kind: "separator" },
      { kind: "item", id: "tab.closeSaved", label: "保存済みのタブをすべて閉じる", disabled: !closeSavedEnabled, run: () => chooseCloseSaved(invoker) },
    ];
  }

  function openMenu(docId: DocId, x: number, y: number): void {
    let id = 0;
    id = contextMenu.open({
      items: menuItems(docId, closableSavedTabs(sharedShellContext()).length > 0),
      x,
      y,
      label: "タブのメニュー",
      onClose: (reason) => {
        if (menu?.id === id) menu = null;
        // Esc・Tab：呼び出し元のタブへ戻す。外のクリックはフォーカスを奪わない。項目の後のフォーカスは項目の処理が決める
        if (reason === "escape" || reason === "tab") tabElement(docId)?.focus();
      },
    });
    menu = { id, invoker: docId };
  }

  // 「保存済みのタブをすべて閉じる」の有効・無効の追従（共通の部品の update）
  $effect(() => {
    const m = menu;
    const enabled = canCloseSaved;
    // update は共通の部品の状態を読み書きするので、この effect の依存にしない（読むと書いた値で自分が動き直す）
    if (m !== null) untrack(() => contextMenu.update(m.id, menuItems(m.invoker, enabled)));
  });

  // Vault の切り替えを始めた・切り替わったら閉じる（古い Vault のタブへの操作を残さない。設計書 12.8.3）
  $effect(() => {
    const m = menu;
    if (m !== null && vaultSwitching.active) contextMenu.close("dismiss", m.id);
  });
  let lastGeneration = tabs.vaultGeneration;
  $effect(() => {
    const g = tabs.vaultGeneration;
    if (g === lastGeneration) return;
    lastGeneration = g;
    const m = untrack(() => menu);
    if (m !== null) contextMenu.close("dismiss", m.id);
  });

  // タブの並びが無くなったら（ファイルモードの空のウィンドウなど）、自分が開いたメニューも閉じる
  $effect(() => () => {
    const m = untrack(() => menu);
    if (m !== null) contextMenu.close("dismiss", m.id);
  });

  /** タブをドラッグしている間は、メニューを開かない（設計書 12.8.3） */
  function draggingNow(): boolean {
    return dragging !== null || tabDrag.docId !== null;
  }

  function oncontextmenu(e: MouseEvent, docId: DocId): void {
    e.preventDefault();
    e.stopPropagation();
    if (draggingNow()) return;
    openMenu(docId, e.clientX, e.clientY);
  }

  /** タブの上のキー：Enter・Space で前面にする。アプリケーションキー・Shift+F10 でメニューを開く（タブの下に出す） */
  function ontabkeydown(e: KeyboardEvent, docId: DocId): void {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      activateTab(sharedShellContext(), docId);
      return;
    }
    if (isMenuKey(e)) {
      e.preventDefault();
      if (draggingNow()) return;
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      openMenu(docId, rect.left, rect.bottom);
    }
  }

  /**
   * 「ファイル名のコピー」（設計書 12.8）：メニューが開いてフォーカスが項目にある間に書き込みを始め（keepOpen。待たない）、
   * すぐ閉じて呼び出し元のタブへフォーカスを戻す。名前は選んだときのそのタブの今のパスから求める（閉じられていれば何もしない）
   */
  function copyName(invoker: DocId, menuId: number): void {
    // Vault の切り替えの間は、古い Vault のタブの名前を書かない（メニューはもう閉じている。設計書 12.8.3）
    const tab = vaultSwitching.active ? null : sharedShellContext().tabs.get(invoker);
    if (tab !== null) void startNameCopy(nameForCopy(tab.path, "file"), "file");
    contextMenu.close("run", menuId);
    if (tab !== null) tabElement(invoker)?.focus();
  }

  /** 「保存済みのタブをすべて閉じる」：実行し、フォーカスを呼び出し元のタブ（閉じたら新しい前面）へ戻す */
  async function chooseCloseSaved(invoker: DocId): Promise<void> {
    await runCommand("tab.closeSaved");
    await tick();
    const ctx = sharedShellContext();
    if (ctx.tabs.get(invoker) !== null) {
      tabElement(invoker)?.focus();
      return;
    }
    if (frontDocId(ctx) !== null) {
      ctx.editor.focus();
      return;
    }
    // 新しい前面のタブが読み込み中（エディタは隠れていてフォーカスできない）なら、そのタブへ
    const active = ctx.tabs.activeDocId;
    if (active !== null) tabElement(active)?.focus();
  }
</script>

<div class="tabbar" role="tablist" aria-label="開いているノート" bind:this={tabbarEl}>
  {#each tabs.tabs as tab, i (tab.docId)}
    {@const status = statusOf(tab.docId)}
    {@const mark = tabMark(status)}
    <div
      class="tab"
      class:active={tab.docId === tabs.activeDocId}
      class:loading={status === null}
      class:drop-before={dropIndex === i && dragging !== null}
      class:drop-after={dropIndex === i + 1 && i === tabs.tabs.length - 1 && dragging !== null}
      role="tab"
      tabindex={tab.docId === tabs.activeDocId ? 0 : -1}
      aria-selected={tab.docId === tabs.activeDocId}
      title={status === null ? `${revealInvisible(tab.path)}（読み込み中）` : `${revealInvisible(tab.path)}（${statusLabel(status)}）`}
      draggable="true"
      data-doc-id={tab.docId}
      onclick={() => activateTab(sharedShellContext(), tab.docId)}
      onkeydown={(e) => ontabkeydown(e, tab.docId)}
      oncontextmenu={(e) => oncontextmenu(e, tab.docId)}
      onauxclick={(e) => onauxclick(e, tab.docId)}
      ondragstart={(e) => ondragstart(e, tab.docId, tab.path)}
      ondragenter={(e) => ondragover(e, i)}
      ondragover={(e) => ondragover(e, i)}
      {ondrop}
      {ondragend}
    >
      <span class="title">{revealInvisible(titleOf(tab.path))}</span>
      {#if mark}
        <span class="mark" class:warn={mark === "⚠"} aria-label={status ? statusLabel(status) : ""}>{mark}</span>
      {/if}
      <button type="button" class="close" aria-label="{revealInvisible(titleOf(tab.path))} を閉じる" title="閉じる (Ctrl+W)" onclick={(e) => onclose(e, tab.docId)}
        >×</button
      >
    </div>
  {/each}
</div>

<style>
  .tabbar {
    display: flex;
    align-items: stretch;
    overflow-x: auto;
    min-height: 32px;
    background: var(--pane-bg);
    border-bottom: 1px solid var(--border);
    scrollbar-width: thin;
  }
  .tab {
    display: flex;
    align-items: center;
    gap: 4px;
    max-width: 14rem;
    padding: 0 4px 0 12px;
    border-right: 1px solid var(--border);
    cursor: pointer;
    user-select: none;
    color: var(--muted);
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
    flex: none;
    position: relative;
  }
  .tab:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  /* アクティブ：下線型のタブ。留紺の文字（ダークは胡粉）＋茜の下線 2px（ダークは茜・ダーク用）。
     茜はこの画面でここだけに使う（1 画面 1 点。ペインのタブ・アウトライン・タグの選択・リンクの下線は留紺。DS3。設計書 12.11.8） */
  .tab.active {
    color: var(--heading);
    box-shadow: inset 0 -2px 0 var(--accent);
  }
  /* ハイコントラスト：内側の影（下線）は描かれないので、OS の選択の色の枠で示す（DS3） */
  @media (forced-colors: active) {
    .tab.active {
      border-bottom: 2px solid Highlight;
    }
  }
  .tab.loading .title {
    color: var(--muted); /* 読み込み中（透過でなく補足の色で薄く見せる。DS1） */
  }
  .tab.drop-before::before,
  .tab.drop-after::after {
    content: "";
    position: absolute;
    top: 4px;
    bottom: 4px;
    width: 2px;
    background: var(--focus);
  }
  .tab.drop-before::before {
    left: -1px;
  }
  .tab.drop-after::after {
    right: -1px;
  }
  .title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    /* 名前の中の右から左の文字が、前後の表示の向きに影響しないようにする（F1） */
    unicode-bidi: isolate;
  }
  .mark {
    font-size: 12px; /* font.size.xs（DS3） */
  }
  .mark.warn {
    color: var(--warn);
  }
  .close {
    border: none;
    background: transparent;
    color: inherit;
    width: 20px;
    height: 20px;
    border-radius: 4px;
    cursor: pointer;
    font: inherit;
    line-height: 1;
    padding: 0;
  }
  .close:hover {
    background: var(--hover-strong);
    color: var(--fg);
  }
</style>
