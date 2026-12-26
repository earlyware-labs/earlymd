// @vitest-environment jsdom
//
// ファイル名のコピー（U-08。設計書 12.8。CN1）の画面のテスト：タブとファイルツリーの右クリックのメニュー（共通の部品で出す）の
// 項目・並び・コピーする文字列・書き込みの呼び方・フォーカス・キーボード・状態ごとの扱い・Vault の切り替え。
// 見本の Vault のモック（npm run dev と同じ）で動かす。navigator.clipboard.writeText は差し替える。
// 実装計画の CN1 の 2〜5。アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { getIpcBackend } from "../ipc/ipc";
import type { MockBackend } from "../ipc/mock/mockBackend";
import type { VaultPath } from "../ipc/generated/contract";
import { displayStatus, documents } from "../stores/documents.svelte";
import { tabs, type DocId } from "../stores/tabs.svelte";
import { hasCommand, runCommand } from "./commands";
import { vaultSwitching } from "./switching.svelte";
import { layout } from "./layout.svelte";
import { sharedShellContext } from "./context";
import { openNote } from "./openNote";
import { closeTabNow } from "./tabActions";
import { openVaultAt } from "./workspace.svelte";
import { relocateEntry } from "../panes/fileTree/fileOps";
import { contextMenu, type MenuItemEntry } from "../contextMenu/menuStore.svelte";
import { fileTree } from "../panes/fileTree/treeState.svelte";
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

const HOLD = 5151;
const VAULT_ROOT = "C:\\Users\\me\\Notes";

let app: ReturnType<typeof mount> | null = null;
let menuApp: ReturnType<typeof mount> | null = null;
let target: HTMLElement;

/** 書き込みの記録：書いた文字列と、呼ばれた時点でメニューが開いていて、フォーカスがメニューの項目にあったか */
interface WriteRecord {
  readonly text: string;
  readonly menuOpen: boolean;
  readonly focusedItem: string | undefined;
}
let writes: WriteRecord[] = [];
let writeResult: () => Promise<void> = () => Promise.resolve();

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

function must<T>(v: T | null | undefined, what = "値"): T {
  if (v === null || v === undefined) throw new Error(`${what}がありません`);
  return v;
}

function mock(): MockBackend {
  return getIpcBackend() as MockBackend;
}

function buttonByText(label: string, root: ParentNode = document.body): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith(label));
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

function tabEl(title: string): HTMLElement {
  const el = [...target.querySelectorAll<HTMLElement>(".tabbar .tab")].find((t) => t.querySelector(".title")?.textContent === title);
  if (!el) throw new Error(`タブがありません：${title}`);
  return el;
}

function row(path: string): HTMLElement {
  const el = target.querySelector<HTMLElement>(`.file-tree [role=treeitem][data-path="${path}"]`);
  if (!el) throw new Error(`行がありません：${path}`);
  return el;
}

function treeEl(): HTMLElement {
  return must(target.querySelector<HTMLElement>(".file-tree [role=tree]"), "ツリー");
}

function menuEl(label: "タブのメニュー" | "ファイルツリーのメニュー"): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[role=menu][aria-label='${label}']`);
}

/** メニューの並び（区切り線は ─） */
function entries(menu: HTMLElement): string[] {
  return [...menu.children].map((c) => (c.getAttribute("role") === "separator" ? "─" : (c.textContent?.trim() ?? "")));
}

function item(menu: HTMLElement, id: string): HTMLButtonElement {
  return must(menu.querySelector<HTMLButtonElement>(`button[data-item-id='${id}']`), `項目 ${id}`);
}

function rightClick(el: HTMLElement): MouseEvent {
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }));
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 30, clientY: 40 });
  el.dispatchEvent(e);
  flushSync();
  return e;
}

function keydown(el: Element, key: string, mods: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...mods });
  el.dispatchEvent(e);
  flushSync();
  return e;
}

function notificationsText(): string {
  return target.querySelector(".notifications")?.textContent ?? document.body.textContent ?? "";
}

/** 開いているタブをすべて閉じてから、paths を順に開く（最後のものが前面） */
async function reopen(paths: readonly string[]): Promise<void> {
  for (const t of [...tabs.tabs]) {
    if (documents.get(t.docId)?.heldBy === HOLD) documents.release(t.docId, HOLD);
    closeTabNow(sharedShellContext(), t.docId);
  }
  for (const p of paths) await openNote(p);
  await settle();
}

/** 名前を変える（リンクを書き換えない） */
async function rename(from: VaultPath, to: VaultPath): Promise<void> {
  const renaming = relocateEntry(from, to, "rename");
  await settle();
  buttonByText("リンクを書き換えずに名前を変更する", must(document.querySelector("dialog[open]"), "確認のダイアログ")).click();
  await renaming;
  await settle();
}

function docIdOf(path: string): DocId {
  return must(tabs.findByPath(path), `タブ ${path}`).docId;
}

beforeAll(async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        const active = document.activeElement as HTMLElement | null;
        writes.push({
          text,
          menuOpen: contextMenu.current !== null,
          focusedItem: active?.closest("[role=menu]") ? active.dataset.itemId : undefined,
        });
        return writeResult();
      },
    },
  });
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  const menuTarget = document.createElement("div");
  document.body.append(menuTarget);
  menuApp = mount(ContextMenu, { target: menuTarget });
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  buttonByText("ノート保管フォルダを開く…").click();
  await until(() => target.querySelectorAll(".file-tree [role=treeitem]").length > 0, "Vault の一覧");
  await settle();
});

afterAll(() => {
  if (menuApp) void unmount(menuApp);
  if (app) void unmount(app);
  Reflect.deleteProperty(navigator, "clipboard");
});

beforeEach(() => {
  writes = [];
  writeResult = () => Promise.resolve();
});

describe("タブのメニューの「ファイル名のコピー」（設計書 12.8）", () => {
  it("押したタブ（前面でなくても）の名前を書く。メニューが開いてフォーカスが項目にある間に書き始め、すぐ閉じてタブへ戻る。成功は知らせない", async () => {
    await reopen(["ようこそ.md", "仕事/会議メモ.md"]);
    const active = tabs.activeDocId;
    rightClick(tabEl("ようこそ"));
    await settle();
    const menu = must(menuEl("タブのメニュー"));
    expect(entries(menu)).toEqual(["ファイル名のコピー", "─", "保存済みのタブをすべて閉じる"]);
    expect(document.activeElement).toBe(item(menu, "tab.copyName"));
    // 書き込みが終わらないままでも、メニューは閉じてフォーカスが戻る
    let finish: () => void = () => {};
    writeResult = () => new Promise<void>((r) => (finish = r));
    keydown(item(menu, "tab.copyName"), "Enter");
    expect(writes).toEqual([{ text: "ようこそ", menuOpen: true, focusedItem: "tab.copyName" }]);
    expect(menuEl("タブのメニュー")).toBeNull();
    expect(document.body.textContent).not.toContain("読み取り中");
    expect(document.activeElement).toBe(tabEl("ようこそ"));
    expect(tabs.activeDocId).toBe(active);
    finish();
    await settle();
    expect(notificationsText()).not.toContain("コピー");
  });

  it("マウスで選んでも同じ", async () => {
    await reopen(["仕事/会議メモ.md"]);
    rightClick(tabEl("会議メモ"));
    await settle();
    item(must(menuEl("タブのメニュー")), "tab.copyName").click();
    await settle();
    expect(writes.map((w) => [w.text, w.menuOpen, w.focusedItem])).toEqual([["会議メモ", true, "tab.copyName"]]);
    expect(document.activeElement).toBe(tabEl("会議メモ"));
  });

  it("読み込み中・読み取り専用・付け替えの途中・未保存のタブでも有効で、名前を書く", async () => {
    await reopen(["ようこそ.md", "個人/古い形式.md"]);
    // 読み取り専用（単独の CR）
    expect(document.body.textContent).toContain("読み取り専用");
    rightClick(tabEl("古い形式"));
    await settle();
    expect(item(must(menuEl("タブのメニュー")), "tab.copyName").disabled).toBe(false);
    keydown(must(document.activeElement), "Enter");
    // 付け替えの途中
    documents.hold(docIdOf("ようこそ.md"), HOLD);
    rightClick(tabEl("ようこそ"));
    await settle();
    keydown(item(must(menuEl("タブのメニュー")), "tab.copyName"), "Enter");
    documents.release(docIdOf("ようこそ.md"), HOLD);
    // 読み込み中
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = {
      ...sharedShellContext(),
      readNote: async (path: VaultPath) => {
        await gate;
        return mock().invoke("read_note", { path });
      },
    };
    const pending = openNote("仕事/資料.md", undefined, slow);
    await settle();
    expect(documents.get(docIdOf("仕事/資料.md"))).toBeFalsy();
    rightClick(tabEl("資料"));
    await settle();
    keydown(item(must(menuEl("タブのメニュー")), "tab.copyName"), "Enter");
    release();
    await pending;
    await settle();
    expect(writes.map((w) => w.text)).toEqual(["古い形式", "ようこそ", "資料"]);
  });

  it("未保存・保存中・保存の失敗・競合・削除されたタブでも有効で、押したタブの名前を書き、前面は変わらない（実装計画の CN1 の 2）", async () => {
    await reopen(["仕事/資料.md", "ようこそ.md"]);
    const id = docIdOf("仕事/資料.md");
    const front = tabs.activeDocId;
    const steps: [string, () => void][] = [
      ["dirty", () => void documents.markEdited(id)],
      ["saving", () => void must(documents.beginSave(id), "保存の受付票")],
      ["failed", () => void documents.failSave(must(documents.get(id)?.saving, "保存中の受付票"), "書けませんでした")],
      ["conflict", () => void documents.markBlocked(must(documents.beginSave(id), "受付票"), "conflict")],
      ["missing", () => void documents.markBlocked(must(documents.beginSave(id), "受付票"), "missing")],
    ];
    for (const [status, enter] of steps) {
      enter();
      await settle();
      expect(displayStatus(must(documents.get(id)))).toBe(status);
      rightClick(tabEl("資料"));
      await settle();
      const copy = item(must(menuEl("タブのメニュー")), "tab.copyName");
      expect(copy.disabled).toBe(false);
      copy.focus();
      keydown(copy, "Enter");
      await settle();
      expect(writes.at(-1)?.text).toBe("資料");
      expect(tabs.activeDocId).toBe(front);
    }
    expect(writes).toHaveLength(steps.length);
    // タブを閉じて状態を捨てる（本文は変えていないのでファイルは変わらない。ほかのテストに残さない）
    await reopen(["ようこそ.md"]);
  });

  it("開いている間に名前変更されたら新しい名前、閉じられたら何も書かない（知らせもしない）", async () => {
    await reopen(["仕事/資料.md", "ようこそ.md"]);
    rightClick(tabEl("資料"));
    await settle();
    const menu = must(menuEl("タブのメニュー"));
    const copy = item(menu, "tab.copyName");
    // メニューを開いたまま名前を変える（確認のダイアログはクリックだけで答える。pointerdown を送らないのでメニューは閉じない）
    await rename("仕事/資料.md", "仕事/資料 2026-12-11.md");
    expect(contextMenu.current).not.toBeNull();
    copy.focus();
    keydown(copy, "Enter");
    expect(writes.map((w) => w.text)).toEqual(["資料 2026-12-11"]);
    await rename("仕事/資料 2026-12-11.md", "仕事/資料.md");

    writes = [];
    rightClick(tabEl("ようこそ"));
    await settle();
    const copy2 = item(must(menuEl("タブのメニュー")), "tab.copyName");
    closeTabNow(sharedShellContext(), docIdOf("ようこそ.md"));
    await settle();
    expect(contextMenu.current).not.toBeNull();
    copy2.focus();
    keydown(copy2, "Enter");
    await settle();
    expect(writes).toEqual([]);
    expect(contextMenu.current).toBeNull();
    expect(notificationsText()).not.toContain("コピーできませんでした");
  });

  it("書けなければ警告の通知を出す", async () => {
    await reopen(["ようこそ.md"]);
    writeResult = () => Promise.reject(new DOMException("x", "NotAllowedError"));
    rightClick(tabEl("ようこそ"));
    await settle();
    keydown(item(must(menuEl("タブのメニュー")), "tab.copyName"), "Enter");
    await settle();
    expect(notificationsText()).toContain("ファイル名をコピーできませんでした");
    for (const b of [...target.querySelectorAll<HTMLButtonElement>(".notifications button")]) b.click();
    await settle();
  });

  it("Tab で閉じて呼び出し元のタブへ戻る。↓・↑ で区切り線を飛ばして回る", async () => {
    await reopen(["ようこそ.md"]);
    keydown(tabEl("ようこそ"), "F10", { shiftKey: true });
    await settle();
    const menu = must(menuEl("タブのメニュー"));
    expect(document.activeElement).toBe(item(menu, "tab.copyName"));
    keydown(must(document.activeElement), "ArrowDown");
    expect(document.activeElement).toBe(item(menu, "tab.closeSaved"));
    keydown(must(document.activeElement), "ArrowDown");
    expect(document.activeElement).toBe(item(menu, "tab.copyName"));
    keydown(must(document.activeElement), "Tab");
    await settle();
    expect(menuEl("タブのメニュー")).toBeNull();
    expect(document.activeElement).toBe(tabEl("ようこそ"));
    expect(writes).toEqual([]);
  });
});

describe("ファイルツリーのメニューの「ファイル名のコピー」「フォルダ名のコピー」（設計書 12.8）", () => {
  it("行の種類ごとの項目と並び", async () => {
    if (row("attachments").getAttribute("aria-expanded") !== "true") {
      row("attachments").click();
      await settle();
    }
    const cases: [string, string[]][] = [
      ["ようこそ.md", ["ファイル名のコピー", "名前を変更", "ごみ箱へ送る"]],
      ["attachments/図.png", ["ファイル名のコピー", "名前を変更", "ごみ箱へ送る"]],
      ["仕事", ["新規ノート", "新規フォルダ", "─", "フォルダ名のコピー", "名前を変更", "ごみ箱へ送る"]],
    ];
    for (const [path, expected] of cases) {
      rightClick(row(path));
      await settle();
      const menu = must(menuEl("ファイルツリーのメニュー"));
      expect(entries(menu)).toEqual(expected);
      expect(item(menu, "tree.trash").classList.contains("danger")).toBe(true);
      keydown(must(document.activeElement), "Escape");
      await settle();
    }
    // 何も無い所
    const empty = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 });
    treeEl().dispatchEvent(empty);
    await settle();
    expect(entries(must(menuEl("ファイルツリーのメニュー")))).toEqual(["新規ノート", "新規フォルダ"]);
    keydown(must(document.activeElement), "Escape");
    await settle();
    expect(document.activeElement).toBe(treeEl());
  });

  it("ノート・添付・フォルダの名前を書き、呼び出し元の行へフォーカスを戻す", async () => {
    for (const [path, expected] of [
      ["ようこそ.md", "ようこそ"],
      ["attachments/図.png", "図"],
      ["仕事", "仕事"],
    ] as const) {
      rightClick(row(path));
      await settle();
      expect(fileTree.selected).toBe(path);
      // Enter はフォーカスのある項目を実行する（フォルダでは最初の項目が新規ノートなので、コピーの項目へ移してから）
      const copy = item(must(menuEl("ファイルツリーのメニュー")), "tree.copyName");
      copy.focus();
      keydown(copy, "Enter");
      await settle();
      expect(menuEl("ファイルツリーのメニュー")).toBeNull();
      expect(document.activeElement).toBe(row(path));
      expect(writes.at(-1)?.text).toBe(expected);
    }
    expect(writes).toEqual([
      { text: "ようこそ", menuOpen: true, focusedItem: "tree.copyName" },
      { text: "図", menuOpen: true, focusedItem: "tree.copyName" },
      { text: "仕事", menuOpen: true, focusedItem: "tree.copyName" },
    ]);
  });

  it("行のアプリケーションキー・Shift+F10 で、その行を選んで開く（Ctrl・Alt 付きでは開かない）。Esc・Tab で行へ戻る", async () => {
    fileTree.select("仕事");
    flushSync();
    const r = row("ようこそ.md");
    r.focus();
    keydown(r, "F10", { ctrlKey: true, shiftKey: true });
    keydown(r, "F10", { altKey: true, shiftKey: true });
    await settle();
    expect(menuEl("ファイルツリーのメニュー")).toBeNull();
    keydown(r, "ContextMenu");
    await settle();
    const menu = must(menuEl("ファイルツリーのメニュー"));
    expect(fileTree.selected).toBe("ようこそ.md");
    expect(document.activeElement).toBe(item(menu, "tree.copyName"));
    keydown(must(document.activeElement), "End");
    expect(document.activeElement).toBe(item(menu, "tree.trash"));
    keydown(must(document.activeElement), "Home");
    keydown(must(document.activeElement), "ArrowDown");
    expect(document.activeElement).toBe(item(menu, "tree.rename"));
    keydown(must(document.activeElement), "Escape");
    await settle();
    expect(document.activeElement).toBe(row("ようこそ.md"));
    keydown(row("ようこそ.md"), "F10", { shiftKey: true });
    await settle();
    keydown(must(document.activeElement), "Tab");
    await settle();
    expect(menuEl("ファイルツリーのメニュー")).toBeNull();
    expect(document.activeElement).toBe(row("ようこそ.md"));
  });

  it("外のクリックで閉じ、押した先のフォーカスを奪わない", async () => {
    rightClick(row("ようこそ.md"));
    await settle();
    const outside = buttonByText("≡");
    outside.focus();
    outside.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await settle();
    expect(menuEl("ファイルツリーのメニュー")).toBeNull();
    expect(document.activeElement).toBe(outside);
  });

  it("開いている間に項目が無くなったら書かず、ツリー自体へフォーカス。親が折りたたまれて行が見えなければツリー自体へ", async () => {
    mock().externalWrite("一時の名前.md", "# 一時\n");
    await until(() => target.querySelector('.file-tree [data-path="一時の名前.md"]') !== null, "一覧に出る");
    rightClick(row("一時の名前.md"));
    await settle();
    const copy = item(must(menuEl("ファイルツリーのメニュー")), "tree.copyName");
    mock().externalRemove("一時の名前.md");
    await until(() => fileTree.find("一時の名前.md") === null, "一覧から消える");
    await settle();
    expect(contextMenu.current).not.toBeNull();
    copy.focus();
    keydown(copy, "Enter");
    await settle();
    expect(writes).toEqual([]);
    expect(document.activeElement).toBe(treeEl());

    // 親のフォルダを折りたたむ
    if (row("仕事").getAttribute("aria-expanded") !== "true") {
      row("仕事").click();
      await settle();
    }
    rightClick(row("仕事/会議メモ.md"));
    await settle();
    const copy2 = item(must(menuEl("ファイルツリーのメニュー")), "tree.copyName");
    fileTree.setExpanded("仕事", false);
    await settle();
    copy2.focus();
    keydown(copy2, "Enter");
    await settle();
    expect(writes.map((w) => w.text)).toEqual(["会議メモ"]);
    expect(document.activeElement).toBe(treeEl());
  });

  it("新規ノート・名前を変更が今までどおり動く", async () => {
    rightClick(row("仕事"));
    await settle();
    keydown(item(must(menuEl("ファイルツリーのメニュー")), "tree.newNote"), "Enter");
    await settle();
    expect(fileTree.editing).toMatchObject({ mode: "create", kind: "note", folder: "仕事" });
    fileTree.endEditing();
    await settle();
    rightClick(row("ようこそ.md"));
    await settle();
    item(must(menuEl("ファイルツリーのメニュー")), "tree.rename").click();
    await settle();
    expect(fileTree.editing).toMatchObject({ mode: "rename", path: "ようこそ.md" });
    fileTree.endEditing();
    await settle();
  });
});

describe("Vault の切り替え（設計書 12.8.3）", () => {
  /** 開いているメニューの項目（区切り線を除く）と識別子 */
  function snapshotMenu(): { items: MenuItemEntry[]; id: number } {
    const m = must(contextMenu.current, "開いているメニュー");
    return { items: m.items.filter((e): e is MenuItemEntry => e.kind === "item"), id: m.id };
  }

  /** 古いメニューの項目をすべて実行し、何も起きない（書かない・名前の入力を始めない・ダイアログを出さない・フォーカスを動かさない）ことを確かめる */
  async function runStale(menus: readonly { items: MenuItemEntry[]; id: number }[]): Promise<void> {
    const focusBefore = document.activeElement;
    const callsBefore = mock().calls.length;
    for (const m of menus) for (const entry of m.items) await entry.run(m.id);
    await settle();
    expect(writes).toEqual([]);
    expect(fileTree.editing).toBeNull();
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(document.activeElement).toBe(focusBefore);
    expect(mock().calls.slice(callsBefore).map((c) => c.command)).not.toContain("trash_entry");
  }

  /** ツリーのノートの行・フォルダの行・何も無い所のメニューを順に開き、項目を覚える */
  async function treeMenus(): Promise<{ items: MenuItemEntry[]; id: number }[]> {
    const out: { items: MenuItemEntry[]; id: number }[] = [];
    for (const el of [row("ようこそ.md"), row("仕事"), treeEl()]) {
      if (el === treeEl()) {
        el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
        flushSync();
      } else rightClick(el);
      await settle();
      out.push(snapshotMenu());
      keydown(must(document.activeElement), "Escape");
      await settle();
    }
    // 最後に開いたままのメニューを 1 つ残す（切り替えで閉じることを見る）
    rightClick(row("ようこそ.md"));
    await settle();
    out.push(snapshotMenu());
    return out;
  }

  it("切り替えを始めた時点で（世代が変わる前に）、タブ・ツリーのメニューが dismiss で閉じ、フォーカスを戻さない", async () => {
    await reopen(["ようこそ.md"]);
    for (const open of [() => rightClick(tabEl("ようこそ")), () => rightClick(row("ようこそ.md"))]) {
      open();
      await settle();
      const opened = must(contextMenu.current);
      const generation = tabs.vaultGeneration;
      const outside = must(target.querySelector<HTMLElement>(".statusbar, .tabbar"));
      outside.tabIndex = -1;
      outside.focus();
      vaultSwitching.set(true);
      try {
        flushSync();
        expect(tabs.vaultGeneration).toBe(generation);
        expect(contextMenu.current).toBeNull();
        expect(document.activeElement).toBe(outside);
        // 切り替えの間に古いメニューの項目を選んでも何もしない
        for (const entry of opened.items) if (entry.kind === "item") await entry.run(opened.id);
        await settle();
        expect(writes).toEqual([]);
        expect(fileTree.editing).toBeNull();
      } finally {
        vaultSwitching.set(false);
        outside.removeAttribute("tabindex");
      }
      await settle();
    }
  });

  it("同じ Vault を開き直したら、古いメニュー（ノート・フォルダ・何も無い所・タブ）の項目は同じパスがあっても何もしない", async () => {
    await reopen(["ようこそ.md"]);
    const menus = await treeMenus();
    expect(await openVaultAt(VAULT_ROOT)).toBe(true);
    await until(() => target.querySelector('.file-tree [data-path="ようこそ.md"]') !== null, "開き直した一覧");
    await settle();
    expect(contextMenu.current).toBeNull();
    await runStale(menus);

    await reopen(["ようこそ.md"]);
    rightClick(tabEl("ようこそ"));
    await settle();
    const tabMenu = snapshotMenu();
    expect(await openVaultAt(VAULT_ROOT)).toBe(true);
    await settle();
    expect(contextMenu.current).toBeNull();
    await runStale([tabMenu]);
  });

  it("同じ相対パスを持つ別の Vault に切り替えても、古いメニューの項目は何もしない", async () => {
    const OTHER = "C:\\Users\\me\\Other";
    await reopen(["ようこそ.md"]);
    const menus = await treeMenus();
    rightClick(tabEl("ようこそ"));
    await settle();
    menus.push(snapshotMenu());
    // モックの Vault の場所だけを変える（中身＝相対パスは同じ）
    Reflect.set(mock(), "root", OTHER);
    try {
      expect(await openVaultAt(OTHER)).toBe(true);
      await until(() => target.querySelector('.file-tree [data-path="ようこそ.md"]') !== null, "別の Vault の一覧");
      await settle();
      expect(contextMenu.current).toBeNull();
      await runStale(menus);
    } finally {
      Reflect.set(mock(), "root", VAULT_ROOT);
      expect(await openVaultAt(VAULT_ROOT)).toBe(true);
      await until(() => target.querySelector('.file-tree [data-path="ようこそ.md"]') !== null, "元の Vault の一覧");
      await settle();
    }
  });
});

describe("ドラッグの間と、メニューを出した部品が無くなったとき", () => {
  function drag(type: string, el: HTMLElement): void {
    const e = new Event(type, { bubbles: true, cancelable: true });
    const data = new Map<string, string>();
    Object.defineProperty(e, "dataTransfer", {
      value: { types: [], setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", effectAllowed: "all", dropEffect: "none" },
    });
    el.dispatchEvent(e);
    flushSync();
  }

  it("ツリーの行・タブのドラッグの間は、右クリック・アプリケーションキー・Shift+F10 でメニューを開かず、選択も変えない。終われば開ける", async () => {
    await reopen(["ようこそ.md", "仕事/資料.md"]);
    // タブのメニューはタブのドラッグの間だけ止める（ツリーの行のドラッグはタブの並びからは見えない。本物のドラッグの間は
    // WebView2 が contextmenu・キーを送らないので、ここで見るのは実装側の条件）
    for (const [start, end, tabToo] of [
      [() => drag("dragstart", row("ようこそ.md")), () => drag("dragend", row("ようこそ.md")), false],
      [() => drag("dragstart", tabEl("資料")), () => drag("dragend", tabEl("資料")), true],
    ] as const) {
      fileTree.select("仕事");
      start();
      const e = rightClick(row("ようこそ.md"));
      await settle();
      expect(e.defaultPrevented).toBe(true);
      expect(contextMenu.current).toBeNull();
      rightClick(treeEl());
      keydown(row("ようこそ.md"), "ContextMenu");
      keydown(row("ようこそ.md"), "F10", { shiftKey: true });
      if (tabToo) {
        rightClick(tabEl("ようこそ"));
        keydown(tabEl("ようこそ"), "ContextMenu");
      }
      await settle();
      expect(contextMenu.current).toBeNull();
      expect(fileTree.selected).toBe("仕事");
      end();
      await settle();
      rightClick(row("ようこそ.md"));
      await settle();
      expect(menuEl("ファイルツリーのメニュー")).not.toBeNull();
      keydown(must(document.activeElement), "Escape");
      await settle();
    }
  });

  it("左ペインを閉じる（Ctrl+\\）・検索へ切り替えるとツリーのメニューも閉じ、フォーカスを取らず、名前の入力も始まらない", async () => {
    await reopen(["ようこそ.md"]);
    for (const [hide, show] of [
      [() => runCommand("pane.toggleLeft"), () => runCommand("pane.toggleLeft")],
      [() => runCommand("search.vault"), () => Promise.resolve(layout.showLeftTab("files"))],
    ] as const) {
      rightClick(row("ようこそ.md"));
      await settle();
      expect(snapshotOf().items.length).toBeGreaterThan(0);
      await hide();
      await settle();
      expect(target.querySelector(".file-tree [role=tree]")).toBeNull();
      expect(contextMenu.current).toBeNull();
      expect(menuEl("ファイルツリーのメニュー")).toBeNull();
      expect(document.activeElement?.closest("[role=menu]") ?? null).toBeNull();
      await show();
      await until(() => target.querySelector(".file-tree [role=tree]") !== null, "ツリーの再表示");
      await settle();
      expect(target.querySelector(".file-tree input")).toBeNull();
      expect(fileTree.editing).toBeNull();
    }
  });

  function snapshotOf(): { items: MenuItemEntry[]; id: number } {
    const m = must(contextMenu.current, "開いているメニュー");
    return { items: m.items.filter((e): e is MenuItemEntry => e.kind === "item"), id: m.id };
  }
});
