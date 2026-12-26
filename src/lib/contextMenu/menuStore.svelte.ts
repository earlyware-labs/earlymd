/**
 * EarlyMD の右クリックのメニュー（エディタ・入力欄。設計書 12.7。CM1）の状態。
 *
 * 画面全体で同時に開くメニューは 1 つだけ。部品（ContextMenu.svelte）がこの状態を描き、キー・外のクリックで閉じる。
 * タブ（TabBar.svelte）とファイルツリーのメニューも CN1 からこの部品で出す（設計書 12.8.5）。
 */

/** メニューの項目。`run` は項目を選んだときに呼ぶ */
export interface MenuItemEntry {
  readonly kind: "item";
  readonly id: string;
  readonly label: string;
  /** 項目の右に出すキー（`Ctrl+Z` など）。`aria-keyshortcuts` にも使う */
  readonly shortcut?: string;
  readonly disabled: boolean;
  /** 取り返しのつきにくい操作（ごみ箱へ送る）。赤い字で出す（ファイルツリーの今の見た目。CN1） */
  readonly danger?: boolean;
  /**
   * true なら、選んでもメニューを閉じずに `run` を呼び、`run` の間は項目を「読み取り中」にする
   * （入力欄の貼り付け：クリップボードを読む間もフォーカスをメニューに残す。設計書 12.7.4）。閉じるのは `run` の役目。
   */
  readonly keepOpen?: boolean;
  readonly run: (menuId: number) => void | Promise<void>;
}

export interface MenuSeparatorEntry {
  readonly kind: "separator";
}

export type MenuEntry = MenuItemEntry | MenuSeparatorEntry;

/**
 * 閉じた理由。escape・tab：キーで閉じた（呼び出し元へフォーカスを戻す）。outside：外のクリック（フォーカスを奪わない）。
 * run：項目を選んだ。dismiss：ウィンドウがフォーカスを失った・大きさが変わった・呼び出し元が無くなった・取りやめた。
 * replaced：別のメニューを開いた
 */
export type MenuCloseReason = "escape" | "tab" | "outside" | "run" | "dismiss" | "replaced";

export interface MenuRequest {
  readonly items: readonly MenuEntry[];
  /** 出したい位置（画面の座標）。画面からはみ出す分は部品が収める */
  readonly x: number;
  readonly y: number;
  /** `aria-label` */
  readonly label: string;
  /** メニューを置く要素（モーダルのダイアログの中の入力欄なら、そのダイアログ）。無ければ body */
  readonly container?: Element | null;
  readonly onClose?: (reason: MenuCloseReason) => void;
}

export interface OpenMenu extends MenuRequest {
  readonly id: number;
  /** 「読み取り中」の項目（keepOpen の項目の run の間） */
  readonly busyItemId: string | null;
}

export class ContextMenuStore {
  #current = $state<OpenMenu | null>(null);
  #nextId = 1;

  get current(): OpenMenu | null {
    return this.#current;
  }

  /** メニューを開き、その識別子を返す。開いていたメニューは replaced で閉じる */
  open(request: MenuRequest): number {
    this.close("replaced");
    const id = this.#nextId++;
    this.#current = { ...request, id, busyItemId: null };
    return id;
  }

  /**
   * 開いているメニューの項目を差し替える（位置・識別子は変えない。部品はフォーカスのある項目を保ち、それが無効になったら
   * メニュー自体へ移す）。そのメニューが開いていなければ何もしない（設計書 12.8.5。CN1：タブのメニューの有効・無効の追従）
   */
  update(id: number, items: readonly MenuEntry[]): void {
    const menu = this.#current;
    if (menu === null || menu.id !== id) return;
    this.#current = { ...menu, items };
  }

  /** 開いているか（id を渡せば、そのメニューが開いたままか） */
  isOpen(id?: number): boolean {
    return this.#current !== null && (id === undefined || this.#current.id === id);
  }

  /** 閉じる。id を渡せば、そのメニューが開いているときだけ閉じる */
  close(reason: MenuCloseReason, id?: number): void {
    const menu = this.#current;
    if (menu === null || (id !== undefined && menu.id !== id)) return;
    this.#current = null;
    menu.onClose?.(reason);
  }

  /** 項目を選んだ。無効・読み取り中なら何もしない */
  async activate(itemId: string): Promise<void> {
    const menu = this.#current;
    if (menu === null || menu.busyItemId !== null) return;
    const item = menu.items.find((e): e is MenuItemEntry => e.kind === "item" && e.id === itemId);
    if (!item || item.disabled) return;
    if (item.keepOpen) {
      this.#current = { ...menu, busyItemId: item.id };
      try {
        await item.run(menu.id);
      } finally {
        if (this.#current?.id === menu.id) this.#current = { ...this.#current, busyItemId: null };
      }
      return;
    }
    this.close("run", menu.id);
    await item.run(menu.id);
  }
}

/** アプリ全体のメニュー。テストでは new ContextMenuStore() で別に作る */
export const contextMenu = new ContextMenuStore();

/** アプリケーションキー・Shift+F10（Ctrl・Alt・Meta なし）か（設計書 12.7.3） */
export function isMenuKey(e: KeyboardEvent): boolean {
  if (e.key === "ContextMenu") return !e.ctrlKey && !e.altKey && !e.metaKey;
  return e.key === "F10" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
}

/**
 * メニュー全体が画面の中に収まる位置（設計書 12.7.3）。右にはみ出すなら左へ、下にはみ出すなら上へずらす
 * （上に出す場所も無ければ、下端に合わせる）
 */
export function clampMenuPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  let left = x;
  if (left + width > viewportWidth) left = viewportWidth - width;
  let top = y;
  if (top + height > viewportHeight) top = y - height >= 0 ? y - height : viewportHeight - height;
  return { x: Math.max(0, left), y: Math.max(0, top) };
}
