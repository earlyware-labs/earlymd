<!--
  保存のダイアログ（E6。設計書 8.2・8.4）：競合、ファイルの消失、未保存の確認、保存先の入力。
  dialogs.svelte.ts の saveDialogs が出す問いを 1 つずつ表示する。Esc は「後で決める」「キャンセル」と同じ。
-->
<script lang="ts">
  import { tabTitle } from "../../stores/tabs.svelte";
  import { statusLabel } from "../../shell/labels";
  import type { UnsavedGuardReason } from "../../shell/guards";
  import { saveDialogs } from "./dialogs.svelte";
  import { revealInvisible, revealInvisibleText } from "../../shell/visibleText";

  let dialog: HTMLDialogElement | undefined = $state();
  let pathInput: HTMLInputElement | undefined = $state();
  let pathValue = $state("");
  const current = $derived(saveDialogs.current);

  $effect(() => {
    if (dialog === undefined) return;
    if (current !== null && !dialog.open) dialog.showModal();
    else if (current === null && dialog.open) dialog.close();
  });

  // 保存先の入力：初期値を入れて選択する
  $effect(() => {
    if (current?.kind !== "path") return;
    pathValue = current.request.initial;
    queueMicrotask(() => {
      pathInput?.focus();
      pathInput?.select();
    });
  });

  function leaveMessage(reason: UnsavedGuardReason, total: number): string {
    const subject = total > 1 ? "保存されていない変更があるノートがあります。" : "このノートには保存されていない変更があります。";
    switch (reason) {
      case "close-tab":
        return `${subject}閉じる前にどうしますか？`;
      case "switch-vault":
        return `${subject}別のノート保管フォルダを開く前にどうしますか？`;
      case "trash":
        return `${subject}ごみ箱へ送る前にどうしますか？`;
      case "exit":
        return `${subject}保存できなかったため、終了を止めています。どうしますか？`;
    }
  }

  function submitPath(e: SubmitEvent): void {
    e.preventDefault();
    const v = pathValue.trim();
    saveDialogs.answer(v === "" ? null : v);
  }
</script>

<dialog
  bind:this={dialog}
  class="save-dialog"
  class:wide={current?.kind === "conflict"}
  aria-labelledby="save-dialog-title"
  oncancel={(e) => {
    e.preventDefault();
    saveDialogs.answer(null);
  }}
>
  {#if current?.kind === "conflict"}
    {@const r = current.request}
    <h2 id="save-dialog-title">外部で変更されています</h2>
    <p>「{revealInvisible(r.path)}」は、最後に読み込んだ（保存した）後に外部で変更されたため、保存していません。どちらの内容を残しますか？</p>
    <div class="compare">
      <section>
        <h3>自分の内容（エディタ）</h3>
        <pre>{r.mine}</pre>
      </section>
      <section>
        <h3>外部の内容（ディスク）</h3>
        {#if r.disk === null}
          <p class="muted">ディスクの内容を読めませんでした。</p>
        {:else}
          <pre>{r.disk}</pre>
        {/if}
      </section>
    </div>
    <footer>
      <button type="button" class="btn btn-outline" onclick={() => saveDialogs.answer("later")}>後で決める</button>
      <button type="button" class="btn btn-outline" onclick={() => saveDialogs.answer("save-as")}>自分の内容を別名で保存…</button>
      <button type="button" class="btn btn-danger" onclick={() => saveDialogs.answer("reload")}>外部の内容を読み込む</button>
      <button type="button" class="btn btn-danger" onclick={() => saveDialogs.answer("overwrite")}>自分の内容で上書き</button>
    </footer>
  {:else if current?.kind === "missing"}
    {@const r = current.request}
    <h2 id="save-dialog-title">ファイルが見つかりません</h2>
    <p>
      {#if r.movedTo}
        「{revealInvisible(r.path)}」は外部で「{revealInvisible(r.movedTo)}」へ名前変更・移動されたため、保存していません。
      {:else}
        「{revealInvisible(r.path)}」は外部で削除・移動されたため、保存していません。
      {/if}
      エディタの内容をどうしますか？
    </p>
    <footer>
      <button type="button" class="btn btn-outline" onclick={() => saveDialogs.answer("later")}>後で決める</button>
      <button type="button" class="btn btn-danger" onclick={() => saveDialogs.answer("discard")}
        >{r.withinLeave ? "破棄" : "破棄してタブを閉じる"}</button
      >
      <button type="button" class="btn btn-outline" onclick={() => saveDialogs.answer("save-elsewhere")}>別の場所に保存…</button>
      <button type="button" class="btn btn-primary" onclick={() => saveDialogs.answer("recreate")}>元の場所に作り直す</button>
    </footer>
  {:else if current?.kind === "unsaved"}
    {@const r = current.request}
    <h2 id="save-dialog-title">
      保存されていない変更があります{r.total > 1 ? `（${r.index} / ${r.total}）` : ""}
    </h2>
    <p>{leaveMessage(r.reason, r.total)}</p>
    <ul>
      <li>
        {revealInvisible(tabTitle(r.path))}（{statusLabel(r.status)}）{#if r.lastError}<br /><span class="muted">{revealInvisibleText(r.lastError)}</span>{/if}
      </li>
    </ul>
    <footer>
      <button type="button" class="btn btn-outline" onclick={() => saveDialogs.answer("cancel")}>キャンセル</button>
      <button type="button" class="btn btn-danger" onclick={() => saveDialogs.answer("discard")}>破棄</button>
      <button type="button" class="btn btn-outline" onclick={() => saveDialogs.answer("save-as")}>別名で保存…</button>
      <button type="button" class="btn btn-primary" onclick={() => saveDialogs.answer("save")}>保存</button>
    </footer>
  {:else if current?.kind === "path"}
    {@const r = current.request}
    <form onsubmit={submitPath}>
      <h2 id="save-dialog-title">{revealInvisibleText(r.title)}</h2>
      <label>
        <span>{revealInvisibleText(r.message)}</span>
        <input class="input" bind:this={pathInput} bind:value={pathValue} type="text" spellcheck="false" />
      </label>
      <footer>
        <button type="button" class="btn btn-outline" onclick={() => saveDialogs.answer(null)}>キャンセル</button>
        <button type="submit" class="btn btn-primary">保存</button>
      </footer>
    </form>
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
  dialog.wide {
    width: min(60rem, 94vw);
  }
  /* タイトル：留紺（ダークは胡粉）の bold（モーダルのタイトル。DS3。大きさは FS1 で 16px） */
  h2 {
    margin: 0 0 8px;
    color: var(--heading);
    font-size: 16px; /* FS1 の表のダイアログの見出し 16px（18px から。設計書 12.11.9） */
    font-weight: 700;
    line-height: 1.3;
  }
  /* 見比べる 2 つの欄の見出し：H4（千歳緑の 15px bold。ダークは胡粉。サブ見出し。DS3） */
  h3 {
    margin: 0 0 4px;
    color: var(--subheading);
    font-size: 15px;
    font-weight: 700;
    line-height: 1.4;
  }
  p {
    margin: 0;
  }
  ul {
    margin: 0.5rem 0 0;
  }
  .muted {
    color: var(--muted);
    font-size: 13px; /* 補足 13px（DS3） */
  }
  .compare {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.75rem;
    margin-top: 0.75rem;
  }
  .compare section {
    min-width: 0;
  }
  pre {
    margin: 0;
    max-height: 40vh;
    overflow: auto;
    padding: 0.5rem;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--pane-bg);
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--font-mono);
    font-size: 13px; /* コードの字 13px（DS3） */
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.5rem;
    margin-top: 1rem;
  }
</style>
