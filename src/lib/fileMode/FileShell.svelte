<!--
  ファイルモードの画面の枠（設計書 12.6.6。FM1）。

  ┌ FileTitleBar（[≡] メニュー、前面のファイル名、右ペインの開閉） ──────┐
  │ TabBar（同じ名前のタブはフォルダ名で見分ける）             │ 右ペイン     │
  │ 帯（今の Vault の中のファイル：「Vault のウィンドウで開く」）  │ アウトライン │
  │ EditorHost（エディタ）／タブが無ければ EmptyFileScreen     │             │
  └ StatusBar（保存の状態・ファイルの絶対パス・行・列・文字コード） ────────┘
  左のペイン（ファイルツリー・検索・タグ）とバックリンクは無い。保存・ライブプレビュー・外部変更の扱いは Vault モードと同じ。
-->
<script lang="ts">
  import { onMount } from "svelte";
  import AboutDialog from "../about/AboutDialog.svelte";
  import SaveDialogs from "../editor/save/SaveDialogs.svelte";
  import { ipc } from "../ipc/ipc";
  import { vaultPathKey } from "../ipc/path";
  import OutlinePane from "../panes/outline/OutlinePane.svelte";
  import { runCommand } from "../shell/commands";
  import ConfirmDialog from "../shell/ConfirmDialog.svelte";
  import EditorHost from "../shell/EditorHost.svelte";
  import { editorStatus } from "../shell/editorStatus.svelte";
  import { commandForKey } from "../shell/keymap";
  import { describeError } from "../shell/labels";
  import { layout } from "../shell/layout.svelte";
  import NotificationList from "../shell/NotificationList.svelte";
  import { notify } from "../shell/notifications.svelte";
  import Splitter from "../shell/Splitter.svelte";
  import StatusBar from "../shell/StatusBar.svelte";
  import TabBar from "../shell/TabBar.svelte";
  import { windowTitle } from "../appInfo";
  import { tabs } from "../stores/tabs.svelte";
  import type { IpcMode } from "../ipc/ipc";
  import { installFileEditor } from "./editor";
  import EmptyFileScreen from "./EmptyFileScreen.svelte";
  import FileTitleBar from "./FileTitleBar.svelte";
  import { fileWindow } from "./fileWindow.svelte";
  import { fileTabBase, fileTabLabels } from "./labels";
  import { setWindowTitle } from "./nativeTitle";
  import { dropStaleHandOvers, handOverToVault, startFileApp } from "./startup";

  let { ipcMode = "auto" }: { ipcMode?: IpcMode } = $props();

  /** 状態の書き込みを待つ時間（ドラッグ中に何度も書かないため） */
  const SAVE_DELAY_MS = 500;

  // どの部品より先にエディタを差し込む（EditorHost が取り付けるため）
  const editor = installFileEditor();

  let aboutOpen = $state(false);
  let started = $state(false);

  onMount(() => {
    const detach = editorStatus.attach(editor);
    void startFileApp({ ipcMode, openAbout: () => (aboutOpen = true) }).then(() => (started = true));
    return detach;
  });

  // 同じ名前のタブはフォルダ名で見分ける（設計書 12.6.6）
  const labels = $derived(fileTabLabels(tabs.tabs.map((t) => t.path)));
  function titleOf(path: string): string {
    return labels.get(path) ?? fileTabBase(path);
  }

  const active = $derived(tabs.activeTab);
  const inVault = $derived(active !== null && fileWindow.isInVault(active.path));
  const handingOver = $derived(active !== null && fileWindow.isHandingOver(active.path));

  // 右ペインの開閉・幅をファイルモードの状態に保存する（settings.json には書かない。設計書 12.6.9）
  $effect(() => {
    const next = { rightWidth: layout.rightWidth, rightOpen: layout.rightOpen };
    if (!started) return;
    const timer = setTimeout(() => {
      ipc.setFileModeState({ version: 1, layout: next }).catch(() => {
        // 見た目だけの状態なので知らせない
      });
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  });

  // タブを閉じた・別名で保存して付け替えたファイルの登録を消す（close_file。設計書 12.6.4）
  // キー（パスの比較のキー）→ パス。反応する状態にしない（前回の一覧を覚えるだけ）
  let known = new Map<string, string>();
  $effect(() => {
    const now = new Map(tabs.tabs.map((t) => [vaultPathKey(t.path), t.path] as const));
    for (const [key, path] of known) {
      if (!now.has(key)) {
        void ipc.closeFile(path).catch(() => {
          // 既に登録に無い（ウィンドウの作り直しなど）なら何もしない
        });
      }
    }
    known = now;
    // 閉じた・付け替えたタブの引き継ぎの試行を捨てる
    dropStaleHandOvers();
  });

  // ウィンドウのタイトル（前面のタブのファイル名。タブが無ければアプリ名。設計書 12.6.1）。タスクバー・Alt+Tab に出る名前で、
  // タイトルバーには描かれない（Rust がウィンドウを作るときに文字を描かない指定を当てる。U-09、設計書 12.10）
  $effect(() => {
    setWindowTitle(windowTitle(active ? fileTabBase(active.path) : undefined));
  });

  /** キー操作（設計書 12.6.6）。エディタより先に受け取るため、捕捉の段階で扱う */
  function onkeydown(e: KeyboardEvent): void {
    const command = commandForKey(e, "file");
    if (command === null) return;
    if (document.querySelector("dialog[open]") !== null) return;
    e.preventDefault();
    e.stopPropagation();
    runCommand(command).catch((err: unknown) => notify("error", describeError(err)));
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="shell file-mode">
  <FileTitleBar />
  <div class="body">
    <main class="center">
      {#if tabs.tabs.length === 0}
        <EmptyFileScreen />
      {:else}
        <TabBar {titleOf} />
        {#if inVault && active}
          <div class="banner" role="status">
            <span>このファイルは開いているノート保管フォルダの中にあります。</span>
            <button type="button" class="btn btn-outline btn-sm" disabled={handingOver} onclick={() => void handOverToVault(active.path)}>
              {handingOver ? "移しています…" : "ノート保管フォルダのウィンドウで開く"}
            </button>
          </div>
        {/if}
      {/if}
      <!-- 引き継ぎ中の前面のタブは入力できなくする（Vault のウィンドウで開いた後に編集が分かれないように。設計書 12.6.6） -->
      <div class="editor-wrap" class:hidden={tabs.tabs.length === 0} inert={handingOver} aria-busy={handingOver}>
        <EditorHost />
      </div>
    </main>
    {#if layout.rightOpen && tabs.tabs.length > 0}
      <Splitter side="right" />
      <div class="side right" style:width="{layout.rightWidth}px">
        <div class="pane-head">アウトライン</div>
        <div class="pane-body"><OutlinePane /></div>
      </div>
    {/if}
  </div>
  {#if tabs.tabs.length > 0}
    <StatusBar showPath={true} />
  {/if}
</div>

<NotificationList />
<ConfirmDialog />
<SaveDialogs />
<AboutDialog bind:open={aboutOpen} />

<style>
  .shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .center {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .editor-wrap {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .editor-wrap.hidden {
    display: none;
  }
  .side {
    flex: none;
    min-width: 0;
    display: flex;
    flex-direction: column;
    background: var(--pane-bg);
  }
  .pane-head {
    padding: 8px 12px; /* space.2・space.3（DS3） */
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
    font-weight: 600;
    border-bottom: 1px solid var(--border);
  }
  .pane-body {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 4px 12px; /* 保存の帯と同じ（DS3） */
    background: var(--info-bg); /* 知らせ（role=status）の帯：縹・淡地＋左帯 4px（アラートの形。DS3） */
    border-left: 4px solid var(--info);
    border-bottom: 1px solid var(--border);
    font-size: 13px; /* 帯の文は補足の 13px のまま（FS1） */
  }
  /* ウィキリンクはクリックしても何もしないので、指の形にしない（設計書 12.6.5） */
  .file-mode :global(.cm-wikilink),
  .file-mode :global(.cm-tag) {
    cursor: text;
  }
</style>
