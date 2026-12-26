// リンク一括更新の画面（E9。設計書 11.4 の手順 2・4・5、F-07）のテスト。
// IPC はモック（src/lib/ipc/mock/）、エディタはスタブで動かし、E2 の relocateEntry から通して確かめる。
import { describe, expect, it } from "vitest";
import { StubEditorController } from "../editor/stub";
import type { ApplyEditsOptions, EditorController, TextEdit } from "../editor/api";
import type { LinkEdit, VaultPath } from "../ipc/generated/contract";
import { onEvent, setIpcBackend } from "../ipc/ipc";
import { MockBackend } from "../ipc/mock/mockBackend";
import { openNote } from "../shell/openNote";
import { closeTabNow } from "../shell/tabActions";
import { DocumentsStore } from "../stores/documents.svelte";
import { TabsStore, type DocId } from "../stores/tabs.svelte";
import { resetWorkspace } from "../stores/relocate";
import { LINK_UPDATE_PROGRESS_DELAY_MS, relocateEntry, type FileOpsContext } from "../panes/fileTree/fileOps";
import { FileTreeStore } from "../panes/fileTree/treeState.svelte";
import {
  applyLinkUpdateReport,
  applyOpenNoteEdits,
  LINK_UPDATE_USER_EVENT,
  OpenNoteTracker,
  PREPARSE_MIN_LENGTH,
} from "./linkUpdate";
import { LinkUpdateDialogStore, type RenameChoice, type RenameChoiceRequest } from "./linkUpdateStore.svelte";
import { presentLinkUpdate } from "./linkUpdateResult";

interface Fixture {
  readonly ctx: FileOpsContext;
  readonly mock: MockBackend;
  readonly editor: StubEditorController;
  readonly results: LinkUpdateDialogStore;
  readonly choices: RenameChoiceRequest[];
  readonly notes: { level: string; message: string }[];
  readonly applied: { docId: DocId; userEvent: string | undefined; count: number }[];
  answer: RenameChoice;
  /** 名前変更の確認の答え方（省くと answer を返す）。 */
  choose: ((req: RenameChoiceRequest) => Promise<RenameChoice>) | null;
  /** rename_entry の結果を返す前に待つもの（移動の間の入力を起こすため）。 */
  gate: Promise<void> | null;
  /** 「リンクを書き換えています…」の表示（showProgress）の記録。 */
  readonly progress: { shown: string[]; hidden: number };
}

async function fixture(options: { indexed?: boolean } = {}): Promise<Fixture> {
  const mock = new MockBackend({
    root: "C:\\v",
    files: {
      "仕事/会議.md": "# 会議\n",
      "ようこそ.md": "先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n",
      "仕事/資料.md": "[[会議]]\n",
      "メモ.md": "メモ [[会議]]\n",
      "孤立.md": "どこからも指されていない\n",
      "a/n.md": "[資料](../資料.md)\n",
      "資料.md": "# 資料\n",
      "b/c": null,
      "空": null,
    },
    autoIndex: false,
  });
  const f = {
    mock,
    results: new LinkUpdateDialogStore(),
    choices: [] as RenameChoiceRequest[],
    notes: [] as { level: string; message: string }[],
    applied: [] as Fixture["applied"],
    answer: "rewrite" as RenameChoice,
    gate: null as Promise<void> | null,
    choose: null as Fixture["choose"],
    progress: { shown: [] as string[], hidden: 0 },
  };
  // rename_entry の結果を返す前に f.gate を待てるように包む（モックの結果はそのまま。契約 1.4 の行ごとの形）
  setIpcBackend({
    invoke: async (command, args) => {
      const result = await mock.invoke(command, args);
      if (command === "rename_entry" && f.gate) await f.gate;
      return result;
    },
    saveAttachment: (a, b) => mock.saveAttachment(a, b),
    listen: (e, h) => mock.listen(e, h),
  });
  const opened = await mock.invoke("open_vault", { path: "C:\\v" });
  if (options.indexed ?? true) mock.completeIndexing();
  const tree = new FileTreeStore();
  tree.reset(opened.entries);
  await onEvent("vault-changed", (p) => tree.applyChanges(p.changes));
  const editor = new StubEditorController();
  const documents = new DocumentsStore();
  // E6 の代わり：利用者の入力・applyEdits で未保存にする
  editor.subscribe((e) => {
    if (e.type === "change" && e.origin !== "reload") documents.markEdited(e.docId);
  });
  const applyEdits: EditorController["applyEdits"] = editor.applyEdits.bind(editor);
  (editor as { applyEdits: EditorController["applyEdits"] }).applyEdits = (
    docId: DocId,
    edits: readonly TextEdit[],
    opts?: ApplyEditsOptions,
  ) => {
    f.applied.push({ docId, userEvent: opts?.userEvent, count: edits.length });
    return applyEdits(docId, edits, opts);
  };
  const ctx: FileOpsContext = {
    tabs: new TabsStore(),
    documents,
    editor,
    readNote: (path) => mock.invoke("read_note", { path }),
    notify: (level, message) => f.notes.push({ level, message }),
    tree,
    ask: () => Promise.reject(new Error("ask は使わない")),
    chooseRename: (req) => {
      f.choices.push(req);
      return f.choose ? f.choose(req) : Promise.resolve(f.answer);
    },
    confirmLeave: () => Promise.resolve(true),
    vaultOpen: () => true,
    linkResults: f.results,
    showProgress: (message) => {
      f.progress.shown.push(message);
      return () => void f.progress.hidden++;
    },
  };
  return Object.assign(f, { ctx, editor }) as Fixture;
}

async function open(f: Fixture, path: VaultPath): Promise<DocId> {
  const r = await openNote(path, undefined, f.ctx);
  if (!r.ok) throw new Error(`開けません：${path}`);
  return r.docId;
}

/** 文書の行の先頭の位置。 */
function lineStart(text: string, line: number): number {
  let pos = 0;
  for (let i = 1; i < line; i++) pos = text.indexOf("\n", pos) + 1;
  return pos;
}

function renameCalls(f: Fixture) {
  return f.mock.calls.filter((c) => c.command === "rename_entry");
}

/** 1 つのノートを開いたスタブと、その本文を控えた tracker。 */
function tracked(text: string) {
  const editor = new StubEditorController();
  const tabs = new TabsStore();
  const docId = tabs.open("n.md").docId;
  if (docId === null) throw new Error("開けません");
  editor.openDocument(docId, { path: "n.md", text, readOnly: false });
  editor.showDocument(docId);
  const ctx = { tabs, documents: new DocumentsStore(), editor };
  const tracker = new OpenNoteTracker(editor);
  tracker.collect(ctx);
  const input = (from: number, to: number, insert: string) => editor.simulateInput(docId, [{ from, to, insert }]);
  const apply = (edits: LinkEdit[]) => applyOpenNoteEdits(ctx, [{ path: "n.md", edits }], tracker);
  return { ctx, editor, docId, tracker, input, apply, text: () => editor.getText(docId) };
}

const lineEdit = (line: number, original: string, replacement: string): LinkEdit => ({
  at: { line, lineText: original },
  original,
  replacement,
});

describe("OpenNoteTracker（openNotes を渡した時点の行を、その後の変更をたどって当てはめる）", () => {
  it("上に行を足しても、元の行をたどって置き換える。足した同じ内容の行は変えない", () => {
    const t = tracked("a\n[[x]]\nb\n");
    t.input(0, 0, "[[x]]\n");
    expect(t.apply([lineEdit(2, "[[x]]", "[[y]]")])).toEqual({ edited: ["n.md"], problems: [] });
    expect(t.text()).toBe("[[x]]\na\n[[y]]\nb\n");
  });

  it("待つ間にリンクの行へ追記されたら、コードの中の同じ行を代わりに書き換えない（飛ばして一覧に出す）", () => {
    const t = tracked("[[x]]\n```\n[[x]]\n```\n");
    t.input(5, 5, " edited");
    const r = t.apply([lineEdit(1, "[[x]]", "[[y]]")]);
    expect(t.text()).toBe("[[x]] edited\n```\n[[x]]\n```\n");
    expect(r.edited).toEqual([]);
    expect(r.problems).toEqual([
      {
        path: "n.md",
        reasons: [
          {
            source: "editor",
            message: "リンクのある行が書き換えの準備中に編集・削除されていたため、その行は書き換えませんでした",
          },
        ],
      },
    ]);
  });

  it("リンクの行が削除されたら、同じ内容の別の行を書き換えない", () => {
    const t = tracked("[[x]]\nmid\n[[x]]\n");
    t.input(10, 16, ""); // 3 行目を削除
    const r = t.apply([lineEdit(3, "[[x]]", "[[y]]")]);
    expect(t.text()).toBe("[[x]]\nmid\n");
    expect(r.problems).toHaveLength(1);

    const u = tracked("[[x]]\nmid\n[[x]]\n");
    u.input(0, 6, ""); // 1 行目を削除。3 行目（今の 2 行目）への編集はたどれる
    const r2 = u.apply([lineEdit(1, "[[x]]", "[[y]]"), lineEdit(3, "[[x]]", "[[z]]")]);
    expect(u.text()).toBe("mid\n[[z]]\n");
    expect(r2.problems[0].reasons[0].message).toBe(
      "リンクのある行のうち 1 行が書き換えの準備中に編集・削除されていたため、その行は書き換えませんでした",
    );
  });

  it("前にフェンスが足された・閉じるフェンスが消えた（行がコードブロックに入った）なら書き換えない", () => {
    const t = tracked("intro\n[[x]]\nend\n");
    t.input(0, 0, "```\n");
    const r = t.apply([lineEdit(2, "[[x]]", "[[y]]")]);
    expect(t.text()).toBe("```\nintro\n[[x]]\nend\n");
    expect(r.problems[0].reasons[0].message).toBe(
      "リンクのある行が、今はリンクとして解析されない（コードやフロントマターの中になった など）ため、その行は書き換えませんでした",
    );

    const u = tracked("```\ncode\n```\n[[x]]\n");
    u.input(9, 12, ""); // 閉じるフェンスの「```」を消す（空の行が残る）
    const r2 = u.apply([lineEdit(4, "[[x]]", "[[y]]")]);
    expect(u.text()).toBe("```\ncode\n\n[[x]]\n");
    expect(r2.problems[0].reasons[0].message).toContain("今はリンクとして解析されない");
  });

  it("控えの本文のその行が original と違う・行が範囲の外なら書き換えない（文書全体を探さない）", () => {
    const t = tracked("a\n[[x]]\n");
    const r = t.apply([lineEdit(1, "[[x]]", "[[y]]"), lineEdit(9, "[[x]]", "[[y]]")]);
    expect(t.text()).toBe("a\n[[x]]\n");
    expect(r.edited).toEqual([]);
  });

  it("読み込み直された（origin reload の変更）なら書き換えない", () => {
    const t = tracked("[[x]]\n");
    t.editor.replaceDocument(t.docId, { text: "[[x]]\n", readOnly: false });
    const r = t.apply([lineEdit(1, "[[x]]", "[[y]]")]);
    expect(r.edited).toEqual([]);
    expect(r.problems[0].reasons[0].message).toBe("書き換えの準備中にノートが読み込み直されたため、書き換えませんでした");
    expect(t.text()).toBe("[[x]]\n");
  });

  it("行のリンク以外の部分だけが違う書き換え（今のリンクのノードの外が変わる）は当てはめない", () => {
    const t = tracked("`[[x]]` と本文\n");
    // インラインコードの中の [[x]] はリンクのノードではない
    const r = t.apply([lineEdit(1, "`[[x]]` と本文", "`[[y]]` と本文")]);
    expect(r.edited).toEqual([]);
    expect(t.text()).toBe("`[[x]]` と本文\n");
  });

  it("読み取り専用なら書き換えない", () => {
    const editor = new StubEditorController();
    const tabs = new TabsStore();
    const docId = tabs.open("n.md").docId;
    if (docId === null) throw new Error("開けません");
    editor.openDocument(docId, { path: "n.md", text: "[[x]]\n", readOnly: true });
    const ctx = { tabs, documents: new DocumentsStore(), editor };
    const tracker = new OpenNoteTracker(editor);
    tracker.collect(ctx);
    const r = applyOpenNoteEdits(ctx, [{ path: "n.md", edits: [lineEdit(1, "[[x]]", "[[y]]")] }], tracker);
    expect(r.problems[0].reasons[0].message).toBe("読み取り専用で開いているため、書き換えませんでした");
    expect(editor.getText(docId)).toBe("[[x]]\n");
  });

  it("dispose の後は控えが無いので書き換えない", () => {
    const t = tracked("[[x]]\n");
    t.tracker.dispose();
    expect(t.apply([lineEdit(1, "[[x]]", "[[y]]")]).problems[0].reasons[0].message).toContain("タブが閉じられた");
  });
});

describe("長いノート：控えた本文を IPC の応答を待つ間に解析しておく（F1。Q4 の 4 章の 4）", () => {
  /** PREPARSE_MIN_LENGTH 以上の、リンクの無い段落の並び */
  const padding = "段落の文章です。**太字** と `コード` を含む。\n\n".repeat(Math.ceil(PREPARSE_MIN_LENGTH / 20));
  const text = `intro\n[[x]]\n${padding}[[x]] の行\n`;
  const lastLine = text.split("\n").length - 1;
  const waitPreparse = async () => {
    for (let i = 0; i < 100; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const edits = [lineEdit(2, "[[x]]", "[[y]]"), lineEdit(lastLine, "[[x]] の行", "[[y]] の行")];

  it("解析し終えた後、変更が無ければそのまま書き換える", async () => {
    expect(text.length).toBeGreaterThanOrEqual(PREPARSE_MIN_LENGTH);
    const t = tracked(text);
    await waitPreparse();
    expect(t.apply(edits)).toEqual({ edited: ["n.md"], problems: [] });
    expect(t.text()).toBe(`intro\n[[y]]\n${padding}[[y]] の行\n`);
    t.tracker.dispose();
  });

  it("待つ間の入力は、解析しかけた状態に当てはめて確かめる（前にフェンスが足されたら書き換えない）", async () => {
    const t = tracked(text);
    await new Promise((r) => setTimeout(r, 0)); // 解析の途中
    t.input(0, 0, "```\n");
    await waitPreparse();
    const r = t.apply(edits);
    expect(r.edited).toEqual([]);
    expect(r.problems[0].reasons[0].message).toContain("今はリンクとして解析されない");
    expect(t.text()).toBe("```\n" + text);
    t.tracker.dispose();
  });

  it("待つ間に解析が終わらなくても（すぐに応答が来ても）、今の本文で確かめて書き換える", () => {
    const t = tracked(text);
    t.input(text.length, text.length, "末尾\n");
    expect(t.apply(edits)).toEqual({ edited: ["n.md"], problems: [] });
    expect(t.text()).toBe(`intro\n[[y]]\n${padding}[[y]] の行\n末尾\n`);
    t.tracker.dispose();
  });
});

describe("問題はノートごとにまとめる", () => {
  it("同じノート（大文字・小文字の違いを含む）に notUpdated とエディタ側の失敗があれば 1 件にまとめ、理由を両方持つ", () => {
    const t = tracked("[[x]]\n");
    t.editor.simulateComposition(t.docId, true);
    const outcome = applyLinkUpdateReport(
      t.ctx,
      {
        rewritten: [],
        openNoteEdits: [{ path: "n.md", edits: [lineEdit(1, "[[x]]", "[[y]]")] }],
        notUpdated: [{ path: "N.md", reason: { kind: "failed", message: "複数行にまたがるリンク" } }],
      },
      t.tracker,
    );
    expect(outcome.problems).toEqual([
      {
        path: "N.md",
        reasons: [
          { source: "rust", message: "書き換えに失敗しました（複数行にまたがるリンク）" },
          { source: "editor", message: "日本語入力の変換中だったため、書き換えませんでした" },
        ],
      },
    ]);
  });
});

describe("競合コピー（LinkUpdateReport.conflictCopies。F1）", () => {
  it("conflictCopies を結果に渡し、無い応答（古い版）は空として扱う", () => {
    const t = tracked("[[x]]\n");
    const copies = [{ path: "a.md", copy: "a (競合 2026-11-18 10-00-00).md" }];
    const withCopies = applyLinkUpdateReport(
      t.ctx,
      { rewritten: ["a.md"], openNoteEdits: [], notUpdated: [], conflictCopies: copies },
      t.tracker,
    );
    expect(withCopies.conflictCopies).toEqual(copies);
    expect(withCopies.problems).toEqual([]);
    const old = applyLinkUpdateReport(t.ctx, { rewritten: ["a.md"], openNoteEdits: [], notUpdated: [] }, t.tracker);
    expect(old.conflictCopies).toEqual([]);
  });

  it("書き換えなかったノートが無くても、競合コピーがあれば結果の一覧を出す（知らせるだけにしない）", () => {
    const t = tracked("[[x]]\n");
    const results = new LinkUpdateDialogStore();
    const notes: { level: string; message: string }[] = [];
    const copies = [{ path: "a.md", copy: "a (競合 2026-11-18 10-00-00).md" }];
    presentLinkUpdate(
      { ...t.ctx, results, notify: (level, message) => void notes.push({ level, message }) },
      "b.md",
      "c.md",
      { rewritten: ["a.md"], openNoteEdits: [], notUpdated: [], conflictCopies: copies },
      t.tracker,
    );
    expect(results.result?.problems).toEqual([]);
    expect(results.result?.conflictCopies).toEqual(copies);
    expect(notes).toEqual([]);
    // 競合コピーも問題も無ければ、知らせるだけ
    const quiet = new LinkUpdateDialogStore();
    presentLinkUpdate(
      { ...t.ctx, results: quiet, notify: (level, message) => void notes.push({ level, message }) },
      "b.md",
      "c.md",
      { rewritten: ["a.md"], openNoteEdits: [], notUpdated: [], conflictCopies: [] },
      t.tracker,
    );
    expect(quiet.result).toBeNull();
    expect(notes.map((n) => n.level)).toEqual(["info"]);
  });
});

describe("手順 2：名前変更・移動の確認（リンクも書き換える／書き換えない／キャンセル）", () => {
  it("件数が 0 で正確でも確認し、既定の選択は「リンクも書き換える」", async () => {
    const f = await fixture();
    f.answer = "cancel";
    await relocateEntry("孤立.md", "空/孤立.md", "move", f.ctx);
    expect(f.choices).toHaveLength(1);
    expect(f.choices[0].message).toContain("「孤立」を指すリンクは見つかりませんでした");
    expect(f.choices[0].rewriteDisabledReason).toBeNull();
    expect(f.choices[0].defaultChoice).toBe("rewrite");
    expect(f.choices[0].danger).toBe(false);
  });

  it("移動元自身の相対リンクだけのケース：0 件でも書き換えを選ぶと updateLinks=true で移動し、相対リンクを直す", async () => {
    const f = await fixture();
    const r = await relocateEntry("a/n.md", "b/c/n.md", "move", f.ctx);
    expect(r.ok).toBe(true);
    expect(f.choices[0].message).toContain("を指すリンクは見つかりませんでした");
    expect(renameCalls(f)[0].args).toMatchObject({ updateLinks: true });
    expect(f.mock.fileText("b/c/n.md")).toBe("[資料](../../資料.md)\n");
  });

  it("未保存の本文だけにリンクがあるケース：0 件でも書き換えを選ぶと、開いているノートのエディタで書き換える", async () => {
    const f = await fixture();
    const welcome = await open(f, "ようこそ.md");
    f.editor.simulateInput(welcome, [{ from: 0, to: 0, insert: "[[孤立]] を足した\n" }]);
    await relocateEntry("孤立.md", "孤立した.md", "rename", f.ctx);
    expect(f.choices[0].defaultChoice).toBe("rewrite");
    expect(f.choices[0].message).toContain("「孤立」を指すリンクは見つかりませんでした");
    expect(renameCalls(f)[0].args).toMatchObject({ updateLinks: true });
    expect(f.editor.getText(welcome)).toBe("[[孤立した]] を足した\n先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n");
    expect(f.mock.fileText("ようこそ.md")).toBe("先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n");
  });

  it("件数が正確なら「リンクも書き換える」を選べる。キャンセルなら何も移動しない", async () => {
    const f = await fixture();
    f.answer = "cancel";
    const r = await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(r).toEqual({ ok: false, reason: "cancelled" });
    expect(f.choices).toHaveLength(1);
    expect(f.choices[0].rewriteLabel).toBe("リンクも書き換えて名前を変更する");
    expect(f.choices[0].rewriteDisabledReason).toBeNull();
    expect(f.choices[0].confirmLabel).toBe("リンクを書き換えずに名前を変更する");
    expect(f.choices[0].message).toBe("5 件のリンク（3 個のノート）が「会議」を指しています。名前を変更しますか？");
    expect(renameCalls(f)).toHaveLength(0);
  });

  it("「書き換えない」なら updateLinks=false で移動し、リンクは変えない", async () => {
    const f = await fixture();
    f.answer = "keep";
    expect((await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx)).ok).toBe(true);
    expect(renameCalls(f)[0].args).toMatchObject({ updateLinks: false });
    expect(f.mock.fileText("仕事/資料.md")).toBe("[[会議]]\n");
    expect(f.results.result).toBeNull();
  });

  it("件数が不正確（索引の作成中・再走査中）なら「件数が不正確」と示し、書き換えは選べない（選んでも移動しない）", async () => {
    const f = await fixture({ indexed: false });
    f.answer = "rewrite";
    const r = await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(r).toEqual({ ok: false, reason: "cancelled" });
    expect(f.choices[0].title).toBe("リンクの件数が不正確です");
    expect(f.choices[0].rewriteDisabledReason).toContain("件数が正確でないため");
    expect(renameCalls(f)).toHaveLength(0);

    const g = await fixture();
    g.mock.startRescan();
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", g.ctx);
    expect(g.choices[0].rewriteDisabledReason).not.toBeNull();
    expect(renameCalls(g)).toHaveLength(0);
  });

  it("件数を確かめられなかったときも書き換えは選べない", async () => {
    const f = await fixture();
    f.mock.failNext("preview_rename", { kind: "io", path: null, message: "読めない" });
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(f.choices[0].rewriteDisabledReason).toContain("件数を確かめられなかった");
    expect(renameCalls(f)).toHaveLength(0);
  });

  it("確認の後に再走査が始まって Rust が拒否したら、何も移動せずに知らせる", async () => {
    const f = await fixture();
    const docId = await open(f, "仕事/会議.md");
    f.choose = () => {
      f.mock.startRescan();
      return Promise.resolve("rewrite");
    };
    const r = await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(r).toEqual({ ok: false, reason: "failed" });
    expect(f.notes.at(-1)?.message).toContain("名前を変更できませんでした（何も移動していません）：ファイル一覧を再走査中です");
    expect(f.mock.exists("仕事/会議.md")).toBe(true);
    expect(f.ctx.tabs.get(docId)?.path).toBe("仕事/会議.md");
  });
});

describe("手順 4：リンクの書き換え（開いているノートはエディタの編集、開いていないノートは Rust）", () => {
  it("rename_entry に updateLinks=true とタブで開いているすべてのノート（移動前のパスと未保存の本文）を渡す", async () => {
    const f = await fixture();
    const moving = await open(f, "仕事/会議.md");
    const welcome = await open(f, "ようこそ.md");
    f.editor.simulateInput(welcome, [{ from: 0, to: 0, insert: "追記。" }]);
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    const args = renameCalls(f)[0].args as { updateLinks: boolean; openNotes: unknown };
    expect(args.updateLinks).toBe(true);
    expect(args.openNotes).toEqual([
      { path: "仕事/会議.md", unsavedText: null },
      { path: "ようこそ.md", unsavedText: "追記。先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n" },
    ]);
    expect(f.ctx.tabs.get(moving)?.path).toBe("仕事/打ち合わせ.md");
  });

  it("開いているノートはディスクを書き換えず、行ごとの編集を 1 回の applyEdits（元に戻す 1 回）で当てはめ、自動保存に任せる", async () => {
    const f = await fixture();
    const welcome = await open(f, "ようこそ.md");
    const r = await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(r.ok).toBe(true);
    expect(f.editor.getText(welcome)).toBe("先頭\n[[打ち合わせ]] を見る\n末尾 [[打ち合わせ]] と [[打ち合わせ|記録]]\n");
    // ディスクはそのまま（通常の自動保存が書く）。未保存の状態になっている
    expect(f.mock.fileText("ようこそ.md")).toBe("先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n");
    const doc = f.ctx.documents.get(welcome);
    expect(doc !== null && doc.editVersion > doc.savedVersion).toBe(true);
    // 1 回の applyEdits で、リンクのノードの部分だけ（3 か所）を置き換える
    expect(f.applied).toEqual([{ docId: welcome, userEvent: LINK_UPDATE_USER_EVENT, count: 3 }]);
    // 開いていないノートは Rust が書き換える
    expect(f.mock.fileText("仕事/資料.md")).toBe("[[打ち合わせ]]\n");
    expect(f.mock.fileText("メモ.md")).toBe("メモ [[打ち合わせ]]\n");
    // すべて書き換えたら一覧は出さず、書き換えたノートの数を知らせる（preview の件数とは比べない）
    expect(f.results.result).toBeNull();
    expect(f.notes.at(-1)).toEqual({
      level: "info",
      message:
        "リンクの書き換え：2 個のノートを書き換えて保存しました。開いている 1 個のノートをエディタ上で書き換えました（自動保存で保存します。元に戻すで戻せます）。",
    });
  });

  it("書き換えに時間がかかると「リンクを書き換えています…（N 個のノート）」を出し、終われば消す（F1。Q4 の 4 章の 3）", async () => {
    const f = await fixture();
    let open_ = (): void => undefined;
    f.gate = new Promise<void>((r) => (open_ = r));
    const op = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(renameCalls(f)).toHaveLength(1);
    expect(f.progress.shown).toEqual([]); // すぐには出さない（ちらつかないように）
    await new Promise((r) => setTimeout(r, LINK_UPDATE_PROGRESS_DELAY_MS + 50));
    expect(f.progress).toEqual({ shown: ["リンクを書き換えています…（3 個のノート）"], hidden: 0 });
    open_();
    expect((await op).ok).toBe(true);
    expect(f.progress.hidden).toBe(1);
    expect(f.mock.fileText("仕事/資料.md")).toBe("[[打ち合わせ]]\n");
  });

  it("Vault を切り替えたら、旧 Vault の処理を待っている間でも「リンクを書き換えています…」を出さない・消す", async () => {
    // 出す前に切り替える
    const f = await fixture();
    let open1 = (): void => undefined;
    f.gate = new Promise<void>((r) => (open1 = r));
    const op1 = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(renameCalls(f)).toHaveLength(1);
    resetWorkspace(f.ctx);
    await new Promise((r) => setTimeout(r, LINK_UPDATE_PROGRESS_DELAY_MS + 50));
    expect(f.progress.shown).toEqual([]);
    open1();
    expect(await op1).toEqual({ ok: false, reason: "vault-changed" });
    expect(f.progress.shown).toEqual([]);

    // 出た後に切り替える：旧 IPC の応答を待たずに消す
    const g = await fixture();
    let open2 = (): void => undefined;
    g.gate = new Promise<void>((r) => (open2 = r));
    const op2 = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", g.ctx);
    await new Promise((r) => setTimeout(r, LINK_UPDATE_PROGRESS_DELAY_MS + 50));
    expect(g.progress).toEqual({ shown: ["リンクを書き換えています…（3 個のノート）"], hidden: 0 });
    resetWorkspace(g.ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(g.progress.hidden).toBe(1);
    open2();
    expect(await op2).toEqual({ ok: false, reason: "vault-changed" });
    expect(g.progress.hidden).toBe(1); // 二度消さない
  });

  it("すぐ終われば・リンクを書き換えないなら「リンクを書き換えています…」は出さない。失敗しても消す", async () => {
    const f = await fixture();
    expect((await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx)).ok).toBe(true);
    await new Promise((r) => setTimeout(r, LINK_UPDATE_PROGRESS_DELAY_MS + 50));
    expect(f.progress.shown).toEqual([]);

    const g = await fixture();
    g.answer = "keep";
    let open_ = (): void => undefined;
    g.gate = new Promise<void>((r) => (open_ = r));
    const op = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", g.ctx);
    await new Promise((r) => setTimeout(r, LINK_UPDATE_PROGRESS_DELAY_MS + 50));
    open_();
    expect((await op).ok).toBe(true);
    expect(g.progress.shown).toEqual([]);

    const h = await fixture();
    h.gate = new Promise<void>((_, reject) => setTimeout(() => reject(new Error("失敗")), LINK_UPDATE_PROGRESS_DELAY_MS + 50));
    const r = await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", h.ctx);
    expect(r.ok).toBe(false);
    expect(h.progress).toEqual({ shown: ["リンクを書き換えています…（3 個のノート）"], hidden: 1 });
  });

  it("未保存の内容と混ざっても失われない（移動の間に上へ行を足しても、近くの同じ行を書き換える）", async () => {
    const f = await fixture();
    const welcome = await open(f, "ようこそ.md");
    f.editor.simulateInput(welcome, [{ from: 2, to: 2, insert: "（未保存の変更）" }]);
    let open_ = (): void => undefined;
    f.gate = new Promise<void>((r) => (open_ = r));
    const op = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    // rename_entry を待つ間に、利用者が先頭に 2 行足す（Rust に渡した本文と行番号がずれる）
    await new Promise((r) => setTimeout(r, 0));
    expect(renameCalls(f)).toHaveLength(1);
    f.editor.simulateInput(welcome, [{ from: 0, to: 0, insert: "一\n二\n" }]);
    open_();
    expect((await op).ok).toBe(true);
    expect(f.editor.getText(welcome)).toBe(
      "一\n二\n先頭（未保存の変更）\n[[打ち合わせ]] を見る\n末尾 [[打ち合わせ]] と [[打ち合わせ|記録]]\n",
    );
    expect(f.results.result).toBeNull();
  });

  it("リンクのある行を利用者が書き換えていたら、その行は飛ばして一覧に出す（ほかの行は書き換える）", async () => {
    const f = await fixture();
    const welcome = await open(f, "ようこそ.md");
    let open_ = (): void => undefined;
    f.gate = new Promise<void>((r) => (open_ = r));
    const op = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    await new Promise((r) => setTimeout(r, 0));
    const text = f.editor.getText(welcome) ?? "";
    const at = lineStart(text, 2) + "[[会議]] を見る".length;
    f.editor.simulateInput(welcome, [{ from: at, to: at, insert: "！" }]);
    open_();
    expect((await op).ok).toBe(true);
    expect(f.editor.getText(welcome)).toBe("先頭\n[[会議]] を見る！\n末尾 [[打ち合わせ]] と [[打ち合わせ|記録]]\n");
    expect(f.results.result?.problems).toEqual([
      {
        path: "ようこそ.md",
        reasons: [
          {
            source: "editor",
            message: "リンクのある行のうち 1 行が書き換えの準備中に編集・削除されていたため、その行は書き換えませんでした",
          },
        ],
      },
    ]);
  });

  it("rename_entry を待つ間にタブが閉じられたら、そのノートは書き換えずに一覧に出す（ディスクも変えない）", async () => {
    const f = await fixture();
    const welcome = await open(f, "ようこそ.md");
    let open_ = (): void => undefined;
    f.gate = new Promise<void>((r) => (open_ = r));
    const op = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    await new Promise((r) => setTimeout(r, 0));
    closeTabNow(f.ctx, welcome);
    open_();
    expect((await op).ok).toBe(true);
    expect(f.results.result?.problems).toEqual([
      { path: "ようこそ.md", reasons: [{ source: "editor", message: "タブが閉じられた・読み込み中のため、書き換えませんでした" }] },
    ]);
    expect(f.mock.fileText("ようこそ.md")).toBe("先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n");
  });

  it("rename_entry を待つ間に Vault が切り替わったら、結果を当てはめず一覧も出さない", async () => {
    const f = await fixture();
    await open(f, "ようこそ.md");
    let open_ = (): void => undefined;
    f.gate = new Promise<void>((r) => (open_ = r));
    const op = relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    await new Promise((r) => setTimeout(r, 0));
    resetWorkspace(f.ctx);
    open_();
    expect(await op).toEqual({ ok: false, reason: "vault-changed" });
    expect(f.applied).toEqual([]);
    expect(f.results.result).toBeNull();
  });

  it("移動したノート自身を開いていれば、移動後のパスのタブに当てはめる", async () => {
    const f = await fixture();
    await f.mock.invoke("save_note", {
      path: "仕事/会議.md",
      text: "# 会議\n[[会議]] 自分\n",
      bom: false,
      expected: (await f.mock.invoke("read_note", { path: "仕事/会議.md" })).fingerprint,
    });
    const self = await open(f, "仕事/会議.md");
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(f.ctx.tabs.get(self)?.path).toBe("仕事/打ち合わせ.md");
    expect(f.editor.getText(self)).toBe("# 会議\n[[打ち合わせ]] 自分\n");
    expect(f.mock.fileText("仕事/打ち合わせ.md")).toBe("# 会議\n[[会議]] 自分\n");
  });
});

describe("手順 5：書き換えなかったノートの一覧と「もう一度試す」", () => {
  it("notUpdated を一覧に出し、「もう一度試す」で update_links（今のパス）を呼ぶ。書き換えたノートは戻さない", async () => {
    const f = await fixture();
    const moved = await open(f, "仕事/会議.md");
    f.mock.failLinkUpdate("メモ.md", { kind: "fingerprintMismatch" });
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    const view = f.results.result;
    expect(view).not.toBeNull();
    expect(view?.from).toBe("仕事/会議.md");
    expect(view?.to).toBe("仕事/打ち合わせ.md");
    // 開いていない ようこそ.md と 仕事/資料.md を Rust が書き換えた
    expect(view?.summary).toBe("リンクの書き換え：2 個のノートを書き換えて保存しました。");
    expect(view?.problems).toEqual([
      { path: "メモ.md", reasons: [{ source: "rust", message: "索引を作った後に変更されていたため、書き換えませんでした" }] },
    ]);
    expect(f.mock.fileText("仕事/資料.md")).toBe("[[打ち合わせ]]\n");
    expect(f.mock.fileText("メモ.md")).toBe("メモ [[会議]]\n");

    f.results.retry(["メモ.md"]);
    expect(f.results.result?.running).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    const call = f.mock.calls.find((c) => c.command === "update_links");
    expect(call?.args).toEqual({
      from: "仕事/会議.md",
      to: "仕事/打ち合わせ.md",
      notes: ["メモ.md"],
      openNotes: [{ path: "仕事/打ち合わせ.md", unsavedText: null }],
    });
    expect(f.ctx.tabs.get(moved)?.path).toBe("仕事/打ち合わせ.md");
    expect(f.mock.fileText("メモ.md")).toBe("メモ [[打ち合わせ]]\n");
    // 残りが無くなったら一覧を閉じて知らせる
    expect(f.results.result).toBeNull();
    expect(f.notes.at(-1)?.message).toBe("リンクの書き換え：1 個のノートを書き換えて保存しました。");
  });

  it("開いているノートに当てはめられなかったもの（変換中）も一覧に出し、もう一度試すとエディタに当てはめる", async () => {
    const f = await fixture();
    const welcome = await open(f, "ようこそ.md");
    f.editor.simulateInput(welcome, [{ from: 0, to: 0, insert: "下書き\n" }]);
    f.editor.simulateComposition(welcome, true);
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(f.results.result?.problems).toEqual([
      { path: "ようこそ.md", reasons: [{ source: "editor", message: "日本語入力の変換中だったため、書き換えませんでした" }] },
    ]);
    expect(f.editor.getText(welcome)).toBe("下書き\n先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n");
    f.editor.simulateComposition(welcome, false);
    f.results.retry(["ようこそ.md"]);
    await new Promise((r) => setTimeout(r, 0));
    const call = f.mock.calls.find((c) => c.command === "update_links");
    expect(call?.args).toMatchObject({
      notes: ["ようこそ.md"],
      openNotes: [{ path: "ようこそ.md", unsavedText: "下書き\n先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n" }],
    });
    expect(f.editor.getText(welcome)).toBe("下書き\n先頭\n[[打ち合わせ]] を見る\n末尾 [[打ち合わせ]] と [[打ち合わせ|記録]]\n");
    expect(f.mock.fileText("ようこそ.md")).toBe("先頭\n[[会議]] を見る\n末尾 [[会議]] と [[会議|記録]]\n");
    expect(f.results.result).toBeNull();
  });

  it("同じノートに notUpdated とエディタ側の失敗が両方あっても一覧は 1 件で、もう一度試すとそのノートを 1 度だけ渡す", async () => {
    const f = await fixture();
    const welcome = await open(f, "ようこそ.md");
    f.editor.simulateComposition(welcome, true);
    // 実物では、複数行にまたがるリンクを飛ばしたノートが notUpdated と openNoteEdits の両方に入る
    let first = true;
    setIpcBackend({
      invoke: async (command, args) => {
        const result = await f.mock.invoke(command, args);
        if (command === "rename_entry" && first) {
          first = false;
          const r = result as { linkUpdate: { notUpdated: unknown[] } | null };
          r.linkUpdate?.notUpdated.push({ path: "ようこそ.md", reason: { kind: "failed", message: "複数行にまたがるリンク" } });
        }
        return result;
      },
      saveAttachment: (a, b) => f.mock.saveAttachment(a, b),
      listen: (e, h) => f.mock.listen(e, h),
    });
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(f.results.result?.problems).toEqual([
      {
        path: "ようこそ.md",
        reasons: [
          { source: "rust", message: "書き換えに失敗しました（複数行にまたがるリンク）" },
          { source: "editor", message: "日本語入力の変換中だったため、書き換えませんでした" },
        ],
      },
    ]);
    f.editor.simulateComposition(welcome, false);
    f.results.retry(f.results.result?.problems.map((p) => p.path) ?? []);
    await new Promise((r) => setTimeout(r, 0));
    const call = f.mock.calls.find((c) => c.command === "update_links");
    expect((call?.args as { notes: string[] }).notes).toEqual(["ようこそ.md"]);
    expect(f.editor.getText(welcome)).toBe("先頭\n[[打ち合わせ]] を見る\n末尾 [[打ち合わせ]] と [[打ち合わせ|記録]]\n");
    expect(f.results.result).toBeNull();
  });

  it("選ばなかったノートは一覧に残り、もう一度試して失敗したら理由を出す", async () => {
    const f = await fixture();
    f.mock.failLinkUpdate("メモ.md", { kind: "inUse" });
    f.mock.failLinkUpdate("仕事/資料.md", { kind: "failed", message: "壊れた" });
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    expect(f.results.result?.problems.map((p) => p.path).sort()).toEqual(["メモ.md", "仕事/資料.md"].sort());
    f.mock.failNext("update_links", { kind: "rescanning" });
    f.results.retry(["メモ.md"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.results.result?.running).toBe(false);
    expect(f.results.result?.error).toBe("もう一度試せませんでした：ファイル一覧を再走査中です。終わってからもう一度試してください");
    f.results.retry(["メモ.md"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.results.result?.problems).toEqual([
      { path: "仕事/資料.md", reasons: [{ source: "rust", message: "書き換えに失敗しました（壊れた）" }] },
    ]);
    expect(f.mock.fileText("メモ.md")).toBe("メモ [[打ち合わせ]]\n");
  });

  it("待つ間に Vault が切り替わったら、結果を当てはめずに一覧を閉じる", async () => {
    const f = await fixture();
    f.mock.failLinkUpdate("メモ.md", { kind: "inUse" });
    await relocateEntry("仕事/会議.md", "仕事/打ち合わせ.md", "rename", f.ctx);
    f.results.retry(["メモ.md"]);
    resetWorkspace(f.ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.results.result).toBeNull();
  });
});
