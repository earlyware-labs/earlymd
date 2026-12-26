<script lang="ts">
  /**
   * EarlyMD の右クリックのメニューの部品（設計書 12.7.3・12.7.4。CM1）。App.svelte に 1 つだけ置く。
   *
   * - 開くと、最初の有効な項目にフォーカスを移す（すべて無効ならメニュー自体。12.4 と同じ）。
   * - ↑・↓ で有効な項目の間を移動（無効の項目と区切り線は飛ばし、端で回る）。Home・End。Enter・Space で選ぶ。
   * - Esc・Tab で閉じる（呼び出し元へフォーカスを戻すのは onClose の役目）。Esc はダイアログの cancel を起こさない。
   * - 外のクリックで閉じ、クリックした先のフォーカスを奪わない。ウィンドウがフォーカスを失った・大きさが変わったときも閉じる。
   * - メニュー全体を画面の中に収める。モーダルのダイアログの中の入力欄なら、ダイアログの中に置く（外は操作できないため）。
   */
  import { tick } from "svelte";
  import { clampMenuPosition, contextMenu, type ContextMenuStore, type MenuItemEntry } from "./menuStore.svelte";

  interface Props {
    store?: ContextMenuStore;
  }
  let { store = contextMenu }: Props = $props();

  const menu = $derived(store.current);
  let menuEl: HTMLDivElement | undefined = $state();
  let position = $state<{ x: number; y: number } | null>(null);

  /**
   * 要素を container（無ければ body）の中へ移し、キーと右クリックの受け手を要素に直接付ける。
   * Svelte の onkeydown などは画面の根元で受ける（委譲）ので、そこで伝播を止めても、メニューを含むダイアログ・body の
   * 受け手には既に届いている。直接付ければ、メニューのキー（Esc など）はダイアログ・エディタ・入力欄へ届かない。
   * 開いたメニューを別のメニューで置き換えると（閉じずに open）、同じ要素のまま container だけが変わる。そのときは
   * 新しい置き場所へ移す（body のメニューをダイアログの入力欄のメニューで置き換えたとき、モーダルの外に残さないため）
   */
  function portal(node: HTMLElement, container: Element | null | undefined) {
    const place = (c: Element | null | undefined): void => {
      const target = c ?? document.body;
      if (node.parentElement !== target) target.appendChild(node);
    };
    place(container);
    node.addEventListener("keydown", onkeydown);
    node.addEventListener("contextmenu", oncontextmenu);
    return {
      update(next: Element | null | undefined) {
        place(next);
      },
      destroy() {
        node.removeEventListener("keydown", onkeydown);
        node.removeEventListener("contextmenu", oncontextmenu);
        node.remove();
      },
    };
  }

  function enabledButtons(): HTMLButtonElement[] {
    if (!menuEl) return [];
    return [...menuEl.querySelectorAll<HTMLButtonElement>("button[role='menuitem']:not(:disabled)")];
  }

  // 開いたら位置を収め、最初の有効な項目（無ければメニュー自体）にフォーカスを移す
  let shownId = 0;
  $effect(() => {
    const m = menu;
    if (m === null) {
      position = null;
      shownId = 0;
      return;
    }
    if (m.id === shownId) return;
    shownId = m.id;
    position = { x: m.x, y: m.y };
    void tick().then(() => {
      if (!menuEl || store.current?.id !== m.id) return;
      const r = menuEl.getBoundingClientRect();
      position = clampMenuPosition(m.x, m.y, r.width, r.height, window.innerWidth, window.innerHeight);
      const first = enabledButtons()[0];
      if (first) first.focus();
      else menuEl.focus();
    });
  });

  // 開いたままの項目の差し替え（store.update。CN1）：差し替えの前にフォーカスがメニューの中にあったかを覚え、差し替えた後に
  // フォーカスのある項目が無効になった（・無くなった）なら、メニュー自体へ移す（開いたときに有効な項目が無い場合と同じ）
  let focusWasInside = false;
  $effect.pre(() => {
    const m = menu;
    focusWasInside = m !== null && m.id === shownId && menuEl !== undefined && menuEl.contains(document.activeElement);
  });
  $effect(() => {
    const m = menu;
    if (m === null || m.id !== shownId || !focusWasInside || !menuEl) return;
    const active = document.activeElement;
    const lost = !(active instanceof HTMLElement) || !menuEl.contains(active) || (active instanceof HTMLButtonElement && active.disabled);
    if (lost) menuEl.focus();
  });

  function moveFocus(step: 1 | -1 | "first" | "last"): void {
    const buttons = enabledButtons();
    if (buttons.length === 0) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (step === "first") next = 0;
    else if (step === "last") next = buttons.length - 1;
    else if (current === -1) next = step === 1 ? 0 : buttons.length - 1;
    else next = (current + step + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }

  function onkeydown(e: KeyboardEvent): void {
    const m = store.current;
    if (m === null) return;
    // メニューの中のキーは、ダイアログ（Esc の cancel）・エディタ・入力欄へ渡さない
    const handled = ["ArrowDown", "ArrowUp", "Home", "End", "Enter", " ", "Escape", "Tab"].includes(e.key);
    if (!handled) return;
    e.preventDefault();
    e.stopPropagation();
    switch (e.key) {
      case "ArrowDown":
        moveFocus(1);
        break;
      case "ArrowUp":
        moveFocus(-1);
        break;
      case "Home":
        moveFocus("first");
        break;
      case "End":
        moveFocus("last");
        break;
      case "Enter":
      case " ": {
        const id = (document.activeElement as HTMLElement | null)?.dataset?.itemId;
        if (id !== undefined && menuEl?.contains(document.activeElement)) void store.activate(id);
        break;
      }
      case "Escape":
        store.close("escape", m.id);
        break;
      case "Tab":
        store.close("tab", m.id);
        break;
    }
  }

  function onclick(e: MouseEvent, item: MenuItemEntry): void {
    e.preventDefault();
    void store.activate(item.id);
  }

  // 外を押したら閉じる（押した先のフォーカスは奪わない）。捕捉の段階で受ける（伝播を止める部品の上でも閉じる）
  function onwindowpointerdown(e: PointerEvent): void {
    if (store.current === null) return;
    const t = e.target;
    if (t instanceof Node && menuEl?.contains(t)) return;
    store.close("outside");
  }

  function dismiss(): void {
    store.close("dismiss");
  }

  // メニューの上の右クリックでは何もしない（開き直さない。標準のメニューも出さない）
  function oncontextmenu(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
  }
</script>

<svelte:window onpointerdowncapture={onwindowpointerdown} onblur={dismiss} onresize={dismiss} />

{#if menu !== null}
  <div
    class="context-menu"
    role="menu"
    aria-label={menu.label}
    tabindex="-1"
    style:left="{(position ?? menu).x}px"
    style:top="{(position ?? menu).y}px"
    bind:this={menuEl}
    use:portal={menu.container}
  >
    {#each menu.items as entry, i (entry.kind === "item" ? entry.id : `sep-${i}`)}
      {#if entry.kind === "separator"}
        <div class="separator" role="separator"></div>
      {:else}
        {@const busy = menu.busyItemId === entry.id}
        <button
          type="button"
          role="menuitem"
          data-item-id={entry.id}
          class:danger={entry.danger === true}
          disabled={entry.disabled}
          aria-disabled={menu.busyItemId !== null && !busy ? "true" : undefined}
          aria-busy={busy ? "true" : undefined}
          aria-keyshortcuts={entry.shortcut}
          onclick={(e) => onclick(e, entry)}
        >
          <span class="label">{busy ? "読み取り中…" : entry.label}</span>
          {#if entry.shortcut}<span class="shortcut" aria-hidden="true">{entry.shortcut}</span>{/if}
        </button>
      {/if}
    {/each}
  </div>
{/if}

<style>
  /* 見た目はタブのメニュー（TabBar.svelte の .tab-menu）に揃える */
  .context-menu {
    position: fixed;
    z-index: 50;
    min-width: 14rem;
    padding: 4px;
    background: var(--raised);
    /* 中の項目の hover は、メニューの地（raised）より一段下げた地にする（ダークでは --hover が raised と同じ色のため。DS1） */
    --hover: var(--hover-raised);
    border: 1px solid var(--border);
    border-radius: 8px; /* radius.md（DS3） */
    box-shadow: var(--shadow-sm); /* shadow.sm（ドロップダウンの影。ダークは影なし。tokens.css。DS3） */
    display: flex;
    flex-direction: column;
    outline: none;
  }
  .context-menu button {
    display: flex;
    justify-content: space-between;
    gap: 2rem;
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
  .context-menu button:hover:not(:disabled),
  .context-menu button:focus-visible {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  .context-menu button:disabled,
  .context-menu button[aria-disabled="true"] {
    color: var(--muted);
    cursor: default;
  }
  .context-menu button.danger:not(:disabled) {
    /* メニュー（raised）の上の小文字。ダークは胡粉（品紅・ダーク用は raised の上で 4.33:1） */
    color: var(--error-on-raised);
  }
  .shortcut {
    color: var(--muted);
  }
  .separator {
    height: 1px;
    margin: 4px 8px;
    background: var(--border);
  }
</style>
