// @vitest-environment jsdom
//
// ファイルツリーの部品のテスト（E2。設計書 12.1、F-03〜F-05・F-08）。画面全体（Shell）を見本の Vault のモックで動かし、
// ツリーの表示・開閉と保存・ノートを開く・Ctrl+N・名前変更（警告件数）・ドラッグ＆ドロップの移動・削除の部分成功を確かめる。
// アプリ全体の共有ストアを使うので、テストは順に状態を積み上げる。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { getIpcBackend, ipc } from "../../ipc/ipc";
import type { MockBackend } from "../../ipc/mock/mockBackend";
import { tabs } from "../../stores/tabs.svelte";
import { relocateEntry } from "./fileOps";
import { hasCommand } from "../../shell/commands";
import Shell from "../../shell/Shell.svelte";
import { notifications } from "../../shell/notifications.svelte";
import ContextMenu from "../../contextMenu/ContextMenu.svelte";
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
let menuApp: ReturnType<typeof mount> | null = null;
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

/** 起動処理（startApp）が操作を登録し終えるまで待つ。note.new は E2 の準備の後、最後の方で登録される。 */
async function untilStarted(): Promise<void> {
  await until(() => hasCommand("vault.open") && hasCommand("note.new"), "起動処理");
  await settle();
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

function buttonByText(label: string, root: ParentNode = document.body): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim().startsWith(label));
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

function confirmDialog(): HTMLElement {
  const d = document.querySelector<HTMLElement>("dialog.confirm[open]");
  if (!d) throw new Error("確認ダイアログが出ていません");
  return d;
}

/** 名前変更・移動の確認（E9 の LinkUpdateDialog。リンクも書き換える／書き換えない／キャンセル）。 */
function renameDialog(): HTMLElement {
  const d = document.querySelector<HTMLElement>("dialog.link-update[open]");
  if (!d) throw new Error("名前変更・移動の確認が出ていません");
  return d;
}

function tabTitles(): string[] {
  return [...target.querySelectorAll(".tabbar .tab .title")].map((t) => t.textContent ?? "");
}

function key(el: HTMLElement, k: string, init: KeyboardEventInit = {}): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
  flushSync();
}

function drag(type: string, el: HTMLElement): void {
  el.dispatchEvent(new Event(type, { bubbles: true, cancelable: true }));
  flushSync();
}

/** jsdom に DataTransfer が無いので、ドラッグのデータの受け渡しだけをまねる。 */
function fakeDataTransfer(): DataTransfer {
  const data = new Map<string, string>();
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

/** dataTransfer 付きのドラッグの出来事を送る。dragover が取り消されたか（落とせるか）を返す。 */
function dragWith(type: string, el: HTMLElement, dt: DataTransfer, relatedTarget: EventTarget | null = null): boolean {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "dataTransfer", { value: dt });
  Object.defineProperty(e, "relatedTarget", { value: relatedTarget });
  el.dispatchEvent(e);
  flushSync();
  return e.defaultPrevented;
}

function tabEl(title: string): HTMLElement {
  const t = [...target.querySelectorAll<HTMLElement>(".tabbar .tab")].find((x) => x.querySelector(".title")?.textContent === title);
  if (!t) throw new Error(`タブがありません：${title}`);
  return t;
}

beforeAll(async () => {
  target = document.createElement("div");
  document.body.append(target);
  app = mount(Shell, { target, props: { ipcMode: "mock" } });
  // 右クリックのメニューは共通の部品（App.svelte が置く。CN1 から）
  const menuTarget = document.createElement("div");
  document.body.append(menuTarget);
  menuApp = mount(ContextMenu, { target: menuTarget });
  await untilStarted();
  buttonByText("ノート保管フォルダを開く…").click();
  await until(() => rowNames().length > 0, "Vault の一覧");
  await settle();
});

afterAll(() => {
  if (menuApp) void unmount(menuApp);
  if (app) void unmount(app);
});

describe("ファイルツリー", () => {
  it("Vault の一覧を、フォルダを先にして出す（隠しファイル・.obsidian は出さない）", () => {
    expect(rowNames()).toEqual(["attachments", "仕事", "個人", "ようこそ"]);
  });

  it("フォルダのクリックで開閉し、開いているフォルダを Vault ごとの状態に保存する", async () => {
    row("仕事").click();
    await settle();
    expect(rowNames()).toEqual(["attachments", "仕事", "  会議メモ", "  資料", "個人", "ようこそ"]);
    expect(row("仕事").getAttribute("aria-expanded")).toBe("true");
    const state = await ipc.getVaultState();
    expect(state.expandedFolders).toEqual(["仕事"]);
  });

  it("ノートのクリックで開き、前面のノートを強調する", async () => {
    row("仕事/会議メモ.md").click();
    await settle();
    expect(tabTitles()).toEqual(["会議メモ"]);
    expect(row("仕事/会議メモ.md").classList.contains("active")).toBe(true);
  });

  it("Ctrl+N で、選んでいる項目のフォルダに「無題」のノートを作って開く", async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", code: "KeyN", ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(mock().exists("仕事/無題.md")).toBe(true);
    expect(tabTitles()).toEqual(["会議メモ", "無題"]);
    expect(rowNames()).toContain("  無題");
  });

  it("ボタンから名前を入力してフォルダを作る", async () => {
    row("仕事").click(); // 選ぶ（閉じる）
    row("仕事").click(); // 開き直す
    await settle();
    buttonByText("＋フォルダ").click();
    await settle();
    const input = target.querySelector<HTMLInputElement>(".file-tree input");
    if (!input) throw new Error("入力欄がありません");
    expect(input.getAttribute("aria-label")).toBe("新しいフォルダの名前");
    input.value = "議事録";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    key(input, "Enter");
    await settle();
    expect(mock().exists("仕事/議事録")).toBe(true);
    expect(rowNames()).toContain("  議事録");
  });

  it("F2 で名前を変更する。リンクの件数を示して確認し、了承したら開いているタブも付け替える", async () => {
    key(row("仕事/無題.md"), "F2");
    await settle();
    let input = target.querySelector<HTMLInputElement>(".file-tree input");
    expect(input?.value).toBe("無題");
    // 無題 → リンクは無いが確認は出る（E9：0 件でも書き換えを選べる。既定は「リンクも書き換える」）
    if (!input) throw new Error("入力欄がありません");
    input.value = "下書き";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    key(input, "Enter");
    await settle();
    const first = renameDialog();
    expect(first.textContent).toContain("を指すリンクは見つかりませんでした");
    expect(document.activeElement?.textContent?.trim()).toBe("リンクも書き換えて名前を変更する");
    buttonByText("リンクも書き換えて名前を変更する", first).click();
    await settle();
    expect(mock().exists("仕事/下書き.md")).toBe(true);
    expect(tabTitles()).toEqual(["会議メモ", "下書き"]);

    // 会議メモ → ようこそ.md から [[会議メモ]] で指されている
    key(row("仕事/会議メモ.md"), "F2");
    await settle();
    input = target.querySelector<HTMLInputElement>(".file-tree input");
    if (!input) throw new Error("入力欄がありません");
    input.value = "打ち合わせ";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    key(input, "Enter");
    await settle();
    const dialog = renameDialog();
    expect(dialog.textContent).toContain("リンクがあります");
    expect(dialog.textContent).toContain("1 件のリンク（1 個のノート）が「会議メモ」を指しています");
    expect(dialog.textContent).toContain("ようこそ.md（1 件）");
    buttonByText("リンクを書き換えずに名前を変更する", dialog).click();
    await settle();
    expect(mock().exists("仕事/打ち合わせ.md")).toBe(true);
    expect(rowNames()).toContain("  打ち合わせ");
    expect(tabTitles()).toEqual(["打ち合わせ", "下書き"]);
    expect(tabs.tabs[0]?.path).toBe("仕事/打ち合わせ.md");
  });

  it("名前変更の確認でキャンセルすると変えない", async () => {
    key(row("ようこそ.md"), "F2");
    await settle();
    const input = target.querySelector<HTMLInputElement>(".file-tree input");
    if (!input) throw new Error("入力欄がありません");
    input.value = "はじめに";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    key(input, "Enter");
    await settle();
    buttonByText("キャンセル", renameDialog()).click();
    await settle();
    expect(mock().exists("ようこそ.md")).toBe(true);
    expect(rowNames()).toContain("ようこそ");
  });

  it("ドラッグ＆ドロップでフォルダへ移動する（リンクがあれば件数を示して確認する）", async () => {
    drag("dragstart", row("ようこそ.md"));
    drag("dragover", row("個人"));
    expect(row("個人").classList.contains("drop")).toBe(true);
    drag("drop", row("個人"));
    await settle();
    const dialog = renameDialog();
    expect(dialog.textContent).toContain("1 件のリンク（1 個のノート）が「ようこそ」を指しています");
    expect(dialog.textContent).toContain("移動先：個人/ようこそ.md");
    buttonByText("リンクを書き換えずに移動する", dialog).click();
    await settle();
    expect(mock().exists("個人/ようこそ.md")).toBe(true);
    expect(rowNames()).toContain("  ようこそ");
  });

  it("フォルダを自分の配下へは落とせない", () => {
    drag("dragstart", row("仕事"));
    drag("dragover", row("仕事/議事録"));
    expect(row("仕事/議事録").classList.contains("drop")).toBe(false);
    drag("dragend", row("仕事"));
  });

  it("右クリックのメニューからごみ箱へ送る。一部だけ送れたら残った項目を示す", async () => {
    mock().setTrashOutcome("個人", { status: "partial", remaining: ["個人/メモ.md"] });
    row("個人").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    flushSync();
    buttonByText("ごみ箱へ送る", document.querySelector("[role=menu][aria-label='ファイルツリーのメニュー']") ?? document.body).click();
    await settle();
    const dialog = confirmDialog();
    expect(dialog.textContent).toContain("フォルダ「個人」と、その中のすべての項目をごみ箱へ送りますか？");
    buttonByText("ごみ箱へ送る", dialog).click();
    await settle();
    const text = document.body.textContent ?? "";
    expect(text).toContain("一部の項目をごみ箱へ送れませんでした");
    expect(text).toContain("個人/メモ.md");
    // 一部だけ消えた項目は、Rust（ここでは模擬）が送る vault-changed でツリーから消える。模擬は trash_entry の中で
    // 同期で送るので、上の知らせが出た時点で届いている。ツリーはそれを次のフレームにまとめて当てはめる（PF1）ので、
    // 当てはめのフレームの後まで待つ。決まった回数の settle は、ループが細かく起こされると 1 フレームより早く終わり、
    // 当てはめる前に確かめていた（TF2）
    await nextFrame();
    expect(mock().exists("個人/ようこそ.md")).toBe(false);
    expect(mock().exists("個人/メモ.md")).toBe(true);
    expect(rowNames()).toContain("  メモ");
    expect(rowNames()).not.toContain("  ようこそ");
  });

  it("開いているノートを Delete でごみ箱へ送ると、タブを閉じる。送れなかったら理由を示す", async () => {
    mock().setTrashOutcome("仕事/下書き.md", { status: "notTrashed", reason: { kind: "inUse" } });
    key(row("仕事/下書き.md"), "Delete");
    await settle();
    buttonByText("ごみ箱へ送る", confirmDialog()).click();
    await settle();
    expect(document.body.textContent).toContain("削除を中止しました（何も削除していません）。理由：ほかのアプリが使用中です");
    expect(mock().exists("仕事/下書き.md")).toBe(true);
    expect(tabTitles()).toEqual(["打ち合わせ"]);
  });

  it("タブをツリーのフォルダへ落とすとノートを移動し、タブが新しいパスを指す（FX3）", async () => {
    const before = tabs.tabs.map((t) => t.path);
    expect(before).toEqual(["仕事/打ち合わせ.md"]);
    const docId = tabs.tabs[0].docId;
    const dt = fakeDataTransfer();
    dragWith("dragstart", tabEl("打ち合わせ"), dt);
    expect(dt.types).toContain("application/x-earlymd-tab-note");
    expect(dt.types).not.toContain("text/plain");
    // 同じフォルダ（今いるフォルダの行・同じフォルダのほかのノートの行）には落とせない
    expect(dragWith("dragover", row("仕事"), dt)).toBe(false);
    expect(row("仕事").classList.contains("drop")).toBe(false);
    expect(dragWith("dragover", row("仕事/下書き.md"), dt)).toBe(false);
    // ほかのフォルダの行には落とせ、強調する
    expect(dragWith("dragover", row("個人"), dt)).toBe(true);
    expect(row("個人").classList.contains("drop")).toBe(true);
    dragWith("drop", row("個人"), dt);
    dragWith("dragend", tabEl("打ち合わせ"), dt);
    await settle();
    expect(row("個人").classList.contains("drop")).toBe(false);
    const dialog = renameDialog();
    expect(dialog.textContent).toContain("移動先：個人/打ち合わせ.md");
    buttonByText("リンクを書き換えずに移動する", dialog).click();
    await settle();
    expect(mock().exists("個人/打ち合わせ.md")).toBe(true);
    expect(mock().exists("仕事/打ち合わせ.md")).toBe(false);
    expect(tabs.get(docId)?.path).toBe("個人/打ち合わせ.md");
  });

  it("タブをツリーの何も無い所へ落とすと最上位へ移動する。ノートの行の上ならその親フォルダへ（FX3）", async () => {
    const docId = tabs.tabs[0].docId;
    let dt = fakeDataTransfer();
    dragWith("dragstart", tabEl("打ち合わせ"), dt);
    // 同じフォルダのノートの行（個人/メモ.md）の上：親フォルダ「個人」＝今いるフォルダなので落とせない
    expect(dragWith("dragover", row("個人/メモ.md"), dt)).toBe(false);
    const tree = target.querySelector<HTMLElement>(".file-tree .tree");
    if (!tree) throw new Error("ツリーがありません");
    expect(dragWith("dragover", tree, dt)).toBe(true);
    expect(tree.classList.contains("drop-root")).toBe(true);
    dragWith("drop", tree, dt);
    dragWith("dragend", tabEl("打ち合わせ"), dt);
    await settle();
    expect(tree.classList.contains("drop-root")).toBe(false);
    buttonByText("リンクを書き換えずに移動する", renameDialog()).click();
    await settle();
    expect(tabs.get(docId)?.path).toBe("打ち合わせ.md");

    // 最上位のノートの行の上なら最上位＝今いる所なので落とせない。別のフォルダのノートの行ならそのフォルダへ
    dt = fakeDataTransfer();
    dragWith("dragstart", tabEl("打ち合わせ"), dt);
    expect(dragWith("dragover", tree, dt)).toBe(false);
    expect(dragWith("dragover", row("個人/メモ.md"), dt)).toBe(true);
    expect(row("個人").classList.contains("drop")).toBe(true);
    // ツリーの外で終わったら（取り消し・エディタへ落とした）強調を消し、何もしない
    dragWith("dragend", tabEl("打ち合わせ"), dt);
    await settle();
    expect(row("個人").classList.contains("drop")).toBe(false);
    expect(document.querySelector("dialog.link-update[open]")).toBeNull();
    expect(tabs.get(docId)?.path).toBe("打ち合わせ.md");
  });

  it("読み込み中のタブはノートの印を出さず、ツリーへ落とせない（FX3）", async () => {
    // read_note の応答を止めて、本当に読み込み中のタブを作る
    const backend = mock();
    const original = backend.invoke.bind(backend);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    backend.invoke = ((command, args) =>
      command === "read_note" ? held.then(() => original(command, args)) : original(command, args)) as typeof backend.invoke;
    try {
      row("個人/メモ.md").click();
      await settle();
      const loading = tabEl("メモ");
      expect(loading.classList.contains("loading")).toBe(true);
      const dt = fakeDataTransfer();
      dragWith("dragstart", loading, dt);
      expect(dt.types).toEqual(["application/x-earlymd-tab"]);
      expect(dragWith("dragover", row("仕事"), dt)).toBe(false);
      expect(row("仕事").classList.contains("drop")).toBe(false);
      dragWith("drop", row("仕事"), dt);
      dragWith("dragend", loading, dt);
      await settle();
      expect(document.querySelector("dialog.link-update[open]")).toBeNull();
      expect(mock().exists("個人/メモ.md")).toBe(true);
    } finally {
      backend.invoke = original;
      release();
      await settle();
    }
    expect(tabEl("メモ").classList.contains("loading")).toBe(false);
  });

  it("ドラッグを始めた後にタブを閉じたら、ツリーへ落としても何もしない（FX3）", async () => {
    const dt = fakeDataTransfer();
    const source = tabEl("メモ");
    dragWith("dragstart", source, dt);
    expect(dt.types).toContain("application/x-earlymd-tab-note");
    buttonByText("×", source).click();
    await settle();
    expect(tabTitles()).not.toContain("メモ");
    // タブの要素が消えたので dragend は届かない
    expect(dragWith("dragover", row("仕事"), dt)).toBe(false);
    expect(row("仕事").classList.contains("drop")).toBe(false);
    dragWith("drop", row("仕事"), dt);
    await settle();
    expect(document.querySelector("dialog.link-update[open]")).toBeNull();
    expect(mock().exists("個人/メモ.md")).toBe(true);
  });

  it("ドラッグの間にタブのパスが付け替わったら、今のパスで落とし先を決める（FX3）", async () => {
    expect(tabs.tabs.map((t) => t.path)).toEqual(["打ち合わせ.md"]);
    const docId = tabs.tabs[0].docId;
    const dt = fakeDataTransfer();
    dragWith("dragstart", tabEl("打ち合わせ"), dt);
    // ドラッグの間に、ほかの操作でノートが「個人」へ移る
    const moving = relocateEntry("打ち合わせ.md", "個人/打ち合わせ.md", "move");
    await settle();
    buttonByText("リンクを書き換えずに移動する", renameDialog()).click();
    await moving;
    await settle();
    expect(tabs.get(docId)?.path).toBe("個人/打ち合わせ.md");
    // 今は「個人」にあるので、「個人」（のノートの行）には落とせず、最上位には落とせる
    expect(dragWith("dragover", row("個人/メモ.md"), dt)).toBe(false);
    const tree = target.querySelector<HTMLElement>(".file-tree .tree");
    if (!tree) throw new Error("ツリーがありません");
    expect(dragWith("dragover", tree, dt)).toBe(true);
    dragWith("drop", row("仕事"), dt);
    dragWith("dragend", tabEl("打ち合わせ"), dt);
    await settle();
    const dialog = renameDialog();
    expect(dialog.textContent).toContain("移動先：仕事/打ち合わせ.md");
    buttonByText("キャンセル", dialog).click();
    await settle();
    expect(mock().exists("個人/打ち合わせ.md")).toBe(true);
    expect(tabs.get(docId)?.path).toBe("個人/打ち合わせ.md");
  });

  it("名前の入力欄が開いている間は、タブをツリーへ落とせない（FX3）", async () => {
    key(row("仕事/下書き.md"), "F2");
    await settle();
    const input = target.querySelector<HTMLInputElement>(".file-tree input");
    if (!input) throw new Error("入力欄がありません");
    const dt = fakeDataTransfer();
    dragWith("dragstart", tabEl("打ち合わせ"), dt);
    expect(dragWith("dragover", row("仕事"), dt)).toBe(false);
    expect(row("仕事").classList.contains("drop")).toBe(false);
    dragWith("drop", row("仕事"), dt);
    dragWith("dragend", tabEl("打ち合わせ"), dt);
    await settle();
    expect(document.querySelector("dialog.link-update[open]")).toBeNull();
    key(input, "Escape");
    await settle();
    expect(target.querySelector(".file-tree input")).toBeNull();
    expect(mock().exists("個人/打ち合わせ.md")).toBe(true);
  });

  it("ファイル（Files）や文字列（text/plain）のドラッグはツリーへ落とせない（FX3）", async () => {
    const files = fakeDataTransfer();
    files.setData("Files", "");
    expect(dragWith("dragover", row("仕事"), files)).toBe(false);
    const text = fakeDataTransfer();
    text.setData("text/plain", "個人/打ち合わせ.md");
    expect(dragWith("dragover", row("仕事"), text)).toBe(false);
    expect(row("仕事").classList.contains("drop")).toBe(false);
    dragWith("drop", row("仕事"), text);
    await settle();
    expect(document.querySelector("dialog.link-update[open]")).toBeNull();
    expect(mock().exists("個人/打ち合わせ.md")).toBe(true);
  });

  it("タブバー → フォルダ → ツリーの外と動かすと、離れた所の強調（挿入線・フォルダの枠）は離れたときに消える（FX3）", async () => {
    row("仕事/下書き.md").click();
    await settle();
    expect(tabTitles()).toEqual(["打ち合わせ", "下書き"]);
    const insertLines = () => target.querySelectorAll(".tabbar .drop-before, .tabbar .drop-after").length;
    const tree = target.querySelector<HTMLElement>(".file-tree .tree");
    if (!tree) throw new Error("ツリーがありません");
    // ツリーとタブバーの外の要素（エディタの代わり）
    const outside = document.createElement("div");
    document.body.append(outside);
    const dt = fakeDataTransfer();
    const source = tabEl("打ち合わせ");
    dragWith("dragstart", source, dt);
    // タブの上：挿入線が出る。タブの間を動くだけ（タブバーの中へ入る）なら消えない
    expect(dragWith("dragover", tabEl("下書き"), dt)).toBe(true);
    expect(insertLines()).toBe(1);
    dragWith("dragleave", tabEl("下書き"), dt, source);
    expect(insertLines()).toBe(1);
    // タブバーからツリーのフォルダへ：挿入線が消え、フォルダを強調する
    dragWith("dragleave", tabEl("下書き"), dt, row("仕事"));
    expect(insertLines()).toBe(0);
    expect(dragWith("dragover", row("仕事"), dt)).toBe(true);
    expect(row("仕事").classList.contains("drop")).toBe(true);
    // 行の子要素へ入るだけなら消えない
    const name = row("仕事").querySelector<HTMLElement>(".name");
    if (!name) throw new Error("行の名前がありません");
    dragWith("dragleave", row("仕事"), dt, name);
    expect(row("仕事").classList.contains("drop")).toBe(true);
    // フォルダの名前の上からツリーの外（エディタなど）へ：解放の前に強調が消える
    dragWith("dragleave", name, dt, outside);
    expect(row("仕事").classList.contains("drop")).toBe(false);
    // ツリーへ戻ってからウィンドウの外へ（入った先が無い）出ても消える
    expect(dragWith("dragover", tree, dt)).toBe(true);
    expect(tree.classList.contains("drop-root")).toBe(true);
    dragWith("dragleave", tree, dt, null);
    expect(tree.classList.contains("drop-root")).toBe(false);
    dragWith("dragend", source, dt);
    await settle();
    outside.remove();
    expect(insertLines()).toBe(0);
    expect(target.querySelectorAll(".file-tree .drop, .file-tree .drop-root").length).toBe(0);
    expect(tabTitles()).toEqual(["打ち合わせ", "下書き"]);
    expect(document.querySelector("dialog.link-update[open]")).toBeNull();
  });

  it("名前の入力中に届いた移動（まだ当てはめていない vault-changed）の後に確定しても、移動先の項目の名前を変える（PF1）", async () => {
    mock().externalWrite("移動元/対象.md", "x");
    await until(() => rowNames().includes("移動元"), "移動元の行");
    row("移動元").click();
    await until(() => target.querySelector('.file-tree [data-path="移動元/対象.md"]') !== null, "対象の行");
    key(row("移動元/対象.md"), "F2");
    await settle();
    const input = target.querySelector<HTMLInputElement>(".file-tree input");
    if (!input) throw new Error("入力欄がありません");
    input.value = "改名";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // 外部でフォルダが移動した。ツリーはイベントをためていて、まだ当てはめていない（次のフレーム・100 ミリ秒後）
    mock().externalRename("移動元", "移動先");
    key(input, "Enter");
    await until(() => document.querySelector("dialog.link-update[open] [data-choice]") !== null, "名前変更の確認");
    expect(renameDialog().textContent).toContain("対象");
    buttonByText("リンクも書き換えて名前を変更する", renameDialog()).click();
    await until(() => mock().exists("移動先/改名.md"), "移動先での名前変更");
    expect(mock().exists("移動先/対象.md")).toBe(false);
  });

  it("新しいノートの名前の入力中に作る場所のフォルダが消えたら（まだ当てはめていない vault-changed）、確定しても作らない（PF1）", async () => {
    mock().externalWrite("消える/メモ.md", "x");
    await until(() => rowNames().includes("消える"), "消えるフォルダの行");
    row("消える").click();
    await settle();
    buttonByText("＋ノート").click();
    await settle();
    const input = target.querySelector<HTMLInputElement>(".file-tree input");
    if (!input) throw new Error("入力欄がありません");
    expect(input.getAttribute("aria-label")).toBe("新しいノートの名前");
    input.value = "新しい";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    mock().externalRemove("消える");
    // 前の試験のお知らせ（info）は 5 秒で自動で消えるので、数は比べない（重いときに途中で消えて数が減った。RC1）。
    // この試験の中で新しく出た通知が無いことを、識別子で確かめる
    const before = new Set(notifications.items.map((n) => n.id));
    key(input, "Enter");
    await settle();
    // 作ろうとしない（消えたフォルダへの作成を頼まず、失敗の通知も出ない）
    expect(notifications.items.filter((n) => !before.has(n.id)).map((n) => n.message)).toEqual([]);
    expect(mock().exists("消える/新しい.md")).toBe(false);
    expect(mock().exists("消える")).toBe(false);
    expect(target.querySelector(".file-tree input")).toBeNull();
  });
});
