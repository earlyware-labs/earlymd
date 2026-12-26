// 右クリックのメニューの状態（menuStore.svelte.ts。設計書 12.7.3。CM1）のテスト：同時に 1 つだけ・閉じた理由・
// 項目の実行（無効・読み取り中）・位置の収め方・メニューのキーの判定。
import { describe, expect, it, vi } from "vitest";
import { ContextMenuStore, clampMenuPosition, isMenuKey, type MenuEntry } from "./menuStore.svelte";

function item(id: string, run: () => void | Promise<void> = () => {}, extra: { disabled?: boolean; keepOpen?: boolean } = {}): MenuEntry {
  return { kind: "item", id, label: id, disabled: extra.disabled ?? false, keepOpen: extra.keepOpen, run };
}

describe("ContextMenuStore", () => {
  it("同時に開くのは 1 つだけ。新しく開くと前のメニューは replaced で閉じる", () => {
    const store = new ContextMenuStore();
    const reasons: string[] = [];
    const a = store.open({ items: [], x: 0, y: 0, label: "a", onClose: (r) => reasons.push(`a:${r}`) });
    const b = store.open({ items: [], x: 0, y: 0, label: "b", onClose: (r) => reasons.push(`b:${r}`) });
    expect(reasons).toEqual(["a:replaced"]);
    expect(store.isOpen(a)).toBe(false);
    expect(store.isOpen(b)).toBe(true);
    // 古い id で閉じても今のメニューは閉じない
    store.close("escape", a);
    expect(store.isOpen(b)).toBe(true);
    store.close("escape", b);
    expect(reasons).toEqual(["a:replaced", "b:escape"]);
    expect(store.current).toBeNull();
  });

  it("項目を選ぶと閉じてから実行する。無効の項目は何もしない", async () => {
    const store = new ContextMenuStore();
    const order: string[] = [];
    store.open({
      items: [item("x", () => void order.push(`run:${String(store.isOpen())}`)), item("off", () => void order.push("off"), { disabled: true })],
      x: 0,
      y: 0,
      label: "m",
      onClose: (r) => order.push(`close:${r}`),
    });
    await store.activate("off");
    expect(order).toEqual([]);
    await store.activate("x");
    expect(order).toEqual(["close:run", "run:false"]);
  });

  it("keepOpen の項目は開いたまま実行し、その間は読み取り中で、ほかの項目を選べない", async () => {
    const store = new ContextMenuStore();
    let release: () => void = () => {};
    const other = vi.fn();
    store.open({
      items: [item("paste", () => new Promise<void>((r) => (release = r)), { keepOpen: true }), item("other", other)],
      x: 0,
      y: 0,
      label: "m",
    });
    const done = store.activate("paste");
    expect(store.current?.busyItemId).toBe("paste");
    await store.activate("other");
    expect(other).not.toHaveBeenCalled();
    release();
    await done;
    expect(store.current?.busyItemId).toBeNull();
    expect(store.isOpen()).toBe(true);
  });
});

describe("ContextMenuStore.update（CN1。設計書 12.8.5）", () => {
  it("開いているメニューの項目だけを差し替える。識別子・位置・閉じたときの知らせは変わらない", () => {
    const store = new ContextMenuStore();
    const closed: string[] = [];
    const run = () => {};
    const id = store.open({ items: [{ kind: "item", id: "a", label: "A", disabled: true, run }], x: 5, y: 6, label: "m", onClose: (r) => closed.push(r) });
    store.update(id, [{ kind: "item", id: "a", label: "A", disabled: false, run }]);
    expect(store.current?.id).toBe(id);
    expect(store.current?.x).toBe(5);
    expect(store.current?.y).toBe(6);
    expect(store.current?.items[0]).toMatchObject({ disabled: false });
    // 別の識別子・閉じた後は何もしない
    store.update(id + 1, []);
    expect(store.current?.items).toHaveLength(1);
    store.close("escape");
    store.update(id, []);
    expect(store.current).toBeNull();
    expect(closed).toEqual(["escape"]);
  });

  it("keepOpen の項目が run の同期の処理の中で自分で閉じれば、読み取り中の状態は残らない（ファイル名のコピー）", async () => {
    const store = new ContextMenuStore();
    let openAtRun = false;
    const id = store.open({
      items: [{ kind: "item", id: "copy", label: "コピー", disabled: false, keepOpen: true, run: (mid) => {
        openAtRun = store.isOpen(mid);
        store.close("run", mid);
      } }],
      x: 0,
      y: 0,
      label: "m",
    });
    await store.activate("copy");
    expect(openAtRun).toBe(true);
    expect(store.isOpen(id)).toBe(false);
    expect(store.current).toBeNull();
  });
});

describe("clampMenuPosition（画面の中に収める）", () => {
  it("収まるならそのまま", () => {
    expect(clampMenuPosition(10, 20, 100, 50, 800, 600)).toEqual({ x: 10, y: 20 });
  });
  it("右にはみ出すなら左へ、下にはみ出すなら上へずらす（右下の端）", () => {
    expect(clampMenuPosition(790, 590, 100, 50, 800, 600)).toEqual({ x: 700, y: 540 });
  });
  it("上に出す場所も無ければ下端に合わせ、どちらも 0 より小さくしない", () => {
    expect(clampMenuPosition(5, 30, 1000, 100, 800, 120)).toEqual({ x: 0, y: 20 });
    expect(clampMenuPosition(5, 30, 100, 500, 800, 120)).toEqual({ x: 5, y: 0 });
  });
});

describe("isMenuKey", () => {
  const k = (key: string, mods: Partial<KeyboardEventInit> = {}): KeyboardEvent => ({ key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...mods }) as KeyboardEvent;
  it("アプリケーションキーと Shift+F10 だけ", () => {
    expect(isMenuKey(k("ContextMenu"))).toBe(true);
    expect(isMenuKey(k("F10", { shiftKey: true }))).toBe(true);
    expect(isMenuKey(k("F10"))).toBe(false);
    expect(isMenuKey(k("F10", { shiftKey: true, ctrlKey: true }))).toBe(false);
    expect(isMenuKey(k("F10", { shiftKey: true, altKey: true }))).toBe(false);
    expect(isMenuKey(k("ContextMenu", { ctrlKey: true }))).toBe(false);
    expect(isMenuKey(k("ContextMenu", { metaKey: true }))).toBe(false);
  });
});
