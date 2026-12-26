<!--
  エディタを取り付ける場所（契約 frontend.md 4 章）。E1 が画面の中央のペインに置く。
  取り付けるのは getEditor() のエディタ（起動時に E1 が setEditor で本物に差し替えておく）。
-->
<script lang="ts">
  import type { EditorController } from "./api";
  import { getEditor } from "./controller";

  interface Props {
    /** 取り付けるエディタ（省略時は getEditor()。テストで差し替える）。 */
    editor?: EditorController;
  }

  let { editor = getEditor() }: Props = $props();
  let host: HTMLDivElement;

  $effect(() => editor.mount(host));
</script>

<div class="editor-pane" bind:this={host}></div>

<style>
  .editor-pane {
    height: 100%;
    min-height: 0;
    overflow: hidden;
  }
</style>
