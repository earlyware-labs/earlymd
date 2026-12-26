// ファイル操作（E2）のテスト：作成・名前変更・移動（リンク切れの件数の警告。F-08）・ごみ箱への削除（結果の表示の分け方。8.6）。
// IPC はモック（src/lib/ipc/mock/）、エディタはスタブで動かす。
import { describe, expect, it } from "vitest";
import { StubEditorController } from "../../editor/stub";
import type { TrashOutcome, VaultPath } from "../../ipc/generated/contract";
import { onEvent, setIpcBackend } from "../../ipc/ipc";
import { MockBackend } from "../../ipc/mock/mockBackend";
import type { ConfirmRequest } from "../../shell/confirm.svelte";
import { openNote } from "../../shell/openNote";
import { DocumentsStore } from "../../stores/documents.svelte";
import { TabsStore, type DocId } from "../../stores/tabs.svelte";
import {
  createFolderIn,
  createNoteIn,
  describeTrashOutcome,
  newNoteCommand,
  relocateEntry,
  renameEntryTo,
  trashEntry,
  type FileOpsContext,
} from "./fileOps";
import { FileTreeStore } from "./treeState.svelte";

interface Fixture {
  readonly ctx: FileOpsContext;
  readonly mock: MockBackend;
  readonly tree: FileTreeStore;
  readonly editor: StubEditorController;
  readonly asked: ConfirmRequest[];
  readonly left: { docIds: readonly DocId[]; reason: string }[];
  readonly notes: { level: string; message: string; details: readonly string[] }[];
  answer: boolean;
  leaveAnswer: boolean;
}

async function fixture(options: { indexed?: boolean } = {}): Promise<Fixture> {
  const mock = new MockBackend({
    root: "C:\\v",
    files: {
      "ようこそ.md": "[[会議]] と [[会議]]\n[[資料]]\n",
      "仕事/会議.md": "# 会議\n",
      "仕事/資料.md": "[[会議]]\n",
      "メモ.md": "メモ\n",
      "空": null,
    },
    autoIndex: false,
  });
  setIpcBackend(mock);
  const opened = await mock.invoke("open_vault", { path: "C:\\v" });
  if (options.indexed ?? true) mock.completeIndexing();
  const tree = new FileTreeStore();
  tree.reset(opened.entries);
  await onEvent("vault-changed", (p) => tree.applyChanges(p.changes));
  const editor = new StubEditorController();
  const f: Fixture = {
    mock,
    tree,
    editor,
    asked: [],
    left: [],
    notes: [],
    answer: true,
    leaveAnswer: true,
    ctx: undefined as unknown as FileOpsContext,
  };
  const ctx: FileOpsContext = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor,
    readNote: (path) => mock.invoke("read_note", { path }),
    notify: (level, message, opts) => f.notes.push({ level, message, details: opts?.details ?? [] }),
    tree,
    ask: (req) => {
      f.asked.push(req);
      return Promise.resolve(f.answer);
    },
    confirmLeave: (docIds, reason) => {
      f.left.push({ docIds, reason });
      return Promise.resolve(f.leaveAnswer);
    },
    vaultOpen: () => true,
  };
  (f as { ctx: FileOpsContext }).ctx = ctx;
  return f;
}

async function open(f: Fixture, path: VaultPath): Promise<DocId> {
  const r = await openNote(path, undefined, f.ctx);
  if (!r.ok) throw new Error(`開けません：${path}`);
  return r.docId;
}

describe("作成（F-04）", () => {
  it("名前を省くと「無題」、同名があれば番号を付けて作り、開いてツリーで選ぶ", async () => {
    const f = await fixture();
    expect(await createNoteIn("", null, f.ctx)).toBe("無題.md");
    expect(await createNoteIn("", null, f.ctx)).toBe("無題 1.md");
    expect(f.mock.exists("無題 1.md")).toBe(true);
    expect(f.ctx.tabs.activeTab?.path).toBe("無題 1.md");
    expect(f.tree.selected).toBe("無題 1.md");
    expect(f.tree.find("無題.md")?.kind).toBe("note");
  });

  it("Ctrl+N はツリーで選んでいるフォルダ（ファイルならその親）に作り、フォルダを開く", async () => {
    const f = await fixture();
    f.tree.select("仕事/会議.md");
    await newNoteCommand(f.ctx);
    expect(f.mock.exists("仕事/無題.md")).toBe(true);
    expect(f.tree.isExpanded("仕事")).toBe(true);
  });

  it("名前を付けてノート・フォルダを作る。同名があれば作らずに知らせる", async () => {
    const f = await fixture();
    expect(await createNoteIn("空", "議事録", f.ctx)).toBe("空/議事録.md");
    expect(await createFolderIn("", "資料箱", f.ctx)).toBe("資料箱");
    expect(f.tree.kindOf("資料箱")).toBe("folder");
    expect(await createFolderIn("", "仕事", f.ctx)).toBeNull();
    expect(f.notes.at(-1)).toMatchObject({ level: "error" });
    expect(f.notes.at(-1)?.message).toContain("同じ名前のものが既にあります");
  });

  it("使えない名前は IPC を呼ばずに断る", async () => {
    const f = await fixture();
    const before = f.mock.calls.length;
    expect(await createNoteIn("", "a/b", f.ctx)).toBeNull();
    expect(f.mock.calls.length).toBe(before);
    expect(f.notes.at(-1)?.level).toBe("warning");
  });
});

describe("名前変更・移動とリンク切れの警告（F-08、設計書 11.4）", () => {
  it("リンクがあれば件数とリンク元を示して確認する。キャンセルなら移動しない", async () => {
    const f = await fixture();
    f.answer = false;
    const r = await renameEntryTo("仕事/会議.md", "打ち合わせ", f.ctx);
    expect(r).toEqual({ ok: false, reason: "cancelled" });
    expect(f.asked).toHaveLength(1);
    const req = f.asked[0];
    expect(req.title).toBe("リンクがあります");
    expect(req.message).toBe("3 件のリンク（2 個のノート）が「会議」を指しています。名前を変更しますか？");
    // 件数には移動の後も切れないリンクを含むので「リンク切れになる」とは言わない
    expect(req.message).not.toContain("リンク切れ");
    expect(req.details).toEqual(["ようこそ.md（2 件）", "仕事/資料.md（1 件）", "新しい名前：仕事/打ち合わせ.md"]);
    expect(req.confirmLabel).toBe("リンクを書き換えずに名前を変更する");
    expect(f.mock.exists("仕事/会議.md")).toBe(true);
    expect(f.mock.calls.some((c) => c.command === "rename_entry")).toBe(false);
  });

  it("了承すると、リンクは書き換えずに移動し、開いているタブのパスと指紋を付け替える", async () => {
    const f = await fixture();
    const docId = await open(f, "仕事/会議.md");
    const r = await renameEntryTo("仕事/会議.md", "打ち合わせ", f.ctx);
    expect(r).toEqual({ ok: true, to: "仕事/打ち合わせ.md" });
    const call = f.mock.calls.find((c) => c.command === "rename_entry");
    expect(call?.args).toMatchObject({ from: "仕事/会議.md", to: "仕事/打ち合わせ.md", updateLinks: false });
    expect(f.mock.fileText("ようこそ.md")).toBe("[[会議]] と [[会議]]\n[[資料]]\n");
    expect(f.ctx.tabs.get(docId)?.path).toBe("仕事/打ち合わせ.md");
    expect(f.ctx.documents.get(docId)?.path).toBe("仕事/打ち合わせ.md");
    expect(f.editor.getPath(docId)).toBe("仕事/打ち合わせ.md");
    // モックは移動で更新日時が変わる。タブの基準が移動直前と同じなので、移動後の指紋になる（ipc.md 3.5）
    const disk = await f.mock.invoke("read_note", { path: "仕事/打ち合わせ.md" });
    expect(f.ctx.documents.get(docId)?.fingerprint).toEqual(disk.fingerprint);
    expect(f.ctx.tabs.reservationsTouching("仕事").length).toBe(0);
    expect(f.tree.find("仕事/打ち合わせ.md")?.kind).toBe("note");
    expect(f.tree.find("仕事/会議.md")).toBeNull();
  });

  it("リンクが 0 件で件数が正確でも確認する（E9：書き換えを選べるようにする）。了承すると移動する", async () => {
    const f = await fixture();
    const r = await relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    expect(r.ok).toBe(true);
    expect(f.asked).toHaveLength(1);
    expect(f.asked[0].message).toContain("「メモ」を指すリンクは見つかりませんでした");
    expect(f.mock.exists("空/メモ.md")).toBe(true);
  });

  it("索引の作成中は 0 件でも「件数が正確でない」と示して確認する", async () => {
    const f = await fixture({ indexed: false });
    await relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    expect(f.asked).toHaveLength(1);
    expect(f.asked[0].title).toBe("リンクの件数が不正確です");
    expect(f.asked[0].message).toContain("正確でない可能性があります");
    expect(f.asked[0].confirmLabel).toBe("リンクを書き換えずに移動する");
  });

  it("件数を求められなかったら、その旨を示して確認する", async () => {
    const f = await fixture();
    f.mock.failNext("preview_rename", { kind: "io", path: null, message: "読めない" });
    await relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    expect(f.asked[0].message).toContain("件数を確かめられませんでした");
    expect(f.mock.exists("空/メモ.md")).toBe(true);
  });

  it("フォルダの移動は配下のノートを指すリンクを数え、配下の開いているタブをすべて付け替える", async () => {
    const f = await fixture();
    const a = await open(f, "仕事/会議.md");
    const b = await open(f, "仕事/資料.md");
    const r = await relocateEntry("仕事", "空/仕事", "move", f.ctx);
    expect(r.ok).toBe(true);
    expect(f.asked[0].message).toContain("4 件のリンク（2 個のノート）がフォルダ「仕事」の中のノートを指しています");
    expect(f.ctx.tabs.get(a)?.path).toBe("空/仕事/会議.md");
    expect(f.ctx.tabs.get(b)?.path).toBe("空/仕事/資料.md");
    expect(f.tree.find("空/仕事/資料.md")?.kind).toBe("note");
  });

  it("移動に失敗したら知らせ、タブのパスは変えずに予約を解く", async () => {
    const f = await fixture();
    const docId = await open(f, "メモ.md");
    f.mock.failNext("rename_entry", { kind: "inUse", path: "メモ.md" });
    const r = await relocateEntry("メモ.md", "空/メモ.md", "move", f.ctx);
    expect(r).toEqual({ ok: false, reason: "failed" });
    expect(f.notes.at(-1)?.message).toContain("移動できませんでした：ほかのアプリが使用中です");
    expect(f.ctx.tabs.get(docId)?.path).toBe("メモ.md");
    expect(f.ctx.tabs.reservationsTouching("メモ.md")).toHaveLength(0);
    expect(f.ctx.documents.get(docId)?.heldBy ?? null).toBeNull();
  });
});

describe("ごみ箱への削除（F-05、設計書 8.6）", () => {
  it("確認でキャンセルしたら何もしない", async () => {
    const f = await fixture();
    f.answer = false;
    expect(await trashEntry("メモ.md", f.ctx)).toEqual({ ok: false, reason: "cancelled" });
    expect(f.mock.exists("メモ.md")).toBe(true);
  });

  it("開いているノート（フォルダなら配下）は未保存の確認（trash）をしてから閉じ、ごみ箱へ送る。成功は表示しない", async () => {
    const f = await fixture();
    const a = await open(f, "仕事/会議.md");
    const other = await open(f, "メモ.md");
    const r = await trashEntry("仕事", f.ctx);
    expect(r).toEqual({ ok: true, outcome: { status: "trashed" } });
    expect(f.asked[0].message).toBe("フォルダ「仕事」と、その中のすべての項目をごみ箱へ送りますか？");
    expect(f.left).toEqual([{ docIds: [a], reason: "trash" }]);
    expect(f.ctx.tabs.get(a)).toBeNull();
    expect(f.ctx.tabs.get(other)).not.toBeNull();
    expect(f.mock.exists("仕事/会議.md")).toBe(false);
    expect(f.tree.find("仕事")).toBeNull();
    expect(f.notes).toHaveLength(0);
  });

  it("未保存の確認で取りやめたら、閉じずに送らない", async () => {
    const f = await fixture();
    const a = await open(f, "メモ.md");
    f.leaveAnswer = false;
    expect(await trashEntry("メモ.md", f.ctx)).toEqual({ ok: false, reason: "cancelled" });
    expect(f.ctx.tabs.get(a)).not.toBeNull();
    expect(f.mock.exists("メモ.md")).toBe(true);
  });

  it("一部だけ送れたら「一部の項目をごみ箱へ送れませんでした」と残った項目を示し、ツリーは実際の状態に合わせる", async () => {
    const f = await fixture();
    f.mock.setTrashOutcome("仕事", { status: "partial", remaining: ["仕事/資料.md"] });
    const r = await trashEntry("仕事", f.ctx);
    expect(r.ok).toBe(true);
    expect(f.notes).toHaveLength(1);
    expect(f.notes[0].level).toBe("warning");
    expect(f.notes[0].message).toContain("一部の項目をごみ箱へ送れませんでした");
    expect(f.notes[0].details).toEqual(["仕事/資料.md"]);
    expect(f.tree.find("仕事/会議.md")).toBeNull();
    expect(f.tree.find("仕事/資料.md")?.kind).toBe("note");
  });

  it("送れなかったら理由を示し、完全削除に切り替えない（何も消さない）", async () => {
    const f = await fixture();
    f.mock.setTrashOutcome("メモ.md", { status: "notTrashed", reason: { kind: "recycleBinDisabled" } });
    await trashEntry("メモ.md", f.ctx);
    expect(f.mock.exists("メモ.md")).toBe(true);
    expect(f.tree.find("メモ.md")).not.toBeNull();
    expect(f.notes[0].level).toBe("error");
    expect(f.notes[0].message).toContain("削除を中止しました（何も削除していません）");
    expect(f.notes[0].message).toContain("ごみ箱に入れずにすぐ削除する設定");
  });

  it("IPC のエラーは知らせる", async () => {
    const f = await fixture();
    f.mock.failNext("trash_entry", { kind: "accessDenied", path: "メモ.md" });
    expect(await trashEntry("メモ.md", f.ctx)).toEqual({ ok: false, reason: "failed" });
    expect(f.notes[0].message).toContain("ごみ箱へ送れませんでした：アクセスが拒否されました");
  });

  it("結果の種類ごとに表示を分ける（成功・部分成功・失敗・確認不能・完全削除された）", () => {
    const cases: [TrashOutcome, string | null, string][] = [
      [{ status: "trashed" }, null, ""],
      [{ status: "partial", remaining: ["d/x.md"] }, "warning", "一部の項目をごみ箱へ送れませんでした"],
      [{ status: "notTrashed", reason: { kind: "volumeUnknown" } }, "error", "ネットワーク上のフォルダ"],
      [{ status: "notTrashed", reason: { kind: "tooLarge", size: 3 * 1024 ** 3, limit: 1024 ** 3 } }, "error", "3.0 GB。ごみ箱の上限は 1.0 GB"],
      [{ status: "notTrashed", reason: { kind: "sizeUnknown", message: "m" } }, "error", "大きさ・状態、またはごみ箱の上限を確かめられませんでした"],
      [{ status: "notTrashed", reason: { kind: "changedDuringCheck", path: "d/sub/new.png" } }, "error", "確かめている間に中身が変わりました（d/sub/new.png）"],
      [{ status: "notTrashed", reason: { kind: "notRecyclable" } }, "error", "ごみ箱へ送れない項目"],
      [{ status: "notTrashed", reason: { kind: "cloudOnly", items: ["d/x.png"] } }, "error", "「このデバイス上に常に保持する」"],
      [{ status: "notTrashed", reason: { kind: "inUse" } }, "error", "使用中"],
      [{ status: "notTrashed", reason: { kind: "failed", code: "0x80004005" } }, "error", "0x80004005"],
      [{ status: "unknown", message: "読めない" }, "warning", "ごみ箱へ送れたか確かめられませんでした"],
      [{ status: "permanentlyDeleted", deleted: ["d/x.md"], remaining: ["d/y.md"] }, "error", "完全に削除された項目があります"],
    ];
    for (const [outcome, level, text] of cases) {
      const n = describeTrashOutcome("d", outcome);
      if (level === null) {
        expect(n).toBeNull();
        continue;
      }
      expect(n?.level).toBe(level);
      expect(n?.message).toContain(text);
    }
    expect(describeTrashOutcome("d", { status: "unknown", message: "読めない" })?.details).toEqual(["読めない"]);
    // cloudOnly：何も削除していないことと対処を示し、OneDrive 上にだけあるファイルを並べる（O1）
    const cloud = describeTrashOutcome("d", { status: "notTrashed", reason: { kind: "cloudOnly", items: ["d/x.png", "d/y.md"] } });
    expect(cloud?.message).toContain("何も削除していません");
    expect(cloud?.message).toContain("OneDrive 上にだけある");
    expect(cloud?.details).toEqual(["OneDrive 上にだけある：d/x.png", "OneDrive 上にだけある：d/y.md"]);
    expect(describeTrashOutcome("d", { status: "permanentlyDeleted", deleted: ["d/x.md"], remaining: ["d/y.md"] })?.details).toEqual([
      "完全に削除された：d/x.md",
      "残っている：d/y.md",
    ]);
  });
});
