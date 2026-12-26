<!--
  左ペインのファイルツリー（E2。設計書 12.1、F-03・F-04）。
  - フォルダのクリックで開閉、ノートのクリックで開く（E1 の openNote）
  - 上のボタン・右クリックのメニュー・キー操作（F2：名前変更、Delete：ごみ箱へ、Enter：開く）。右クリックのメニューは
    共通の部品（contextMenu。設計書 12.7）で出し、行のアプリケーションキー・Shift+F10 でも開く。項目に「ファイル名のコピー」
    「フォルダ名のコピー」がある（U-08、設計書 12.8。CN1）
  - ドラッグ＆ドロップで移動（フォルダの上に落とすとその中へ、何も無い所に落とすと最上位へ）。
    ツリーの行のほか、タブ（ノート）を落としても同じ規則で移動する（FX3。noteDrag.svelte.ts）
  - 上の欄の「並び順」のボタンで並び順を選ぶ（TS1。共通の部品 ../shared/SortMenu.svelte）。ドラッグ中は日時の変化による並べ直しを止める（設計書 12.5）
  状態は treeState.svelte.ts、操作は fileOps.ts。
-->
<script lang="ts">
  import { tick, untrack } from "svelte";
  import type { VaultPath } from "../../ipc/generated/contract";
  import { sameVaultPath } from "../../ipc/path";
  import { tabDrag, tabNoteSource } from "../../shell/noteDrag.svelte";
  import { openNote } from "../../shell/openNote";
  import { workspace } from "../../shell/workspace.svelte";
  import { documents } from "../../stores/documents.svelte";
  import { tabs } from "../../stores/tabs.svelte";
  import { fileTree, type TreeEditing } from "./treeState.svelte";
  import { createFolderIn, createNoteIn, relocateEntry, renameEntryTo, trashEntry } from "./fileOps";
  import { checkNameInput, dropTarget, editableName, rowDropFolder, SORT_ORDERS, type TreeRow } from "./treeModel";
  import { revealInvisible } from "../../shell/visibleText";
  import SortMenu from "../shared/SortMenu.svelte";
  import { contextMenu, isMenuKey, type MenuEntry } from "../../contextMenu/menuStore.svelte";
  import { nameForCopy, startNameCopy, type CopyNameKind } from "../../contextMenu/copyName";
  import { vaultSwitching } from "../../shell/switching.svelte";
  import { isTextInput } from "../../contextMenu/inputState";

  const DRAG_TYPE = "application/x-earlymd-path";

  const rows = $derived(fileTree.rows);
  const editing = $derived(fileTree.editing);
  const activePath = $derived(tabs.activeTab?.path ?? null);

  /** 名前の入力欄の行（作成なら作る場所のフォルダの直後、最上位なら先頭に差し込む）。 */
  type DisplayRow = { readonly type: "entry"; readonly row: TreeRow } | { readonly type: "create"; readonly depth: number };

  const displayRows = $derived.by((): DisplayRow[] => {
    const out: DisplayRow[] = rows.map((row) => ({ type: "entry", row }));
    const e = editing;
    if (e === null || e.mode !== "create") return out;
    if (e.folder === "") return [{ type: "create", depth: 0 }, ...out];
    const i = rows.findIndex((r) => sameVaultPath(r.path, e.folder));
    if (i < 0) return [{ type: "create", depth: 0 }, ...out];
    out.splice(i + 1, 0, { type: "create", depth: rows[i].depth + 1 });
    return out;
  });

  let nameInput = $state("");
  let nameError = $state<string | null>(null);
  let inputEl: HTMLInputElement | undefined = $state();
  let committing = false;
  let treeEl: HTMLElement | undefined = $state();

  /** 入力を始めたら、入力欄に初期値を入れてフォーカスする。 */
  let lastEditing: TreeEditing | null = null;
  $effect(() => {
    const e = editing;
    if (e === lastEditing) return;
    lastEditing = e;
    nameError = null;
    if (e === null) return;
    if (e.mode === "rename") {
      const entry = fileTree.find(e.path);
      nameInput = entry ? editableName(entry) : "";
    } else {
      nameInput = "";
    }
    void tick().then(() => {
      inputEl?.focus();
      inputEl?.select();
    });
  });

  async function commitEditing(): Promise<void> {
    if (committing) return;
    // ためている vault-changed（PF1）を先に当てはめ、入力中の行の対象（移動で付け替わる・削除で消える）をストアから読み直す。
    // 部品の editing（$derived）は、当てはめる前の値のことがある
    fileTree.flushPending();
    const e = fileTree.editing;
    if (e === null) return;
    const input = nameInput.trim();
    if (e.mode === "rename") {
      const entry = fileTree.find(e.path);
      if (entry === null || input === editableName(entry)) {
        fileTree.endEditing();
        return;
      }
    } else if (input === "") {
      fileTree.endEditing();
      return;
    }
    const problem = checkNameInput(input);
    if (problem !== null) {
      nameError = problem;
      return;
    }
    committing = true;
    try {
      fileTree.endEditing();
      if (e.mode === "rename") await renameEntryTo(e.path, input);
      else if (e.kind === "note") await createNoteIn(e.folder, input);
      else await createFolderIn(e.folder, input);
    } finally {
      committing = false;
    }
  }

  // 名前の入力の右クリックのメニュー（CM1。設計書 12.7.4）：メニューへフォーカスが移ったときは確定しない。メニューが閉じた後に
  // フォーカスが入力欄へ戻らなければ（外のクリック・ウィンドウの切り替えなど）、そのときに今の blur と同じく確定する
  let awaitingMenu = $state(false);

  function onInputBlur(event: FocusEvent): void {
    const next = event.relatedTarget;
    if (next instanceof Element && next.closest("[role='menu']") !== null && contextMenu.isOpen()) {
      awaitingMenu = true;
      return;
    }
    void commitEditing();
  }

  $effect(() => {
    if (!awaitingMenu || contextMenu.current !== null) return;
    awaitingMenu = false;
    // 閉じた直後に入力欄へフォーカスを戻す処理（Esc・実行）が終わってから確かめる
    void tick().then(() => {
      if (inputEl && document.activeElement !== inputEl) void commitEditing();
    });
  });

  function onInputKey(event: KeyboardEvent): void {
    event.stopPropagation();
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      void commitEditing();
    } else if (event.key === "Escape") {
      event.preventDefault();
      fileTree.endEditing();
    }
  }

  function activate(row: TreeRow): void {
    fileTree.select(row.path);
    if (row.kind === "folder") fileTree.toggle(row.path);
    else if (row.kind === "note") void openNote(row.path);
  }

  function startCreate(kind: "note" | "folder", folder: VaultPath = fileTree.targetFolder()): void {
    fileTree.startEditing({ mode: "create", kind, folder });
  }

  function startRename(path: VaultPath): void {
    fileTree.select(path);
    fileTree.startEditing({ mode: "rename", path });
  }

  function trash(path: VaultPath): void {
    void trashEntry(path);
  }

  function focusRow(index: number): void {
    const items = treeEl?.querySelectorAll<HTMLElement>("[role='treeitem']");
    const el = items?.[Math.max(0, Math.min(index, items.length - 1))];
    el?.focus();
    const path = el?.dataset.path;
    if (path !== undefined) fileTree.select(path);
  }

  function onRowKey(event: KeyboardEvent, row: TreeRow, index: number): void {
    // アプリケーションキー・Shift+F10：その行を選び、行の左下にメニューを出す（設計書 12.8.5。CN1）
    if (isMenuKey(event)) {
      event.preventDefault();
      if (draggingNow()) return;
      fileTree.select(row.path);
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      showMenu(row, rect.left, rect.bottom);
      return;
    }
    switch (event.key) {
      case "Enter":
        event.preventDefault();
        activate(row);
        break;
      case "F2":
        event.preventDefault();
        startRename(row.path);
        break;
      case "Delete":
        event.preventDefault();
        trash(row.path);
        break;
      case "ArrowDown":
        event.preventDefault();
        focusRow(index + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusRow(index - 1);
        break;
      case "ArrowRight":
        if (row.kind === "folder" && !row.expanded) {
          event.preventDefault();
          fileTree.setExpanded(row.path, true);
        }
        break;
      case "ArrowLeft":
        if (row.kind === "folder" && row.expanded) {
          event.preventDefault();
          fileTree.setExpanded(row.path, false);
        }
        break;
    }
  }

  // ---- 右クリックのメニュー（設計書 12.8。CN1 から共通の部品 contextMenu で出す） ----

  /** 開いているメニュー（共通の部品の識別子）。閉じていれば null */
  let menuId = $state<number | null>(null);

  /** ツリーの行・タブをドラッグしている間は、メニューを開かない（設計書 12.8.3。選択もフォーカスも変えない） */
  function draggingNow(): boolean {
    return dragging !== null || tabDrag.docId !== null;
  }

  function openMenu(event: MouseEvent, row: TreeRow | null): void {
    // 名前の入力欄からの右クリックは入力欄のメニュー（CM1。guard.ts が捕捉の段階で受ける）。念のため、ここでは何もしない
    if (isTextInput(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (draggingNow()) return;
    fileTree.select(row?.path ?? null);
    showMenu(row, event.clientX, event.clientY);
  }

  /** 開いたときの Vault がまだ開いているか（Vault の世代。設計書 12.8.3） */
  function sameVault(generation: number): boolean {
    return generation === tabs.vaultGeneration && !vaultSwitching.active;
  }

  /**
   * メニューを開く。項目は行の種類で決める（設計書 12.8.2）。開いたときの Vault の世代を覚え、選んだときに違えば
   * どの項目も何もしない（古いメニューの操作を新しい Vault の同じパスに当てない。12.8.3）
   */
  function showMenu(row: TreeRow | null, x: number, y: number): void {
    const generation = tabs.vaultGeneration;
    const path = row?.path ?? null;
    const guarded = (action: () => void) => () => {
      if (sameVault(generation)) action();
    };
    const items: MenuEntry[] = [];
    if (row === null || row.kind === "folder") {
      const folder = row?.path ?? "";
      items.push(
        { kind: "item", id: "tree.newNote", label: "新規ノート", disabled: false, run: guarded(() => startCreate("note", folder)) },
        { kind: "item", id: "tree.newFolder", label: "新規フォルダ", disabled: false, run: guarded(() => startCreate("folder", folder)) },
      );
    }
    if (row !== null) {
      const kind: CopyNameKind = row.kind === "folder" ? "folder" : "file";
      if (row.kind === "folder") items.push({ kind: "separator" });
      items.push(
        {
          kind: "item",
          id: "tree.copyName",
          label: kind === "folder" ? "フォルダ名のコピー" : "ファイル名のコピー",
          disabled: false,
          keepOpen: true,
          run: (id) => copyName(row.path, kind, generation, id),
        },
        { kind: "item", id: "tree.rename", label: "名前を変更", disabled: false, run: guarded(() => startRename(row.path)) },
        { kind: "item", id: "tree.trash", label: "ごみ箱へ送る", disabled: false, danger: true, run: guarded(() => trash(row.path)) },
      );
    }
    let id = 0;
    id = contextMenu.open({
      items,
      x,
      y,
      label: "ファイルツリーのメニュー",
      onClose: (reason) => {
        if (menuId === id) menuId = null;
        // Esc・Tab：呼び出し元の行（無ければツリー自体）へ戻す。外のクリックはフォーカスを奪わない
        if ((reason === "escape" || reason === "tab") && sameVault(generation)) focusInvoker(path);
      },
    });
    menuId = id;
  }

  /** 呼び出し元の行へフォーカスを戻す。表示されていなければ（削除・名前変更・親の折りたたみ）ツリー自体へ */
  function focusInvoker(path: VaultPath | null): void {
    const row =
      path === null
        ? null
        : [...(treeEl?.querySelectorAll<HTMLElement>("[role='treeitem'][data-path]") ?? [])].find((el) =>
            sameVaultPath(el.dataset.path ?? "", path),
          );
    (row ?? treeEl)?.focus();
  }

  /**
   * 「ファイル名のコピー」「フォルダ名のコピー」（設計書 12.8）：メニューが開いてフォーカスが項目にある間に書き込みを始め
   * （keepOpen。待たない）、すぐ閉じて呼び出し元の行へフォーカスを戻す。項目が一覧から無くなっていれば書かない。
   * Vault が変わっていれば何もしない（フォーカスも戻さない）
   */
  function copyName(path: VaultPath, kind: CopyNameKind, generation: number, id: number): void {
    const valid = sameVault(generation);
    const entry = valid ? fileTree.find(path) : null;
    if (entry !== null) void startNameCopy(nameForCopy(entry.path, kind), kind);
    contextMenu.close("run", id);
    if (valid) focusInvoker(path);
  }

  // ツリーが無くなったら（左ペインを閉じた・検索のペインへ切り替えた）、自分が開いたメニューも閉じる。
  // メニューは画面全体の部品に置くので、閉じないと見えないツリーへの操作が残る
  $effect(() => () => {
    const id = untrack(() => menuId);
    if (id !== null) contextMenu.close("dismiss", id);
  });

  // Vault の切り替えを始めた・切り替わったら閉じる（設計書 12.8.3）
  $effect(() => {
    const id = menuId;
    if (id !== null && vaultSwitching.active) contextMenu.close("dismiss", id);
  });
  let lastGeneration = tabs.vaultGeneration;
  $effect(() => {
    const g = tabs.vaultGeneration;
    if (g === lastGeneration) return;
    lastGeneration = g;
    const id = untrack(() => menuId);
    if (id !== null) contextMenu.close("dismiss", id);
  });

  // ---- ドラッグ＆ドロップ ----

  let dragging = $state<VaultPath | null>(null);
  /** 落とせる場所として強調しているフォルダ（空文字列は最上位） */
  let dropFolder = $state<VaultPath | null>(null);

  function onDragStart(event: DragEvent, row: TreeRow): void {
    if (editing !== null) {
      event.preventDefault();
      return;
    }
    dragging = row.path;
    fileTree.freeze("treeDrag");
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(DRAG_TYPE, row.path);
      event.dataTransfer.setData("text/plain", row.path);
    }
  }

  function onDragEnd(): void {
    dragging = null;
    dropFolder = null;
    fileTree.unfreeze("treeDrag");
  }

  /** タブをドラッグしている間（ツリーへ落とせる。FX3）も、日時の変化による並べ直しを止める（設計書 12.5）。 */
  $effect(() => {
    const draggingTab = tabDrag.docId !== null;
    untrack(() => (draggingTab ? fileTree.freeze("tabDrag") : fileTree.unfreeze("tabDrag")));
  });
  $effect(() => () => {
    untrack(() => {
      fileTree.unfreeze("tabDrag");
      fileTree.unfreeze("treeDrag");
    });
  });

  /**
   * ドラッグ中のタブのノートのパス（FX3）。タブのドラッグでない・読み込み中・名前の入力中なら null。
   * 名前の入力中はツリーの行もドラッグを始められないので、タブも落とせないようにそろえる。
   */
  function draggedTabNote(event: DragEvent): VaultPath | null {
    if (editing !== null) return null;
    return tabNoteSource(Array.from(event.dataTransfer?.types ?? []), tabDrag.docId, {
      pathOf: (docId) => tabs.get(docId)?.path ?? null,
      isLoaded: (docId) => documents.get(docId) !== null,
    });
  }

  /**
   * dragleave が領域（currentTarget）の外へ出たものか。子要素の間を動いただけなら false。
   * 行の上から直接エディタなどへ出ると、ツリーに届く dragleave の発生元は行（の子要素）なので、target では判別できない。
   * relatedTarget（入った先）が無いのは、ウィンドウの外へ出たとき。
   */
  function leftArea(event: DragEvent): boolean {
    const to = event.relatedTarget;
    return !(to instanceof Node && (event.currentTarget as HTMLElement).contains(to));
  }

  /** タブのドラッグがツリーの外で終わった（取り消し・ほかの所へ落とした）ら、強調を消す。 */
  $effect(() => {
    if (tabDrag.docId === null && dragging === null) dropFolder = null;
  });

  /**
   * 行とツリーの空いた所の dragenter・dragover。落とせるならどちらも取り消して「落とせる」と答える（TB2。タブと同じ。TB1）。
   * dragenter を取り消さないと、行の子の要素（▸・アイコン・名前）や行とツリーの境を越えた直後に離したとき、WebView2 で
   * drop が来ずにドラッグが取り消された。ファイル（エクスプローラーから）などは取り消さない。
   */
  function onDragOver(event: DragEvent, folder: VaultPath): void {
    event.stopPropagation();
    const from = dragging ?? draggedTabNote(event);
    if (from === null || dropTarget(from, folder) === null) {
      dropFolder = null;
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    dropFolder = folder;
  }

  function onDrop(event: DragEvent, folder: VaultPath): void {
    event.preventDefault();
    event.stopPropagation();
    const from = dragging ?? draggedTabNote(event) ?? event.dataTransfer?.getData(DRAG_TYPE) ?? "";
    dragging = null;
    dropFolder = null;
    fileTree.unfreeze("treeDrag");
    if (from === "") return;
    const to = dropTarget(from, folder);
    if (to !== null) void relocateEntry(from, to, "move");
  }
</script>

<div class="file-tree">
  {#if workspace.vault === null}
    <p class="empty">ノート保管フォルダを開いていません</p>
  {:else}
    <div class="toolbar">
      <button type="button" class="btn btn-ghost btn-sm" title="新規ノート" aria-label="新規ノート" onclick={() => startCreate("note")}>＋ノート</button>
      <button type="button" class="btn btn-ghost btn-sm" title="新規フォルダ" aria-label="新規フォルダ" onclick={() => startCreate("folder")}
        >＋フォルダ</button
      >
      <button type="button" class="btn btn-ghost btn-sm" title="すべて折りたたむ" aria-label="すべて折りたたむ" onclick={() => fileTree.collapseAll()}
        >折りたたむ</button
      >
      <SortMenu
        order={fileTree.sortOrder}
        options={SORT_ORDERS}
        menuLabel="並び順"
        onselect={(order) => fileTree.setSortOrder(order)}
      />
    </div>
    <div
      class="tree"
      class:drop-root={dropFolder === ""}
      role="tree"
      aria-label="ファイル"
      tabindex="-1"
      bind:this={treeEl}
      oncontextmenu={(e) => openMenu(e, null)}
      ondragenter={(e) => onDragOver(e, "")}
      ondragover={(e) => onDragOver(e, "")}
      ondragleave={(e) => {
        if (leftArea(e)) dropFolder = null;
      }}
      ondrop={(e) => onDrop(e, "")}
    >
      {#each displayRows as item, index (item.type === "entry" ? `e:${item.row.path}` : "create")}
        {#if item.type === "create"}
          <div class="row editing" style:padding-left="{item.depth * 16 + 20}px">
            <span class="icon" aria-hidden="true">{editing?.mode === "create" && editing.kind === "folder" ? "📁" : "📄"}</span>
            <input
              class="input"
              class:invalid={nameError !== null}
              bind:this={inputEl}
              bind:value={nameInput}
              aria-label={editing?.mode === "create" && editing.kind === "folder" ? "新しいフォルダの名前" : "新しいノートの名前"}
              placeholder={editing?.mode === "create" && editing.kind === "folder" ? "フォルダの名前" : "ノートの名前"}
              onkeydown={onInputKey}
              onblur={onInputBlur}
            />
          </div>
          {#if nameError}<p class="name-error" role="alert">{nameError}</p>{/if}
        {:else}
          {@const row = item.row}
          {#if editing?.mode === "rename" && sameVaultPath(editing.path, row.path)}
            <div class="row editing" style:padding-left="{row.depth * 16 + 20}px">
              <span class="icon" aria-hidden="true">{row.kind === "folder" ? "📁" : "📄"}</span>
              <input
                class="input"
                class:invalid={nameError !== null}
                bind:this={inputEl}
                bind:value={nameInput}
                aria-label="新しい名前"
                onkeydown={onInputKey}
                onblur={onInputBlur}
              />
            </div>
            {#if nameError}<p class="name-error" role="alert">{nameError}</p>{/if}
          {:else}
            <div
              class="row"
              class:selected={fileTree.selected !== null && sameVaultPath(fileTree.selected, row.path)}
              class:active={activePath !== null && sameVaultPath(activePath, row.path)}
              class:other={row.kind === "file"}
              class:drop={row.kind === "folder" && dropFolder !== null && sameVaultPath(dropFolder, row.path)}
              class:dragging={dragging !== null && sameVaultPath(dragging, row.path)}
              style:padding-left="{row.depth * 16 + 4}px"
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={row.kind === "folder" ? row.expanded : undefined}
              aria-selected={fileTree.selected !== null && sameVaultPath(fileTree.selected, row.path)}
              tabindex="0"
              title={revealInvisible(row.path)}
              data-path={row.path}
              data-kind={row.kind}
              draggable="true"
              onclick={() => activate(row)}
              onkeydown={(e) => onRowKey(e, row, index)}
              oncontextmenu={(e) => openMenu(e, row)}
              ondragstart={(e) => onDragStart(e, row)}
              ondragend={onDragEnd}
              ondragenter={(e) => onDragOver(e, rowDropFolder(row))}
              ondragover={(e) => onDragOver(e, rowDropFolder(row))}
              ondrop={(e) => onDrop(e, rowDropFolder(row))}
            >
              <span class="twisty" aria-hidden="true">{row.kind === "folder" ? (row.expanded ? "▾" : "▸") : ""}</span>
              <span class="icon" aria-hidden="true">{row.kind === "folder" ? "📁" : row.kind === "note" ? "📄" : "📎"}</span>
              <span class="name">{revealInvisible(row.name)}</span>
            </div>
          {/if}
        {/if}
      {/each}
      {#if rows.length === 0 && editing === null}
        <p class="empty">ノートがありません。「＋ノート」で作れます</p>
      {/if}
    </div>
  {/if}
</div>


<style>
  .file-tree {
    display: flex;
    flex-direction: column;
    height: 100%;
    font-size: 14px; /* FS1 の表の 14px（font.size.sm 13px から。設計書 12.11.9） */
  }
  /* ボタンは折り返さない 1 行に並べ、狭いときはボタンが縮んで、字をボタンの中で改行する（DS2 の前の並び方。TW1。設計書 12.11.7）。
     並び順のボタンは右端に寄せず、「折りたたむ」の次に並べる（左寄せ。タグのペインの並び順と同じ。2026-12-19 に決めた） */
  .toolbar {
    display: flex;
    gap: 4px;
    padding: 4px;
    border-bottom: 1px solid var(--border);
  }
  /* 色・枠・角丸・字の大きさと太さは ghost の sm（controls.css。DS2・DS3・FS1）のまま、並び方に関わる所だけを変える。
     - 字を折る（.btn の nowrap はこの欄の中だけ戻す）。改行したボタンに合わせて、同じ行のボタンの高さをそろえる（高さは中身に合わせ、最小は sm の 28px。
       flex の既定の stretch で、いちばん高いボタンにそろう）。行の間は 1.25（.btn の 1 では 2 行の字が詰まる）
     - 横の余白は DS2 の前と同じ 6px（sm の 12px のままでは、字に使える幅が 1〜2 字分になり、既定の幅 240px でも「並／び／順」と 1 字ずつ折れる。
       TW1 の写真で確かめた）。6px なら、ペインの最小の幅 160px でも 4 つのボタンが欄に入る */
  .toolbar > :global(.btn) {
    height: auto;
    min-height: 28px;
    padding: 4px 6px;
    line-height: 1.25;
    white-space: normal;
    overflow-wrap: anywhere;
    text-align: center;
  }
  .tree {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 4px 0 24px;
    outline: none;
  }
  .tree.drop-root {
    box-shadow: inset 0 0 0 2px var(--focus);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 8px 4px 4px; /* space.1・space.2（DS3） */
    cursor: pointer;
    white-space: nowrap;
    user-select: none;
    border-radius: 4px; /* radius.sm */
  }
  .row:hover {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  .row:focus-visible {
    outline: 1px solid var(--focus);
    outline-offset: -1px;
  }
  .row.selected {
    background: var(--hover);
    --muted: var(--muted-hover);
  }
  /* 開いているノート：留紺の bold（サイドバーのアクティブの文字。DS3） */
  .row.active .name {
    font-weight: 700;
    color: var(--heading);
  }
  .row.other {
    color: var(--muted);
  }
  .row.drop {
    box-shadow: inset 0 0 0 2px var(--focus);
  }
  .row.dragging {
    /* ドラッグ中の行だけを薄くする（動かしている間だけの印。どの地の上でも同じに薄く見せるため透過のまま。DS1） */
    opacity: 0.5;
  }
  /* 行の部品の幅：開閉の印とアイコンは縮めない（flex-shrink: 0）。名前が入りきらないときに縮むのは名前だけで、「…」で切る（TA1）。
     縮めてよいとすると、ノート・添付の行は印が空（最小の幅 0）なので 12px が 0 に向かってつぶれ、アイコンと名前が左へずれる
     （フォルダの行も ▸▾ の字の幅（約 10.6px）まで縮み、少しずれる）。名前の入力中の行（.row.editing）のアイコンも同じ規則で縮めない */
  .twisty {
    display: inline-block;
    flex-shrink: 0;
    width: 12px;
    color: var(--muted);
    font-size: 12px; /* font.size.xs（DS3） */
  }
  .icon {
    flex-shrink: 0;
    font-size: 13px;
  }
  .name {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    /* 名前の中の右から左の文字が、前後の表示の向きに影響しないようにする（F1） */
    unicode-bidi: isolate;
  }
  /* 名前の入力欄：色・枠・角丸・フォーカスの輪は入力欄（controls.css の .input）。高さは行に合わせて小さくする（ガイドラインの 36px では行が伸びる。設計書 12.11.7） */
  /* 名前の入力中の行：入力欄の枠と余白（2px＋1px）の分だけ行の上下の余白を減らし、ほかの行と同じ高さにする（DS3） */
  .row.editing {
    padding-top: 2px;
    padding-bottom: 2px;
  }
  .row.editing input {
    flex: 1;
    min-width: 0;
    height: auto;
    font: inherit;
    padding: 1px 4px;
  }
  .name-error {
    margin: 4px 8px 4px 24px;
    color: var(--error);
    font-size: 13px; /* 入力欄のエラー文 13px（DS3） */
    white-space: normal;
  }
  .empty {
    margin: 12px;
    color: var(--muted);
    font-size: 13px;
  }
</style>
