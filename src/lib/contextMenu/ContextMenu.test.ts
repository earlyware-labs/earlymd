// @vitest-environment jsdom
// 右クリックのメニューの部品（ContextMenu.svelte。設計書 12.7.3・12.7.4。CM1）のテスト。実装計画の CM1 の 7：
// 最初の有効な項目へのフォーカス、↑↓（無効と区切り線を飛ばして回る）・Home・End、Enter・Space、Esc・Tab、外のクリック、
// ウィンドウのフォーカスを失ったとき、メニューの上の右クリック、モーダルのダイアログの中への置き方と Esc。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import ContextMenu from "./ContextMenu.svelte";
import { ContextMenuStore, type MenuCloseReason, type MenuEntry } from "./menuStore.svelte";

let store: ContextMenuStore;
let app: ReturnType<typeof mount> | null = null;

async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
}

beforeEach(() => {
  store = new ContextMenuStore();
  const target = document.createElement("div");
  document.body.append(target);
  app = mount(ContextMenu, { target, props: { store } });
});

afterEach(() => {
  if (app) void unmount(app);
  app = null;
  document.body.innerHTML = "";
});

const runs: string[] = [];
const it_ = (id: string, disabled = false): MenuEntry => ({ kind: "item", id, label: id, shortcut: `K-${id}`, disabled, run: () => void runs.push(id) });
const sep: MenuEntry = { kind: "separator" };

async function open(items: MenuEntry[], extra: { container?: Element; onClose?: (r: MenuCloseReason) => void; x?: number; y?: number } = {}): Promise<HTMLElement> {
  runs.length = 0;
  store.open({ items, x: extra.x ?? 10, y: extra.y ?? 10, label: "テストのメニュー", container: extra.container, onClose: extra.onClose });
  await settle();
  const el = document.querySelector<HTMLElement>("[role='menu']");
  if (!el) throw new Error("メニューがありません");
  return el;
}

function focusedId(): string | undefined {
  return (document.activeElement as HTMLElement | null)?.dataset.itemId;
}

function press(key: string, target: Element | null = document.activeElement): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target?.dispatchEvent(e);
  flushSync();
  return e;
}

describe("メニューの部品", () => {
  it("役割・ラベル・キーの表示・無効の項目・区切り線", async () => {
    const menu = await open([it_("a"), sep, it_("b", true)]);
    expect(menu.getAttribute("aria-label")).toBe("テストのメニュー");
    const buttons = [...menu.querySelectorAll("button")];
    expect(buttons.map((b) => b.getAttribute("role"))).toEqual(["menuitem", "menuitem"]);
    expect(buttons.map((b) => b.getAttribute("aria-keyshortcuts"))).toEqual(["K-a", "K-b"]);
    expect(buttons.map((b) => b.disabled)).toEqual([false, true]);
    expect(menu.querySelectorAll("[role='separator']")).toHaveLength(1);
  });

  it("開くと最初の有効な項目にフォーカス。すべて無効ならメニュー自体", async () => {
    await open([it_("a", true), it_("b"), it_("c")]);
    expect(focusedId()).toBe("b");
    store.close("dismiss");
    await settle();
    const menu = await open([it_("a", true), it_("b", true)]);
    expect(document.activeElement).toBe(menu);
  });

  it("↑・↓ は無効の項目と区切り線を飛ばして端で回る。Home・End", async () => {
    await open([it_("a"), it_("x", true), sep, it_("b"), it_("c"), it_("y", true)]);
    expect(focusedId()).toBe("a");
    press("ArrowDown");
    expect(focusedId()).toBe("b");
    press("ArrowDown");
    expect(focusedId()).toBe("c");
    press("ArrowDown");
    expect(focusedId()).toBe("a");
    press("ArrowUp");
    expect(focusedId()).toBe("c");
    press("Home");
    expect(focusedId()).toBe("a");
    press("End");
    expect(focusedId()).toBe("c");
  });

  it("Enter・Space で実行して閉じる（閉じた理由は run）", async () => {
    const reasons: string[] = [];
    await open([it_("a"), it_("b")], { onClose: (r) => reasons.push(r) });
    press("ArrowDown");
    press("Enter");
    await settle();
    expect(runs).toEqual(["b"]);
    expect(store.current).toBeNull();
    expect(document.querySelector("[role='menu']")).toBeNull();
    await open([it_("a")], { onClose: (r) => reasons.push(r) });
    press(" ");
    await settle();
    expect(runs).toEqual(["a"]);
    expect(reasons).toEqual(["run", "run"]);
  });

  it("Esc・Tab で閉じ、キーは外へ伝わらない（ダイアログの cancel を起こさない）", async () => {
    const reasons: string[] = [];
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    await open([it_("a")], { onClose: (r) => reasons.push(r) });
    const esc = press("Escape");
    expect(esc.defaultPrevented).toBe(true);
    await open([it_("a")], { onClose: (r) => reasons.push(r) });
    press("Tab");
    expect(reasons).toEqual(["escape", "tab"]);
    expect(outer).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
    document.body.removeEventListener("keydown", outer);
  });

  it("外のクリックで閉じ（outside）、押した先のフォーカスを奪わない。メニューの中のクリックでは閉じない", async () => {
    const input = document.createElement("input");
    document.body.append(input);
    const reasons: string[] = [];
    const menu = await open([it_("a")], { onClose: (r) => reasons.push(r) });
    menu.querySelector("button")?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(store.isOpen()).toBe(true);
    // 伝播を止める部品の上でも閉じる（捕捉の段階で受ける）
    input.addEventListener("pointerdown", (e) => e.stopPropagation());
    input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    input.focus();
    flushSync();
    expect(reasons).toEqual(["outside"]);
    expect(document.activeElement).toBe(input);
  });

  it("ウィンドウがフォーカスを失った・大きさが変わったら閉じる（dismiss）", async () => {
    const reasons: string[] = [];
    await open([it_("a")], { onClose: (r) => reasons.push(r) });
    window.dispatchEvent(new Event("blur"));
    await open([it_("a")], { onClose: (r) => reasons.push(r) });
    window.dispatchEvent(new Event("resize"));
    expect(reasons).toEqual(["dismiss", "dismiss"]);
  });

  it("メニューの上の右クリックは取り消すだけで、外へ伝えない（開き直さない）", async () => {
    const outer = vi.fn();
    document.body.addEventListener("contextmenu", outer);
    const menu = await open([it_("a")]);
    const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    menu.querySelector("button")?.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(outer).not.toHaveBeenCalled();
    expect(store.isOpen()).toBe(true);
    document.body.removeEventListener("contextmenu", outer);
  });

  it("画面の右下の端で開いても、メニュー全体がウィンドウの中に収まる", async () => {
    const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      width: 200,
      height: 150,
      top: 0,
      left: 0,
      right: 200,
      bottom: 150,
      toJSON: () => ({}),
    });
    const menu = await open([it_("a")], { x: window.innerWidth - 5, y: window.innerHeight - 5 });
    spy.mockRestore();
    expect(menu.style.left).toBe(`${window.innerWidth - 200}px`);
    expect(menu.style.top).toBe(`${window.innerHeight - 5 - 150}px`);
  });

  it("container を渡すと、その中（モーダルのダイアログ）に置く。閉じると取り除く", async () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    const menu = await open([it_("a")], { container: dialog });
    expect(menu.parentElement).toBe(dialog);
    store.close("dismiss");
    await settle();
    expect(dialog.querySelector("[role='menu']")).toBeNull();
  });

  it("開いたメニューを閉じずに別の置き場所のメニューで置き換えると、新しい置き場所へ移す（body → ダイアログ → body）", async () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    const input = document.createElement("input");
    dialog.append(input);
    document.body.append(dialog);
    const closes: MenuCloseReason[] = [];
    await open([it_("a")], { onClose: (r) => closes.push(r) });
    // 閉じずに置き換える（描画の空白を挟まない）
    let menu = await open([it_("b")], { container: dialog });
    expect(closes).toEqual(["replaced"]);
    expect(document.querySelectorAll("[role='menu']")).toHaveLength(1);
    expect(menu.parentElement).toBe(dialog);
    expect(focusedId()).toBe("b");
    // Esc はメニューだけを閉じ、ダイアログへは届かない
    const onDialogKey = vi.fn();
    dialog.addEventListener("keydown", onDialogKey);
    const e = press("Escape");
    expect(e.defaultPrevented).toBe(true);
    expect(onDialogKey).not.toHaveBeenCalled();
    expect(store.current).toBeNull();
    await settle();
    // ダイアログ → body
    await open([it_("c")], { container: dialog });
    menu = await open([it_("d")]);
    expect(menu.parentElement).toBe(document.body);
    expect(dialog.querySelector("[role='menu']")).toBeNull();
    expect(focusedId()).toBe("d");
  });

  it("読み取り中の項目は表示が変わり、ほかの項目は押せない表示になる", async () => {
    let release: () => void = () => {};
    const menu = await open([
      { kind: "item", id: "paste", label: "貼り付け", disabled: false, keepOpen: true, run: () => new Promise<void>((r) => (release = r)) },
      it_("other"),
    ]);
    const done = store.activate("paste");
    flushSync();
    const [paste, other] = [...menu.querySelectorAll("button")];
    expect(paste?.textContent).toContain("読み取り中");
    expect(paste?.getAttribute("aria-busy")).toBe("true");
    expect(other?.getAttribute("aria-disabled")).toBe("true");
    release();
    await done;
  });
});

describe("項目の差し替えと見た目（CN1。設計書 12.8.5）", () => {
  it("update で差し替えても位置・フォーカスのある項目は保たれ、無効の表示が追従する", async () => {
    const menu = await open([it_("a"), it_("b", true)]);
    const id = store.current?.id ?? 0;
    const left = menu.style.left;
    expect(focusedId()).toBe("a");
    store.update(id, [it_("a"), it_("b")]);
    await settle();
    expect(focusedId()).toBe("a");
    expect(menu.querySelector<HTMLButtonElement>("[data-item-id='b']")?.disabled).toBe(false);
    expect(menu.style.left).toBe(left);
    expect(document.querySelector("[role='menu']")).toBe(menu);
  });

  it("フォーカスのある項目が無効になったら、メニュー自体へフォーカスを移す", async () => {
    const menu = await open([it_("a"), it_("b")]);
    const id = store.current?.id ?? 0;
    press("ArrowDown");
    expect(focusedId()).toBe("b");
    store.update(id, [it_("a"), it_("b", true)]);
    await settle();
    expect(document.activeElement).toBe(menu);
    // ↓ で有効な項目へ戻れる
    press("ArrowDown");
    expect(focusedId()).toBe("a");
  });

  it("フォーカスがメニューの外にあるときの差し替えでは、フォーカスを動かさない", async () => {
    await open([it_("a"), it_("b")]);
    const id = store.current?.id ?? 0;
    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    store.update(id, [it_("a", true), it_("b", true)]);
    await settle();
    expect(document.activeElement).toBe(outside);
  });

  it("danger の項目に印の class を付ける", async () => {
    const menu = await open([it_("a"), { ...it_("b"), danger: true } as MenuEntry]);
    expect(menu.querySelector("[data-item-id='b']")?.classList.contains("danger")).toBe(true);
    expect(menu.querySelector("[data-item-id='a']")?.classList.contains("danger")).toBe(false);
  });
});
