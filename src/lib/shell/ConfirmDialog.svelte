<!--
  確認ダイアログ（confirm.svelte.ts の askConfirm で出す）。Esc は「キャンセル」と同じ。
-->
<script lang="ts">
  import { confirmDialog } from "./confirm.svelte";
  import { revealInvisibleText } from "./visibleText";

  let dialog: HTMLDialogElement | undefined = $state();
  const request = $derived(confirmDialog.current);

  $effect(() => {
    if (dialog === undefined) return;
    if (request !== null && !dialog.open) dialog.showModal();
    else if (request === null && dialog.open) dialog.close();
  });
</script>

<dialog
  bind:this={dialog}
  class="confirm"
  aria-labelledby="confirm-title"
  oncancel={(e) => {
    e.preventDefault();
    confirmDialog.answer(false);
  }}
>
  {#if request}
    <h2 id="confirm-title">{revealInvisibleText(request.title)}</h2>
    <p>{revealInvisibleText(request.message)}</p>
    {#if request.details && request.details.length > 0}
      <ul>
        {#each request.details as d, i (i)}
          <li>{revealInvisibleText(d)}</li>
        {/each}
      </ul>
    {/if}
    <footer>
      <button type="button" class="btn btn-outline" onclick={() => confirmDialog.answer(false)}>{request.cancelLabel ?? "キャンセル"}</button>
      <button
        type="button"
        class={["btn", request.danger ? "btn-danger" : "btn-primary"]}
        onclick={() => confirmDialog.answer(true)}
        >{request.confirmLabel ?? "続ける"}</button
      >
    </footer>
  {/if}
</dialog>

<style>
  dialog {
    width: min(480px, 90vw); /* モーダルの幅 480〜640px の下限（DS3） */
    border: 1px solid var(--border);
    border-radius: 12px; /* モーダル：角丸 12px（radius.lg）・パディング 24px・影（tokens.css の --shadow-modal）。DS3 */
    padding: 24px;
    box-shadow: var(--shadow-modal);
    background: var(--raised);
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
    margin: 0;
  }
  ul {
    margin: 0.5rem 0 0;
    max-height: 10rem;
    overflow: auto;
  }
  footer {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
    margin-top: 1rem;
  }
</style>
