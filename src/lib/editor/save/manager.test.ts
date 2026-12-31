// @vitest-environment jsdom
// 保存管理の状態遷移（設計書 8.2・8.4、実装計画 E6 の完了条件）。
// jsdom で動かす：ストアの値が本物の反応する状態（Proxy）になり、IPC に Proxy を渡す誤りを見つけられるため。
// Rust 側の save_note は A2 が作っているので、IPC のモック（MockBackend）で確かめる。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { StubEditorController } from "../stub";
import { DocumentsStore, displayStatus, hasUnsavedChanges } from "../../stores/documents.svelte";
import { TabsStore, type DocId } from "../../stores/tabs.svelte";
import { loadTab } from "../../stores/loadTab";
import { beginMove } from "../../stores/relocate";
import { MockBackend, type MockOptions } from "../../ipc/mock/mockBackend";
import type {
  NoteContent,
  SaveNoteArgs,
  SaveOutcome,
  VaultChange,
  VaultChangedPayload,
  VaultPath,
} from "../../ipc/generated/contract";
import { fingerprintAfterMove } from "../../ipc/fingerprint";
import { SaveManager } from "./manager";
import { BANNER_ACTIONS, bannerActionForExternal } from "./bannerActions";
import { SaveNoticeStore } from "./notices.svelte";
import { saveDialogs } from "./dialogs.svelte";
import SaveDialogs from "./SaveDialogs.svelte";
import type {
  ConflictChoice,
  ConflictRequest,
  MissingChoice,
  MissingRequest,
  PathRequest,
  SaveUi,
  UnsavedChoice,
  UnsavedRequest,
} from "./types";

const BOM = String.fromCharCode(0xfeff);

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

/** 決めておいた答えを返す画面の偽物。尋ねられた内容を記録する。 */
class FakeUi implements SaveUi {
  conflictAnswers: ConflictChoice[] = [];
  missingAnswers: MissingChoice[] = [];
  unsavedAnswers: UnsavedChoice[] = [];
  pathAnswers: (VaultPath | null)[] = [];
  readonly conflicts: ConflictRequest[] = [];
  readonly missings: MissingRequest[] = [];
  readonly unsaved: UnsavedRequest[] = [];
  readonly paths: PathRequest[] = [];

  askConflict(r: ConflictRequest): Promise<ConflictChoice> {
    this.conflicts.push(r);
    return Promise.resolve(this.conflictAnswers.shift() ?? "later");
  }
  /** true の間、消失の選択に答えずに保留する（withdrawMissing で「後で決める」になる。O1） */
  holdMissing = false;
  readonly heldMissing: { docId: DocId; resolve: (c: MissingChoice) => void }[] = [];
  withdrawn = 0;
  /** true の間、消失の選択を本物のダイアログ（saveDialogs）で尋ねる（WX9） */
  realDialogs = false;
  askMissing(r: MissingRequest): Promise<MissingChoice> {
    this.missings.push(r);
    if (this.realDialogs) return saveDialogs.askMissing(r);
    if (this.holdMissing) {
      return new Promise((resolve) => this.heldMissing.push({ docId: r.docId, resolve }));
    }
    return Promise.resolve(this.missingAnswers.shift() ?? "later");
  }
  updateMissing(docId: DocId, movedTo: VaultPath | null): void {
    if (this.realDialogs) saveDialogs.updateMissing(docId, movedTo);
  }
  withdrawMissing(docId: DocId): void {
    if (this.realDialogs) saveDialogs.withdrawMissing(docId);
    for (const h of this.heldMissing.filter((x) => x.docId === docId)) {
      this.withdrawn += 1;
      h.resolve("later");
    }
    this.heldMissing.splice(0, this.heldMissing.length, ...this.heldMissing.filter((x) => x.docId !== docId));
  }
  askUnsaved(r: UnsavedRequest): Promise<UnsavedChoice> {
    this.unsaved.push(r);
    return Promise.resolve(this.unsavedAnswers.shift() ?? "cancel");
  }
  askPath(r: PathRequest): Promise<VaultPath | null> {
    this.paths.push(r);
    return Promise.resolve(this.pathAnswers.shift() ?? null);
  }
}

interface Deferred {
  resolve: () => void;
}

class Fixture {
  readonly mock: MockBackend;
  readonly tabs = new TabsStore();
  readonly documents = new DocumentsStore();
  readonly editor = new StubEditorController();
  readonly notices = new SaveNoticeStore();
  readonly ui = new FakeUi();
  readonly notifications: { level: string; message: string }[] = [];
  readonly closed: DocId[] = [];
  readonly saves: SaveNoteArgs[] = [];
  /** 実行中の save_note の数と、その最大（直列化の確認）。 */
  inFlight = 0;
  maxInFlight = 0;
  /** true の間、save_note の応答を止める（release で 1 つずつ進める）。 */
  hold = false;
  readonly held: Deferred[] = [];
  /**
   * null でなければ、read_note の応答が解決するときに、応答を待つ処理が再開した直後のマイクロタスクでこれを呼ぶ
   * （応答の受け取りと反映の間に別の処理が入るかを観測する）。このときの read_note は async の
   * 包みを通さず、モックの応答に then を 1 つだけ付けて返す（マイクロタスクの数を決めるため）。
   */
  afterRead: (() => void) | null = null;
  /** 保存管理が read_note を呼んだパス（呼んだ順。読み取りの回数を数える） */
  readonly reads: VaultPath[] = [];
  /** true の間、保存管理の read_note の応答を止める（releaseRead で 1 つずつ進める）。 */
  holdRead = false;
  readonly heldReads: Deferred[] = [];
  /** true の間、read_note は読んだ後で応答を止める（読んだ時点の内容が遅れて届く。O1） */
  holdReadLate = false;
  /** true の間、save_note は書き込んだ後で応答を止める（O1） */
  holdAfterSave = false;
  /** true の間、vault-changed を保存管理に渡さない（同じ配列の通知を手で渡すため。O1） */
  mute = false;
  /** undefined でなければ、保存管理に見せる Vault の番号をこの値にする（Vault を開き直した場合。O3） */
  sessionOverride: number | null | undefined = undefined;
  readonly manager: SaveManager;

  constructor(files: MockOptions["files"]) {
    this.mock = new MockBackend({ root: "C:\\Vault", files, autoIndex: false });
    this.manager = new SaveManager({
      tabs: this.tabs,
      documents: this.documents,
      editor: this.editor,
      saveNote: (args) => this.#saveNote(args),
      readNote: (path) => {
        const observe = this.afterRead;
        if (observe === null) return this.#readNote(path);
        this.reads.push(path);
        return this.mock.invoke("read_note", { path }).then((v) => {
          // この then の中で 1 つ目を積む → 応答を待つ処理の再開がその後に積まれる → 1 つ目が観測を積む（再開の直後に走る）
          queueMicrotask(() => queueMicrotask(observe));
          return v;
        });
      },
      notify: (level, message) => this.notifications.push({ level, message }),
      ui: this.ui,
      notices: this.notices,
      closeTab: (docId) => {
        this.closed.push(docId);
        this.tabs.close(docId);
        if (this.documents.get(docId)) this.documents.unregister(docId);
        this.editor.closeDocument(docId);
      },
      frontDocId: () => this.editor.shownDocId,
      vaultSession: () => (this.sessionOverride !== undefined ? this.sessionOverride : this.mock.session),
    });
    this.manager.attach();
    void this.mock.listen("vault-changed", (p: VaultChangedPayload) => {
      if (!this.mute) this.manager.handleVaultChanged(p);
    });
  }

  async #readNote(path: VaultPath): Promise<NoteContent> {
    this.reads.push(path);
    if (this.holdRead) await new Promise<void>((resolve) => this.heldReads.push({ resolve }));
    if (this.holdReadLate) {
      const result = await this.mock.invoke("read_note", { path }).then(
        (v) => ({ ok: true as const, v }),
        (e: unknown) => ({ ok: false as const, e }),
      );
      await new Promise<void>((resolve) => this.heldReads.push({ resolve }));
      if (!result.ok) throw result.e;
      return result.v;
    }
    return this.mock.invoke("read_note", { path });
  }

  async #saveNote(args: SaveNoteArgs): Promise<SaveOutcome> {
    this.saves.push(args);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.hold) await new Promise<void>((resolve) => this.held.push({ resolve }));
      const outcome = await this.mock.invoke("save_note", args);
      if (this.holdAfterSave) await new Promise<void>((resolve) => this.held.push({ resolve }));
      return outcome;
    } finally {
      this.inFlight -= 1;
    }
  }

  async init(): Promise<void> {
    await this.mock.invoke("open_vault", { path: "C:\\Vault" });
  }

  async open(path: VaultPath): Promise<DocId> {
    const { docId } = this.tabs.open(path);
    if (docId === null) throw new Error("開けません");
    const r = await loadTab(this, docId, (p) => this.mock.invoke("read_note", { path: p }));
    if (!r.ok) throw new Error("読み込めません");
    this.editor.showDocument(docId);
    return docId;
  }

  /** 利用者の入力（行・列ではなく文書上の位置）。 */
  type(docId: DocId, from: number, insert: string, to = from): void {
    this.editor.simulateInput(docId, [{ from, to, insert }]);
  }

  text(docId: DocId): string {
    return must(this.editor.getText(docId));
  }

  /** 止めている save_note を 1 つ進める。 */
  release(): void {
    must(this.held.shift()).resolve();
  }

  releaseRead(): void {
    must(this.heldReads.shift()).resolve();
  }

  doc(docId: DocId) {
    return must(this.documents.get(docId));
  }
}

let f: Fixture;

beforeEach(async () => {
  vi.useFakeTimers();
  f = new Fixture({
    "a.md": "# A\r\n本文\r\n",
    "mixed.md": "1行目\r\n2行目\n3行目\r\n",
    "bom.md": { text: "BOM 付き\n", bom: true },
    "b.md": "B\n",
    "lonecr.md": { raw: "a\rb\n" },
  });
  await f.init();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 待っている Promise・タイマーを進める。 */
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe("自動保存の時機（設計書 8.2）", () => {
  it("入力が 2 秒止まると保存する。途中で入力すると数え直す", async () => {
    const a = await f.open("a.md");
    f.type(a, 3, "!");
    expect(f.doc(a).editVersion).toBe(1);
    expect(displayStatus(f.doc(a))).toBe("dirty");
    await tick(1500);
    f.type(a, 4, "?");
    await tick(1500);
    expect(f.saves).toHaveLength(0);
    await tick(500);
    expect(f.saves).toHaveLength(1);
    expect(f.mock.fileText("a.md")).toBe("# A!?\r\n本文\r\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("タブを切り替えると、裏に回ったノートをすぐ保存する", async () => {
    const a = await f.open("a.md");
    const b = await f.open("b.md");
    f.editor.showDocument(a);
    f.type(a, 0, "x");
    f.editor.showDocument(b);
    await tick();
    expect(f.saves.map((s) => s.path)).toEqual(["a.md"]);
    expect(hasUnsavedChanges(f.doc(a))).toBe(false);
  });

  it("Ctrl+S（saveFront）は待たずに前面のノートを保存する。未保存でなければ保存しない", async () => {
    const a = await f.open("a.md");
    await f.manager.saveFront();
    expect(f.saves).toHaveLength(0);
    f.type(a, 0, "x");
    await f.manager.saveFront();
    expect(f.saves).toHaveLength(1);
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("開いて閉じただけのノートは保存しない", async () => {
    await f.open("a.md");
    await tick(10_000);
    expect(f.saves).toHaveLength(0);
  });
});

describe("IME 変換中の延期（E-04）", () => {
  it("変換中は保存せず、変換を抜けてから 2 秒を数え直す", async () => {
    const a = await f.open("a.md");
    f.editor.simulateComposition(a, true);
    f.type(a, 0, "にほんご");
    await tick(5000);
    expect(f.saves).toHaveLength(0);
    // タブの切り替え・Ctrl+S でも、変換中は保存しない
    await f.manager.saveFront();
    expect(f.saves).toHaveLength(0);
    f.editor.simulateComposition(a, false);
    await tick(1999);
    expect(f.saves).toHaveLength(0);
    await tick(1);
    expect(f.saves).toHaveLength(1);
  });

  it("2 秒の待ちの途中で変換に入ると、待ちを取りやめる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    await tick(1000);
    f.editor.simulateComposition(a, true);
    await tick(3000);
    expect(f.saves).toHaveLength(0);
    f.editor.simulateComposition(a, false);
    await tick(2000);
    expect(f.saves).toHaveLength(1);
  });

  it("終了時の保存（flush）は変換中でも保存する", async () => {
    const a = await f.open("a.md");
    f.editor.simulateComposition(a, true);
    f.type(a, 0, "変換中");
    await f.manager.flush(a);
    expect(f.mock.fileText("a.md")).toBe("変換中# A\r\n本文\r\n");
  });
});

describe("改行コードと BOM の保持（設計書 8.1、S3）", () => {
  it("改行が混在するノートでも、編集した箇所以外は 1 バイトも変わらない", async () => {
    const m = await f.open("mixed.md");
    // 「2行目」の後ろに追記し、新しい行を足す（新しい改行は多い方の CRLF）
    f.type(m, f.text(m).indexOf("2行目") + 3, "★\n追加");
    await f.manager.saveFront();
    expect(f.mock.fileText("mixed.md")).toBe("1行目\r\n2行目★\r\n追加\n3行目\r\n");
    // 保存した内容を基準にして、続けて編集・保存しても保たれる
    f.type(m, 0, "0");
    await f.manager.saveFront();
    expect(f.mock.fileText("mixed.md")).toBe("01行目\r\n2行目★\r\n追加\n3行目\r\n");
  });

  it("BOM の有無を保つ", async () => {
    const b = await f.open("bom.md");
    f.type(b, 0, "先頭");
    await f.manager.saveFront();
    expect(f.mock.rawFile("bom.md")).toBe(`${BOM}先頭BOM 付き\n`);
    expect(f.saves[0]?.bom).toBe(true);
  });

  it("単独 CR を含むノートは読み取り専用で開き、保存しない", async () => {
    const c = await f.open("lonecr.md");
    expect(f.doc(c).readOnly).toBe("loneCr");
    await f.manager.saveFront();
    expect(f.saves).toHaveLength(0);
  });
});

describe("保存の直列化と保存中の追加入力（設計書 8.2）", () => {
  it("保存中に入力があれば未保存のまま残し、保存が終わったら最新の内容でもう一度保存する", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 3, "1");
    const first = f.manager.saveFront();
    await tick();
    expect(displayStatus(f.doc(a))).toBe("saving");
    // 保存中の入力と Ctrl+S（同時に 2 つの保存は走らない）
    f.type(a, 4, "2");
    const second = f.manager.saveFront();
    await tick();
    expect(f.saves).toHaveLength(1);
    f.release();
    await tick();
    // 1 回目の保存は版 1。保存中の入力（版 2）は未保存のまま
    expect(f.doc(a).savedVersion).toBe(1);
    expect(f.doc(a).editVersion).toBe(2);
    expect(f.saves).toHaveLength(2);
    expect(displayStatus(f.doc(a))).toBe("saving");
    f.release();
    await Promise.all([first, second]);
    expect(f.maxInFlight).toBe(1);
    expect(f.saves.map((s) => s.text)).toEqual(["# A1\r\n本文\r\n", "# A12\r\n本文\r\n"]);
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.mock.fileText("a.md")).toBe("# A12\r\n本文\r\n");
  });

  it("2 回目の保存の expected は 1 回目の保存の結果の指紋（自分の保存を競合にしない）", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    await f.manager.saveFront();
    const fp1 = f.doc(a).fingerprint;
    f.type(a, 0, "y");
    await f.manager.saveFront();
    expect(f.saves[1]?.expected).toEqual(fp1);
    expect(f.doc(a).phase).toBe("idle");
  });

  it("古い保存の結果（読み込み直しで無効になった受付票）は無視する", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 0, "古い");
    const saving = f.manager.saveFront();
    await tick();
    // 保存中に（保険の規則で）読み込み直された：受付票は無効になる（契約 2.3 の 2）
    f.mock.externalWrite("a.md", "外部\r\n");
    const loaded = await f.mock.invoke("read_note", { path: "a.md" });
    f.documents.markReloaded(a, loaded);
    f.editor.replaceDocument(a, { text: loaded.text, readOnly: false });
    const reloadedFp = f.doc(a).fingerprint;
    f.release();
    await saving;
    // 古い保存の成功は採らない（指紋は読み込み直したときのまま、未保存でもない）
    expect(f.doc(a).fingerprint).toEqual(reloadedFp);
    expect(displayStatus(f.doc(a))).toBe("saved");
    // 基準は読み込み直した内容。次の編集はそれに当てはめる
    expect(f.manager.baselineOf(a)?.baseBody).toBe("外部\r\n");
    expect(f.saves[0]?.text).toBe("古い# A\r\n本文\r\n");
  });

  it("保存中にタブを閉じると、その保存の結果は捨てる", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 0, "x");
    const saving = f.manager.saveFront();
    await tick();
    f.closed.push(a);
    f.tabs.close(a);
    f.documents.unregister(a);
    f.editor.closeDocument(a);
    f.release();
    await saving;
    expect(f.documents.get(a)).toBeNull();
  });

  it("移動の間（保存の一時停止）は保存を始めず、移動が終わってから新しいパスに保存する", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    const r = await beginMove(f, "a.md", "moved.md");
    if (!r.ok) throw new Error("移動できません");
    const saving = f.manager.saveFront();
    await tick(3000);
    expect(f.saves).toHaveLength(0);
    await f.mock.invoke("rename_entry", { from: "a.md", to: "moved.md", updateLinks: false, openNotes: [] });
    const fp = (await f.mock.invoke("read_note", { path: "moved.md" })).fingerprint;
    r.lock.commit(new Map([[a, fp]]));
    await saving;
    expect(f.saves.map((s) => s.path)).toEqual(["moved.md"]);
    expect(f.mock.fileText("moved.md")).toBe("x# A\r\n本文\r\n");
  });
});

describe("保存の失敗と再試行（設計書 8.2）", () => {
  it("失敗したら知らせ、内容を保ったまま 5 秒後に自動で再試行する", async () => {
    const a = await f.open("a.md");
    f.mock.failNext("save_note", { kind: "saveFailed", path: "a.md", message: "ディスクが一杯" });
    f.type(a, 0, "x");
    await f.manager.saveFront();
    expect(displayStatus(f.doc(a))).toBe("failed");
    expect(f.doc(a).lastError).toContain("ディスクが一杯");
    expect(f.notifications.filter((n) => n.level === "error")).toHaveLength(1);
    expect(f.text(a)).toBe("x# A\n本文\n");
    await tick(4999);
    expect(f.saves).toHaveLength(1);
    await tick(1);
    expect(f.saves).toHaveLength(2);
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.mock.fileText("a.md")).toBe("x# A\r\n本文\r\n");
  });

  it("失敗の後の入力も含めて再試行し、連続した失敗は 1 回だけ知らせる", async () => {
    const a = await f.open("a.md");
    for (let i = 0; i < 2; i++) f.mock.failNext("save_note", { kind: "inUse", path: "a.md" });
    f.type(a, 0, "x");
    await f.manager.saveFront();
    f.type(a, 1, "y");
    await tick(5000);
    expect(displayStatus(f.doc(a))).toBe("failed");
    expect(f.notifications.filter((n) => n.level === "error")).toHaveLength(1);
    await tick(5000);
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.mock.fileText("a.md")).toBe("xy# A\r\n本文\r\n");
  });

  it("手動の再試行（retry）はすぐ保存する", async () => {
    const a = await f.open("a.md");
    f.mock.failNext("save_note", { kind: "saveFailed", path: "a.md", message: "失敗" });
    f.type(a, 0, "x");
    await f.manager.saveFront();
    expect(f.doc(a).phase).toBe("failed");
    await f.manager.retry(a);
    expect(displayStatus(f.doc(a))).toBe("saved");
    // 自動の再試行は取りやめている
    await tick(5000);
    expect(f.saves).toHaveLength(2);
  });
});

describe("外部変更の順序と古い応答", () => {
  const removed = { type: "removed" as const, path: "a.md", kind: "note" as const, origin: "external" as const };
  const created = { type: "created" as const, path: "a.md", kind: "note" as const, origin: "external" as const, modified: null, created: null };

  it("削除と作成が同じ配列で届いても、作り直されたファイルを読み込み直す", async () => {
    const a = await f.open("a.md");
    f.mute = true;
    f.mock.externalRemove("a.md");
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    f.mute = false;
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [removed, created] });
    await tick();
    await f.manager.settleExternal();
    expect(f.text(a)).toBe("別の PC の版\n");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
  });

  it("保存の応答を待つ間に削除と作成が届いても、作成を取りこぼさない", async () => {
    const a = await f.open("a.md");
    f.holdAfterSave = true;
    f.type(a, 0, "自分");
    const saving = f.manager.saveFront();
    await tick();
    expect(f.held).toHaveLength(1); // 書き込みは済み、応答を止めている
    f.mock.externalRemove("a.md");
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    await tick();
    f.holdAfterSave = false;
    f.release();
    await saving;
    await tick();
    await f.manager.settleExternal();
    expect(f.text(a)).toBe("別の PC の版\n");
    expect(f.notices.get(a)).toBeNull();
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("「このまま開いておく」で帯を閉じた後でも、作り直されたら読み込み直す", async () => {
    const a = await f.open("a.md");
    f.mock.externalRemove("a.md");
    await tick();
    await f.manager.settleExternal();
    expect(f.notices.get(a)?.kind).toBe("removed");
    f.manager.dismissNotice(a);
    expect(f.notices.get(a)).toBeNull();
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    await tick();
    await f.manager.settleExternal();
    expect(f.text(a)).toBe("別の PC の版\n");
  });

  it("消失の選択を尋ねている間に作り直されたら、問いを取り下げ、両方の本文を保ったまま競合へ移す", async () => {
    const a = await f.open("a.md");
    f.ui.holdMissing = true;
    f.type(a, 0, "自分");
    f.mock.externalRemove("a.md");
    await tick();
    await tick(2000); // 自動保存で消失を見つけ、消失の選択を尋ねる
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.ui.heldMissing).toHaveLength(1);
    f.ui.conflictAnswers.push("later");
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    await tick();
    await f.manager.settleExternal();
    await tick();
    expect(f.ui.withdrawn).toBe(1);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.ui.conflicts.at(-1)?.mine).toBe("自分# A\n本文\n");
    expect(f.ui.conflicts.at(-1)?.disk).toBe("別の PC の版\r\n");
    // どちらも失わない：エディタは自分の本文、ディスクは別の PC の版
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.mock.fileText("a.md")).toBe("別の PC の版\r\n");
  });

  it("読み込み直しの途中で再び削除されたら、古い応答を採らず削除の帯を出す（読めない旨の通知も出さない）", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "版A\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1); // 版A を読んだが、応答が遅れている
    f.mock.externalRemove("a.md");
    await tick();
    f.releaseRead();
    await tick();
    await f.manager.settleExternal();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notices.get(a)?.kind).toBe("removed");
    expect(f.notifications.filter((n) => n.level === "error")).toEqual([]);
  });

  it("応答の順序が逆になっても、後から届いた版を表示する", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "版A\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.mock.externalWrite("a.md", "版B\r\n");
    await tick();
    f.releaseRead(); // 版A の応答（古い）
    await tick();
    while (f.heldReads.length > 0) {
      f.releaseRead();
      await tick();
    }
    await f.manager.settleExternal();
    expect(f.text(a)).toBe("版B\n");
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "a.md" })).fingerprint);
  });

  it("読み込み直しの途中で入力して保存が済んだら、古い応答で本文・保存済みの表示・指紋を巻き戻さない", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "版A\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.holdReadLate = false;
    f.type(a, 0, "自分");
    await f.manager.saveFront();
    await tick();
    // 保存の前に外部の版A があるので競合になる。その後の状態を応答の前に記録する
    const before = { text: f.text(a), phase: f.doc(a).phase, fingerprint: { ...f.doc(a).fingerprint } };
    f.releaseRead();
    await tick();
    await f.manager.settleExternal();
    expect(f.text(a)).toBe(before.text);
    expect(f.doc(a).phase).toBe(before.phase);
    expect(f.doc(a).fingerprint).toEqual(before.fingerprint);
    expect(f.text(a)).toContain("自分");
  });
});

describe("保存が先に消失を見つけた後に、ファイルが再び現れた（O3）", () => {
  /**
   * 外部で削除したが removed は届かず（監視の集約の間に削除と作成が続いた場合など）、自動保存が消失を見つけて
   * 消失の選択を尋ねている状態にする。
   */
  async function missingWithoutRemoved(): Promise<DocId> {
    const a = await f.open("a.md");
    f.ui.holdMissing = true;
    f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("a.md");
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.ui.heldMissing).toHaveLength(1);
    expect(f.notices.get(a)?.kind).toBe("removed");
    return a;
  }

  async function deliver(change: VaultChange): Promise<void> {
    f.mute = false;
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [change] });
    await tick();
    await f.manager.settleExternal();
    await tick();
  }

  /** 消失の問いが閉じ、両方の本文（エディタの未保存の入力とディスクの版）を保ったまま競合になっている。 */
  function expectConflictKeepingBoth(a: DocId, disk: string): void {
    expect(f.ui.withdrawn).toBe(1);
    expect(f.ui.heldMissing).toHaveLength(0);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.notices.get(a)?.kind).toBe("modified");
    expect(f.doc(a).externalChange).toBe(true);
    expect(f.ui.conflicts.at(-1)?.mine).toBe("自分# A\n本文\n");
    expect(f.ui.conflicts.at(-1)?.disk).toBe(disk);
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(hasUnsavedChanges(f.doc(a))).toBe(true);
    expect(f.mock.fileText("a.md")).toBe(disk);
  }

  it("modified だけが届いても、消失の問いを閉じて競合へ移す", async () => {
    const a = await missingWithoutRemoved();
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    const fingerprint = (await f.mock.invoke("read_note", { path: "a.md" })).fingerprint;
    await deliver({ type: "modified", path: "a.md", fingerprint, origin: "external", created: null });
    expectConflictKeepingBoth(a, "別の PC の版\r\n");
  });

  it("created だけが届いても、消失の問いを閉じて競合へ移す", async () => {
    const a = await missingWithoutRemoved();
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    await deliver({ type: "created", path: "a.md", kind: "note", origin: "external", modified: null, created: null });
    expectConflictKeepingBoth(a, "別の PC の版\r\n");
  });

  it("Vault 内の別のノートが消失先へ名前変更された（renamed の移動先）ときも、消失の問いを閉じて競合へ移す", async () => {
    const a = await missingWithoutRemoved();
    f.mock.externalRename("b.md", "a.md");
    await deliver({ type: "renamed", from: "b.md", to: "a.md", kind: "note", origin: "external" });
    expectConflictKeepingBoth(a, "B\n");
  });

  it("フォルダごと消失先へ名前変更された（renamed の移動先の配下）ときも、競合へ移す", async () => {
    await f.mock.invoke("create_folder", { path: "d" });
    await f.mock.invoke("save_note", { path: "d/n.md", text: "元\n", bom: false, expected: null });
    const n = await f.open("d/n.md");
    f.ui.holdMissing = true;
    f.type(n, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("d");
    await tick(2000);
    await tick();
    expect(f.doc(n).phase).toBe("missing");
    await f.mock.invoke("create_folder", { path: "e" });
    await f.mock.invoke("save_note", { path: "e/n.md", text: "別の版\n", bom: false, expected: null });
    f.mock.externalRename("e", "d");
    await deliver({ type: "renamed", from: "e", to: "d", kind: "folder", origin: "external" });
    expect(f.ui.withdrawn).toBe(1);
    expect(f.doc(n).phase).toBe("conflict");
    expect(f.text(n)).toBe("自分元\n");
    expect(f.mock.fileText("d/n.md")).toBe("別の版\n");
  });

  it("保存の応答を待つ間に作成が届いても（removed なし）、消失の問いを残さず競合へ移す", async () => {
    const a = await f.open("a.md");
    f.ui.holdMissing = true;
    f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("a.md");
    f.mute = false;
    f.holdAfterSave = true;
    const saving = f.manager.saveFront();
    await tick();
    expect(f.held).toHaveLength(1); // 保存は消失を見つけたが、応答を止めている
    f.mock.externalWrite("a.md", "別の PC の版\r\n"); // created が届く
    await tick();
    f.holdAfterSave = false;
    f.release();
    await saving;
    await tick();
    await f.manager.settleExternal();
    await tick();
    expect(f.ui.heldMissing).toHaveLength(0);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.notices.get(a)?.kind).toBe("modified");
    expect(f.ui.conflicts.at(-1)?.mine).toBe("自分# A\n本文\n");
    expect(f.ui.conflicts.at(-1)?.disk).toBe("別の PC の版\r\n");
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.mock.fileText("a.md")).toBe("別の PC の版\r\n");
  });

  it("「後で決める」の後に再び現れても、競合へ移す（帯は「変更された」になる）", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("a.md");
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.ui.missings).toHaveLength(1); // 「後で決める」で答えた
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    const fingerprint = (await f.mock.invoke("read_note", { path: "a.md" })).fingerprint;
    await deliver({ type: "modified", path: "a.md", fingerprint, origin: "external", created: null });
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.notices.get(a)?.kind).toBe("modified");
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.mock.fileText("a.md")).toBe("別の PC の版\r\n");
  });

  it("modified の後に removed が続いて届いたら、作り直しを試さず消失のまま（問いを重ねない）", async () => {
    const a = await missingWithoutRemoved();
    f.mock.externalWrite("a.md", "一瞬あった版\r\n");
    const fingerprint = (await f.mock.invoke("read_note", { path: "a.md" })).fingerprint;
    f.mock.externalRemove("a.md");
    const savesBefore = f.saves.length;
    f.mute = false;
    f.manager.handleVaultChanged({
      session: must(f.mock.session),
      changes: [
        { type: "modified", path: "a.md", fingerprint, origin: "external", created: null },
        { type: "removed", path: "a.md", kind: "note", origin: "external" },
      ],
    });
    await tick();
    await f.manager.settleExternal();
    await tick();
    expect(f.saves.length).toBe(savesBefore);
    expect(f.doc(a).phase).toBe("missing");
    expect(f.notices.get(a)?.kind).toBe("removed");
    expect(f.ui.heldMissing).toHaveLength(1);
    expect(f.text(a)).toBe("自分# A\n本文\n");
  });

  it("未保存の入力が無いタブで保存が消失を見つけることは無いが、gone の後の modified は読み込み直す", async () => {
    const a = await f.open("a.md");
    f.mute = true;
    f.mock.externalRemove("a.md");
    await deliver({ type: "removed", path: "a.md", kind: "note", origin: "external" });
    expect(f.notices.get(a)?.kind).toBe("removed");
    f.mute = true;
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    const fingerprint = (await f.mock.invoke("read_note", { path: "a.md" })).fingerprint;
    await deliver({ type: "modified", path: "a.md", fingerprint, origin: "external", created: null });
    expect(f.text(a)).toBe("別の PC の版\n");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).fingerprint).toEqual(fingerprint);
  });
});

describe("消失中でないタブのパスに created・renamed の移動先が届いた（O3。名前変更での置き換え）", () => {
  const created = { type: "created" as const, path: "a.md", kind: "note" as const, origin: "external" as const, modified: null, created: null };
  const renamedOnto = {
    type: "renamed" as const,
    from: "~置き換え.tmp",
    to: "a.md",
    kind: "note" as const,
    origin: "external" as const,
  };

  /** 監視の通知を止めてディスクを書き換える（置き換えの結果だけを作り、通知は手で渡す）。 */
  function replaceOnDisk(text: string): void {
    f.mute = true;
    f.mock.externalWrite("a.md", text);
    f.mute = false;
  }

  function send(change: VaultChange): void {
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [change] });
  }

  async function settle(): Promise<void> {
    await tick();
    await f.manager.settleExternal();
    await tick();
  }

  it("内容が同じなら何もしない（開いた直後に遅れて届いた created）", async () => {
    const a = await f.open("a.md");
    const replace = vi.spyOn(f.editor, "replaceDocument");
    const before = { ...f.doc(a).fingerprint };
    send(created);
    await settle();
    expect(replace).not.toHaveBeenCalled();
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    expect(f.doc(a).fingerprint).toEqual(before);
  });

  it("名前変更で置き換えられ、未保存の内容が無ければ読み込み直す", async () => {
    const a = await f.open("a.md");
    replaceOnDisk("ほかの PC の版\r\n");
    send(renamedOnto);
    await settle();
    expect(f.text(a)).toBe("ほかの PC の版\n");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "a.md" })).fingerprint);
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("内容の違う created でも、未保存の内容が無ければ読み込み直す", async () => {
    const a = await f.open("a.md");
    replaceOnDisk("ほかの PC の版\r\n");
    send(created);
    await settle();
    expect(f.text(a)).toBe("ほかの PC の版\n");
    expect(f.notices.get(a)).toBeNull();
  });

  it("名前変更で置き換えられ、未保存の内容があれば帯を出し、次の保存で競合として尋ねる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    replaceOnDisk("ほかの PC の版\r\n");
    send(renamedOnto);
    await settle();
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.notices.get(a)?.kind).toBe("modified");
    expect(f.doc(a).externalChange).toBe(true);
    f.ui.conflictAnswers.push("later");
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.ui.conflicts.at(-1)?.mine).toBe("自分# A\n本文\n");
    expect(f.ui.conflicts.at(-1)?.disk).toBe("ほかの PC の版\r\n");
    expect(f.mock.fileText("a.md")).toBe("ほかの PC の版\r\n");
  });

  it("フォルダの名前変更で配下のノートが置き換えられても、比べて読み込み直す", async () => {
    await f.mock.invoke("create_folder", { path: "d" });
    await f.mock.invoke("save_note", { path: "d/n.md", text: "元\n", bom: false, expected: null });
    const n = await f.open("d/n.md");
    f.mute = true;
    f.mock.externalWrite("d/n.md", "置き換え\n");
    f.mute = false;
    send({ type: "renamed", from: "e", to: "d", kind: "folder", origin: "external" });
    await settle();
    expect(f.text(n)).toBe("置き換え\n");
  });

  it("読む間に削除が届いたら、読んだ結果を採らず削除の帯を出す", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    replaceOnDisk("ほかの PC の版\r\n");
    send(created);
    await tick();
    expect(f.heldReads).toHaveLength(1); // 置き換え後の版を読んだが、応答が遅れている
    f.holdReadLate = false;
    f.mute = true;
    f.mock.externalRemove("a.md");
    f.mute = false;
    send({ type: "removed", path: "a.md", kind: "note", origin: "external" });
    f.releaseRead();
    await settle();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notices.get(a)?.kind).toBe("removed");
    expect(f.notifications.filter((x) => x.level === "error")).toEqual([]);
  });

  it("読む間に別名で保存したら、元のパスの読んだ結果を新しいパスのタブに当てはめない", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    replaceOnDisk("ほかの PC の版\r\n");
    send(created);
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.holdReadLate = false;
    f.type(a, 0, "自分");
    f.ui.pathAnswers.push("c.md");
    expect(await f.manager.saveAs(a)).toBe(true);
    f.releaseRead();
    await settle();
    expect(f.doc(a).path).toBe("c.md");
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "c.md" })).fingerprint);
  });

  it("読む間に Vault の番号が変わったら、読んだ結果を採らない", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    replaceOnDisk("ほかの PC の版\r\n");
    send(created);
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.holdReadLate = false;
    f.sessionOverride = must(f.mock.session) + 1;
    f.releaseRead();
    await settle();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notices.get(a)).toBeNull();
  });

  it("読む間に入力して保存が始まったら、読んだ結果では帯を出さず、保存の競合の判定に任せる", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    replaceOnDisk("ほかの PC の版\r\n");
    send(created);
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.holdReadLate = false;
    f.hold = true;
    f.type(a, 0, "自分");
    const saving = f.manager.saveFront();
    await tick();
    f.releaseRead();
    await tick();
    expect(f.notices.get(a)).toBeNull(); // 保存中の読んだ結果は採らない
    f.ui.conflictAnswers.push("later");
    f.hold = false;
    f.release();
    await saving;
    await settle();
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.mock.fileText("a.md")).toBe("ほかの PC の版\r\n");
  });
});

describe("通知を受けたときのパスと Vault の照合（O3）", () => {
  /** 別名で保存の書き込みの応答を止めた状態で、元のパスに外部の操作をする。 */
  async function savingAs(during: () => void, typeDuring = ""): Promise<DocId> {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.holdAfterSave = true;
    f.ui.pathAnswers.push("c.md");
    const saving = f.manager.saveAs(a);
    await tick();
    expect(f.held).toHaveLength(1); // c.md に書いたが、応答を止めている
    during();
    if (typeDuring !== "") f.type(a, 0, typeDuring);
    await tick();
    f.holdAfterSave = false;
    f.release();
    expect(await saving).toBe(true);
    await tick();
    await f.manager.settleExternal();
    await tick();
    return a;
  }

  async function expectSavedAtNewPath(a: DocId, text: string): Promise<void> {
    expect(f.doc(a).path).toBe("c.md");
    expect(f.text(a)).toBe(text);
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "c.md" })).fingerprint);
  }

  it("別名で保存中に元のパスが削除されても、新しいパスのタブに「削除された」の帯を出さない", async () => {
    const a = await savingAs(() => f.mock.externalRemove("a.md"));
    await expectSavedAtNewPath(a, "自分# A\n本文\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.mock.fileText("c.md")).toBe("自分# A\r\n本文\r\n");
    // 新しいパスの保存は消失にならない
    f.type(a, 0, "!");
    await f.manager.saveFront();
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.mock.fileText("c.md")).toBe("!自分# A\r\n本文\r\n");
  });

  it("別名で保存中に元のパスが変更されても、新しいパスのタブの本文・指紋を元のパスの内容にしない", async () => {
    const a = await savingAs(() => f.mock.externalWrite("a.md", "外部\r\n"));
    await expectSavedAtNewPath(a, "自分# A\n本文\n");
    expect(f.mock.fileText("a.md")).toBe("外部\r\n");
  });

  it("別名で保存中に元のパスが変更され、その間に入力もあったら、帯を出さず新しいパスに保存する", async () => {
    const a = await savingAs(() => f.mock.externalWrite("a.md", "外部\r\n"), "追記");
    expect(f.doc(a).path).toBe("c.md");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    await tick(2000);
    expect(f.doc(a).phase).toBe("idle");
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.mock.fileText("c.md")).toBe("追記自分# A\r\n本文\r\n");
    expect(f.mock.fileText("a.md")).toBe("外部\r\n");
  });

  it("消失中に「別の場所に保存」している間に元のパスに作り直されても、新しいパスのタブを競合にしない", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalRemove("a.md");
    await tick();
    f.ui.missingAnswers.push("later");
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    f.holdAfterSave = true;
    f.ui.pathAnswers.push("c.md");
    const saving = f.manager.saveAs(a, { initial: "a.md" });
    await tick();
    expect(f.held).toHaveLength(1);
    f.mock.externalWrite("a.md", "別の PC の版\r\n"); // 元のパスの created
    await tick();
    f.holdAfterSave = false;
    f.release();
    expect(await saving).toBe(true);
    await tick();
    await f.manager.settleExternal();
    await tick();
    await expectSavedAtNewPath(a, "自分# A\n本文\n");
    expect(f.doc(a).phase).toBe("idle");
    expect(f.ui.conflicts).toHaveLength(0);
    expect(f.mock.fileText("a.md")).toBe("別の PC の版\r\n");
  });

  it("元のパスの読み込み直しの応答が、別名で保存した後に届いても採らない", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1); // 外部の版を読んだが、応答が遅れている
    f.holdReadLate = false;
    f.type(a, 0, "自分");
    f.ui.pathAnswers.push("c.md");
    expect(await f.manager.saveAs(a)).toBe(true);
    f.releaseRead();
    await tick();
    await f.manager.settleExternal();
    await expectSavedAtNewPath(a, "自分# A\n本文\n");
  });

  it("アプリでの移動（E8）の後は、移動前に届いた変更の通知を移動後のパスで当てはめる", async () => {
    const a = await f.open("a.md");
    const r = await beginMove(f, "a.md", "moved.md");
    if (!r.ok) throw new Error("移動できません");
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    const result = await f.mock.invoke("rename_entry", {
      from: "a.md",
      to: "moved.md",
      updateLinks: false,
      openNotes: [],
    });
    const moved = must(result.moved[0]);
    // E8 と同じく fingerprintAfterMove で付け替える（外部で変わっていれば元の基準のまま。契約 ipc.md の MovedNote）
    r.lock.commit(new Map([[a, fingerprintAfterMove(f.doc(a).fingerprint, moved)]]));
    f.manager.handleRetargeted(a, moved);
    await tick();
    await f.manager.settleExternal();
    expect(f.doc(a).path).toBe("moved.md");
    expect(f.text(a)).toBe("外部\n");
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "moved.md" })).fingerprint);
  });

  it("通知を受けた後に Vault の番号が変わったら、処理しない", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    f.hold = true;
    const saving = f.manager.saveFront();
    await tick();
    const session = must(f.mock.session);
    f.manager.handleVaultChanged({
      session,
      changes: [{ type: "removed", path: "a.md", kind: "note", origin: "external" }],
    });
    f.sessionOverride = session + 1; // Vault を開き直した
    f.release();
    await saving;
    await tick();
    await f.manager.settleExternal();
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
  });
});

describe("通知の順序の端のケース（消失の状態・付け替えの世代・通知の世代の照合）", () => {
  async function deliver(change: VaultChange): Promise<void> {
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [change] });
    await tick();
  }

  /** 止めている読み取りをすべて進め、外部変更の処理を済ませる。 */
  async function drain(): Promise<void> {
    for (let i = 0; i < 20; i++) {
      await tick(10);
      if (f.heldReads.length > 0) f.releaseRead();
    }
    await f.manager.settleExternal();
    await tick();
  }

  it("再出現の読み込みの途中で後の通知が来ても、後の通知で消失の帯と状態が解消する", async () => {
    const a = await f.open("a.md");
    const original = { ...f.doc(a).fingerprint };
    f.mock.externalRemove("a.md");
    await tick();
    await f.manager.settleExternal();
    expect(f.notices.get(a)?.kind).toBe("removed");
    // 別の版 B が作られた（created）。その読み取りの応答を止める
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "版B\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1);
    // 元の版 A が戻り、監視は元と同じ指紋の modified だけを送った
    f.mute = true;
    f.mock.externalWrite("a.md", "# A\r\n本文\r\n");
    f.mute = false;
    await deliver({ type: "modified", path: "a.md", fingerprint: original, origin: "external", created: null });
    await drain();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    expect(f.doc(a).phase).toBe("idle");
    // 消失の状態も外れている：保存は消失にならない
    f.holdReadLate = false;
    f.type(a, 0, "x");
    await f.manager.saveFront();
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  /** d/n.md を開き、d ごと外部で消す。edited なら入力して自動保存で消失を見つけ、消失の選択を尋ねている状態にする */
  async function folderGone(edited: boolean): Promise<DocId> {
    await f.mock.invoke("create_folder", { path: "d" });
    await f.mock.invoke("save_note", { path: "d/n.md", text: "元\n", bom: false, expected: null });
    const n = await f.open("d/n.md");
    if (edited) {
      f.ui.holdMissing = true;
      f.type(n, 0, "自分");
    }
    f.mock.externalRemove("d");
    await tick();
    await f.manager.settleExternal();
    if (edited) {
      await tick(2000);
      await tick();
      expect(f.doc(n).phase).toBe("missing");
      expect(f.ui.heldMissing).toHaveLength(1);
    }
    expect(f.notices.get(n)?.kind).toBe("removed");
    return n;
  }

  /** 別のフォルダ e を作り（withNote なら e/n.md も）、e を d へ名前変更する（フォルダの renamed）。 */
  async function renameFolderIntoPlace(withNote: boolean): Promise<void> {
    f.mute = true;
    await f.mock.invoke("create_folder", { path: "e" });
    await f.mock.invoke("save_note", {
      path: withNote ? "e/n.md" : "e/other.md",
      text: "別の版\n",
      bom: false,
      expected: null,
    });
    f.mock.externalRename("e", "d");
    f.mute = false;
    await deliver({ type: "renamed", from: "e", to: "d", kind: "folder", origin: "external" });
    await drain();
  }

  it("移動先のフォルダに目的のノートが無ければ、未編集のタブは読み込もうとせず、消失のまま", async () => {
    const n = await folderGone(false);
    await renameFolderIntoPlace(false);
    expect(f.notifications.filter((x) => x.level !== "info")).toEqual([]);
    expect(f.notices.get(n)?.kind).toBe("removed");
    expect(f.text(n)).toBe("元\n");
    expect(f.doc(n).phase).toBe("idle");
  });

  it("移動先のフォルダに目的のノートがあれば、未編集のタブは読み込み直す", async () => {
    const n = await folderGone(false);
    await renameFolderIntoPlace(true);
    expect(f.text(n)).toBe("別の版\n");
    expect(f.notices.get(n)).toBeNull();
    expect(f.doc(n).externalChange).toBe(false);
  });

  it("移動先のフォルダに目的のノートが無ければ、消失の問いを取り下げず、保存もし直さない", async () => {
    const n = await folderGone(true);
    const savesBefore = f.saves.length;
    await renameFolderIntoPlace(false);
    expect(f.ui.withdrawn).toBe(0);
    expect(f.ui.heldMissing).toHaveLength(1);
    expect(f.doc(n).phase).toBe("missing");
    expect(f.notices.get(n)?.kind).toBe("removed");
    expect(f.saves.length).toBe(savesBefore);
    expect(f.mock.fileText("d/n.md")).toBeNull();
    expect(f.text(n)).toBe("自分元\n");
  });

  it("移動先のフォルダに目的のノートがあれば、消失の問いを取り下げ、両方の本文を保ったまま競合へ移す", async () => {
    const n = await folderGone(true);
    await renameFolderIntoPlace(true);
    expect(f.ui.withdrawn).toBe(1);
    expect(f.doc(n).phase).toBe("conflict");
    expect(f.text(n)).toBe("自分元\n");
    expect(f.mock.fileText("d/n.md")).toBe("別の版\n");
  });

  it("読み込みを止めたまま a.md → c.md → a.md と別名で保存しても、前の a.md の通知を当てはめない", async () => {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1); // 外部の変更の読み込み直しが応答を待っている
    f.mock.externalRemove("a.md"); // removed はその後ろで待つ
    await tick();
    f.holdReadLate = false;
    f.ui.pathAnswers.push("c.md");
    expect(await f.manager.saveAs(a)).toBe(true);
    f.ui.pathAnswers.push("a.md");
    expect(await f.manager.saveAs(a)).toBe(true);
    expect(f.doc(a).path).toBe("a.md");
    f.releaseRead();
    await drain();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    expect(f.doc(a).phase).toBe("idle");
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "a.md" })).fingerprint);
    expect(f.mock.fileText("a.md")).toBe("# A\r\n本文\r\n");
    // 新しい a.md の保存は消失にならない
    f.type(a, 0, "!");
    await f.manager.saveFront();
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.mock.fileText("a.md")).toBe("!# A\r\n本文\r\n");
  });

  // ───── 試し直しをやめ、1 回の読み取りの結果を照合してから使う ─────

  it("最終 1：読む間に E8 で移動し、移動元を別のノートが占めても、別のノートの本文・指紋を採らず移動後のパスで読み直す", async () => {
    const a = await f.open("a.md");
    f.holdRead = true;
    f.mock.externalWrite("a.md", "外部\r\n"); // modified → a.md を読み始める（応答を止める）
    await tick();
    expect(f.heldReads).toHaveLength(1);
    // その間に E8 で a.md → c.md に移動し、確定する
    const r = await beginMove(f, "a.md", "c.md");
    if (!r.ok) throw new Error("移動できません");
    const result = await f.mock.invoke("rename_entry", { from: "a.md", to: "c.md", updateLinks: false, openNotes: [] });
    const moved = must(result.moved[0]);
    // E8 と同じく fingerprintAfterMove で付け替える（外部で変わっていれば元の基準のまま。契約 ipc.md の MovedNote）
    r.lock.commit(new Map([[a, fingerprintAfterMove(f.doc(a).fingerprint, moved)]]));
    f.manager.handleRetargeted(a, moved);
    // 移動元の a.md を別のノートが占める
    f.mock.externalWrite("a.md", "別のノート\r\n");
    await tick();
    f.holdRead = false;
    f.releaseRead(); // 止めていた読み取りは a.md（別のノート）を読む。応答は移動の確定の後
    await drain();
    expect(f.doc(a).path).toBe("c.md");
    expect(f.text(a)).toBe("外部\n");
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "c.md" })).fingerprint);
    expect(f.notices.get(a)).toBeNull();
  });

  it("最終 2：再出現の確認の応答を受ける前に新しい removed が届いたら、問いを取り下げず保存し直さない", async () => {
    const a = await f.open("a.md");
    f.ui.holdMissing = true;
    f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("a.md");
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    const savesBefore = f.saves.length;
    f.holdReadLate = true;
    f.mute = false;
    f.mock.externalWrite("a.md", "別の版\r\n"); // created → 確認の読み取り（応答を止める）
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.mock.externalRemove("a.md"); // 応答の前に、また消えた
    await tick();
    f.releaseRead();
    await drain();
    expect(f.ui.withdrawn).toBe(0);
    expect(f.ui.heldMissing).toHaveLength(1);
    expect(f.doc(a).phase).toBe("missing");
    expect(f.saves.length).toBe(savesBefore);
    expect(f.notices.get(a)?.kind).toBe("removed");
  });

  it("最終 2：確認の応答を受ける前にタブを閉じたら、読めなかった旨の警告を出さない", async () => {
    const b = await f.open("b.md");
    f.mock.failNext("read_note", { kind: "io", path: "b.md", message: "共有違反" });
    f.holdReadLate = true;
    await deliver({ type: "renamed", from: "x.md", to: "b.md", kind: "note", origin: "external" });
    expect(f.heldReads).toHaveLength(1);
    f.tabs.close(b);
    f.documents.unregister(b);
    f.releaseRead();
    await drain();
    expect(f.notifications.filter((x) => x.level !== "info")).toEqual([]);
  });

  /** b.md を開き、外部で中身を変えて、指紋の無い renamed（移動先が b.md）だけを届ける。readFails なら読み取りを 1 回失敗させる */
  async function renamedOver(readFails: boolean, typeFirst: boolean): Promise<DocId> {
    const b = await f.open("b.md");
    if (typeFirst) f.type(b, 0, "自分");
    f.mute = true;
    f.mock.externalWrite("b.md", "外部の版\n");
    f.mute = false;
    if (readFails) f.mock.failNext("read_note", { kind: "io", path: "b.md", message: "共有違反" });
    f.reads.length = 0;
    await deliver({ type: "renamed", from: "x.md", to: "b.md", kind: "note", origin: "external" });
    await drain();
    return b;
  }

  it("最終 3：置き換えの確認で読んだ内容をそのまま採用する（読み取りは 1 回）", async () => {
    const b = await renamedOver(false, false);
    expect(f.reads).toEqual(["b.md"]);
    expect(f.text(b)).toBe("外部の版\n");
    expect(f.notices.get(b)).toBeNull();
    expect(f.doc(b).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "b.md" })).fingerprint);
  });

  it("最終 4：読めなければ試し直さずに知らせて帯を出し、帯の「今すぐ確かめる」で読めるようになった本文を反映する（未編集）", async () => {
    const b = await renamedOver(true, false);
    expect(f.reads).toEqual(["b.md"]);
    expect(f.text(b)).toBe("B\n");
    expect(f.notices.get(b)?.kind).toBe("modified");
    expect(f.doc(b).externalChange).toBe(true);
    expect(f.notifications.filter((x) => x.level === "warning").map((x) => x.message).join()).toContain("読み込めませんでした");
    await f.manager.checkExternal(b);
    expect(f.text(b)).toBe("外部の版\n");
    expect(f.notices.get(b)).toBeNull();
    expect(f.doc(b).externalChange).toBe(false);
  });

  it("最終 4：未保存の入力があれば、帯の「今すぐ確かめる」は入力を保ったまま競合の確認へ進む", async () => {
    const b = await renamedOver(true, true);
    expect(f.notices.get(b)?.kind).toBe("modified");
    expect(f.text(b)).toBe("自分B\n");
    await f.manager.checkExternal(b);
    await tick();
    expect(f.doc(b).phase).toBe("conflict");
    expect(f.ui.conflicts.at(-1)?.mine).toBe("自分B\n");
    expect(f.ui.conflicts.at(-1)?.disk).toBe("外部の版\n");
    expect(f.text(b)).toBe("自分B\n");
    expect(f.mock.fileText("b.md")).toBe("外部の版\n");
  });

  it("最終 4：modified の自動の読み込みが読めなくても、知らせて帯を出し、帯から読み込み直せる", async () => {
    const a = await f.open("a.md");
    f.mock.failNext("read_note", { kind: "io", path: "a.md", message: "共有違反" });
    f.mock.externalWrite("a.md", "外部\r\n");
    await drain();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notices.get(a)?.kind).toBe("modified");
    expect(f.notifications.filter((x) => x.level === "warning")).toHaveLength(1);
    expect(f.notifications.filter((x) => x.level === "error")).toEqual([]);
    await f.manager.checkExternal(a);
    expect(f.text(a)).toBe("外部\n");
    expect(f.notices.get(a)).toBeNull();
  });

  it("最終 5：移動先のフォルダに同じ名前のフォルダしか無ければ（wrongKind）、ノートは無いものとして消失のまま", async () => {
    await f.mock.invoke("create_folder", { path: "d" });
    await f.mock.invoke("save_note", { path: "d/n.md", text: "元\n", bom: false, expected: null });
    const n = await f.open("d/n.md");
    f.mock.externalRemove("d");
    await tick();
    await f.manager.settleExternal();
    expect(f.notices.get(n)?.kind).toBe("removed");
    f.mute = true;
    await f.mock.invoke("create_folder", { path: "e" });
    await f.mock.invoke("create_folder", { path: "e/n.md" });
    f.mock.externalRename("e", "d");
    f.mute = false;
    await deliver({ type: "renamed", from: "e", to: "d", kind: "folder", origin: "external" });
    await drain();
    expect(f.notices.get(n)?.kind).toBe("removed");
    expect(f.notifications.filter((x) => x.level !== "info")).toEqual([]);
    expect(f.text(n)).toBe("元\n");
  });

  it("最終 6：同じタブの modified が 2 件同じ配列で届いても、古い方は読まずにやめ、内部のエラーを出さない", async () => {
    const a = await f.open("a.md");
    f.mute = true;
    f.mock.externalWrite("a.md", "版1\r\n");
    const fp1 = (await f.mock.invoke("read_note", { path: "a.md" })).fingerprint;
    f.mock.externalWrite("a.md", "版2\r\n");
    const fp2 = (await f.mock.invoke("read_note", { path: "a.md" })).fingerprint;
    f.mute = false;
    f.reads.length = 0;
    f.manager.handleVaultChanged({
      session: must(f.mock.session),
      changes: [
        { type: "modified", path: "a.md", fingerprint: fp1, origin: "external", created: null },
        { type: "modified", path: "a.md", fingerprint: fp2, origin: "external", created: null },
      ],
    });
    await drain();
    expect(f.reads).toEqual(["a.md"]);
    expect(f.text(a)).toBe("版2\n");
    expect(f.notifications.filter((x) => x.level !== "info")).toEqual([]);
  });

  it("最終 7：保存中は読み始めない（保存の結果を待ってから扱う）", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.hold = true;
    const saving = f.manager.saveFront();
    await tick();
    expect(f.held).toHaveLength(1);
    f.reads.length = 0;
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick(1000);
    expect(f.reads).toEqual([]);
    f.hold = false;
    f.release();
    await saving;
    await drain();
    // 保存は外部の版と競合し、入力は残る（読み込み直しで消さない）
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.mock.fileText("a.md")).toBe("外部\r\n");
  });

  // ───── 応答の直後に同期的に照合し、同じ区間で反映する ─────

  /** a.md を開き、外部の変更の通知で読み始めさせ、読み取りの応答を止める（読んだ内容は版「外部」） */
  async function heldReload(): Promise<DocId> {
    const a = await f.open("a.md");
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.holdReadLate = false;
    return a;
  }

  it("確認 1：応答と同時に removed が届いたら、古い応答の本文を採らず削除の帯を出す", async () => {
    const a = await heldReload();
    f.mute = true;
    f.mock.externalRemove("a.md");
    f.mute = false;
    f.releaseRead(); // 応答を解き放つのと同じ同期の区間で removed を届ける
    f.manager.handleVaultChanged({
      session: must(f.mock.session),
      changes: [{ type: "removed", path: "a.md", kind: "note", origin: "external" }],
    });
    await drain();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notices.get(a)?.kind).toBe("removed");
  });

  it("確認 1：消失の問い中に、確認の応答と同時に removed が届いたら、問いを取り下げず保存し直さない", async () => {
    const a = await f.open("a.md");
    f.ui.holdMissing = true;
    f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("a.md");
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    const savesBefore = f.saves.length;
    f.holdReadLate = true;
    f.mute = false;
    f.mock.externalWrite("a.md", "別の版\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.holdReadLate = false;
    f.mute = true;
    f.mock.externalRemove("a.md");
    f.mute = false;
    f.releaseRead();
    f.manager.handleVaultChanged({
      session: must(f.mock.session),
      changes: [{ type: "removed", path: "a.md", kind: "note", origin: "external" }],
    });
    await drain();
    expect(f.ui.withdrawn).toBe(0);
    expect(f.doc(a).phase).toBe("missing");
    expect(f.saves.length).toBe(savesBefore);
  });

  it("確認 1：失敗の応答と同時にタブを閉じたら、警告を出さない", async () => {
    const a = await f.open("a.md");
    f.mock.failNext("read_note", { kind: "io", path: "a.md", message: "共有違反" });
    f.holdReadLate = true;
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.releaseRead();
    f.tabs.close(a);
    f.documents.unregister(a);
    await drain();
    expect(f.notifications.filter((x) => x.level !== "info")).toEqual([]);
  });

  it("確認 1：応答と同時に Vault の番号が変わったら、古い応答の本文を採らない", async () => {
    const a = await heldReload();
    f.releaseRead();
    f.sessionOverride = 999;
    await drain();
    expect(f.text(a)).toBe("# A\n本文\n");
    expect(f.notifications.filter((x) => x.level !== "info")).toEqual([]);
  });

  it("確認 2：読み取り専用のタブも、読めなかったら帯を出し、帯の「今すぐ確かめる」で読み込み直して読み取り専用の状態も更新する", async () => {
    const r = await f.open("lonecr.md");
    expect(f.doc(r).readOnly).toBe("loneCr");
    f.mock.failNext("read_note", { kind: "io", path: "lonecr.md", message: "共有違反" });
    f.mock.externalWrite("lonecr.md", "直した\n");
    await drain();
    expect(f.notices.get(r)?.kind).toBe("modified");
    expect(f.doc(r).externalChange).toBe(true);
    expect(f.notifications.filter((x) => x.level === "warning").map((x) => x.message).join()).toContain("今すぐ確かめる");
    await f.manager.checkExternal(r);
    expect(f.text(r)).toBe("直した\n");
    expect(f.doc(r).readOnly).toBeNull();
    expect(f.notices.get(r)).toBeNull();
  });

  it("確認 2：消失の問い中に読めなかったときの警告は、帯に出る「対処を選ぶ…」を案内する", async () => {
    const a = await f.open("a.md");
    f.ui.holdMissing = true;
    f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("a.md");
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    f.mock.externalWrite("a.md", "別の版\r\n");
    f.mute = false;
    f.mock.failNext("read_note", { kind: "io", path: "a.md", message: "共有違反" });
    await deliver({ type: "created", path: "a.md", kind: "note", origin: "external", modified: null, created: null });
    await drain();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.ui.withdrawn).toBe(0);
    const warnings = f.notifications.filter((x) => x.level === "warning").map((x) => x.message).join();
    expect(warnings).toContain("対処を選ぶ…");
    expect(warnings).not.toContain("今すぐ確かめる");
  });

  it("確認 3：保存の待ちが解けた直後に保存が始まったら、読み始めない", async () => {
    const a = await f.open("a.md");
    const original = f.documents.waitUntilNotSaving.bind(f.documents);
    let armed = true;
    let ticket = null as ReturnType<typeof f.documents.beginSave>;
    // 待ちが解けて呼び出し側に戻るまでの間に、保存（別名で保存など）が始まる
    f.documents.waitUntilNotSaving = async (docId: DocId) => {
      await original(docId);
      if (armed && docId === a) {
        armed = false;
        ticket = f.documents.beginSave(docId);
      }
    };
    f.reads.length = 0;
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick(100);
    expect(ticket).not.toBeNull();
    expect(f.reads).toEqual([]); // 保存中は読み始めない
    f.documents.failSave(must(ticket), "試験");
    await drain();
    expect(f.reads).toEqual([]); // 保存失敗の状態なので読まずに帯を出す
    expect(f.notices.get(a)?.kind).toBe("modified");
  });

  it("確認 3：応答のときの E8 の予約が取り消されたら、同じパスを読み直さず手元の応答を照合して使う", async () => {
    const a = await heldReload();
    f.reads.length = 0;
    const r = await beginMove(f, "a.md", "moved.md");
    if (!r.ok) throw new Error("移動できません");
    f.releaseRead(); // 予約中に応答が届く
    await tick();
    r.lock.release(); // 移動を取り消す
    await drain();
    expect(f.reads).toEqual([]); // 読み直していない
    expect(f.doc(a).path).toBe("a.md");
    expect(f.text(a)).toBe("外部\n");
    expect(f.notices.get(a)).toBeNull();
  });

  // ───── E8 の予約が続く場合・帯の操作名・応答と反映の間のマイクロタスク ─────

  it("確認(2) 1：応答の後に E8 の予約が続けて入っても、2 件目で付け替えられたら移動先の新しい版を読む", async () => {
    const a = await heldReload(); // a.md の外部の版「外部」を読んだが、応答を止めている
    const r1 = await beginMove(f, "a.md", "x.md");
    if (!r1.ok) throw new Error("移動できません");
    f.releaseRead(); // 1 件目の予約中に応答が届く（採用は保留）
    await tick();
    f.reads.length = 0;
    // 1 件目を取り消した直後に、同じノートを c.md へ移す 2 件目の予約が入る
    r1.lock.release();
    const second = beginMove(f, "a.md", "c.md");
    const r2 = await second;
    if (!r2.ok) throw new Error("移動できません");
    // ディスクでは移動が済み、タブの付け替えの前に c.md に外部の版 B が届く（タブはまだ a.md なので、この通知は当たらない）
    const result = await f.mock.invoke("rename_entry", { from: "a.md", to: "c.md", updateLinks: false, openNotes: [] });
    const moved = must(result.moved[0]);
    f.mock.externalWrite("c.md", "外部B\r\n");
    await tick();
    r2.lock.commit(new Map([[a, fingerprintAfterMove(f.doc(a).fingerprint, moved)]]));
    f.manager.handleRetargeted(a, moved);
    await drain();
    expect(f.doc(a).path).toBe("c.md");
    expect(f.reads).toEqual(["c.md"]); // 付け替えられたので、引き継いだ通知で移動先を読んだ
    expect(f.text(a)).toBe("外部B\n");
    expect(f.doc(a).fingerprint).toEqual((await f.mock.invoke("read_note", { path: "c.md" })).fingerprint);
  });

  it("確認(2) 2：保存失敗中に読めなかったときの警告は、帯の「今すぐ再試行」を案内する（帯の操作名と同じ）", async () => {
    const a = await f.open("a.md");
    f.mock.failNext("save_note", { kind: "saveFailed", path: "a.md", message: "ディスクが一杯" });
    f.type(a, 0, "自分");
    await f.manager.saveFront();
    expect(f.doc(a).phase).toBe("failed");
    f.mock.failNext("read_note", { kind: "io", path: "a.md", message: "共有違反" });
    await deliver({ type: "created", path: "a.md", kind: "note", origin: "external", modified: null, created: null });
    await drain();
    const warnings = f.notifications.filter((x) => x.level === "warning").map((x) => x.message);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`「${BANNER_ACTIONS.retry}」`);
    expect(bannerActionForExternal(f.doc(a))).toBe(BANNER_ACTIONS.retry);
  });

  it("確認(2) 2：競合中に読めなかったときの警告は、帯の「どちらを残すか選ぶ…」を案内する（帯の操作名と同じ）", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalWrite("a.md", "外部\r\n");
    f.mute = false;
    await f.manager.saveFront();
    await tick();
    expect(f.doc(a).phase).toBe("conflict");
    f.mock.failNext("read_note", { kind: "io", path: "a.md", message: "共有違反" });
    await deliver({ type: "renamed", from: "x.md", to: "a.md", kind: "note", origin: "external" });
    await drain();
    const warnings = f.notifications.filter((x) => x.level === "warning").map((x) => x.message);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`「${BANNER_ACTIONS.chooseConflict}」`);
    expect(bannerActionForExternal(f.doc(a))).toBe(BANNER_ACTIONS.chooseConflict);
  });

  it("確認(2) 2：帯の操作名は帯の分岐と同じ順で決まる（読み取り専用なら外部変更の帯）", () => {
    expect(bannerActionForExternal({ readOnly: null, phase: "idle" })).toBe(BANNER_ACTIONS.check);
    expect(bannerActionForExternal({ readOnly: null, phase: "failed" })).toBe(BANNER_ACTIONS.retry);
    expect(bannerActionForExternal({ readOnly: null, phase: "conflict" })).toBe(BANNER_ACTIONS.chooseConflict);
    expect(bannerActionForExternal({ readOnly: null, phase: "missing" })).toBe(BANNER_ACTIONS.chooseMissing);
    expect(bannerActionForExternal({ readOnly: "loneCr", phase: "idle" })).toBe(BANNER_ACTIONS.check);
  });

  it("確認(2) 3：IPC の応答を受けた直後のマイクロタスクでは、もう反映が済んでいる（応答の受け取りと反映の間に処理が入らない）", async () => {
    const a = await f.open("a.md");
    const observed: string[] = [];
    // 応答が解決するのと同じ区切りで、その次のマイクロタスクに観測を入れる（応答を待つ処理の再開の直後に走る）
    f.afterRead = () => observed.push(f.text(a));
    f.mock.externalWrite("a.md", "外部\r\n");
    await drain();
    f.afterRead = null;
    expect(observed).toEqual(["外部\n"]);
    expect(f.text(a)).toBe("外部\n");
  });
});

describe("外部で削除されたノートが作り直された（O1：OneDrive の同期で「消えて、作られた」と届く）", () => {
  it("未保存の内容が無ければ、作り直されたファイルを読み込み直して帯を消す", async () => {
    const a = await f.open("a.md");
    f.mock.externalRemove("a.md");
    await tick();
    expect(f.notices.get(a)?.kind).toBe("removed");
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    await tick();
    expect(f.text(a)).toBe("別の PC の版\n");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    expect(displayStatus(f.doc(a))).toBe("saved");
    // 読み込み直した内容が次の保存の基準（競合にならない）
    f.type(a, 0, "!");
    await f.manager.saveFront();
    expect(f.mock.fileText("a.md")).toBe("!別の PC の版\r\n");
  });

  it("未保存の内容があれば読み込み直さず、帯を「変更された」にして次の保存で競合として尋ねる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalRemove("a.md");
    await tick();
    f.mock.externalWrite("a.md", "別の PC の版\r\n");
    await tick();
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.notices.get(a)?.kind).toBe("modified");
    f.ui.conflictAnswers.push("later");
    await tick(2000);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.ui.conflicts[0]?.disk).toBe("別の PC の版\r\n");
    expect(f.mock.fileText("a.md")).toBe("別の PC の版\r\n");
  });

  it("帯が出ていないタブ（別のパスの作成）には何もしない", async () => {
    const a = await f.open("a.md");
    f.mock.externalWrite("new.md", "新しい\n");
    await tick();
    expect(f.notices.get(a)).toBeNull();
    expect(f.text(a)).toBe("# A\n本文\n");
  });
});

describe("外部変更（設計書 8.4）", () => {
  it("未保存の内容が無ければ読み込み直す", async () => {
    const a = await f.open("a.md");
    f.mock.externalWrite("a.md", "外部の内容\r\n");
    await tick();
    expect(f.text(a)).toBe("外部の内容\n");
    expect(f.doc(a).externalChange).toBe(false);
    expect(f.manager.baselineOf(a)?.baseBody).toBe("外部の内容\r\n");
    // 読み込み直しは版番号を進めない
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("未保存の内容があれば読み込み直さず帯を出し、次の保存で競合として尋ねる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    expect(f.text(a)).toBe("自分# A\n本文\n");
    expect(f.doc(a).externalChange).toBe(true);
    expect(f.notices.get(a)?.kind).toBe("modified");
    f.ui.conflictAnswers.push("later");
    await tick(2000);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.ui.conflicts).toHaveLength(1);
    expect(f.ui.conflicts[0]?.mine).toBe("自分# A\n本文\n");
    expect(f.ui.conflicts[0]?.disk).toBe("外部\r\n");
    // 競合中は自動保存しない（ファイルは外部の内容のまま）
    f.type(a, 0, "!");
    await tick(10_000);
    expect(f.mock.fileText("a.md")).toBe("外部\r\n");
    expect(displayStatus(f.doc(a))).toBe("conflict");
  });

  it("保存中に届いた外部変更は、保存の結果を待ってから扱う", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 0, "x");
    const saving = f.manager.saveFront();
    await tick();
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    expect(f.text(a)).toBe("x# A\n本文\n"); // 保存中は読み込み直さない
    f.ui.conflictAnswers.push("later");
    f.release();
    await saving;
    await tick();
    expect(f.doc(a).phase).toBe("conflict");
  });

  it("自分の保存の指紋と同じ変更の通知は無視する", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    await f.manager.saveFront();
    f.manager.handleVaultChanged({
      session: f.mock.session,
      changes: [{ type: "modified", path: "a.md", fingerprint: f.doc(a).fingerprint, origin: "external", created: null }],
    });
    await tick();
    expect(f.doc(a).externalChange).toBe(false);
  });
});

describe("違う Vault のイベント（C2、契約 ipc.md 6 章の session）", () => {
  it("開いている Vault と番号が違う vault-changed は無視する", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    const changes = [{ type: "removed" as const, path: "a.md", kind: "note" as const, origin: "external" as const }];
    f.manager.handleVaultChanged({ session: f.mock.session + 1, changes });
    await tick();
    expect(f.doc(a).externalChange).toBe(false);
    // 同じ番号なら外部変更として扱う
    f.manager.handleVaultChanged({ session: f.mock.session, changes });
    await tick();
    expect(f.doc(a).externalChange).toBe(true);
  });
});

describe("競合のダイアログ（設計書 8.4）", () => {
  async function conflicted(): Promise<DocId> {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    return a;
  }

  it("自分の内容で上書きする", async () => {
    const a = await conflicted();
    f.ui.conflictAnswers.push("overwrite");
    await f.manager.saveFront();
    await tick();
    expect(f.mock.fileText("a.md")).toBe("自分# A\r\n本文\r\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.doc(a).externalChange).toBe(false);
  });

  it("外部の内容を読み込む（自分の未保存の内容は捨てる）", async () => {
    const a = await conflicted();
    f.ui.conflictAnswers.push("reload");
    await f.manager.saveFront();
    await tick();
    expect(f.text(a)).toBe("外部\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
    // 読み込み直した内容が次の保存の基準
    f.type(a, 2, "!");
    await f.manager.saveFront();
    expect(f.mock.fileText("a.md")).toBe("外部!\r\n");
  });

  it("自分の内容を別名で保存する（元のファイルは外部の内容のまま、タブは新しいパスになる）", async () => {
    const a = await conflicted();
    f.ui.conflictAnswers.push("save-as");
    f.ui.pathAnswers.push("a (自分の版)");
    await f.manager.saveFront();
    await tick();
    expect(f.ui.paths[0]?.initial).toBe("a (自分の版).md");
    expect(f.mock.fileText("a (自分の版).md")).toBe("自分# A\r\n本文\r\n");
    expect(f.mock.fileText("a.md")).toBe("外部\r\n");
    expect(f.doc(a).path).toBe("a (自分の版).md");
    expect(f.tabs.get(a)?.path).toBe("a (自分の版).md");
    expect(f.editor.getPath(a)).toBe("a (自分の版).md");
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("別名で保存の保存先が既にあれば、保存せず競合のまま残す", async () => {
    const a = await conflicted();
    f.ui.conflictAnswers.push("save-as");
    f.ui.pathAnswers.push("b.md");
    await f.manager.saveFront();
    await tick();
    expect(f.mock.fileText("b.md")).toBe("B\n");
    expect(f.doc(a).phase).toBe("conflict");
    expect(hasUnsavedChanges(f.doc(a))).toBe(true);
    // 内容は失われず、その後上書きできる
    f.ui.conflictAnswers.push("overwrite");
    await f.manager.saveFront();
    expect(f.mock.fileText("a.md")).toBe("自分# A\r\n本文\r\n");
  });
});

describe("ファイルの消失（設計書 8.4）", () => {
  async function missing(): Promise<DocId> {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalRemove("a.md");
    await tick();
    expect(f.notices.get(a)?.kind).toBe("removed");
    expect(f.doc(a).externalChange).toBe(true);
    return a;
  }

  it("保存で消失を見つけたら尋ね、元の場所に作り直す", async () => {
    const a = await missing();
    f.ui.missingAnswers.push("recreate");
    await tick(2000);
    await tick();
    expect(f.ui.missings).toHaveLength(1);
    expect(f.mock.fileText("a.md")).toBe("自分# A\r\n本文\r\n");
    expect(displayStatus(f.doc(a))).toBe("saved");
    expect(f.saves.at(-1)?.expected).toBeNull();
  });

  it("別の場所に保存する", async () => {
    const a = await missing();
    f.ui.missingAnswers.push("later");
    await tick(2000);
    expect(f.doc(a).phase).toBe("missing");
    f.ui.missingAnswers.push("save-elsewhere");
    f.ui.pathAnswers.push("新しい場所/a.md");
    await f.mock.invoke("create_folder", { path: "新しい場所" });
    await f.manager.saveFront();
    expect(f.mock.fileText("新しい場所/a.md")).toBe("自分# A\r\n本文\r\n");
    expect(f.doc(a).path).toBe("新しい場所/a.md");
    expect(displayStatus(f.doc(a))).toBe("saved");
  });

  it("破棄するとタブを閉じる", async () => {
    const a = await missing();
    f.ui.missingAnswers.push("discard");
    await f.manager.saveFront();
    // Ctrl+S の保存で消失を見つけ、選択を尋ねる
    await tick();
    expect(f.closed).toEqual([a]);
    expect(f.mock.exists("a.md")).toBe(false);
  });

  it("外部で移動されたら、移動先を添えて尋ねる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    f.mock.externalRename("a.md", "別/a.md");
    await tick();
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "別/a.md" });
    await tick(2000);
    await tick();
    expect(f.ui.missings[0]?.movedTo).toBe("別/a.md");
  });
});

describe("未保存の確認（setUnsavedGuard。設計書 8.2）", () => {
  it("未保存のノートが無ければ尋ねない", async () => {
    const a = await f.open("a.md");
    expect(await f.manager.confirmLeave([a], "close-tab")).toBe(true);
    expect(f.ui.unsaved).toHaveLength(0);
  });

  it("保存を選ぶと保存してから続ける", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    f.ui.unsavedAnswers.push("save");
    expect(await f.manager.confirmLeave([a], "close-tab")).toBe(true);
    expect(f.mock.fileText("a.md")).toBe("x# A\r\n本文\r\n");
  });

  it("破棄を選ぶと保存せずに続ける（尋ねている間・その後も自動保存しない）", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    let answer: (c: UnsavedChoice) => void = () => {};
    vi.spyOn(f.ui, "askUnsaved").mockImplementation(() => new Promise((r) => (answer = r)));
    const leaving = f.manager.confirmLeave([a], "close-tab");
    await tick(5000);
    expect(f.saves).toHaveLength(0);
    answer("discard");
    expect(await leaving).toBe(true);
    await tick(5000);
    expect(f.saves).toHaveLength(0);
  });

  it("取りやめると false を返し、自動保存は再開する", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    f.ui.unsavedAnswers.push("cancel");
    expect(await f.manager.confirmLeave([a], "close-tab")).toBe(false);
    f.type(a, 0, "y");
    await tick(2000);
    expect(f.mock.fileText("a.md")).toBe("yx# A\r\n本文\r\n");
  });

  it("取りやめた後は、入力しなくても自動保存を続ける（尋ねている間に止めた分）", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    f.ui.unsavedAnswers.push("cancel");
    expect(await f.manager.confirmLeave([a], "close-tab")).toBe(false);
    await tick(2000);
    expect(f.mock.fileText("a.md")).toBe("x# A\r\n本文\r\n");
  });

  it("別名で保存を選ぶと、新しいパスに保存してから続ける", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    f.ui.unsavedAnswers.push("save-as");
    f.ui.pathAnswers.push("c.md");
    expect(await f.manager.confirmLeave([a], "close-tab")).toBe(true);
    expect(f.mock.fileText("c.md")).toBe("x# A\r\n本文\r\n");
    expect(f.mock.fileText("a.md")).toBe("# A\r\n本文\r\n");
  });

  it("保存できなかったら、もう一度尋ねる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    f.mock.failNext("save_note", { kind: "saveFailed", path: "a.md", message: "失敗" });
    f.ui.unsavedAnswers.push("save", "cancel");
    expect(await f.manager.confirmLeave([a], "close-tab")).toBe(false);
    expect(f.ui.unsaved).toHaveLength(2);
    expect(f.ui.unsaved[1]?.status).toBe("failed");
    expect(f.ui.unsaved[1]?.lastError).toContain("失敗");
  });

  it("競合中のノートで保存を選ぶと、競合の選択を尋ねる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    f.ui.unsavedAnswers.push("save");
    f.ui.conflictAnswers.push("overwrite");
    expect(await f.manager.confirmLeave([a], "switch-vault")).toBe(true);
    expect(f.mock.fileText("a.md")).toBe("自分# A\r\n本文\r\n");
  });
});

describe("終了（設計書 8.2）", () => {
  it("すべてのノートを保存してから終了してよいと答える", async () => {
    const a = await f.open("a.md");
    const b = await f.open("b.md");
    f.type(a, 0, "1");
    f.type(b, 0, "2");
    expect(await f.manager.prepareExit()).toBe(true);
    expect(f.ui.unsaved).toHaveLength(0);
    expect(f.mock.fileText("a.md")).toBe("1# A\r\n本文\r\n");
    expect(f.mock.fileText("b.md")).toBe("2B\n");
  });

  it("保存中の入力も、最新の版の保存が終わるまで待つ", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 0, "1");
    void f.manager.saveFront();
    await tick();
    f.type(a, 0, "2");
    const exiting = f.manager.prepareExit();
    await tick();
    f.release();
    await tick();
    f.release();
    expect(await exiting).toBe(true);
    expect(f.mock.fileText("a.md")).toBe("21# A\r\n本文\r\n");
  });

  it("保存できないノートがあれば終了を止めて確認する", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "1");
    f.mock.failNext("save_note", { kind: "accessDenied", path: "a.md" });
    f.ui.unsavedAnswers.push("cancel");
    expect(await f.manager.prepareExit()).toBe(false);
    expect(f.ui.unsaved[0]?.reason).toBe("exit");
    expect(f.ui.unsaved[0]?.status).toBe("failed");
  });
});

describe("読み込み直しの基準（契約 2.3 の表）", () => {
  it("読み込み直すと、原文と新しい改行の改行コードを作り直す", async () => {
    const a = await f.open("b.md"); // LF のノート
    expect(f.manager.baselineOf(a) ?? null).toBeNull(); // 必要になるまで作らない
    f.mock.externalWrite("b.md", "x\r\ny\r\n"); // 外部で CRLF に
    await tick();
    expect(f.manager.baselineOf(a)?.eol).toBe("\r\n");
    f.type(a, 1, "\nz");
    await f.manager.saveFront();
    expect(f.mock.fileText("b.md")).toBe("x\r\nz\r\ny\r\n");
  });

  it("読み取り専用のノートが外部で直されたら、編集できるようにする", async () => {
    const c = await f.open("lonecr.md");
    f.mock.externalWrite("lonecr.md", "a\r\nb\n");
    await tick();
    expect(f.doc(c).readOnly).toBeNull();
    expect(f.editor.isReadOnly(c)).toBe(false);
    f.type(c, 0, "!");
    await f.manager.saveFront();
    expect(f.mock.fileText("lonecr.md")).toBe("!a\r\nb\n");
  });
});

describe("非同期の待ちの途中の入力・API の編集・変換", () => {
  it("未保存の確認の別名で保存：書き込みを待つ間の入力も、新しいパスに保存してから離れる", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "1");
    f.hold = true;
    f.ui.unsavedAnswers.push("save-as");
    f.ui.pathAnswers.push("c.md");
    const leaving = f.manager.confirmLeave([a], "close-tab");
    await tick();
    expect(f.saves.at(-1)?.path).toBe("c.md");
    // 別名で保存の書き込みを待つ間の入力
    f.type(a, 0, "2");
    f.hold = false;
    f.release();
    expect(await leaving).toBe(true);
    expect(f.mock.fileText("c.md")).toBe("21# A\r\n本文\r\n");
    expect(f.doc(a).path).toBe("c.md");
    expect(hasUnsavedChanges(f.doc(a))).toBe(false);
  });

  it("未保存の確認の破棄は選んだ版にだけ効く：ほかのノートを尋ねている間の入力は尋ね直す", async () => {
    const a = await f.open("a.md");
    const b = await f.open("b.md");
    f.type(a, 0, "x");
    f.type(b, 0, "y");
    const asked: DocId[] = [];
    vi.spyOn(f.ui, "askUnsaved").mockImplementation((r) => {
      asked.push(r.docId);
      if (asked.length === 1) return Promise.resolve("discard"); // a を破棄
      if (asked.length === 2) {
        // b を尋ねている間に、破棄した a へ API の編集が入る
        expect(f.editor.applyEdits(a, [{ from: 0, to: 0, insert: "!" }])).toEqual({ ok: true });
        return Promise.resolve("save");
      }
      return Promise.resolve("save");
    });
    expect(await f.manager.confirmLeave([a, b], "switch-vault")).toBe(true);
    expect(asked).toEqual([a, b, a]);
    expect(f.mock.fileText("a.md")).toBe("!x# A\r\n本文\r\n");
    expect(f.mock.fileText("b.md")).toBe("yB\n");
  });

  it("未保存の確認の破棄：尋ねている間に入力があれば、その版は破棄せず尋ね直す", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    let n = 0;
    vi.spyOn(f.ui, "askUnsaved").mockImplementation(() => {
      n += 1;
      if (n === 1) {
        f.type(a, 0, "y");
        return Promise.resolve("discard");
      }
      return Promise.resolve("cancel");
    });
    expect(await f.manager.confirmLeave([a], "close-tab")).toBe(false);
    expect(n).toBe(2);
    // 取りやめた後は自動保存を続ける
    await tick(2000);
    expect(f.mock.fileText("a.md")).toBe("yx# A\r\n本文\r\n");
  });

  it("競合の「外部の内容を読み込む」：読み込みを待つ間の API の編集は消さず、尋ね直す", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    let calls = 0;
    vi.spyOn(f.ui, "askConflict").mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        f.holdRead = true;
        return Promise.resolve("reload");
      }
      return Promise.resolve("later");
    });
    await f.manager.saveFront();
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.holdRead = false;
    expect(f.editor.applyEdits(a, [{ from: 0, to: 0, insert: "!" }])).toEqual({ ok: true });
    f.releaseRead();
    await tick();
    expect(f.text(a)).toBe("!自分# A\n本文\n");
    expect(calls).toBe(2);
    expect(f.doc(a).phase).toBe("conflict");
    expect(f.notifications.some((n) => n.message.includes("外部の内容を読み込みませんでした"))).toBe(true);
  });

  it("競合の「外部の内容を読み込む」：入力が無ければ読み込む", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "自分");
    f.mock.externalWrite("a.md", "外部\r\n");
    await tick();
    f.ui.conflictAnswers.push("reload");
    f.holdRead = false;
    await f.manager.saveFront();
    await tick();
    expect(f.text(a)).toBe("外部\n");
  });

  it("終了：タブの一覧の保存を待つ間の入力があれば、保存と確認からやり直す", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "1");
    let calls = 0;
    const ok = await f.manager.prepareExit(() => {
      calls += 1;
      if (calls === 1) f.type(a, 0, "2");
      return Promise.resolve();
    });
    expect(ok).toBe(true);
    expect(calls).toBe(2);
    expect(f.mock.fileText("a.md")).toBe("21# A\r\n本文\r\n");
  });

  it("終了：タブの一覧の保存を待つ間に保存できない入力があれば、確認して止める", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "1");
    let calls = 0;
    f.ui.unsavedAnswers.push("cancel");
    const ok = await f.manager.prepareExit(() => {
      calls += 1;
      if (calls === 1) {
        f.type(a, 0, "2");
        f.mock.failNext("save_note", { kind: "accessDenied", path: "a.md" });
      }
      return Promise.resolve();
    });
    expect(ok).toBe(false);
    expect(f.ui.unsaved[0]?.reason).toBe("exit");
  });

  it("移動の一時停止を待つ間に変換が始まったら、変換の終了と 2 秒の待ちまで保存しない", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    const r = await beginMove(f, "a.md", "moved.md");
    if (!r.ok) throw new Error("移動できません");
    const saving = f.manager.saveFront();
    await tick();
    f.editor.simulateComposition(a, true);
    await f.mock.invoke("rename_entry", { from: "a.md", to: "moved.md", updateLinks: false, openNotes: [] });
    const fp = (await f.mock.invoke("read_note", { path: "moved.md" })).fingerprint;
    r.lock.commit(new Map([[a, fp]]));
    await saving;
    await tick(5000);
    expect(f.saves).toHaveLength(0);
    f.editor.simulateComposition(a, false);
    await tick(1999);
    expect(f.saves).toHaveLength(0);
    await tick(1);
    expect(f.saves.map((s) => s.path)).toEqual(["moved.md"]);
  });

  it("実行中の保存を待つ間に変換が始まったら、次の保存は変換の終了と 2 秒の待ちまでしない", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 0, "1");
    const first = f.manager.saveFront();
    await tick();
    f.type(a, 0, "2");
    const second = f.manager.saveFront(); // 実行中の保存の後で保存する要求
    f.editor.simulateComposition(a, true);
    f.hold = false;
    f.release();
    await Promise.all([first, second]);
    await tick(5000);
    expect(f.saves).toHaveLength(1);
    f.editor.simulateComposition(a, false);
    await tick(2000);
    expect(f.saves).toHaveLength(2);
    expect(f.mock.fileText("a.md")).toBe("21# A\r\n本文\r\n");
  });

  it("終了の保存（flush）は、実行中の保存を待つ間に変換が始まっても保存する", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 0, "1");
    const first = f.manager.saveFront();
    await tick();
    f.type(a, 0, "2");
    const flushing = f.manager.flush(a);
    f.editor.simulateComposition(a, true);
    f.hold = false;
    f.release();
    await Promise.all([first, flushing]);
    expect(f.mock.fileText("a.md")).toBe("21# A\r\n本文\r\n");
  });
});

describe("IME の延期と待ちの交錯", () => {
  it("実行中の保存に合流した flush が保存不要で終わっても、強制の属性は後の通常の保存に残らない", async () => {
    const a = await f.open("a.md");
    // ① 入力して通常の保存を始め、save_note の応答を止める
    f.hold = true;
    f.type(a, 0, "1");
    const first = f.manager.saveFront();
    await tick();
    // ② 追加の入力なしで flush（実行中の保存に合流する）
    const flushing = f.manager.flush(a);
    // ③ 保存を成功させ、両方の完了を待つ（flush の要求は「未保存なし」で終わる）
    f.hold = false;
    f.release();
    await Promise.all([first, flushing]);
    expect(f.saves).toHaveLength(1);
    // ④ 移動の一時停止をかけて入力し、通常の保存を要求する
    const r = await beginMove(f, "a.md", "moved.md");
    if (!r.ok) throw new Error("移動できません");
    f.type(a, 0, "2");
    const saving = f.manager.saveFront();
    await tick();
    // ⑤ 待つ間に変換を始め、一時停止を解く
    f.editor.simulateComposition(a, true);
    r.lock.release();
    await saving;
    await tick(5000);
    expect(f.editor.isComposing(a)).toBe(true);
    expect(f.saves).toHaveLength(1);
    // 変換を抜けてから 2 秒で最新の版を保存する
    f.editor.simulateComposition(a, false);
    await tick(1999);
    expect(f.saves).toHaveLength(1);
    await tick(1);
    expect(f.saves).toHaveLength(2);
    expect(f.mock.fileText("a.md")).toBe("21# A\r\n本文\r\n");
  });

  it("移動の一時停止を待つ間に変換が始まって終わったら、確定から 2 秒まで保存しない", async () => {
    const a = await f.open("a.md");
    // ① 入力して移動の一時停止をかける
    f.type(a, 0, "x");
    const r = await beginMove(f, "a.md", "moved.md");
    if (!r.ok) throw new Error("移動できません");
    // ② 通常の保存を要求して待たせる
    const saving = f.manager.saveFront();
    await tick();
    // ③ 変換を始め、入力し、変換を終える
    f.editor.simulateComposition(a, true);
    f.type(a, 0, "変換");
    f.editor.simulateComposition(a, false);
    // ④ 100 ミリ秒だけ進めて一時停止を解く
    await tick(100);
    r.lock.release();
    await saving;
    expect(f.saves).toHaveLength(0);
    await tick(1899);
    expect(f.saves).toHaveLength(0);
    // 確定から 2 秒で最新の版を保存する
    await tick(1);
    expect(f.saves).toHaveLength(1);
    expect(f.mock.fileText("a.md")).toBe("変換x# A\r\n本文\r\n");
  });

  it("実行中の保存を待つ間に変換が始まって終わったら、確定から 2 秒まで次の保存をしない", async () => {
    const a = await f.open("a.md");
    f.hold = true;
    f.type(a, 0, "1");
    const first = f.manager.saveFront();
    await tick();
    f.type(a, 0, "2");
    const second = f.manager.saveFront(); // 実行中の保存の後で保存する要求
    f.editor.simulateComposition(a, true);
    f.type(a, 0, "変換");
    f.editor.simulateComposition(a, false);
    await tick(100);
    f.hold = false;
    f.release();
    await Promise.all([first, second]);
    expect(f.saves).toHaveLength(1);
    await tick(1899);
    expect(f.saves).toHaveLength(1);
    await tick(1);
    expect(f.saves).toHaveLength(2);
    expect(f.mock.fileText("a.md")).toBe("変換21# A\r\n本文\r\n");
  });

  it("待つ間に変換があっても、終了の保存（flush）は待たずに保存する", async () => {
    const a = await f.open("a.md");
    f.type(a, 0, "x");
    const r = await beginMove(f, "a.md", "moved.md");
    if (!r.ok) throw new Error("移動できません");
    const flushing = f.manager.flush(a);
    await tick();
    f.editor.simulateComposition(a, true);
    f.type(a, 0, "変換");
    f.editor.simulateComposition(a, false);
    r.lock.release();
    await flushing;
    expect(f.mock.fileText("a.md")).toBe("変換x# A\r\n本文\r\n");
  });
});

/** 更新日時は回ごとに違うので、1 つの値に決めた。 */
const UNCOMPUTED = {
  modified: "134431175128098695",
  size: 2,
  sha256: "0270da4daac514f30bece5788a87ad7b800f59476d0d7e6f70d4b61fbc4f5e9e",
};

/**
 * `D` → `E`、続けて `E/a.md` → `E/f.md` と外部で名前を変えたときに、本物の監視から届いた `vault-changed` の列。
 * 外側の配列の 1 つが、1 回の `vault-changed` の `changes` である。`src-tauri/src/watcher/tests/repro.rs` の
 * `repro_events_of_folder_rename_then_child_rename` と `repro_events_of_folder_rename_then_uncomputed_child_rename` が
 * 書き出したものを写した。400 回とも、この 4 通りのどれかだった。作成日時は、書き出す側が空にしている。
 */
const FOLDER_THEN_CHILD: readonly { readonly name: string; readonly events: readonly VaultChange[][] }[] = [
  {
    name: "1 回の通知で届く",
    events: [
      [
        { type: "renamed", from: "D", to: "E", kind: "folder", origin: "external" },
        { type: "renamed", from: "E/a.md", to: "E/f.md", kind: "note", origin: "external" },
      ],
    ],
  },
  {
    name: "2 回の通知に分かれて届く",
    events: [
      [{ type: "renamed", from: "D", to: "E", kind: "folder", origin: "external" }],
      [{ type: "renamed", from: "E/a.md", to: "E/f.md", kind: "note", origin: "external" }],
    ],
  },
  {
    name: "1 回の通知で、最後の名前の modified と一緒に届く",
    events: [
      [
        { type: "renamed", from: "D", to: "E", kind: "folder", origin: "external" },
        { type: "renamed", from: "E/a.md", to: "E/f.md", kind: "note", origin: "external" },
        { type: "modified", path: "E/f.md", fingerprint: UNCOMPUTED, origin: "external", created: null },
      ],
    ],
  },
  {
    name: "2 回の通知に分かれ、1 回目に途中の名前の modified が入る",
    events: [
      [
        { type: "renamed", from: "D", to: "E", kind: "folder", origin: "external" },
        { type: "modified", path: "E/a.md", fingerprint: UNCOMPUTED, origin: "external", created: null },
      ],
      [{ type: "renamed", from: "E/a.md", to: "E/f.md", kind: "note", origin: "external" }],
    ],
  },
];

describe.each(FOLDER_THEN_CHILD)("フォルダの名前変更に続けて、中のノートの名前が変わった：$name", ({ events }) => {
  const finalNotice = { kind: "renamed", to: "E/f.md" };

  async function openNote(): Promise<DocId> {
    await f.mock.invoke("create_folder", { path: "D" });
    await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
    return f.open("D/a.md");
  }

  /** ディスクで 2 つの名前を変える（モックの通知は届けない）。 */
  function renameOnDisk(): void {
    f.mute = true;
    f.mock.externalRename("D", "E");
    f.mock.externalRename("E/a.md", "E/f.md");
    f.mute = false;
  }

  function send(changes: readonly VaultChange[]): void {
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [...changes] });
  }

  async function sendAll(): Promise<void> {
    for (const changes of events) {
      send(changes);
      await tick();
    }
    await f.manager.settleExternal();
  }

  it("保存済みのタブの帯は、最後の名前を示す", async () => {
    const a = await openNote();
    renameOnDisk();
    await sendAll();
    expect(f.notices.get(a)).toEqual(finalNotice);
    expect(f.doc(a).externalChange).toBe(true);
    expect(f.doc(a).path).toBe("D/a.md");
    expect(f.text(a)).toBe("元\n");
  });

  it("未保存の変更があるタブの帯も、保存で尋ねる消失の選択も、最後の名前を示す", async () => {
    const a = await openNote();
    f.type(a, 0, "自分");
    renameOnDisk();
    await sendAll();
    expect(f.notices.get(a)).toEqual(finalNotice);
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.ui.missings.map((m) => m.movedTo)).toEqual(["E/f.md"]);
    expect(f.text(a)).toBe("自分元\n");
  });

  it("未保存の変更があり、「外部で変更された」の帯が先に出ているときも、最後の名前に替わる", async () => {
    const a = await openNote();
    f.type(a, 0, "自分");
    f.mock.externalWrite("D/a.md", "外部\n");
    await tick();
    expect(f.notices.get(a)?.kind).toBe("modified");
    renameOnDisk();
    await sendAll();
    expect(f.notices.get(a)).toEqual(finalNotice);
  });

  it("保存済みのタブに「外部で変更された」の帯が先に出ているとき（読めなかったとき）も、最後の名前に替わる", async () => {
    const a = await openNote();
    f.mock.failNext("read_note", { kind: "io", path: "D/a.md", message: "共有違反" });
    f.mock.externalWrite("D/a.md", "外部\n");
    await tick();
    expect(f.notices.get(a)?.kind).toBe("modified");
    renameOnDisk();
    await sendAll();
    expect(f.notices.get(a)).toEqual(finalNotice);
  });

  it("保存の途中に届いても、保存が消失で終わった後の帯と消失の選択は、最後の名前を示す", async () => {
    const a = await openNote();
    f.hold = true;
    f.type(a, 0, "自分");
    const saving = f.manager.saveFront();
    await tick();
    renameOnDisk();
    for (const changes of events) send(changes);
    await tick();
    f.release();
    await saving;
    await tick();
    await f.manager.settleExternal();
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.notices.get(a)).toEqual(finalNotice);
    expect(f.ui.missings.map((m) => m.movedTo)).toEqual(["E/f.md"]);
  });
});

describe("移動先を示す帯が出ているタブに、移動先の名前変更が届いた", () => {
  /** `D/a.md` を開き、外部の名前変更を、モックのディスクと通知の両方で順に行う。 */
  async function openAndRename(...renames: readonly (readonly [VaultPath, VaultPath])[]): Promise<DocId> {
    await f.mock.invoke("create_folder", { path: "D" });
    await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
    const a = await f.open("D/a.md");
    for (const [from, to] of renames) await renameTo(from, to);
    return a;
  }

  async function renameTo(from: VaultPath, to: VaultPath): Promise<void> {
    f.mock.externalRename(from, to);
    await tick();
    await f.manager.settleExternal();
  }

  it("帯を閉じた後なら、帯を出し直さない", async () => {
    const a = await openAndRename(["D", "E"]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
    f.manager.dismissNotice(a);
    await renameTo("E/a.md", "E/f.md");
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
  });

  it("移動先と関係の無い名前変更では、帯を変えない", async () => {
    const a = await openAndRename(["D", "E"]);
    await f.mock.invoke("save_note", { path: "E/a.md.md", text: "別\n", bom: false, expected: null });
    await renameTo("E/a.md.md", "E/z.md");
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("移動先の上のフォルダの名前が変わったら、配下のパスを保って追う", async () => {
    const a = await openAndRename(["D", "E"], ["E", "F"]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "F/a.md" });
    expect(f.doc(a).path).toBe("D/a.md");
  });

  it("移動先が消えた後に、同じ名前の別のノートの名前が変わっても、そのノートを追わない", async () => {
    const a = await openAndRename(["D", "E"]);
    f.mock.externalRemove("E/a.md");
    f.mock.externalWrite("E/a.md", "別のノート\n");
    await renameTo("E/a.md", "E/f.md");
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("移動先のフォルダごと消えた後に、同じ名前の別のノートの名前が変わっても、そのノートを追わない", async () => {
    const a = await openAndRename(["D", "E"]);
    f.mock.externalRemove("E");
    f.mock.externalWrite("E/a.md", "別のノート\n");
    await renameTo("E/a.md", "E/f.md");
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it.each<VaultChange>([
    { type: "removed", path: "E/a.md", kind: "note", origin: "app" },
    { type: "renamed", from: "E", to: "G", kind: "folder", origin: "app" },
  ])("アプリの操作（$type）で移動先が無くなった後も、同じ名前の別のノートを追わない", async (change) => {
    const a = await openAndRename(["D", "E"]);
    const session = must(f.mock.session);
    const next: VaultChange = { type: "renamed", from: "E/a.md", to: "E/f.md", kind: "note", origin: "external" };
    for (const c of [change, next]) f.manager.handleVaultChanged({ session, changes: [c] });
    await tick();
    await f.manager.settleExternal();
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("元のパスに戻ったら、帯を消す", async () => {
    const a = await openAndRename(["D", "E"], ["E/a.md", "E/f.md"], ["E/f.md", "E/a.md"], ["E", "D"]);
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
    expect(f.text(a)).toBe("元\n");
  });
});

/**
 * WX8 の形で、本物の監視から届いた `vault-changed` の列（`src-tauri/src/watcher/tests/repro.rs` の
 * `repro_events_of_*` が書き出したものを写した）。外側の配列の 1 つが、1 回の `vault-changed` の `changes` である。
 * `disk` は、外部がディスクで行った操作（モックのディスクを同じ状態にする）。
 */
interface RealSequence {
  readonly name: string;
  readonly disk: (mock: MockBackend) => void;
  readonly events: readonly VaultChange[][];
}

const noteRenamed = (from: VaultPath, to: VaultPath): VaultChange => ({ type: "renamed", from, to, kind: "note", origin: "external" });
const folderRenamed = (from: VaultPath, to: VaultPath): VaultChange => ({ type: "renamed", from, to, kind: "folder", origin: "external" });
const externalRemoved = (path: VaultPath, kind: "note" | "folder" = "note"): VaultChange => ({ type: "removed", path, kind, origin: "external" });
const externalCreated = (path: VaultPath): VaultChange => ({ type: "created", path, kind: "note", origin: "external", modified: null, created: null });

/** モックのディスクで、`D/a.md` → `D/f.md`、`D` → `E` と変える */
const childThenFolder = (mock: MockBackend): void => {
  mock.externalRename("D/a.md", "D/f.md");
  mock.externalRename("D", "E");
};
const folderThenRemoval = (mock: MockBackend): void => {
  mock.externalRename("D", "E");
  mock.externalRemove("E/a.md");
};
const childThenRemoval = (mock: MockBackend): void => {
  mock.externalRename("D/a.md", "D/f.md");
  mock.externalRemove("D/f.md");
};
const folderThenFolderRemoval = (mock: MockBackend): void => {
  mock.externalRename("D", "E");
  mock.externalRemove("E");
};

const removalThenFolder = (mock: MockBackend): void => {
  mock.externalRemove("D/a.md");
  mock.externalRename("D", "E");
};

/** ノートの名前が先に変わり、その後でフォルダの名前が変わった。 */
const CHILD_THEN_FOLDER: readonly RealSequence[] = [
  {
    name: "ノートの後にフォルダの名前が変わった",
    disk: childThenFolder,
    events: [[noteRenamed("D/a.md", "D/f.md")], [folderRenamed("D", "E")]],
  },
  {
    name: "ノートの後にフォルダの名前が変わった（途中の名前の modified が入る）",
    disk: childThenFolder,
    events: [
      [
        noteRenamed("D/a.md", "D/f.md"),
        { type: "modified", path: "D/f.md", fingerprint: UNCOMPUTED, origin: "external", created: null },
      ],
      [folderRenamed("D", "E")],
    ],
  },
];

/** 帯の移動先のノートが無くなった。最後の 1 つは、ノートが `E/f.md` にあるが、名前変更が分かれて届いた列である。 */
const TARGET_REMOVED: readonly RealSequence[] = [
  {
    name: "ノートの名前が変わった後に消えた",
    disk: childThenRemoval,
    events: [[noteRenamed("D/a.md", "D/f.md")], [externalRemoved("D/f.md")]],
  },
  {
    name: "フォルダの名前が変わった後に中のノートが消えた（1 回の通知）",
    disk: folderThenRemoval,
    events: [[folderRenamed("D", "E"), externalRemoved("E/a.md")]],
  },
  {
    name: "フォルダの名前が変わった後に中のノートが消えた（2 回の通知）",
    disk: folderThenRemoval,
    events: [[folderRenamed("D", "E")], [externalRemoved("E/a.md")]],
  },
  {
    name: "フォルダの名前が変わった後にフォルダごと無くなった",
    disk: folderThenFolderRemoval,
    events: [[folderRenamed("D", "E")], [externalRemoved("E", "folder")]],
  },
  {
    name: "ノートの後にフォルダの名前が変わり、removed と created に分かれて届いた",
    disk: childThenFolder,
    events: [[folderRenamed("D", "E"), externalRemoved("E/a.md"), externalCreated("E/f.md")]],
  },
];

/** ノートが無くなった後に、フォルダの名前が変わった（WX10）。ノートは `E/a.md` に無い。 */
const REMOVAL_THEN_FOLDER: readonly RealSequence[] = [
  {
    name: "ノートが消えた後にフォルダの名前が変わった（2 回の通知）",
    disk: removalThenFolder,
    events: [[externalRemoved("D/a.md")], [folderRenamed("D", "E")]],
  },
  {
    name: "ノートが消えた後にフォルダの名前が変わった（1 回の通知。消えたノートは新しい名前の下で届く）",
    disk: removalThenFolder,
    events: [[folderRenamed("D", "E"), externalRemoved("E/a.md")]],
  },
];

describe.each([
  ...REMOVAL_THEN_FOLDER.map((s) => ({ ...s, notice: { kind: "removed", to: null } })),
  ...CHILD_THEN_FOLDER.map((s) => ({ ...s, notice: { kind: "renamed", to: "E/f.md" } })),
  ...TARGET_REMOVED.map((s) => ({ ...s, notice: { kind: "removed", to: null } })),
])("本物の監視の列：$name", ({ disk, events, notice }) => {
  async function openNote(): Promise<DocId> {
    await f.mock.invoke("create_folder", { path: "D" });
    await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
    return f.open("D/a.md");
  }

  /** ディスクを変える（モックの通知は届けない）。 */
  function changeDisk(): void {
    f.mute = true;
    disk(f.mock);
    f.mute = false;
  }

  function send(changes: readonly VaultChange[]): void {
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [...changes] });
  }

  async function sendAll(): Promise<void> {
    for (const changes of events) {
      send(changes);
      await tick();
    }
    await f.manager.settleExternal();
  }

  it("保存済みのタブの帯", async () => {
    const a = await openNote();
    changeDisk();
    await sendAll();
    expect(f.notices.get(a)).toEqual(notice);
    expect(f.doc(a).externalChange).toBe(true);
    expect(f.doc(a).path).toBe("D/a.md");
    expect(f.text(a)).toBe("元\n");
  });

  it("未保存の変更があるタブの帯と、保存で尋ねる消失の選択", async () => {
    const a = await openNote();
    f.type(a, 0, "自分");
    changeDisk();
    await sendAll();
    expect(f.notices.get(a)).toEqual(notice);
    await tick(2000);
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.ui.missings.map((m) => m.movedTo)).toEqual([notice.to]);
    expect(f.text(a)).toBe("自分元\n");
  });

  it("未保存の変更があり、「外部で変更された」の帯が先に出ているタブ", async () => {
    const a = await openNote();
    f.type(a, 0, "自分");
    f.mock.externalWrite("D/a.md", "外部\n");
    await tick();
    expect(f.notices.get(a)?.kind).toBe("modified");
    changeDisk();
    await sendAll();
    expect(f.notices.get(a)).toEqual(notice);
  });

  it("保存の途中に届き、保存が消失で終わったタブ", async () => {
    const a = await openNote();
    f.hold = true;
    f.type(a, 0, "自分");
    const saving = f.manager.saveFront();
    await tick();
    changeDisk();
    for (const changes of events) send(changes);
    await tick();
    f.release();
    await saving;
    await tick();
    await f.manager.settleExternal();
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    expect(f.notices.get(a)).toEqual(notice);
    expect(f.ui.missings.map((m) => m.movedTo)).toEqual([notice.to]);
  });
});

describe("名前が変わったノートのタブに、続けて外部の変更が届いた", () => {
  async function openAndSend(...lists: readonly (readonly VaultChange[])[]): Promise<DocId> {
    await f.mock.invoke("create_folder", { path: "D" });
    await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
    const a = await f.open("D/a.md");
    f.mute = true;
    f.mock.externalRemove("D/a.md");
    f.mute = false;
    await send(...lists);
    return a;
  }

  async function send(...lists: readonly (readonly VaultChange[])[]): Promise<void> {
    for (const changes of lists) {
      f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [...changes] });
      await tick();
      await f.manager.settleExternal();
    }
  }

  it("移動先が元のフォルダの外なら、元のフォルダの名前変更で帯を変えない", async () => {
    const a = await openAndSend([noteRenamed("D/a.md", "X/a.md")], [folderRenamed("D", "E")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "X/a.md" });
  });

  // 本物の監視の列（repro_events_of_save_with_backup_then_folder_rename で、まれに届く形）
  it("退避つきの保存の途中でフォルダの名前が変わったら、退けたファイルでなく、置いたノートを示す", async () => {
    const a = await openAndSend(
      [noteRenamed("D/a.md", "D/a.bak.md")],
      [folderRenamed("D", "E"), externalCreated("E/a.md")],
    );
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  describe.each([
    { name: "保存済みのタブ", dirty: false },
    { name: "未保存の変更があるタブ", dirty: true },
  ])("元のフォルダが動いた：$name", ({ dirty }) => {
    const back = [
      [noteRenamed("D/a.md", "D/f.md")],
      [noteRenamed("D/f.md", "D/a.md")],
      [folderRenamed("D", "E")],
    ] as const;

    /** ノートを開き、ディスクだけを変える（通知は send で送る） */
    async function openThen(disk: () => void): Promise<DocId> {
      await f.mock.invoke("create_folder", { path: "D" });
      await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
      const a = await f.open("D/a.md");
      if (dirty) f.type(a, 0, "自分");
      f.mute = true;
      disk();
      f.mute = false;
      return a;
    }

    // 本物の監視の順（repro_note_renamed_back_and_read_while_the_folder_is_renamed）
    it("ノートが元の名前に戻り、読む前にフォルダの名前が変わったら、戻ったノートの移動先を示す", async () => {
      const a = await openThen(() => f.mock.externalRename("D", "E"));
      await send(...back);
      expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
    });

    it("ノートが元の名前に戻り、読む間にフォルダの名前変更が届いたら、戻ったノートの移動先を示す", async () => {
      const a = await openThen(() => undefined);
      await send(back[0]);
      f.holdRead = true;
      for (const changes of [back[1], back[2]]) {
        f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [...changes] });
        await tick();
      }
      expect(f.heldReads).toHaveLength(1);
      f.holdRead = false;
      must(f.heldReads.shift()).resolve();
      await tick();
      await f.manager.settleExternal();
      expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
    });

    // 本物の監視の列（repro_events_of_moved_note_folder_taken_out_and_back）
    it("移動したノートごとフォルダが無くなったら「削除された」にし、戻ったら移動先を示す", async () => {
      const a = await openThen(() => f.mock.externalRename("D/a.md", "D/f.md"));
      await send([noteRenamed("D/a.md", "D/f.md")], [externalRemoved("D", "folder")]);
      expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
      await send([
        { type: "created", path: "D", kind: "folder", origin: "external", modified: null, created: null },
        externalCreated("D/f.md"),
      ]);
      expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "D/f.md" });
    });

    it("元のフォルダの外へ移ったノートの帯は、元のフォルダが無くなっても変えない", async () => {
      const a = await openThen(() => f.mock.externalRemove("D/a.md"));
      await send([noteRenamed("D/a.md", "X/a.md")], [externalRemoved("D", "folder")]);
      expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "X/a.md" });
    });
  });

  it("フォルダの名前が続けて変わっても、移動先を追う", async () => {
    const a = await openAndSend(
      [noteRenamed("D/a.md", "D/f.md")],
      [folderRenamed("D", "E")],
      [folderRenamed("E", "D")],
      [folderRenamed("D", "G")],
    );
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "G/f.md" });
  });

  it("帯を閉じた後は、元のフォルダの名前変更でも、移動先の削除でも出し直さない", async () => {
    const a = await openAndSend([noteRenamed("D/a.md", "D/f.md")]);
    f.manager.dismissNotice(a);
    await send([folderRenamed("D", "E")], [externalRemoved("E/f.md")], [externalCreated("E/f.md")]);
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
  });

  it("移動先が消えた後に、元のフォルダの名前が変わっても、「削除された」のままにする", async () => {
    const a = await openAndSend([noteRenamed("D/a.md", "D/f.md")], [externalRemoved("D/f.md")], [folderRenamed("D", "E")]);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
  });

  it("保存で消失を見つけた後に届いたフォルダの名前変更は、これまでどおり移動先を示す", async () => {
    const a = await openAndSend();
    f.type(a, 0, "自分");
    await f.manager.saveFront();
    await tick();
    expect(f.doc(a).phase).toBe("missing");
    await send([folderRenamed("D", "E")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("元のパスに作られたノートを読めなかった後のフォルダの名前変更は、そのノートの移動先を示す", async () => {
    const a = await openAndSend([noteRenamed("D/a.md", "D/f.md")]);
    f.mock.failNext("read_note", { kind: "io", path: "D/a.md", message: "共有違反" });
    await send([externalCreated("D/a.md")]);
    expect(f.notices.get(a)?.kind).toBe("modified");
    await send([folderRenamed("D", "E")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("消失の選択で作り直している途中に届いたフォルダの名前変更は、作り直したノートの移動先を示す", async () => {
    const a = await openAndSend([noteRenamed("D/a.md", "D/f.md")]);
    f.type(a, 0, "自分");
    f.ui.missingAnswers.push("recreate");
    f.holdAfterSave = true;
    const saving = f.manager.saveFront();
    await tick();
    f.release(); // 消失で終わる保存
    await tick();
    expect(f.held).toHaveLength(1); // 作り直す保存（書き込みは済み、応答を待っている）
    expect(f.mock.fileText("D/a.md")).toBe("自分元\n");
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [folderRenamed("D", "E")] });
    f.release();
    await saving;
    await tick();
    await f.manager.settleExternal();
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("移動先と関係の無いノートの削除では、帯を変えない", async () => {
    const a = await openAndSend([folderRenamed("D", "E")], [externalRemoved("E/b.md"), externalRemoved("E/a.md.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  // 本物の監視の列：[renamed D → E]、[removed E/a.md]、[created E/a.md]（1 つ目と 2 つ目が同じ通知に入ることもある）
  it("移動先のノートが消えて同じ名前で作り直されたら、また移動先を示す。もう一度消えたら「削除された」にする", async () => {
    const a = await openAndSend([folderRenamed("D", "E"), externalRemoved("E/a.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    await send([externalCreated("E/a.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
    // 作り直されたものは別のノートかもしれないので、その名前変更は追わない
    await send([noteRenamed("E/a.md", "E/f.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
    await send([externalRemoved("E/a.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
  });

  // 本物の監視の列（repro_events_of_moved_note_replaced_by_a_folder）
  it("移動先のノートが消えて、同じ名前のフォルダが作られても、「削除された」のままにする", async () => {
    const a = await openAndSend(
      [folderRenamed("D", "E")],
      [externalRemoved("E/a.md")],
      [{ type: "created", path: "E/a.md", kind: "folder", origin: "external", modified: null, created: null }],
    );
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    await send([folderRenamed("X", "E/a.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
  });

  describe("移動先のフォルダが無くなった後に、別のフォルダが同じ名前になった", () => {
    // 本物の監視の列（repro_events_of_moved_folder_replaced_by_another_folder）
    const replaced = [[folderRenamed("D", "E")], [externalRemoved("E", "folder")], [folderRenamed("X", "E")]] as const;

    /** モックのディスクに E とノートを置く（通知は送らない） */
    async function putNote(path: VaultPath): Promise<void> {
      f.mute = true;
      await f.mock.invoke("create_folder", { path: "E" });
      await f.mock.invoke("save_note", { path, text: "別\n", bom: false, expected: null });
      f.mute = false;
    }

    it("移動先のノートがあれば、また移動先を示す", async () => {
      await putNote("E/a.md");
      const a = await openAndSend(...replaced);
      expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
      expect(f.text(a)).toBe("元\n");
    });

    it("移動先のノートが無ければ、「削除された」のままにする", async () => {
      await putNote("E/b.md");
      const a = await openAndSend(...replaced);
      expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    });

    it("確かめている間に帯を閉じたら、出し直さない", async () => {
      await putNote("E/a.md");
      const a = await openAndSend(replaced[0], replaced[1]);
      expect(f.notices.get(a)?.kind).toBe("removed");
      f.holdRead = true;
      f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [...replaced[2]] });
      await tick();
      expect(f.heldReads).toHaveLength(1);
      f.manager.dismissNotice(a);
      f.holdRead = false;
      must(f.heldReads.shift()).resolve();
      await tick();
      await f.manager.settleExternal();
      expect(f.notices.get(a)).toBeNull();
    });
  });

  it("アプリが移動先のノートを消したときは、帯を変えない", async () => {
    const a = await openAndSend([folderRenamed("D", "E")], [{ type: "removed", path: "E/a.md", kind: "note", origin: "app" }]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });
});

/** ノートが外部で消えたタブに、元のフォルダの名前変更が届いた（WX10）。 */
describe.each([
  { name: "保存済みのタブ", dirty: false },
  { name: "未保存の変更があるタブ", dirty: true },
])("ノートが消えた後に、元のフォルダの名前が変わった：$name", ({ dirty }) => {
  const removed = [externalRemoved("D/a.md")];
  const renamed = [folderRenamed("D", "E")];

  /** ノートを開き、ディスクから消して、その通知を渡す */
  async function openAndRemove(): Promise<DocId> {
    await f.mock.invoke("create_folder", { path: "D" });
    await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
    const a = await f.open("D/a.md");
    if (dirty) f.type(a, 0, "自分");
    onDisk(() => f.mock.externalRemove("D/a.md"));
    await send(removed);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    return a;
  }

  function onDisk(act: () => void): void {
    f.mute = true;
    act();
    f.mute = false;
  }

  async function putNote(path: VaultPath): Promise<void> {
    f.mute = true;
    await f.mock.invoke("save_note", { path, text: "作り直し\n", bom: false, expected: null });
    f.mute = false;
  }

  function post(changes: readonly VaultChange[]): void {
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes: [...changes] });
  }

  async function send(changes: readonly VaultChange[]): Promise<void> {
    post(changes);
    await tick();
    await f.manager.settleExternal();
  }

  it("その後にフォルダの名前がもう一度変わっても、「削除された」のままにする", async () => {
    const a = await openAndRemove();
    onDisk(() => f.mock.externalRename("D", "E"));
    await send(renamed);
    onDisk(() => f.mock.externalRename("E", "G"));
    await send([folderRenamed("E", "G")]);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    expect(f.doc(a).externalChange).toBe(true);
  });

  it("帯を閉じた後なら、出し直さない", async () => {
    const a = await openAndRemove();
    f.manager.dismissNotice(a);
    onDisk(() => f.mock.externalRename("D", "E"));
    await send(renamed);
    expect(f.notices.get(a)).toBeNull();
    expect(f.doc(a).externalChange).toBe(false);
  });

  // 本物の監視の順（repro_removed_note_recreated_and_read_while_the_folder_is_renamed）
  it("元の名前で作り直され、読む前にフォルダの名前が変わったら、作り直されたノートの移動先を示す", async () => {
    const a = await openAndRemove();
    await putNote("D/a.md");
    onDisk(() => f.mock.externalRename("D", "E"));
    await send([externalCreated("D/a.md")]);
    await send(renamed);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
    // その後の名前変更も、これまでどおり追う
    onDisk(() => f.mock.externalRename("E", "G"));
    await send([folderRenamed("E", "G")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "G/a.md" });
  });

  it("フォルダの大文字と小文字だけが変わった後に、フォルダの名前が変わっても、「削除された」のままにする", async () => {
    const a = await openAndRemove();
    await send([folderRenamed("D", "d")]);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    onDisk(() => f.mock.externalRename("D", "E"));
    await send([folderRenamed("d", "E")]);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
  });

  it("元の名前で作り直され、読む前にフォルダとノートの名前が続けて変わっても、移動先を追う", async () => {
    const a = await openAndRemove();
    onDisk(() => f.mock.externalRename("D", "E"));
    await putNote("E/f.md");
    await send([externalCreated("D/a.md")]);
    await send(renamed);
    await send([noteRenamed("E/a.md", "E/f.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/f.md" });
  });

  it("別のフォルダが元の名前になり、読む前にまた名前が変わったら、中にノートがあるときだけ移動先を示す", async () => {
    const a = await openAndRemove();
    onDisk(() => f.mock.externalRename("D", "E"));
    await send([folderRenamed("X", "D")]);
    await send(renamed);
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    await putNote("E/a.md");
    await send([folderRenamed("Y", "E")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("移動先を読むのは、1 回の名前変更で 1 回だけである", async () => {
    await openAndRemove();
    onDisk(() => f.mock.externalRename("D", "E"));
    const before = f.reads.length;
    await send(renamed);
    expect(f.reads.slice(before)).toEqual(["E/a.md"]);
  });

  it("フォルダの新しい名前の下で作り直されたら、移動先を示す", async () => {
    const a = await openAndRemove();
    onDisk(() => f.mock.externalRename("D", "E"));
    await send(renamed);
    await putNote("E/a.md");
    await send([externalCreated("E/a.md")]);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "E/a.md" });
  });

  it("移動先を確かめている間に別名で保存したら、付け替えた後のタブに帯を出さない", async () => {
    const a = await openAndRemove();
    await putNote("D/a.md");
    onDisk(() => f.mock.externalRename("D", "E"));
    f.holdRead = true;
    post(renamed);
    await tick();
    expect(f.heldReads).toHaveLength(1);
    f.ui.pathAnswers.push("c.md");
    await f.manager.saveAs(a);
    await tick();
    expect(f.doc(a).path).toBe("c.md");
    f.holdRead = false;
    must(f.heldReads.shift()).resolve();
    await tick();
    await f.manager.settleExternal();
    expect(f.notices.get(a)).toBeNull();
  });
});

/** 消失の選択を本物の部品（SaveDialogs.svelte）で表示し、その間に、本物の監視の列を保存管理に渡す（WX9）。 */
describe("消失の選択の表示中に、移動先が変わった", () => {
  let component: ReturnType<typeof mount> | null = null;
  let root: HTMLElement;

  beforeEach(async () => {
    // jsdom には <dialog> の showModal・close が無いので補う
    const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
    proto.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    proto.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
    root = document.createElement("div");
    document.body.append(root);
    component = mount(SaveDialogs, { target: root });
    flushSync();
    f.ui.realDialogs = true;
    await f.mock.invoke("create_folder", { path: "D" });
    await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
  });

  afterEach(async () => {
    while (saveDialogs.current !== null) saveDialogs.answer(null);
    if (component) await unmount(component);
    component = null;
    root.remove();
  });

  const openDialog = (): HTMLDialogElement | null => root.querySelector<HTMLDialogElement>("dialog[open]");
  const sentence = (): string => (openDialog()?.querySelector("p")?.textContent ?? "").replace(/\s+/g, " ").trim();
  const movedText = (to: VaultPath): string =>
    `「D/a.md」は外部で「${to}」へ名前変更・移動されたため、保存していません。 エディタの内容をどうしますか？`;
  const GONE_TEXT = "「D/a.md」は外部で削除・移動されたため、保存していません。 エディタの内容をどうしますか？";

  function button(label: string): HTMLButtonElement {
    return must([...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label));
  }

  /** 1 回の vault-changed を渡し、処理と描画を終える（ディスクは変えない） */
  async function send(...changes: VaultChange[]): Promise<void> {
    f.manager.handleVaultChanged({ session: must(f.mock.session), changes });
    await tick();
    await f.manager.settleExternal();
    flushSync();
  }

  /** ディスクで D/a.md を無くし、1 つ目の通知を渡す。dirty なら、自動保存が消失で終わって選択が出る */
  async function openAndRename(first: VaultChange, dirty = true): Promise<DocId> {
    const a = await f.open("D/a.md");
    if (dirty) f.type(a, 0, "自分");
    f.mute = true;
    f.mock.externalRemove("D/a.md");
    f.mute = false;
    await send(first);
    await tick(2000);
    await tick();
    flushSync();
    return a;
  }

  // 本物の監視の列（repro_events_of_rename_while_the_missing_dialog_is_shown。200 回のうち 200 回）
  const first = noteRenamed("D/a.md", "D/f.md");
  const second = noteRenamed("D/f.md", "D/g.md");

  it("未保存の変更があるタブ：表示中の文が新しい名前になる。選択は閉じず、焦点とボタンも変わらない", async () => {
    const a = await openAndRename(first);
    expect(sentence()).toBe(movedText("D/f.md"));
    const dialog = must(openDialog());
    const showModal = vi.spyOn(dialog, "showModal");
    const close = vi.spyOn(dialog, "close");
    const buttons = [...dialog.querySelectorAll("button")];
    const target = button("別の場所に保存…");
    target.focus();
    const moved = vi.fn();
    for (const type of ["focusin", "focusout"]) document.addEventListener(type, moved);

    await send(second);

    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "D/g.md" });
    expect(sentence()).toBe(movedText("D/g.md"));
    expect(openDialog()).toBe(dialog);
    expect(showModal).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    const after = [...dialog.querySelectorAll("button")];
    expect(after.length === buttons.length && after.every((b, i) => b === buttons[i])).toBe(true);
    expect(document.activeElement).toBe(target);
    expect(moved).not.toHaveBeenCalled();
    for (const type of ["focusin", "focusout"]) document.removeEventListener(type, moved);
    // 尋ね直していない（同じ問いのまま）
    expect(f.ui.missings).toHaveLength(1);
    expect(f.text(a)).toBe("自分元\n");
  });

  it("保存済みのタブ：帯が新しい名前になり、選択は出ない", async () => {
    const a = await openAndRename(first, false);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "D/f.md" });
    await send(second);
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "D/g.md" });
    expect(openDialog()).toBeNull();
    expect(f.ui.missings).toHaveLength(0);
  });

  it("別のタブの選択を表示している間に、保存済みのタブの移動先が変わっても、表示中の文は変わらない", async () => {
    await f.mock.invoke("save_note", { path: "D/b.md", text: "別\n", bom: false, expected: null });
    const b = await f.open("D/b.md");
    await openAndRename(first);
    await send(noteRenamed("D/b.md", "D/x.md"));
    await send(noteRenamed("D/x.md", "D/y.md"));
    expect(f.notices.get(b)).toEqual({ kind: "renamed", to: "D/y.md" });
    expect(sentence()).toBe(movedText("D/f.md"));
  });

  it("移動先の上のフォルダの名前が変わったら、文も新しいパスになる", async () => {
    await openAndRename(first);
    await send(folderRenamed("D", "E"));
    expect(sentence()).toBe(movedText("E/f.md"));
  });

  it("移動先が消えたら、移動先の無い文になる。同じ名前で作り直されたら、また移動先を示す", async () => {
    const a = await openAndRename(first);
    await send(externalRemoved("D/f.md"));
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    expect(sentence()).toBe(GONE_TEXT);
    await send(externalCreated("D/f.md"));
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "D/f.md" });
    expect(sentence()).toBe(movedText("D/f.md"));
    expect(f.ui.missings).toHaveLength(1);
  });

  it("移動先が分からないまま尋ねた後に、移動先が分かったら、文に出す", async () => {
    const a = await f.open("D/a.md");
    f.mute = true;
    f.mock.externalRemove("D/a.md");
    f.mute = false;
    f.type(a, 0, "自分");
    await tick(2000);
    await tick();
    flushSync();
    expect(sentence()).toBe(GONE_TEXT);
    await send(first);
    expect(sentence()).toBe(movedText("D/f.md"));
  });

  // 本物の監視の列（repro_events_of_child_removal_then_folder_rename）
  it("ノートが消えた後に元のフォルダの名前が変わっても、移動先の無い文のままにする", async () => {
    const a = await openAndRename(externalRemoved("D/a.md"));
    expect(sentence()).toBe(GONE_TEXT);
    await send(folderRenamed("D", "E"));
    expect(f.notices.get(a)).toEqual({ kind: "removed", to: null });
    expect(sentence()).toBe(GONE_TEXT);
    expect(f.ui.missings).toHaveLength(1);
  });

  it("アプリの操作で移動先が無くなったときは、帯と同じく文も変えない", async () => {
    const a = await openAndRename(first);
    await send({ type: "removed", path: "D/f.md", kind: "note", origin: "app" });
    expect(f.notices.get(a)).toEqual({ kind: "renamed", to: "D/f.md" });
    expect(sentence()).toBe(movedText("D/f.md"));
  });

  it.each([
    { label: "後で決める", check: (a: DocId) => expect(f.doc(a).phase).toBe("missing") },
    { label: "破棄してタブを閉じる", check: (a: DocId) => expect(f.closed).toEqual([a]) },
    { label: "元の場所に作り直す", check: () => expect(f.mock.fileText("D/a.md")).toBe("自分元\n") },
    { label: "別の場所に保存…", check: () => expect(f.ui.paths.map((p) => p.initial)).toEqual(["D/a.md"]) },
  ])("文が差し替わった後も「$label」の動きは変わらない", async ({ label, check }) => {
    const a = await openAndRename(first);
    await send(second);
    button(label).click();
    await tick();
    flushSync();
    expect(openDialog()).toBeNull();
    check(a);
    expect(f.ui.missings).toHaveLength(1);
  });

  it("ノートが元のパスに戻ったら、これまでどおり選択を取り下げる", async () => {
    const a = await openAndRename(first);
    f.mute = true;
    await f.mock.invoke("save_note", { path: "D/a.md", text: "元\n", bom: false, expected: null });
    f.mute = false;
    await send(noteRenamed("D/f.md", "D/a.md"));
    expect(openDialog()).toBeNull();
    expect(f.text(a)).toBe("自分元\n");
  });
});
