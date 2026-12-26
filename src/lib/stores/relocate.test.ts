import { describe, expect, it } from "vitest";
import { StubEditorController } from "../editor/stub";
import { getEditor } from "../editor/controller";
import { DocumentsStore, documents, hasUnsavedChanges, type SaveTicket } from "./documents.svelte";
import { TabsStore, tabs, type DocId } from "./tabs.svelte";
import { beginMove, beginSaveAs, resetWorkspace, sharedRelocateContext, type RelocateContext } from "./relocate";
import { loadTab } from "./loadTab";
import type { Fingerprint, NoteContent } from "../ipc/generated/contract";

const fp = (sha: string): Fingerprint => ({ modified: "1", size: 1, sha256: sha });
/** 待っている Promise の続きを進める。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function must<T>(v: T | null | undefined): T {
  if (v === null || v === undefined) throw new Error("値がありません");
  return v;
}

function setup(...paths: string[]) {
  const ctx = { tabs: new TabsStore(), documents: new DocumentsStore(), editor: new StubEditorController() };
  const ids = paths.map((path) => {
    const { docId } = ctx.tabs.open(path);
    if (docId === null) throw new Error("開けません");
    ctx.documents.register(docId, { path, text: "", fingerprint: fp(path), eol: { crlf: 0, lf: 1, loneCr: 0 }, bom: false, readOnly: null });
    ctx.editor.openDocument(docId, { path, text: "本文", readOnly: false });
    return docId;
  });
  return { ctx, ids };
}

/** 利用者の入力（エディタの変更と版番号）。 */
function type(ctx: RelocateContext, docId: DocId, text: string) {
  const ed = ctx.editor as StubEditorController;
  ed.simulateInput(docId, [{ from: 0, to: 0, insert: text }]);
  ctx.documents.markEdited(docId);
}

/**
 * E6 の保存要求（自動保存・Ctrl+S）の最小形：始められなければ、始められるまで待ってやり直す。
 * 始めたときのパスと受付票を started に記録する。
 */
function requestSave(ctx: RelocateContext, docId: DocId, started: { path: string; ticket: SaveTicket }[]) {
  return (async () => {
    for (;;) {
      const blocker = ctx.documents.saveBlocker(docId);
      if (blocker === "read-only") return;
      const ticket = ctx.documents.beginSave(docId);
      if (ticket) {
        started.push({ path: must(ctx.documents.get(docId)).path, ticket });
        return;
      }
      await ctx.documents.waitUntilSavable(docId);
    }
  })();
}

describe("beginMove（名前変更・移動。E8）", () => {
  it("移動の確認から IPC の完了までの自動保存・Ctrl+S は始まらず、確定後に新しいパスで始まる。入力は続けられる", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    type(ctx, a, "未保存");
    const r = await beginMove(ctx, "a.md", "フォルダ/a.md");
    if (!r.ok) throw new Error(r.reason);
    const started: { path: string; ticket: SaveTicket }[] = [];
    void requestSave(ctx, a, started); // rename_entry の IPC を待つ間の自動保存
    void requestSave(ctx, a, started); // 同じ間の Ctrl+S
    type(ctx, a, "さらに入力");
    await flush();
    expect(started).toEqual([]);
    expect(ctx.documents.saveBlocker(a)).toBe("held");
    expect(must(ctx.documents.get(a)).editVersion).toBe(2);

    r.lock.commit(new Map([[a, fp("moved")]])); // rename_entry が成功した
    await flush();
    expect(started).toHaveLength(1); // 1 つ目が始まり、2 つ目は保存中なので待っている
    expect(must(started[0]).path).toBe("フォルダ/a.md");
    expect(ctx.tabs.get(a)?.path).toBe("フォルダ/a.md");
    expect(ctx.editor.getPath(a)).toBe("フォルダ/a.md");
    expect(must(ctx.documents.get(a)).fingerprint.sha256).toBe("moved");
    ctx.documents.finishSave(must(started[0]).ticket, fp("saved"));
    await flush();
    expect(started).toHaveLength(2);
    expect(must(started[1]).path).toBe("フォルダ/a.md");
  });

  it("実行中の保存が終わるまで beginMove は返らない", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    type(ctx, a, "x");
    const ticket = must(ctx.documents.beginSave(a));
    let resolved = false;
    const p = beginMove(ctx, "a.md", "b.md").then((r) => {
      resolved = true;
      return r;
    });
    await flush();
    expect(resolved).toBe(false);
    expect(ctx.documents.beginSave(a)).toBeNull(); // 待つ間も新しい保存は始まらない
    ctx.documents.finishSave(ticket, fp("s"));
    const r = await p;
    expect(r.ok).toBe(true);
    expect(ctx.documents.saveBlocker(a)).toBe("held");
  });

  it("フォルダの移動では、配下で開いているすべてのノートを同じ予約の対象にする", async () => {
    const { ctx, ids } = setup("仕事/会議.md", "仕事/下/メモ.md", "仕事2.md");
    const [m1, m2, out] = ids.map((x) => must(x));
    for (const id of [m1, m2, out]) type(ctx, id, "入力");
    const r = await beginMove(ctx, "仕事", "アーカイブ/仕事");
    if (!r.ok) throw new Error(r.reason);
    expect(r.lock.docIds).toEqual([m1, m2]);
    const started: { path: string; ticket: SaveTicket }[] = [];
    for (const id of [m1, m2, out]) void requestSave(ctx, id, started);
    await flush();
    expect(started.map((s) => s.path)).toEqual(["仕事2.md"]); // 配下の外は止めない
    r.lock.commit();
    await flush();
    expect(started.map((s) => s.path).sort()).toEqual(["アーカイブ/仕事/下/メモ.md", "アーカイブ/仕事/会議.md", "仕事2.md"]);
  });

  it("移動に失敗したら、パスを変えずに予約を解き、止めていた保存を元のパスで再開する", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    type(ctx, a, "x");
    const r = await beginMove(ctx, "a.md", "b.md");
    if (!r.ok) throw new Error(r.reason);
    const started: { path: string; ticket: SaveTicket }[] = [];
    void requestSave(ctx, a, started);
    await flush();
    expect(started).toEqual([]);
    r.lock.release(); // rename_entry が失敗した
    await flush();
    expect(started.map((s) => s.path)).toEqual(["a.md"]);
    expect(ctx.tabs.get(a)?.path).toBe("a.md");
    expect(ctx.tabs.reservationOf("b.md")).toBeNull();
    r.lock.commit(); // 解いた後の確定は何もしない
    expect(ctx.tabs.get(a)?.path).toBe("a.md");
  });

  it("確定は一度だけ。移動中は付け替え先を開くと移動中のタブを前面にし、移動元の未オープンのノートは開かせない", async () => {
    const { ctx, ids } = setup("f/a.md", "z.md");
    const a = must(ids[0]);
    const r = await beginMove(ctx, "f", "g");
    if (!r.ok) throw new Error(r.reason);
    expect(ctx.tabs.open("g/a.md")).toEqual({ docId: a, created: false });
    expect(ctx.tabs.tabs).toHaveLength(2);
    expect(ctx.tabs.open("f/b.md")).toEqual({ docId: null, created: false, blocked: "relocating" });
    expect(await beginMove(ctx, "f/a.md", "h.md")).toEqual({ ok: false, reason: "busy" });
    r.lock.commit();
    r.lock.commit(new Map([[a, fp("2 回目")]]));
    expect(ctx.tabs.get(a)?.path).toBe("g/a.md");
    expect(must(ctx.documents.get(a)).fingerprint.sha256).toBe("f/a.md");
    expect(ctx.tabs.open("f/b.md").created).toBe(true);
  });

  it("付け替え先を別のタブで開いていれば target-open を返し、予約を取らない", async () => {
    const { ctx, ids } = setup("a.md", "b.md");
    const [a, b] = ids.map((x) => must(x));
    expect(await beginMove(ctx, "a.md", "B.md")).toEqual({ ok: false, reason: "target-open", otherDocId: b });
    expect(ctx.documents.saveBlocker(a)).toBeNull();
    expect(ctx.tabs.reservationOf("a.md")).toBeNull();
  });

  it("予約の間に閉じたタブは付け替えない", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    const r = await beginMove(ctx, "a.md", "b.md");
    if (!r.ok) throw new Error(r.reason);
    ctx.tabs.close(a);
    ctx.documents.unregister(a);
    ctx.editor.closeDocument(a);
    expect(() => r.lock.commit()).not.toThrow();
    expect(ctx.tabs.reservationOf("b.md")).toBeNull();
  });
});

describe("beginSaveAs（別名で保存。E6）", () => {
  it("書き込みの間に保存先を開くと同じタブを前面にし、成功で付け替えと保存の完了を一度に行う", async () => {
    const { ctx, ids } = setup("a.md", "z.md");
    const a = must(ids[0]);
    type(ctx, a, "x");
    const r = await beginSaveAs(ctx, a, "別名.md");
    if (!r.ok) throw new Error(r.reason);
    ctx.tabs.activate(must(ids[1]));
    expect(ctx.tabs.open("別名.md")).toEqual({ docId: a, created: false }); // 別のタブで開かせない
    expect(ctx.tabs.activeDocId).toBe(a);
    expect(ctx.documents.beginSave(a)).toBeNull(); // 書き込み中はほかの保存も始まらない
    type(ctx, a, "書き込み中の入力");
    expect(r.handle.commit(fp("new"))).toEqual({ ok: true });
    const d = must(ctx.documents.get(a));
    expect(d.path).toBe("別名.md");
    expect(d.savedVersion).toBe(r.handle.ticket.version);
    expect(hasUnsavedChanges(d)).toBe(true);
    expect(ctx.tabs.get(a)?.path).toBe("別名.md");
    expect(ctx.editor.getPath(a)).toBe("別名.md");
    expect(ctx.tabs.reservationOf("別名.md")).toBeNull();
  });

  it("付け替えに失敗したら（読み込み直された）、受付票を終え、元のパスを保存済みにせず、再試行でき、新しいファイルを知らせる", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    type(ctx, a, "x");
    ctx.documents.markBlocked(must(ctx.documents.beginSave(a)), "conflict"); // 競合から「別名で保存」
    const r = await beginSaveAs(ctx, a, "別名.md");
    if (!r.ok) throw new Error(r.reason);
    ctx.documents.markReloaded(a, { path: "a.md", text: "", fingerprint: fp("ext"), eol: { crlf: 0, lf: 1, loneCr: 0 }, bom: false, readOnly: null });
    type(ctx, a, "読み込み後の入力");
    expect(r.handle.commit(fp("new"))).toEqual({ ok: false, reason: "stale-save", createdFile: "別名.md" });
    const d = must(ctx.documents.get(a));
    expect(d.path).toBe("a.md");
    expect(d.saving).toBeNull();
    expect(hasUnsavedChanges(d)).toBe(true);
    expect(ctx.tabs.reservationOf("別名.md")).toBeNull();
    expect(ctx.documents.beginSave(a)).not.toBeNull(); // 再試行できる
  });

  it("付け替えに失敗したら（受付票は有効だがタブが閉じられた）、not-open と新しいファイルを返す", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    const r = await beginSaveAs(ctx, a, "別名.md");
    if (!r.ok) throw new Error(r.reason);
    ctx.tabs.close(a);
    expect(r.handle.commit(fp("new"))).toEqual({ ok: false, reason: "not-open", createdFile: "別名.md" });
    expect(must(ctx.documents.get(a)).saving).toBeNull();
  });

  it("書き込みに失敗したら、段階を元に戻して文言を残し、未保存のまま再試行できる", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    type(ctx, a, "x");
    ctx.documents.markBlocked(must(ctx.documents.beginSave(a)), "conflict");
    const r = await beginSaveAs(ctx, a, "別名.md");
    if (!r.ok) throw new Error(r.reason);
    r.handle.abort("書き込めませんでした");
    const d = must(ctx.documents.get(a));
    expect(d.phase).toBe("conflict");
    expect(d.lastError).toBe("書き込めませんでした");
    expect(hasUnsavedChanges(d)).toBe(true);
    expect(r.handle.commit(fp("x")).ok).toBe(false); // 取りやめた後の確定は何もしない
    expect(d.path).toBe("a.md");
    expect(ctx.documents.beginSave(a)).not.toBeNull();
  });

  it("実行中の保存を待ってから受付票を取る", async () => {
    const { ctx, ids } = setup("a.md");
    const a = must(ids[0]);
    const ticket = must(ctx.documents.beginSave(a));
    let resolved = false;
    const p = beginSaveAs(ctx, a, "別名.md").then((r) => {
      resolved = true;
      return r;
    });
    await flush();
    expect(resolved).toBe(false);
    ctx.documents.finishSave(ticket, fp("s"));
    const r = await p;
    expect(r.ok && r.handle.ticket.id !== ticket.id).toBe(true);
  });

  it("始められない場合：保存先を別のタブで開いている・同じパス・読み取り専用・移動中の場所", async () => {
    const { ctx, ids } = setup("a.md", "b.md", "f/c.md");
    const [a, b] = ids.map((x) => must(x));
    expect(await beginSaveAs(ctx, a, "B.md")).toEqual({ ok: false, reason: "target-open", otherDocId: b });
    expect(await beginSaveAs(ctx, a, "A.md")).toEqual({ ok: false, reason: "same-path" });
    expect(await beginSaveAs(ctx, "none", "x.md")).toEqual({ ok: false, reason: "not-open" });
    const move = await beginMove(ctx, "f", "g");
    if (!move.ok) throw new Error(move.reason);
    expect(await beginSaveAs(ctx, a, "f/新.md")).toEqual({ ok: false, reason: "busy" });
    move.lock.release();
    ctx.documents.markReloaded(a, { path: "a.md", text: "", fingerprint: fp("x"), eol: { crlf: 0, lf: 1, loneCr: 0 }, bom: false, readOnly: "loneCr" });
    expect(await beginSaveAs(ctx, a, "x.md")).toEqual({ ok: false, reason: "read-only" });
  });
});

/** read_note の IPC の代わり。呼ばれたパスを記録し、応答はテストから返す。 */
function fakeRead() {
  const calls: { path: string; resolve: (r: NoteContent) => void; reject: (e: unknown) => void }[] = [];
  const read = (path: string) =>
    new Promise<NoteContent>((resolve, reject) => {
      calls.push({ path, resolve, reject });
    });
  const reply = (i: number, text = "本文") => {
    const c = must(calls[i]);
    c.resolve({ path: c.path, text, bom: false, eol: { crlf: 0, lf: 1, loneCr: 0 }, fingerprint: fp(c.path), readOnly: null });
  };
  return { calls, read, reply };
}

/** タブだけを開き（read_note を待っている状態）、loadTab を始める。 */
function openLoading(ctx: RelocateContext, path: string, read: (p: string) => Promise<NoteContent>) {
  const docId = must(ctx.tabs.open(path).docId);
  return { docId, loading: loadTab(ctx, docId, read) };
}

describe("loadTab と移動（読み込み中のタブ。E1）", () => {
  it("read_note の待機中にノート単体を移動し、遅れて届いた応答の後も DocId・パス・次の保存先が正しい", async () => {
    const { ctx } = setup();
    const r = fakeRead();
    const { docId, loading } = openLoading(ctx, "a.md", r.read);
    await flush();
    const move = await beginMove(ctx, "a.md", "b.md");
    if (!move.ok) throw new Error(move.reason);
    expect(move.lock.docIds).toEqual([docId]); // 読み込み中のタブも対象
    move.lock.commit();
    expect(ctx.tabs.get(docId)?.path).toBe("b.md");
    r.reply(0, "古いパスの応答"); // 遅れて届いた応答は採用しない
    await flush();
    expect(ctx.documents.get(docId)).toBeNull();
    expect(r.calls.map((c) => c.path)).toEqual(["a.md", "b.md"]); // 新しいパスで読み直す
    r.reply(1, "新しいパスの応答");
    expect(await loading).toEqual({ ok: true, path: "b.md" });
    expect(must(ctx.documents.get(docId)).path).toBe("b.md");
    expect(ctx.editor.getPath(docId)).toBe("b.md");
    expect(ctx.editor.getText(docId)).toBe("新しいパスの応答");
    const started: { path: string; ticket: SaveTicket }[] = [];
    await requestSave(ctx, docId, started);
    expect(started.map((x) => x.path)).toEqual(["b.md"]);
  });

  it("read_note の待機中に親フォルダを移動し、移動中に届いた応答は確定を待って新しいパスで読み直す", async () => {
    const { ctx } = setup();
    const r = fakeRead();
    const { docId, loading } = openLoading(ctx, "f/a.md", r.read);
    await flush();
    const move = await beginMove(ctx, "f", "g/f");
    if (!move.ok) throw new Error(move.reason);
    r.reply(0); // 移動中（rename_entry の待機中）に届いた
    await flush();
    expect(ctx.documents.get(docId)).toBeNull();
    expect(r.calls).toHaveLength(1); // 移動中は読み直さず待つ
    move.lock.commit();
    await flush();
    expect(r.calls.map((c) => c.path)).toEqual(["f/a.md", "g/f/a.md"]);
    r.reply(1);
    expect(await loading).toEqual({ ok: true, path: "g/f/a.md" });
    expect(ctx.tabs.get(docId)?.path).toBe("g/f/a.md");
    expect(must(ctx.documents.beginSave(docId)).docId).toBe(docId);
    expect(must(ctx.documents.get(docId)).path).toBe("g/f/a.md");
  });

  it("移動に失敗したら、元のパスで読み直して開く", async () => {
    const { ctx } = setup();
    const r = fakeRead();
    const { docId, loading } = openLoading(ctx, "a.md", r.read);
    const move = await beginMove(ctx, "a.md", "b.md");
    if (!move.ok) throw new Error(move.reason);
    r.reply(0);
    await flush();
    move.lock.release();
    await flush();
    r.reply(1);
    expect(await loading).toEqual({ ok: true, path: "a.md" });
    expect(must(ctx.documents.get(docId)).path).toBe("a.md");
  });

  it("タブを閉じた・Vault を切り替えた・読み込みに失敗した場合", async () => {
    const { ctx } = setup();
    const r = fakeRead();
    const closed = openLoading(ctx, "a.md", r.read);
    const failed = openLoading(ctx, "b.md", r.read);
    ctx.tabs.close(closed.docId);
    r.reply(0);
    expect(await closed.loading).toEqual({ ok: false, reason: "closed" });
    must(r.calls[1]).reject(new Error("読めません"));
    const f = await failed.loading;
    expect(f.ok === false && f.reason).toBe("read-failed");
    const old = openLoading(ctx, "c.md", r.read);
    resetWorkspace(ctx);
    const fresh = must(ctx.tabs.open("c.md").docId);
    r.reply(2);
    expect(await old.loading).toEqual({ ok: false, reason: "vault-changed" });
    expect(ctx.documents.get(fresh)).toBeNull(); // 旧 Vault の応答で新 Vault を変えない
    expect(ctx.documents.get(old.docId)).toBeNull();
  });
});

describe("移動先の予約", () => {
  it("開いているノートが 0 件のフォルダ移動でも、移動先の配下を予約し、commit で解く", async () => {
    const { ctx, ids } = setup("x.md");
    const x = must(ids[0]);
    const move = await beginMove(ctx, "f", "g");
    if (!move.ok) throw new Error(move.reason);
    expect(move.lock.docIds).toEqual([]);
    expect(ctx.tabs.reservationOf("g/b.md")).not.toBeNull();
    expect(ctx.tabs.open("g/b.md")).toEqual({ docId: null, created: false, blocked: "relocating" });
    expect(await beginSaveAs(ctx, x, "g/b.md")).toEqual({ ok: false, reason: "busy" });
    expect(await beginMove(ctx, "x.md", "g/x.md")).toEqual({ ok: false, reason: "busy" });
    expect(move.lock.commit()).toBe(true);
    expect(ctx.tabs.reservationOf("g/b.md")).toBeNull();
    expect(ctx.tabs.open("g/b.md").created).toBe(true);
  });

  it("release でも移動先の予約を解く。対象ノートの exact 予約は配下の予約より優先する", async () => {
    const { ctx, ids } = setup("f/a.md");
    const a = must(ids[0]);
    const move = await beginMove(ctx, "f", "g");
    if (!move.ok) throw new Error(move.reason);
    expect(ctx.tabs.open("g/a.md")).toEqual({ docId: a, created: false });
    expect(ctx.tabs.open("g/other.md").blocked).toBe("relocating");
    expect(move.lock.release()).toBe(true);
    expect(ctx.tabs.reservationsTouching("g")).toEqual([]);
    expect(ctx.tabs.reservationsTouching("f")).toEqual([]);
  });
});

describe("Vault の切り替え", () => {
  it("予約を消し、旧 Vault のハンドルの commit・release・abort は何も変えない", async () => {
    const { ctx, ids } = setup("f/a.md", "b.md");
    const b = must(ids[1]);
    const move = await beginMove(ctx, "f", "g");
    if (!move.ok) throw new Error(move.reason);
    const saveAs = await beginSaveAs(ctx, b, "別名.md");
    if (!saveAs.ok) throw new Error(saveAs.reason);
    resetWorkspace(ctx);
    expect(ctx.tabs.reservationOf("f/a.md")).toBeNull();
    expect(ctx.tabs.reservationOf("別名.md")).toBeNull();
    // 新しい Vault で、旧 Vault と同じパスのノートを開く
    const n1 = must(ctx.tabs.open("f/a.md").docId);
    const n2 = must(ctx.tabs.open("b.md").docId);
    for (const [id, path] of [
      [n1, "f/a.md"],
      [n2, "b.md"],
    ] as const) {
      ctx.documents.register(id, { path, text: "", fingerprint: fp("new-vault"), eol: { crlf: 0, lf: 1, loneCr: 0 }, bom: false, readOnly: null });
      ctx.editor.openDocument(id, { path, text: "", readOnly: false });
    }
    const third = await beginMove(ctx, "x.md", "y.md"); // 新しい予約（旧ハンドルに消されないこと）
    if (!third.ok) throw new Error(third.reason);
    expect(move.lock.commit()).toBe(false);
    expect(move.lock.release()).toBe(false);
    expect(saveAs.handle.commit(fp("x"))).toEqual({ ok: false, reason: "vault-changed", createdFile: "別名.md" });
    expect(saveAs.handle.abort("x")).toBe(false);
    expect(ctx.tabs.get(n1)?.path).toBe("f/a.md");
    expect(ctx.tabs.get(n2)?.path).toBe("b.md");
    expect(must(ctx.documents.get(n2)).fingerprint.sha256).toBe("new-vault");
    expect(ctx.documents.saveBlocker(n1)).toBeNull();
    expect(ctx.tabs.reservationOf("x.md")).not.toBeNull();
    expect(ctx.tabs.open("g/a.md").created).toBe(true);
  });

  it("保存を待っている beginMove・beginSaveAs は、Vault が切り替わったら vault-changed で終わる", async () => {
    const { ctx, ids } = setup("a.md", "b.md");
    const [a, b] = ids.map((x) => must(x));
    must(ctx.documents.beginSave(a));
    must(ctx.documents.beginSave(b));
    const move = beginMove(ctx, "a.md", "c.md");
    const saveAs = beginSaveAs(ctx, b, "d.md");
    await flush();
    resetWorkspace(ctx);
    expect(await move).toEqual({ ok: false, reason: "vault-changed" });
    expect(await saveAs).toEqual({ ok: false, reason: "vault-changed" });
    expect(ctx.tabs.open("c.md").created).toBe(true);
  });
});

describe("sharedRelocateContext", () => {
  it("アプリ全体で共有するストアとエディタを返す", () => {
    const ctx = sharedRelocateContext();
    expect(ctx.tabs).toBe(tabs);
    expect(ctx.documents).toBe(documents);
    expect(ctx.editor).toBe(getEditor());
  });
});
