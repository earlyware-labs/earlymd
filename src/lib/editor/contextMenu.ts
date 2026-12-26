/**
 * エディタの右クリックのメニュー（E-10。設計書 12.7.3・12.7.5。CM1）。
 *
 * 項目：元に戻す・やり直し／切り取り・コピー・貼り付け／すべて選択。どれもキーと同じ処理を呼ぶ。
 *
 * - **受け方**：`EditorView.domEventHandlers` は使わない（部品（Widget）の ignoreEvent が true のイベントと、contentDOM の外の
 *   イベントを、CodeMirror がエディタのイベントとして扱わないため）。`ViewPlugin` が `view.dom` に普通の DOM の受け手を付け、
 *   自分で取り消す。検索パネル（`.cm-panels`）の中は扱わない（入力欄は入力欄のメニュー、それ以外は何も出さない）。
 * - 右クリックの位置が選択範囲の外なら、カーソルをそこへ動かしてから出す。アプリケーションキー・Shift+F10 はカーソルの下に出す。
 * - IME の変換中は開かない。実行するときも、変換中・前面のノートが変わった・項目が無効になったなら何もしない。
 * - 貼り付け：エディタへフォーカスを戻してクリップボードを読み、確かめ直してから、読んだ内容の `paste` イベントを本文の要素に
 *   送る（Ctrl+V と同じ受け手が動く）。文字列も画像も無ければ Ctrl+V を案内する。
 *   読む間に利用者がほかの操作をしたら、その貼り付けは取りやめる（何も入れず、フォーカスも取り戻さない）：エディタからフォーカスが
 *   離れた・ウィンドウがフォーカスを失った・本文か選択範囲が変わった・一度でも読み取り専用になった・IME の変換が始まった・
 *   次の貼り付けを始めた・前面のノートが変わった。後から元の状態に戻っても、取りやめた貼り付けは再開しない。
 * - **場所ごとの口**（TE1、設計書 9.3.2 の 11）：`editorMenuContext` に登録した関数が、右クリックした要素（キーのときはフォーカスの
 *   ある要素）ごとに、切り取り・コピー・貼り付け・すべて選択を当てるエディタ（表のセルのエディタ）と、足す項目（表の項目）を返す。
 *   元に戻す・やり直しは、どのエディタでも本体の履歴（セルのエディタは履歴を持たない）。
 */
import { redo, redoDepth, selectAll, undo, undoDepth } from "@codemirror/commands";
import { EditorSelection, Facet, type EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { contextMenu as appMenu, isMenuKey, type ContextMenuStore, type MenuEntry } from "../contextMenu/menuStore.svelte";
import { createPasteEvent, readClipboard, type ClipboardContent } from "../contextMenu/clipboard";
import { notify as appNotify, type NotificationLevel } from "../shell/notifications.svelte";
import { documentMeta } from "./setup";
import { pastedImageExtension } from "./paste";

export interface EditorMenuDeps {
  readonly menu: ContextMenuStore;
  /** `document.execCommand("cut" / "copy")`（Ctrl+X・Ctrl+C と同じ cut・copy イベントが起きる） */
  readonly execCommand: (command: "cut" | "copy") => boolean;
  readonly readClipboard: () => Promise<ClipboardContent>;
  readonly createPasteEvent: (content: ClipboardContent) => Event;
  readonly notify: (level: NotificationLevel, message: string) => void;
}

export function appEditorMenuDeps(): EditorMenuDeps {
  return {
    menu: appMenu,
    execCommand: (command) => document.execCommand(command),
    readClipboard: () => readClipboard((type) => pastedImageExtension(type) !== null),
    createPasteEvent,
    notify: (level, message) => {
      appNotify(level, message);
    },
  };
}

export type EditorMenuItemId = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll";

/** 場所ごとのメニューの中身（TE1。設計書 9.3.2 の 11） */
export interface EditorMenuContext {
  /** 切り取り・コピー・貼り付け・すべて選択を当てるエディタ（無ければ本体） */
  readonly editView?: EditorView;
  /** 右クリックで本体のカーソルを動かさない */
  readonly keepSelection?: boolean;
  /** 今の項目の後に足す項目（区切り線も足す側が入れる） */
  readonly items?: readonly MenuEntry[];
}

/** 右クリックした要素（キーのときはフォーカスのある要素）ごとのメニューの中身を返す口。最初に null でない答えを使う */
export const editorMenuContext = Facet.define<(view: EditorView, target: Element | null) => EditorMenuContext | null>();

function menuContextOf(view: EditorView, target: Element | null): EditorMenuContext {
  for (const f of view.state.facet(editorMenuContext)) {
    const ctx = f(view, target);
    if (ctx) return ctx;
  }
  return {};
}

/**
 * 項目の有効・無効（設計書 12.7.3 の表）。読み取り専用はキー操作と同じく state.readOnly で決める。
 * history は元に戻す・やり直しの履歴を持つ状態（表のセルのエディタでは本体。省けば state）
 */
export function editorMenuState(state: EditorState, history: EditorState = state): Record<EditorMenuItemId, boolean> {
  const readOnly = state.readOnly || history.readOnly;
  const hasSelection = state.selection.ranges.some((r) => !r.empty);
  return {
    undo: !readOnly && undoDepth(history) > 0,
    redo: !readOnly && redoDepth(history) > 0,
    cut: !readOnly && hasSelection,
    copy: hasSelection,
    paste: !readOnly,
    selectAll: true,
  };
}

const LABELS: Record<EditorMenuItemId, { label: string; shortcut: string }> = {
  undo: { label: "元に戻す", shortcut: "Ctrl+Z" },
  redo: { label: "やり直し", shortcut: "Ctrl+Y" },
  cut: { label: "切り取り", shortcut: "Ctrl+X" },
  copy: { label: "コピー", shortcut: "Ctrl+C" },
  paste: { label: "貼り付け", shortcut: "Ctrl+V" },
  selectAll: { label: "すべて選択", shortcut: "Ctrl+A" },
};

const ORDER: readonly (EditorMenuItemId | "-")[] = ["undo", "redo", "-", "cut", "copy", "paste", "-", "selectAll"];

/** エディタが操作できない（読み込み中・引き継ぎ中・Vault の切り替え中で inert）か */
function inertView(view: EditorView): boolean {
  return view.dom.closest("[inert]") !== null;
}

function docIdOf(state: EditorState): string | null {
  return state.field(documentMeta, false)?.docId ?? null;
}

/** 位置が今の選択範囲（どれか）の中か */
function insideSelection(state: EditorState, pos: number): boolean {
  return state.selection.ranges.some((r) => !r.empty && pos >= r.from && pos <= r.to);
}

/** 選択範囲の位置（各範囲の anchor・head と主の範囲）が同じか。goalColumn などの付随の情報は比べない */
function samePositions(a: EditorSelection, b: EditorSelection): boolean {
  return (
    a.mainIndex === b.mainIndex &&
    a.ranges.length === b.ranges.length &&
    a.ranges.every((r, i) => r.anchor === b.ranges[i]?.anchor && r.head === b.ranges[i]?.head)
  );
}

/** 読み取りを待っている貼り付け。始めたときの本文・選択範囲を覚え、取りやめたら cancelled にする */
interface PendingPaste {
  readonly doc: Text;
  readonly selection: EditorSelection;
  cancelled: boolean;
}

class EditorMenuPlugin {
  #view: EditorView;
  #deps: () => EditorMenuDeps;
  #menuId: number | null = null;
  #alive = true;
  #pending: PendingPaste | null = null;
  /** 貼り付けを待っている間に見張るエディタ（表のセルのエディタのこともある） */
  #pendingView: EditorView | null = null;

  constructor(view: EditorView, deps: () => EditorMenuDeps) {
    this.#view = view;
    this.#deps = deps;
    view.dom.addEventListener("contextmenu", this.#onContextMenu);
    view.contentDOM.addEventListener("keydown", this.#onKeyDown);
    view.scrollDOM.addEventListener("scroll", this.#onScroll);
  }

  update(update: ViewUpdate): void {
    // 待っている間に、一度でも読み取り専用になった・本文が変わった・選択範囲の位置が変わったら取りやめる
    // （後で元に戻っても再開しない）。選択範囲は位置だけを比べる（フォーカスを戻したときの同じ位置への同期では取りやめない）
    const pending = this.#pending;
    if (pending === null) return;
    if (update.state.readOnly || update.state.doc !== pending.doc || !samePositions(update.state.selection, pending.selection)) {
      this.#cancelPending();
    }
  }

  destroy(): void {
    this.#alive = false;
    this.#cancelPending();
    this.#view.dom.removeEventListener("contextmenu", this.#onContextMenu);
    this.#view.contentDOM.removeEventListener("keydown", this.#onKeyDown);
    this.#view.scrollDOM.removeEventListener("scroll", this.#onScroll);
    // 前面のノートが変わった（状態が差し替わった）・エディタが無くなった：開いているメニューを閉じる
    if (this.#menuId !== null) this.#deps().menu.close("dismiss", this.#menuId);
  }

  #cancelPending = (): void => {
    const pending = this.#pending;
    if (pending === null) return;
    pending.cancelled = true;
    this.#pending = null;
    const win = this.#view.dom.ownerDocument.defaultView;
    win?.removeEventListener("blur", this.#cancelPending);
    const target = this.#pendingView ?? this.#view;
    this.#pendingView = null;
    target.contentDOM.removeEventListener("blur", this.#cancelPending);
    target.contentDOM.removeEventListener("compositionstart", this.#cancelPending);
  };

  /** 貼り付けの読み取りを始める（前の貼り付けは取りやめる）。edit は貼り付けるエディタ */
  #startPending(edit: EditorView): PendingPaste {
    this.#cancelPending();
    const view = this.#view;
    const pending: PendingPaste = { doc: view.state.doc, selection: view.state.selection, cancelled: false };
    this.#pending = pending;
    this.#pendingView = edit;
    view.dom.ownerDocument.defaultView?.addEventListener("blur", this.#cancelPending);
    edit.contentDOM.addEventListener("blur", this.#cancelPending);
    edit.contentDOM.addEventListener("compositionstart", this.#cancelPending);
    return pending;
  }

  /** 待っている間に取りやめられていないか（本文・選択範囲が始めたときのままか） */
  #stillPending(pending: PendingPaste): boolean {
    const state = this.#view.state;
    return !pending.cancelled && this.#pending === pending && state.doc === pending.doc && samePositions(state.selection, pending.selection);
  }

  #onScroll = (): void => {
    if (this.#menuId !== null) this.#deps().menu.close("dismiss", this.#menuId);
  };

  #onContextMenu = (e: MouseEvent): void => {
    const target = e.target;
    if (target instanceof Element && target.closest(".cm-panels")) return;
    e.preventDefault();
    const view = this.#view;
    const ctx = menuContextOf(view, target instanceof Element ? target : null);
    const edit = ctx.editView ?? view;
    if (view.composing || edit.composing || inertView(view)) return;
    if (!ctx.keepSelection) {
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
      if (pos !== null && !insideSelection(view.state, pos)) {
        view.dispatch({ selection: EditorSelection.cursor(pos), userEvent: "select.pointer" });
      }
    }
    this.#open(e.clientX, e.clientY, ctx);
  };

  #onKeyDown = (e: KeyboardEvent): void => {
    if (!isMenuKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const view = this.#view;
    const focused = view.dom.ownerDocument.activeElement;
    const ctx = menuContextOf(view, e.target instanceof Element ? e.target : focused instanceof Element ? focused : null);
    const edit = ctx.editView ?? view;
    if (view.composing || edit.composing || inertView(view)) return;
    const coords = edit.coordsAtPos(edit.state.selection.main.head);
    if (coords) {
      this.#open(coords.left, coords.bottom, ctx);
    } else {
      const r = view.scrollDOM.getBoundingClientRect();
      this.#open(r.left, r.top, ctx);
    }
  };

  #open(x: number, y: number, ctx: EditorMenuContext = {}): void {
    const view = this.#view;
    const edit = ctx.editView ?? view;
    const deps = this.#deps();
    const docId = docIdOf(view.state);
    const enabled = editorMenuState(edit.state, view.state);
    const items: MenuEntry[] = ORDER.map((id) =>
      id === "-"
        ? { kind: "separator" as const }
        : {
            kind: "item" as const,
            id,
            label: LABELS[id].label,
            shortcut: LABELS[id].shortcut,
            disabled: !enabled[id],
            run: () => this.#run(id, docId, edit),
          },
    );
    items.push(...(ctx.items ?? []));
    const menuId = deps.menu.open({
      items,
      x,
      y,
      label: "編集のメニュー",
      onClose: (reason) => {
        if (this.#menuId === menuId) this.#menuId = null;
        // Esc・Tab で閉じたら、エディタへフォーカスを戻す（選択範囲は開く前のまま）
        if ((reason === "escape" || reason === "tab") && this.#alive) (edit.dom.isConnected ? edit : view).focus();
      },
    });
    this.#menuId = menuId;
  }

  /** 実行してよいか：同じノートが前面のまま、IME の変換中でない、項目が今も有効（edit は項目を当てるエディタ） */
  #canRun(id: EditorMenuItemId, docId: string | null, edit: EditorView = this.#view): boolean {
    const view = this.#view;
    return (
      this.#alive &&
      docIdOf(view.state) === docId &&
      !view.composing &&
      !edit.composing &&
      !inertView(view) &&
      (edit === view || edit.dom.isConnected) &&
      editorMenuState(edit.state, view.state)[id]
    );
  }

  async #run(id: EditorMenuItemId, docId: string | null, edit: EditorView = this.#view): Promise<void> {
    const view = this.#view;
    // メニューを閉じた後は、実行しない場合もエディタへフォーカスを戻す（フォーカスが行き場を失わないように）
    if (this.#alive && !inertView(view)) (edit.dom.isConnected ? edit : view).focus();
    if (!this.#canRun(id, docId, edit)) return;
    const deps = this.#deps();
    switch (id) {
      case "undo":
        undo(view);
        return;
      case "redo":
        redo(view);
        return;
      case "selectAll":
        selectAll(edit);
        return;
      case "cut":
      case "copy":
        if (!deps.execCommand(id)) {
          deps.notify("warning", id === "cut" ? "切り取れませんでした。Ctrl+X を使ってください" : "コピーできませんでした。Ctrl+C を使ってください");
        }
        return;
      case "paste":
        await this.#paste(docId, deps, edit);
        return;
    }
  }

  async #paste(docId: string | null, deps: EditorMenuDeps, edit: EditorView): Promise<void> {
    const pending = this.#startPending(edit);
    let content: ClipboardContent;
    try {
      content = await deps.readClipboard();
    } catch {
      const valid = this.#stillPending(pending) && this.#canRun("paste", docId, edit);
      if (this.#pending === pending) this.#cancelPending();
      if (valid) deps.notify("warning", "クリップボードを読み取れませんでした。Ctrl+V で貼り付けてください");
      return;
    }
    // 読む間に利用者がほかの操作をした・前面のノートが変わった・読み取り専用になった・IME の変換が始まったら何もしない
    const valid = this.#stillPending(pending) && this.#canRun("paste", docId, edit);
    if (this.#pending === pending) this.#cancelPending();
    if (!valid) return;
    if (content.text === "" && content.image === null) {
      deps.notify("info", "貼り付けられる文字・画像がクリップボードにありません（エクスプローラーでコピーしたファイルなどは Ctrl+V で貼り付けてください）");
      return;
    }
    edit.focus();
    edit.contentDOM.dispatchEvent(deps.createPasteEvent(content));
  }
}

/** エディタのメニューの拡張（decorations.ts で両方のモードのエディタに入れる）。deps は操作のたびに呼ぶ */
export function editorContextMenu(deps: () => EditorMenuDeps = appEditorMenuDeps): Extension {
  return ViewPlugin.define((view) => new EditorMenuPlugin(view, deps));
}
