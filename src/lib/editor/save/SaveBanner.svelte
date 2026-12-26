<!--
  前面のノートの上部に出す帯（E6。設計書 8.2・8.4）。
  - 保存失敗：理由と自動の再試行、手動の再試行ボタン
  - 競合・ファイルの消失：選択のダイアログを開くボタン
  - 外部で変更・削除・移動された（externalChange）：その旨と、確かめる・閉じるボタン
-->
<script lang="ts">
  import { documents, hasUnsavedChanges } from "../../stores/documents.svelte";
  import { tabs } from "../../stores/tabs.svelte";
  import { appSaveManager, closeTabFromBanner } from "./install";
  import { saveNotices } from "./notices.svelte";
  import { BANNER_ACTIONS } from "./bannerActions";

  const doc = $derived(tabs.activeDocId === null ? null : documents.get(tabs.activeDocId));
  const notice = $derived(doc ? saveNotices.get(doc.docId) : null);
</script>

<!-- 外部変更の帯は読み取り専用のタブにも出す（読み込み直すと読み取り専用でなくなることがある） -->
{#if doc}
  {#if doc.readOnly === null && doc.phase === "failed"}
    <div class="banner error" role="alert">
      <span>保存できませんでした。内容はエディタに残っています。{doc.lastError ? `（${doc.lastError}）` : ""}</span>
      <button type="button" class="btn btn-outline btn-sm" onclick={() => void appSaveManager()?.retry(doc.docId)}>{BANNER_ACTIONS.retry}</button>
    </div>
  {:else if doc.readOnly === null && doc.phase === "conflict"}
    <div class="banner warn" role="alert">
      <span>外部で変更されたため、保存していません。</span>
      <button type="button" class="btn btn-outline btn-sm" onclick={() => void appSaveManager()?.resolveBlocked(doc.docId)}>{BANNER_ACTIONS.chooseConflict}</button>
    </div>
  {:else if doc.readOnly === null && doc.phase === "missing"}
    <div class="banner warn" role="alert">
      <span>ファイルが見つからないため、保存していません。</span>
      <button type="button" class="btn btn-outline btn-sm" onclick={() => void appSaveManager()?.resolveBlocked(doc.docId)}>{BANNER_ACTIONS.chooseMissing}</button>
    </div>
  {:else if doc.externalChange}
    <div class="banner warn" role="status">
      {#if notice?.kind === "removed" || notice?.kind === "renamed"}
        <span>
          {notice.kind === "renamed" && notice.to
            ? `このノートのファイルは外部で「${notice.to}」へ名前変更・移動されました。`
            : "このノートのファイルは外部で削除されました。"}
          {hasUnsavedChanges(doc) ? "次の保存で、どうするか尋ねます。" : ""}
        </span>
        {#if hasUnsavedChanges(doc)}
          <button type="button" class="btn btn-outline btn-sm" onclick={() => void appSaveManager()?.checkExternal(doc.docId)}>{BANNER_ACTIONS.check}</button>
        {:else}
          <button type="button" class="btn btn-outline btn-sm" onclick={() => appSaveManager()?.dismissNotice(doc.docId)}>このまま開いておく</button>
          <button type="button" class="btn btn-outline btn-sm" onclick={() => closeTabFromBanner(doc.docId)}>タブを閉じる</button>
        {/if}
      {:else}
        <!-- 未編集なら読み込み直し、未保存の入力があれば入力を保つ競合の確認へ進む（checkExternal） -->
        <span>
          {hasUnsavedChanges(doc)
            ? "外部で変更されました。次の保存で、どちらの内容を残すか尋ねます。"
            : "外部で変更された可能性があります（まだ読み込み直していません）。"}
        </span>
        <button type="button" class="btn btn-outline btn-sm" onclick={() => void appSaveManager()?.checkExternal(doc.docId)}>{BANNER_ACTIONS.check}</button>
      {/if}
    </div>
  {/if}
{/if}

<style>
  .banner {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 4px 12px; /* space.1・space.3（ガイドラインのアラートの 12px 16px では帯が高くなるので、上下は 4px のまま。DS3） */
    font-size: 13px; /* 帯の文は補足の 13px のまま（FS1） */
    border-bottom: 1px solid var(--border);
  }
  .banner span {
    flex: 1;
    min-width: 0;
  }
  /* 左帯 4px（アラートの *.DEFAULT の帯。通知と同じ色。DS3） */
  .warn {
    background: var(--warn-bg);
    border-left: 4px solid var(--warn-band);
  }
  .error {
    background: var(--error-bg);
    border-left: 4px solid var(--error);
  }
  button {
    flex: none;
  }
</style>
