// @vitest-environment jsdom
// エディタの右クリックのメニュー（E-10。設計書 12.7.3・12.7.5。CM1）のテスト。実装計画の CM1 の 3〜6・9・11。
// クリップボード・execCommand・通知は差し替える。メニューの部品の中のキー（7）は src/lib/contextMenu/ContextMenu.test.ts。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { history, redo, undo, selectAll } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { createCodeMirrorController, type CodeMirrorEditorController } from "./codemirror";
import { editorContextMenu, editorMenuState, type EditorMenuDeps } from "./contextMenu";
import { attachmentInput, type AttachmentDeps } from "./paste";
import { inlineDecorations } from "./decorators/inline";
import { blockDecorations } from "./decorators/block";
import { taskCheckboxes } from "./widgets/checkbox";
import { readOnlyCompartment, readOnlyExtension } from "./setup";
import { ContextMenuStore, type MenuItemEntry } from "../contextMenu/menuStore.svelte";
import type { ClipboardContent } from "../contextMenu/clipboard";
import { installContextMenuGuard } from "../contextMenu/guard";
import type { NotificationLevel } from "../shell/notifications.svelte";
import { describeError } from "../shell/labels";
import { flushSync, mount, unmount } from "svelte";
import ContextMenu from "../contextMenu/ContextMenu.svelte";
import { parseToEnd, patchLayoutApis, tick } from "./testing/jsdom";

beforeAll(patchLayoutApis);

// ---- 3. 項目の状態 ----

describe("項目の有効・無効（12.7.3 の表）", () => {
  function stateOf(doc: string, opts: { sel?: EditorSelection; readOnly?: boolean; edits?: number; undos?: number } = {}): EditorState {
    let state = EditorState.create({
      doc,
      selection: opts.sel,
      extensions: [history(), EditorState.allowMultipleSelections.of(true), EditorState.readOnly.of(opts.readOnly ?? false)],
    });
    for (let i = 0; i < (opts.edits ?? 0); i++) {
      state = state.update({ changes: { from: 0, insert: "x" }, userEvent: "input.type" }).state;
      // 編集を別の履歴の単位にする
      state = state.update({ annotations: [] }).state;
    }
    for (let i = 0; i < (opts.undos ?? 0); i++) {
      let next: EditorState | null = null;
      undo({ state, dispatch: (tr) => (next = tr.state) });
      if (next) state = next;
    }
    return state;
  }

  it("選択範囲が空・履歴なし：コピー・切り取り・元に戻す・やり直しは無効、貼り付け・すべて選択は有効", () => {
    expect(editorMenuState(stateOf("abc"))).toEqual({
      undo: false,
      redo: false,
      cut: false,
      copy: false,
      paste: true,
      selectAll: true,
    });
  });

  it("選択範囲あり（複数の選択範囲のうち 1 つだけ空でない場合を含む）：切り取り・コピーが有効", () => {
    const one = stateOf("abcdef", { sel: EditorSelection.single(1, 3) });
    expect(editorMenuState(one)).toMatchObject({ cut: true, copy: true });
    const multi = stateOf("abcdef", { sel: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.range(4, 5)]) });
    expect(editorMenuState(multi)).toMatchObject({ cut: true, copy: true });
    const allEmpty = stateOf("abcdef", { sel: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(4)]) });
    expect(editorMenuState(allEmpty)).toMatchObject({ cut: false, copy: false });
  });

  it("元に戻す・やり直しは履歴の有無で決まる", () => {
    expect(editorMenuState(stateOf("abc", { edits: 1 }))).toMatchObject({ undo: true, redo: false });
    expect(editorMenuState(stateOf("abc", { edits: 1, undos: 1 }))).toMatchObject({ undo: false, redo: true });
  });

  it("読み取り専用：本文を変える項目（元に戻す・やり直し・切り取り・貼り付け）は無効。コピー・すべて選択は有効", () => {
    const ro = stateOf("abcdef", { sel: EditorSelection.single(1, 3), readOnly: true });
    expect(editorMenuState(ro)).toEqual({ undo: false, redo: false, cut: false, copy: true, paste: false, selectAll: true });
  });
});

// ---- 画面のある場合 ----

const DOC = "doc-1";
const NOTE = "メモ.md";

interface FakeClipboardData {
  readonly files: File[];
  readonly types: string[];
  getData(type: string): string;
  setData(type: string, value: string): void;
  clearData(): void;
}

/** Ctrl+V・Ctrl+C と同じ形の clipboardData を持つイベント（jsdom には ClipboardEvent・DataTransfer が無い） */
function clipboardEvent(type: "paste" | "copy" | "cut", text = "", files: File[] = []): { event: Event; data: FakeClipboardData } {
  const store = new Map<string, string>();
  if (text !== "") store.set("text/plain", text);
  const data: FakeClipboardData = {
    files,
    get types() {
      return [...store.keys(), ...(files.length > 0 ? ["Files"] : [])];
    },
    getData: (t) => store.get(t) ?? "",
    setData: (t, v) => void store.set(t, v),
    clearData: () => store.clear(),
  };
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: data });
  return { event, data };
}

/** メニューの貼り付けが作るイベント（clipboard.ts の createPasteEvent と同じ中身を、jsdom で作れる形で） */
function fakeCreatePasteEvent(content: ClipboardContent): Event {
  const files = content.image ? [new File([content.image.blob], "image.png", { type: content.image.type })] : [];
  return clipboardEvent("paste", content.text, files).event;
}

interface Fixture {
  ed: CodeMirrorEditorController;
  view: () => EditorView;
  menu: ContextMenuStore;
  notes: { level: NotificationLevel; message: string }[];
  exec: ReturnType<typeof vi.fn<(command: "cut" | "copy") => boolean>>;
  read: ReturnType<typeof vi.fn<() => Promise<ClipboardContent>>>;
  saved: { name: string; size: number; docId?: string }[];
  cleanup: () => void;
}

let current: Fixture | null = null;

afterEach(() => {
  current?.cleanup();
  current = null;
  document.body.innerHTML = "";
});

function setup(text: string, options: { readOnly?: boolean; fileMode?: boolean } = {}): Fixture {
  const menu = new ContextMenuStore();
  const notes: Fixture["notes"] = [];
  const saved: Fixture["saved"] = [];
  const exec = vi.fn<(command: "cut" | "copy") => boolean>(() => true);
  const read = vi.fn<() => Promise<ClipboardContent>>(() => Promise.resolve({ text: "", image: null }));
  const menuDeps: EditorMenuDeps = {
    menu,
    execCommand: (c) => exec(c),
    readClipboard: () => read(),
    createPasteEvent: fakeCreatePasteEvent,
    notify: (level, message) => notes.push({ level, message }),
  };
  let ed: CodeMirrorEditorController | null = null;
  const attachmentDeps: AttachmentDeps = {
    editor: () => {
      if (!ed) throw new Error("エディタがありません");
      return ed;
    },
    save: (name, bytes) => {
      saved.push({ name, size: bytes.length });
      return Promise.resolve(`attachments/${name}`);
    },
    notify: (level, message) => notes.push({ level, message }),
    vaultGeneration: () => 1,
    switching: () => false,
    pathOf: () => NOTE,
    describeError,
    ...(options.fileMode
      ? {
          saveFor: (docId: string, name: string, bytes: Uint8Array) => {
            saved.push({ name, size: bytes.length, docId });
            return Promise.resolve(name);
          },
          linkFor: (s: string) => `![](${encodeURI(s)})`,
          reject: () => null,
        }
      : {}),
  };
  ed = createCodeMirrorController(undefined, {
    decorations: [
      inlineDecorations(),
      blockDecorations(),
      taskCheckboxes(),
      attachmentInput(() => attachmentDeps),
      editorContextMenu(() => menuDeps),
    ],
  });
  const parent = document.createElement("div");
  document.body.append(parent);
  const unmount = ed.mount(parent);
  ed.openDocument(DOC, { text, path: NOTE, readOnly: options.readOnly ?? false });
  ed.showDocument(DOC);
  const controller = ed;
  const view = (): EditorView => {
    const v = controller.view;
    if (!v) throw new Error("画面がありません");
    return v;
  };
  // 開いたときの解析は実時間の上限までしか進まないので、文末まで進めて装飾を作り直す（TF1）
  parseToEnd(view());
  const f: Fixture = { ed: controller, view, menu, notes, exec, read, saved, cleanup: unmount };
  current = f;
  return f;
}

function contextMenuEvent(x = 10, y = 10): MouseEvent {
  return new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 });
}

function key(k: string, mods: { shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean } = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...mods });
}

function items(menu: ContextMenuStore): MenuItemEntry[] {
  return (menu.current?.items ?? []).filter((e): e is MenuItemEntry => e.kind === "item");
}

function enabledIds(menu: ContextMenuStore): string[] {
  return items(menu)
    .filter((i) => !i.disabled)
    .map((i) => i.id);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await tick();
}

/** 右クリックで開く（posAtCoords は jsdom で求まらないので、位置を渡す） */
function openAt(f: Fixture, pos: number | null, target: Element = f.view().contentDOM): MouseEvent {
  const spy = vi.spyOn(f.view(), "posAtCoords").mockReturnValue(pos as number);
  const e = contextMenuEvent();
  target.dispatchEvent(e);
  spy.mockRestore();
  return e;
}

// ---- 6. 開き方 ----

describe("開き方", () => {
  it("本文の右クリックでメニューが出て、contextmenu が取り消される。項目は 6 つで、表示・キーの表示は設計どおり", () => {
    const f = setup("あいう\nえお");
    const e = openAt(f, 1);
    expect(e.defaultPrevented).toBe(true);
    expect(f.menu.current?.label).toBe("編集のメニュー");
    expect(items(f.menu).map((i) => [i.label, i.shortcut])).toEqual([
      ["元に戻す", "Ctrl+Z"],
      ["やり直し", "Ctrl+Y"],
      ["切り取り", "Ctrl+X"],
      ["コピー", "Ctrl+C"],
      ["貼り付け", "Ctrl+V"],
      ["すべて選択", "Ctrl+A"],
    ]);
    expect(f.menu.current?.items.map((i) => i.kind)).toEqual([
      "item",
      "item",
      "separator",
      "item",
      "item",
      "item",
      "separator",
      "item",
    ]);
    expect(enabledIds(f.menu)).toEqual(["paste", "selectAll"]);
  });

  it("表・チェックボックス・ブロックの画像・コードブロック（部品の ignoreEvent が true でも）、行の余白・本文の下でも出る", () => {
    const doc = ["| a | b |", "|---|---|", "| 1 | 2 |", "", "- [ ] やること", "", "![](https://example.invalid/x.png)", "", "```js", "let a = 1;", "```", "", "最後"].join("\n");
    const f = setup(doc);
    const view = f.view();
    view.dispatch({ selection: { anchor: doc.length } });
    const targets: [string, Element | null][] = [
      ["表", view.contentDOM.querySelector(".cm-lp-table")],
      ["チェックボックス", view.contentDOM.querySelector(".cm-lp-task")],
      ["ブロックの画像", view.contentDOM.querySelector(".cm-lp-image")],
      ["コードブロック", view.contentDOM.querySelector(".cm-lp-codeblock")],
      ["本文の外（エディタ全体・スクロールの領域）", view.scrollDOM],
      ["エディタの一番外", view.dom],
    ];
    for (const [name, el] of targets) {
      expect(el, name).not.toBeNull();
      if (!el) continue;
      f.menu.close("dismiss");
      const e = openAt(f, null, el);
      expect(e.defaultPrevented, name).toBe(true);
      expect(f.menu.current?.label, name).toBe("編集のメニュー");
    }
  });

  it("検索パネルの中では出ない（入力欄でない所は guard が取り消す）", () => {
    const f = setup("abc");
    const panel = document.createElement("div");
    panel.className = "cm-panels";
    const inner = document.createElement("span");
    panel.append(inner);
    f.view().dom.append(panel);
    const e = openAt(f, null, inner);
    expect(f.menu.current).toBeNull();
    expect(e.defaultPrevented).toBe(false);
  });

  it("IME の変換中は右クリック・キーで開かない（contextmenu は取り消す）", () => {
    const f = setup("abc");
    const spy = vi.spyOn(f.view(), "composing", "get").mockReturnValue(true);
    const e = openAt(f, 1);
    expect(e.defaultPrevented).toBe(true);
    f.view().contentDOM.dispatchEvent(key("ContextMenu"));
    expect(f.menu.current).toBeNull();
    spy.mockRestore();
  });

  it("選択範囲の外の右クリックではカーソルがその位置へ動き、中では選択範囲が保たれる", () => {
    const f = setup("abcdefgh");
    f.view().dispatch({ selection: { anchor: 2, head: 5 } });
    openAt(f, 3);
    expect(f.view().state.selection.main).toMatchObject({ from: 2, to: 5 });
    expect(enabledIds(f.menu)).toContain("copy");
    openAt(f, 7);
    expect(f.view().state.selection.main).toMatchObject({ from: 7, to: 7 });
    expect(enabledIds(f.menu)).not.toContain("copy");
  });

  it("アプリケーションキー・Shift+F10 で開く。Ctrl・Alt 付きの F10・ただの F10 では開かない", () => {
    const f = setup("abc");
    for (const [k, mods, opens] of [
      ["F10", { shiftKey: true, ctrlKey: true }, false],
      ["F10", { shiftKey: true, altKey: true }, false],
      ["F10", {}, false],
      ["ContextMenu", { ctrlKey: true }, false],
      ["ContextMenu", {}, true],
      ["F10", { shiftKey: true }, true],
    ] as const) {
      f.menu.close("dismiss");
      const e = key(k, mods);
      f.view().contentDOM.dispatchEvent(e);
      expect(f.menu.isOpen(), `${k} ${JSON.stringify(mods)}`).toBe(opens);
      expect(e.defaultPrevented).toBe(opens);
    }
  });

  it("別のメニューを開くと前のメニューは閉じる（2 つ重ねて開かない）", () => {
    const f = setup("abc");
    const closed: string[] = [];
    f.menu.open({ items: [], x: 0, y: 0, label: "ほか", onClose: (r) => closed.push(r) });
    openAt(f, 1);
    expect(closed).toEqual(["replaced"]);
    expect(f.menu.current?.label).toBe("編集のメニュー");
  });

  it("エディタが inert（読み込み中・引き継ぎ中）なら開かない", () => {
    const f = setup("abc");
    f.view().dom.parentElement?.setAttribute("inert", "");
    openAt(f, 1);
    f.view().contentDOM.dispatchEvent(key("ContextMenu"));
    expect(f.menu.current).toBeNull();
  });

  it("前面のノートが変わる（状態の差し替え）・エディタがスクロールすると閉じる", () => {
    const f = setup("abc");
    f.ed.openDocument("doc-2", { text: "別", path: "別.md", readOnly: false });
    openAt(f, 1);
    f.ed.showDocument("doc-2");
    expect(f.menu.current).toBeNull();
    openAt(f, 0);
    f.view().scrollDOM.dispatchEvent(new Event("scroll"));
    expect(f.menu.current).toBeNull();
  });

  it("guard（画面全体の泡立ちの段階の取り消し）があっても、エディタの受け手が先に呼ばれる", () => {
    const remove = installContextMenuGuard(window);
    try {
      const f = setup("abc");
      const e = openAt(f, 1);
      expect(e.defaultPrevented).toBe(true);
      expect(f.menu.current?.label).toBe("編集のメニュー");
    } finally {
      remove();
    }
  });
});

// ---- 4. 実行 ----

describe("実行", () => {
  it("元に戻す・やり直し・すべて選択は、Ctrl+Z・Ctrl+Y・Ctrl+A と同じ関数で同じ結果になる", async () => {
    const f = setup("abc");
    const view = f.view();
    view.dispatch({ changes: { from: 3, insert: "d" }, userEvent: "input.type" });
    // 比べる相手：同じ状態に同じコマンドを当てた結果
    const expectAfter = (cmd: typeof undo): string => {
      let out = "";
      cmd({ state: view.state, dispatch: (tr) => (out = tr.state.doc.toString()) });
      return out;
    };
    const undone = expectAfter(undo);
    openAt(f, 0);
    await f.menu.activate("undo");
    expect(view.state.doc.toString()).toBe(undone);
    const redone = expectAfter(redo);
    openAt(f, 0);
    await f.menu.activate("redo");
    expect(view.state.doc.toString()).toBe(redone);
    let selected = EditorSelection.single(0);
    selectAll({ state: view.state, dispatch: (tr) => (selected = tr.state.selection) });
    openAt(f, 0);
    await f.menu.activate("selectAll");
    expect(view.state.selection.eq(selected)).toBe(true);
    expect(document.activeElement).toBe(view.contentDOM);
  });

  it("切り取り・コピーは execCommand を呼ぶ。false なら知らせを出す", async () => {
    const f = setup("abcdef");
    f.view().dispatch({ selection: { anchor: 1, head: 3 } });
    openAt(f, 2);
    await f.menu.activate("copy");
    expect(f.exec).toHaveBeenLastCalledWith("copy");
    openAt(f, 2);
    await f.menu.activate("cut");
    expect(f.exec).toHaveBeenLastCalledWith("cut");
    expect(f.notes).toEqual([]);
    f.exec.mockReturnValue(false);
    openAt(f, 2);
    await f.menu.activate("copy");
    openAt(f, 2);
    await f.menu.activate("cut");
    expect(f.notes.map((n) => n.message)).toEqual([
      "コピーできませんでした。Ctrl+C を使ってください",
      "切り取れませんでした。Ctrl+X を使ってください",
    ]);
  });

  it("実行するときに読み取り専用になっていた・前面のノートが変わっていた・IME の変換中なら何もしない", async () => {
    const f = setup("abcdef");
    const view = f.view();
    view.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    view.dispatch({ selection: { anchor: 1, head: 3 } });

    // 読み取り専用
    openAt(f, 2);
    const runUndo = items(f.menu).find((i) => i.id === "undo");
    view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(true)) });
    f.menu.close("dismiss");
    await runUndo?.run(0);
    expect(view.state.doc.toString()).toBe("xabcdef");
    view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(false)) });

    // IME の変換中
    openAt(f, 2);
    const runCut = items(f.menu).find((i) => i.id === "cut");
    const spy = vi.spyOn(view, "composing", "get").mockReturnValue(true);
    f.menu.close("dismiss");
    await runCut?.run(0);
    spy.mockRestore();
    expect(f.exec).not.toHaveBeenCalled();

    // 前面のノートが変わった
    openAt(f, 2);
    const runCopy = items(f.menu).find((i) => i.id === "copy");
    f.ed.openDocument("doc-2", { text: "別のノート", path: "別.md", readOnly: false });
    f.ed.showDocument("doc-2");
    f.view().dispatch({ selection: { anchor: 0, head: 2 } });
    await runCopy?.run(0);
    expect(f.exec).not.toHaveBeenCalled();
  });
});

// ---- 5. 貼り付け ----

describe("貼り付け（12.7.5）", () => {
  /** Ctrl+V（同じ clipboardData）の結果と、メニューの貼り付けの結果を比べる */
  async function compareWithCtrlV(doc: string, sel: EditorSelection, content: ClipboardContent): Promise<void> {
    const viaKey = setup(doc);
    viaKey.view().dispatch({ selection: sel });
    viaKey.view().contentDOM.dispatchEvent(fakeCreatePasteEvent(content));
    await settle();
    const keyDoc = viaKey.view().state.doc.toString();
    const keySel = viaKey.view().state.selection;
    undo(viaKey.view());
    const keyUndone = viaKey.view().state.doc.toString();
    viaKey.cleanup();

    const viaMenu = setup(doc);
    viaMenu.read.mockResolvedValue(content);
    viaMenu.view().dispatch({ selection: sel });
    openAt(viaMenu, sel.main.head);
    await viaMenu.menu.activate("paste");
    await settle();
    expect(viaMenu.view().state.doc.toString()).toBe(keyDoc);
    expect(viaMenu.view().state.selection.eq(keySel)).toBe(true);
    undo(viaMenu.view());
    expect(viaMenu.view().state.doc.toString()).toBe(keyUndone);
    expect(viaMenu.notes).toEqual([]);
  }

  it("(a) 文字列だけ：Ctrl+V と同じ文書・カーソル位置・元に戻すの単位になる（複数行・選択範囲の置き換え）", async () => {
    await compareWithCtrlV("あいう\nえお", EditorSelection.single(1), { text: "一行目\n二行目", image: null });
    await compareWithCtrlV("abcdef", EditorSelection.single(1, 4), { text: "X", image: null });
  });

  it("(a) 複数の選択範囲を渡した場合も Ctrl+V と同じ（アプリのエディタは複数の選択範囲を有効にしていないので、主の範囲にまとまる）", async () => {
    const multi = EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.cursor(4)], 1);
    await compareWithCtrlV("abcdef", multi, { text: "一\n二", image: null });
  });

  it("(a) 行ごとのコピー（選択範囲が空の Ctrl+C）の貼り付けも Ctrl+V と同じ", async () => {
    // CodeMirror の copy の処理で、行ごとのコピーの文字列を覚えさせる
    const f = setup("一行目\n二行目");
    f.view().focus();
    f.view().dispatch({ selection: { anchor: 1 } });
    // jsdom では DOM の選択範囲の観測が自動で進まないので、CodeMirror に読ませる
    document.dispatchEvent(new Event("selectionchange"));
    await tick();
    const { event, data } = clipboardEvent("copy");
    f.view().contentDOM.dispatchEvent(event);
    const copied = data.getData("text/plain");
    expect(copied).toBe("一行目");
    f.cleanup();
    await compareWithCtrlV("一行目\n二行目", EditorSelection.single(5), { text: copied, image: null });
  });

  it("(b) 画像だけ：Ctrl+V と同じく添付として保存してリンクが入る", async () => {
    const f = setup("あいう");
    f.read.mockResolvedValue({ text: "", image: { blob: new Blob([new Uint8Array([1, 2, 3, 4])]), type: "image/png" } });
    f.view().dispatch({ selection: { anchor: 3 } });
    openAt(f, 3);
    await f.menu.activate("paste");
    await settle();
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]?.name).toMatch(/^Pasted image \d{14}\.png$/);
    expect(f.saved[0]?.size).toBe(4);
    expect(f.view().state.doc.toString()).toMatch(/^あいう!\[\[attachments\/Pasted image \d{14}\.png\]\]$/);
  });

  it("(c) 文字列と画像：文字列だけが入る", async () => {
    const f = setup("");
    f.read.mockResolvedValue({ text: "セル", image: { blob: new Blob([new Uint8Array([1])]), type: "image/png" } });
    openAt(f, 0);
    await f.menu.activate("paste");
    await settle();
    expect(f.view().state.doc.toString()).toBe("セル");
    expect(f.saved).toEqual([]);
  });

  it("(d) どちらも無い：何も変わらず、Ctrl+V を案内する", async () => {
    const f = setup("abc");
    openAt(f, 0);
    await f.menu.activate("paste");
    await settle();
    expect(f.view().state.doc.toString()).toBe("abc");
    expect(f.notes).toEqual([
      {
        level: "info",
        message: "貼り付けられる文字・画像がクリップボードにありません（エクスプローラーでコピーしたファイルなどは Ctrl+V で貼り付けてください）",
      },
    ]);
  });

  it("(e) 読み取りの失敗：何も変わらず知らせる", async () => {
    const f = setup("abc");
    f.read.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    openAt(f, 0);
    await f.menu.activate("paste");
    await settle();
    expect(f.view().state.doc.toString()).toBe("abc");
    expect(f.notes.map((n) => n.message)).toEqual(["クリップボードを読み取れませんでした。Ctrl+V で貼り付けてください"]);
  });

  it("(f) 読む間に読み取り専用になった・前面のノートが変わった・IME の変換が始まった：何もしない", async () => {
    for (const change of ["readOnly", "switch", "composing"] as const) {
      const f = setup("abc");
      let resolve: (c: ClipboardContent) => void = () => {};
      f.read.mockReturnValue(new Promise((r) => (resolve = r)));
      openAt(f, 0);
      const done = f.menu.activate("paste");
      let spy: { mockRestore(): void } | null = null;
      if (change === "readOnly") f.view().dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(true)) });
      if (change === "switch") {
        f.ed.openDocument("doc-2", { text: "別", path: "別.md", readOnly: false });
        f.ed.showDocument("doc-2");
      }
      if (change === "composing") spy = vi.spyOn(f.view(), "composing", "get").mockReturnValue(true);
      resolve({ text: "X", image: null });
      await done;
      await settle();
      spy?.mockRestore();
      expect(f.view().state.doc.toString(), change).toBe(change === "switch" ? "別" : "abc");
      expect(f.notes, change).toEqual([]);
      f.cleanup();
    }
  });

  it("(g) 読み取り専用のノートでは貼り付けが無効で、読み取りも呼ばれない", async () => {
    const f = setup("abc", { readOnly: true });
    openAt(f, 0);
    expect(enabledIds(f.menu)).toEqual(["selectAll"]);
    await f.menu.activate("paste");
    expect(f.read).not.toHaveBeenCalled();
  });

  it("11. ファイルモード：画像の貼り付けはファイルモードの経路（save_file_attachment と標準の Markdown のリンク）になる", async () => {
    const f = setup("", { fileMode: true });
    f.read.mockResolvedValue({ text: "", image: { blob: new Blob([new Uint8Array([9, 9])]), type: "image/png" } });
    openAt(f, 0);
    await f.menu.activate("paste");
    await settle();
    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]?.docId).toBe(DOC);
    expect(f.view().state.doc.toString()).toMatch(/^!\[\]\(Pasted%20image%20\d{14}\.png\)$/);
  });
});

// ---- 読み取りを待つ間の取りやめ ----

describe("貼り付けの読み取りを待つ間に利用者がほかの操作をしたら、その貼り付けは何もしない", () => {
  interface Deferred {
    resolve(c: ClipboardContent): void;
    reject(e: unknown): void;
  }

  /** 読み取りを止めておいて、メニューの貼り付けを始める */
  function startPaste(f: Fixture): { deferred: Deferred; done: Promise<void> } {
    const deferred: Deferred = { resolve: () => {}, reject: () => {} };
    f.read.mockReturnValueOnce(
      new Promise<ClipboardContent>((resolve, reject) => {
        deferred.resolve = resolve;
        deferred.reject = reject;
      }),
    );
    openAt(f, f.view().state.selection.main.head);
    const done = f.menu.activate("paste");
    return { deferred, done };
  }

  async function finish(p: { deferred: Deferred; done: Promise<void> }, text = "古い貼り付け"): Promise<void> {
    p.deferred.resolve({ text, image: null });
    await p.done;
    await settle();
  }

  it("ほかの入力欄へフォーカスを移した：本文は変わらず、フォーカスも取り戻さない", async () => {
    const f = setup("abc");
    const input = document.createElement("input");
    document.body.append(input);
    const p = startPaste(f);
    expect(document.activeElement).toBe(f.view().contentDOM);
    input.focus();
    await finish(p);
    expect(f.view().state.doc.toString()).toBe("abc");
    expect(document.activeElement).toBe(input);
    expect(f.notes).toEqual([]);
  });

  it("ウィンドウがフォーカスを失った：何もしない", async () => {
    const f = setup("abc");
    const p = startPaste(f);
    window.dispatchEvent(new Event("blur"));
    await finish(p);
    expect(f.view().state.doc.toString()).toBe("abc");
  });

  it("同じエディタで選択範囲を変えた・入力した：古い貼り付けで上書きしない", async () => {
    const f = setup("ABCDE");
    f.view().dispatch({ selection: { anchor: 1, head: 3 } });
    const p1 = startPaste(f);
    f.view().dispatch({ selection: { anchor: 4 } });
    await finish(p1);
    expect(f.view().state.doc.toString()).toBe("ABCDE");
    expect(f.view().state.selection.main.head).toBe(4);

    f.view().dispatch({ selection: { anchor: 1, head: 3 } });
    const p2 = startPaste(f);
    f.view().dispatch({ changes: { from: 1, to: 3, insert: "x" }, selection: { anchor: 2 }, userEvent: "input.type" });
    await finish(p2);
    expect(f.view().state.doc.toString()).toBe("AxDE");
  });

  it("選択範囲を動かして元の位置へ戻した・入力して元に戻した：古い貼り付けを再開しない", async () => {
    const f = setup("abc");
    f.view().dispatch({ selection: { anchor: 1 } });
    const p1 = startPaste(f);
    f.view().dispatch({ selection: { anchor: 2 } });
    f.view().dispatch({ selection: { anchor: 1 } });
    await finish(p1, "X");
    expect(f.view().state.doc.toString()).toBe("abc");

    const p2 = startPaste(f);
    f.view().dispatch({ changes: { from: 1, insert: "y" }, userEvent: "input.type" });
    undo(f.view());
    expect(f.view().state.doc.toString()).toBe("abc");
    f.view().dispatch({ selection: { anchor: 1 } });
    await finish(p2, "X");
    expect(f.view().state.doc.toString()).toBe("abc");
  });

  it("同じ位置の選択範囲を設定し直しただけ（フォーカスを戻したときの同期など）なら、そのまま貼り付ける", async () => {
    const f = setup("abc");
    f.view().dispatch({ selection: { anchor: 1 } });
    const p = startPaste(f);
    f.view().dispatch({ selection: EditorSelection.single(1) });
    f.view().dispatch({ selection: EditorSelection.create([EditorSelection.cursor(1, 0, undefined, 5)]) });
    await finish(p, "X");
    expect(f.view().state.doc.toString()).toBe("aXbc");
  });

  it("次の貼り付けを始めた：後の貼り付けだけが入る", async () => {
    const f = setup("");
    const first = startPaste(f);
    const second = startPaste(f);
    await finish(second, "後");
    await finish(first, "先");
    expect(f.view().state.doc.toString()).toBe("後");
  });

  it("一度読み取り専用になってから戻った：何もしない（今の状態だけで判断しない）", async () => {
    const f = setup("abc");
    const p = startPaste(f);
    f.view().dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(true)) });
    f.view().dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(false)) });
    await finish(p);
    expect(f.view().state.doc.toString()).toBe("abc");
  });

  it("読み込み直し（同じタブの中で本文を差し替え、読み取り専用を経て戻す）：何もしない", async () => {
    const f = setup("abc");
    const p = startPaste(f);
    f.ed.replaceDocument(DOC, { text: "abc", readOnly: true });
    f.ed.replaceDocument(DOC, { text: "abc", readOnly: false });
    await finish(p);
    expect(f.view().state.doc.toString()).toBe("abc");
  });

  it("IME の変換が始まって終わった：何もしない", async () => {
    const f = setup("abc");
    const p = startPaste(f);
    f.view().contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    f.view().contentDOM.dispatchEvent(new Event("compositionend", { bubbles: true }));
    await finish(p);
    expect(f.view().state.doc.toString()).toBe("abc");
  });

  it("読み取りに失敗しても、取りやめた後なら知らせない", async () => {
    const f = setup("abc");
    const input = document.createElement("input");
    document.body.append(input);
    const p = startPaste(f);
    input.focus();
    p.deferred.reject(new DOMException("denied", "NotAllowedError"));
    await p.done;
    await settle();
    expect(f.notes).toEqual([]);
  });

  it("何も起きなければ、待った後に貼り付ける", async () => {
    const f = setup("abc");
    f.view().dispatch({ selection: { anchor: 3 } });
    const p = startPaste(f);
    await finish(p, "d");
    expect(f.view().state.doc.toString()).toBe("abcd");
  });
});

// ---- 7. 部品と本物のエディタを合わせて ----

describe("メニューの部品と本物のエディタ", () => {
  let app: ReturnType<typeof mount> | null = null;

  afterEach(() => {
    if (app) void unmount(app);
    app = null;
  });

  async function mountMenu(f: Fixture): Promise<void> {
    const target = document.createElement("div");
    document.body.append(target);
    app = mount(ContextMenu, { target, props: { store: f.menu } });
    await settle();
  }

  async function openWithKey(f: Fixture): Promise<HTMLElement> {
    f.view().focus();
    f.view().contentDOM.dispatchEvent(key("ContextMenu"));
    flushSync();
    await settle();
    const menu = document.querySelector<HTMLElement>("[role='menu']");
    if (!menu) throw new Error("メニューがありません");
    return menu;
  }

  function press(k: string): void {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    flushSync();
  }

  it("Esc・Tab で閉じるとエディタへフォーカスが戻り、選択範囲は開く前のまま", async () => {
    const f = setup("abcdef");
    await mountMenu(f);
    for (const k of ["Escape", "Tab"]) {
      f.view().dispatch({ selection: { anchor: 1, head: 4 } });
      const menu = await openWithKey(f);
      expect(menu.contains(document.activeElement), k).toBe(true);
      press(k);
      await settle();
      expect(document.querySelector("[role='menu']"), k).toBeNull();
      expect(document.activeElement, k).toBe(f.view().contentDOM);
      expect(f.view().state.selection.main, k).toMatchObject({ from: 1, to: 4 });
    }
  });

  it("Enter・Space で実行するとエディタへフォーカスが戻る（すべて選択・コピー）", async () => {
    const f = setup("abcdef");
    await mountMenu(f);
    f.view().dispatch({ selection: { anchor: 1, head: 2 } });
    await openWithKey(f);
    // 最初の有効な項目は「切り取り」（元に戻す・やり直しは履歴が無いので無効）
    expect((document.activeElement as HTMLElement).dataset.itemId).toBe("cut");
    press("End");
    expect((document.activeElement as HTMLElement).dataset.itemId).toBe("selectAll");
    press("Enter");
    await settle();
    expect(document.activeElement).toBe(f.view().contentDOM);
    expect(f.view().state.selection.main).toMatchObject({ from: 0, to: 6 });

    await openWithKey(f);
    press("ArrowDown");
    expect((document.activeElement as HTMLElement).dataset.itemId).toBe("copy");
    press(" ");
    await settle();
    expect(f.exec).toHaveBeenLastCalledWith("copy");
    expect(document.activeElement).toBe(f.view().contentDOM);
  });

  it("前面のノートが変わって閉じた後も、同じエディタの新しい拡張から開き直せる", async () => {
    const f = setup("abc");
    await mountMenu(f);
    f.ed.openDocument("doc-2", { text: "二つ目", path: "二.md", readOnly: false });
    await openWithKey(f);
    f.ed.showDocument("doc-2");
    flushSync();
    expect(document.querySelector("[role='menu']")).toBeNull();
    await openWithKey(f);
    expect(f.menu.current?.label).toBe("編集のメニュー");
    press("End");
    press("Enter");
    await settle();
    expect(f.view().state.selection.main).toMatchObject({ from: 0, to: 3 });
    expect(f.view().state.doc.toString()).toBe("二つ目");
  });
});
