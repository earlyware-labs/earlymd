// @vitest-environment jsdom
//
// ファイルツリーへのドラッグで、行の子の要素（▸・アイコン・名前）や行とツリーの境を越えた直後（dragenter の直後。dragover を挟まない）に
// 離しても移動することを確かめる（TB2。タブの TB1 と同じ）。画面全体（Shell）を見本の Vault のモックで動かす。
// WebView2 では、dragenter を取り消さない要素の上に入った直後に離すと drop が来ずにドラッグが取り消された（TB2 の作業で観察）。
// jsdom では drop を手で送るので、WebView2 が実際に drop を送るかは検査できない。ここでは「落とせる所の dragenter を取り消す」ことと、
// dragenter の直後の drop で移ることを確かめる。アプリ全体の共有ストアを使うが、どの試験も初めからある項目を使い、単独でも流せる。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { getIpcBackend } from "../../ipc/ipc";
import type { MockBackend } from "../../ipc/mock/mockBackend";
import { tabs } from "../../stores/tabs.svelte";
import { hasCommand } from "../../shell/commands";
import Shell from "../../shell/Shell.svelte";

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

function row(path: string): HTMLElement {
  const el = target.querySelector<HTMLElement>(`.file-tree [role=treeitem][data-path="${path}"]`);
  if (!el) throw new Error(`行がありません：${path}`);
  return el;
}

function part(path: string, cls: "twisty" | "icon" | "name"): HTMLElement {
  const el = row(path).querySelector<HTMLElement>(`.${cls}`);
  if (!el) throw new Error(`行の ${cls} がありません：${path}`);
  return el;
}

function tree(): HTMLElement {
  const el = target.querySelector<HTMLElement>(".file-tree .tree");
  if (!el) throw new Error("ツリーがありません");
  return el;
}

function tabEl(title: string): HTMLElement {
  const t = [...target.querySelectorAll<HTMLElement>(".tabbar .tab")].find((x) => x.querySelector(".title")?.textContent === title);
  if (!t) throw new Error(`タブがありません：${title}`);
  return t;
}

function buttonByText(label: string, root: ParentNode = document.body): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith(label));
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

/** jsdom に DataTransfer が無いので、ドラッグのデータの受け渡しだけをまねる。types を渡せばその形式だけを持つ（ファイルなど） */
function fakeDataTransfer(types: string[] = []): DataTransfer {
  const data = new Map<string, string>(types.map((t) => [t, ""]));
  const dt = {
    get types(): string[] {
      return [...data.keys()];
    },
    setData: (t: string, v: string) => void data.set(t, v),
    getData: (t: string) => data.get(t) ?? "",
    effectAllowed: "none",
    dropEffect: "none",
  };
  return dt as unknown as DataTransfer;
}

/** dataTransfer 付きのドラッグの出来事を送り、取り消されたか（落とせると答えたか）を返す */
function fire(type: string, el: HTMLElement, dt: DataTransfer, relatedTarget: EventTarget | null = null): boolean {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: dt });
  Object.defineProperty(e, "relatedTarget", { value: relatedTarget });
  el.dispatchEvent(e);
  flushSync();
  return e.defaultPrevented;
}

/** リンクの確認が出ていれば「書き換えずに移動する」を押す */
async function confirmMoveIfAsked(): Promise<void> {
  await settle();
  const d = document.querySelector<HTMLElement>("dialog.link-update[open]");
  if (d) buttonByText("リンクを書き換えずに移動する", d).click();
  await settle();
}

beforeAll(async () => {
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  await settle();
  buttonByText("ノート保管フォルダを開く…").click();
  await until(() => target.querySelector(".file-tree [role=treeitem]") !== null, "Vault の一覧");
  await settle();
});

afterAll(() => {
  if (app) void unmount(app);
});

/** フォルダの行が閉じていれば開く */
async function expand(folder: string): Promise<void> {
  if (row(folder).getAttribute("aria-expanded") === "false") row(folder).click();
  await until(() => row(folder).getAttribute("aria-expanded") === "true", `${folder} を開く`);
  await settle();
}

/** ノートを開いてタブを返す */
async function openTab(path: string, title: string): Promise<HTMLElement> {
  row(path).click();
  await until(() => [...target.querySelectorAll(".tabbar .tab .title")].some((t) => t.textContent === title), `${title} のタブ`);
  await settle();
  return tabEl(title);
}

/** source からドラッグを始め、body を行い、最後に必ず dragend で終える（試験が途中で落ちても、ドラッグの状態を次へ残さない） */
async function withDrag(source: HTMLElement, dt: DataTransfer, body: () => Promise<void> | void): Promise<void> {
  fire("dragstart", source, dt);
  try {
    await body();
  } finally {
    fire("dragend", source, dt);
    await settle();
  }
}

// どの試験も、見本の Vault の初めからある項目を使い、ほかの試験が動かした結果に頼らない（単独でも流せる）
describe("ファイルツリーへのドラッグ：境を越えた直後に離す（TB2）", () => {
  it("ノートの行を、フォルダの行のアイコンから名前へ入った直後（dragover 無し）に離すと、そのフォルダへ移る", async () => {
    const dt = fakeDataTransfer();
    await withDrag(row("ようこそ.md"), dt, () => {
      expect(fire("dragover", part("個人", "icon"), dt)).toBe(true);
      expect(fire("dragenter", part("個人", "name"), dt)).toBe(true);
      // 前の要素への dragleave（行き先はツリーの中）は強調を消さない
      fire("dragleave", part("個人", "icon"), dt, part("個人", "name"));
      expect(row("個人").classList.contains("drop")).toBe(true);
      fire("drop", part("個人", "name"), dt);
    });
    await confirmMoveIfAsked();
    expect(mock().exists("個人/ようこそ.md")).toBe(true);
  });

  it("フォルダの行の、名前から行（名前の右の空いた所）・▸・アイコン・名前へ入る dragenter をすべて取り消し、強調する", async () => {
    const dt = fakeDataTransfer();
    await withDrag(row("attachments"), dt, () => {
      for (const el of [row("仕事"), part("仕事", "twisty"), part("仕事", "icon"), part("仕事", "name")]) {
        expect(fire("dragenter", el, dt)).toBe(true);
        expect(row("仕事").classList.contains("drop")).toBe(true);
      }
    });
    expect(row("仕事").classList.contains("drop")).toBe(false);
  });

  it("サブフォルダのノートの行を、別のフォルダの行からツリーの何も無い所へ出た直後に離すと、強調が切り替わり、最上位へ移る", async () => {
    await expand("個人");
    const dt = fakeDataTransfer();
    await withDrag(row("個人/古い形式.md"), dt, () => {
      expect(fire("dragover", part("仕事", "name"), dt)).toBe(true);
      expect(row("仕事").classList.contains("drop")).toBe(true);
      expect(fire("dragenter", tree(), dt)).toBe(true);
      fire("dragleave", row("仕事"), dt, tree());
      expect(row("仕事").classList.contains("drop")).toBe(false);
      expect(tree().classList.contains("drop-root")).toBe(true);
      fire("drop", tree(), dt);
    });
    await confirmMoveIfAsked();
    expect(mock().exists("古い形式.md")).toBe(true);
    expect(mock().exists("個人/古い形式.md")).toBe(false);
  });

  it("タブ（FX3）を、フォルダの行のアイコンから名前へ入った直後に離すと、そのフォルダへ移り、タブが新しいパスを指す", async () => {
    await expand("仕事");
    const tab = await openTab("仕事/資料.md", "資料");
    const docId = tabs.tabs.find((t) => t.path === "仕事/資料.md")?.docId;
    if (docId === undefined) throw new Error("タブがありません");
    const dt = fakeDataTransfer();
    await withDrag(tab, dt, () => {
      expect(fire("dragover", part("個人", "icon"), dt)).toBe(true);
      expect(fire("dragenter", part("個人", "name"), dt)).toBe(true);
      // 行が受ける（ツリーの何も無い所＝最上位として受けるのではない）
      expect(row("個人").classList.contains("drop")).toBe(true);
      expect(tree().classList.contains("drop-root")).toBe(false);
      fire("drop", part("個人", "name"), dt);
    });
    await confirmMoveIfAsked();
    expect(mock().exists("個人/資料.md")).toBe(true);
    expect(tabs.get(docId)?.path).toBe("個人/資料.md");
  });

  it("落とせない所（今いるフォルダ・自分の配下）の dragenter は取り消さず、強調しない", async () => {
    await expand("仕事");
    const tab = await openTab("仕事/会議メモ.md", "会議メモ");
    let dt = fakeDataTransfer();
    await withDrag(tab, dt, () => {
      expect(fire("dragenter", part("仕事", "name"), dt)).toBe(false);
      expect(row("仕事").classList.contains("drop")).toBe(false);
    });
    dt = fakeDataTransfer();
    await withDrag(row("個人"), dt, () => {
      expect(fire("dragenter", part("個人", "name"), dt)).toBe(false);
      expect(fire("dragenter", tree(), dt)).toBe(false);
      expect(target.querySelectorAll(".file-tree .drop, .file-tree .drop-root")).toHaveLength(0);
    });
  });

  it("ファイル（エクスプローラーから）など、ツリー・タブのドラッグでなければ、行・ツリーの上でも取り消さない（5-3）", () => {
    const dt = fakeDataTransfer(["Files"]);
    for (const el of [part("仕事", "name"), row("仕事"), tree()]) {
      expect(fire("dragenter", el, dt)).toBe(false);
      expect(fire("dragover", el, dt)).toBe(false);
    }
    expect(target.querySelectorAll(".file-tree .drop, .file-tree .drop-root")).toHaveLength(0);
  });
});
