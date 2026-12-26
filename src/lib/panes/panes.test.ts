// @vitest-environment jsdom
//
// 検索・タグ・バックリンク・アウトラインの部品のテスト（E3・E4・E5。設計書 11.5・11.6・12.1）。画面全体（Shell）を
// 見本の Vault のモックで動かし、Ctrl+Shift+F のフォーカス、検索結果のクリックでの移動（全角・半角の違う一致）、
// ノート名・本文を HTML として描画しないこと、タグの階層と選んだタグのノート、バックリンクとアウトラインのクリックを確かめる。
// アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { getEditor } from "../editor/controller";
import { openNote } from "../shell/openNote";
import { getIpcBackend } from "../ipc/ipc";
import type { MockBackend } from "../ipc/mock/mockBackend";
import { hasCommand } from "../shell/commands";
import Shell from "../shell/Shell.svelte";
import { indexCache } from "../stores/indexCache.svelte";
import { tabs } from "../stores/tabs.svelte";

const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
dialogProto.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open");
  this.dispatchEvent(new Event("close"));
};

// jsdom の Range には getClientRects・getBoundingClientRect が無い（CodeMirror が移動のスクロールで測る）ので補う
const rangeProto = Range.prototype as unknown as Record<string, unknown>;
rangeProto.getClientRects ??= () => [] as unknown as DOMRectList;
rangeProto.getBoundingClientRect ??= () => new DOMRect(0, 0, 0, 0);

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

function buttonByText(label: string, root: ParentNode = document.body): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith(label));
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

function paneTab(label: string): HTMLButtonElement {
  const b = [...target.querySelectorAll<HTMLButtonElement>(".pane-tabs button")].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`ペインのタブがありません：${label}`);
  return b;
}

function el<T extends HTMLElement = HTMLElement>(selector: string): T {
  const e = target.querySelector<T>(selector);
  if (!e) throw new Error(`要素がありません：${selector}`);
  return e;
}

function cursorLine(): number | undefined {
  return getEditor().getCursor()?.line;
}

beforeAll(async () => {
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  await settle();
  buttonByText("ノート保管フォルダを開く…").click();
  await until(() => indexCache.usable, "索引の完成");
  await settle();
});

afterAll(() => {
  if (app) void unmount(app);
});

describe("検索ペイン（E3）", () => {
  it("Ctrl+Shift+F で検索のタブを前面にし、入力欄にフォーカスする", async () => {
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "F", code: "KeyF", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }),
    );
    await settle();
    const input = el<HTMLInputElement>(".search-pane input");
    expect(document.activeElement).toBe(input);
  });

  it("半角の検索語で全角の本文が見つかり、行のクリックでそのノートの該当行へ移動する", async () => {
    const input = el<HTMLInputElement>(".search-pane input");
    input.value = "ﾓｯｸ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await until(() => target.querySelector(".search-pane .match") !== null, "検索結果");
    const note = el(".search-pane .note[data-path='ようこそ.md']");
    expect(note.querySelector(".title")?.textContent).toBe("ようこそ");
    const match = note.querySelector<HTMLButtonElement>(".match");
    if (!match) throw new Error("一致した行がありません");
    expect(match.querySelector("mark")?.textContent).toBe("モック");
    match.click();
    await until(() => tabs.activeTab?.path === "ようこそ.md" && cursorLine() === 3, "該当行への移動");
  });

  it("ノート名と本文を HTML として描画しない", async () => {
    // ファイル名に < > は使えないので、HTML として解釈すると変わる文字参照で確かめる
    mock().externalWrite("&lt;b&gt;太字.md", '<img src="x" onerror="alert(1)">モック\n');
    await until(() => target.querySelector(".search-pane .note[data-path='&lt;b&gt;太字.md']") !== null, "検索し直した結果");
    const note = el(".search-pane .note[data-path='&lt;b&gt;太字.md']");
    expect(note.querySelector("img, b")).toBeNull();
    expect(note.querySelector(".title")?.textContent).toBe("&lt;b&gt;太字");
    expect(note.querySelector(".line")?.textContent).toContain('<img src="x" onerror="alert(1)">');
  });
});

describe("タグペイン（E4）", () => {
  it("階層表示と件数、選んだタグ（子孫を含む）のノート一覧", async () => {
    paneTab("タグ").click();
    await until(() => target.querySelector(".tag-tree") !== null, "タグの一覧");
    const rows = () => [...target.querySelectorAll<HTMLElement>(".tag-tree [role=treeitem]")];
    const label = (r: HTMLElement) => `${r.querySelector(".name")?.textContent ?? ""} ${r.querySelector(".count")?.textContent ?? ""}`;
    // タグ名の先頭に # を付けない（TG1。設計書 11.6）
    expect(rows().map(label)).toEqual(["仕事 2", "見本 1"]);
    expect(rows().map((r) => r.querySelector(".name")?.getAttribute("title"))).toEqual(["仕事", "見本"]);
    // 開く
    const work = rows()[0];
    work.querySelector<HTMLButtonElement>(".twisty")?.click();
    flushSync();
    expect(rows().map(label)).toEqual(["仕事 2", "会議 2", "見本 1"]);
    // ツールチップは階層の全体
    expect(rows()[1].querySelector(".name")?.getAttribute("title")).toBe("仕事/会議");
    expect(rows()[1].getAttribute("aria-level")).toBe("2");
    // 選ぶ
    rows()[0].click();
    flushSync();
    const notes = () => [...target.querySelectorAll<HTMLElement>(".tag-notes .note")].map((n) => n.dataset.path);
    expect(notes()).toEqual(["ようこそ.md", "仕事/会議メモ.md"]);
    expect(el(".tag-notes .heading").textContent).toContain("2 件のノート");
    expect(el(".tag-notes .heading .name").textContent).toBe("仕事");
    rows()[2].click();
    flushSync();
    expect(notes()).toEqual(["ようこそ.md"]);
    expect(el(".tag-notes .heading .name").textContent).toBe("見本");
    // クリックで開く（子のタグの見出しは階層の全体）
    rows()[1].click();
    flushSync();
    expect(el(".tag-notes .heading .name").textContent).toBe("仕事/会議");
    expect(target.querySelector(".tags-pane")?.textContent).not.toContain("#");
    el<HTMLButtonElement>(".tag-notes .note[data-path='仕事/会議メモ.md']").click();
    await until(() => tabs.activeTab?.path === "仕事/会議メモ.md", "タグのノートを開く");
  });

  it("キーボードで開閉と選択ができる", () => {
    const first = el(".tag-tree [role=treeitem]");
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    flushSync();
    expect(target.querySelectorAll(".tag-tree [role=treeitem]")).toHaveLength(2);
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    first.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    flushSync();
    expect(target.querySelectorAll(".tag-tree [role=treeitem]")).toHaveLength(3);
    expect(first.getAttribute("aria-selected")).toBe("true");
  });
});

describe("バックリンクのペイン（E5）", () => {
  it("前面のノートを指すリンクを持つノートと行を出し、行のクリックでその行へ移動する", async () => {
    paneTab("バックリンク").click();
    // 前面は 会議メモ。ようこそ の 3 行目にリンクがある
    await until(() => target.querySelector(".backlinks-pane .source") !== null, "バックリンク");
    const source = el(".backlinks-pane .source[data-path='ようこそ.md']");
    expect(source.querySelector(".title")?.textContent).toBe("ようこそ");
    const link = source.querySelector<HTMLButtonElement>(".link");
    if (!link) throw new Error("リンクの行がありません");
    expect(link.dataset.line).toBe("3");
    link.click();
    await until(() => tabs.activeTab?.path === "ようこそ.md" && cursorLine() === 3, "リンクの行への移動");
    // 前面が ようこそ に変わったので、ようこそ のバックリンク（会議メモ）に変わる
    await until(() => target.querySelector(".backlinks-pane .source[data-path='仕事/会議メモ.md']") !== null, "前面の変化");
  });

  it("リンクの無いノートは「リンクはありません」", async () => {
    // どこからもリンクされていない 資料 を開く
    await openNote("仕事/資料.md");
    await until(() => (target.querySelector(".backlinks-pane")?.textContent ?? "").includes("リンクはありません"), "リンクなし");
  });
});

describe("アウトラインのペイン（E5）", () => {
  it("前面のノートの見出しを出し、クリックで見出しへ移動する", async () => {
    paneTab("アウトライン").click();
    await openNote("ようこそ.md");
    await until(() => target.querySelector(".outline-pane .item") !== null, "アウトライン");
    const items = [...target.querySelectorAll<HTMLButtonElement>(".outline-pane .item")];
    expect(items.map((i) => i.textContent)).toEqual(["ようこそ"]);
    getEditor().reveal(tabs.activeDocId ?? "", { line: 5 });
    items[0].click();
    await until(() => cursorLine() === 1, "見出しへの移動");
    expect(items[0].getAttribute("aria-current")).toBe("location");
  });
});
