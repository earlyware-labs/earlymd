<!--
  画面の枠（E1。設計書 12.1・12.2、U-01〜U-05）。

  ┌ TitleBar（[≡] メニュー、Vault 名、ペインの開閉） ───────────────┐
  │ 左ペイン │ TabBar                          │ 右ペイン        │
  │ ファイル │ EditorHost（エディタ）            │ バックリンク     │
  │ 検索・タグ│                                  │ アウトライン     │
  └ StatusBar ───────────────────────────────────────────────┘
  ほかに、通知（NotificationList）、確認ダイアログ（ConfirmDialog）、保存のダイアログ（E6 の SaveDialogs）、
  リンク一括更新のダイアログ（E9 の LinkUpdateDialog）、
  「このアプリについて」（AboutDialog）。
-->
<script lang="ts">
  import { onMount } from "svelte";
  import AboutDialog from "../about/AboutDialog.svelte";
  import NavigationCheck from "../debug/NavigationCheck.svelte";
  import type { IpcMode } from "../ipc/ipc";
  import { tabs } from "../stores/tabs.svelte";
  import { runCommand } from "./commands";
  import ConfirmDialog from "./ConfirmDialog.svelte";
  import SaveDialogs from "../editor/save/SaveDialogs.svelte";
  import LinkCandidateDialog from "../editor/links/LinkCandidateDialog.svelte";
  import LinkUpdateDialog from "../rename/LinkUpdateDialog.svelte";
  import EditorHost from "./EditorHost.svelte";
  import { installEditor } from "./editorSetup";
  import { editorStatus } from "./editorStatus.svelte";
  import { commandForKey } from "./keymap";
  import { describeError } from "./labels";
  import { layout } from "./layout.svelte";
  import NotificationList from "./NotificationList.svelte";
  import { notify } from "./notifications.svelte";
  import { leftPaneSlots, rightPaneSlots } from "./paneSlots";
  import { currentSettings, updateSettings } from "./settings";
  import SidePane from "./SidePane.svelte";
  import Splitter from "./Splitter.svelte";
  import { startApp } from "./startup";
  import StatusBar from "./StatusBar.svelte";
  import TabBar from "./TabBar.svelte";
  import TitleBar from "./TitleBar.svelte";
  import WelcomeScreen from "./WelcomeScreen.svelte";
  import { vaultSwitching } from "./switching.svelte";
  import { saveOpenTabs, workspace } from "./workspace.svelte";

  let { ipcMode = "auto" }: { ipcMode?: IpcMode } = $props();

  /** 設定・Vault ごとの状態の書き込みを待つ時間（ドラッグ中に何度も書かないため） */
  const SAVE_DELAY_MS = 500;

  // どの部品より先にエディタを差し込む（EditorHost が取り付けるため。契約 3.4）
  const editor = installEditor();

  let aboutOpen = $state(false);
  let navigationCheckOpen = $state(false);
  const devTools = import.meta.env.DEV
    ? [
        { label: "S4 検証用パネル（開発ビルドだけ）", run: () => (navigationCheckOpen = true) },
      ]
    : [];

  onMount(() => {
    const detach = editorStatus.attach(editor);
    void startApp({ ipcMode, openAbout: () => (aboutOpen = true) });
    return detach;
  });

  // ペインの開閉・幅を設定に保存する（U-04）
  $effect(() => {
    // 反応する状態（Proxy）のまま IPC に渡さない（複製・直列化できない送り先があるため）
    const next = $state.snapshot(layout.layout);
    const timer = setTimeout(() => {
      const saved = currentSettings()?.layout;
      if (saved && JSON.stringify(saved) === JSON.stringify(next)) return;
      updateSettings({ layout: next }).catch((e: unknown) =>
        notify("warning", `ペインの配置を設定に保存できませんでした：${describeError(e)}`),
      );
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  });

  // 開いているタブを Vault ごとの状態に保存する（次の起動で復元する。設計書 12.3 の 4）
  $effect(() => {
    void tabs.tabs.map((t) => t.path).join("\n");
    void tabs.activeDocId;
    if (workspace.vault === null || workspace.busy) return;
    const timer = setTimeout(() => {
      saveOpenTabs().catch(() => {
        // 保存できなくても編集は続けられる。次のタブの変化でもう一度書く
      });
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  });

  /** キー操作（設計書 12.2）。エディタより先に受け取るため、捕捉の段階で扱う */
  function onkeydown(e: KeyboardEvent): void {
    const command = commandForKey(e, "vault");
    if (command === null) return;
    // ダイアログを出している間は、画面全体の操作をしない（Ctrl+W でダイアログの裏のタブを閉じないため）
    if (document.querySelector("dialog[open]") !== null) return;
    e.preventDefault();
    e.stopPropagation();
    runCommand(command).catch((err: unknown) => notify("error", describeError(err)));
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<div class="shell">
  <TitleBar {devTools} />
  <!-- Vault の切り替え中は、タブ・ペイン・エディタを操作できなくする（switching.svelte.ts） -->
  <div class="body" inert={vaultSwitching.active} aria-busy={vaultSwitching.active}>
    {#if layout.leftOpen}
      <div class="side left" style:width="{layout.leftWidth}px">
        <SidePane label="左ペイン" slots={leftPaneSlots} active={layout.leftTab} onselect={(t) => layout.showLeftTab(t)} />
      </div>
      <Splitter side="left" />
    {/if}
    <main class="center">
      {#if workspace.vault === null}
        <WelcomeScreen />
      {:else}
        <TabBar />
      {/if}
      <div class="editor-wrap" class:hidden={workspace.vault === null}>
        <EditorHost />
      </div>
    </main>
    {#if layout.rightOpen}
      <Splitter side="right" />
      <div class="side right" style:width="{layout.rightWidth}px">
        <SidePane
          label="右ペイン"
          slots={rightPaneSlots}
          active={layout.rightTab}
          onselect={(t) => layout.showRightTab(t)}
        />
      </div>
    {/if}
  </div>
  <StatusBar />
</div>

<NotificationList />
<ConfirmDialog />
<SaveDialogs />
<LinkCandidateDialog />
<LinkUpdateDialog />
<AboutDialog bind:open={aboutOpen} />
{#if import.meta.env.DEV && navigationCheckOpen}
  <!-- S4 の検証用。製品ビルドでは描画せず、ビルド結果からも除かれる -->
  <div class="dev-overlay">
    <button type="button" onclick={() => (navigationCheckOpen = false)}>閉じる</button>
    <NavigationCheck />
  </div>
{/if}

<style>
  /*
   * 配色（DS1。設計書 12.11）。値は配色のトークン（color.*）から選んだもので、
   * 新しい色は作らない。どの値がどのトークンかを行ごとに書く。ダークの面は留紺の階層、構文の色（--syn-*）は
   * DS1 の前の値のまま（2026-12-16 に決めた）。文字と地の組み合わせは theme.test.ts が WCAG AA で確かめる。
   */
  :global(:root) {
    /* 面 */
    --bg: #fffffc; /* neutral.base-bg 胡粉（エディタ・最背面） */
    --pane-bg: #fbfaf5; /* neutral.surface 生成り（ペイン・タブの帯・タイトルの帯・状態の帯） */
    --raised: #ffffff; /* neutral.white 純白（メニュー・ダイアログ・通知・入力欄） */
    --border: #e3e3e3; /* neutral.border-subtle（区切りの線） */
    --border-strong: #91989f; /* neutral.border 銀鼠（入力欄の枠。DS2 でボタンは枠の色を種類ごとに持つ） */
    --hover: #e3e7ef; /* brand.primary.subtle 留紺・極淡（hover・選択中の行） */
    --hover-raised: #e3e7ef; /* brand.primary.subtle（メニューの中の hover。ライトは --hover と同じ） */
    --hover-strong: #91989f; /* neutral.border 銀鼠（hover の行の中の小さなボタンの hover。上の文字は --fg） */
    --overlay: rgb(27 42 74 / 0.45); /* ダイアログの背景（モーダルのオーバーレイ。透過はトークンの値のまま） */
    /* 文字 */
    --fg: #1a1a1a; /* neutral.text 墨 */
    --muted: #727171; /* neutral.muted 鈍色 */
    --muted-hover: #1a1a1a; /* hover・選択中の地（留紺・極淡）の上の補足の文字＝墨（鈍色は 3.93:1 で足りない） */
    --heading: #1b2a4a; /* brand.primary 留紺（見出し・ツリーの開いているノート） */
    --subheading: #316745; /* brand.secondary 千歳緑（ダイアログの小見出し。DS3。エディタの H4 は LK1 で --heading の留紺にした） */
    --disabled-fg: #91989f; /* neutral.border 銀鼠（無効の文字） */
    --disabled-bg: #e3e7ef; /* brand.primary.subtle 留紺・極淡（無効のボタンの面） */
    /* ブランド色 */
    --primary: #1b2a4a; /* brand.primary 留紺（主ボタン・チェックボックスの面） */
    --on-primary: #fffffc; /* neutral.on-dark 胡粉（主ボタンの文字・チェックの印） */
    --primary-hover: #111c33; /* brand.primary.strong 留紺・濃（主ボタンの hover。DS2） */
    --secondary: #316745; /* brand.secondary 千歳緑（補助のボタンの文字と枠。DS2） */
    --secondary-hover-bg: #e6ede9; /* brand.secondary.subtle 千歳緑・極淡（補助のボタンの hover の地。DS2） */
    --accent: #b7282e; /* brand.accent 茜（エディタのタブのアクティブの下線だけ。1 画面 1 点。文字には使わない。DS3） */
    --link: #316745; /* brand.secondary 千歳緑（リンクの文字と下線。LK1 で留紺から替えた。2026-12-18） */
    --tag-fg: #254d34; /* brand.secondary.strong 千歳緑・濃（タグの文字） */
    --tag-bg: rgb(49 103 69 / 0.12); /* 千歳緑 #316745 の 12%（白地の上で brand.secondary.subtle に近い色）。選択範囲を透かすため透過 */
    --code-fg: #111c33; /* brand.primary.strong 留紺・濃（インラインコードの文字） */
    --code-inline-bg: rgb(27 42 74 / 0.12); /* 留紺 #1B2A4A の 12%（白地の上で brand.primary.subtle に近い色）。選択範囲を透かすため透過 */
    /* 状態色 */
    --warn: #886400; /* semantic.warning.strong 山吹・濃（注意の文字・印） */
    --warn-band: #f8b500; /* semantic.warning 山吹（通知の左の帯） */
    --warn-bg: #fef5db; /* semantic.warning.subtle（注意の帯の地） */
    --error: #9e005e; /* semantic.error 品紅（エラーの文字・危険なボタンの面） */
    --error-on-raised: #9e005e; /* semantic.error（メニュー・ダイアログの上のエラーの文字。ライトは --error と同じ） */
    --on-error: #fffffc; /* neutral.on-dark 胡粉（危険なボタンの文字） */
    --error-bg: #f1dbe8; /* semantic.error.subtle（エラーの帯の地） */
    --danger: var(--error);
    --danger-hover: #570034; /* semantic.error.strong 品紅・濃（危険なボタンの hover。DS2） */
    --info: #2792c3; /* semantic.info 縹（通知の左の帯） */
    --info-bg: #e1f0f7; /* semantic.info.subtle（知らせの帯の地） */
    --focus: #2792c3; /* focus.ring-color 縹（フォーカスの輪・落とす先の枠・境界の hover） */
    /* エディタ（コードブロック・表・選択範囲・検索の一致） */
    --code-bg: #fbfaf5; /* neutral.surface 生成り（留紺・極淡では --syn-type が 4.36:1 で足りない） */
    --table-head-bg: #fbfaf5; /* neutral.surface 生成り */
    --table-border: #e3e3e3; /* neutral.border-subtle */
    --selection-bg: #e3e7ef; /* brand.primary.subtle 留紺・極淡 */
    --selection-bg-blur: #e3e3e3; /* neutral.border-subtle（フォーカスが無いときの選択範囲） */
    --search-match-bg: #fef5db; /* semantic.warning.subtle（検索の一致） */
    --search-match-selected-bg: #f8b500; /* semantic.warning 山吹（選択中の一致。上の文字は墨 9.61:1） */
    --highlight-bg: #f8b500; /* semantic.warning 山吹（検索のペインの一致の印） */
    --selection-match-bg: #e6ede9; /* brand.secondary.subtle 千歳緑・極淡（選択した文字列と同じ所の強調） */
    /* 構文の色分け（CodeMirror の defaultHighlightStyle の色。足りないものだけ濃くした。DS1 でも変えない） */
    --syn-meta: #404740;
    --syn-keyword: #770088;
    --syn-atom: #221199;
    --syn-literal: #116644;
    --syn-string: #aa1111;
    --syn-regexp: #b93a00;
    --syn-definition: #0000ff;
    --syn-local: #3300aa;
    --syn-type: #007a4a;
    --syn-class: #116677;
    --syn-macro: #225566;
    --syn-property: #0000cc;
    --syn-comment: #994400;
    --syn-invalid: #cc0000;
    color-scheme: light;
  }
  @media (prefers-color-scheme: dark) {
    :global(:root) {
      /* 面：留紺の階層（color.dark。2026-12-16 に灰色から変えた）。
         役割はライトと同じ段に当てる（役割のトークン --ew-role-*：bg／surface／surface-raised） */
      --bg: #111c33; /* color.dark.background 留紺・濃（エディタ・タブの地） */
      --pane-bg: #1b2a4a; /* color.dark.surface 留紺（左右のペイン・ステータスバー） */
      --raised: #233457; /* color.dark.surface-raised（メニュー・ダイアログ・入力欄） */
      --border: #475470; /* color.dark.border（ダークの罫線の色はこれだけ） */
      --border-strong: #475470; /* color.dark.border（入力欄の枠） */
      --hover: #233457; /* color.dark.surface-raised（役割のトークンの primary-container＝hover の地） */
      --hover-raised: #1b2a4a; /* color.dark.surface（メニューの中の hover。メニューの地が raised なので一段下げる） */
      --hover-strong: #475470; /* color.dark.border（hover の行の中の小さなボタンの hover。上の文字は胡粉） */
      --overlay: rgb(5 10 22 / 0.6); /* color.dark.overlay */
      /* 文字：color.dark.* */
      --fg: #fffffc; /* color.dark.text 胡粉 */
      --muted: #aeb7c7; /* color.dark.text-muted */
      --muted-hover: #aeb7c7; /* color.dark.text-muted（hover の地の上でも足りる） */
      --heading: #fffffc; /* color.dark.text 胡粉（ダークでは留紺の見出しを使わない） */
      --subheading: #fffffc; /* color.dark.text 胡粉（ダイアログの小見出し。ダークでは見出しも胡粉。千歳緑・ダーク用 #83A48F は選択範囲 #1E4165 の上で 3.84:1 と足りない。DS3） */
      --disabled-fg: #7c8799; /* color.dark.text-disabled */
      --disabled-bg: #475470; /* color.dark.border（無効のボタンの面。raised の上でも見える段） */
      --primary: #fffffc; /* color.dark.primary 胡粉（主ボタン・チェックボックスの面） */
      --on-primary: #1b2a4a; /* color.dark.on-light 留紺 */
      --primary-hover: #e3e7ef; /* brand.primary.subtle 留紺・極淡（胡粉の主ボタンの hover。ダークに一段濃い胡粉は無いので、ライトの極淡の段を使う。DS2） */
      --secondary: #83a48f; /* color.dark.secondary 千歳緑・ダーク用 */
      --secondary-hover-bg: #203749; /* color.dark.secondary-container */
      --accent: #d47e82; /* color.dark.accent 茜・ダーク用（エディタのタブのアクティブの下線） */
      --link: #83a48f; /* color.dark.secondary 千歳緑・ダーク用（リンクの文字と下線。LK1。選択範囲 #1E4165 の上では 3.84:1 と AA に足りない：設計書 12.11.10） */
      --tag-fg: #fffffc; /* color.dark.text 胡粉（千歳緑のチップの上の文字。役割のトークンの on-secondary-container） */
      --tag-bg: rgb(131 164 143 / 0.18); /* color.dark.secondary の 18%（エディタの地の上で secondary-container #203749 に近い色。選択範囲を透かすため透過） */
      --code-fg: #fffffc; /* color.dark.text 胡粉（役割のトークンの code-text #AEB7C7 は、選択範囲に重ねたインラインコードの地の上で 4.48:1 と足りないため本文の色にした） */
      --code-inline-bg: rgb(71 84 112 / 0.47); /* color.dark.border の 47%（エディタの地の上で surface-raised #233457 に近い色＝役割のトークンの code-bg。透過の理由は同上） */
      --warn: #f8b500; /* color.dark.warning 山吹 */
      --warn-band: #f8b500; /* color.dark.warning 山吹（ライトと同じ値。トークンでもダークで変えない） */
      --warn-bg: #4c493a; /* color.dark.warning-container */
      --error: #cf80af; /* color.dark.error 品紅・ダーク用 */
      --error-on-raised: #fffffc; /* color.dark.text 胡粉（raised の上の小文字は胡粉。品紅・ダーク用は 4.33:1） */
      --on-error: #111c33; /* color.dark.background 留紺・濃（danger ボタンの文字） */
      --danger-hover: #f1dbe8; /* semantic.error.subtle 品紅・極淡（danger ボタンの hover。ダークに品紅の濃い段は無いので、明るい段にする。DS2） */
      --error-bg: #38214e; /* color.dark.error-container */
      --info: #419fca; /* color.dark.info 縹・ダーク用 */
      --info-bg: #1e4165; /* color.dark.info-container */
      --focus: #419fca; /* color.dark.info（フォーカスの輪） */
      --code-bg: #1b2a4a; /* color.dark.surface（コードブロック。役割のトークンの code-bg #233457 の上では --syn-comment が 4.496:1 と足りないため一段下げた。ライトの生成りと同じ役割） */
      --table-head-bg: #1b2a4a; /* color.dark.surface（表の見出しの行。ライトの生成りと同じ役割） */
      --table-border: #475470; /* color.dark.border */
      --selection-bg: #1e4165; /* color.dark.info-container */
      --selection-bg-blur: #233457; /* color.dark.surface-raised（フォーカスの無い選択範囲） */
      --search-match-bg: #4c493a; /* color.dark.warning-container */
      --search-match-selected-bg: #886400; /* semantic.warning.strong 山吹・濃（上の文字は胡粉 5.42:1） */
      --highlight-bg: #4c493a; /* color.dark.warning-container */
      --selection-match-bg: #203749; /* color.dark.secondary-container */
      --syn-meta: #b0b6bc;
      --syn-keyword: #c792ea;
      --syn-atom: #79b8ff;
      --syn-literal: #85e89d;
      --syn-string: #ff9492;
      --syn-regexp: #ffab70;
      --syn-definition: #82aaff;
      --syn-local: #b392f0;
      --syn-type: #4ec9b0;
      --syn-class: #4fc1ff;
      --syn-macro: #9cdcfe;
      --syn-property: #79b8ff;
      --syn-comment: #959da5;
      --syn-invalid: #ff7b72;
      color-scheme: dark;
    }
  }
  /* フォーカスの輪は縹 2px。:where で詳しさを 0 にし、部品が自分で描く輪（outline を指定したもの）を優先する */
  :global(:where(button, input, select, textarea, a, summary, [tabindex]):focus-visible) {
    outline: 2px solid var(--focus);
    outline-offset: 2px;
  }
  :global(dialog::backdrop) {
    background: var(--overlay);
  }
  /* 入力欄のプレースホルダは鈍色（WebView2 の既定の灰色にしない） */
  :global(::placeholder) {
    color: var(--muted);
  }
  :global(html),
  :global(body) {
    margin: 0;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
    color: var(--fg);
  }
  /* フォントは font.family.sans（tokens.css）、文字は 16px（FS1。DS3 では UI 本文の 15px（font.size.base））・行の高さ 1.45（line-height.snug）・
     字間 font.letter-spacing.normal。html でなく body に付ける（rem を 16px のまま保ち、rem で書いた余白・幅を変えない。DS3） */
  :global(body) {
    font-family: var(--font-sans);
    font-size: 16px; /* FS1 の表の画面の本文 16px（15px から。設計書 12.11.9） */
    line-height: 1.45;
    letter-spacing: 0.01em;
  }
  :global(#app) {
    height: 100%;
  }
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
  .side {
    flex: none;
    min-width: 0;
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
  .dev-overlay {
    position: fixed;
    inset: 5%;
    z-index: 60;
    overflow: auto;
    padding: 1rem;
    background: var(--bg);
    border: 1px solid var(--border);
    box-shadow: var(--shadow-modal);
  }
</style>
