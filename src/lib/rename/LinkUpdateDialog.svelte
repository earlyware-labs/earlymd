<!--
  リンク一括更新のダイアログ（E9。設計書 11.4 の手順 2・5）。linkUpdateStore.svelte.ts のストアを表示する。
  - 確認：「リンクも書き換える／書き換えない／キャンセル」。Esc はキャンセル。件数が不正確なら書き換えを選べない。
  - 結果：書き換えなかったノートの一覧（チェックで選ぶ）と「もう一度試す」。Esc・「閉じる」で閉じる。
    外部の内容を競合コピーに残したノートも一覧に出す（F1）。
-->
<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import { vaultPathKey } from "../ipc/path";
  import { tabs } from "../stores/tabs.svelte";
  import { linkUpdateDialog } from "./linkUpdateStore.svelte";
  import { revealInvisible, revealInvisibleText } from "../shell/visibleText";

  let choiceDialog: HTMLDialogElement | undefined = $state();
  let resultDialog: HTMLDialogElement | undefined = $state();
  const choice = $derived(linkUpdateDialog.choice);
  const result = $derived(linkUpdateDialog.result);
  /** 一覧で選ばないことにしたノート（パスのキー。既定はすべて選ぶ）。 */
  const unchecked = new SvelteSet<string>();
  const selected = $derived(
    result === null ? [] : result.problems.map((p) => p.path).filter((p) => !unchecked.has(vaultPathKey(p))),
  );

  $effect(() => {
    if (choiceDialog === undefined) return;
    if (choice !== null && !choiceDialog.open) {
      choiceDialog.showModal();
      // 既定の選択にフォーカスを置く（件数が 0 で正確なら「リンクも書き換える」）
      const which = choice.defaultChoice === "rewrite" && choice.rewriteDisabledReason !== null ? "cancel" : choice.defaultChoice;
      choiceDialog.querySelector<HTMLButtonElement>(`button[data-choice="${which}"]`)?.focus();
    } else if (choice === null && choiceDialog.open) choiceDialog.close();
  });

  $effect(() => {
    if (resultDialog === undefined) return;
    if (result !== null && !resultDialog.open) {
      unchecked.clear();
      resultDialog.showModal();
    } else if (result === null && resultDialog.open) resultDialog.close();
  });

  // Vault が切り替わったら、前の Vault の結果を閉じる
  $effect(() => {
    linkUpdateDialog.closeIfVaultChanged(tabs.vaultGeneration);
  });
</script>

<dialog
  bind:this={choiceDialog}
  class="link-update"
  aria-labelledby="rename-choice-title"
  oncancel={(e) => {
    e.preventDefault();
    linkUpdateDialog.answer("cancel");
  }}
>
  {#if choice}
    <h2 id="rename-choice-title">{revealInvisibleText(choice.title)}</h2>
    <p>{revealInvisibleText(choice.message)}</p>
    {#if choice.details && choice.details.length > 0}
      <ul>
        {#each choice.details as d, i (i)}
          <li>{revealInvisibleText(d)}</li>
        {/each}
      </ul>
    {/if}
    {#if choice.rewriteDisabledReason}
      <p class="note">{choice.rewriteDisabledReason}</p>
    {/if}
    <footer>
      <button type="button" class="btn btn-outline" data-choice="cancel" onclick={() => linkUpdateDialog.answer("cancel")}
        >{choice.cancelLabel ?? "キャンセル"}</button
      >
      <button
        type="button"
        class={["btn", choice.danger ? "btn-danger" : "btn-outline"]}
        data-choice="keep"
        onclick={() => linkUpdateDialog.answer("keep")}
        >{choice.confirmLabel ?? "書き換えない"}</button
      >
      <button
        type="button"
        class="btn btn-primary"
        data-choice="rewrite"
        disabled={choice.rewriteDisabledReason !== null}
        title={choice.rewriteDisabledReason ?? undefined}
        onclick={() => linkUpdateDialog.answer("rewrite")}>{choice.rewriteLabel}</button
      >
    </footer>
  {/if}
</dialog>

<dialog
  bind:this={resultDialog}
  class="link-update"
  aria-labelledby="link-update-result-title"
  oncancel={(e) => {
    e.preventDefault();
    linkUpdateDialog.closeResult();
  }}
>
  {#if result}
    <h2 id="link-update-result-title">{result.problems.length > 0 ? "リンクを書き換えられなかったノートがあります" : "外部の内容を別のファイルに残したノートがあります"}</h2>
    <p>{revealInvisibleText(result.summary)}</p>
    {#if result.problems.length > 0}
      <p>次のノートはリンクを書き換えていません（ほかのノートの書き換えは戻していません）。</p>
    {/if}
    {#if result.problems.length > 0}
    <ul class="problems">
      {#each result.problems as p (vaultPathKey(p.path))}
        <li>
          <label>
            <input
              type="checkbox"
              checked={!unchecked.has(vaultPathKey(p.path))}
              disabled={result.running}
              onchange={(e) => {
                if (e.currentTarget.checked) unchecked.delete(vaultPathKey(p.path));
                else unchecked.add(vaultPathKey(p.path));
              }}
            />
            <span class="path">{revealInvisible(p.path)}</span>
          </label>
          {#each p.reasons as r, i (i)}
            <span class="reason">{revealInvisibleText(r.message)}</span>
          {/each}
        </li>
      {/each}
    </ul>
    {/if}
    {#if (result.conflictCopies ?? []).length > 0}
      <p>次のノートは、リンクを書き換えて保存する直前に外部で書き換えられていたため、外部の内容を別のファイル（競合コピー）に残しました。</p>
      <ul class="conflict-copies">
        {#each result.conflictCopies ?? [] as c (vaultPathKey(c.copy))}
          <li><span class="path">{revealInvisible(c.path)}</span><span class="reason">外部の内容：<span class="copy">{revealInvisible(c.copy)}</span></span></li>
        {/each}
      </ul>
    {/if}
    {#if result.error}
      <p class="error" role="alert">{result.error}</p>
    {/if}
    <footer>
      <button type="button" class="btn btn-outline" onclick={() => linkUpdateDialog.closeResult()}>閉じる</button>
      {#if result.problems.length > 0}
        <button
          type="button"
          class="btn btn-primary"
          disabled={result.running || selected.length === 0}
          onclick={() => linkUpdateDialog.retry(selected)}>{result.running ? "書き換え中…" : "もう一度試す"}</button
        >
      {/if}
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
    margin: 0.5rem 0 0;
    max-height: 12rem;
    overflow: auto;
  }
  .problems,
  .conflict-copies {
    list-style: none;
    padding: 0;
  }
  .problems li,
  .conflict-copies li {
    display: flex;
    flex-direction: column;
    padding: 0.25rem 0;
    border-bottom: 1px solid var(--border);
  }
  .path {
    word-break: break-all;
  }
  .reason,
  .note {
    color: var(--muted);
    font-size: 13px; /* 補足 13px（DS3） */
  }
  .error {
    /* ダイアログ（raised）の上の小文字。ダークは胡粉（品紅・ダーク用は raised の上で 4.33:1） */
    color: var(--error-on-raised);
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
    margin-top: 1rem;
  }
</style>
