/**
 * 文字の入力欄のメニュー（切り取り・コピー・貼り付け・すべて選択。設計書 12.7.4。CM1）。
 *
 * - 開くと、入力欄の選択範囲（と向き）を覚える。Esc・Tab で閉じたら、入力欄へフォーカスと選択範囲を戻す。
 * - 切り取り・コピー・すべて選択：入力欄へフォーカスと選択範囲を戻してから、`document.execCommand`（Ctrl+X・Ctrl+C と同じ処理）・`select()`。
 * - 貼り付け：読む間はメニューを「読み取り中」で開いたままにし（フォーカスはメニューに残る。名前の入力の blur の確定に
 *   当たらない）、読み終わったら対象を確かめ直してから、選択範囲とフォーカスを戻して `insertText` する。
 *   確かめ：メニューがまだ開いていてフォーカスがメニューの中、入力欄が文書につながっている、disabled・readonly・inert でない、
 *   IME の変換中でない、モーダルのダイアログの中なら同じダイアログが開いたまま、入力欄の操作の世代が貼り付けを始めたときと同じ。
 *   違えば何も入れず、フォーカスも動かさない。Esc で取り消したら、読み終わっても何もしない。
 * - IME の変換中は開かない。
 */
import { contextMenu as appMenu, type ContextMenuStore, type MenuEntry } from "./menuStore.svelte";
import { readClipboardText } from "./clipboard";
import { bumpInputGeneration, inputGeneration, isInputComposing } from "./inputState";
import { notify as appNotify, type NotificationLevel } from "../shell/notifications.svelte";

export interface InputMenuDeps {
  readonly menu: ContextMenuStore;
  readonly execCommand: (command: "cut" | "copy" | "insertText", value?: string) => boolean;
  readonly readText: () => Promise<string>;
  readonly notify: (level: NotificationLevel, message: string) => void;
}

export function appInputMenuDeps(): InputMenuDeps {
  return {
    menu: appMenu,
    execCommand: (command, value) => document.execCommand(command, false, value),
    readText: readClipboardText,
    notify: (level, message) => {
      appNotify(level, message);
    },
  };
}

type TextInput = HTMLInputElement | HTMLTextAreaElement;

interface SavedSelection {
  readonly start: number;
  readonly end: number;
  readonly direction: "forward" | "backward" | "none";
}

function saveSelection(input: TextInput): SavedSelection {
  return {
    start: input.selectionStart ?? 0,
    end: input.selectionEnd ?? input.selectionStart ?? 0,
    direction: input.selectionDirection ?? "none",
  };
}

function restore(input: TextInput, sel: SavedSelection): void {
  input.focus({ preventScroll: true });
  try {
    input.setSelectionRange(sel.start, sel.end, sel.direction);
  } catch {
    // 選択範囲を持たない種類の入力欄では何もしない
  }
}

/** 本文を変えてよい入力欄か（readonly・inert でない） */
function editable(input: TextInput): boolean {
  return !input.readOnly && !input.disabled && input.closest("[inert]") === null;
}

/** 入力欄のメニューを開く。IME の変換中なら開かない（設計書 12.7.3） */
export function openInputMenu(input: TextInput, point: { x: number; y: number }, overrides?: Partial<InputMenuDeps>): void {
  const deps: InputMenuDeps = { ...appInputMenuDeps(), ...overrides };
  if (isInputComposing(input)) return;
  const sel = saveSelection(input);
  const empty = sel.start === sel.end;
  const dialog = input.closest("dialog");
  const container = dialog !== null && dialog.open ? dialog : null;
  const canEdit = editable(input);
  // ダイアログの中なら、メニューを開いた後に一度でも閉じたら（開き直しても）別の場面とする
  let dialogClosed = false;
  const onDialogClose = (): void => {
    dialogClosed = true;
  };
  dialog?.addEventListener("close", onDialogClose);

  const runCopyLike = (command: "cut" | "copy"): void => {
    if (!input.isConnected) return;
    restore(input, sel);
    if (!deps.execCommand(command)) {
      deps.notify("warning", command === "cut" ? "切り取れませんでした。Ctrl+X を使ってください" : "コピーできませんでした。Ctrl+C を使ってください");
    }
  };

  const paste = async (menuId: number): Promise<void> => {
    const generation = bumpInputGeneration(input);
    let text: string | null = null;
    let failed = false;
    try {
      text = await deps.readText();
    } catch {
      failed = true;
    }
    // Esc・外のクリック・ウィンドウの切り替えで閉じた（取り消した）：何もしない（フォーカスは閉じたときの規則のまま）
    if (!deps.menu.isOpen(menuId)) return;
    // 確かめ：フォーカスがまだメニューの中、同じ入力欄・同じ場面、入力欄の操作の世代が貼り付けを始めたときのまま
    const focusInMenu = document.activeElement?.closest("[role='menu']") != null;
    if (!focusInMenu || !stillValid() || inputGeneration(input) !== generation) {
      deps.menu.close("dismiss", menuId);
      return;
    }
    // 選択範囲とフォーカスを入力欄へ戻してから、メニューを閉じ、文字列を入れる（設計書 12.7.4 の順序）
    restore(input, sel);
    deps.menu.close("run", menuId);
    if (failed) {
      deps.notify("warning", "クリップボードを読み取れませんでした。Ctrl+V で貼り付けてください");
      return;
    }
    if (text !== null && text !== "") deps.execCommand("insertText", text);
  };

  /** 待った後も、同じ入力欄で同じ場面が続いているか */
  function stillValid(): boolean {
    if (dialogClosed) return false;
    if (!input.isConnected || !editable(input) || isInputComposing(input)) return false;
    // モーダルのダイアログの中なら、同じダイアログが開いたまま（入力欄はダイアログの中にあるので、閉じたかだけ見ればよい）
    const owner = input.closest("dialog");
    return owner === null || owner.open;
  }

  const items: MenuEntry[] = [
    { kind: "item", id: "cut", label: "切り取り", shortcut: "Ctrl+X", disabled: empty || !canEdit, run: () => runCopyLike("cut") },
    { kind: "item", id: "copy", label: "コピー", shortcut: "Ctrl+C", disabled: empty, run: () => runCopyLike("copy") },
    { kind: "item", id: "paste", label: "貼り付け", shortcut: "Ctrl+V", disabled: !canEdit, keepOpen: true, run: paste },
    { kind: "separator" },
    {
      kind: "item",
      id: "selectAll",
      label: "すべて選択",
      shortcut: "Ctrl+A",
      disabled: false,
      run: () => {
        if (!input.isConnected) return;
        input.focus({ preventScroll: true });
        input.select();
      },
    },
  ];

  deps.menu.open({
    items,
    x: point.x,
    y: point.y,
    label: "入力欄のメニュー",
    container,
    onClose: (reason) => {
      dialog?.removeEventListener("close", onDialogClose);
      if ((reason === "escape" || reason === "tab") && input.isConnected) restore(input, sel);
    },
  });
}
