// @vitest-environment jsdom
// 名前変更・移動時のタブの付け替えと、保存処理との調停（E8 の完了条件。設計書 8.2・11.4 の 3、契約 frontend.md 2.5、ipc.md 3.5）。
// 「保存中・未保存・競合中（と読み込み中・消失中・保存失敗中）のノートと、その親フォルダを移動しても、未保存の内容が
// 失われず、正しい場所に保存される」ことを、E2 の移動の操作（relocateEntry）・E6 の保存管理（SaveManager）の実物と、
// IPC のモック（MockBackend。応答の時点は DeferredBackend で操る）・エディタのスタブをつないで確かめる。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StubEditorController } from "../editor/stub";
import { SaveManager } from "../editor/save/manager";
import { SaveNoticeStore } from "../editor/save/notices.svelte";
import type {
  ConflictChoice,
  ConflictRequest,
  MissingChoice,
  MissingRequest,
  SaveUi,
  UnsavedChoice,
} from "../editor/save/types";
import type { CommandName, VaultPath } from "../ipc/generated/contract";
import { ipc, onEvent, setIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import { relocateEntry, type FileOpsContext } from "../panes/fileTree/fileOps";
import { DeferredBackend } from "../panes/fileTree/testing/deferredBackend";
import { FileTreeStore } from "../panes/fileTree/treeState.svelte";
import { openNote } from "../shell/openNote";
import { activateTab, closeTabNow, frontDocId } from "../shell/tabActions";
import { DocumentsStore, displayStatus, hasUnsavedChanges, type DocState } from "../stores/documents.svelte";
import { resetWorkspace } from "../stores/relocate";
import { TabsStore, type DocId } from "../stores/tabs.svelte";
import { moveEntry } from "./retarget";

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

/** 決めておいた答えを返す画面の偽物。 */
class FakeUi implements SaveUi {
  conflictAnswers: ConflictChoice[] = [];
  missingAnswers: MissingChoice[] = [];
  readonly conflicts: ConflictRequest[] = [];
  readonly missings: MissingRequest[] = [];

  askConflict(r: ConflictRequest): Promise<ConflictChoice> {
    this.conflicts.push(r);
    return Promise.resolve(this.conflictAnswers.shift() ?? "later");
  }
  askMissing(r: MissingRequest): Promise<MissingChoice> {
    this.missings.push(r);
    return Promise.resolve(this.missingAnswers.shift() ?? "later");
  }
  askUnsaved(): Promise<UnsavedChoice> {
    return Promise.resolve("cancel");
  }
  askPath(): Promise<VaultPath | null> {
    return Promise.resolve(null);
  }
}

const NOTE = "仕事/会議.md";
const NOTE_TEXT = "# 会議\n";

class Fixture {
  readonly mock = new MockBackend({
    root: "C:\\v",
    files: {
      [NOTE]: NOTE_TEXT,
      "仕事/資料.md": "資料\n",
      "メモ.md": "メモ\n",
      "空": null,
    },
    autoIndex: false,
  });
  readonly backend = new DeferredBackend(this.mock);
  readonly tabs = new TabsStore();
  readonly documents = new DocumentsStore();
  readonly editor = new StubEditorController();
  readonly tree = new FileTreeStore();
  readonly ui = new FakeUi();
  readonly notes: { level: string; message: string }[] = [];
  readonly manager: SaveManager;
  readonly ctx: FileOpsContext;

  constructor() {
    const notify = (level: string, message: string) => {
      this.notes.push({ level, message });
    };
    this.manager = new SaveManager({
      tabs: this.tabs,
      documents: this.documents,
      editor: this.editor,
      saveNote: (args) => ipc.saveNote(args),
      readNote: (path) => ipc.readNote(path),
      notify,
      ui: this.ui,
      notices: new SaveNoticeStore(),
      closeTab: (docId) => closeTabNow(this.ctx, docId),
      frontDocId: () => frontDocId(this.ctx),
      vaultSession: () => this.mock.session,
    });
    this.ctx = {
      tabs: this.tabs,
      documents: this.documents,
      editor: this.editor,
      readNote: (path) => ipc.readNote(path),
      notify,
      tree: this.tree,
      ask: () => Promise.resolve(true),
      confirmLeave: () => Promise.resolve(true),
      vaultOpen: () => true,
      onRetargeted: (note) => this.manager.handleRetargeted(note.docId, note.moved),
    };
  }

  async init(): Promise<void> {
    setIpcBackend(this.backend);
    const opened = await this.mock.invoke("open_vault", { path: "C:\\v" });
    this.mock.completeIndexing();
    this.tree.reset(opened.entries);
    this.manager.attach();
    await onEvent("vault-changed", (p) => {
      this.tree.applyChanges(p.changes);
      this.manager.handleVaultChanged(p);
    });
  }

  async open(path: VaultPath): Promise<DocId> {
    const r = await openNote(path, undefined, this.ctx);
    if (!r.ok) throw new Error(`開けません：${path}`);
    return r.docId;
  }

  /** 利用者の入力（先頭に挿入する）。 */
  type(docId: DocId, insert: string): void {
    this.editor.simulateInput(docId, [{ from: 0, to: 0, insert }]);
  }

  doc(docId: DocId): DocState {
    return must(this.documents.get(docId));
  }

  text(docId: DocId): string {
    return must(this.editor.getText(docId));
  }

  /** save_note を呼んだパス（呼んだ順）。 */
  savedPaths(): VaultPath[] {
    return this.mock.calls.filter((c) => c.command === "save_note").map((c) => (c.args as { path: VaultPath }).path);
  }

  called(command: CommandName): boolean {
    return this.mock.calls.some((c) => c.command === command);
  }

  errors(): string[] {
    return this.notes.filter((n) => n.level === "error").map((n) => n.message);
  }

  /** ディスクの今の指紋。 */
  async diskFingerprint(path: VaultPath) {
    return (await this.mock.invoke("read_note", { path })).fingerprint;
  }
}

let f: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  f = new Fixture();
  await f.init();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 待っている Promise・タイマーを進める。 */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

/** 移動の対象：ノートそのものと、その親フォルダ。to は移動後のノートのパス。 */
const MOVES = [
  { label: "ノート", from: NOTE, dest: "空/議事録.md", to: "空/議事録.md" },
  { label: "親フォルダ", from: "仕事", dest: "空/仕事", to: "空/仕事/会議.md" },
] as const;

describe.each(MOVES)("$label を移動しても、未保存の内容が失われず、移動後の場所に保存される", ({ from, dest, to }) => {
  const move = () => relocateEntry(from, dest, "move", f.ctx);

  it("未保存：同じタブのまま付け替え、2 秒後の自動保存は移動後のパスに書く", async () => {
    const a = await f.open(NOTE);
    f.type(a, "x");
    expect(await move()).toEqual({ ok: true, to: dest });
    // 付け替え：タブ・保存状態・エディタのパス。DocId と未保存の内容は保つ
    expect(f.tabs.get(a)?.path).toBe(to);
    expect(f.doc(a).path).toBe(to);
    expect(f.editor.getPath(a)).toBe(to);
    expect(f.text(a)).toBe("x# 会議\n");
    expect(displayStatus(f.doc(a))).toBe("dirty");
    expect(f.doc(a).heldBy).toBeNull();
    expect(f.tabs.reservationsTouching(from)).toHaveLength(0);
    // 保存の基準は移動後の指紋（移動で更新日時が変わっても競合にしない）
    expect(f.doc(a).fingerprint).toEqual(await f.diskFingerprint(to));
    expect(f.savedPaths()).toEqual([]);
    await tick(2000);
    expect(f.savedPaths()).toEqual([to]);
    expect(f.mock.fileText(to)).toBe("x# 会議\n");
    expect(f.mock.exists(NOTE)).toBe(false);
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.ui.conflicts).toHaveLength(0);
    expect(f.errors()).toEqual([]);
  });

  it("保存中：実行中の保存の終わりを待ってから移動し、保存中・移動中の入力は移動後のパスに保存する", async () => {
    const a = await f.open(NOTE);
    f.type(a, "1");
    f.backend.hold("save_note", { beforeRun: true });
    const saving = f.manager.saveFront();
    await f.backend.waitForHeld("save_note");
    expect(f.doc(a).phase).toBe("saving");
    const op = move();
    await tick();
    // 保存が終わるまで移動しない（書き込みの途中でファイルを動かさない）
    expect(f.called("rename_entry")).toBe(false);
    f.type(a, "2"); // 保存中の入力
    f.backend.hold("rename_entry", { beforeRun: true });
    f.backend.release("save_note");
    await f.backend.waitForHeld("rename_entry");
    // 最初の保存は移動前のパスに終わっている。移動の間は次の保存を始めない
    expect(f.mock.fileText(NOTE)).toBe("1# 会議\n");
    f.type(a, "3"); // 移動中の入力
    await tick(3000);
    expect(f.savedPaths()).toEqual([NOTE]);
    f.backend.release("rename_entry");
    expect(await op).toEqual({ ok: true, to: dest });
    await saving;
    await tick(2000);
    expect(f.savedPaths()).toEqual([NOTE, to]);
    expect(f.mock.fileText(to)).toBe("321# 会議\n");
    expect(f.mock.exists(NOTE)).toBe(false);
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.ui.conflicts).toHaveLength(0);
    expect(f.errors()).toEqual([]);
  });

  it("移動の間の Ctrl+S・終了の保存は待たされ、移動の後に移動後のパスで行う", async () => {
    const a = await f.open(NOTE);
    f.type(a, "x");
    f.backend.hold("rename_entry", { beforeRun: true });
    const op = move();
    await f.backend.waitForHeld("rename_entry");
    expect(f.documents.saveBlocker(a)).toBe("held");
    const manual = f.manager.saveFront();
    const flushed = f.manager.flushAll();
    f.type(a, "y");
    await tick(3000);
    expect(f.savedPaths()).toEqual([]);
    f.backend.release("rename_entry");
    expect(await op).toEqual({ ok: true, to: dest });
    await Promise.all([manual, flushed]);
    expect(new Set(f.savedPaths())).toEqual(new Set([to]));
    expect(f.mock.fileText(to)).toBe("yx# 会議\n");
    expect(hasUnsavedChanges(f.doc(a))).toBe(false);
  });

  it("移動に失敗したら、パスを変えずに、待っていた保存を元のパスで行う", async () => {
    const a = await f.open(NOTE);
    f.type(a, "x");
    f.mock.failNext("rename_entry", { kind: "inUse", path: from });
    expect(await move()).toEqual({ ok: false, reason: "failed" });
    expect(f.doc(a).path).toBe(NOTE);
    expect(f.doc(a).heldBy).toBeNull();
    await tick(2000);
    expect(f.savedPaths()).toEqual([NOTE]);
    expect(f.mock.fileText(NOTE)).toBe("x# 会議\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("保存失敗中：内容を保ったまま付け替え、5 秒後の再試行は移動後のパスに書く", async () => {
    const a = await f.open(NOTE);
    f.mock.failNext("save_note", { kind: "saveFailed", path: NOTE, message: "ディスクが一杯" });
    f.type(a, "x");
    await f.manager.saveFront();
    expect(f.doc(a).phase).toBe("failed");
    expect(await move()).toEqual({ ok: true, to: dest });
    expect(f.doc(a).phase).toBe("failed");
    await tick(5000);
    expect(f.savedPaths()).toEqual([NOTE, to]);
    expect(f.mock.fileText(to)).toBe("x# 会議\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("外部の書き換えの通知が付け替えより先に届いて捨てられても、移動後のパスを読み直す", async () => {
    const a = await f.open(NOTE);
    // 移動後のパスの通知は、そのパスのタブがまだ無いので使われない。通知が無いのと同じ形にする
    const ignored = vi.spyOn(f.manager, "handleVaultChanged").mockImplementation(() => {});
    f.mock.externalWrite(NOTE, "外部\n");
    expect(await move()).toEqual({ ok: true, to: dest });
    await tick();
    await f.manager.settleExternal();
    ignored.mockRestore();
    expect(f.text(a)).toBe("外部\n");
    expect(f.doc(a).path).toBe(to);
    expect(f.doc(a).fingerprint).toEqual(await f.diskFingerprint(to));
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("同じ形で未保存の入力があれば、入力を保ち、次の保存で競合を尋ねる", async () => {
    const a = await f.open(NOTE);
    const ignored = vi.spyOn(f.manager, "handleVaultChanged").mockImplementation(() => {});
    f.mock.externalWrite(NOTE, "外部\n");
    f.type(a, "自分");
    expect(await move()).toEqual({ ok: true, to: dest });
    await tick();
    await f.manager.settleExternal();
    ignored.mockRestore();
    expect(f.text(a)).toBe("自分# 会議\n");
    await tick(3000);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.mock.fileText(to)).toBe("外部\n");
  });

  it("移動の途中の書き換え（after の更新日時が空）でも、移動後のパスを読み直す", async () => {
    const a = await f.open(NOTE);
    const ignored = vi.spyOn(f.manager, "handleVaultChanged").mockImplementation(() => {});
    const moved = await moveEntry(
      f.ctx,
      { from, to: dest, updateLinks: false },
      {
        renameEntry: async (args) => {
          const result = await ipc.renameEntry(args);
          f.mock.externalWrite(to, "外部\n");
          return { ...result, moved: result.moved.map((m) => ({ ...m, after: { ...m.before, modified: "" } })) };
        },
        onRetargeted: f.ctx.onRetargeted,
      },
    );
    expect(moved.ok).toBe(true);
    await tick();
    await f.manager.settleExternal();
    ignored.mockRestore();
    expect(f.text(a)).toBe("外部\n");
    expect(f.doc(a).fingerprint).toEqual(await f.diskFingerprint(to));
  });

  it("外部の書き換えが無ければ、移動の後に読み直さない", async () => {
    await f.open(NOTE);
    const before = f.mock.calls.filter((c) => c.command === "read_note").length;
    expect(await move()).toEqual({ ok: true, to: dest });
    await tick();
    expect(f.mock.calls.filter((c) => c.command === "read_note")).toHaveLength(before);
  });

  /** 未保存の内容がある状態で外部から書き換えられ、保存が競合で止まった状態にする。 */
  async function conflicted(): Promise<DocId> {
    const a = await f.open(NOTE);
    f.type(a, "自分");
    f.mock.externalWrite(NOTE, "外部\n");
    await tick();
    f.ui.conflictAnswers.push("later");
    await f.manager.saveFront();
    await tick();
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.ui.conflicts).toHaveLength(1);
    return a;
  }

  it("競合中：競合の状態と基準を保って付け替え、外部の内容を黙って上書きしない", async () => {
    const a = await conflicted();
    const base = { ...f.doc(a).fingerprint };
    expect(await move()).toEqual({ ok: true, to: dest });
    expect(f.doc(a).path).toBe(to);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.text(a)).toBe("自分# 会議\n");
    // 基準は移動後の指紋にしない（移動直前のディスクは外部の内容で、タブの基準と違う）
    expect(f.doc(a).fingerprint).toEqual(base);
    expect(f.doc(a).fingerprint).not.toEqual(await f.diskFingerprint(to));
    // 自動保存では書かない。外部の内容は移動後の場所に残っている
    f.type(a, "!");
    await tick(3000);
    expect(f.mock.fileText(to)).toBe("外部\n");
    expect(f.doc(a).phase).toBe("conflict");
  });

  it("競合中：移動の後に「自分の内容で上書き」を選ぶと、1 回で移動後のパスに保存する", async () => {
    const a = await conflicted();
    expect(await move()).toEqual({ ok: true, to: dest });
    f.ui.conflictAnswers.push("overwrite");
    await f.manager.save(a);
    await tick();
    // 尋ねるのは 1 回だけ（競合で受け取ったディスクの指紋を、移動後の指紋に引き継いでいる）
    expect(f.ui.conflicts).toHaveLength(2);
    expect(f.ui.conflicts[1].path).toBe(to);
    expect(f.ui.conflicts[1].disk).toBe("外部\n");
    expect(f.mock.fileText(to)).toBe("自分# 会議\n");
    expect(f.savedPaths().at(-1)).toBe(to);
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("競合中：「上書き」を選んだ保存が移動の間に待たされても、移動の後に 1 回で保存する", async () => {
    const a = await conflicted();
    f.backend.hold("rename_entry", { beforeRun: true });
    const op = move();
    await f.backend.waitForHeld("rename_entry");
    f.ui.conflictAnswers.push("overwrite");
    const saving = f.manager.save(a);
    await tick(1000);
    expect(f.savedPaths()).toEqual([NOTE]); // 競合になった最初の保存だけ
    f.backend.release("rename_entry");
    expect(await op).toEqual({ ok: true, to: dest });
    await saving;
    await tick();
    expect(f.ui.conflicts).toHaveLength(2);
    expect(f.mock.fileText(to)).toBe("自分# 会議\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  /** 最後の save_note の expected。 */
  const lastExpected = () =>
    (must(f.mock.calls.filter((c) => c.command === "save_note").at(-1)).args as { expected: unknown }).expected;

  it("競合中：競合の後、移動の前に外部でもう一度書き換えられていたら、上書きの指紋を引き継がず、移動後の上書きは再び競合になる", async () => {
    const a = await conflicted();
    const seen = await f.diskFingerprint(NOTE); // 競合で受け取った（利用者が見た）外部の内容の指紋
    f.mock.externalWrite(NOTE, "外部2\n");
    await tick();
    expect(await move()).toEqual({ ok: true, to: dest });
    const after = await f.diskFingerprint(to);
    f.ui.conflictAnswers.push("overwrite");
    await f.manager.save(a);
    await tick();
    // 上書きの expected は、利用者が見た内容の指紋のまま（移動後の指紋を無条件に使わない）
    expect(f.savedPaths().at(-1)).toBe(to);
    expect(lastExpected()).toEqual(seen);
    expect(lastExpected()).not.toEqual(after);
    // 外部の最新の内容もエディタの内容も残る
    expect(f.mock.fileText(to)).toBe("外部2\n");
    expect(f.text(a)).toBe("自分# 会議\n");
    expect(f.doc(a).phase).toBe("conflict");
    expect(hasUnsavedChanges(f.doc(a))).toBe(true);
    // もう一度尋ねて上書きを選べば、今度は最新の外部の内容を見た上での上書きとして保存できる
    f.ui.conflictAnswers.push("overwrite");
    await f.manager.save(a);
    await tick();
    expect(f.ui.conflicts.at(-1)?.disk).toBe("外部2\n");
    expect(f.mock.fileText(to)).toBe("自分# 会議\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("競合中：「上書き」の保存が移動の間に待たされている間に外部で書き換えられたら、移動後の保存は再び競合になる", async () => {
    const a = await conflicted();
    const seen = await f.diskFingerprint(NOTE);
    f.backend.hold("rename_entry", { beforeRun: true });
    const op = move();
    await f.backend.waitForHeld("rename_entry");
    f.ui.conflictAnswers.push("overwrite");
    const saving = f.manager.save(a);
    await tick(1000);
    expect(f.savedPaths()).toEqual([NOTE]); // 上書きの保存は待たされている
    f.mock.externalWrite(NOTE, "外部2\n"); // 移動の直前に外部で書き換えられた
    await tick();
    f.backend.release("rename_entry");
    expect(await op).toEqual({ ok: true, to: dest });
    await saving;
    await tick();
    const after = await f.diskFingerprint(to);
    expect(f.savedPaths()).toEqual([NOTE, to]);
    expect(lastExpected()).toEqual(seen);
    expect(lastExpected()).not.toEqual(after);
    expect(f.mock.fileText(to)).toBe("外部2\n");
    expect(f.text(a)).toBe("自分# 会議\n");
    expect(f.doc(a).phase).toBe("conflict");
    expect(hasUnsavedChanges(f.doc(a))).toBe(true);
  });

  it("競合中：移動の後に「外部の内容を読み込む」を選ぶと、移動後のパスから読む", async () => {
    const a = await conflicted();
    expect(await move()).toEqual({ ok: true, to: dest });
    f.ui.conflictAnswers.push("reload");
    await f.manager.save(a);
    await tick();
    expect(f.text(a)).toBe("外部\n");
    expect(f.doc(a).path).toBe(to);
    expect(f.doc(a).fingerprint).toEqual(await f.diskFingerprint(to));
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.errors()).toEqual([]);
  });

  it("外部で変更された後（帯。保存はまだ）に移動しても、次の保存は競合になり、どちらの内容も失わない", async () => {
    const a = await f.open(NOTE);
    f.type(a, "自分");
    f.mock.externalWrite(NOTE, "外部\n");
    await tick();
    expect(f.doc(a).externalChange).toBe(true);
    expect(await move()).toEqual({ ok: true, to: dest });
    await tick(2000);
    expect(f.savedPaths()).toEqual([to]);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.mock.fileText(to)).toBe("外部\n");
    expect(f.text(a)).toBe("自分# 会議\n");
  });

  it("消失中：タブは移動に付いていき、「元の場所に作り直す」は移動後のパスに作る", async () => {
    if (from === NOTE) return; // 消えたノートそのものは移動できない（親フォルダの移動だけ）
    const a = await f.open(NOTE);
    f.type(a, "x");
    f.mock.externalRemove(NOTE);
    await tick();
    f.ui.missingAnswers.push("later");
    await f.manager.saveFront();
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(await move()).toEqual({ ok: true, to: dest });
    expect(f.doc(a).path).toBe(to);
    expect(f.doc(a).phase).toBe("missing");
    f.ui.missingAnswers.push("recreate");
    await f.manager.save(a);
    await tick();
    expect(f.mock.fileText(to)).toBe("x# 会議\n");
    expect(f.mock.exists(NOTE)).toBe(false);
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("読み込み中：読み込みの応答を待つ間に移動しても、移動後のパスで読み直して開き、その後の入力を移動後のパスに保存する", async () => {
    f.backend.hold("read_note");
    const opening = openNote(NOTE, undefined, f.ctx);
    await f.backend.waitForHeld("read_note");
    const a = must(f.tabs.findByPath(NOTE)).docId;
    expect(f.documents.get(a)).toBeNull();
    expect(await move()).toEqual({ ok: true, to: dest });
    expect(f.tabs.get(a)?.path).toBe(to);
    f.backend.release("read_note"); // 移動前のパスで読んだ応答（採用しない）
    expect(await opening).toEqual({ ok: true, docId: a });
    expect(f.doc(a).path).toBe(to);
    expect(f.editor.getPath(a)).toBe(to);
    expect(f.doc(a).fingerprint).toEqual(await f.diskFingerprint(to));
    f.type(a, "x");
    await tick(2000);
    expect(f.savedPaths()).toEqual([to]);
    expect(f.mock.fileText(to)).toBe("x# 会議\n");
    expect(f.errors()).toEqual([]);
  });

  it("移動と外部変更の読み込み直しが重なっても、移動の後のパスで読み込み直す（エラーにしない）", async () => {
    const a = await f.open(NOTE);
    f.backend.hold("rename_entry", { beforeRun: true });
    const op = move();
    await f.backend.waitForHeld("rename_entry");
    f.mock.externalWrite(NOTE, "外部\n"); // 未保存の内容が無いので読み込み直すが、移動が終わるまで読まない
    await tick();
    expect(f.text(a)).toBe(NOTE_TEXT);
    f.backend.release("rename_entry");
    expect(await op).toEqual({ ok: true, to: dest });
    await tick();
    expect(f.text(a)).toBe("外部\n");
    expect(f.doc(a).path).toBe(to);
    expect(f.doc(a).fingerprint).toEqual(await f.diskFingerprint(to));
    expect(f.errors()).toEqual([]);
    // 読み込み直した後の入力は、移動後のパスに競合なしで保存できる
    f.type(a, "x");
    await tick(2000);
    expect(f.mock.fileText(to)).toBe("x外部\n");
    expect(f.ui.conflicts).toHaveLength(0);
  });
});

describe("フォルダの移動は、配下で開いているすべてのタブを付け替える", () => {
  it("未保存（裏のタブ）・保存中のタブが混ざっていても、それぞれ移動後のパスに保存し、配下でないタブは変えない", async () => {
    const a = await f.open(NOTE);
    const b = await f.open("仕事/資料.md");
    const c = await f.open("メモ.md");
    f.type(a, "a"); // 裏のノートの未保存の内容
    f.type(c, "c");
    activateTab(f.ctx, b);
    await tick(); // タブの切り替えで、裏に回った c は保存済みになる
    expect(f.savedPaths()).toEqual(["メモ.md"]);
    f.type(b, "b");
    f.backend.hold("save_note", { beforeRun: true });
    const saving = f.manager.saveFront(); // b は保存中
    await f.backend.waitForHeld("save_note");
    const op = relocateEntry("仕事", "空/仕事", "move", f.ctx);
    await tick();
    expect(f.called("rename_entry")).toBe(false);
    f.backend.release("save_note");
    expect(await op).toEqual({ ok: true, to: "空/仕事" });
    await saving;
    await tick(2000);
    expect(f.doc(a).path).toBe("空/仕事/会議.md");
    expect(f.doc(b).path).toBe("空/仕事/資料.md");
    expect(f.doc(c).path).toBe("メモ.md");
    expect(f.mock.fileText("空/仕事/会議.md")).toBe("a# 会議\n");
    expect(f.mock.fileText("空/仕事/資料.md")).toBe("b資料\n");
    expect(f.mock.fileText("メモ.md")).toBe("cメモ\n");
    expect(f.mock.exists("仕事")).toBe(false);
    for (const id of [a, b, c]) expect(displayStatus(f.doc(id))).toBe("saved");
    expect(f.ui.conflicts).toHaveLength(0);
    expect(f.errors()).toEqual([]);
  });
});

describe("moveEntry（E2・E9 が呼ぶ共通処理）", () => {
  it("成功：付け替えたノートを、移動前後のパスと指紋とともに返し、確定の直後に知らせる", async () => {
    const a = await f.open(NOTE);
    await f.open("メモ.md");
    const before = { ...f.doc(a).fingerprint };
    const seen: { path: VaultPath; held: number | null }[] = [];
    const r = await moveEntry(
      f.ctx,
      { from: "仕事", to: "空/仕事", updateLinks: false },
      { onRetargeted: (n) => seen.push({ path: f.doc(n.docId).path, held: f.doc(n.docId).heldBy }) },
    );
    if (!r.ok) throw new Error("移動できません");
    expect(r.result.linkUpdate).toBeNull();
    expect(r.retargeted.map((n) => [n.docId, n.moved.from, n.moved.to])).toEqual([[a, NOTE, "空/仕事/会議.md"]]);
    expect(r.retargeted[0].moved.before).toEqual(before);
    // 知らせる時点で、パスは付け替え済み・保存の一時停止は解けている
    expect(seen).toEqual([{ path: "空/仕事/会議.md", held: null }]);
    // rename_entry には、開いているすべてのノートを移動前のパスで渡す（契約 ipc.md 3.5）
    const call = must(f.mock.calls.find((c) => c.command === "rename_entry"));
    expect(call.args).toMatchObject({
      openNotes: [
        { path: NOTE, unsavedText: null },
        { path: "メモ.md", unsavedText: null },
      ],
    });
  });

  it("失敗：エラーを返し、予約を解いて、知らせない", async () => {
    const a = await f.open(NOTE);
    f.mock.failNext("rename_entry", { kind: "alreadyExists", path: "空/議事録.md" });
    let notified = 0;
    const r = await moveEntry(f.ctx, { from: NOTE, to: "空/議事録.md", updateLinks: false }, { onRetargeted: () => notified++ });
    expect(r).toMatchObject({ ok: false, reason: "failed" });
    expect(notified).toBe(0);
    expect(f.doc(a).path).toBe(NOTE);
    expect(f.doc(a).heldBy).toBeNull();
    expect(f.tabs.reservationsTouching(NOTE)).toHaveLength(0);
  });

  it("移動先を別のタブで開いていれば、何もせずに target-open を返す", async () => {
    await f.open(NOTE);
    const other = await f.open("メモ.md");
    const r = await moveEntry(f.ctx, { from: NOTE, to: "メモ.md", updateLinks: false });
    expect(r).toEqual({ ok: false, reason: "target-open", otherDocId: other });
    expect(f.called("rename_entry")).toBe(false);
  });
});

describe("moveEntry と Vault の切り替え（契約 frontend.md 2.6）", () => {
  /** 別の Vault を開いたことにする（E1 と同じく resetWorkspace で世代を進め、ツリーを作り直す）。 */
  function switchVault(): void {
    resetWorkspace(f.ctx);
    f.tree.reset([
      { path: "メモ.md", kind: "note", modified: null, created: null },
      { path: "仕事", kind: "folder", modified: null, created: null },
      { path: NOTE, kind: "note", modified: null, created: null },
    ]);
    f.tree.select("メモ.md");
  }
  const treeSnapshot = () => ({
    entries: f.tree.entries.map((e) => `${e.kind}:${e.path}`).sort(),
    selected: f.tree.selected,
  });
  const noReservations = () => {
    for (const p of ["仕事", NOTE, "空/仕事", "空/仕事/会議.md"]) expect(f.tabs.reservationsTouching(p)).toHaveLength(0);
  };

  it("実行中の保存を待つ間に切り替わったら、rename_entry を呼ばずに終わり、予約を残さない", async () => {
    const a = await f.open(NOTE);
    f.type(a, "x");
    f.backend.hold("save_note", { beforeRun: true });
    const saving = f.manager.saveFront();
    await f.backend.waitForHeld("save_note");
    let notified = 0;
    const op = moveEntry(f.ctx, { from: "仕事", to: "空/仕事", updateLinks: false }, { onRetargeted: () => notified++ });
    await tick();
    expect(f.tabs.reservationsTouching("仕事").length).toBeGreaterThan(0);
    switchVault();
    const tree = treeSnapshot();
    expect(await op).toEqual({ ok: false, reason: "vault-changed", moved: false });
    f.backend.release("save_note");
    await saving;
    await tick();
    expect(f.called("rename_entry")).toBe(false);
    expect(notified).toBe(0);
    expect(f.mock.exists(NOTE)).toBe(true);
    expect(treeSnapshot()).toEqual(tree);
    noReservations();
    // 切り替えの後に開いたノート（旧 Vault で移動しようとしたのと同じ相対パス）は、普通に開いて保存できる
    const b = await f.open(NOTE);
    expect(b).not.toBe(a);
    expect(f.doc(b).heldBy).toBeNull();
    f.type(b, "新");
    await tick(2000);
    expect(f.savedPaths().at(-1)).toBe(NOTE);
    expect(displayStatus(f.doc(b))).toBe("saved");
    expect(f.errors()).toEqual([]);
  });

  it("移動の応答を待つ間に切り替わったら、古い結果で新しい Vault のタブ・指紋・ツリーを変えず、知らせない", async () => {
    const a = await f.open(NOTE);
    f.type(a, "x");
    f.backend.hold("rename_entry"); // 移動は済み、応答だけが止まっている
    let notified = 0;
    const op = moveEntry(f.ctx, { from: "仕事", to: "空/仕事", updateLinks: false }, { onRetargeted: () => notified++ });
    await f.backend.waitForHeld("rename_entry");
    expect(f.mock.exists("空/仕事/会議.md")).toBe(true);
    switchVault();
    // 新しい Vault に、旧 Vault の移動元と同じ相対パスのノートがあり、それを開いている
    f.mock.externalWrite(NOTE, "新しい Vault の会議\n");
    await tick();
    const b = await f.open(NOTE);
    expect(b).not.toBe(a);
    const fingerprint = { ...f.doc(b).fingerprint };
    const tree = treeSnapshot();
    f.backend.release("rename_entry");
    expect(await op).toEqual({ ok: false, reason: "vault-changed", moved: true });
    await tick();
    expect(notified).toBe(0);
    expect(f.documents.get(a)).toBeNull();
    expect(f.tabs.tabs.map((t) => [t.docId, t.path])).toEqual([[b, NOTE]]);
    expect(f.doc(b).path).toBe(NOTE);
    expect(f.editor.getPath(b)).toBe(NOTE);
    expect(f.doc(b).fingerprint).toEqual(fingerprint);
    expect(f.doc(b).heldBy).toBeNull();
    expect(treeSnapshot()).toEqual(tree);
    noReservations();
    // 新しい Vault のノートは、元のパスに競合なしで保存できる
    f.type(b, "新");
    await tick(2000);
    expect(f.savedPaths()).toEqual([NOTE]);
    expect(f.mock.fileText(NOTE)).toBe("新新しい Vault の会議\n");
    expect(displayStatus(f.doc(b))).toBe("saved");
    expect(f.ui.conflicts).toHaveLength(0);
    expect(f.errors()).toEqual([]);
  });
});
