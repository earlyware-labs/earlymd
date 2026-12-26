// @vitest-environment jsdom
// 入力欄のメニュー（inputMenu.ts・guard.ts の捕捉の段階・inputState.ts。設計書 12.7.4。CM1）の単体のテスト。実装計画の CM1 の 8 の
// 項目の状態・実行と、8a の貼り付けの待ち（readText を遅らせる）。画面全体での実際の経路は src/lib/shell/inputMenuShell.test.ts。
// jsdom には execCommand が無いので差し替える（insertText は選択範囲を置き換えて input イベントを起こす。Chromium と同じ形）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import ContextMenu from "./ContextMenu.svelte";
import { contextMenu, type MenuItemEntry } from "./menuStore.svelte";
import { installContextMenuGuard } from "./guard";
import { isTextInput } from "./inputState";
import type { InputMenuDeps } from "./inputMenu";
import type { NotificationLevel } from "../shell/notifications.svelte";

// jsdom には <dialog> の showModal・close が無いので補う
const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
dialogProto.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open");
  this.dispatchEvent(new Event("close"));
};

interface Deferred {
  resolve(text: string): void;
  reject(e: unknown): void;
}

let app: ReturnType<typeof mount> | null = null;
let removeGuard: () => void = () => {};
let notes: { level: NotificationLevel; message: string }[] = [];
let execLog: { command: string; value?: string; target: string; selection: [number, number] | null }[] = [];
let readText: ReturnType<typeof vi.fn<() => Promise<string>>>;

/** Chromium の execCommand の代わり（フォーカスのある入力欄に作用する） */
function fakeExec(command: "cut" | "copy" | "insertText", value?: string): boolean {
  const el = document.activeElement;
  const input = isTextInput(el) ? el : null;
  execLog.push({
    command,
    value,
    target: input?.id ?? (el as HTMLElement | null)?.tagName ?? "",
    selection: input ? [input.selectionStart ?? 0, input.selectionEnd ?? 0] : null,
  });
  if (!input) return false;
  if (command === "insertText" || command === "cut") {
    input.setRangeText(command === "cut" ? "" : (value ?? ""), input.selectionStart ?? 0, input.selectionEnd ?? 0, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return true;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
}

beforeEach(() => {
  notes = [];
  execLog = [];
  readText = vi.fn<() => Promise<string>>(() => Promise.resolve(""));
  const deps: Partial<InputMenuDeps> = {
    execCommand: fakeExec,
    readText: () => readText(),
    notify: (level, message) => notes.push({ level, message }),
  };
  removeGuard = installContextMenuGuard(window, deps);
  const target = document.createElement("div");
  document.body.append(target);
  app = mount(ContextMenu, { target });
});

afterEach(() => {
  contextMenu.close("dismiss");
  removeGuard();
  if (app) void unmount(app);
  app = null;
  document.body.innerHTML = "";
});

function makeInput(html: string, id = "in"): HTMLInputElement | HTMLTextAreaElement {
  const wrap = document.createElement("div");
  wrap.innerHTML = html;
  document.body.append(wrap);
  const el = wrap.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`);
  if (!el) throw new Error("入力欄がありません");
  return el;
}

function rightClick(el: Element): MouseEvent {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
  el.dispatchEvent(e);
  flushSync();
  return e;
}

function keydown(el: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  flushSync();
  return e;
}

function items(): MenuItemEntry[] {
  return (contextMenu.current?.items ?? []).filter((e): e is MenuItemEntry => e.kind === "item");
}

function state(): Record<string, boolean> {
  return Object.fromEntries(items().map((i) => [i.id, !i.disabled]));
}

function menuEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[role='menu']");
}

async function openOn(input: HTMLInputElement | HTMLTextAreaElement, start: number, end: number): Promise<void> {
  input.focus();
  input.setSelectionRange(start, end);
  rightClick(input);
  await settle();
}

function startPaste(): { deferred: Deferred; done: Promise<void> } {
  const deferred: Deferred = { resolve: () => {}, reject: () => {} };
  readText.mockReturnValueOnce(
    new Promise<string>((resolve, reject) => {
      deferred.resolve = resolve;
      deferred.reject = reject;
    }),
  );
  const done = contextMenu.activate("paste");
  flushSync();
  return { deferred, done };
}

async function finish(p: { deferred: Deferred; done: Promise<void> }, text = "古い"): Promise<void> {
  p.deferred.resolve(text);
  await p.done;
  await settle();
}

describe("文字の入力欄の判定（12.7.1）", () => {
  it("textarea と、type が無い・text・search の input で、disabled でないもの", () => {
    const wrap = document.createElement("div");
    wrap.innerHTML = `<input id="a"><input id="b" type="text"><input id="c" type="search"><textarea id="d"></textarea>
      <input id="e" type="checkbox"><input id="f" type="number"><input id="g" disabled><textarea id="h" disabled></textarea><div id="i" contenteditable="true"></div>`;
    const ids = [...wrap.querySelectorAll("[id]")].filter((el) => isTextInput(el)).map((el) => el.id);
    expect(ids).toEqual(["a", "b", "c", "d"]);
  });
});

describe("入力欄のメニュー", () => {
  it("右クリック・アプリケーションキー・Shift+F10 で 4 項目のメニューが出る。Ctrl 付きの F10 では出ない", async () => {
    const input = makeInput(`<input id="in" value="abc">`);
    const e = rightClick(input);
    expect(e.defaultPrevented).toBe(true);
    expect(contextMenu.current?.label).toBe("入力欄のメニュー");
    expect(contextMenu.current?.items.map((i) => (i.kind === "item" ? `${i.label} ${i.shortcut}` : "─"))).toEqual([
      "切り取り Ctrl+X",
      "コピー Ctrl+C",
      "貼り付け Ctrl+V",
      "─",
      "すべて選択 Ctrl+A",
    ]);
    contextMenu.close("dismiss");
    for (const [k, init, opens] of [
      ["ContextMenu", {}, true],
      ["F10", { shiftKey: true }, true],
      ["F10", { shiftKey: true, ctrlKey: true }, false],
    ] as const) {
      contextMenu.close("dismiss");
      keydown(input, k, init);
      expect(contextMenu.isOpen(), `${k} ${JSON.stringify(init)}`).toBe(opens);
    }
  });

  it("項目の状態：切り取り・コピーは選択範囲、切り取り・貼り付けは readonly で決まる", async () => {
    const input = makeInput(`<input id="in" value="abcdef">`);
    await openOn(input, 2, 2);
    expect(state()).toEqual({ cut: false, copy: false, paste: true, selectAll: true });
    await openOn(input, 1, 3);
    expect(state()).toEqual({ cut: true, copy: true, paste: true, selectAll: true });
    input.readOnly = true;
    await openOn(input, 1, 3);
    expect(state()).toEqual({ cut: false, copy: true, paste: false, selectAll: true });
  });

  it("切り取り・コピーは、入力欄へフォーカスと開いたときの選択範囲を戻してから execCommand を呼ぶ。失敗なら知らせる", async () => {
    const input = makeInput(`<input id="in" value="abcdef">`);
    await openOn(input, 1, 4);
    expect(menuEl()?.contains(document.activeElement)).toBe(true);
    await contextMenu.activate("copy");
    expect(execLog.at(-1)).toEqual({ command: "copy", value: undefined, target: "in", selection: [1, 4] });
    await openOn(input, 1, 3);
    await contextMenu.activate("cut");
    expect(execLog.at(-1)).toMatchObject({ command: "cut", target: "in", selection: [1, 3] });
    expect(input.value).toBe("adef");
    expect(document.activeElement).toBe(input);
    input.blur();
    document.body.focus();
    await openOn(input, 0, 1);
    const spy = vi.spyOn(document, "activeElement", "get").mockReturnValue(null);
    await contextMenu.activate("copy");
    spy.mockRestore();
    expect(notes.map((n) => n.message)).toEqual(["コピーできませんでした。Ctrl+C を使ってください"]);
  });

  it("すべて選択", async () => {
    const input = makeInput(`<input id="in" value="abcdef">`);
    await openOn(input, 2, 2);
    await contextMenu.activate("selectAll");
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 6]);
    expect(document.activeElement).toBe(input);
  });

  it("貼り付け：読んだ文字列を insertText で入れる（input イベントが起きる）。空なら何も変えない", async () => {
    const input = makeInput(`<input id="in" value="ABCDE">`);
    const seen: string[] = [];
    input.addEventListener("input", () => seen.push(input.value));
    await openOn(input, 1, 3);
    readText.mockResolvedValueOnce("xy");
    await contextMenu.activate("paste");
    await settle();
    expect(input.value).toBe("AxyDE");
    expect(seen).toEqual(["AxyDE"]);
    expect(document.activeElement).toBe(input);
    expect(contextMenu.isOpen()).toBe(false);
    await openOn(input, 0, 0);
    readText.mockResolvedValueOnce("");
    await contextMenu.activate("paste");
    await settle();
    expect(input.value).toBe("AxyDE");
    expect(execLog.filter((l) => l.command === "insertText")).toHaveLength(1);
  });

  it("貼り付けの読み取りの失敗：何も変えず、入力欄へフォーカスを戻して知らせる", async () => {
    const input = makeInput(`<input id="in" value="abc">`);
    await openOn(input, 1, 1);
    readText.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    await contextMenu.activate("paste");
    await settle();
    expect(input.value).toBe("abc");
    expect(document.activeElement).toBe(input);
    expect(notes.map((n) => n.message)).toEqual(["クリップボードを読み取れませんでした。Ctrl+V で貼り付けてください"]);
  });

  it("Esc・Tab で閉じると、入力欄へフォーカスと選択範囲が戻る", async () => {
    const input = makeInput(`<input id="in" value="abcdef">`);
    for (const k of ["Escape", "Tab"]) {
      await openOn(input, 2, 5);
      keydown(document.activeElement ?? document.body, k);
      await settle();
      expect(contextMenu.isOpen(), k).toBe(false);
      expect(document.activeElement, k).toBe(input);
      expect([input.selectionStart, input.selectionEnd], k).toEqual([2, 5]);
    }
  });

  it("IME の変換中（compositionstart〜compositionend）は開かない（右クリックは取り消す）", async () => {
    const input = makeInput(`<input id="in" value="abc">`);
    input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    expect(rightClick(input).defaultPrevented).toBe(true);
    keydown(input, "ContextMenu");
    expect(contextMenu.isOpen()).toBe(false);
    input.dispatchEvent(new Event("compositionend", { bubbles: true }));
    rightClick(input);
    expect(contextMenu.isOpen()).toBe(true);
  });

  it("ダイアログの中の入力欄では、メニューをそのダイアログの中に置く。Esc ではメニューだけが閉じ、ダイアログは cancel を受けない", async () => {
    const dialog = document.createElement("dialog");
    dialog.innerHTML = `<form><input id="path" value="a/b.md"></form>`;
    document.body.append(dialog);
    dialog.showModal();
    const cancel = vi.fn();
    dialog.addEventListener("cancel", cancel);
    // Chromium の動き（取り消されていない Esc の keydown でダイアログに cancel が来る）をまねる
    dialog.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    const input = dialog.querySelector<HTMLInputElement>("#path");
    if (!input) throw new Error("入力欄がありません");
    await openOn(input, 0, 1);
    expect(menuEl()?.parentElement).toBe(dialog);
    keydown(document.activeElement ?? document.body, "Escape");
    await settle();
    expect(contextMenu.isOpen()).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("外の入力欄のメニューを開いたまま、ダイアログの入力欄でアプリケーションキーを押すと、メニューをダイアログの中へ移す", async () => {
    const outer = makeInput(`<input id="outer" value="xyz">`, "outer");
    await openOn(outer, 0, 1);
    expect(menuEl()?.parentElement).toBe(document.body);
    // メニューを閉じる操作を挟まずにダイアログを開き、パス欄へフォーカスする（Ctrl+W → 未保存の確認 → 別名で保存… の経路）
    const dialog = document.createElement("dialog");
    dialog.innerHTML = `<form><input id="path" value="a/b.md"></form>`;
    document.body.append(dialog);
    dialog.showModal();
    const cancel = vi.fn();
    dialog.addEventListener("cancel", cancel);
    dialog.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    const input = dialog.querySelector<HTMLInputElement>("#path");
    if (!input) throw new Error("入力欄がありません");
    input.focus();
    keydown(input, "ContextMenu");
    await settle();
    expect(contextMenu.current?.container).toBe(dialog);
    expect(document.querySelectorAll("[role='menu']")).toHaveLength(1);
    expect(menuEl()?.parentElement).toBe(dialog);
    expect(dialog.contains(document.activeElement)).toBe(true);
    keydown(document.activeElement ?? document.body, "Escape");
    await settle();
    expect(contextMenu.isOpen()).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
    expect(document.activeElement).toBe(input);
  });
});

describe("貼り付けの読み取りを待つ間（8a）", () => {
  it("待つ間はメニューが「読み取り中」で開いたまま、フォーカスはメニューの中", async () => {
    const input = makeInput(`<input id="in" value="abc">`);
    await openOn(input, 1, 1);
    const p = startPaste();
    expect(contextMenu.isOpen()).toBe(true);
    expect(menuEl()?.textContent).toContain("読み取り中");
    expect(menuEl()?.contains(document.activeElement)).toBe(true);
    await finish(p, "X");
    expect(input.value).toBe("aXbc");
  });

  it("Esc で取り消すと、メニューが閉じて入力欄へフォーカスが戻り、読み終わっても文字列は入らない", async () => {
    const input = makeInput(`<input id="in" value="abc">`);
    await openOn(input, 1, 1);
    const p = startPaste();
    keydown(document.activeElement ?? document.body, "Escape");
    await settle();
    expect(contextMenu.isOpen()).toBe(false);
    expect(document.activeElement).toBe(input);
    await finish(p);
    expect(input.value).toBe("abc");
    expect(execLog.filter((l) => l.command === "insertText")).toEqual([]);
  });

  it("外をクリックして閉じたら、文字列は入らず、フォーカスも取り戻さない", async () => {
    const input = makeInput(`<input id="in" value="abc"><input id="other">`);
    const other = document.querySelector<HTMLInputElement>("#other");
    await openOn(input, 1, 1);
    const p = startPaste();
    other?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    other?.focus();
    await finish(p);
    expect(input.value).toBe("abc");
    expect(document.activeElement).toBe(other);
  });

  it("ほかの入力欄・エディタへフォーカスを移した（メニューは開いたまま）：何も入れず、フォーカスを取り戻さない", async () => {
    const input = makeInput(`<input id="in" value="abc"><input id="other" value="zz">`);
    const other = document.querySelector<HTMLInputElement>("#other");
    await openOn(input, 1, 1);
    const p = startPaste();
    other?.focus();
    await finish(p);
    expect(input.value).toBe("abc");
    expect(other?.value).toBe("zz");
    expect(document.activeElement).toBe(other);
  });

  it("入力欄が消えた・readonly・disabled・inert になった・ダイアログを閉じた（開き直した）・IME の変換が始まった：何もしない", async () => {
    const cases: [string, (input: HTMLInputElement, dialog: HTMLDialogElement) => void][] = [
      ["消えた", (input) => input.remove()],
      ["readonly", (input) => (input.readOnly = true)],
      ["disabled", (input) => (input.disabled = true)],
      ["inert", (input) => input.parentElement?.setAttribute("inert", "")],
      [
        "ダイアログを閉じて開き直した",
        (_input, dialog) => {
          dialog.close();
          dialog.showModal();
        },
      ],
      ["IME", (input) => input.dispatchEvent(new Event("compositionstart", { bubbles: true }))],
    ];
    for (const [name, change] of cases) {
      const dialog = document.createElement("dialog");
      dialog.innerHTML = `<div><input id="in" value="abc"></div>`;
      document.body.append(dialog);
      dialog.showModal();
      const input = dialog.querySelector<HTMLInputElement>("#in");
      if (!input) throw new Error("入力欄がありません");
      await openOn(input, 1, 1);
      const p = startPaste();
      change(input, dialog);
      await finish(p);
      expect(input.value, name).toBe("abc");
      expect(execLog.filter((l) => l.command === "insertText"), name).toEqual([]);
      contextMenu.close("dismiss");
      dialog.remove();
    }
  });

  it("同じ入力欄で入力した：後の入力を上書きしない（ABCDE の BC を選んで貼り付け → x を入力 → AxDE のまま）", async () => {
    const input = makeInput(`<input id="in" value="ABCDE">`);
    await openOn(input, 1, 3);
    const p = startPaste();
    // 利用者が入力欄へ戻って x を入力した（フォーカスはメニューの外へ出る）
    input.focus();
    input.setRangeText("x", 1, 3, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await finish(p);
    expect(input.value).toBe("AxDE");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
  });

  it("同じ入力欄の選択範囲の変更・キー（Ctrl+Z など）・削除の後も、古い貼り付けは何もしない（フォーカスがメニューに残っていても）", async () => {
    const input = makeInput(`<input id="in" value="ABCDE">`);
    for (const [name, op] of [
      ["選択範囲の変更", () => input.dispatchEvent(new Event("selectionchange", { bubbles: true }))],
      ["キー", () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }))],
      ["切り取り", () => input.dispatchEvent(new Event("cut", { bubbles: true }))],
      ["貼り付け", () => input.dispatchEvent(new Event("paste", { bubbles: true }))],
      ["入力", () => input.dispatchEvent(new Event("input", { bubbles: true }))],
    ] as const) {
      await openOn(input, 1, 3);
      const p = startPaste();
      const focused = document.activeElement;
      op();
      expect(document.activeElement, name).toBe(focused);
      await finish(p);
      expect(input.value, name).toBe("ABCDE");
      contextMenu.close("dismiss");
    }
  });

  it("次のメニューの貼り付けを始めた：後の貼り付けだけが入る", async () => {
    const input = makeInput(`<input id="in" value="ABCDE">`);
    await openOn(input, 1, 3);
    const first = startPaste();
    // 待つ間に利用者が入力欄へ戻ってメニューを開き直し、もう一度貼り付けた
    await openOn(input, 1, 3);
    const second = startPaste();
    await finish(second, "後");
    await finish(first, "先");
    expect(input.value).toBe("A後DE");
  });
});
