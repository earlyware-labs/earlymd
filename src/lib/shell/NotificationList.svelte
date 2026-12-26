<!--
  通知の表示（右下）。warning・error は閉じるまで残る。
-->
<script lang="ts">
  import { notifications } from "./notifications.svelte";
  import { revealInvisibleText } from "./visibleText";

  const levelLabel = { info: "お知らせ", warning: "注意", error: "エラー" } as const;
</script>

<div class="notifications" aria-live="polite">
  {#each notifications.items as n (n.id)}
    <div class="notification {n.level}" role={n.level === "error" ? "alert" : "status"}>
      <div class="head">
        <strong>{levelLabel[n.level]}</strong>
        <button type="button" class="btn btn-ghost btn-sm close" aria-label="通知を閉じる" onclick={() => notifications.dismiss(n.id)}>×</button>
      </div>
      <p>{revealInvisibleText(n.message)}</p>
      {#if n.details.length > 0}
        <ul>
          {#each n.details as d, i (i)}
            <li>{revealInvisibleText(d)}</li>
          {/each}
        </ul>
      {/if}
    </div>
  {/each}
</div>

<style>
  .notifications {
    position: fixed;
    right: 12px;
    bottom: 36px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: min(26rem, calc(100vw - 24px));
    z-index: 50;
    pointer-events: none;
  }
  .notification {
    pointer-events: auto;
    background: var(--raised);
    /* 中のボタンの hover は、通知の地（raised）より一段下げた地にする（ダークでは --hover が raised と同じ色のため） */
    --hover: var(--hover-raised);
    border: 1px solid var(--border);
    border-left: 4px solid var(--info);
    border-radius: 8px; /* アラート／トースト：角丸 8px・パディング 12px 16px・左帯 4px・shadow.md（ダークは影なし）。DS3 */
    padding: 12px 16px;
    box-shadow: var(--shadow-md);
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  /* 地は状態ごとの淡い地（アラート／トーストの *.subtle。ダークは *-container）。文字は本文の色（墨／胡粉）で、
     状態は先頭の文字（お知らせ・注意・エラー）と左帯でも示す（DS3） */
  .notification.info {
    background: var(--info-bg);
  }
  .notification.warning {
    background: var(--warn-bg);
    border-left-color: var(--warn-band);
  }
  .notification.error {
    background: var(--error-bg);
    border-left-color: var(--error);
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  p {
    margin: 4px 0 0;
  }
  ul {
    margin: 4px 0 0;
    padding-left: 20px; /* space.5（DS3） */
    max-height: 10rem;
    overflow: auto;
    word-break: break-all;
  }
  /* 閉じる（×）は ghost の sm の小さな四角（controls.css。DS2） */
  .close {
    width: 28px;
    padding: 0;
    font-size: 16px;
  }
</style>
