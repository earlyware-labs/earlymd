<!--
  ペインの境界。ドラッグで幅を変える（U-04）。キーボードでは ← → で 16px ずつ変える。
  side は、この境界が幅を決めるペイン（left なら左ペインの右端、right なら右ペインの左端）。
-->
<script lang="ts">
  import { layout, MAX_PANE_WIDTH, MIN_PANE_WIDTH, type Side } from "./layout.svelte";

  let { side }: { side: Side } = $props();

  const width = $derived(side === "left" ? layout.leftWidth : layout.rightWidth);
  let drag: { startX: number; startWidth: number } | null = null;

  function setWidth(next: number): void {
    layout.setWidth(side, next, window.innerWidth);
  }

  function onpointerdown(e: PointerEvent): void {
    if (e.button !== 0) return;
    drag = { startX: e.clientX, startWidth: width };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    e.preventDefault();
  }

  function onpointermove(e: PointerEvent): void {
    if (drag === null) return;
    const dx = e.clientX - drag.startX;
    setWidth(side === "left" ? drag.startWidth + dx : drag.startWidth - dx);
  }

  function onpointerup(e: PointerEvent): void {
    if (drag === null) return;
    drag = null;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  }

  function onkeydown(e: KeyboardEvent): void {
    const step = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
    if (step === 0) return;
    e.preventDefault();
    setWidth(side === "left" ? width + step : width - step);
  }
</script>

<!-- 幅を変えられる境界（フォーカスできる separator。WAI-ARIA の window splitter）なので、操作を受け付ける -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="splitter"
  role="separator"
  aria-orientation="vertical"
  aria-label={side === "left" ? "左ペインの幅" : "右ペインの幅"}
  aria-valuenow={width}
  aria-valuemin={MIN_PANE_WIDTH}
  aria-valuemax={MAX_PANE_WIDTH}
  tabindex="0"
  {onpointerdown}
  {onpointermove}
  {onpointerup}
  onpointercancel={onpointerup}
  {onkeydown}
></div>

<style>
  .splitter {
    width: 5px;
    flex: none;
    cursor: col-resize;
    background: var(--border);
    background-clip: content-box;
    padding: 0 2px;
    box-sizing: border-box;
    touch-action: none;
  }
  .splitter:hover,
  .splitter:focus-visible {
    background: var(--focus);
    padding: 0 1px;
    outline: none;
  }
</style>
