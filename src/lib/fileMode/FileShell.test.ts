// @vitest-environment jsdom
//
// ファイルモードの画面（設計書 12.6.6・12.6.13・12.6.14。実装計画 FM1 の完了条件 14〜20）。
// ファイルモードのウィンドウを演じるモック（windowLabel: "file"）で動かす。アプリ全体の共有ストアを使うので、
// テストは順に状態を積み上げる。
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { setIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import { appAttachmentDeps, insertAttachments } from "../editor/paste";
import { getEditor } from "../editor/controller";
import { documents } from "../stores/documents.svelte";
import { tabs } from "../stores/tabs.svelte";
import { sharedShellContext } from "../shell/context";
import { setAppModeForTest } from "../shell/mode";
import { closeTabNow } from "../shell/tabActions";
import { appSaveManager } from "../editor/save/install";
import { fileWindow } from "./fileWindow.svelte";
import { finishHandOver, handOverAttemptOf, handOverToVault } from "./startup";
import FileShell from "./FileShell.svelte";

// ウィンドウのタイトルの設定（document.title とネイティブの setTitle。nativeTitle.test.ts）に渡す文字列を記録する。
// 画面（.svelte）とこのファイルとでモジュールの実体が分かれることがあるので、記録は globalThis に置く
const TITLE_LOG = "__earlyMdWindowTitles";
vi.mock("./nativeTitle", async (importOriginal) => {
  const original = await importOriginal<typeof import("./nativeTitle")>();
  return {
    setWindowTitle: (title: string) => {
      const log = ((globalThis as Record<string, unknown>)["__earlyMdWindowTitles"] ??= []) as string[];
      log.push(title);
      original.setWindowTitle(title);
    },
  };
});

/** ウィンドウのタイトルとして最後に設定した文字列 */
function lastWindowTitle(): string | undefined {
  const log = (globalThis as Record<string, unknown>)[TITLE_LOG] as string[] | undefined;
  return log?.at(-1);
}
import ContextMenu from "../contextMenu/ContextMenu.svelte";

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
let mock: MockBackend;

const DOC = "C:\\Users\\me\\Documents";
const APP = "C:\\Users\\me\\Projects\\app";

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

function tabTitles(): string[] {
  return [...target.querySelectorAll<HTMLElement>(".tab .title")].map((e) => e.textContent ?? "");
}

function calls(command: string): number {
  return mock.calls.filter((c) => c.command === command).length;
}

function press(key: string, extra: Partial<KeyboardEventInit> = {}): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, bubbles: true, ...extra }));
}

beforeAll(async () => {
  setAppModeForTest("file");
  mock = new MockBackend({ windowLabel: "file", autoIndex: false });
  mock.fileMode.addFile(`${DOC}\\README.md`, "# README\n\n[添付](r.pdf)\n");
  mock.fileMode.addFile(`${APP}\\README.md`, "# app\n");
  mock.fileMode.addFile(`${DOC}\\r.pdf`, "pdf");
  mock.fileMode.launch(`${DOC}\\README.md`, `${APP}\\README.md`);
  setIpcBackend(mock);
  target = document.createElement("div");
  document.body.appendChild(target);
  app = mount(FileShell, { target, props: { ipcMode: "keep" } });
  await until(() => tabs.tabs.length === 2 && tabs.tabs.every((t) => documents.get(t.docId) !== null), "起動の頼みのタブ");
});

afterAll(() => {
  if (app) unmount(app);
  target.remove();
  setAppModeForTest(null);
});

describe("ファイルモードの画面", () => {
  it("起動の頼みでタブが開き、同じ名前のタブにフォルダ名が付き、ツールチップは絶対パス", () => {
    expect(tabTitles()).toEqual(["README — Documents", "README — app"]);
    const titles = [...target.querySelectorAll<HTMLElement>(".tab")].map((e) => e.title);
    expect(titles[0]).toContain(`${DOC}\\README.md`);
    // ファイルツリー・検索・タグ・バックリンクは無く、アウトラインがある
    expect(document.body.textContent).not.toContain("バックリンク");
    expect(document.body.textContent).toContain("アウトライン");
    // ステータスバーに前面のファイルのパス
    expect($(".statusbar .path")?.textContent).toBe(tabs.activeTab?.path);
  });

  it("タブの右クリックのメニューの「ファイル名のコピー」は、フォルダ名を足したタブ名ではなくファイル名だけを書く（U-08。設計書 12.8.6。CN1）", async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: (t: string) => (written.push(t), Promise.resolve()) },
    });
    const menuTarget = document.createElement("div");
    document.body.appendChild(menuTarget);
    const menuApp = mount(ContextMenu, { target: menuTarget });
    try {
      const tab = [...target.querySelectorAll<HTMLElement>(".tab")].find((e) => e.querySelector(".title")?.textContent === "README — app");
      if (!tab) throw new Error("タブがありません");
      tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      for (let i = 0; i < 5; i++) {
        await new Promise((r) => setTimeout(r, 0));
        flushSync();
      }
      const menu = document.querySelector<HTMLElement>("[role=menu][aria-label='タブのメニュー']");
      const copy = menu?.querySelector<HTMLButtonElement>("button[data-item-id='tab.copyName']");
      expect(copy?.textContent?.trim()).toBe("ファイル名のコピー");
      copy?.click();
      flushSync();
      expect(written).toEqual(["README"]);
      expect(document.activeElement).toBe(tab);
    } finally {
      unmount(menuApp);
      menuTarget.remove();
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("ウィンドウのタイトルは「<ファイル名（.md を除く）> - EarlyMD」、帯はファイル名だけで、前面のタブに追従する（U-09。設計書 12.6.1・12.10）", async () => {
    const first = tabs.activeTab;
    if (!first) throw new Error("前面のタブがありません");
    expect(document.title).toBe("README - EarlyMD");
    expect(lastWindowTitle()).toBe("README - EarlyMD");
    expect($(".file-name")?.textContent).toBe("README");
    // 拡張子の大文字・小文字によらず .md を除く
    mock.fileMode.addFile(`${DOC}\\メモ.MD`, "# メモ\n");
    mock.fileMode.launch(`${DOC}\\メモ.MD`);
    await until(() => tabs.tabs.length === 3 && tabs.activeTab?.path === `${DOC}\\メモ.MD`, "メモ.MD のタブ");
    flushSync();
    expect(document.title).toBe("メモ - EarlyMD");
    expect(lastWindowTitle()).toBe("メモ - EarlyMD");
    expect($(".file-name")?.textContent).toBe("メモ");
    tabs.activate(first.docId);
    flushSync();
    expect(document.title).toBe("README - EarlyMD");
    expect(lastWindowTitle()).toBe("README - EarlyMD");
    expect($(".file-name")?.textContent).toBe("README");
    const memo = tabs.tabs.find((x) => x.path === `${DOC}\\メモ.MD`);
    if (memo) closeTabNow(sharedShellContext(), memo.docId);
    await until(() => tabs.tabs.length === 2, "メモ.MD のタブを閉じる");
  });

  it("Vault の操作のキー（Ctrl+Shift+F・Ctrl+\\）は何もしない。Ctrl+O・Ctrl+N はファイルを開く・新規作成", async () => {
    const before = mock.calls.length;
    press("F", { shiftKey: true, code: "KeyF", key: "F" });
    press("\\", { code: "Backslash" });
    expect(mock.calls.length).toBe(before);
    mock.fileMode.setOpenDialogResult(null);
    press("o");
    await until(() => calls("pick_files_to_open") === 1, "ファイルを開く");
    mock.fileMode.setSaveDialogResult(null);
    press("n");
    await until(() => calls("create_new_file") === 1, "新規作成");
    // どちらも取り消したのでタブは増えない
    expect(tabs.tabs).toHaveLength(2);
  });

  it("外部の変更（file-changed）で、未保存の変更の無いタブを読み込み直す", async () => {
    const tab = tabs.findByPath(`${APP}\\README.md`);
    if (!tab) throw new Error("タブが無い");
    mock.fileMode.externalWrite(`${APP}\\README.md`, "# app 改訂\n");
    await until(() => getEditor().getText(tab.docId) === "# app 改訂\n", "読み込み直し");
  });

  it("今の Vault の中のファイルには帯が出て、「Vault のウィンドウで開く」で引き継ぎ、opened で初めてタブが閉じる", async () => {
    const path = `${APP}\\README.md`;
    const tab = tabs.findByPath(path);
    if (!tab) throw new Error("タブが無い");
    tabs.activate(tab.docId);
    mock.fileMode.setInVault(path, "README.md", 3);
    await until(() => fileWindow.isInVault(path) && $(".banner") !== null, "帯");
    $(".banner button")?.click();
    await until(() => mock.fileMode.takeVaultRequests().some((r) => r.kind === "openNote" && r.handOver), "引き継ぎの頼み");
    // 結果が来るまではタブと登録が残る
    expect(tabs.findByPath(path)).not.toBeNull();
    expect(mock.fileMode.isRegistered(path)).toBe(true);
    // 失敗ではタブが残る
    const handOverId = fileWindow.handOverId(path);
    if (typeof handOverId !== "number") throw new Error("番号が無い");
    mock.fileMode.finishHandOver(handOverId, "failed");
    await until(() => !fileWindow.isHandingOver(path), "失敗の結果");
    expect(tabs.findByPath(path)).not.toBeNull();
    // もう一度：opened でタブが閉じる
    $(".banner button")?.click();
    await until(() => typeof fileWindow.handOverId(path) === "number", "2 回目の引き継ぎ");
    const again = fileWindow.handOverId(path);
    if (typeof again !== "number") throw new Error("番号が無い");
    mock.fileMode.finishHandOver(again, "opened");
    await until(() => tabs.findByPath(path) === null, "タブが閉じる");
    // 閉じたファイルの登録が消える（close_file）
    await until(() => !mock.fileMode.isRegistered(path), "登録が消える");
  });

  it("貼り付け・ドロップは画像だけを同じフォルダに保存し、標準の Markdown のリンクを挿入する", async () => {
    const tab = tabs.findByPath(`${DOC}\\README.md`);
    if (!tab) throw new Error("タブが無い");
    tabs.activate(tab.docId);
    const deps = appAttachmentDeps();
    const end = getEditor().getText(tab.docId)?.length ?? 0;
    const out = await insertAttachments(deps, {
      docId: tab.docId,
      from: end,
      to: end,
      notePath: tab.path,
      userEvent: "input.drop",
      files: [
        { name: "Pasted image 1.png", read: () => Promise.resolve(new Uint8Array([1])) },
        { name: "資料.pdf", read: () => Promise.resolve(new Uint8Array([2])) },
      ],
    });
    expect(out.saved).toEqual(["Pasted image 1.png"]);
    expect(out.failed.map((f) => f.name)).toEqual(["資料.pdf"]);
    expect(out.inserted).toBe("![](Pasted%20image%201.png)");
    expect(mock.fileMode.exists(`${DOC}\\Pasted image 1.png`)).toBe(true);
    expect(mock.fileMode.exists(`${DOC}\\資料.pdf`)).toBe(false);
  });

  /** 引き継ぎに使う Vault の中のファイルを開き直し、そのタブを前面にする */
  async function openInVault(): Promise<{ path: string; docId: string }> {
    const path = `${APP}\\README.md`;
    // 外のファイルとして開いてから、今の Vault の中にする（Vault の中のままだと起動の頼みは Vault のウィンドウへ行く）
    mock.fileMode.setInVault(path, null);
    mock.fileMode.launch(path);
    await until(() => {
      const t = tabs.findByPath(path);
      return t !== null && documents.get(t.docId) !== null;
    }, "Vault の中のファイルのタブ");
    mock.fileMode.setInVault(path, "README.md", 3);
    const tab = tabs.findByPath(path);
    if (!tab) throw new Error("タブが無い");
    tabs.activate(tab.docId);
    flushSync();
    return { path, docId: tab.docId };
  }

  it("引き継ぎの結果が開始の応答より先に届いても、終わった引き継ぎを戻さない", async () => {
    const original = mock.fileMode.handOver.bind(mock.fileMode);
    try {
      // failed が先に届く：タブは残り、引き継ぎ中は残らず、もう一度試せる
      const { path } = await openInVault();
      mock.fileMode.handOver = (p) => {
        const r = original(p);
        finishHandOver(p, r.id, "failed");
        return r;
      };
      await handOverToVault(path);
      flushSync();
      expect(fileWindow.isHandingOver(path)).toBe(false);
      expect(handOverAttemptOf(path)).toBeUndefined();
      expect(tabs.findByPath(path)).not.toBeNull();
      // opened が先に届く：応答の後にタブが閉じ、引き継ぎ中は残らない
      mock.fileMode.handOver = (p) => {
        const r = original(p);
        finishHandOver(p, r.id, "opened");
        return r;
      };
      await handOverToVault(path);
      await until(() => tabs.findByPath(path) === null, "タブが閉じる");
      expect(fileWindow.isHandingOver(path)).toBe(false);
      expect(handOverAttemptOf(path)).toBeUndefined();
    } finally {
      mock.fileMode.handOver = original;
    }
  });

  it("引き継ぎ中はエディタに入力できず、閉じて開き直した同じパスのタブには古い結果を当てはめない", async () => {
    const { path, docId: old } = await openInVault();
    // 引き継ぎの前に始まった貼り付け（画像を読んでいる途中）
    let release: () => void = () => {};
    const reading = new Promise<Uint8Array>((resolve) => {
      release = () => resolve(new Uint8Array([1]));
    });
    const end = getEditor().getText(old)?.length ?? 0;
    const pasting = insertAttachments(appAttachmentDeps(), {
      docId: old,
      from: end,
      to: end,
      notePath: path,
      userEvent: "input.paste",
      files: [{ name: "Pasted image 2.png", read: () => reading }],
    });
    void handOverToVault(path);
    await until(() => typeof fileWindow.handOverId(path) === "number", "引き継ぎの番号");
    const oldId = fileWindow.handOverId(path);
    if (typeof oldId !== "number") throw new Error("番号が無い");
    // 引き継ぎ中の前面のタブのエディタは入力できない
    flushSync();
    expect($(".editor-wrap")?.inert).toBe(true);
    // API による編集も、待っていた貼り付けの挿入も当てはめない
    const version = documents.get(old)?.editVersion;
    expect(getEditor().applyEdits(old, [{ from: 0, to: 0, insert: "API" }])).toEqual({ ok: false, reason: "read-only" });
    release();
    await pasting.catch(() => undefined);
    expect(getEditor().getText(old)).not.toContain("Pasted");
    expect(documents.get(old)?.editVersion).toBe(version);
    // 結果の前に閉じる → 試行は無効になる
    closeTabNow(sharedShellContext(), old);
    await until(() => handOverAttemptOf(path) === undefined, "試行が消える");
    expect(fileWindow.isHandingOver(path)).toBe(false);
    expect($(".editor-wrap")?.inert).toBe(false);
    // 同じパスを開き直して編集する
    const { docId: fresh } = await openInVault();
    expect(fresh).not.toBe(old);
    getEditor().applyEdits(fresh, [{ from: 0, to: 0, insert: "未保存の入力\n" }]);
    // 古い試行の opened が届いても、新しいタブは閉じない
    mock.fileMode.finishHandOver(oldId, "opened");
    await new Promise((r) => setTimeout(r, 50));
    flushSync();
    expect(tabs.findByPath(path)?.docId).toBe(fresh);
    expect(getEditor().getText(fresh)).toContain("未保存の入力");
  });

  it("別名で保存：元のファイルから保存先を選び、返った絶対パスのまま付け替え、使わなかった保存先の登録は消す", async () => {
    const source = `${APP}\\README.md`;
    const tab = tabs.findByPath(source);
    if (!tab) throw new Error("タブが無い");
    const m = appSaveManager();
    if (!m) throw new Error("保存の管理が無い");
    const copy = "C:\\Users\\me\\Other\\copy.md";
    mock.fileMode.setSaveDialogResult(copy);
    expect(await m.saveAs(tab.docId)).toBe(true);
    expect(mock.calls.filter((c) => c.command === "pick_file_save_path").at(-1)?.args).toMatchObject({ from: source });
    expect(tabs.get(tab.docId)?.path).toBe(copy);
    expect(mock.fileMode.exists(copy)).toBe(true);
    expect(mock.fileMode.isRegistered(copy)).toBe(true);
    // 既にあるファイルを選ぶと保存しない（conflict）。タブはそのままで、選んだ保存先の登録は消える
    const taken = "C:\\Users\\me\\Other2\\taken.md";
    mock.fileMode.addFile(taken, "既存\n");
    mock.fileMode.setSaveDialogResult(taken);
    expect(await m.saveAs(tab.docId)).toBe(false);
    expect(tabs.get(tab.docId)?.path).toBe(copy);
    await until(() => !mock.fileMode.isRegistered(taken), "使わなかった保存先の登録が消える");
    expect(mock.fileMode.isRegistered(copy)).toBe(true);
  });

  it("別名で保存：別のタブが同じ保存先を選んで断られても、進めている保存の登録は消さない", async () => {
    const first = tabs.findByPath("C:\\Users\\me\\Other\\copy.md");
    const second = tabs.findByPath(`${DOC}\\README.md`);
    if (!first || !second) throw new Error("タブが無い");
    const m = appSaveManager();
    if (!m) throw new Error("保存の管理が無い");
    const same = "C:\\Users\\me\\Other3\\same.md";
    mock.fileMode.setSaveDialogResult(same);
    const original = mock.invoke.bind(mock);
    let held = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mock.invoke = ((command, args) => {
      if (command === "save_file" && !held && (args as { path?: string }).path === same) {
        held = true;
        return gate.then(() => original(command, args));
      }
      return original(command, args);
    }) as typeof mock.invoke;
    try {
      const saving = m.saveAs(first.docId);
      await until(() => held, "1 つ目の保存が書き込みを待つ");
      // 2 つ目は同じ保存先を選ぶが、1 つ目が予約しているので断られる。登録は消さない
      expect(await m.saveAs(second.docId)).toBe(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(mock.fileMode.isRegistered(same)).toBe(true);
      release();
      expect(await saving).toBe(true);
    } finally {
      mock.invoke = original;
    }
    expect(tabs.get(first.docId)?.path).toBe(same);
    expect(mock.fileMode.isRegistered(same)).toBe(true);
    expect(tabs.get(second.docId)?.path).toBe(`${DOC}\\README.md`);
  });

  it("貼り付けの途中に別名で保存で別のフォルダへ移ったら、画像のリンクを挿入しない", async () => {
    const tab = tabs.findByPath(`${DOC}\\README.md`);
    if (!tab) throw new Error("タブが無い");
    const m = appSaveManager();
    if (!m) throw new Error("保存の管理が無い");
    let release: () => void = () => {};
    const reading = new Promise<Uint8Array>((resolve) => {
      release = () => resolve(new Uint8Array([1]));
    });
    const end = getEditor().getText(tab.docId)?.length ?? 0;
    const pasting = insertAttachments(appAttachmentDeps(), {
      docId: tab.docId,
      from: end,
      to: end,
      notePath: tab.path,
      userEvent: "input.paste",
      files: [{ name: "Pasted image 3.png", read: () => reading }],
    });
    const moved = "C:\\Users\\me\\Moved\\README.md";
    mock.fileMode.setSaveDialogResult(moved);
    expect(await m.saveAs(tab.docId)).toBe(true);
    release();
    const out = await pasting;
    expect(out.notInserted).toBe("folder-changed");
    expect(out.inserted).toBeNull();
    expect(getEditor().getText(tab.docId)).not.toContain("Pasted image 3");
    expect(mock.fileMode.exists("C:\\Users\\me\\Moved\\Pasted image 3.png")).toBe(false);
  });

  it("別名で保存：選んだ応答を待っている試行がある間は、使わなかった同じ保存先の登録を消さない", async () => {
    const [first, second] = tabs.tabs;
    if (!first || !second) throw new Error("タブが無い");
    const m = appSaveManager();
    if (!m) throw new Error("保存の管理が無い");
    const target = "C:\\Users\\me\\Other4\\shared.md";
    mock.fileMode.setSaveDialogResult(target);
    const original = mock.invoke.bind(mock);
    let picks = 0;
    let saves = 0;
    let releasePick: () => void = () => {};
    const pickGate = new Promise<void>((resolve) => {
      releasePick = resolve;
    });
    mock.invoke = ((command, args) => {
      if (command === "pick_file_save_path" && ++picks === 1) {
        // B：Rust は選んだ時点で登録する（応答だけを遅らせる）
        const registered = original(command, args);
        return pickGate.then(() => registered);
      }
      if (command === "save_file" && (args as { path?: string }).path === target && ++saves === 1) {
        // A：書き込みに失敗する
        return Promise.reject(new Error("書き込みの失敗"));
      }
      return original(command, args);
    }) as typeof mock.invoke;
    try {
      const b = m.saveAs(second.docId);
      await until(() => picks === 1, "B の選択（登録済み・応答待ち）");
      expect(await m.saveAs(first.docId)).toBe(false);
      await new Promise((r) => setTimeout(r, 20));
      // A は失敗したが、B が応答を待っているので登録は残る
      expect(mock.fileMode.isRegistered(target)).toBe(true);
      releasePick();
      expect(await b).toBe(true);
    } finally {
      mock.invoke = original;
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(tabs.get(second.docId)?.path).toBe(target);
    expect(mock.fileMode.isRegistered(target)).toBe(true);
  });

  it("別名で保存：使わなかった保存先の登録を消している間は、次の保存先の選択を始めない", async () => {
    const [first, second] = tabs.tabs;
    if (!first || !second) throw new Error("タブが無い");
    const m = appSaveManager();
    if (!m) throw new Error("保存の管理が無い");
    const target = "C:\\Users\\me\\Other5\\gone.md";
    mock.fileMode.setSaveDialogResult(target);
    const original = mock.invoke.bind(mock);
    const order: string[] = [];
    let failSave = true;
    let releaseClose: () => void = () => {};
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    mock.invoke = ((command, args) => {
      if (command === "save_file" && (args as { path?: string }).path === target && failSave) {
        failSave = false;
        return Promise.reject(new Error("書き込みの失敗"));
      }
      if (command === "close_file" && (args as { path?: string }).path === target) {
        order.push("close:start");
        return closeGate.then(() => {
          order.push("close:end");
          return original(command, args);
        });
      }
      if (command === "pick_file_save_path") order.push("pick");
      return original(command, args);
    }) as typeof mock.invoke;
    try {
      // A は失敗し、選んだ保存先の登録を消し始める（消す応答を遅らせる）
      expect(await m.saveAs(first.docId)).toBe(false);
      await until(() => order.includes("close:start"), "登録を消し始める");
      // B の選択は、消し終わるまで始まらない
      const b = m.saveAs(second.docId);
      await new Promise((r) => setTimeout(r, 30));
      expect(order.filter((o) => o === "pick")).toHaveLength(1);
      releaseClose();
      expect(await b).toBe(true);
    } finally {
      mock.invoke = original;
    }
    expect(order).toEqual(["pick", "close:start", "close:end", "pick"]);
    expect(tabs.get(second.docId)?.path).toBe(target);
    expect(mock.fileMode.isRegistered(target)).toBe(true);
  });

  it("最後のタブを閉じても空のウィンドウが残り、「ファイルを開く…」「新規作成」が出る", async () => {
    const ctx = sharedShellContext();
    for (const t of [...tabs.tabs]) closeTabNow(ctx, t.docId);
    await until(() => $(".empty") !== null, "空のウィンドウ");
    const buttons = [...target.querySelectorAll<HTMLButtonElement>(".empty button")].map((b) => b.textContent?.trim());
    expect(buttons).toEqual(["ファイルを開く…（Ctrl+O）", "新規作成（Ctrl+N）"]);
    expect(document.activeElement?.textContent?.trim()).toBe("ファイルを開く…（Ctrl+O）");
    // 空のウィンドウの帯にはアプリ名も出さない。ウィンドウのタイトル（タスクバー・Alt+Tab の名前）は「EarlyMD」（U-09。設計書 12.10）
    expect($(".file-name")?.textContent).toBe("");
    expect($(".titlebar .menu-root button")).not.toBeNull();
    expect($(".titlebar button[aria-label='右ペインの開閉']")).not.toBeNull();
    expect(document.title).toBe("EarlyMD");
    expect(lastWindowTitle()).toBe("EarlyMD");
    // 空のウィンドウにはステータスバーを出さない
    expect($(".statusbar")).toBeNull();
    // メニュー：新規作成・ファイルを開く・このアプリについてだけが有効
    $(".menu-root button")?.click();
    flushSync();
    const enabled = [...target.querySelectorAll<HTMLButtonElement>(".menu button")]
      .filter((b) => !b.disabled)
      .map((b) => b.querySelector("span")?.textContent);
    expect(enabled).toEqual(["新規作成", "ファイルを開く…", "このアプリについて"]);
    // 空のウィンドウに頼みが届けばタブが開く
    mock.fileMode.launch(`${DOC}\\README.md`);
    await until(() => tabs.tabs.length === 1 && $(".empty") === null, "タブが開く");
  });

  it("右ペインの開閉はファイルモードの状態に保存し、settings.json（set_settings）には書かない", async () => {
    expect(mock.fileMode.state.layout.rightOpen).toBe(true);
    $(".titlebar button[aria-label='右ペインの開閉']")?.click();
    await until(() => !mock.fileMode.state.layout.rightOpen, "閉じた状態の保存", 3000);
    expect(calls("set_file_mode_state")).toBeGreaterThan(0);
    expect(calls("set_settings")).toBe(0);
  });
});
