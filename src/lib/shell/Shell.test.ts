// @vitest-environment jsdom
//
// 画面の枠の部品のテスト（設計書 12.1・12.2）。見本の Vault のモック（npm run dev と同じ）で動かす。
// アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { getIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import { documents } from "../stores/documents.svelte";
import { indexCache } from "../stores/indexCache.svelte";
import { tabs } from "../stores/tabs.svelte";
import { openNote } from "./openNote";
import { sharedShellContext } from "./context";
import { notify } from "./notifications.svelte";
import { closeTabNow } from "./tabActions";
import { hasCommand } from "./commands";
import { vaultSwitching } from "./switching.svelte";
import type { VaultPath } from "../ipc/generated/contract";
import Shell from "./Shell.svelte";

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

/**
 * cond が成り立つまで待つ（実時間で最大 timeoutMs）。起動処理は IPC の送り先（見本のモック）を動的 import で読むので、
 * 決まった回数の settle では間に合わないことがある（読み込みが遅い環境で、起動前のクリックが失われる）。
 */
async function until(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`待ちきれません：${what}`);
    await new Promise((r) => setTimeout(r, 5));
    flushSync();
  }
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

function press(key: string, code: string, mods: { shift?: boolean } = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, code, ctrlKey: true, shiftKey: mods.shift ?? false, bubbles: true, cancelable: true });
  document.body.dispatchEvent(e);
  flushSync();
  return e;
}

/** 中央のエディタ（CodeMirror）に表示している本文 */
function editorText(): string | null {
  const content = $(".editor-host .cm-content");
  return content ? [...content.querySelectorAll(".cm-line")].map((l) => l.textContent ?? "").join("\n") : null;
}

function tabTitles(): string[] {
  return [...target.querySelectorAll(".tabbar .tab .title")].map((t) => t.textContent ?? "");
}

beforeAll(async () => {
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  // 起動処理（startApp）が操作を登録し終えるまで待つ。note.new は E2 の準備の後、最後の方で登録される
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  await settle();
});

afterAll(() => {
  if (app) void unmount(app);
});

describe("画面の枠", () => {
  it("Vault を開く前は「Vault を開く」画面と 3 ペインの枠を出す（文言は日本語）", () => {
    expect(buttonByText("ノート保管フォルダを開く…")).toBeTruthy();
    expect($(".titlebar")?.textContent).toContain("ノート保管フォルダを開いていません");
    const panes = [...target.querySelectorAll("section.pane")].map((s) => s.getAttribute("aria-label"));
    expect(panes).toEqual(["左ペイン", "右ペイン"]);
    const leftTabs = [...target.querySelectorAll("section.pane")][0]?.querySelectorAll("[role=tab]");
    expect([...(leftTabs ?? [])].map((t) => t.textContent)).toEqual(["ファイル", "検索", "タグ"]);
    const rightTabs = [...target.querySelectorAll("section.pane")][1]?.querySelectorAll("[role=tab]");
    expect([...(rightTabs ?? [])].map((t) => t.textContent)).toEqual(["バックリンク", "アウトライン"]);
  });

  it("Vault を開くと Vault 名を出し、残った一時ファイルを通知する", async () => {
    buttonByText("ノート保管フォルダを開く…").click();
    await settle();
    expect($(".vault-name")?.textContent).toBe("Notes");
    expect(text()).toContain("前回の異常終了などで残った一時ファイル・バックアップがあります");
    expect(text()).toContain("仕事/.会議メモ.md.k3j9.tmp（仕事/会議メモ.md の一時ファイル）");
    expect(indexCache.status).toBe("ready"); // 見本のモックは開いた直後に索引を作る
  });

  it("ノートを開くとタブとステータスバーに出る", async () => {
    await openNote("ようこそ.md");
    await openNote("仕事/会議メモ.md");
    flushSync();
    expect(tabTitles()).toEqual(["ようこそ", "会議メモ"]);
    const status = $(".statusbar")?.textContent ?? "";
    expect(status).toContain("保存済み");
    expect(status).toContain("UTF-8");
    expect(status).toContain("CRLF");
    expect(status).toContain("行 1, 列 1");
    // 中央は D1 のエディタ（CodeMirror）で、前面のノートを編集できる
    expect(editorText()).toContain("# 会議メモ");
    expect($(".editor-host .cm-content")?.getAttribute("contenteditable")).toBe("true");
  });

  it("未保存のタブに ● を付け、ステータスバーに「未保存」と出す", () => {
    const active = tabs.activeDocId;
    if (active === null) throw new Error("タブがありません");
    documents.markEdited(active);
    flushSync();
    const tab = $(`.tab[data-doc-id="${active}"]`);
    expect(tab?.querySelector(".mark")?.textContent).toBe("●");
    expect($(".statusbar")?.textContent).toContain("未保存 ●");
  });

  it("Ctrl+Tab・Ctrl+Shift+Tab でタブを切り替える", () => {
    const [first, second] = tabs.tabs;
    expect(tabs.activeDocId).toBe(second?.docId);
    const e = press("Tab", "Tab");
    expect(e.defaultPrevented).toBe(true);
    expect(tabs.activeDocId).toBe(first?.docId);
    expect($(".tab.active .title")?.textContent).toBe("ようこそ");
    press("Tab", "Tab", { shift: true });
    expect(tabs.activeDocId).toBe(second?.docId);
  });

  it("タブをドラッグで並べ替える", () => {
    const [first, second] = [...target.querySelectorAll<HTMLElement>(".tabbar .tab")];
    if (!first || !second) throw new Error("タブがありません");
    first.dispatchEvent(new MouseEvent("dragstart", { bubbles: true }));
    flushSync();
    // 2 つ目のタブの右半分の上（jsdom では大きさが 0 なので、x が 0 以上なら右半分）
    second.dispatchEvent(new MouseEvent("dragover", { bubbles: true, cancelable: true, clientX: 1 }));
    second.dispatchEvent(new MouseEvent("drop", { bubbles: true, cancelable: true }));
    flushSync();
    expect(tabTitles()).toEqual(["会議メモ", "ようこそ"]);
  });

  it("Ctrl+\\・Ctrl+Shift+\\ で左右のペインを開閉する（日本語配列の ¥ キーでも）", () => {
    press("\\", "IntlYen");
    expect([...target.querySelectorAll("section.pane")].map((s) => s.getAttribute("aria-label"))).toEqual(["右ペイン"]);
    press("|", "Backslash", { shift: true });
    expect(target.querySelectorAll("section.pane")).toHaveLength(0);
    press("\\", "Backslash");
    press("|", "IntlYen", { shift: true });
    expect(target.querySelectorAll("section.pane")).toHaveLength(2);
  });

  it("Ctrl+Shift+F で左ペインの検索のタブを前面にする", () => {
    press("F", "KeyF", { shift: true });
    expect($("section.pane [role=tab][aria-selected=true]")?.textContent).toBe("検索");
  });

  it("Ctrl+W は未保存なら確認し、破棄を選ぶと閉じる", async () => {
    // 会議メモを前面にして未保存にする（前の手順の未保存は、タブの切り替えで E6 が保存している）
    const dirty = tabs.tabs.find((t) => t.path === "仕事/会議メモ.md");
    if (!dirty) throw new Error("タブがありません");
    tabs.activate(dirty.docId);
    documents.markEdited(dirty.docId);
    flushSync();
    press("w", "KeyW");
    await settle();
    // 未保存の確認は E6 のダイアログ（保存・別名で保存・破棄・キャンセル）
    const dialog = document.querySelector("dialog.save-dialog[open]");
    expect(dialog?.textContent).toContain("保存されていない変更があります");
    expect(dialog?.textContent).toContain("別名で保存");
    // ダイアログを出している間は、画面全体のキー操作をしない
    press("w", "KeyW");
    await settle();
    expect(tabs.tabs).toHaveLength(2);
    buttonByText("破棄", dialog ?? document.body).click();
    await settle();
    expect(tabTitles()).toEqual(["ようこそ"]);
    expect(document.querySelector("dialog.save-dialog[open]")).toBeNull();
  });

  it("Ctrl+N は E2 が登録した新規ノートの作成を行う（「準備中」と知らせない）", async () => {
    const before = tabs.tabs.length;
    const e = press("n", "KeyN");
    await settle();
    expect(e.defaultPrevented).toBe(true);
    expect(text()).not.toContain("「新規ノート」はまだ使えません（準備中）");
    expect(tabs.tabs).toHaveLength(before + 1);
    expect(tabs.activeTab?.path).toBe("無題.md");
  });

  it("[≡] メニューから「このアプリについて」を開ける", async () => {
    buttonByText("≡").click();
    flushSync();
    buttonByText("このアプリについて", $(".menu") ?? document.body).click();
    await settle();
    const about = document.querySelector("dialog[aria-labelledby=about-title]");
    expect(about?.hasAttribute("open")).toBe(true);
    expect($(".menu")).toBeNull();
  });

  it("ペインの開閉と幅を設定に保存する", async () => {
    const about = document.querySelector<HTMLDialogElement>("dialog[aria-labelledby=about-title]");
    buttonByText("閉じる", about ?? document.body).click();
    await settle();
    expect(about?.hasAttribute("open")).toBe(false);
    press("\\", "Backslash");
    await new Promise((r) => setTimeout(r, 600));
    await settle();
    const mock = getIpcBackend() as MockBackend;
    const { settings } = await mock.invoke("get_settings", null);
    expect(settings.layout.leftOpen).toBe(false);
    expect(settings.lastVault).toBe("C:\\Users\\me\\Notes");
  });

  it("前面のタブを読み込み中は、前のノートのエディタを隠して入力できなくし、「読み込み中」を出す（開く・クリック・Ctrl+Tab）", async () => {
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
    await openNote("ようこそ.md");
    flushSync();
    const host = () => $(".editor-host");
    const blocked = () => host()?.inert === true && host()?.classList.contains("hidden") === true;
    expect(blocked()).toBe(false);

    // 開く
    const pending = openNote("仕事/資料.md", undefined, slow);
    flushSync();
    expect(blocked()).toBe(true);
    expect($(".editor-area .loading")?.textContent).toBe("読み込み中…");
    expect(host()?.getAttribute("aria-hidden")).toBe("true"); // 前のノート（ようこそ）の本文を出さない
    // 前面のノートへの操作（保存）は実行しない
    press("s", "KeyS");
    await settle();
    expect(text()).toContain("ノートを読み込み中です");
    expect(text()).not.toContain("「保存」はまだ使えません");

    // クリックで前のノートを選べば戻り、読み込み中のタブを選ぶとまた隠す
    const tabEl = (title: string) =>
      [...target.querySelectorAll<HTMLElement>(".tabbar .tab")].find((t) => t.querySelector(".title")?.textContent === title);
    tabEl("ようこそ")?.click();
    flushSync();
    expect(blocked()).toBe(false);
    expect(editorText()).toContain("# ようこそ");
    tabEl("資料")?.click();
    flushSync();
    expect(blocked()).toBe(true);
    // Ctrl+Tab で選んでも同じ
    tabEl("ようこそ")?.click();
    flushSync();
    while (tabs.activeTab?.path !== "仕事/資料.md") press("Tab", "Tab");
    expect(blocked()).toBe(true);

    release();
    await pending;
    await settle();
    expect(blocked()).toBe(false);
    expect(editorText()).toContain("# 資料");
  });

  it("ノート名・通知の文字列に HTML があっても、HTML として描画しない", async () => {
    const evil = '<img src=x onerror="globalThis.__xss=1"><script>globalThis.__xss=2</script>';
    // ノート名に / は使えない（タブの名前は最後の / より後ろ）ので、/ を含まない形にする
    const evilName = '<img src=x onerror="globalThis.__xss=1"><b onmouseover="globalThis.__xss=3">太字';
    const opened = tabs.open(`${evilName}.md`);
    notify("error", evil, { details: [evil] });
    await settle();
    const g = globalThis as { __xss?: number };
    expect(g.__xss).toBeUndefined();
    // エディタの中（.cm-editor）は数えない：CodeMirror 自身の img.cm-widgetBuffer や、ノートの画像の部品（D3）がある
    const outsideEditor = [...document.body.querySelectorAll("img, script")].filter((el) => !el.closest(".cm-editor"));
    expect(outsideEditor).toHaveLength(0);
    expect(tabTitles()).toContain(evilName);
    expect(target.querySelectorAll(".tabbar b")).toHaveLength(0);
    expect($(".notifications")?.textContent ?? document.querySelector(".notifications")?.textContent).toContain(evil);
    if (opened.docId) closeTabNow(sharedShellContext(), opened.docId);
  });

  it("Vault の切り替え中は、タブ・ペイン・エディタを inert にし、保存以外のキー操作を断る", async () => {
    const count = tabs.tabs.length;
    expect(count).toBeGreaterThan(0);
    vaultSwitching.set(true);
    try {
      flushSync();
      expect($(".body")?.inert).toBe(true);
      expect($(".editor-host")?.inert).toBe(true);
      press("w", "KeyW");
      await settle();
      expect(tabs.tabs).toHaveLength(count);
      expect(text()).toContain("ノート保管フォルダを切り替えています");
    } finally {
      vaultSwitching.set(false);
    }
    flushSync();
    expect($(".body")?.inert).toBe(false);
  });
});
