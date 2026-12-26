// @vitest-environment jsdom
// `[[` の補完（L-03、設計書 9.4・9.2）のテスト。本物の EditorView（jsdom）に E7 の拡張を入れて確かめる。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  acceptCompletion,
  completionStatus,
  currentCompletions,
  selectedCompletionIndex,
  startCompletion,
} from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorView } from "@codemirror/view";
import type { NoteName, VaultPath } from "../../ipc/generated/contract";
import { createEditorState, setDocumentMeta } from "../setup";
import { patchLayoutApis } from "../testing/jsdom";
import { MockBackend } from "../../ipc/mock/mockBackend";
import { linkAt } from "../decorators/inline/link";
import { encodeLinkSegment, escapeLinkText, linkInsertion, rankNoteNames, wikiLinkCompletion, wikiLinkCompletionSource, wikiSafe } from "./completion";
import { classifyLink } from "./target";

const NAMES: NoteName[] = [
  { name: "会議メモ", path: "仕事/会議メモ.md" },
  { name: "定例会議", path: "定例会議.md" },
  { name: "メモ", path: "仕事/メモ.md" },
  { name: "メモ", path: "日記/メモ.md" },
  { name: "Alpha", path: "Alpha.md" },
  { name: "alphabet", path: "英語/alphabet.md" },
  { name: "日記", path: "日記.md" },
];

const noRecent = (): number | null => null;

describe("rankNoteNames（絞り込みと並べ替え）", () => {
  it("部分一致で絞り込み、大文字・小文字を区別しない", () => {
    expect(rankNoteNames(NAMES, "ALPHA", noRecent).map((n) => n.path)).toEqual(["Alpha.md", "英語/alphabet.md"]);
    expect(rankNoteNames(NAMES, "会議", noRecent).map((n) => n.name)).toEqual(["会議メモ", "定例会議"]);
  });

  it("名前の先頭が一致するものを、途中で一致するものより上に並べる", () => {
    expect(rankNoteNames(NAMES, "メモ", noRecent).map((n) => n.path)).toEqual([
      "仕事/メモ.md",
      "日記/メモ.md",
      "仕事/会議メモ.md",
    ]);
  });

  it("最近開いたノートを上位に並べる（新しい順）", () => {
    const recent = new Map<string, number>([
      ["日記/メモ.md", 1],
      ["仕事/会議メモ.md", 0],
    ]);
    const rank = (p: VaultPath): number | null => recent.get(p) ?? null;
    expect(rankNoteNames(NAMES, "メモ", rank).map((n) => n.path)).toEqual([
      "仕事/会議メモ.md",
      "日記/メモ.md",
      "仕事/メモ.md",
    ]);
    // 何も打っていなければ、最近開いたノート → 名前の順
    expect(rankNoteNames(NAMES, "", rank).slice(0, 3).map((n) => n.path)).toEqual([
      "仕事/会議メモ.md",
      "日記/メモ.md",
      "Alpha.md",
    ]);
  });

  it("/ を含めば Vault の最上位からのパスで絞り込む", () => {
    expect(rankNoteNames(NAMES, "日記/", noRecent).map((n) => n.path)).toEqual(["日記/メモ.md"]);
  });

  it("候補の数に上限がある", () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ name: `n${i}`, path: `n${i}.md` }));
    expect(rankNoteNames(many, "n", noRecent)).toHaveLength(50);
  });
});

// ---- エディタでの補完 ----

let views: EditorView[] = [];

beforeAll(() => patchLayoutApis());
afterEach(() => {
  for (const v of views) v.destroy();
  views = [];
});

const deps = {
  names: (): readonly NoteName[] | null => NAMES,
  recentRank: noRecent,
};

function makeView(
  doc: string,
  options: { readOnly?: boolean; names?: readonly NoteName[] | null; path?: VaultPath } = {},
): EditorView {
  const state = createEditorState({
    docId: "d1",
    path: options.path ?? "a.md",
    text: doc,
    readOnly: options.readOnly ?? false,
    hooks: {
      onLinkActivate: () => {},
      linkStatus: () => "unknown",
      extensions: [wikiLinkCompletion({ ...deps, names: () => (options.names === undefined ? NAMES : options.names) })],
      vaultRoot: () => null,
    },
  });
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({ state, parent });
  view.dispatch({ selection: { anchor: doc.length } });
  ensureSyntaxTree(view.state, view.state.doc.length, 5000);
  views.push(view);
  return view;
}

/** 利用者が文字を打つ（補完を起こす userEvent）。 */
function type(view: EditorView, text: string, userEvent = "input.type"): void {
  const pos = view.state.selection.main.head;
  view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent });
}

/** 補完の問い合わせ（非同期）が終わり、一覧を操作できるようになる（誤操作を防ぐ待ち時間 75ms）まで待つ。 */
async function settle(view: EditorView): Promise<void> {
  for (let i = 0; i < 50 && completionStatus(view.state) === "pending"; i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 100));
}

function labels(view: EditorView): string[] {
  return currentCompletions(view.state).map((c) => (c.detail ? `${c.label}（${c.detail}）` : c.label));
}

/** 補完の候補（拡張を通さずに、CompletionSource を直接呼ぶ）。 */
function sourceAt(view: EditorView) {
  return wikiLinkCompletionSource(deps)(new CompletionContext(view.state, view.state.selection.main.head, false));
}

describe("[[ の補完", () => {
  it("[[ を打つと候補を出し、選ぶと [[ノート名]] にする", async () => {
    const view = makeView("前の文 ");
    type(view, "[[");
    type(view, "会議");
    await settle(view);
    expect(completionStatus(view.state)).toBe("active");
    expect(labels(view)).toEqual(["会議メモ（仕事）", "定例会議"]);
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe("前の文 [[会議メモ]]");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });

  it("後ろに ]] が既にあれば付け足さない", async () => {
    const view = makeView("[[]]");
    view.dispatch({ selection: { anchor: 2 } });
    type(view, "定例");
    await settle(view);
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe("[[定例会議]]");
  });

  it("同じ名前のノートが複数あれば、区別できるようパスを入れる", async () => {
    const view = makeView("");
    type(view, "[[");
    type(view, "メモ");
    await settle(view);
    expect(labels(view).slice(0, 2)).toEqual(["メモ（仕事）", "メモ（日記）"]);
    acceptCompletion(view);
    expect(view.state.doc.toString()).toBe("[[仕事/メモ]]");
  });

  it("埋め込み ![[ でも出す", () => {
    const view = makeView("![[日");
    expect(sourceAt(view)?.options.map((o) => o.label)).toEqual(["日記"]);
  });

  it("| や # の後ろ（表示名・見出し）、[[ の無いところでは出さない", () => {
    expect(sourceAt(makeView("[[会議メモ|会"))).toBeNull();
    expect(sourceAt(makeView("[[会議メモ#会"))).toBeNull();
    expect(sourceAt(makeView("[会"))).toBeNull();
    expect(sourceAt(makeView("[[a]] 会"))).toBeNull();
  });

  it("コードの中では出さない", () => {
    const inline = makeView("`[[会` 後");
    inline.dispatch({ selection: { anchor: 4 } });
    expect(sourceAt(inline)).toBeNull();
    expect(sourceAt(makeView("```\n[[会"))).toBeNull();
  });

  it("読み取り専用のノート・ノート名の一覧がまだ無いときは出さない", () => {
    const ro = makeView("[[会", { readOnly: true });
    expect(wikiLinkCompletionSource(deps)(new CompletionContext(ro.state, 3, false))).toBeNull();
    const none = makeView("[[会");
    expect(
      wikiLinkCompletionSource({ names: () => null, recentRank: noRecent })(new CompletionContext(none.state, 3, false)),
    ).toBeNull();
  });

  it("Markdown の HTML タグの補完などは出さない（[[ の補完だけ）", async () => {
    const view = makeView("");
    type(view, "<di");
    startCompletion(view);
    await settle(view);
    expect(completionStatus(view.state)).toBeNull();
  });
});

describe("日本語 IME（設計書 9.2）", () => {
  it("変換中の文字列（input.type.compose）でも絞り込み、確定した文字列で絞り込み直す", async () => {
    const view = makeView("");
    type(view, "[[");
    await settle(view);
    // 変換中：読みの「かいぎ」に一致するノートは無い
    type(view, "かいぎ", "input.type.compose");
    await settle(view);
    expect(currentCompletions(view.state)).toEqual([]);
    // 確定：「かいぎ」を「会議」に置き換える
    const end = view.state.selection.main.head;
    view.dispatch({
      changes: { from: end - 3, to: end, insert: "会議" },
      selection: { anchor: end - 1 },
      userEvent: "input.type.compose",
    });
    await settle(view);
    expect(labels(view)).toEqual(["会議メモ（仕事）", "定例会議"]);
    expect(view.state.doc.toString()).toBe("[[会議");
  });

  /** キーを押す（keydown を contentDOM に送る）。 */
  function press(view: EditorView, init: KeyboardEventInit): KeyboardEvent {
    const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    view.contentDOM.dispatchEvent(e);
    return e;
  }

  it.each([
    ["WebView2（Chromium）の形：key Process・keyCode 229", { key: "Process", keyCode: 229, isComposing: true }],
    ["key Enter のまま isComposing が付く形", { key: "Enter", keyCode: 13, isComposing: true }],
    ["key Enter のまま keyCode 229 の形", { key: "Enter", keyCode: 229 }],
  ] as const)("変換中の Enter（変換の確定）では候補を選ばない：%s", async (_name, init) => {
    const view = makeView("");
    type(view, "[[");
    type(view, "会議");
    await settle(view);
    expect(completionStatus(view.state)).toBe("active");
    const e = press(view, init);
    expect(view.state.doc.toString()).not.toContain("会議メモ");
    // IME に渡すため、補完は既定の動作を止めない（Chromium の形。ほかの形は jsdom では CodeMirror の既定のキー操作が
    // 働くが、実際のブラウザでは変換中の入力を CodeMirror 自身が無視する）
    if (init.key !== "Process") return;
    expect(e.defaultPrevented).toBe(false);
    // 変換の確定後の Enter では選ぶ
    press(view, { key: "Enter", keyCode: 13 });
    expect(view.state.doc.toString()).toBe("[[会議メモ]]");
  });

  it("変換していない矢印キーでは候補の選択を動かす", async () => {
    const view = makeView("");
    type(view, "[[");
    type(view, "会議");
    await settle(view);
    press(view, { key: "ArrowDown", keyCode: 40 });
    expect(selectedCompletionIndex(view.state)).toBe(1);
    press(view, { key: "Enter", keyCode: 13 });
    expect(view.state.doc.toString()).toBe("[[定例会議]]");
  });

  it("変換中の矢印キーでは候補の選択を動かさない", async () => {
    const view = makeView("");
    type(view, "[[");
    type(view, "会議");
    await settle(view);
    expect(selectedCompletionIndex(view.state)).toBe(0);
    press(view, { key: "ArrowDown", keyCode: 229, isComposing: true });
    expect(selectedCompletionIndex(view.state)).not.toBe(1);
  });
});

// ---- 挿入したリンクが選んだノートだけを指すこと ----

/**
 * names のノートを置いた Vault で、source のノートの中で `[[` から候補を 1 つずつ選び、挿入されたリンクを
 * D2 の読み取り（linkAt）と IPC のモック（resolve_link）で解決した結果を返す。
 */
async function resolveEachCompletion(
  names: readonly NoteName[],
  source: VaultPath,
): Promise<{ path: VaultPath; inserted: string; candidates: readonly VaultPath[] }[]> {
  const files: Record<string, string> = { [source]: "" };
  for (const n of names) files[n.path] = n.name;
  const mock = new MockBackend({ root: "C:\\v", files, autoIndex: false });
  await mock.invoke("open_vault", { path: "C:\\v" });
  mock.completeIndexing();
  const out: { path: VaultPath; inserted: string; candidates: readonly VaultPath[] }[] = [];
  for (const note of names) {
    const view = makeView("前 [[", { names, path: source });
    const result = wikiLinkCompletionSource({ names: () => names, recentRank: noRecent })(
      new CompletionContext(view.state, view.state.doc.length, true),
    );
    const index = result?.options.findIndex((o) => o.detail === (note.path.includes("/") ? note.path.slice(0, note.path.lastIndexOf("/")) : undefined) && o.label === note.name) ?? -1;
    const option = result?.options[index];
    if (!result || !option || typeof option.apply !== "function") throw new Error(`候補がありません：${note.path}`);
    option.apply(view, option, result.from, view.state.doc.length);
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    const inserted = view.state.doc.toString().slice(2);
    const link = linkAt(view.state, 3);
    if (!link) throw new Error(`リンクとして読めません：${inserted}`);
    const action = classifyLink(link);
    if (action.type !== "resolve") throw new Error(`解決するリンクではありません：${inserted}`);
    const r = await mock.invoke("resolve_link", { target: action.target, kind: action.kind, source });
    out.push({ path: note.path, inserted, candidates: r.candidates });
  }
  return out;
}

describe("同名のノートの補完は、選んだノートだけに解決する", () => {
  it("最上位とフォルダの中の同名ノート：最上位は [[/Memo]]、フォルダは [[sub/Memo]]", async () => {
    const names: NoteName[] = [
      { name: "Memo", path: "Memo.md" },
      { name: "Memo", path: "sub/Memo.md" },
    ];
    const results = await resolveEachCompletion(names, "x/元.md");
    expect(results).toEqual([
      { path: "Memo.md", inserted: "[[/Memo]]", candidates: ["Memo.md"] },
      { path: "sub/Memo.md", inserted: "[[sub/Memo]]", candidates: ["sub/Memo.md"] },
    ]);
  });

  it("同名でなければファイル名だけ（[[Memo]]）", () => {
    expect(linkInsertion({ name: "Memo", path: "sub/Memo.md" }, false, "a.md")).toEqual({ kind: "wiki", target: "Memo" });
  });
});

describe("Wiki で表せない名前は、エンコードした Markdown リンクにする", () => {
  it.each([
    ["#", "a#b"],
    ["|", "a|b"],
    ["[", "a[b"],
    ["]", "a]b"],
    ["前後の空白", " a"],
  ])("%s を含む名前は Wiki で表せない", (_n, name) => {
    expect(wikiSafe(name)).toBe(false);
  });

  it("区切りの中で意味を持つ文字だけをエンコードする", () => {
    expect(encodeLinkSegment("A#B (1) 50%&[x]\\`<>|")).toBe("A%23B%20%281%29%2050%25%26%5Bx%5D%5C%60%3C%3E%7C");
    expect(encodeLinkSegment("日本語.md")).toBe("日本語.md");
  });

  it("# を含むノート・フォルダ、[] を含むノートを補完して、元のノートに解決する", async () => {
    const names: NoteName[] = [
      { name: "A#B", path: "A#B.md" },
      { name: "a[b] (c)", path: "仕事/a[b] (c).md" },
      { name: "x", path: "f#1/x.md" },
      { name: "x", path: "x.md" },
      { name: "同じ#フォルダ", path: "仕事/同じ#フォルダ.md" },
    ];
    const results = await resolveEachCompletion(names, "仕事/元.md");
    expect(results).toEqual([
      { path: "A#B.md", inserted: "[A#B](../A%23B.md)", candidates: ["A#B.md"] },
      { path: "仕事/a[b] (c).md", inserted: "[a\\[b\\] (c)](./a%5Bb%5D%20%28c%29.md)", candidates: ["仕事/a[b] (c).md"] },
      { path: "f#1/x.md", inserted: "[x](../f%231/x.md)", candidates: ["f#1/x.md"] },
      { path: "x.md", inserted: "[[/x]]", candidates: ["x.md"] },
      { path: "仕事/同じ#フォルダ.md", inserted: "[同じ#フォルダ](./同じ%23フォルダ.md)", candidates: ["仕事/同じ#フォルダ.md"] },
    ]);
  });

  it("後ろに ]] があれば、[[ と ]] ごと Markdown リンクに置き換える", async () => {
    const names: NoteName[] = [{ name: "A#B", path: "A#B.md" }];
    const view = makeView("[[]]", { names });
    view.dispatch({ selection: { anchor: 2 } });
    const result = wikiLinkCompletionSource({ names: () => names, recentRank: noRecent })(
      new CompletionContext(view.state, 2, true),
    );
    const option = result?.options[0];
    if (!result || !option || typeof option.apply !== "function") throw new Error("候補がありません");
    option.apply(view, option, result.from, 2);
    expect(view.state.doc.toString()).toBe("[A#B](./A%23B.md)");
    expect(view.state.selection.main.head).toBe(view.state.doc.length);
  });
});

describe("一覧の表示中にリンク元が移動しても、選んだノートを指す", () => {
  it("確定の時点のリンク元のフォルダを基準に相対パスを求める", async () => {
    const names: NoteName[] = [{ name: "A#B", path: "A#B.md" }];
    // 古い相対パス（仕事/ から ../A%23B.md → A#B.md、移動後の 個人/2026/ からなら 個人/A#B.md）が指す場所に別のノートを置く
    const mock = new MockBackend({
      root: "C:\\v",
      files: { "A#B.md": "選んだノート", "個人/A#B.md": "別のノート", "仕事/元.md": "", "個人/2026/元.md": "" },
      autoIndex: false,
    });
    await mock.invoke("open_vault", { path: "C:\\v" });
    mock.completeIndexing();
    const view = makeView("前 [[", { names, path: "仕事/元.md" });
    const result = wikiLinkCompletionSource({ names: () => names, recentRank: noRecent })(
      new CompletionContext(view.state, view.state.doc.length, true),
    );
    const option = result?.options[0];
    if (!result || !option || typeof option.apply !== "function") throw new Error("候補がありません");
    // 一覧の表示中にリンク元が 仕事/元.md → 個人/2026/元.md に移動する（relocate.ts の setDocumentPath）
    view.dispatch({ effects: setDocumentMeta.of({ docId: "d1", path: "個人/2026/元.md" }) });
    option.apply(view, option, result.from, view.state.doc.length);
    expect(view.state.doc.toString()).toBe("前 [A#B](../../A%23B.md)");
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    const link = linkAt(view.state, 3);
    if (!link) throw new Error("リンクとして読めません");
    const action = classifyLink(link);
    if (action.type !== "resolve") throw new Error("解決するリンクではありません");
    const r = await mock.invoke("resolve_link", { target: action.target, kind: action.kind, source: "個人/2026/元.md" });
    expect(r.candidates).toEqual(["A#B.md"]);
  });
});

describe("escapeLinkText（Rust の escape_link_text と同じ。TB1）", () => {
  it("記法になる文字と | をエスケープする（表の中で列の区切りにならない）", () => {
    const b = String.fromCharCode(92);
    expect(escapeLinkText("a|b")).toBe(`a${b}|b`);
    expect(escapeLinkText("[x]*_`<>&")).toBe([..."[x]*_`<>&"].map((c) => (c === "x" ? c : b + c)).join(""));
    expect(escapeLinkText(`${b}`)).toBe(`${b}${b}`);
    expect(escapeLinkText("普通の名前")).toBe("普通の名前");
  });
});
