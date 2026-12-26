// @vitest-environment jsdom
// 画像の貼り付けとファイルのドロップ（D6）のテスト。保存はモックの IPC（save_attachment）で行う。
// 完了条件：保存に失敗したときリンクを挿入しない／成功したら最終的な名前（連番付き）で挿入する／
// 保存を待つ間の編集・タブを閉じる・Vault の切り替え（と読み取り専用への切り替え・IME 変換中）の扱い。
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { setComposing } from "./livepreview";
import { createEditorState } from "./setup";
import { readWikiLink } from "./syntax/wikiLink";
import { readMarkdownLink } from "./decorators/inline/markdownLink";
import { readMarkdownImage } from "./decorators/block/image";
import { CodeMirrorEditorController, createCodeMirrorController } from "./codemirror";
import type { EditorController } from "./api";
import {
  attachmentInput,
  attachmentLink,
  insertAttachments,
  isImageFile,
  pastedImageExtension,
  pastedImageName,
  relativeVaultPath,
  type AttachmentDeps,
  type AttachmentOutcome,
  type IncomingFile,
} from "./paste";
import { MockBackend } from "../ipc/mock/mockBackend";
import { IpcCallError, setIpcBackend, ipc, type IpcError, type LinkKind, type VaultPath } from "../ipc/ipc";
import type { NotificationLevel } from "../shell/notifications.svelte";
import { describeError } from "../shell/labels";
import { GuardedEditor } from "../shell/guardedEditor";
import { patchLayoutApis, tick } from "./testing/jsdom";

beforeAll(patchLayoutApis);

// ---- 名前とリンクの形 ----

describe("名前とリンクの形", () => {
  it("貼り付けた画像の名前は Pasted image ＋ 現地時刻 14 桁", () => {
    expect(pastedImageName(new Date(2026, 10, 15, 12, 34, 56), "png")).toBe("Pasted image 20261115123456.png");
    expect(pastedImageName(new Date(2026, 0, 2, 3, 4, 5), "jpg")).toBe("Pasted image 20260102030405.jpg");
  });

  it("貼り付けで受け付ける MIME 型（設計書 10 章の形式だけ）", () => {
    expect(pastedImageExtension("image/png")).toBe("png");
    expect(pastedImageExtension("image/jpeg")).toBe("jpg");
    expect(pastedImageExtension("image/svg+xml")).toBe("svg");
    expect(pastedImageExtension("image/tiff")).toBeNull();
    expect(pastedImageExtension("text/plain")).toBeNull();
  });

  it("画像かどうかは拡張子で判定する（大文字も可）", () => {
    expect(isImageFile("a/b.PNG")).toBe(true);
    expect(isImageFile("x.webp")).toBe(true);
    expect(isImageFile("報告.pdf")).toBe(false);
    expect(isImageFile("png")).toBe(false);
    expect(isImageFile(".png")).toBe(false);
  });

  it("Vault の最上位からのパスの Wiki 形式。画像は埋め込み、それ以外は通常のリンク", () => {
    expect(attachmentLink("attachments/Pasted image 20261115123456 1.png", "メモ.md")).toBe(
      "![[attachments/Pasted image 20261115123456 1.png]]",
    );
    expect(attachmentLink("attachments/報告.pdf", "仕事/会議.md")).toBe("[[attachments/報告.pdf]]");
    expect(attachmentLink("画像.png", "仕事/会議.md")).toBe("![[画像.png]]");
  });

  it("Wiki リンクに書けない文字を含むときは、ノートからの相対パスの Markdown 形式（URL エンコード。ラベルの記号はエスケープ）", () => {
    const bs = "\\"; // バックスラッシュ 1 文字
    expect(attachmentLink("attachments/図#1 (案).png", "仕事/会議.md")).toBe(
      `![図${bs}#1 ${bs}(案${bs})](../attachments/図%231%20%28案%29.png)`,
    );
    expect(attachmentLink("attachments/[draft] a.pdf", "a.md")).toBe(
      `[${bs}[draft${bs}] a${bs}.pdf](attachments/%5Bdraft%5D%20a.pdf)`,
    );
    // 同じフォルダは ./ を付ける（/ が無いと名前による Vault 全体の検索になる）
    expect(attachmentLink("Attachments/x#y.png", "attachments/note.md")).toBe(`![x${bs}#y](./x%23y.png)`);
    // & は文字参照として読まれないように %26。` と $ はコード・数式の記法と組にならないように Markdown 形式でエンコード
    expect(attachmentLink("a&copy#.pdf", "n.md")).toBe(`[a${bs}&copy${bs}#${bs}.pdf](./a%26copy%23.pdf)`);
    expect(attachmentLink("attachments/a`b.png", "n.md")).toBe("![a&#96;b](attachments/a%60b.png)");
    expect(attachmentLink("attachments/$x$.png", "n.md")).toBe(`![${bs}$x${bs}$](attachments/%24x%24.png)`);
  });

  it("相対パス：共通のフォルダを除き、残りを .. で上がる（大文字・小文字は区別しない）。同じフォルダは ./ を付ける", () => {
    expect(relativeVaultPath("a/b/c.md", "a/x/y.png")).toBe("../x/y.png");
    expect(relativeVaultPath("c.md", "a/y.png")).toBe("a/y.png");
    expect(relativeVaultPath("A/c.md", "a/y.png")).toBe("./y.png");
    expect(relativeVaultPath("c.md", "y.png")).toBe("./y.png");
    expect(relativeVaultPath("a/b/c.md", "y.png")).toBe("../../y.png");
  });
});

// ---- 生成 → 構文解析 → リンク解決 ----

/** 本文に入れたリンクを構文解析し、リンクのノードとリンク先（解決に渡す形）を取り出す */
function parseInserted(doc: string, from: number, to: number) {
  const state = createEditorState({ docId: "p", path: "x.md", text: doc, readOnly: false });
  const tree = ensureSyntaxTree(state, state.doc.length, 5000);
  if (!tree) throw new Error("構文解析が終わらない");
  const links: { name: string; from: number; to: number; kind: LinkKind; target: string }[] = [];
  const spans: { name: string; from: number; to: number }[] = [];
  tree.iterate({
    enter(n) {
      if (["InlineCode", "InlineMath", "DisplayMath", "HTMLTag", "Autolink"].includes(n.name)) {
        spans.push({ name: n.name, from: n.from, to: n.to });
      }
      if (n.name === "WikiLink" || n.name === "WikiEmbed") {
        const w = readWikiLink(state.doc, n.node);
        if (w) links.push({ name: n.name, from: n.from, to: n.to, kind: "wiki", target: w.target });
      } else if (n.name === "Link") {
        const m = readMarkdownLink(state, n.node);
        if (m) links.push({ name: n.name, from: n.from, to: n.to, kind: "markdown", target: m.link.target });
      } else if (n.name === "Image") {
        // リンク先は URL の原文（D3 の readMarkdownImage・Rust の索引が resolve_link に渡す形）。
        // readMarkdownImage は名前に `#` を含む画像を復号後の `#` で切って画像と見なさない（D3 への申し送り）ので、
        // 解決の確認は URL の原文で行い、D3 が画像として読むかは `#` を含まない名前だけで確かめる
        const url = n.node.getChild("URL");
        const raw = url ? state.doc.sliceString(url.from, url.to) : "";
        const img = readMarkdownImage(n, state);
        if (img === null && !decodeURIComponent(raw).includes("#")) throw new Error(`D3 が画像として読まない：${raw}`);
        links.push({ name: n.name, from: n.from, to: n.to, kind: "markdown", target: img?.target ?? raw });
      }
    },
  });
  const inside = links.filter((l) => l.from >= from && l.to <= to);
  // 挿入した範囲と重なるコード・数式などが、範囲をまたいでいない
  const crossing = spans.filter((s) => s.from < to && s.to > from && (s.from < from || s.to > to));
  return { inside, crossing };
}

describe("生成したリンクを解析・解決すると保存先になる", () => {
  // 前後の本文。片側だけにある（組になっていない）コード・数式の記号が、リンクの中の記号と組にならないこと。
  // 前後の両方に記号があってリンクを挟む場合は、利用者の本文がもともとコードなので対象にしない
  const AROUND: readonly [string, string][] = [
    ["", ""],
    ["前の `コード ", ""],
    ["", " 後ろの` 文"],
    ["$x ", ""],
    ["", " y$ 後ろ"],
    ["`a` $b$ ", " `c` $d$ e`"],
    ["`", ""],
    ["", "$"],
    ["前 ", " &amp; [後](x.md) `"],
  ];

  const NAMES = [
    "attachments/Pasted image 20261115123456 1.png",
    "attachments/a&copy;#.pdf",
    "attachments/a&#35;b&amp;.png",
    "attachments/100% 完成.pdf",
    "attachments/%41%2F.png",
    "attachments/a`.png",
    "attachments/x`#y.pdf",
    "attachments/$1$ (コピー).png",
    "attachments/[a] b^c.jpg",
    "attachments/a`b`c$d.pdf",
    "attachments/日本語の 名前.webp",
    "attachments/ ~!@=+{};',.png",
  ];

  async function vaultWith(saved: string, extra: Record<string, string | { bytes: Uint8Array }> = {}) {
    const mock = new MockBackend({ root: "C:\\V", files: { [saved]: { bytes: new Uint8Array([1]) }, ...extra } });
    setIpcBackend(mock);
    await mock.invoke("open_vault", { path: "C:\\V" });
    mock.completeIndexing();
    return mock;
  }

  for (const saved of NAMES) {
    for (const note of ["メモ.md", "attachments/同じ.md", "深い/下/ノート.md"]) {
      it(`${saved}（${note} に挿入）`, async () => {
        // 別のフォルダの同名ファイル・.md 付きのノートがあっても取り違えない
        const base = saved.slice(saved.lastIndexOf("/") + 1);
        const mock = await vaultWith(saved, { [`other/${base}`]: { bytes: new Uint8Array([2]) }, [note]: "本文" });
        const link = attachmentLink(saved, note);
        for (const [before, after] of AROUND) {
          const doc = before + link + after;
          const { inside, crossing } = parseInserted(doc, before.length, before.length + link.length);
          expect(crossing, `${doc}`).toEqual([]);
          expect(inside, `${doc}`).toHaveLength(1);
          expect(inside[0].from).toBe(before.length);
          expect(inside[0].to).toBe(before.length + link.length);
          const res = await mock.invoke("resolve_link", { target: inside[0].target, kind: inside[0].kind, source: note });
          expect(res.candidates, `${doc}`).toEqual([saved]);
        }
      });
    }
  }

  it("a.png.md があっても、保存 → 生成 → 解決で保存した画像を指す（save_attachment が次の番号を使う）", async () => {
    const mock = await vaultWith("attachments/a.png.md", {
      "attachments/A 1.PNG.MD": "大文字の .md",
      "attachments/b.pdf": { bytes: new Uint8Array([1]) },
    });
    const saved = await ipc.saveAttachment("a.png", new Uint8Array([9]));
    expect(saved).toBe("attachments/a 2.png");
    const link = attachmentLink(saved, "メモ.md");
    const { inside } = parseInserted(link, 0, link.length);
    const res = await mock.invoke("resolve_link", { target: inside[0].target, kind: inside[0].kind, source: "メモ.md" });
    expect(res.candidates).toEqual(["attachments/a 2.png"]);
    // .md で終わる名前・.md の無いものは今までどおり
    expect(await ipc.saveAttachment("b.pdf", new Uint8Array([1]))).toBe("attachments/b 1.pdf");
  });
});

// ---- 保存とリンクの挿入 ----

const DOC = "doc-1";
const NOTE = "メモ.md";

interface Gate {
  /** 保存の呼び出しを止めておき、release で進める */
  hold(): void;
  release(): Promise<void>;
  /** 止まっている保存の数 */
  readonly waiting: number;
}

interface Fixture {
  ed: CodeMirrorEditorController;
  editor: EditorController;
  mock: MockBackend;
  deps: AttachmentDeps;
  notes: { level: NotificationLevel; message: string; details: readonly string[] }[];
  gate: Gate;
  generation: { value: number };
  switching: { value: boolean };
}

async function setup(text = "あいう\nえお", options: { editor?: (ed: CodeMirrorEditorController) => EditorController } = {}): Promise<Fixture> {
  const mock = new MockBackend({
    root: "C:\\Vault",
    files: { [NOTE]: text, "attachments/Pasted image 20261115123456.png": { bytes: new Uint8Array([1]) } },
  });
  setIpcBackend(mock);
  await mock.invoke("open_vault", { path: "C:\\Vault" });
  const ed = createCodeMirrorController(undefined, { decorations: [] });
  ed.openDocument(DOC, { text, path: NOTE, readOnly: false });
  ed.showDocument(DOC);
  const editor = options.editor ? options.editor(ed) : ed;
  const notes: Fixture["notes"] = [];
  const generation = { value: 1 };
  const switching = { value: false };
  let holding = false;
  const waiters: (() => void)[] = [];
  const gate: Gate = {
    hold: () => {
      holding = true;
    },
    release: async () => {
      holding = false;
      for (const w of waiters.splice(0)) w();
      await tick();
    },
    get waiting() {
      return waiters.length;
    },
  };
  const deps: AttachmentDeps = {
    editor: () => editor,
    save: async (name, bytes) => {
      if (holding) await new Promise<void>((r) => waiters.push(r));
      return ipc.saveAttachment(name, bytes);
    },
    notify: (level, message, details) => notes.push({ level, message, details: details ?? [] }),
    vaultGeneration: () => generation.value,
    switching: () => switching.value,
    pathOf: () => NOTE,
    describeError,
  };
  return { ed, editor, mock, deps, notes, gate, generation, switching };
}

function file(name: string, bytes: number[] = [137, 80, 78, 71]): IncomingFile {
  return { name, read: () => Promise.resolve(new Uint8Array(bytes)) };
}

function run(f: Fixture, files: IncomingFile[], from: number, to = from): Promise<AttachmentOutcome> {
  return insertAttachments(f.deps, { docId: DOC, from, to, files, notePath: NOTE, userEvent: "input.paste" });
}

const ioError: IpcError = { kind: "io", path: null, message: "ディスクがいっぱいです" };

afterEach(() => {
  document.body.replaceChildren();
});

describe("保存の成否とリンク", () => {
  it("保存に成功したら、Rust が決めた最終的な名前（連番付き）でカーソル位置に挿入する", async () => {
    const f = await setup();
    const r = await run(f, [file("Pasted image 20261115123456.png")], 3);
    expect(r.saved).toEqual(["attachments/Pasted image 20261115123456 1.png"]);
    expect(f.ed.getText(DOC)).toBe("あいう![[attachments/Pasted image 20261115123456 1.png]]\nえお");
    expect(f.mock.exists("attachments/Pasted image 20261115123456 1.png")).toBe(true);
    expect(f.notes).toEqual([]);
  });

  it("保存に失敗したらリンクを挿入せず、失敗を通知する", async () => {
    const f = await setup();
    f.mock.failNext("save_attachment", ioError);
    const r = await run(f, [file("a.png")], 3);
    expect(r.inserted).toBeNull();
    expect(r.failed).toEqual([{ name: "a.png", message: expect.any(String) as string }]);
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
    expect(f.notes).toHaveLength(1);
    expect(f.notes[0].level).toBe("error");
    expect(f.notes[0].message).toContain("リンクを挿入しませんでした");
    expect(f.notes[0].details[0]).toContain("a.png");
  });

  it("保存を待つ間はリンクが入っていない（成功の後に入る）", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    expect(f.gate.waiting).toBe(1);
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("![[attachments/a.png]]あいう\nえお");
  });

  it("ファイルを読めなかったときも挿入しない", async () => {
    const f = await setup();
    const broken: IncomingFile = { name: "dir", read: () => Promise.reject(new Error("読めません")) };
    const r = await run(f, [broken], 0);
    expect(r.inserted).toBeNull();
    expect(f.mock.calls.filter((c) => c.command === "save_attachment")).toEqual([]);
    expect(f.notes[0].level).toBe("error");
  });

  it("挿入は元に戻す 1 回で消え、画像ファイルは消さない（設計書 10 章）", async () => {
    const f = await setup();
    const parent = document.createElement("div");
    document.body.append(parent);
    f.ed.mount(parent);
    await run(f, [file("a.png"), file("b.png")], 3);
    expect(f.ed.getText(DOC)).toBe("あいう![[attachments/a.png]]\n![[attachments/b.png]]\nえお");
    const view = f.ed.view;
    if (!view) throw new Error("画面がありません");
    undo(view);
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
    expect(f.mock.exists("attachments/a.png")).toBe(true);
  });
});

describe("複数のファイル", () => {
  it("順に保存し、成功したものだけを順番どおり改行でつないで挿入する", async () => {
    const f = await setup();
    // 2 つ目の保存だけ失敗させる
    const save = f.deps.save;
    let n = 0;
    const deps: AttachmentDeps = {
      ...f.deps,
      save: (name, bytes) => (++n === 2 ? Promise.reject(new IpcCallError("save_attachment", ioError)) : save(name, bytes)),
    };
    const r = await insertAttachments(deps, {
      docId: DOC,
      from: 0,
      to: 0,
      files: [file("1.png"), file("2.png"), file("資料.pdf")],
      notePath: NOTE,
      userEvent: "input.drop",
    });
    expect(r.saved).toEqual(["attachments/1.png", "attachments/資料.pdf"]);
    expect(f.ed.getText(DOC)).toBe("![[attachments/1.png]]\n[[attachments/資料.pdf]]あいう\nえお");
    expect(f.notes.map((x) => x.level)).toEqual(["error"]);
    expect(f.notes[0].details).toEqual([expect.stringContaining("2.png") as string]);
  });

  it("同名のファイルを続けて落とすと、連番の名前でそれぞれ挿入する", async () => {
    const f = await setup();
    await run(f, [file("Pasted image 20261115123456.png"), file("Pasted image 20261115123456.png")], 0);
    expect(f.ed.getText(DOC)).toBe(
      "![[attachments/Pasted image 20261115123456 1.png]]\n![[attachments/Pasted image 20261115123456 2.png]]あいう\nえお",
    );
  });

  it("すべて失敗したら何も挿入しない", async () => {
    const f = await setup();
    f.mock.failNext("save_attachment", ioError);
    f.mock.failNext("save_attachment", { kind: "invalidSettings", message: "添付フォルダが不正" });
    const r = await run(f, [file("a.png"), file("b.png")], 0);
    expect(r.inserted).toBeNull();
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
    expect(f.notes).toHaveLength(1);
    expect(f.notes[0].message).toContain("2 件");
  });
});

describe("保存を待つ間の編集", () => {
  it("挿入位置より前の編集に合わせて位置が動く", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 4); // 「え」の前
    await tick();
    f.ed.applyEdits(DOC, [{ from: 0, to: 3, insert: "見出し" + "です" }]); // 3 文字 → 5 文字
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("見出しです\n![[attachments/a.png]]えお");
  });

  it("挿入位置より後ろの編集では位置が変わらない", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 1);
    await tick();
    f.ed.applyEdits(DOC, [{ from: 4, to: 6, insert: "" }]);
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("あ![[attachments/a.png]]いう\n");
  });

  it("挿入位置で入力された文字の前に入れる（貼り付けた後に打った文字が後ろに続く）", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 3);
    await tick();
    f.ed.applyEdits(DOC, [{ from: 3, to: 3, insert: "続き" }]);
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("あいう![[attachments/a.png]]続き\nえお");
  });

  it("挿入位置を含む範囲が消されたら、消した場所に入れる", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 2);
    await tick();
    f.ed.applyEdits(DOC, [{ from: 0, to: 4, insert: "" }]);
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("![[attachments/a.png]]えお");
  });

  it("読み込み直し（外部の変更）にも位置が追従する", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 4);
    await tick();
    f.ed.replaceDocument(DOC, { text: "前に足した行\nあいう\nえお", readOnly: false });
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("前に足した行\nあいう\n![[attachments/a.png]]えお");
  });

  it("裏に回したノートにも挿入する（位置は追従する）", async () => {
    const f = await setup();
    f.ed.openDocument("doc-2", { text: "別", path: "別.md", readOnly: false });
    f.gate.hold();
    const p = run(f, [file("a.png")], 3);
    await tick();
    f.ed.showDocument("doc-2");
    f.ed.applyEdits(DOC, [{ from: 0, to: 0, insert: "> " }]);
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("> あいう![[attachments/a.png]]\nえお");
    expect(f.ed.getText("doc-2")).toBe("別");
  });

  it("選択範囲を置き換える貼り付け：選択していた文字が残っていれば置き換える", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 1, 3); // 「いう」
    await tick();
    f.ed.applyEdits(DOC, [{ from: 0, to: 0, insert: "＊" }]);
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("＊あ![[attachments/a.png]]\nえお");
  });

  it("選択していた文字が待つ間に変わったら、消さずに選択範囲の先頭に挿入する", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 1, 3);
    await tick();
    f.ed.applyEdits(DOC, [{ from: 2, to: 3, insert: "ウ" }]);
    await f.gate.release();
    await p;
    expect(f.ed.getText(DOC)).toBe("あ![[attachments/a.png]]いウ\nえお");
  });

  it("同じ位置で 2 つ待っていても、先に貼り付けたものが前に来る（後のものが先に終わっても）", async () => {
    const f = await setup();
    const releases: (() => void)[] = [];
    const deps: AttachmentDeps = {
      ...f.deps,
      save: async (name, bytes) => {
        await new Promise<void>((r) => releases.push(r));
        return ipc.saveAttachment(name, bytes);
      },
    };
    const req = (name: string) =>
      insertAttachments(deps, { docId: DOC, from: 3, to: 3, files: [file(name)], notePath: NOTE, userEvent: "input.paste" });
    const first = req("1.png");
    const second = req("2.png");
    await tick();
    expect(releases).toHaveLength(2);
    releases[1](); // 後のものを先に
    await second;
    releases[0]();
    await first;
    expect(f.ed.getText(DOC)).toBe("あいう![[attachments/1.png]]![[attachments/2.png]]\nえお");

    const f2 = await setup();
    const releases2: (() => void)[] = [];
    const deps2: AttachmentDeps = {
      ...f2.deps,
      save: async (name, bytes) => {
        await new Promise<void>((r) => releases2.push(r));
        return ipc.saveAttachment(name, bytes);
      },
    };
    const a = insertAttachments(deps2, { docId: DOC, from: 3, to: 3, files: [file("1.png")], notePath: NOTE, userEvent: "x" });
    const b = insertAttachments(deps2, { docId: DOC, from: 3, to: 3, files: [file("2.png")], notePath: NOTE, userEvent: "x" });
    await tick();
    releases2[0](); // 先のものを先に
    await a;
    releases2[1]();
    await b;
    expect(f2.ed.getText(DOC)).toBe("あいう![[attachments/1.png]]![[attachments/2.png]]\nえお");
  });

  for (const [label, moved] of [
    ["移動", "new/deep/note.md"],
    ["別名で保存", "コピー.md"],
  ] as const) {
    it(`IME の変換を待つ間にノートの${label}があれば、挿入する直前のパスで相対パスを作る（解決すると保存先）`, async () => {
      const f = await setup();
      let notePath: VaultPath = "old/note.md";
      const deps: AttachmentDeps = { ...f.deps, pathOf: () => notePath };
      const parent = document.createElement("div");
      document.body.append(parent);
      f.ed.mount(parent);
      const view = f.ed.view;
      if (!view) throw new Error("画面がありません");
      f.gate.hold();
      const p = insertAttachments(deps, {
        docId: DOC,
        from: 0,
        to: 0,
        files: [file("a#b.pdf")],
        notePath: "old/note.md",
        userEvent: "input.paste",
      });
      await tick();
      view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      await f.gate.release(); // 保存は終わったが、変換中なので待つ
      expect(f.ed.getText(DOC)).toBe("あいう\nえお");
      // 待つ間にパスが変わる（relocate.ts の付け替え：タブ・保存状態・エディタのパス）
      notePath = moved;
      f.ed.setDocumentPath(DOC, moved);
      view.dispatch({ effects: setComposing.of(false) });
      const r = await p;
      expect(r.inserted).toBe(attachmentLink("attachments/a#b.pdf", moved));
      expect(r.inserted).not.toBe(attachmentLink("attachments/a#b.pdf", "old/note.md"));
      // 生成 → 解析 → 解決で保存先になる
      const text = f.ed.getText(DOC) ?? "";
      const { inside } = parseInserted(text, 0, (r.inserted ?? "").length);
      f.mock.completeIndexing();
      const res = await f.mock.invoke("resolve_link", { target: inside[0].target, kind: inside[0].kind, source: moved });
      expect(res.candidates).toEqual(["attachments/a#b.pdf"]);
    });
  }

  it("IME で変換中なら、変換の終了を待ってから挿入する", async () => {
    const f = await setup();
    const parent = document.createElement("div");
    document.body.append(parent);
    f.ed.mount(parent);
    const view = f.ed.view;
    if (!view) throw new Error("画面がありません");
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    view.contentDOM.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    expect(f.ed.isComposing(DOC)).toBe(true);
    await f.gate.release();
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
    view.dispatch({ effects: setComposing.of(false) });
    await p;
    expect(f.ed.getText(DOC)).toBe("![[attachments/a.png]]あいう\nえお");
  });
});

describe("保存を待つ間にノート・Vault が変わった", () => {
  it("タブが閉じられたら挿入せず、保存したファイルを通知する", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    f.ed.closeDocument(DOC);
    await f.gate.release();
    const r = await p;
    expect(r.notInserted).toBe("closed");
    expect(r.saved).toEqual(["attachments/a.png"]);
    expect(f.notes).toEqual([
      { level: "warning", message: "ノートが閉じられたため、リンクを挿入しませんでした", details: ["保存したファイル：attachments/a.png"] },
    ]);
  });

  it("同じノートを開き直しても（DocId が変わる）、閉じた方のリンクは入れない", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    f.ed.closeDocument(DOC);
    f.ed.openDocument("doc-9", { text: "あいう\nえお", path: NOTE, readOnly: false });
    await f.gate.release();
    expect((await p).notInserted).toBe("closed");
    expect(f.ed.getText("doc-9")).toBe("あいう\nえお");
  });

  it("複数のファイルの途中でタブが閉じられたら、残りは保存しない", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("1.png"), file("2.png"), file("3.png")], 0);
    await tick();
    f.ed.closeDocument(DOC);
    await f.gate.release();
    const r = await p;
    expect(r.saved).toEqual(["attachments/1.png"]);
    expect(r.skipped).toEqual(["2.png", "3.png"]);
    expect(f.mock.exists("attachments/2.png")).toBe(false);
    expect(f.notes[0].details).toEqual([
      "保存したファイル：attachments/1.png",
      "保存しなかったファイル：2.png",
      "保存しなかったファイル：3.png",
    ]);
  });

  it("Vault が切り替わったら（世代が変わったら）挿入しない", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    f.generation.value++;
    await f.gate.release();
    const r = await p;
    expect(r.notInserted).toBe("vault-changed");
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
    expect(f.notes[0].message).toBe("ノート保管フォルダが切り替わったため、リンクを挿入しませんでした");
  });

  it("Vault の切り替え中（未保存の確認の段階）も挿入しない", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    f.switching.value = true;
    await f.gate.release();
    expect((await p).notInserted).toBe("vault-changed");
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
  });

  it("Vault の切り替え中に貼り付けたものは保存もしない", async () => {
    const f = await setup();
    f.switching.value = true;
    const r = await run(f, [file("a.png")], 0);
    expect(r.saved).toEqual([]);
    expect(r.skipped).toEqual(["a.png"]);
    expect(f.mock.calls.filter((c) => c.command === "save_attachment")).toEqual([]);
  });

  it("アプリの包み（GuardedEditor）が編集を断ったときも挿入しない", async () => {
    let locked = false;
    const f = await setup(undefined, { editor: (ed) => new GuardedEditor(ed, () => locked) });
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    locked = true;
    await f.gate.release();
    const r = await p;
    expect(r.notInserted).not.toBeNull();
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
  });

  it("読み込み直しで読み取り専用になったら挿入しない", async () => {
    const f = await setup();
    f.gate.hold();
    const p = run(f, [file("a.png")], 0);
    await tick();
    f.ed.replaceDocument(DOC, { text: "あいう\nえお", readOnly: true });
    await f.gate.release();
    const r = await p;
    expect(r.notInserted).toBe("read-only");
    expect(f.ed.getText(DOC)).toBe("あいう\nえお");
    expect(f.notes[0].message).toBe("ノートが読み取り専用になったため、リンクを挿入しませんでした");
  });
});

// ---- DOM のイベント ----

interface FakeFileInit {
  name: string;
  type: string;
  bytes?: number[];
}

function fakeFiles(list: FakeFileInit[]): File[] {
  return list.map((f) => new File([new Uint8Array(f.bytes ?? [1, 2, 3])], f.name, { type: f.type }));
}

function pasteEvent(files: File[], text = ""): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { files, getData: (type: string) => (type === "text/plain" ? text : "") },
  });
  return event;
}

function dropEvent(files: File[], text = ""): Event {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", {
    value: { files, getData: (type: string) => (type === "Text" || type === "text/plain" ? text : "") },
  });
  Object.defineProperty(event, "clientX", { value: 0 });
  Object.defineProperty(event, "clientY", { value: 0 });
  return event;
}

describe("貼り付け・ドロップのイベント", () => {
  let f: Fixture;
  let ed: CodeMirrorEditorController;

  beforeEach(async () => {
    f = await setup();
    // 拡張を入れたエディタを作り直す
    ed = createCodeMirrorController(undefined, { decorations: attachmentInput(() => ({ ...f.deps, editor: () => ed })) });
    ed.openDocument(DOC, { text: "あいう\nえお", path: NOTE, readOnly: false });
    ed.showDocument(DOC);
    const parent = document.createElement("div");
    document.body.append(parent);
    ed.mount(parent);
  });

  function view() {
    const v = ed.view;
    if (!v) throw new Error("画面がありません");
    return v;
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await tick();
  }

  it("画像を貼り付けると Pasted image の名前で保存し、カーソル位置に挿入してカーソルをリンクの後ろへ動かす", async () => {
    view().dispatch({ selection: { anchor: 3 } });
    const event = pasteEvent(fakeFiles([{ name: "image.png", type: "image/png" }]));
    view().contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await settle();
    const text = ed.getText(DOC) ?? "";
    expect(text).toMatch(/^あいう!\[\[attachments\/Pasted image \d{14}\.png\]\]\nえお$/);
    const link = text.slice(3, text.indexOf("\n"));
    expect(view().state.selection.main.head).toBe(3 + link.length);
    const call = f.mock.calls.find((c) => c.command === "save_attachment");
    expect(call?.args).toMatchObject({ size: 3 });
  });

  it("選択範囲があれば、保存の後にリンクで置き換える", async () => {
    view().dispatch({ selection: { anchor: 0, head: 3 } });
    view().contentDOM.dispatchEvent(pasteEvent(fakeFiles([{ name: "x.jpeg", type: "image/jpeg" }])));
    await settle();
    expect(ed.getText(DOC)).toMatch(/^!\[\[attachments\/Pasted image \d{14}\.jpg\]\]\nえお$/);
  });

  it("文字列があれば（画像と両方でも）既定の貼り付けのまま。保存しない", async () => {
    view().dispatch({ selection: { anchor: 0 } });
    const event = pasteEvent(fakeFiles([{ name: "image.png", type: "image/png" }]), "セルの文字");
    view().contentDOM.dispatchEvent(event);
    await settle();
    expect(ed.getText(DOC)).toBe("セルの文字あいう\nえお");
    expect(f.mock.calls.filter((c) => c.command === "save_attachment")).toEqual([]);
  });

  it("受け付けない形式の画像・画像以外のファイルの貼り付けは扱わない", async () => {
    const event = pasteEvent(fakeFiles([{ name: "a.tiff", type: "image/tiff" }, { name: "a.pdf", type: "application/pdf" }]));
    view().contentDOM.dispatchEvent(event);
    await settle();
    expect(ed.getText(DOC)).toBe("あいう\nえお");
    expect(f.mock.calls.filter((c) => c.command === "save_attachment")).toEqual([]);
  });

  it("保存に失敗したら、貼り付けてもリンクを挿入しない", async () => {
    f.mock.failNext("save_attachment", ioError);
    view().contentDOM.dispatchEvent(pasteEvent(fakeFiles([{ name: "image.png", type: "image/png" }])));
    await settle();
    expect(ed.getText(DOC)).toBe("あいう\nえお");
    expect(f.notes.map((n) => n.level)).toEqual(["error"]);
  });

  it("読み取り専用のノートには貼り付けない（保存もしない）", async () => {
    ed.replaceDocument(DOC, { text: "あいう\nえお", readOnly: true });
    view().contentDOM.dispatchEvent(pasteEvent(fakeFiles([{ name: "image.png", type: "image/png" }])));
    view().contentDOM.dispatchEvent(dropEvent(fakeFiles([{ name: "a.png", type: "image/png" }])));
    await settle();
    expect(f.mock.calls.filter((c) => c.command === "save_attachment")).toEqual([]);
  });

  it("ファイルを落とすと、元の名前で保存し、落とした位置に挿入する（画像は埋め込み、それ以外は通常のリンク）", async () => {
    view().posAtCoords = () => 4; // jsdom には配置が無いので、落とした位置を決め打ちする
    const event = dropEvent(
      fakeFiles([
        { name: "図.png", type: "image/png" },
        { name: "報告.pdf", type: "application/pdf" },
      ]),
    );
    view().contentDOM.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(ed.getText(DOC)).toBe("あいう\n![[attachments/図.png]]\n[[attachments/報告.pdf]]えお");
    expect(f.mock.exists("attachments/報告.pdf")).toBe(true);
  });

  it("ファイルの中身を文字列として挿入しない（CodeMirror の既定を使わない）", async () => {
    view().posAtCoords = () => 0;
    view().contentDOM.dispatchEvent(dropEvent(fakeFiles([{ name: "メモ.txt", type: "text/plain", bytes: [0x41, 0x42] }])));
    await settle();
    expect(ed.getText(DOC)).toBe("[[attachments/メモ.txt]]あいう\nえお");
  });

  it("文字列のドラッグ（ファイルなし）は既定の動作のまま", async () => {
    view().posAtCoords = () => 0;
    const event = dropEvent([], "文字");
    view().contentDOM.dispatchEvent(event);
    await settle();
    expect(ed.getText(DOC)).toBe("文字あいう\nえお");
    expect(f.mock.calls.filter((c) => c.command === "save_attachment")).toEqual([]);
  });
});
