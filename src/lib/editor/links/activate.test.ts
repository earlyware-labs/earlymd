// リンクのクリックの処理（E7）のテスト。設計書 9.4・10 章・11.3 の各場合を、IPC のモック（MockBackend）・
// エディタのスタブ・E1 の openNote で確かめる。
import { describe, expect, it } from "vitest";
import { IpcCallError } from "../../ipc/backend";
import type { CommandName, VaultPath } from "../../ipc/generated/contract";
import { MockBackend } from "../../ipc/mock/mockBackend";
import { openNote } from "../../shell/openNote";
import type { ShellContext } from "../../shell/context";
import { describeError } from "../../shell/labels";
import { DocumentsStore } from "../../stores/documents.svelte";
import { TabsStore } from "../../stores/tabs.svelte";
import type { EditorLink } from "../api";
import { StubEditorController } from "../stub";
import { activateLink, findHeading, type LinkActionDeps } from "./activate";

const FILES: Record<string, string | null> = {
  "a.md": "# A\n\n[[b]]\n",
  "b.md": "# B\n\n## 背景\n本文\n\n## まとめ\n終わり\n",
  "仕事/会議 メモ.md": "# 会議\n\n## 議題 1\n",
  "仕事/元.md": "元\n",
  "日記/メモ.md": "日記のメモ\n",
  "仕事/メモ.md": "仕事のメモ\n",
  "資料/報告.pdf": null,
  "資料/実行.exe": null,
};

interface Fixture {
  readonly mock: MockBackend;
  readonly editor: StubEditorController;
  readonly ctx: ShellContext;
  deps: LinkActionDeps;
  readonly notes: { level: string; message: string }[];
  readonly confirms: { title: string; details?: readonly string[] }[];
  readonly picks: { link: string; candidates: readonly VaultPath[] }[];
  /** 確認への答え（既定は続ける） */
  confirmAnswer: boolean;
  /** 候補の選び方（既定は 2 番目） */
  pick: (candidates: readonly VaultPath[]) => VaultPath | null;
  /** Vault を切り替えたことにする（null は切り替え中） */
  switchVault: (token: number | null) => void;
}

async function fixture(): Promise<Fixture> {
  const files: Record<string, string | { bytes: Uint8Array } | null> = {};
  for (const [k, v] of Object.entries(FILES)) {
    files[k] = k.endsWith(".pdf") || k.endsWith(".exe") ? { bytes: new Uint8Array([1, 2]) } : v;
  }
  const mock = new MockBackend({ root: "C:\\v", files, autoIndex: false });
  await mock.invoke("open_vault", { path: "C:\\v" });
  mock.completeIndexing();
  const editor = new StubEditorController();
  const notes: { level: string; message: string }[] = [];
  const ctx: ShellContext = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor,
    readNote: (path) => mock.invoke("read_note", { path }),
    notify: (level, message) => notes.push({ level, message }),
  };
  // ipc.ts と同じく、失敗は IpcCallError にして投げる
  const call = async <T>(command: CommandName, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw new IpcCallError(command, e as never);
    }
  };
  let vaultToken: number | null = 1;
  const vaultListeners = new Set<() => void>();
  const f: Fixture = {
    mock,
    editor,
    ctx,
    notes,
    confirms: [],
    picks: [],
    confirmAnswer: true,
    pick: (c) => c[1] ?? null,
    switchVault: (token) => {
      vaultToken = token;
      for (const l of [...vaultListeners]) l();
    },
    deps: undefined as unknown as LinkActionDeps,
  };
  f.deps = {
    ipc: {
      resolveLink: (target, kind, source) =>
        call("resolve_link", () => mock.invoke("resolve_link", { target, kind, source })),
      createNote: (path) => call("create_note", () => mock.invoke("create_note", { path })),
      openExternal: (url) => call("open_external", () => mock.invoke("open_external", { url })),
      openAttachment: (path) => call("open_attachment", () => mock.invoke("open_attachment", { path })),
      revealInExplorer: (path) => call("reveal_in_explorer", () => mock.invoke("reveal_in_explorer", { path })),
    },
    pathOf: (docId) => ctx.tabs.get(docId)?.path ?? null,
    openNote: (path) => openNote(path, undefined, ctx),
    getOutline: (docId) => editor.getOutline(docId),
    reveal: (docId, target) => editor.reveal(docId, target),
    notify: (level, message) => notes.push({ level, message }),
    confirm: (request) => {
      f.confirms.push(request);
      return Promise.resolve(f.confirmAnswer);
    },
    pickCandidate: (request) => {
      f.picks.push(request);
      return Promise.resolve(f.pick(request.candidates));
    },
    vault: {
      token: () => vaultToken,
      onChange: (listener) => {
        vaultListeners.add(listener);
        return () => vaultListeners.delete(listener);
      },
    },
    describeError,
  };
  return f;
}

/** リンク元のノートを開いて、その DocId を返す。 */
async function openSource(f: Fixture, path: VaultPath): Promise<string> {
  const r = await openNote(path, undefined, f.ctx);
  if (!r.ok) throw new Error(`開けません：${path}`);
  return r.docId;
}

function wiki(target: string, heading: string | null = null): EditorLink {
  return { kind: "wiki", target, heading, from: 0, to: 1 };
}

function md(target: string, heading: string | null = null): EditorLink {
  return { kind: "markdown", target, heading, from: 0, to: 1 };
}

function ext(target: string): EditorLink {
  return { kind: "external", target, heading: null, from: 0, to: 1 };
}

function commands(f: Fixture, name: CommandName): unknown[] {
  return f.mock.calls.filter((c) => c.command === name).map((c) => c.args);
}

function frontPath(f: Fixture): string | null {
  return f.ctx.tabs.activeTab?.path ?? null;
}

describe("Wiki リンク（L-01・L-07）", () => {
  it("1 件に解決したら、そのノートを開く", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("b"));
    expect(r).toEqual({ type: "opened", path: "b.md", heading: "none" });
    expect(frontPath(f)).toBe("b.md");
  });

  it("前後の空白を除いてから resolve_link に渡す（B2 の申し送り、IPC 契約 1.2）", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    await activateLink(f.deps, src, wiki("  b  ", " 背景 "));
    expect(commands(f, "resolve_link")).toEqual([{ target: "b#背景", kind: "wiki", source: "a.md" }]);
    expect(frontPath(f)).toBe("b.md");
  });

  it("パス付きの Wiki リンクは Vault の最上位から探す", async () => {
    const f = await fixture();
    const src = await openSource(f, "仕事/元.md");
    const r = await activateLink(f.deps, src, wiki("仕事/会議 メモ"));
    expect(r).toEqual({ type: "opened", path: "仕事/会議 メモ.md", heading: "none" });
  });
});

describe("見出しへの移動（L-02）", () => {
  it("見出し付きのリンクは、開いた後に該当の見出しの行へ移動する", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("b", "まとめ"));
    expect(r).toEqual({ type: "opened", path: "b.md", heading: "moved" });
    const b = f.ctx.tabs.findByPath("b.md")?.docId;
    expect(f.editor.revealLog.at(-1)).toEqual({ docId: b, target: { line: 6 } });
  });

  it("見出しは大文字・小文字と空白の並びの違いを無視して探す", () => {
    const outline = [
      { level: 1, text: "Intro  Part", line: 1, from: 0 },
      { level: 2, text: "intro part", line: 3, from: 10 },
    ];
    expect(findHeading(outline, "intro part")?.line).toBe(3);
    expect(findHeading(outline, "INTRO PART")?.line).toBe(1);
    expect(findHeading(outline, "無い")).toBeNull();
  });

  it("見出しだけのリンク（[[#見出し]]）は同じノートの中で移動する", async () => {
    const f = await fixture();
    const src = await openSource(f, "b.md");
    const r = await activateLink(f.deps, src, wiki("", "背景"));
    expect(r).toEqual({ type: "opened", path: "b.md", heading: "moved" });
    expect(f.ctx.tabs.tabs).toHaveLength(1);
    expect(f.editor.revealLog.at(-1)).toEqual({ docId: src, target: { line: 3 } });
  });

  it("見出しが見つからなければ、ノートは開いて知らせる", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("b", "無い見出し"));
    expect(r).toEqual({ type: "opened", path: "b.md", heading: "notFound" });
    expect(frontPath(f)).toBe("b.md");
    expect(f.notes.at(-1)?.message).toContain("見出しが見つかりません");
  });
});

describe("Markdown リンク（L-06・L-07）", () => {
  it("リンク元のフォルダからの相対パスで探す。%XX は Rust が復号する（E7 は二重に復号しない）", async () => {
    const f = await fixture();
    const src = await openSource(f, "仕事/元.md");
    const r = await activateLink(f.deps, src, md("./%E4%BC%9A%E8%AD%B0%20%E3%83%A1%E3%83%A2.md", "%E8%AD%B0%E9%A1%8C%201"));
    expect(r).toEqual({ type: "opened", path: "仕事/会議 メモ.md", heading: "moved" });
    expect(commands(f, "resolve_link")).toEqual([
      {
        target: "./%E4%BC%9A%E8%AD%B0%20%E3%83%A1%E3%83%A2.md#%E8%AD%B0%E9%A1%8C%201",
        kind: "markdown",
        source: "仕事/元.md",
      },
    ]);
    const doc = f.ctx.tabs.findByPath("仕事/会議 メモ.md")?.docId;
    expect(f.editor.revealLog.at(-1)).toEqual({ docId: doc, target: { line: 3 } });
  });

  it("../ でリンク元のフォルダの外（Vault の中）を指せる", async () => {
    const f = await fixture();
    const src = await openSource(f, "仕事/元.md");
    const r = await activateLink(f.deps, src, md("../b.md"));
    expect(r).toEqual({ type: "opened", path: "b.md", heading: "none" });
  });

  it("エンコードした区切り（%2F）を含むリンクは開かず、作りもしない", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, md("仕事%2F元.md"));
    expect(r).toEqual({ type: "unresolvable" });
    expect(commands(f, "create_note")).toEqual([]);
    expect(f.confirms).toEqual([]);
    expect(f.notes.at(-1)?.level).toBe("warning");
  });

  it("Vault の外を指すリンクは開かず、作りもしない", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, md("../外.md"));
    expect(r).toEqual({ type: "unresolvable" });
    expect(commands(f, "create_note")).toEqual([]);
  });
});

describe("外部 URL と禁止スキーム（L-06、設計書 6.1 (3)）", () => {
  it("http・https はクリックで open_external に渡す", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    expect(await activateLink(f.deps, src, ext("https://example.com/a?b=1"))).toEqual({
      type: "external",
      url: "https://example.com/a?b=1",
    });
    await activateLink(f.deps, src, ext("HTTP://example.com/"));
    expect(f.mock.openedUrls).toEqual(["https://example.com/a?b=1", "HTTP://example.com/"]);
  });

  it.each([
    ["javascript:", ext("javascript:alert(1)")],
    ["大文字の JavaScript:", ext("JavaScript:alert(1)")],
    // D2 が文字参照（`&#106;avascript:`）を解いてから渡す。解いた後の文字列を判定する
    ["文字参照で書いた javascript:", ext("javascript:alert(document.cookie)")],
    ["file:", ext("file:///C:/Windows/System32/calc.exe")],
    ["mailto:", ext("mailto:a@example.com")],
    ["data:", ext("data:text/html,<script>alert(1)</script>")],
    ["vbscript:", ext("vbscript:msgbox(1)")],
    ["ms-settings: など OS のスキーム", ext("ms-settings:privacy")],
    ["%XX で隠した javascript:（Markdown リンクとして渡る）", md("java%73cript:alert(1)")],
    ["制御文字で隠した javascript:", md("java\tscript:alert(1)")],
    ["前の空白で隠した javascript:", md(" javascript:alert(1)")],
  ])("%s は開かない（open_external も resolve_link も呼ばない）", async (_name, link) => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, link);
    expect(r.type).toBe("forbidden");
    expect(f.mock.openedUrls).toEqual([]);
    expect(commands(f, "open_external")).toEqual([]);
    expect(commands(f, "resolve_link")).toEqual([]);
    expect(commands(f, "create_note")).toEqual([]);
    expect(f.notes.at(-1)).toMatchObject({ level: "warning" });
    expect(f.notes.at(-1)?.message).toContain("開けません");
  });

  it("Rust が forbiddenUrl を返したら（画面の判定をすり抜けたもの）、開けないと知らせる", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    // `http:` で始まるが URL として解析できないもの
    const r = await activateLink(f.deps, src, ext("http://[::1"));
    expect(r.type).toBe("forbidden");
    expect(f.mock.openedUrls).toEqual([]);
  });
});

describe("同名のノートの候補（11.3 の 4）", () => {
  it("複数あれば候補を選ばせ、選んだノートを開く", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("メモ"));
    expect(f.picks).toEqual([{ link: "メモ", candidates: ["仕事/メモ.md", "日記/メモ.md"] }]);
    expect(r).toEqual({ type: "opened", path: "日記/メモ.md", heading: "none" });
    expect(frontPath(f)).toBe("日記/メモ.md");
  });

  it("選ぶのを取りやめたら何も開かない", async () => {
    const f = await fixture();
    f.pick = () => null;
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("メモ"));
    expect(r).toEqual({ type: "cancelled" });
    expect(f.ctx.tabs.tabs).toHaveLength(1);
  });
});

describe("未作成のリンク（L-04・L-08）", () => {
  it("確認してから Vault の最上位に作り、開く（リンク元がフォルダの中でも最上位）", async () => {
    const f = await fixture();
    const src = await openSource(f, "仕事/元.md");
    const r = await activateLink(f.deps, src, wiki("新しいノート"));
    expect(f.confirms).toHaveLength(1);
    expect(f.confirms[0]?.details).toEqual(["新しいノート.md"]);
    expect(r).toEqual({ type: "created", path: "新しいノート.md" });
    expect(f.mock.exists("新しいノート.md")).toBe(true);
    expect(frontPath(f)).toBe("新しいノート.md");
  });

  it("確認で取りやめたら作らない", async () => {
    const f = await fixture();
    f.confirmAnswer = false;
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("新しいノート"));
    expect(r).toEqual({ type: "cancelled" });
    expect(f.mock.exists("新しいノート.md")).toBe(false);
  });

  it("Markdown リンクの未作成は、%XX を復号した名前で最上位に作る", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, md("%E6%96%B0%E8%A6%8F.md"));
    expect(r).toEqual({ type: "created", path: "新規.md" });
  });

  it("確認の間にほかで作られていたら、そのまま開く", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    f.deps = {
      ...f.deps,
      confirm: async () => {
        await f.mock.invoke("create_note", { path: "競合.md" });
        return true;
      },
    };
    const r = await activateLink(f.deps, src, wiki("競合"));
    expect(r).toEqual({ type: "created", path: "競合.md" });
    expect(frontPath(f)).toBe("競合.md");
  });
});

describe("添付ファイル（設計書 10 章、A-05）", () => {
  it("許可リストにある形式は open_attachment で開く", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("報告.pdf"));
    expect(r).toEqual({ type: "attachment", path: "資料/報告.pdf", outcome: "opened" });
    expect(f.mock.openedAttachments).toEqual(["資料/報告.pdf"]);
  });

  it("許可リストに無い形式は開かず、確認でエクスプローラーで場所を開く操作だけを出す", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, md("%E8%B3%87%E6%96%99/%E5%AE%9F%E8%A1%8C.exe"));
    expect(f.confirms[0]).toMatchObject({ title: "この形式は開けません", details: ["資料/実行.exe"] });
    expect(r).toEqual({ type: "attachment", path: "資料/実行.exe", outcome: "revealed" });
    expect(f.mock.openedAttachments).toEqual([]);
    expect(f.mock.revealed).toEqual(["資料/実行.exe"]);
  });

  it("エクスプローラーで開くのを取りやめたら何もしない", async () => {
    const f = await fixture();
    f.confirmAnswer = false;
    const src = await openSource(f, "a.md");
    const r = await activateLink(f.deps, src, wiki("実行.exe"));
    expect(r).toEqual({ type: "attachment", path: "資料/実行.exe", outcome: "unsupported" });
    expect(f.mock.revealed).toEqual([]);
  });
});

describe("失敗", () => {
  it("索引の作成中は、開けないと知らせる", async () => {
    const f = await fixture();
    const src = await openSource(f, "a.md");
    f.mock.failNext("resolve_link", { kind: "indexNotReady" });
    const r = await activateLink(f.deps, src, wiki("b"));
    expect(r).toEqual({ type: "failed" });
    expect(f.notes.at(-1)?.message).toContain("索引を作成中");
  });

  it("リンク元のタブが閉じられていれば何もしない", async () => {
    const f = await fixture();
    const r = await activateLink(f.deps, "doc-999", wiki("b"));
    expect(r).toEqual({ type: "cancelled" });
    expect(commands(f, "resolve_link")).toEqual([]);
  });
});
