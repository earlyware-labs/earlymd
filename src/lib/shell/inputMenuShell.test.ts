// @vitest-environment jsdom
//
// 右クリックのメニュー（CM1。設計書 12.7）を画面全体（Shell）で確かめるテスト。実装計画の CM1 の 8・8a（ファイルツリーの名前の入力）・9。
// App.svelte と同じく、guard（画面全体の取り消しと入力欄の振り分け）とメニューの部品を Shell と一緒に置き、見本の Vault のモックで動かす。
// イベントは実際の伝播の経路で起こす（ファイルツリーの名前の入力は、ツリーの contextmenu の受け手と onInputKey を通る）。
// jsdom には execCommand が無いので差し替える（insertText は選択範囲を置き換えて input イベントを起こす。Chromium と同じ形）。
// アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { openSearchPanel } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { getIpcBackend } from "../ipc/ipc";
import type { MockBackend } from "../ipc/mock/mockBackend";
import { hasCommand, runCommand } from "./commands";
import { openNote } from "./openNote";
import Shell from "./Shell.svelte";
import ContextMenu from "../contextMenu/ContextMenu.svelte";
import { contextMenu, type MenuItemEntry } from "../contextMenu/menuStore.svelte";
import { installContextMenuGuard } from "../contextMenu/guard";
import { isTextInput } from "../contextMenu/inputState";
import { saveDialogs } from "../editor/save/dialogs.svelte";

// jsdom には <dialog> の showModal・close が無いので補う
const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
dialogProto.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open");
  this.dispatchEvent(new Event("close"));
};

let app: ReturnType<typeof mount> | null = null;
let menuApp: ReturnType<typeof mount> | null = null;
let removeGuard: () => void = () => {};
let target: HTMLElement;
const execLog: { command: string; value?: string; target: string }[] = [];
const readText = vi.fn<() => Promise<string>>(() => Promise.resolve(""));

function fakeExec(command: "cut" | "copy" | "insertText", value?: string): boolean {
  const el = document.activeElement;
  const input = isTextInput(el) ? el : null;
  execLog.push({ command, value, target: input?.getAttribute("aria-label") ?? input?.name ?? "" });
  if (!input) return false;
  if (command === "insertText" || command === "cut") {
    input.setRangeText(command === "cut" ? "" : (value ?? ""), input.selectionStart ?? 0, input.selectionEnd ?? 0, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  return true;
}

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

function mock(): MockBackend {
  return getIpcBackend() as MockBackend;
}

function must<T>(v: T | null | undefined, what: string): T {
  if (v === null || v === undefined) throw new Error(`ありません：${what}`);
  return v;
}

function buttonByText(label: string, root: ParentNode = document.body): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith(label));
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

function row(path: string): HTMLElement {
  return must(target.querySelector<HTMLElement>(`.file-tree [role=treeitem][data-path="${path}"]`), `行 ${path}`);
}

function rightClick(el: Element): MouseEvent {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5, button: 2 });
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

function menuItems(): MenuItemEntry[] {
  return (contextMenu.current?.items ?? []).filter((e): e is MenuItemEntry => e.kind === "item");
}

function menuEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".context-menu[role='menu']");
}

/** ファイルツリー自身のメニュー（名前の変更・削除など。ツリーの要素の外に置かれる）が出ているか */
function treeMenu(): HTMLElement | null {
  // CN1 から、ツリーのメニューも共通の部品（ContextMenu.svelte）で出す
  return document.querySelector<HTMLElement>("[role='menu'][aria-label='ファイルツリーのメニュー']");
}

function treeMenuShown(): boolean {
  return treeMenu() !== null;
}

function nameInput(): HTMLInputElement | null {
  return target.querySelector<HTMLInputElement>(".file-tree input");
}

function expectInputMenu(what: string): void {
  expect(contextMenu.current?.label, what).toBe("入力欄のメニュー");
  expect(menuItems().map((i) => i.id), what).toEqual(["cut", "copy", "paste", "selectAll"]);
  expect(treeMenuShown(), what).toBe(false);
}

function pointerdownOutside(el: Element): void {
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  flushSync();
}

beforeAll(async () => {
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  removeGuard = installContextMenuGuard(window, { execCommand: fakeExec, readText: () => readText(), notify: () => {} });
  const menuTarget = document.createElement("div");
  document.body.append(menuTarget);
  menuApp = mount(ContextMenu, { target: menuTarget });
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  await settle();
  buttonByText("ノート保管フォルダを開く…").click();
  await until(() => target.querySelectorAll(".file-tree [role=treeitem]").length > 0, "Vault の一覧");
  await settle();
});

afterAll(() => {
  contextMenu.close("dismiss");
  removeGuard();
  if (menuApp) void unmount(menuApp);
  if (app) void unmount(app);
});

describe("ファイルツリーの名前の入力（作成中）", () => {
  it("右クリック・アプリケーションキー・Shift+F10 で入力欄のメニューが出て、ツリーのメニューは出ない。名前は確定しない", async () => {
    buttonByText("＋ノート").click();
    await settle();
    const input = must(nameInput(), "名前の入力欄");
    expect(input.getAttribute("aria-label")).toBe("新しいノートの名前");
    input.value = "メニュー試験";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const e = rightClick(input);
    expect(e.defaultPrevented).toBe(true);
    expectInputMenu("右クリック");
    await settle();
    expect(menuEl()?.contains(document.activeElement)).toBe(true);
    // メニューへフォーカスが移っても確定しない
    expect(nameInput()).toBe(input);
    expect(mock().exists("メニュー試験.md")).toBe(false);

    // Esc で閉じると入力欄へ戻り、入力が続く
    keydown(must(document.activeElement, "フォーカス"), "Escape");
    await settle();
    expect(contextMenu.isOpen()).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(nameInput()).toBe(input);

    for (const [k, init] of [
      ["ContextMenu", {}],
      ["F10", { shiftKey: true }],
    ] as const) {
      keydown(input, k, init);
      await settle();
      expectInputMenu(k);
      keydown(must(document.activeElement, "フォーカス"), "Escape");
      await settle();
      expect(nameInput(), k).toBe(input);
    }
  });

  it("メニューの実行（すべて選択）の後も入力が続く", async () => {
    const input = must(nameInput(), "名前の入力欄");
    rightClick(input);
    await settle();
    keydown(must(document.activeElement, "フォーカス"), "End");
    keydown(must(document.activeElement, "フォーカス"), "Enter");
    await settle();
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
    expect(nameInput()).toBe(input);
    expect(mock().exists("メニュー試験.md")).toBe(false);
  });

  it("貼り付けを待つ間はメニューが開いたまま（読み取り中）で確定せず、読み終わると入力欄に入り、入力が続く", async () => {
    const input = must(nameInput(), "名前の入力欄");
    input.setSelectionRange(input.value.length, input.value.length);
    rightClick(input);
    await settle();
    let resolve: (t: string) => void = () => {};
    readText.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const done = contextMenu.activate("paste");
    await settle();
    expect(contextMenu.isOpen()).toBe(true);
    expect(menuEl()?.textContent).toContain("読み取り中");
    expect(nameInput()).toBe(input);
    resolve("2");
    await done;
    await settle();
    expect(input.value).toBe("メニュー試験2");
    expect(document.activeElement).toBe(input);
    expect(nameInput()).toBe(input);
    expect(mock().exists("メニュー試験2.md")).toBe(false);
  });

  it("貼り付けを待つ間の Esc：メニューが閉じて入力欄へ戻り、確定せず、読み終わっても入らない", async () => {
    const input = must(nameInput(), "名前の入力欄");
    rightClick(input);
    await settle();
    let resolve: (t: string) => void = () => {};
    readText.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const done = contextMenu.activate("paste");
    await settle();
    keydown(must(document.activeElement, "フォーカス"), "Escape");
    await settle();
    expect(contextMenu.isOpen()).toBe(false);
    expect(document.activeElement).toBe(input);
    resolve("X");
    await done;
    await settle();
    expect(input.value).toBe("メニュー試験2");
    expect(nameInput()).toBe(input);
    expect(mock().exists("メニュー試験2.md")).toBe(false);
  });

  it("貼り付けを待つ間に外をクリック：メニューが閉じて今の規則で確定し、文字列は入らない", async () => {
    const input = must(nameInput(), "名前の入力欄");
    rightClick(input);
    await settle();
    let resolve: (t: string) => void = () => {};
    readText.mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const done = contextMenu.activate("paste");
    await settle();
    const status = must(target.querySelector(".statusbar"), "ステータスバー");
    pointerdownOutside(status);
    (document.activeElement as HTMLElement | null)?.blur();
    await settle();
    await until(() => mock().exists("メニュー試験2.md"), "外のクリックでの確定");
    resolve("X");
    await done;
    await settle();
    expect(mock().exists("メニュー試験2X.md")).toBe(false);
    expect(nameInput()).toBeNull();
  });
});

describe("ファイルツリーの名前の入力（名前変更中）", () => {
  it("右クリック・キーで入力欄のメニュー。開いても確定せず、外のクリックで閉じたら確定する", async () => {
    const r = row("メニュー試験2.md");
    rightClick(r);
    await settle();
    expect(treeMenuShown()).toBe(true);
    buttonByText("名前を変更", must(treeMenu(), "ツリーのメニュー")).click();
    await settle();
    const input = must(nameInput(), "名前の入力欄");
    expect(input.getAttribute("aria-label")).toBe("新しい名前");
    input.value = "改名した";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    for (const open of [() => rightClick(input), () => keydown(input, "ContextMenu"), () => keydown(input, "F10", { shiftKey: true })]) {
      open();
      await settle();
      expectInputMenu("名前変更中");
      keydown(must(document.activeElement, "フォーカス"), "Escape");
      await settle();
      expect(nameInput()).toBe(input);
    }
    expect(mock().exists("メニュー試験2.md")).toBe(true);

    rightClick(input);
    await settle();
    pointerdownOutside(must(target.querySelector(".statusbar"), "ステータスバー"));
    (document.activeElement as HTMLElement | null)?.blur();
    await settle();
    // 名前変更は確認（リンクの更新）を経ることがある
    await until(
      () => mock().exists("改名した.md") || document.querySelector("dialog.link-update[open] [data-choice]") !== null,
      "名前変更の確定",
    );
    const dialog = document.querySelector<HTMLElement>("dialog.link-update[open]");
    if (dialog) buttonByText("リンクも書き換えて名前を変更する", dialog).click();
    await until(() => mock().exists("改名した.md"), "名前変更");
  });
});

describe("ほかの入力欄", () => {
  it("Vault 全体の検索：右クリック・キーで入力欄のメニュー。貼り付けで検索語が入る", async () => {
    runCommand("search.vault");
    await settle();
    const input = must(target.querySelector<HTMLInputElement>(".search-pane input[type=search]"), "検索の入力欄");
    input.focus();
    rightClick(input);
    await settle();
    expectInputMenu("検索");
    readText.mockResolvedValueOnce("会議");
    await contextMenu.activate("paste");
    await settle();
    expect(input.value).toBe("会議");
    for (const open of [() => keydown(input, "ContextMenu"), () => keydown(input, "F10", { shiftKey: true })]) {
      open();
      expectInputMenu("検索のキー");
      contextMenu.close("dismiss");
    }
  });

  it("ノート内の検索・置換のパネル：入力欄は入力欄のメニュー、パネルの入力欄でない所は何も出さない（エディタのメニューも出ない）", async () => {
    await openNote("ようこそ.md");
    await until(() => target.querySelector(".editor-host .cm-content")?.textContent?.includes("ようこそ") ?? false, "ノートの表示");
    const editorDom = must(target.querySelector<HTMLElement>(".editor-host .cm-editor"), "エディタ");
    const view = must(EditorView.findFromDOM(editorDom), "EditorView");
    openSearchPanel(view);
    await settle();
    const field = must(editorDom.querySelector<HTMLInputElement>(".cm-search input[name=search]"), "パネルの検索の欄");
    field.focus();
    expect(rightClick(field).defaultPrevented).toBe(true);
    expectInputMenu("パネルの入力欄");
    keydown(field, "F10", { shiftKey: true });
    expectInputMenu("パネルの入力欄のキー");
    contextMenu.close("dismiss");
    const panel = must(editorDom.querySelector(".cm-search"), "パネル");
    const e = rightClick(panel);
    expect(e.defaultPrevented).toBe(true);
    expect(contextMenu.isOpen()).toBe(false);
    // 本文の右クリックはエディタのメニュー
    rightClick(must(editorDom.querySelector(".cm-content"), "本文"));
    expect(contextMenu.current?.label).toBe("編集のメニュー");
    contextMenu.close("dismiss");
  });

  it("保存先のパスの入力（モーダルのダイアログ）：メニューはダイアログの中。Esc・Enter の後もダイアログと入力欄が残り、cancel が来ない", async () => {
    let answered: string | null | undefined;
    const asked = saveDialogs.askPath({ title: "別名で保存", message: "保存先", initial: "新しい.md" }).then((a) => (answered = a));
    await until(() => document.querySelector("dialog[open] input[type=text]") !== null, "保存先のダイアログ");
    const dialog = must(document.querySelector<HTMLDialogElement>("dialog[open]"), "ダイアログ");
    // Chromium の動き（取り消されていない Esc の keydown でダイアログに cancel が来る）をまねる
    dialog.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
    });
    const input = must(dialog.querySelector<HTMLInputElement>("input[type=text]"), "パスの入力欄");
    input.focus();
    input.setSelectionRange(0, 2);
    rightClick(input);
    await settle();
    expectInputMenu("保存先");
    expect(menuEl()?.parentElement).toBe(dialog);
    keydown(must(document.activeElement, "フォーカス"), "Escape");
    await settle();
    expect(dialog.open).toBe(true);
    expect(answered).toBeUndefined();
    expect(document.activeElement).toBe(input);

    rightClick(input);
    await settle();
    keydown(must(document.activeElement, "フォーカス"), "Enter"); // 最初の有効な項目（切り取り）
    await settle();
    expect(execLog.at(-1)).toMatchObject({ command: "cut" });
    expect(dialog.open).toBe(true);
    expect(answered).toBeUndefined();
    expect(dialog.querySelector("input[type=text]")).toBe(input);

    saveDialogs.answer(null);
    await asked;
    expect(answered).toBeNull();
  });
});

describe("何も出さない場所（9）", () => {
  it("タブの並び・タイトルバー・ステータスバー・ペインの文・ボタン・ファイルツリーの何も無い所でないペインで、取り消してメニューを出さない", async () => {
    const places: [string, string][] = [
      ["タブの並び", ".tabbar"],
      ["タイトルバー", ".titlebar"],
      ["ステータスバー", ".statusbar"],
      ["検索の結果", ".search-pane"],
      ["ボタン", ".titlebar button"],
    ];
    for (const [name, selector] of places) {
      const el = must(target.querySelector(selector), name);
      contextMenu.close("dismiss");
      const e = rightClick(el);
      expect(e.defaultPrevented, name).toBe(true);
      expect(contextMenu.isOpen(), name).toBe(false);
    }
  });
});
