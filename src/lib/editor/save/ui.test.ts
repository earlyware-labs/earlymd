// @vitest-environment jsdom
// 保存管理の画面まわり：保存先のパスの表記、ダイアログの順番待ち、ダイアログ・帯の表示、終了の受け取り。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { normalizeNotePath, suggestCopyPath } from "./paths";
import { SaveDialogStore, saveDialogs } from "./dialogs.svelte";
import { installExitHook, type ClosableWindow } from "./exit";
import SaveDialogs from "./SaveDialogs.svelte";
import SaveBanner from "./SaveBanner.svelte";
import { documents } from "../../stores/documents.svelte";
import { tabs } from "../../stores/tabs.svelte";
import { saveNotices } from "./notices.svelte";

beforeAll(() => {
  // jsdom には <dialog> の showModal・close が無いので補う
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  proto.close ??= function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const m of mounted.splice(0)) void unmount(m);
  document.body.replaceChildren();
});

function show(component: typeof SaveDialogs | typeof SaveBanner): HTMLElement {
  const target = document.createElement("div");
  document.body.append(target);
  mounted.push(mount(component, { target }));
  flushSync();
  return target;
}

function button(root: ParentNode, label: string): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

describe("保存先のパス", () => {
  it("区切りを / にし、先頭の / を除き、.md が無ければ足す", () => {
    expect(normalizeNotePath("フォルダ\\ノート")).toBe("フォルダ/ノート.md");
    expect(normalizeNotePath(" /a//b.MD ")).toBe("a/b.MD");
    expect(normalizeNotePath("./x")).toBe("x.md");
    expect(normalizeNotePath("   ")).toBeNull();
    expect(normalizeNotePath("a/..")).toBeNull();
  });

  it("同じフォルダに「名前 (ラベル).md」を提案する", () => {
    expect(suggestCopyPath("仕事/会議.md", "自分の版")).toBe("仕事/会議 (自分の版).md");
    expect(suggestCopyPath("a.md", "コピー")).toBe("a (コピー).md");
  });
});

describe("ダイアログの順番待ち", () => {
  it("一度に 1 つだけ出し、答えた順に次を出す。Esc（null）は取りやめる側の答えになる", async () => {
    const store = new SaveDialogStore();
    const first = store.askUnsaved({
      docId: "d",
      path: "a.md",
      status: "dirty",
      lastError: null,
      reason: "exit",
      index: 1,
      total: 1,
    });
    const second = store.askConflict({ docId: "d", path: "a.md", mine: "", disk: "" });
    expect(store.current?.kind).toBe("unsaved");
    store.answer(null);
    expect(await first).toBe("cancel");
    expect(store.current?.kind).toBe("conflict");
    store.answer("overwrite");
    expect(await second).toBe("overwrite");
    expect(store.current).toBeNull();
  });
});

describe("消失の選択の移動先の差し替え", () => {
  it("待っている問いも差し替わる。ほかのノートの問いと、表示中の入力は変わらない", async () => {
    const root = show(SaveDialogs);
    const path = saveDialogs.askPath({ title: "別名で保存", message: "保存先", initial: "x.md" });
    const one = saveDialogs.askMissing({ docId: "1", path: "a.md", movedTo: "b.md", withinLeave: true });
    const two = saveDialogs.askMissing({ docId: "2", path: "c.md", movedTo: "d.md", withinLeave: false });
    flushSync();
    await Promise.resolve();
    const input = root.querySelector<HTMLInputElement>("dialog input");
    if (!input) throw new Error("入力欄がありません");
    input.value = "入力の途中";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange(2, 2);
    flushSync();
    saveDialogs.updateMissing("1", "e.md");
    flushSync();
    await Promise.resolve();
    expect(root.querySelector("dialog input")).toBe(input);
    expect(input.value).toBe("入力の途中");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 2]);
    saveDialogs.answer(null);
    expect(await path).toBeNull();
    flushSync();
    expect(root.textContent).toContain("「e.md」へ名前変更・移動");
    expect(button(root, "破棄")).toBeTruthy();
    button(root, "元の場所に作り直す").click();
    expect(await one).toBe("recreate");
    flushSync();
    expect(root.textContent).toContain("「d.md」へ名前変更・移動");
    saveDialogs.answer(null);
    expect(await two).toBe("later");
  });
});

describe("ダイアログの表示", () => {
  it("競合では両方の内容を並べ、4 つの選択肢を出す", async () => {
    const root = show(SaveDialogs);
    const answer = saveDialogs.askConflict({ docId: "d", path: "a.md", mine: "自分の本文", disk: "外部の本文" });
    flushSync();
    const dialog = root.querySelector("dialog.save-dialog[open]");
    expect(dialog?.textContent).toContain("自分の本文");
    expect(dialog?.textContent).toContain("外部の本文");
    for (const label of ["後で決める", "自分の内容を別名で保存…", "外部の内容を読み込む"]) expect(button(root, label)).toBeTruthy();
    button(root, "自分の内容で上書き").click();
    expect(await answer).toBe("overwrite");
    flushSync();
    expect(root.querySelector("dialog.save-dialog[open]")).toBeNull();
  });

  it("消失では作り直す・別の場所・破棄を出す", async () => {
    const root = show(SaveDialogs);
    const answer = saveDialogs.askMissing({ docId: "d", path: "a.md", movedTo: "b/a.md", withinLeave: false });
    flushSync();
    expect(root.textContent).toContain("「b/a.md」へ名前変更・移動");
    expect(button(root, "元の場所に作り直す")).toBeTruthy();
    expect(button(root, "別の場所に保存…")).toBeTruthy();
    button(root, "破棄してタブを閉じる").click();
    expect(await answer).toBe("discard");
  });

  it("保存先を入力して保存する", async () => {
    const root = show(SaveDialogs);
    const answer = saveDialogs.askPath({ title: "別名で保存", message: "保存先", initial: "a (コピー).md" });
    flushSync();
    await Promise.resolve();
    const input = root.querySelector<HTMLInputElement>("dialog input");
    expect(input?.value).toBe("a (コピー).md");
    if (!input) throw new Error("入力欄がありません");
    input.value = "別/b";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync();
    button(root, "保存").click();
    expect(await answer).toBe("別/b");
  });
});

describe("帯", () => {
  it("前面のノートの保存失敗・外部変更を出す", () => {
    const { docId } = tabs.open("a.md");
    if (docId === null) throw new Error("開けません");
    documents.register(docId, {
      path: "a.md",
      text: "",
      bom: false,
      eol: { crlf: 0, lf: 0, loneCr: 0 },
      fingerprint: { modified: "1", size: 0, sha256: "x" },
      readOnly: null,
    });
    const root = show(SaveBanner);
    expect(root.querySelector(".banner")).toBeNull();
    documents.markEdited(docId);
    documents.setExternalChange(docId, true);
    flushSync();
    expect(root.textContent).toContain("外部で変更されました");
    saveNotices.set(docId, "removed");
    flushSync();
    expect(root.textContent).toContain("外部で削除されました");
    const ticket = documents.beginSave(docId);
    if (!ticket) throw new Error("保存を始められません");
    documents.failSave(ticket, "ディスクが一杯");
    flushSync();
    expect(root.textContent).toContain("保存できませんでした");
    expect(root.textContent).toContain("ディスクが一杯");
    expect(button(root, "今すぐ再試行")).toBeTruthy();
  });
});

describe("終了の受け取り", () => {
  function fakeWindow() {
    let handler: ((e: { preventDefault(): void }) => void | Promise<void>) | null = null;
    const win = {
      destroyed: 0,
      failDestroy: false,
      unlistened: false,
      onCloseRequested(h: (e: { preventDefault(): void }) => void | Promise<void>) {
        handler = h;
        return Promise.resolve(() => {
          win.unlistened = true;
        });
      },
      destroy() {
        if (win.failDestroy) return Promise.reject(new Error("権限がありません"));
        win.destroyed += 1;
        return Promise.resolve();
      },
      async requestClose() {
        const prevented = vi.fn();
        await handler?.({ preventDefault: prevented });
        return prevented.mock.calls.length > 0;
      },
    };
    return win satisfies ClosableWindow;
  }

  it("閉じる要求を止めて保存と確認をし、よければ閉じる。取りやめたら閉じない", async () => {
    const win = fakeWindow();
    const answers = [false, true];
    await installExitHook(win, () => Promise.resolve(answers.shift() ?? false), () => {});
    expect(await win.requestClose()).toBe(true);
    expect(win.destroyed).toBe(0);
    await win.requestClose();
    expect(win.destroyed).toBe(1);
  });

  it("閉じられなくても受け取りを続け、次の閉じる要求でも保存と確認をやり直す", async () => {
    const win = fakeWindow();
    win.failDestroy = true;
    const notes: string[] = [];
    let prepared = 0;
    await installExitHook(
      win,
      () => {
        prepared += 1;
        return Promise.resolve(true);
      },
      (_l, m) => notes.push(m),
    );
    expect(await win.requestClose()).toBe(true);
    expect(win.unlistened).toBe(false);
    expect(notes[0]).toContain("ウィンドウを閉じられませんでした");
    // その後の編集を守るため、2 回目も止めて保存と確認をする
    win.failDestroy = false;
    expect(await win.requestClose()).toBe(true);
    expect(prepared).toBe(2);
    expect(win.destroyed).toBe(1);
  });
});
