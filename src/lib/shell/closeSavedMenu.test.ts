// @vitest-environment jsdom
//
// 保存済みのタブをまとめて閉じる（U-06。設計書 12.4。TC1）の画面のテスト：タイトルバーのメニュー・タブの右クリックのメニュー・
// フォーカス・Vault ごとの状態への反映・Vault の切り替え中の扱い。見本の Vault のモック（npm run dev と同じ）で動かす。
// 対象の選び方と前面のタブの決め方の細かい場合は closeSaved.test.ts で確かめる。
// アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
// CN1 から、タブの右クリックのメニューは共通の部品（ContextMenu.svelte。App.svelte が置く）で出すので、ここでも置く。
// 項目は「ファイル名のコピー」・区切り線・「保存済みのタブをすべて閉じる」（設計書 12.8.2）。
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { getEditor } from "../editor/controller";
import { getIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import type { VaultPath } from "../ipc/generated/contract";
import { documents } from "../stores/documents.svelte";
import { tabs, type DocId } from "../stores/tabs.svelte";
import { hasCommand, runCommand } from "./commands";
import { sharedShellContext } from "./context";
import { openNote } from "./openNote";
import { vaultSwitching } from "./switching.svelte";
import { closeTabNow } from "./tabActions";
import Shell from "./Shell.svelte";
import ContextMenu from "../contextMenu/ContextMenu.svelte";

// jsdom には <dialog> の showModal・close が無いので補う
const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
dialogProto.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open");
  this.dispatchEvent(new Event("close"));
};

const MENU_LABEL = "保存済みのタブをすべて閉じる";
const HOLD = 4242;

let app: ReturnType<typeof mount> | null = null;
let menuApp: ReturnType<typeof mount> | null = null;
let target: HTMLElement;
const held: DocId[] = [];

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
}

async function until(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`待ちきれません：${what}`);
    await new Promise((r) => setTimeout(r, 5));
    flushSync();
  }
}

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

function $(selector: string): HTMLElement | null {
  return target.querySelector<HTMLElement>(selector);
}

function text(): string {
  return document.body.textContent ?? "";
}

function buttonByText(label: string, root: ParentNode = document.body): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith(label));
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

function editorText(): string | null {
  const content = $(".editor-host .cm-content");
  return content ? [...content.querySelectorAll(".cm-line")].map((l) => l.textContent ?? "").join("\n") : null;
}

function tabTitles(): string[] {
  return [...target.querySelectorAll(".tabbar .tab .title")].map((t) => t.textContent ?? "");
}

function tabEl(title: string): HTMLElement {
  const el = [...target.querySelectorAll<HTMLElement>(".tabbar .tab")].find((t) => t.querySelector(".title")?.textContent === title);
  if (!el) throw new Error(`タブがありません：${title}`);
  return el;
}

/** タイトルバーのメニューの項目（メニューを開いていなければ開く） */
function titleMenuItem(): HTMLButtonElement {
  if ($(".menu") === null) {
    buttonByText("≡").click();
    flushSync();
  }
  return buttonByText(MENU_LABEL, must($(".menu")));
}

function tabMenu(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[role=menu][aria-label='タブのメニュー']");
}

/** 「保存済みのタブをすべて閉じる」の項目 */
function tabMenuItem(): HTMLButtonElement {
  return must(tabMenu()?.querySelector<HTMLButtonElement>("button[data-item-id='tab.closeSaved']"));
}

/** 「ファイル名のコピー」の項目（CN1。開いたときにフォーカスが移る最初の有効な項目） */
function copyItem(): HTMLButtonElement {
  return must(tabMenu()?.querySelector<HTMLButtonElement>("button[data-item-id='tab.copyName']"));
}

function rightClick(el: HTMLElement): MouseEvent {
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }));
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 40 });
  el.dispatchEvent(e);
  flushSync();
  return e;
}

function keydown(el: Element, key: string, mods: { shift?: boolean } = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, shiftKey: mods.shift ?? false, bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  flushSync();
  return e;
}

/** 付け替えの途中にして、閉じる対象から外す（自動保存の時機に左右されない「閉じない」状態） */
function keep(path: string): void {
  const id = must(tabs.findByPath(path)).docId;
  documents.hold(id, HOLD);
  held.push(id);
}

function releaseAll(): void {
  for (const id of held.splice(0)) if (documents.get(id)) documents.release(id, HOLD);
}

/** 開いているタブをすべて閉じてから、paths を順に開く（最後のものが前面） */
async function reopen(paths: readonly string[]): Promise<void> {
  releaseAll();
  for (const t of [...tabs.tabs]) closeTabNow(sharedShellContext(), t.docId);
  for (const p of paths) await openNote(p);
  await settle();
}

beforeAll(async () => {
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  const menuTarget = document.createElement("div");
  document.body.append(menuTarget);
  menuApp = mount(ContextMenu, { target: menuTarget });
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  await settle();
});

afterAll(() => {
  releaseAll();
  if (menuApp) void unmount(menuApp);
  if (app) void unmount(app);
});

describe("保存済みのタブをまとめて閉じる（U-06。設計書 12.4）", () => {
  it("Vault を開いていないときは、タイトルバーのメニューの項目が無効", async () => {
    const item = titleMenuItem();
    expect(item.disabled).toBe(true);
    // 「タブを閉じる」の下にある
    const labels = [...must($(".menu")).querySelectorAll("button")].map((b) => b.querySelector("span")?.textContent);
    expect(labels.indexOf(MENU_LABEL)).toBe(labels.indexOf("タブを閉じる") + 1);
    buttonByText("≡").click();
    flushSync();
    expect($(".menu")).toBeNull();
    buttonByText("ノート保管フォルダを開く…").click();
    await settle();
    expect($(".vault-name")?.textContent).toBe("Notes");
  });

  it("タイトルバーのメニュー：対象が無ければ無効、開いている間に状態が変わると追従し、選ぶと保存済み・読み取り専用のタブだけを閉じて Vault ごとの状態にも書く", async () => {
    const all = ["ようこそ.md", "仕事/会議メモ.md", "仕事/資料.md", "個人/古い形式.md"];
    await reopen(all);
    expect(tabTitles()).toEqual(["ようこそ", "会議メモ", "資料", "古い形式"]);
    expect(text()).toContain("読み取り専用");
    for (const p of all) keep(p);
    flushSync();
    expect(titleMenuItem().disabled).toBe(true);
    // メニューを開いたまま、資料と読み取り専用の古い形式を対象にする
    releaseAll();
    keep("ようこそ.md");
    keep("仕事/会議メモ.md");
    flushSync();
    expect(titleMenuItem().disabled).toBe(false);
    tabs.activate(must(tabs.findByPath("仕事/資料.md")).docId);
    await settle();
    titleMenuItem().click();
    await settle();
    expect($(".menu")).toBeNull();
    expect(tabTitles()).toEqual(["ようこそ", "会議メモ"]);
    // 前面の資料を閉じた：右に残ったタブは無いので、左の最も近い会議メモ
    expect(tabs.activeTab?.path).toBe("仕事/会議メモ.md");
    expect(editorText()).toContain("# 会議メモ");
    expect(document.querySelector("dialog[open]")).toBeNull();
    // タブが変わったら少し待って Vault ごとの状態に書く
    await new Promise((r) => setTimeout(r, 600));
    await settle();
    const mock = getIpcBackend() as MockBackend;
    const state = await mock.invoke("get_vault_state", null);
    expect(state.openTabs).toEqual(["ようこそ.md", "仕事/会議メモ.md"]);
    expect(state.activeTab).toBe("仕事/会議メモ.md");
    releaseAll();
  });

  it("右クリックのメニュー：前面を変えずに開き、最初の項目（ファイル名のコピー）にフォーカスする。Esc で閉じて呼び出し元のタブへ戻る", async () => {
    await reopen(["ようこそ.md", "仕事/会議メモ.md"]);
    keep("仕事/会議メモ.md");
    const active = tabs.activeDocId;
    const e = rightClick(tabEl("ようこそ"));
    expect(e.defaultPrevented).toBe(true);
    expect(tabMenu()?.getAttribute("role")).toBe("menu");
    expect(tabs.activeDocId).toBe(active);
    // 項目：ファイル名のコピー、区切り線、保存済みのタブをすべて閉じる（CN1。設計書 12.8.2）
    expect([...must(tabMenu()).children].map((c) => c.getAttribute("role") === "separator" ? "─" : c.textContent?.trim())).toEqual([
      "ファイル名のコピー",
      "─",
      MENU_LABEL,
    ]);
    expect(tabMenuItem().disabled).toBe(false);
    await settle();
    expect(document.activeElement).toBe(copyItem());
    keydown(tabMenuItem(), "Escape");
    await settle();
    expect(tabMenu()).toBeNull();
    expect(document.activeElement).toBe(tabEl("ようこそ"));
    expect(tabTitles()).toEqual(["ようこそ", "会議メモ"]);
    releaseAll();
  });

  it("右クリックのメニュー：アプリケーションキー・Shift+F10 で開く。対象が無ければ項目は無効（フォーカスはいつも有効なファイル名のコピー）で、対象ができれば有効になる", async () => {
    await reopen(["ようこそ.md", "仕事/会議メモ.md"]);
    keep("ようこそ.md");
    keep("仕事/会議メモ.md");
    keydown(tabEl("会議メモ"), "ContextMenu");
    await settle();
    expect(tabMenu()).not.toBeNull();
    expect(tabMenuItem().disabled).toBe(true);
    expect(document.activeElement).toBe(copyItem());
    keydown(must(tabMenu()), "Escape");
    await settle();
    expect(tabMenu()).toBeNull();
    expect(document.activeElement).toBe(tabEl("会議メモ"));
    keydown(tabEl("会議メモ"), "F10", { shift: true });
    await settle();
    expect(tabMenu()).not.toBeNull();
    releaseAll();
    keep("ようこそ.md");
    flushSync();
    expect(tabMenuItem().disabled).toBe(false);
    keydown(must(tabMenu()), "Escape");
    await settle();
    releaseAll();
  });

  it("メニューを開いている間に IME の変換が（本文を変えずに）終わると、2 つのメニューの項目が有効になる", async () => {
    await reopen(["ようこそ.md"]);
    const id = must(tabs.findByPath("ようこそ.md")).docId;
    const content = must($(".editor-host .cm-content"));
    const compose = async (type: "compositionstart" | "compositionend") => {
      content.dispatchEvent(new Event(type, { bubbles: true }));
      await until(() => getEditor().isComposing(id) === (type === "compositionstart"), `変換の${type === "compositionstart" ? "開始" : "終了"}`);
      await settle();
    };
    const versionBefore = documents.get(id)?.editVersion;

    // 右クリックのメニュー
    await compose("compositionstart");
    rightClick(tabEl("ようこそ"));
    await settle();
    expect(tabMenuItem().disabled).toBe(true);
    await compose("compositionend");
    expect(tabMenuItem().disabled).toBe(false);
    keydown(must(tabMenu()), "Escape");
    await settle();

    // タイトルバーのメニュー
    await compose("compositionstart");
    expect(titleMenuItem().disabled).toBe(true);
    await compose("compositionend");
    expect(titleMenuItem().disabled).toBe(false);
    buttonByText("≡").click();
    flushSync();
    // 本文・版番号は変わっていない（保存の状態からは変換の終わりが分からない場合）
    expect(documents.get(id)?.editVersion).toBe(versionBefore);
    expect(tabTitles()).toEqual(["ようこそ"]);
  });

  it("右クリックのメニュー：外を押したら閉じ、押した先のフォーカスを奪わない。タブの無い所では開かない", async () => {
    await reopen(["ようこそ.md"]);
    rightClick(tabEl("ようこそ"));
    await settle();
    expect(tabMenu()).not.toBeNull();
    const outside = buttonByText("≡");
    outside.focus();
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle();
    expect(tabMenu()).toBeNull();
    expect(document.activeElement).toBe(outside);
    rightClick(must($(".tabbar")));
    expect(tabMenu()).toBeNull();
  });

  it("右クリックのメニューで選ぶ：呼び出し元が残ればそのタブへ、閉じたら新しい前面のエディタへフォーカスを移す", async () => {
    await reopen(["ようこそ.md", "仕事/会議メモ.md", "仕事/資料.md"]);
    keep("仕事/会議メモ.md");
    rightClick(tabEl("会議メモ"));
    await settle();
    tabMenuItem().click();
    await settle();
    expect(tabMenu()).toBeNull();
    expect(tabTitles()).toEqual(["会議メモ"]);
    expect(document.activeElement).toBe(tabEl("会議メモ"));

    await reopen(["ようこそ.md", "仕事/会議メモ.md"]);
    keep("仕事/会議メモ.md");
    tabs.activate(must(tabs.findByPath("ようこそ.md")).docId);
    await settle();
    const focus = vi.spyOn(getEditor(), "focus");
    try {
      rightClick(tabEl("ようこそ"));
      await settle();
      tabMenuItem().click();
      await settle();
      expect(tabTitles()).toEqual(["会議メモ"]);
      expect(tabs.activeTab?.path).toBe("仕事/会議メモ.md");
      expect(editorText()).toContain("# 会議メモ");
      expect(focus).toHaveBeenCalled();
    } finally {
      focus.mockRestore();
    }
    releaseAll();
  });

  it("前面のタブを読み込み中でも実行でき、読み込み中のタブは残す。閉じた後の前面が読み込み中ならそのタブへフォーカスする", async () => {
    await reopen(["ようこそ.md"]);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const mock = getIpcBackend() as MockBackend;
    const slow = {
      ...sharedShellContext(),
      readNote: async (path: VaultPath) => {
        await gate;
        return mock.invoke("read_note", { path });
      },
    };
    const pending = openNote("仕事/資料.md", undefined, slow);
    await settle();
    expect($(".editor-area .loading")?.textContent).toBe("読み込み中…");
    rightClick(tabEl("ようこそ"));
    await settle();
    expect(tabMenuItem().disabled).toBe(false);
    tabMenuItem().click();
    await settle();
    expect(tabTitles()).toEqual(["資料"]);
    expect(text()).not.toContain("ノートを読み込み中です");
    expect(document.activeElement).toBe(tabEl("資料"));
    release();
    await pending;
    await settle();
    expect(editorText()).toContain("# 資料");
  });

  it("すべて閉じたらタブが無いときの画面にする", async () => {
    await reopen(["ようこそ.md", "仕事/資料.md"]);
    titleMenuItem().click();
    await settle();
    expect(tabTitles()).toEqual([]);
    expect($(".editor-area .empty")?.textContent).toContain("ノートが開かれていません。");
    // タブが無ければ無効
    expect(titleMenuItem().disabled).toBe(true);
    buttonByText("≡").click();
    flushSync();
  });

  it("Vault の切り替え中は実行せず、タブを変えない", async () => {
    await reopen(["ようこそ.md"]);
    vaultSwitching.set(true);
    try {
      await runCommand("tab.closeSaved");
      await settle();
      expect(tabTitles()).toEqual(["ようこそ"]);
      expect(text()).toContain("ノート保管フォルダを切り替えています");
    } finally {
      vaultSwitching.set(false);
    }
  });
});
