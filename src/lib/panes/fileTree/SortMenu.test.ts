// @vitest-environment jsdom
//
// ファイルツリーの並び順のボタンとメニュー（TS1。設計書 12.5、F-12）の画面のテスト。画面全体（Shell）を見本の Vault のモックで動かし、
// ボタンとメニューのアクセシビリティ（aria・キー操作・フォーカス）、選んだ並び順での行の並び、Vault ごとの状態への保存、
// 日時の変化での並べ直しと、ドラッグ中・名前の入力中の停止を確かめる。アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { getIpcBackend, ipc } from "../../ipc/ipc";
import type { MockBackend } from "../../ipc/mock/mockBackend";
import { hasCommand } from "../../shell/commands";
import { tabDrag } from "../../shell/noteDrag.svelte";
import Shell from "../../shell/Shell.svelte";
import { nextFrame } from "./testing/frame";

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
let target: HTMLElement;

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

function rowNames(): string[] {
  return [...target.querySelectorAll<HTMLElement>(".file-tree [role=treeitem]")].map(
    (r) => `${"  ".repeat(Number(r.getAttribute("aria-level")) - 1)}${r.querySelector(".name")?.textContent ?? ""}`,
  );
}

function row(path: string): HTMLElement {
  const el = target.querySelector<HTMLElement>(`.file-tree [role=treeitem][data-path="${path}"]`);
  if (!el) throw new Error(`行がありません：${path}`);
  return el;
}

function sortButton(): HTMLButtonElement {
  const b = target.querySelector<HTMLButtonElement>(".file-tree .toolbar .sort-button");
  if (!b) throw new Error("並び順のボタンがありません");
  return b;
}

function menu(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".sort-menu[role=menu]");
}

function items(): HTMLButtonElement[] {
  return [...(menu()?.querySelectorAll<HTMLButtonElement>("[role=menuitemradio]") ?? [])];
}

function focusedLabel(): string {
  return (document.activeElement?.textContent ?? "").replace("✓", "").trim();
}

function key(el: Element, k: string, init: KeyboardEventInit = {}): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
  flushSync();
}

/** set_vault_state で保存した並び順（呼ばれた順）。ほかの項目（タブなど）の保存も含む */
function savedOrders(): string[] {
  return mock()
    .calls.filter((c) => c.command === "set_vault_state")
    .map((c) => (c.args as { state: { fileSortOrder: string } }).state.fileSortOrder);
}

async function openByClick(): Promise<void> {
  sortButton().click();
  await settle();
  if (!menu()) throw new Error("メニューが開きません");
}

beforeAll(async () => {
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  await settle();
  const open = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith("ノート保管フォルダを開く…"));
  open?.click();
  await until(() => rowNames().length > 0, "Vault の一覧");
  await settle();
});

afterAll(() => {
  if (app) void unmount(app);
});

describe("並び順のボタンとメニュー", () => {
  it("ツリーの上の欄にボタンがあり、今の並び順を名前に持つ。メニューを開くボタンであることを示す", () => {
    const b = sortButton();
    expect(b.textContent?.trim()).toBe("並び順");
    expect(b.getAttribute("aria-label")).toBe("並び順：ファイル名（A→Z）");
    expect(b.getAttribute("title")).toBe("並び順：ファイル名（A→Z）");
    expect(b.getAttribute("aria-haspopup")).toBe("menu");
    expect(b.getAttribute("aria-expanded")).toBe("false");
    // 既定の並び（TS1 の前と同じ）
    expect(rowNames()).toEqual(["attachments", "仕事", "個人", "ようこそ"]);
  });

  it("クリックで開き、6 つの項目（menuitemradio）を出して、今の並び順に印を付けてフォーカスする", async () => {
    await openByClick();
    expect(sortButton().getAttribute("aria-expanded")).toBe("true");
    expect(menu()?.getAttribute("aria-label")).toBe("並び順");
    expect(items().map((i) => i.textContent?.replace("✓", "").trim())).toEqual([
      "ファイル名（A→Z）",
      "ファイル名（Z→A）",
      "更新日時（新しい順）",
      "更新日時（古い順）",
      "作成日時（新しい順）",
      "作成日時（古い順）",
    ]);
    expect(items().map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false", "false", "false"]);
    expect(items()[0].querySelector(".check")?.textContent).toBe("✓");
    expect(document.activeElement).toBe(items()[0]);
  });

  it("↑・↓ で移動し、端で反対側へ回る。Home・End で最初・最後", () => {
    const m = menu();
    if (!m) throw new Error("メニューがありません");
    key(m, "ArrowDown");
    expect(focusedLabel()).toBe("ファイル名（Z→A）");
    key(m, "End");
    expect(focusedLabel()).toBe("作成日時（古い順）");
    key(m, "ArrowDown");
    expect(focusedLabel()).toBe("ファイル名（A→Z）");
    key(m, "ArrowUp");
    expect(focusedLabel()).toBe("作成日時（古い順）");
    key(m, "Home");
    expect(focusedLabel()).toBe("ファイル名（A→Z）");
  });

  it("Esc で閉じ、ボタンにフォーカスを戻す", () => {
    const m = menu();
    if (!m) throw new Error("メニューがありません");
    key(m, "Escape");
    expect(menu()).toBeNull();
    expect(sortButton().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(sortButton());
  });

  it("ボタンの ↓ でも開く。Tab で閉じる（フォーカスはボタンに戻してから既定の動きで次へ進む）", async () => {
    key(sortButton(), "ArrowDown");
    await settle();
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(items()[0]);
    key(items()[0], "Tab");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(sortButton());
  });

  it("外のクリックで閉じ、クリックした先のフォーカスを奪わない", async () => {
    await openByClick();
    const r = row("ようこそ.md");
    r.focus();
    r.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    flushSync();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(r);
  });

  it("項目を選ぶ（Enter・Space・クリック）と閉じてボタンにフォーカスを戻し、その並び順で並べて Vault ごとの状態に保存する", async () => {
    await openByClick();
    const before = savedOrders().length;
    const item = items().find((i) => i.dataset.order === "nameDesc");
    item?.click();
    await settle();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(sortButton());
    expect(sortButton().getAttribute("aria-label")).toBe("並び順：ファイル名（Z→A）");
    expect(rowNames()).toEqual(["個人", "仕事", "attachments", "ようこそ"]);
    expect(savedOrders().slice(before)).toContain("nameDesc");
    expect((await ipc.getVaultState()).fileSortOrder).toBe("nameDesc");
  });

  it("今と同じ並び順を選んでも何も変わらない（保存しないことは treeState.sort.test.ts で確かめる）", async () => {
    await openByClick();
    items().find((i) => i.dataset.order === "nameDesc")?.click();
    await settle();
    expect(menu()).toBeNull();
    expect(rowNames()).toEqual(["個人", "仕事", "attachments", "ようこそ"]);
  });
});

describe("日時の並びと並べ直し", () => {
  async function choose(order: string): Promise<void> {
    await openByClick();
    items().find((i) => i.dataset.order === order)?.click();
    await settle();
  }

  it("更新日時（新しい順）：フォルダは先で名前の昇順、ファイルは更新日時の新しい順", async () => {
    row("仕事").click(); // 開く
    await settle();
    mock().setTimes("仕事/資料.md", { modified: 100 });
    mock().setTimes("仕事/会議メモ.md", { modified: 50 });
    await choose("modifiedDesc");
    // setTimes は知らせないので、まだ古い日時（会議メモ 3・資料 4）のまま
    expect(rowNames()).toEqual(["attachments", "仕事", "  資料", "  会議メモ", "個人", "ようこそ"]);
  });

  it("外部の変更（vault-changed の modified）で日時が変わるとすぐ並び直る", async () => {
    mock().externalWrite("仕事/会議メモ.md", "# 会議メモ\n書き換え\n");
    // 外部の変更（vault-changed）は、ツリーが次のフレームにまとめて当てはめる（PF1）。当てはめのフレームの後まで待つ（TF2）
    await nextFrame();
    expect(rowNames()).toEqual(["attachments", "仕事", "  会議メモ", "  資料", "個人", "ようこそ"]);
  });

  it("ツリーの行のドラッグ中は日時の変化で並びが変わらず、ドラッグが終わると並び直る", async () => {
    row("ようこそ.md").dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
    flushSync();
    mock().externalWrite("仕事/資料.md", "# 資料\n書き換え\n");
    // 止めている間に当てはめた後で確かめる（当てはめる前に確かめると、止めなくても通る。TF2）
    await nextFrame();
    expect(rowNames()).toEqual(["attachments", "仕事", "  会議メモ", "  資料", "個人", "ようこそ"]);
    row("ようこそ.md").dispatchEvent(new Event("dragend", { bubbles: true, cancelable: true }));
    await settle();
    expect(rowNames()).toEqual(["attachments", "仕事", "  資料", "  会議メモ", "個人", "ようこそ"]);
  });

  it("タブのドラッグ中も止める", async () => {
    tabDrag.set("ts1-dragging-tab"); // ドラッグ中のタブ（実在しなくてよい。止めるかどうかだけを見る）
    await settle();
    mock().externalWrite("仕事/会議メモ.md", "# 会議メモ\nもう一度\n");
    await nextFrame(); // 止めている間に当てはめた後で確かめる（TF2）
    expect(rowNames()).toEqual(["attachments", "仕事", "  資料", "  会議メモ", "個人", "ようこそ"]);
    tabDrag.set(null);
    await settle();
    expect(rowNames()).toEqual(["attachments", "仕事", "  会議メモ", "  資料", "個人", "ようこそ"]);
  });

  it("名前の入力中（F2）は止め、入力を終えると並び直る", async () => {
    key(row("ようこそ.md"), "F2");
    await settle();
    const input = target.querySelector<HTMLInputElement>(".file-tree input");
    if (!input) throw new Error("入力欄がありません");
    mock().externalWrite("仕事/資料.md", "# 資料\nさらに\n");
    await nextFrame(); // 止めている間に当てはめた後で確かめる（TF2）
    expect(rowNames().filter((n) => n.startsWith("  "))).toEqual(["  会議メモ", "  資料"]);
    key(input, "Escape");
    await settle();
    expect(rowNames()).toEqual(["attachments", "仕事", "  資料", "  会議メモ", "個人", "ようこそ"]);
  });

  it("作成日時（古い順）：名前変更・移動しても作成日時は変わらない", async () => {
    await choose("createdAsc");
    expect(rowNames()).toEqual(["attachments", "仕事", "  会議メモ", "  資料", "個人", "ようこそ"]);
    expect((await ipc.getVaultState()).fileSortOrder).toBe("createdAsc");
  });
});
