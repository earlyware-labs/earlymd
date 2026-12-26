// @vitest-environment jsdom
//
// リンク一括更新（E9）の画面まわりのテスト：
// - 本物の CodeMirror のエディタで、リンクの書き換えが元に戻す 1 回で戻り、その前の未保存の入力は残ること（11.4 の 4）
// - 確認ダイアログの 3 つのボタン（11.4 の 2）と、結果の一覧の「もう一度試す」（11.4 の 5）
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { undo } from "@codemirror/commands";
import { createCodeMirrorController } from "../editor/codemirror";
import { patchLayoutApis } from "../editor/testing/jsdom";
import { DocumentsStore } from "../stores/documents.svelte";
import { TabsStore } from "../stores/tabs.svelte";
import { applyOpenNoteEdits, LINK_UPDATE_USER_EVENT, OpenNoteTracker } from "./linkUpdate";
import LinkUpdateDialog from "./LinkUpdateDialog.svelte";
import { linkUpdateDialog, type RenameChoice } from "./linkUpdateStore.svelte";

// jsdom には <dialog> の showModal・close が無いので補う
const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
dialogProto.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open");
};

beforeAll(patchLayoutApis);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  linkUpdateDialog.answer("cancel");
  linkUpdateDialog.closeResult();
  document.body.replaceChildren();
});

describe("本物のエディタでの当てはめ（元に戻す）", () => {
  it("リンクの書き換えは元に戻す 1 回で戻り、その前の未保存の入力は残る", () => {
    const editor = createCodeMirrorController();
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    cleanups.push(editor.mount(parent));
    const tabs = new TabsStore();
    const opened = tabs.open("ようこそ.md");
    const docId = opened.docId;
    if (docId === null) throw new Error("開けません");
    editor.openDocument(docId, { path: "ようこそ.md", text: "先頭\n[[会議]] を見る\n[[会議]]\n", readOnly: false });
    editor.showDocument(docId);
    const view = editor.view;
    if (!view) throw new Error("画面がありません");
    const ctx = { tabs, documents: new DocumentsStore(), editor };
    // openNotes を渡した時点の本文を控える
    const tracker = new OpenNoteTracker(editor);
    cleanups.push(() => tracker.dispose());
    tracker.collect(ctx);
    // 待つ間の未保存の入力（利用者）。上に行が増えても、控えからたどって元の行を書き換える
    view.dispatch({ changes: { from: 0, to: 0, insert: "追記\n" }, userEvent: "input.type" });
    const r = applyOpenNoteEdits(ctx, [
      {
        path: "ようこそ.md",
        edits: [
          { at: { line: 2, lineText: "[[会議]] を見る" }, original: "[[会議]] を見る", replacement: "[[打ち合わせ]] を見る" },
          { at: { line: 3, lineText: "[[会議]]" }, original: "[[会議]]", replacement: "[[打ち合わせ]]" },
        ],
      },
    ], tracker);
    expect(r).toEqual({ edited: ["ようこそ.md"], problems: [] });
    expect(editor.getText(docId)).toBe("追記\n先頭\n[[打ち合わせ]] を見る\n[[打ち合わせ]]\n");
    expect(undo(view)).toBe(true);
    expect(editor.getText(docId)).toBe("追記\n先頭\n[[会議]] を見る\n[[会議]]\n");
    expect(LINK_UPDATE_USER_EVENT.startsWith("input")).toBe(true);
  });
});

/** 本物の CodeMirror で 1 つのノートを開き、本文を控えた tracker を作る。 */
function realTracked(text: string) {
  const editor = createCodeMirrorController();
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  cleanups.push(editor.mount(parent));
  const tabs = new TabsStore();
  const docId = tabs.open("n.md").docId;
  if (docId === null) throw new Error("開けません");
  editor.openDocument(docId, { path: "n.md", text, readOnly: false });
  editor.showDocument(docId);
  const ctx = { tabs, documents: new DocumentsStore(), editor };
  const tracker = new OpenNoteTracker(editor);
  cleanups.push(() => tracker.dispose());
  tracker.collect(ctx);
  const view = editor.view;
  if (!view) throw new Error("画面がありません");
  const input = (from: number, insert: string) =>
    view.dispatch({ changes: { from, to: from, insert }, userEvent: "input.type" });
  const apply = (line: number, original: string, replacement: string) =>
    applyOpenNoteEdits(ctx, [{ path: "n.md", edits: [{ at: { line, lineText: original }, original, replacement }] }], tracker);
  return { editor, docId, input, apply, text: () => editor.getText(docId) };
}

describe("本物のエディタでの文脈の確かめ", () => {
  it("待つ間にリストの中のフェンスが足されて、元の行がコードになったら書き換えない", () => {
    const t = realTracked("intro\n\n  [[x]]\n  tail\n");
    t.input(6, "- ```\n");
    const r = t.apply(3, "  [[x]]", "  [[y]]");
    expect(t.text()).toBe("intro\n- ```\n\n  [[x]]\n  tail\n");
    expect(r.edited).toEqual([]);
    expect(r.problems[0].reasons[0].message).toContain("今はリンクとして解析されない");
  });

  it("待つ間に先頭へフロントマターの区切りが足されて、元の行がメタデータになったら書き換えない", () => {
    const t = realTracked("[[x]]\n---\n本文\n");
    t.input(0, "---\n");
    const r = t.apply(1, "[[x]]", "[[y]]");
    expect(t.text()).toBe("---\n[[x]]\n---\n本文\n");
    expect(r.edited).toEqual([]);
  });

  it("文脈が変わらなければ、リンクの部分だけを書き換える（リストの中のリンク）", () => {
    const t = realTracked("- 項目 [[x]] と [[x|別名]]\n");
    t.input("- 項目 [[x]] と [[x|別名]]\n".length, "後\n"); // リンクの行に触れない場所への入力
    const r = t.apply(1, "- 項目 [[x]] と [[x|別名]]", "- 項目 [[y]] と [[y|別名]]");
    expect(r).toEqual({ edited: ["n.md"], problems: [] });
    expect(t.text()).toBe("- 項目 [[y]] と [[y|別名]]\n後\n");
  });

  it("リンクの行の外だけが変わる読み込み直し（実物は差分を通知する）でも、追跡をやめて書き換えない", () => {
    const t = realTracked("head\n[[x]]\ntail\n");
    t.editor.replaceDocument(t.docId, { text: "other head\n[[x]]\ntail\n", readOnly: false });
    const r = t.apply(2, "[[x]]", "[[y]]");
    expect(t.text()).toBe("other head\n[[x]]\ntail\n");
    expect(r.edited).toEqual([]);
    expect(r.problems[0].reasons[0].message).toBe("書き換えの準備中にノートが読み込み直されたため、書き換えませんでした");
  });
});

function button(label: string, root: ParentNode): HTMLButtonElement {
  const b = [...root.querySelectorAll("button")].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`ボタンがありません：${label}`);
  return b;
}

function mountDialog(): void {
  const target = document.createElement("div");
  document.body.appendChild(target);
  const app = mount(LinkUpdateDialog, { target });
  cleanups.push(() => void unmount(app));
  flushSync();
}

const baseRequest = {
  title: "リンクがあります",
  message: "1 件のリンク（1 個のノート）が「会議」を指しています。名前を変更しますか？",
  details: ["ようこそ.md（1 件）"],
  confirmLabel: "リンクを書き換えずに名前を変更する",
  cancelLabel: "キャンセル",
  rewriteLabel: "リンクも書き換えて名前を変更する",
  defaultChoice: "cancel" as const,
};

describe("確認ダイアログ（手順 2）", () => {
  it("3 つのボタンで答える", async () => {
    mountDialog();
    const answers: RenameChoice[] = [];
    for (const label of ["リンクも書き換えて名前を変更する", "リンクを書き換えずに名前を変更する", "キャンセル"]) {
      const p = linkUpdateDialog.ask({ ...baseRequest, rewriteDisabledReason: null });
      flushSync();
      const dialog = document.querySelector<HTMLElement>("dialog.link-update[open]");
      if (!dialog) throw new Error("ダイアログが出ていません");
      expect(dialog.textContent).toContain("ようこそ.md（1 件）");
      button(label, dialog).click();
      answers.push(await p);
      flushSync();
    }
    expect(answers).toEqual(["rewrite", "keep", "cancel"]);
    expect(document.querySelector("dialog.link-update[open]")).toBeNull();
  });

  it("書き換えを選べないときはボタンを押せず、理由を示す", async () => {
    mountDialog();
    const p = linkUpdateDialog.ask({ ...baseRequest, title: "リンクの件数が不正確です", rewriteDisabledReason: "件数が正確でないため" });
    flushSync();
    const dialog = document.querySelector<HTMLElement>("dialog.link-update[open]");
    if (!dialog) throw new Error("ダイアログが出ていません");
    expect(dialog.textContent).toContain("件数が正確でないため");
    expect(button("リンクも書き換えて名前を変更する", dialog).disabled).toBe(true);
    // 押せないボタンを答えにしても書き換えにはならない
    linkUpdateDialog.answer("rewrite");
    expect(await p).toBe("cancel");
  });
});

describe("結果の一覧（手順 5）", () => {
  it("同じノート（大文字・小文字だけ違うパスを含む）の問題は 1 行にまとめ、理由をすべて出す。選択もノートごと", () => {
    mountDialog();
    const retried: (readonly string[])[] = [];
    linkUpdateDialog.showResult(
      {
        from: "a.md",
        to: "b.md",
        vaultGeneration: 0,
        summary: "",
        problems: [
          { path: "x.md", reasons: [{ source: "rust", message: "書き換えに失敗しました（複数行にまたがるリンク）" }] },
          { path: "X.md", reasons: [{ source: "editor", message: "読み取り専用で開いているため、書き換えませんでした" }] },
        ],
        running: false,
        error: null,
      },
      (paths) => retried.push(paths),
    );
    flushSync();
    const dialog = document.querySelectorAll<HTMLElement>("dialog.link-update")[1];
    expect(dialog.querySelectorAll(".problems li")).toHaveLength(1);
    expect(dialog.textContent).toContain("複数行にまたがるリンク");
    expect(dialog.textContent).toContain("読み取り専用で開いている");
    button("もう一度試す", dialog).click();
    expect(retried).toEqual([["x.md"]]);
    dialog.querySelector<HTMLInputElement>("input[type=checkbox]")?.click();
    flushSync();
    expect(button("もう一度試す", dialog).disabled).toBe(true);
  });

  it("外部の内容を残した競合コピーを一覧に出す。書き換えなかったノートが無ければ「もう一度試す」は出さない（F1）", () => {
    mountDialog();
    linkUpdateDialog.showResult(
      {
        from: "a.md",
        to: "b.md",
        vaultGeneration: 0,
        summary: "リンクの書き換え：1 個のノートを書き換えて保存しました。",
        problems: [],
        conflictCopies: [{ path: "x.md", copy: "x (競合 2026-11-18 10-00-00).md" }],
        running: false,
        error: null,
      },
      () => {},
    );
    flushSync();
    const dialog = document.querySelectorAll<HTMLElement>("dialog.link-update")[1];
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.querySelector("h2")?.textContent).toBe("外部の内容を別のファイルに残したノートがあります");
    const items = dialog.querySelectorAll(".conflict-copies li");
    expect(items).toHaveLength(1);
    expect(items[0].querySelector(".path")?.textContent).toBe("x.md");
    expect(items[0].querySelector(".copy")?.textContent).toBe("x (競合 2026-11-18 10-00-00).md");
    expect(dialog.querySelector(".problems")).toBeNull();
    expect([...dialog.querySelectorAll("button")].some((b) => b.textContent?.includes("もう一度試す"))).toBe(false);
    button("閉じる", dialog).click();
    flushSync();
    expect(linkUpdateDialog.result).toBeNull();
  });

  it("一覧を示し、チェックしたノートだけで「もう一度試す」を呼ぶ", () => {
    mountDialog();
    const retried: (readonly string[])[] = [];
    linkUpdateDialog.showResult(
      {
        from: "a.md",
        to: "b.md",
        vaultGeneration: 0,
        summary: "リンクの書き換え：1 個のノートを書き換えて保存しました。",
        problems: [
          { path: "x.md", reasons: [{ source: "rust", message: "ほかのアプリが使用中でした" }] },
          { path: "y.md", reasons: [{ source: "editor", message: "日本語入力の変換中だったため、書き換えませんでした" }] },
        ],
        running: false,
        error: null,
      },
      (paths) => retried.push(paths),
    );
    flushSync();
    const dialog = document.querySelectorAll<HTMLElement>("dialog.link-update")[1];
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.textContent).toContain("x.md");
    expect(dialog.textContent).toContain("日本語入力の変換中だったため");
    const boxes = dialog.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
    boxes[0].click();
    flushSync();
    button("もう一度試す", dialog).click();
    expect(retried).toEqual([["y.md"]]);
    boxes[1].click();
    flushSync();
    expect(button("もう一度試す", dialog).disabled).toBe(true);
    button("閉じる", dialog).click();
    flushSync();
    expect(linkUpdateDialog.result).toBeNull();
    expect(dialog.hasAttribute("open")).toBe(false);
  });
});
