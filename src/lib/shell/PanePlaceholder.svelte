<!--
  ペインの中身の仮のもの。各ペインの担当（E2〜E5）が中身を作ったら、paneSlots.ts で置き換える。
-->
<script lang="ts">
  let { title }: { title: string } = $props();
</script>

<div class="placeholder">
  <p>{title}は準備中です。</p>
</div>

<style>
  .placeholder {
    padding: 1rem;
    color: var(--muted);
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  p {
    margin: 0;
  }
</style>
