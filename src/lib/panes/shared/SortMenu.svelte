<!--
  並び順のボタンとメニュー。ファイルツリー（TS1。設計書 12.5、F-12）とタグのペイン（TS2。設計書 12.9、S-06）で共有する。
  選択肢（値と表示）とメニューの aria-label は呼ぶ側が渡す。
  - ボタンを押す（Enter・Space・↓ でも）と、ボタンの下に並び順のメニューを出し、今の並び順の項目にフォーカスを移す。
  - メニューの中：↑・↓ で移動（端で反対側へ回る）、Home・End で最初・最後、Enter・Space（クリック）で選んで閉じてボタンへ戻る。
    Esc で閉じてボタンへ戻る。Tab で閉じる（フォーカスはボタンの次へ進む）。外のクリックで閉じ、クリック先のフォーカスを奪わない。
  - 今の並び順に印（✓）と aria-checked を付ける。画面からはみ出す場合は画面の中に収める。
-->
<script lang="ts" generics="T extends string">
  import { tick } from "svelte";

  let {
    order,
    options,
    menuLabel,
    onselect,
  }: {
    order: T;
    /** 選択肢（メニューの順）。先頭が既定 */
    options: readonly { readonly value: T; readonly label: string }[];
    /** メニューの aria-label */
    menuLabel: string;
    onselect: (order: T) => void;
  } = $props();

  let open = $state(false);
  let buttonEl: HTMLButtonElement | undefined = $state();
  let menuEl: HTMLDivElement | undefined = $state();
  let pos = $state({ x: 0, y: 0 });
  const label = $derived(`並び順：${(options.find((o) => o.value === order) ?? options[0])?.label ?? ""}`);

  function items(): HTMLButtonElement[] {
    return [...(menuEl?.querySelectorAll<HTMLButtonElement>("[role='menuitemradio']") ?? [])];
  }

  async function openMenu(): Promise<void> {
    const r = buttonEl?.getBoundingClientRect();
    pos = { x: r?.left ?? 0, y: r?.bottom ?? 0 };
    open = true;
    await tick();
    if (!open || !menuEl) return;
    const m = menuEl.getBoundingClientRect();
    pos = {
      x: Math.max(0, Math.min(pos.x, window.innerWidth - m.width)),
      y: Math.max(0, Math.min(pos.y, window.innerHeight - m.height)),
    };
    const i = options.findIndex((o) => o.value === order);
    items()[Math.max(0, i)]?.focus();
  }

  function close(returnFocus: boolean): void {
    if (!open) return;
    open = false;
    if (returnFocus) buttonEl?.focus();
  }

  function choose(value: T): void {
    close(true);
    onselect(value);
  }

  function onButtonClick(): void {
    if (open) close(false);
    else void openMenu();
  }

  function onButtonKey(e: KeyboardEvent): void {
    // Enter・Space はボタンのクリックとして開く
    if (e.key === "ArrowDown" && !open) {
      e.preventDefault();
      void openMenu();
    }
  }

  function onMenuKey(e: KeyboardEvent): void {
    const list = items();
    const at = list.findIndex((el) => el === document.activeElement);
    const focusAt = (i: number) => list[(i + list.length) % list.length]?.focus();
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        focusAt(at + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        focusAt(at < 0 ? list.length - 1 : at - 1);
        break;
      case "Home":
        e.preventDefault();
        focusAt(0);
        break;
      case "End":
        e.preventDefault();
        focusAt(list.length - 1);
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        close(true);
        break;
      case "Tab":
        // ボタンにフォーカスを戻してから閉じる。既定の動き（Tab）で、フォーカスはボタンの次（Shift なら前）へ進む
        close(true);
        break;
    }
  }

  /** 外のクリックで閉じる（クリック先のフォーカスは奪わない）。ボタンのクリックはボタンが開閉する。 */
  function onWindowMouseDown(e: MouseEvent): void {
    if (!open) return;
    const t = e.target;
    if (t instanceof Node && (menuEl?.contains(t) || buttonEl?.contains(t))) return;
    close(false);
  }
</script>

<svelte:window onmousedown={onWindowMouseDown} />

<button
  type="button"
  class="btn btn-ghost btn-sm sort-button"
  bind:this={buttonEl}
  title={label}
  aria-label={label}
  aria-haspopup="menu"
  aria-expanded={open}
  onclick={onButtonClick}
  onkeydown={onButtonKey}>並び順</button
>

{#if open}
  <div
    class="sort-menu"
    role="menu"
    aria-label={menuLabel}
    tabindex="-1"
    style:left="{pos.x}px"
    style:top="{pos.y}px"
    bind:this={menuEl}
    onkeydown={onMenuKey}
  >
    {#each options as o (o.value)}
      <button
        type="button"
        role="menuitemradio"
        aria-checked={o.value === order}
        tabindex="-1"
        data-order={o.value}
        onclick={() => choose(o.value)}
      >
        <span class="check" aria-hidden="true">{o.value === order ? "✓" : ""}</span>{o.label}
      </button>
    {/each}
  </div>
{/if}

<style>
  /* ボタンの形と色は ghost の sm（controls.css。DS2）。メニューを開いている間は hover の地のまま */
  .sort-button[aria-expanded="true"] {
    background: var(--hover);
  }
  .sort-menu {
    position: fixed;
    z-index: 50;
    display: flex;
    flex-direction: column;
    min-width: 180px;
    padding: 4px 0;
    background: var(--raised);
    /* 中の項目の hover は、メニューの地（raised）より一段下げた地にする（ダークでは --hover が raised と同じ色のため。DS1） */
    --hover: var(--hover-raised);
    border: 1px solid var(--border);
    border-radius: 8px; /* radius.md（DS3） */
    box-shadow: var(--shadow-sm); /* shadow.sm（ドロップダウンの影。ダークは影なし。tokens.css。DS3） */
    outline: none;
  }
  .sort-menu button {
    display: flex;
    align-items: center;
    border: none;
    background: transparent;
    color: var(--fg);
    text-align: left;
    padding: 8px 12px 8px 4px; /* space.2・space.3（DS3。ほかのメニューと同じ高さ） */
    font: inherit;
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
    cursor: pointer;
  }
  .sort-menu button:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  /* 今の並び順：ドロップダウンの選択中の形で、留紺・極淡の地＋留紺の semibold（ダークは一段下げた地＋胡粉。印（✓）も前のまま。DS3） */
  .sort-menu button[aria-checked="true"] {
    background: var(--hover);
    --muted: var(--muted-hover);
    color: var(--heading);
    font-weight: 600;
  }
  /* キーボードで選んでいる間は地を白（メニューの地）に戻す（ライトの縹の輪は留紺・極淡の上で 2.83:1 と足りないため。選択中は印（✓）と 600 で分かる） */
  .sort-menu button[aria-checked="true"]:focus-visible {
    background: transparent;
  }
  .sort-menu button:focus-visible {
    /* キーボードで選んだ項目は縹 2px の輪で示す（地は変えない。純白の上で 3:1 以上。メニューの中なので内側に描く。DS1） */
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  .check {
    display: inline-block;
    width: 1.4em;
    text-align: center;
  }
</style>
