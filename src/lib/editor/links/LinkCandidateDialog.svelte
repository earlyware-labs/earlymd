<!--
  同名のノートの候補を選ぶダイアログ（E7。設計書 11.3 の 4）。picker.svelte.ts の candidatePicker で出す。
  候補をクリック（または矢印キーで選んで Enter）で開く。Esc は取りやめ。
-->
<script lang="ts">
  import { candidatePicker } from "./picker.svelte";
  import { revealInvisible } from "../../shell/visibleText";

  let dialog: HTMLDialogElement | undefined = $state();
  let list: HTMLUListElement | undefined = $state();
  const request = $derived(candidatePicker.current);

  $effect(() => {
    if (dialog === undefined) return;
    if (request !== null && !dialog.open) {
      dialog.showModal();
      list?.querySelector("button")?.focus();
    } else if (request === null && dialog.open) dialog.close();
  });

  function onkeydown(e: KeyboardEvent): void {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const buttons = [...(list?.querySelectorAll("button") ?? [])];
    if (buttons.length === 0) return;
    const i = buttons.findIndex((b) => b === document.activeElement);
    const next = e.key === "ArrowDown" ? (i + 1) % buttons.length : (i - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus();
    e.preventDefault();
  }
</script>

<dialog
  bind:this={dialog}
  aria-labelledby="link-candidate-title"
  oncancel={(e) => {
    e.preventDefault();
    candidatePicker.answer(null);
  }}
>
  {#if request}
    <h2 id="link-candidate-title">開くノートを選んでください</h2>
    <p>「{request.link}」に一致するノートが {request.candidates.length} 件あります。</p>
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <ul bind:this={list} {onkeydown}>
      {#each request.candidates as path (path)}
        <li><button type="button" onclick={() => candidatePicker.answer(path)}>{revealInvisible(path)}</button></li>
      {/each}
    </ul>
    <footer>
      <button type="button" class="btn btn-outline" onclick={() => candidatePicker.answer(null)}>キャンセル</button>
    </footer>
  {/if}
</dialog>

<style>
  dialog {
    width: min(32rem, 90vw);
    border: 1px solid var(--border);
    border-radius: 12px; /* モーダル：角丸 12px（radius.lg）・パディング 24px・影（tokens.css の --shadow-modal）。DS3 */
    padding: 24px;
    box-shadow: var(--shadow-modal);
    background: var(--raised);
    /* 中の項目の hover は、メニューの地（raised）より一段下げた地にする（ダークでは --hover が raised と同じ色のため。DS1） */
    --hover: var(--hover-raised);
    color: var(--fg);
  }
  /* タイトル：留紺（ダークは胡粉）の bold（モーダルのタイトル。DS3。大きさは FS1 で 16px） */
  h2 {
    margin: 0 0 8px;
    color: var(--heading);
    font-size: 16px; /* FS1 の表のダイアログの見出し 16px（18px から。設計書 12.11.9） */
    font-weight: 700;
    line-height: 1.3;
  }
  p {
    margin: 0 0 0.5rem;
  }
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 16rem;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: 4px;
  }
  li button {
    display: block;
    width: 100%;
    text-align: left;
    padding: 4px 8px; /* space.1・space.2（DS3） */
    border: none;
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
    word-break: break-all;
  }
  li button:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  li button:focus {
    /* キーボードで選んだ項目は縹 2px の輪で示す（地は変えない。純白の上で 3:1 以上。メニューの中なので内側に描く。DS1） */
    outline: 2px solid var(--focus);
    outline-offset: -2px;
  }
  footer {
    display: flex;
    justify-content: flex-end;
    margin-top: 1rem;
  }
</style>
