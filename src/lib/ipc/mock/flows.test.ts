// 代表的な往復の流れをモックで通す（実装計画 T02 の完了条件）。
// 画面と同じく `ipc` ラッパーとイベントを通して呼ぶ。

import { beforeEach, describe, expect, it } from "vitest";
import { fingerprintAfterMove, ipc, isIpcError, onEvent, setIpcBackend } from "../ipc";
import type { EventName, EventPayloads, VaultChange } from "../ipc";
import { MockBackend, applyEdits } from "./mockBackend";
import type { MockOptions } from "./mockBackend";

const ROOT = "C:\\Vault";

function createMock(files: MockOptions["files"]): MockBackend {
  const mock = new MockBackend({ root: ROOT, files, autoIndex: false });
  setIpcBackend(mock);
  return mock;
}

/** イベントを記録する */
async function record<E extends EventName>(event: E): Promise<Array<EventPayloads[E]>> {
  const received: Array<EventPayloads[E]> = [];
  await onEvent(event, (p) => received.push(p));
  return received;
}

async function openReady(mock: MockBackend) {
  const result = await ipc.openVault(ROOT);
  mock.completeIndexing();
  return result;
}

describe("開く → 編集 → 保存 → 外部変更の通知 → 再読み込み", () => {
  let mock: MockBackend;
  beforeEach(() => {
    mock = createMock({ "仕事/会議.md": "# 会議\r\n本文\r\n", ".obsidian/app.json": "{}" });
  });

  it("一連の流れが通る", async () => {
    const indexReady = await record("index-ready");
    const changed = await record("vault-changed");

    // 開く：.obsidian は一覧に出ない。索引は後から届く
    const opened = await ipc.openVault(ROOT);
    expect(opened.vault).toEqual({ root: ROOT, name: "Vault", session: mock.session });
    expect(opened.vault.session).toBeGreaterThanOrEqual(1);
    expect(opened.entries).toEqual([
      // ファイルは日時つき、フォルダは null（IPC 契約 1.7）
      { path: "仕事", kind: "folder", modified: null, created: null },
      { path: "仕事/会議.md", kind: "note", modified: "2", created: "2" },
    ]);
    expect(opened.indexReady).toBe(false);
    mock.completeIndexing();
    expect(indexReady).toEqual([{ session: opened.vault.session, noteCount: 1 }]);

    // 読む：改行コードは原文のまま、指紋つき
    const note = await ipc.readNote("仕事/会議.md");
    expect(note.text).toBe("# 会議\r\n本文\r\n");
    expect(note.bom).toBe(false);
    expect(note.eol).toEqual({ crlf: 2, lf: 0, loneCr: 0 });
    expect(note.readOnly).toBeNull();

    // 編集して保存：自分の保存は vault-changed で通知されない
    const edited = note.text.replace("本文", "本文を編集");
    const saved = await ipc.saveNote({ path: note.path, text: edited, bom: note.bom, expected: note.fingerprint });
    expect(saved.status).toBe("saved");
    if (saved.status !== "saved") return;
    expect(saved.fingerprint).not.toEqual(note.fingerprint);
    expect(mock.fileText("仕事/会議.md")).toBe("# 会議\r\n本文を編集\r\n");
    expect(changed).toEqual([]);

    // 外部変更の通知
    mock.externalWrite("仕事/会議.md", "# 会議\r\n外部で書き換えた\r\n");
    expect(changed).toHaveLength(1);
    const change = changed[0].changes[0];
    expect(change).toMatchObject({ type: "modified", path: "仕事/会議.md", origin: "external" });
    if (change.type !== "modified") return;
    // 通知の指紋が手元の指紋と違う → 未保存の編集が無いので読み込み直す（設計書 8.4）
    expect(change.fingerprint).not.toEqual(saved.fingerprint);

    const reloaded = await ipc.readNote("仕事/会議.md");
    expect(reloaded.text).toBe("# 会議\r\n外部で書き換えた\r\n");
    expect(reloaded.fingerprint).toEqual(change.fingerprint);
  });
});

describe("競合（設計書 8.4）", () => {
  let mock: MockBackend;
  beforeEach(async () => {
    mock = createMock({ "a.md": "元の本文\n" });
    await openReady(mock);
  });

  it("外部で変更されていたら保存せずに競合を返し、上書きを選べば保存できる", async () => {
    const note = await ipc.readNote("a.md");
    mock.externalWrite("a.md", "外部の本文\n");

    const first = await ipc.saveNote({ path: "a.md", text: "自分の本文\n", bom: false, expected: note.fingerprint });
    expect(first.status).toBe("conflict");
    if (first.status !== "conflict") return;
    expect(mock.fileText("a.md")).toBe("外部の本文\n");

    // 両方を並べて表示するために外部の内容を読む
    const disk = await ipc.readNote("a.md");
    expect(disk.text).toBe("外部の本文\n");
    expect(disk.fingerprint).toEqual(first.disk);

    // 「自分の内容で上書き」：disk を expected にして保存し直す
    const second = await ipc.saveNote({ path: "a.md", text: "自分の本文\n", bom: false, expected: first.disk });
    expect(second.status).toBe("saved");
    expect(mock.fileText("a.md")).toBe("自分の本文\n");
  });

  it("「自分の内容を別名で保存」：expected を null にして新しいパスへ保存する", async () => {
    const note = await ipc.readNote("a.md");
    mock.externalWrite("a.md", "外部の本文\n");
    const result = await ipc.saveNote({ path: "a 2.md", text: "自分の本文\n", bom: note.bom, expected: null });
    expect(result.status).toBe("saved");
    expect(mock.fileText("a 2.md")).toBe("自分の本文\n");
    // 既にあるファイルへ expected: null で保存しようとすると競合（上書きしない）
    const again = await ipc.saveNote({ path: "a.md", text: "x", bom: false, expected: null });
    expect(again.status).toBe("conflict");
  });

  it("外部で削除されていたら missing を返し、作り直しを選べば元の場所に保存できる", async () => {
    const note = await ipc.readNote("a.md");
    const changed = await record("vault-changed");
    mock.externalRemove("a.md");
    expect(changed[0].changes).toEqual([{ type: "removed", path: "a.md", kind: "note", origin: "external" }]);

    const result = await ipc.saveNote({ path: "a.md", text: "自分の本文\n", bom: false, expected: note.fingerprint });
    expect(result).toEqual({ status: "missing" });
    const recreated = await ipc.saveNote({ path: "a.md", text: "自分の本文\n", bom: false, expected: null });
    expect(recreated.status).toBe("saved");
    expect(mock.fileText("a.md")).toBe("自分の本文\n");
  });

  it("置き換えの直前に書き換えられたら、外部の内容を競合ファイルに残して知らせる（設計書 8.3 の 4）", async () => {
    const note = await ipc.readNote("a.md");
    mock.injectSaveRace("a.md", "直前の外部の本文\n");
    const result = await ipc.saveNote({ path: "a.md", text: "自分の本文\n", bom: false, expected: note.fingerprint });
    expect(result.status).toBe("savedWithConflictCopy");
    if (result.status !== "savedWithConflictCopy") return;
    expect(result.conflictCopy).toMatch(/^a \(競合 .+\)\.md$/);
    expect(mock.fileText(result.conflictCopy)).toBe("直前の外部の本文\n");
    expect(mock.fileText("a.md")).toBe("自分の本文\n");
  });

  it("保存の失敗はエラーとして届き、元の内容は変わらない", async () => {
    const note = await ipc.readNote("a.md");
    mock.failNext("save_note", { kind: "saveFailed", path: "a.md", message: "ディスクがいっぱい" });
    await expect(
      ipc.saveNote({ path: "a.md", text: "x", bom: false, expected: note.fingerprint }),
    ).rejects.toSatisfy((e: unknown) => isIpcError(e, "saveFailed"));
    expect(mock.fileText("a.md")).toBe("元の本文\n");
    // 再試行すれば保存できる
    const retry = await ipc.saveNote({ path: "a.md", text: "x", bom: false, expected: note.fingerprint });
    expect(retry.status).toBe("saved");
  });
});

describe("名前変更 → リンク更新（設計書 11.4）", () => {
  let mock: MockBackend;
  beforeEach(async () => {
    mock = createMock({
      "b.md": "# B\n",
      "閉じたノート.md": "前 [[b]] と [[b#見出し|別名]]\r\n後 ![[b]]\r\n",
      "開いたノート.md": "[[b]] を参照\n",
      "sub/相対.md": "[相対](../b.md)\n",
    });
    await openReady(mock);
  });

  it("件数を確かめてから移動し、閉じたノートは Rust が、開いたノートは画面が書き換える", async () => {
    const changed = await record("vault-changed");

    // 1. 影響の件数
    const preview = await ipc.previewRename("b.md", "フォルダ/新しい名前.md");
    expect(preview.accurate).toBe(true);
    expect(preview.total).toBe(5);
    expect(preview.sources.map((s) => s.path).sort()).toEqual(
      ["sub/相対.md", "開いたノート.md", "閉じたノート.md"].sort(),
    );

    // 開いたノートには未保存の編集がある（索引ではなくこの本文が使われる）
    const unsavedText = "1 行目を追加\n[[b]] を参照\n";
    await ipc.createFolder("フォルダ");
    const result = await ipc.renameEntry({
      from: "b.md",
      to: "フォルダ/新しい名前.md",
      updateLinks: true,
      openNotes: [
        { path: "開いたノート.md", unsavedText },
        { path: "b.md", unsavedText: null },
      ],
    });

    // 3. 移動したノートのタブを付け替えるための情報
    expect(result.moved).toHaveLength(1);
    expect(result.moved[0]).toMatchObject({ from: "b.md", to: "フォルダ/新しい名前.md" });
    const moved = await ipc.readNote("フォルダ/新しい名前.md");
    expect(result.moved[0].after).toEqual(moved.fingerprint);

    // 4. 閉じたノートは Rust 側で書き換える（リンク部分だけ。改行コードは保つ）
    const report = result.linkUpdate;
    expect(report).not.toBeNull();
    if (report === null) return;
    expect(report.rewritten.sort()).toEqual(["sub/相対.md", "閉じたノート.md"]);
    expect(mock.fileText("閉じたノート.md")).toBe(
      "前 [[新しい名前]] と [[新しい名前#見出し|別名]]\r\n後 ![[新しい名前]]\r\n",
    );
    expect(mock.fileText("sub/相対.md")).toBe("[相対](../フォルダ/新しい名前.md)\n");

    // 開いたノートはディスクを書き換えず、画面が当てはめる編集を返す（行番号は渡した本文での位置）
    expect(mock.fileText("開いたノート.md")).toBe("[[b]] を参照\n");
    expect(report.openNoteEdits).toEqual([
      {
        path: "開いたノート.md",
        // 行ごとに 1 件。original はその行全体（契約 1.4）
        edits: [{ at: { line: 2, lineText: "[[b]] を参照" }, original: "[[b]] を参照", replacement: "[[新しい名前]] を参照" }],
      },
    ]);
    // 画面は行番号と元の文字列で位置を探し直して置き換える
    expect(applyEdits(unsavedText, report.openNoteEdits[0].edits)).toBe("1 行目を追加\n[[新しい名前]] を参照\n");
    expect(report.notUpdated).toEqual([]);

    // 通知：名前変更と、Rust が書き換えたノート（どれもアプリ自身の変更）
    const changes = changed.flatMap((p) => p.changes);
    expect(changes.every((c: VaultChange) => c.origin === "app")).toBe(true);
    expect(changes).toContainEqual({
      type: "renamed",
      from: "b.md",
      to: "フォルダ/新しい名前.md",
      kind: "note",
      origin: "app",
    });
    expect(changes.filter((c) => c.type === "modified").map((c) => c.path).sort()).toEqual([
      "sub/相対.md",
      "閉じたノート.md",
    ]);

    // バックリンクも新しいパスで引ける
    const backlinks = await ipc.getBacklinks("フォルダ/新しい名前.md");
    expect(backlinks.map((b) => b.path).sort()).toEqual(["sub/相対.md", "閉じたノート.md"]);
  });

  it("書き換えられなかったノートは一覧で返り、もう一度試せる", async () => {
    mock.failLinkUpdate("閉じたノート.md", { kind: "fingerprintMismatch" });
    const result = await ipc.renameEntry({ from: "b.md", to: "c.md", updateLinks: true, openNotes: [] });
    expect(result.linkUpdate?.notUpdated).toEqual([
      { path: "閉じたノート.md", reason: { kind: "fingerprintMismatch" } },
    ]);
    expect(mock.fileText("閉じたノート.md")).toContain("[[b]]");

    const retry = await ipc.updateLinks({ from: "b.md", to: "c.md", notes: ["閉じたノート.md"], openNotes: [] });
    expect(retry.rewritten).toEqual(["閉じたノート.md"]);
    expect(mock.fileText("閉じたノート.md")).toBe("前 [[c]] と [[c#見出し|別名]]\r\n後 ![[c]]\r\n");
  });

  it("リンクを書き換えない場合は linkUpdate が null で、リンクは残る", async () => {
    const result = await ipc.renameEntry({ from: "b.md", to: "c.md", updateLinks: false, openNotes: [] });
    expect(result.linkUpdate).toBeNull();
    expect(mock.fileText("閉じたノート.md")).toContain("[[b]]");
  });

  it("フォルダの移動では配下のノートすべての付け替え情報が返る", async () => {
    const result = await ipc.renameEntry({ from: "sub", to: "移動先", updateLinks: true, openNotes: [] });
    expect(result.moved.map((m) => [m.from, m.to])).toEqual([["sub/相対.md", "移動先/相対.md"]]);
    // 移動したノート自身の相対リンクは、場所が変わらないので書き換え不要
    expect(mock.fileText("移動先/相対.md")).toBe("[相対](../b.md)\n");
  });

  it("再走査中はリンクの書き換えを受け付けず、件数は不正確として返る（設計書 8.5）", async () => {
    const rescan = await record("vault-rescan");
    mock.startRescan();
    expect(rescan).toEqual([{ phase: "started", session: mock.session, reason: { kind: "overflow" } }]);

    expect((await ipc.previewRename("b.md", "c.md")).accurate).toBe(false);
    await expect(
      ipc.renameEntry({ from: "b.md", to: "c.md", updateLinks: true, openNotes: [] }),
    ).rejects.toSatisfy((e: unknown) => isIpcError(e, "rescanning"));
    expect(mock.exists("b.md")).toBe(true);

    mock.finishRescan();
    expect(rescan[1]).toMatchObject({ phase: "finished" });
    const result = await ipc.renameEntry({ from: "b.md", to: "c.md", updateLinks: true, openNotes: [] });
    expect(result.linkUpdate?.rewritten.length).toBeGreaterThan(0);
  });
});

describe("Vault を開いたときの通知と読み取り専用", () => {
  it("残った .tmp・.bak.tmp・前の版の .bak を一覧とは別に知らせる（設計書 8.3。O1）", async () => {
    const note229 = `${"a".repeat(226)}.md`;
    const bak229 = `.${note229}.0123456789abcdef.bak.tmp`;
    const bak230 = `.${"b".repeat(228)}~.0123456789abcdef.bak.tmp`;
    expect(bak229.length).toBe(255);
    expect(bak230.length).toBe(255);
    createMock({
      "a.md": "x",
      ".a.md.k3j9.tmp": "途中",
      "d/.b.md.zz.bak": "前",
      ".c.md.0123456789abcdef.bak.tmp": "前",
      // 乱数が生成側の形（16 桁の小文字の 16 進数）でない .bak.tmp は一時ファイル
      ".memo.md.autosave.bak.tmp": "別の用途",
      // 名前の長さの境界（Rust の temp_names と同じ形）：229 単位のノートは名前をそのまま含む。
      // 230 単位のノートは前の 228 単位に印 `~` を付けて切り詰めるので、元の名前を推定しない
      [bak229]: "229",
      [bak230]: "230",
    });
    const opened = await ipc.openVault(ROOT);
    expect(opened.entries.map((e) => e.path)).toEqual(["a.md", "d"]);
    const expected = [
      { path: ".a.md.k3j9.tmp", kind: "tmp", original: "a.md" },
      { path: ".c.md.0123456789abcdef.bak.tmp", kind: "bak", original: "c.md" },
      // 元の名前を推定できない（Rust と同じく null）
      { path: ".memo.md.autosave.bak.tmp", kind: "tmp", original: null },
      { path: "d/.b.md.zz.bak", kind: "bak", original: "d/b.md" },
      { path: bak229, kind: "bak", original: note229 },
      { path: bak230, kind: "bak", original: null },
    ].sort((x, y) => x.path.localeCompare(y.path));
    expect(opened.leftovers).toEqual(expected);
  });

  it("空白・~$ で始まる名前は作らない・その名前に変えない。添付は先頭を取り除いて保存する（設計書 6.4。O1）", async () => {
    createMock({ "a.md": "x", " 既存.md": "s" });
    await ipc.openVault(ROOT);
    for (const call of [() => ipc.createNote(" 新"), () => ipc.createNote("~$新"), () => ipc.createFolder(" f"), () => ipc.renameEntry({ from: "a.md", to: "~$a.md", updateLinks: false, openNotes: [] })]) {
      await expect(call()).rejects.toSatisfy((e: unknown) => isIpcError(e, "invalidPath") && e.detail.violation === "unsyncableName");
    }
    // 既にある名前のまま移す・普通の名前に変えるのはできる
    await ipc.createFolder("d");
    await expect(ipc.renameEntry({ from: " 既存.md", to: "d/ 既存.md", updateLinks: false, openNotes: [] })).resolves.toBeTruthy();
    await expect(ipc.renameEntry({ from: "d/ 既存.md", to: "d/既存.md", updateLinks: false, openNotes: [] })).resolves.toBeTruthy();
    expect(await ipc.saveAttachment(" ~$図.png", new Uint8Array([1]))).toBe("attachments/図.png");
  });

  it("OneDrive・SharePoint で使えない名前・正規化した後の名前も拒む。添付フォルダは何も作る前に調べる", async () => {
    const mock = createMock({ "a.md": "x", "既存/~$古い/p.png": { bytes: new Uint8Array([1]) } });
    await ipc.openVault(ROOT);
    // 拒むときの path は受け取った引数のまま（拡張子を補う前・先頭を取り除く前。Rust と同じ）
    for (const [call, path] of [
      [() => ipc.createFolder("desktop.ini"), "desktop.ini"],
      [() => ipc.createNote("a_VTI_b"), "a_VTI_b"],
      [() => ipc.createFolder(".lock"), ".lock"],
      [() => ipc.renameEntry({ from: "a.md", to: "draft_vti_.md", updateLinks: false, openNotes: [] }), "draft_vti_.md"],
      [() => ipc.saveAttachment("desktop.ini", new Uint8Array([1])), "desktop.ini"],
      [() => ipc.saveAttachment(" ~$desktop.ini", new Uint8Array([1])), " ~$desktop.ini"],
    ] as const) {
      await expect(call()).rejects.toSatisfy(
        (e: unknown) => isIpcError(e, "invalidPath") && e.detail.violation === "unsyncableName" && e.detail.path === path,
      );
    }
    for (const folder of ["新規/~$添付", "~$添付/画像", "新規/desktop.ini"]) {
      await ipc.setSettings({ ...(await ipc.getSettings()).settings, attachmentFolder: folder });
      await expect(ipc.saveAttachment("x.png", new Uint8Array([1]))).rejects.toSatisfy((e: unknown) => isIpcError(e, "invalidSettings"));
      expect(mock.exists("新規")).toBe(false);
      expect(mock.exists("~$添付")).toBe(false);
    }
    // 既にある名前のフォルダは使える
    await ipc.setSettings({ ...(await ipc.getSettings()).settings, attachmentFolder: "既存/~$古い" });
    expect(await ipc.saveAttachment("y.png", new Uint8Array([1]))).toBe("既存/~$古い/y.png");
  });

  it("UTF-8 として不正なノートと単独 CR を含むノートは読み取り専用の理由つきで返る", async () => {
    const mock = createMock({
      "bad.md": { text: "\ufffd", invalidUtf8: true },
      "cr.md": "a\rb\r\n",
      "bom.md": { text: "x\n", bom: true },
    });
    await openReady(mock);
    expect((await ipc.readNote("bad.md")).readOnly).toBe("invalidUtf8");
    const cr = await ipc.readNote("cr.md");
    expect(cr.readOnly).toBe("loneCr");
    expect(cr.eol).toEqual({ crlf: 1, lf: 0, loneCr: 1 });
    const bom = await ipc.readNote("bom.md");
    expect(bom).toMatchObject({ text: "x\n", bom: true, readOnly: null });
  });

  it("Vault の外と .obsidian へのアクセスを拒否する（設計書 6.2）", async () => {
    const mock = createMock({ "a.md": "x", ".obsidian/app.json": "{}" });
    await openReady(mock);
    await expect(ipc.readNote("../outside.md")).rejects.toSatisfy(
      (e: unknown) => isIpcError(e, "invalidPath") && e.detail.violation === "outsideVault",
    );
    await expect(ipc.readNote(".obsidian/app.json")).rejects.toSatisfy(
      (e: unknown) => isIpcError(e, "invalidPath") && e.detail.violation === "obsidianFolder",
    );
    await expect(ipc.trashEntry("")).rejects.toSatisfy(
      (e: unknown) => isIpcError(e, "invalidPath") && e.detail.violation === "vaultRoot",
    );
  });
});

describe("索引を使うコマンド", () => {
  let mock: MockBackend;
  beforeEach(async () => {
    mock = createMock({
      "a.md": "全角ＡＢＣの行\n二行目 #仕事/会議\n",
      "dir/b.md": "abc と xyz\n#仕事\n[[a]]\n",
      "dir/a.md": "同名のノート\n",
    });
    await ipc.openVault(ROOT);
  });

  it("索引の作成中は IndexNotReady、完成後は答える", async () => {
    await expect(ipc.search({ query: "abc", unsaved: [], maxNotes: null })).rejects.toSatisfy((e: unknown) =>
      isIpcError(e, "indexNotReady"),
    );
    mock.completeIndexing();
    const result = await ipc.search({ query: "abc", unsaved: [], maxNotes: null });
    expect(result.notes.map((n) => n.path)).toEqual(["a.md", "dir/b.md"]);
  });

  it("検索結果は行番号と原文の一致文字列で返る（全角・半角を区別しない）", async () => {
    mock.completeIndexing();
    const result = await ipc.search({ query: "abc", unsaved: [], maxNotes: null });
    expect(result.notes[0].matches).toEqual([
      { at: { line: 1, lineText: "全角ＡＢＣの行" }, matched: ["ＡＢＣ"], before: null, after: "二行目 #仕事/会議" },
    ]);
  });

  it("未保存の本文を渡すと、そのノートは渡した本文で検索する", async () => {
    mock.completeIndexing();
    const result = await ipc.search({
      query: "abc xyz",
      unsaved: [{ path: "a.md", text: "ABC と XYZ を追加\n" }],
      maxNotes: null,
    });
    expect(result.notes.map((n) => n.path)).toEqual(["a.md", "dir/b.md"]);
    expect(result.notes[0].matches[0].matched).toEqual(["ABC", "XYZ"]);
  });

  it("タグは親を含めて、持つノートの数で数える（設計書 11.6）", async () => {
    mock.completeIndexing();
    const tags = await ipc.getTags();
    expect(tags).toEqual([
      { tag: "仕事", count: 2, notes: ["a.md", "dir/b.md"] },
      { tag: "仕事/会議", count: 1, notes: ["a.md"] },
    ]);
  });

  it("同名のノートは候補が複数、無ければ作成先が返る（設計書 11.3）", async () => {
    mock.completeIndexing();
    const both = await ipc.resolveLink("a#見出し", "wiki", "dir/b.md");
    expect(both).toEqual({ candidates: ["a.md", "dir/a.md"], heading: "見出し", createPath: null });
    const none = await ipc.resolveLink("新しいノート", "wiki", "dir/b.md");
    expect(none).toEqual({ candidates: [], heading: null, createPath: "新しいノート.md" });
    // パス（/）を含まない Markdown リンクも、Wiki リンクと同じく Vault 全体からファイル名で探す（手順 4）
    const byName = await ipc.resolveLink("a.md", "markdown", "dir/b.md");
    expect(byName).toEqual({ candidates: ["a.md", "dir/a.md"], heading: null, createPath: null });
    const mdNone = await ipc.resolveLink("新規.md", "markdown", "dir/b.md");
    expect(mdNone).toEqual({ candidates: [], heading: null, createPath: "新規.md" });
    // パス付きの Markdown リンクはリンク元のフォルダからの相対
    const relative = await ipc.resolveLink("./a.md", "markdown", "dir/b.md");
    expect(relative.candidates).toEqual(["dir/a.md"]);
    const parent = await ipc.resolveLink("../a.md", "markdown", "dir/b.md");
    expect(parent.candidates).toEqual(["a.md"]);
    const relNone = await ipc.resolveLink("sub/無い.md", "markdown", "dir/b.md");
    expect(relNone).toEqual({ candidates: [], heading: null, createPath: "dir/sub/無い.md" });
    // パス付きの Wiki リンクは Vault の最上位から
    const wikiPath = await ipc.resolveLink("dir/a", "wiki", "a.md");
    expect(wikiPath.candidates).toEqual(["dir/a.md"]);
    const names = await ipc.listNoteNames();
    expect(names).toContainEqual({ name: "b", path: "dir/b.md" });
  });
});

describe("ファイル操作・添付・外部 URL", () => {
  let mock: MockBackend;
  beforeEach(async () => {
    mock = createMock({ "a.md": "x", "f/b.md": "y", "f/c.md": "z", "doc.exe": "", "doc.pdf": "" });
    await openReady(mock);
  });

  it("作成：既にあれば AlreadyExists。拡張子が無ければ .md を付ける", async () => {
    expect(await ipc.createNote("新規")).toBe("新規.md");
    await expect(ipc.createNote("a.md")).rejects.toSatisfy((e: unknown) => isIpcError(e, "alreadyExists"));
  });

  it("ごみ箱：結果の種類ごとに一覧と通知が変わる（S1）", async () => {
    const changed = await record("vault-changed");
    expect(await ipc.trashEntry("a.md")).toEqual({ status: "trashed" });
    expect(changed[0].changes).toEqual([{ type: "removed", path: "a.md", kind: "note", origin: "app" }]);

    mock.setTrashOutcome("f", { status: "partial", remaining: ["f/c.md"] });
    expect(await ipc.trashEntry("f")).toEqual({ status: "partial", remaining: ["f/c.md"] });
    expect(mock.exists("f/b.md")).toBe(false);
    expect(mock.exists("f/c.md")).toBe(true);

    mock.setTrashOutcome("f/c.md", { status: "notTrashed", reason: { kind: "notRecyclable" } });
    expect(await ipc.trashEntry("f/c.md")).toMatchObject({ status: "notTrashed" });
    expect(mock.exists("f/c.md")).toBe(true);

    // クラウドにだけあるファイル（IPC 契約 1.6。O1）：何も消さず、どのファイルかを返す
    mock.setTrashOutcome("f/c.md", { status: "notTrashed", reason: { kind: "cloudOnly", items: ["f/c.md"] } });
    expect(await ipc.trashEntry("f/c.md")).toEqual({ status: "notTrashed", reason: { kind: "cloudOnly", items: ["f/c.md"] } });
    expect(mock.exists("f/c.md")).toBe(true);
  });

  it("添付：同名があれば連番で保存する", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(await ipc.saveAttachment("Pasted image 1.png", bytes)).toBe("attachments/Pasted image 1.png");
    expect(await ipc.saveAttachment("Pasted image 1.png", bytes)).toBe("attachments/Pasted image 1 1.png");
  });

  it("添付を開く：許可リストに無い拡張子は開かない", async () => {
    expect(await ipc.openAttachment("doc.pdf")).toEqual({ status: "opened" });
    expect(await ipc.openAttachment("doc.exe")).toEqual({ status: "unsupportedType", extension: "exe" });
    expect(mock.openedAttachments).toEqual(["doc.pdf"]);
  });

  it("外部 URL は http・https だけを開く", async () => {
    await ipc.openExternal("https://example.com/");
    await expect(ipc.openExternal("javascript:alert(1)")).rejects.toSatisfy((e: unknown) =>
      isIpcError(e, "forbiddenUrl"),
    );
    await expect(ipc.openExternal("file:///C:/Windows")).rejects.toSatisfy((e: unknown) =>
      isIpcError(e, "forbiddenUrl"),
    );
    expect(mock.openedUrls).toEqual(["https://example.com/"]);
  });

  it("設定：添付フォルダがパス検証を通らなければ InvalidSettings", async () => {
    const { settings } = await ipc.getSettings();
    await expect(ipc.setSettings({ ...settings, attachmentFolder: "../外" })).rejects.toSatisfy((e: unknown) =>
      isIpcError(e, "invalidSettings"),
    );
    const saved = await ipc.setSettings({ ...settings, attachmentFolder: "添付" });
    expect(saved.attachmentFolder).toBe("添付");
  });
});

describe("移動後の保存の基準（指紋の付け替え）", () => {
  let mock: MockBackend;
  beforeEach(async () => {
    mock = createMock({ "a.md": "元の本文\n", "f/n.md": "フォルダの中\n" });
    await openReady(mock);
  });

  it("外部で変更された後の未保存タブを移動しても、次の保存は競合になる（外部の内容を失わない）", async () => {
    const note = await ipc.readNote("a.md");
    mock.externalWrite("a.md", "外部の本文\n");

    const result = await ipc.renameEntry({
      from: "a.md",
      to: "b.md",
      updateLinks: false,
      openNotes: [{ path: "a.md", unsavedText: "自分の編集\n" }],
    });
    const moved = result.moved[0];
    expect(moved.before).not.toEqual(note.fingerprint);
    const base = fingerprintAfterMove(note.fingerprint, moved);
    expect(base).toEqual(note.fingerprint);

    const saved = await ipc.saveNote({ path: "b.md", text: "自分の編集\n", bom: false, expected: base });
    expect(saved.status).toBe("conflict");
    expect(mock.fileText("b.md")).toBe("外部の本文\n");
  });

  it("移動後の指紋を無条件に使うと外部の内容を上書きしてしまう（使ってはいけない理由）", async () => {
    await ipc.readNote("a.md");
    mock.externalWrite("a.md", "外部の本文\n");
    const result = await ipc.renameEntry({ from: "a.md", to: "b.md", updateLinks: false, openNotes: [] });
    const wrong = await ipc.saveNote({ path: "b.md", text: "自分\n", bom: false, expected: result.moved[0].after });
    expect(wrong.status).toBe("saved");
  });

  it("競合中のタブも、移動の後も競合のまま", async () => {
    const note = await ipc.readNote("a.md");
    mock.externalWrite("a.md", "外部の本文\n");
    const first = await ipc.saveNote({ path: "a.md", text: "自分\n", bom: false, expected: note.fingerprint });
    expect(first.status).toBe("conflict");

    const result = await ipc.renameEntry({ from: "a.md", to: "c.md", updateLinks: false, openNotes: [] });
    const base = fingerprintAfterMove(note.fingerprint, result.moved[0]);
    const second = await ipc.saveNote({ path: "c.md", text: "自分\n", bom: false, expected: base });
    expect(second.status).toBe("conflict");
    expect(mock.fileText("c.md")).toBe("外部の本文\n");
  });

  it("外部で変更されたノートの親フォルダを移動しても、次の保存は競合になる", async () => {
    const note = await ipc.readNote("f/n.md");
    mock.externalWrite("f/n.md", "外部の本文\n");
    const result = await ipc.renameEntry({ from: "f", to: "g", updateLinks: false, openNotes: [] });
    const moved = result.moved.find((m) => m.from === "f/n.md");
    expect(moved?.to).toBe("g/n.md");
    if (moved === undefined) return;
    const base = fingerprintAfterMove(note.fingerprint, moved);
    const saved = await ipc.saveNote({ path: "g/n.md", text: "自分\n", bom: false, expected: base });
    expect(saved.status).toBe("conflict");
    expect(mock.fileText("g/n.md")).toBe("外部の本文\n");
  });

  it("外部の変更が無ければ移動後の指紋に付け替え、移動で指紋が変わっても保存できる", async () => {
    const note = await ipc.readNote("f/n.md");
    const result = await ipc.renameEntry({ from: "f", to: "g", updateLinks: false, openNotes: [] });
    const moved = result.moved[0];
    expect(moved.before).toEqual(note.fingerprint);
    expect(moved.after).not.toEqual(moved.before); // モックは移動で更新日時が変わる
    const base = fingerprintAfterMove(note.fingerprint, moved);
    expect(base).toEqual(moved.after);
    const saved = await ipc.saveNote({ path: "g/n.md", text: "自分\n", bom: false, expected: base });
    expect(saved.status).toBe("saved");
  });
});

describe("BOM の扱い（判定は読み込み時の 1 回だけ）", () => {
  const BOM = "\ufeff";
  it.each([
    ["BOM なし", "abc\r\n", "abc\r\n", false],
    ["BOM あり", `${BOM}abc\n`, "abc\n", true],
    ["BOM の後に本文の U+FEFF", `${BOM}${BOM}abc\n`, `${BOM}abc\n`, true],
    ["BOM なしで、本文の途中に U+FEFF", `a${BOM}\n`, `a${BOM}\n`, false],
  ])("%s：text と bom に分け、そのまま返せば元の内容に戻る", async (_name, raw, text, bom) => {
    const mock = createMock({ "n.md": { raw } });
    await openReady(mock);
    const note = await ipc.readNote("n.md");
    expect(note.text).toBe(text);
    expect(note.bom).toBe(bom);
    // 画面は note.text を判定し直さない（S3 の createOriginal(note.text, note.bom)）。そのまま保存すれば元に戻る
    const saved = await ipc.saveNote({ path: "n.md", text: note.text, bom: note.bom, expected: note.fingerprint });
    expect(saved.status).toBe("saved");
    expect(mock.rawFile("n.md")).toBe(raw);
  });
});

describe("Markdown リンクのデコード（見出しを分けてからパスをデコードする）", () => {
  let mock: MockBackend;
  beforeEach(async () => {
    mock = createMock({
      "dir/a#b %c 日本 語.md": "# 見出し\n",
      "dir/src.md": [
        "[1](a%23b%20%25c%20日本%20語.md)",
        "[2](./a%23b%20%25c%20%E6%97%A5%E6%9C%AC%20語.md#見出し)",
        "[3](../dir/a%23b%20%25c%20日本%20語.md#%E8%A6%8B%E5%87%BA%E3%81%97)",
        "",
      ].join("\n"),
    });
    await openReady(mock);
  });

  it("#・%・日本語・空白を含むファイル名と見出しを解決できる", async () => {
    const r1 = await ipc.resolveLink("a%23b%20%25c%20日本%20語.md", "markdown", "dir/src.md");
    expect(r1).toEqual({ candidates: ["dir/a#b %c 日本 語.md"], heading: null, createPath: null });
    const r2 = await ipc.resolveLink("./a%23b%20%25c%20%E6%97%A5%E6%9C%AC%20語.md#見出し", "markdown", "dir/src.md");
    expect(r2).toEqual({ candidates: ["dir/a#b %c 日本 語.md"], heading: "見出し", createPath: null });
    const r3 = await ipc.resolveLink(
      "../dir/a%23b%20%25c%20日本%20語.md#%E8%A6%8B%E5%87%BA%E3%81%97",
      "markdown",
      "dir/src.md",
    );
    expect(r3).toEqual({ candidates: ["dir/a#b %c 日本 語.md"], heading: "見出し", createPath: null });
    // 未エンコードの # は見出しの区切り
    const r4 = await ipc.resolveLink("a#b.md", "markdown", "dir/src.md");
    expect(r4).toEqual({ candidates: [], heading: "b.md", createPath: "a.md" });
  });

  it("バックリンクで 3 つとも数え、名前変更でエンコードして書き換える", async () => {
    const back = await ipc.getBacklinks("dir/a#b %c 日本 語.md");
    expect(back.map((b) => [b.path, b.links.map((l) => l.line)])).toEqual([["dir/src.md", [1, 2, 3]]]);
    await ipc.renameEntry({ from: "dir/a#b %c 日本 語.md", to: "dir/新 #2.md", updateLinks: true, openNotes: [] });
    expect(mock.fileText("dir/src.md")).toBe(
      [
        "[1](新%20%232.md)",
        "[2](./新%20%232.md#見出し)",
        "[3](./新%20%232.md#%E8%A6%8B%E5%87%BA%E3%81%97)",
        "",
      ].join("\n"),
    );
    const again = await ipc.getBacklinks("dir/新 #2.md");
    expect(again[0].links).toHaveLength(3);
  });
});

describe("リンク先のパスの検証（デコードで生じた区切り・Vault の外・.obsidian・禁止文字）", () => {
  let mock: MockBackend;
  const none = { candidates: [], heading: null, createPath: null };
  beforeEach(async () => {
    mock = createMock({
      "src.md": "",
      "dir/src.md": "",
      "sub/target.md": "",
      "dir/sub/target.md": "",
      ".obsidian/secret.md": "",
    });
    await openReady(mock);
  });

  it("エンコードされた区切り（%2F・%5C）を含む Markdown リンクは解決しない", async () => {
    expect(await ipc.resolveLink("..%2Foutside.md", "markdown", "src.md")).toEqual(none);
    expect(await ipc.resolveLink("./%2Eobsidian%2Fsecret.md", "markdown", "src.md")).toEqual(none);
    // 存在するノートでも見つけない（パスとして扱わない）
    expect(await ipc.resolveLink("sub%2Ftarget.md", "markdown", "src.md")).toEqual(none);
    expect(await ipc.resolveLink("sub%2ftarget.md", "markdown", "src.md")).toEqual(none);
    expect(await ipc.resolveLink("sub%5Ctarget.md", "markdown", "src.md")).toEqual(none);
    expect(await ipc.resolveLink("./sub%5ctarget.md#見出し", "markdown", "src.md")).toEqual({ ...none, heading: "見出し" });
  });

  it("デコードした結果の .. で Vault の外に出るものは解決しない", async () => {
    expect(await ipc.resolveLink("%2E%2E/outside.md", "markdown", "src.md")).toEqual(none);
    expect(await ipc.resolveLink("../../outside.md", "markdown", "dir/src.md")).toEqual(none);
    expect(await ipc.resolveLink("%2E%2E", "markdown", "src.md")).toEqual(none);
    // Vault の中に留まる .. は解決する
    expect((await ipc.resolveLink("%2E%2E/sub/target.md", "markdown", "dir/src.md")).candidates).toEqual(["sub/target.md"]);
    // Wiki リンクの .. も検証で拒否する
    expect(await ipc.resolveLink("../outside", "wiki", "dir/src.md")).toEqual(none);
  });

  it("デコードした結果が .obsidian を指すものは解決しない", async () => {
    expect(await ipc.resolveLink("./%2Eobsidian/secret.md", "markdown", "src.md")).toEqual(none);
    expect(await ipc.resolveLink("../.obsidian/secret.md", "markdown", "dir/src.md")).toEqual(none);
    expect(await ipc.resolveLink(".obsidian/secret", "wiki", "src.md")).toEqual(none);
  });

  it("デコードした結果に禁止文字があるものは解決しない", async () => {
    for (const target of ["a%3Cb.md", "a%3Fb.md", "./a%22b.md", "a%7Cb.md", "con.md", "a%00b.md", "aux"]) {
      expect(await ipc.resolveLink(target, "markdown", "src.md"), target).toEqual(none);
    }
    expect(await ipc.resolveLink("a\\b", "wiki", "src.md")).toEqual(none);
    expect(await ipc.resolveLink("a?b", "wiki", "src.md")).toEqual(none);
  });

  it("区切りでない文字のエンコードは 1 回だけデコードする（%2523 は %23 のまま）", async () => {
    expect(await ipc.resolveLink("x%2523.md", "markdown", "src.md")).toEqual({ ...none, createPath: "x%23.md" });
    expect((await ipc.resolveLink("./sub/target%2Emd", "markdown", "src.md")).candidates).toEqual(["sub/target.md"]);
  });
});
