// @vitest-environment jsdom
// 構文解析の失敗の閉じ込め（F1。Q2 で見つかった不具合）のテスト。
// `*` を数万個並べた行で @lezer/markdown がスタックあふれ（RangeError）を起こすと、以前は openDocument が
// 例外を投げ、タブの名前だけが変わってエディタは前のノートの本文のままになり、入力がどのノートにも入らなかった。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorState, StateField } from "@codemirror/state";
import type { TransactionSpec } from "@codemirror/state";
import { redo, undo } from "@codemirror/commands";
import { NodeType, Parser, Tree } from "@lezer/common";
import type { PartialParse } from "@lezer/common";
import { createCodeMirrorController } from "./codemirror";
import type { CodeMirrorEditorController } from "./codemirror";
import { editorDecorations } from "./decorations";
import { patchLayoutApis } from "./testing/jsdom";
import { isFallbackTree, safeParser } from "./syntax/safeParser";
import { createEditorState, markdownSupport } from "./setup";
import { blockField, buildBlockState } from "./livepreview";
import { linkDefinitions } from "./decorators/inline/markdownLink";
import { dump } from "./testing/helpers";
import { markdown } from "@codemirror/lang-markdown";
import { GFM } from "@lezer/markdown";
import { obsidianSyntax } from "./syntax";

beforeAll(patchLayoutApis);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.replaceChildren();
});

/** 強調の記号が深く入れ子になり、@lezer/markdown がスタックあふれを起こす本文（Node.js の既定のスタックでも起きる長さ） */
const DEEP = "*".repeat(30000) + "a" + "*".repeat(30000);

interface Notice {
  readonly level: string;
  readonly message: string;
  readonly details: readonly string[];
}

function setup(decorations = editorDecorations()) {
  const notices: Notice[] = [];
  const ed = createCodeMirrorController(undefined, {
    decorations,
    notify: (level, message, details) => notices.push({ level, message, details }),
  });
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  cleanups.push(ed.mount(parent));
  return { ed, notices };
}

function view(ed: CodeMirrorEditorController) {
  const v = ed.view;
  if (!v) throw new Error("画面がありません");
  return v;
}

const flush = (): Promise<void> => new Promise((r) => queueMicrotask(r));

// DEEP の解析は 1 回ごとに、スタックあふれで終わるまで約 0.6 秒の CPU の仕事をする（時間は記号の数のおよそ
// 2 乗で増える。DEEP を短くすると、環境によってはあふれなくなる）。代わりの構文木は前の解析の結果を持たないので、
// 開く・入力のたびに本文全体を解析し直す。「開いて前面に出すと」の試験は 3 回（開く・入力 2 回）解析するので、
// ふだんで約 2 秒かかり、ほかの試験と並べて CPU が混むと 2 倍を超え、vitest の既定の上限（5 秒）を超えていた。
// 待つ出来事は無く、上限は止まった試験を止めるためだけにある（閉じ込めは例外・本文・知らせの判定で確かめる。
// 速さはここでは確かめない）。下の describe と同じ 60 秒にする
describe("構文解析の失敗の閉じ込め（F1）", { timeout: 60_000 }, () => {
  it("包む前の @lezer/markdown はこの本文で例外を投げ、包んだ解析器は投げない（試験の前提）", () => {
    const raw = markdown({ extensions: [GFM, obsidianSyntax] }).language.parser;
    expect(() => raw.parse(DEEP)).toThrow(RangeError);
    const state = EditorState.create({ doc: DEEP, extensions: [markdownSupport()] });
    expect(() => ensureSyntaxTree(state, state.doc.length, 1e9)).not.toThrow();
  });

  it("開いて前面に出すと、そのノートの本文が表示され、入力はそのノートに入る（前のノートの本文は残らない）", async () => {
    const { ed, notices } = setup();
    ed.openDocument("prev", { path: "前.md", text: "# 前のノート\n本文", readOnly: false });
    ed.showDocument("prev");
    expect(() => ed.openDocument("deep", { path: "深い.md", text: DEEP, readOnly: false })).not.toThrow();
    ed.showDocument("deep");
    expect(ed.shownDocId).toBe("deep");
    const v = view(ed);
    expect(v.state.doc.toString()).toBe(DEEP);
    expect(v.contentDOM.textContent).not.toContain("前のノート");
    // 解析を最後まで進めても例外は出ず、構文木は子の無い文書（装飾なし）
    expect(() => ensureSyntaxTree(v.state, v.state.doc.length, 1e9)).not.toThrow();
    expect(syntaxTree(v.state).topNode.firstChild).toBeNull();
    // 入力はこのノートに入る
    v.dispatch({ changes: { from: 0, insert: "追記" }, userEvent: "input.type" });
    expect(ed.getText("deep")).toBe("追記" + DEEP);
    expect(ed.getText("prev")).toBe("# 前のノート\n本文");
    expect(ed.isReadOnly("deep")).toBe(false);
    // 知らせるのはノートごとに 1 回
    await flush();
    v.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    ensureSyntaxTree(v.state, v.state.doc.length, 1e9);
    await flush();
    expect(notices).toEqual([expect.objectContaining({ level: "warning", details: ["深い.md"] })]);
  });

  it("ふつうのノートにその本文を貼り付けても例外を投げず、原因を消すと装飾付きの解析に戻る", async () => {
    const { ed, notices } = setup();
    ed.openDocument("d", { path: "a.md", text: "# 見出し\n", readOnly: false });
    ed.showDocument("d");
    const v = view(ed);
    const at = v.state.doc.length;
    expect(() => v.dispatch({ changes: { from: at, insert: DEEP }, userEvent: "input.paste" })).not.toThrow();
    ensureSyntaxTree(v.state, v.state.doc.length, 1e9);
    expect(ed.getText("d")).toBe("# 見出し\n" + DEEP);
    expect(ed.getOutline("d")).toEqual([]);
    await flush();
    expect(notices).toHaveLength(1);
    v.dispatch({ changes: { from: at, to: v.state.doc.length } });
    ensureSyntaxTree(v.state, v.state.doc.length, 1e9);
    expect(ed.getOutline("d")?.map((o) => o.text)).toEqual(["見出し"]);
  });

  it("状態を作れなかったノートも、本文だけの読み取り専用で開き、知らせる（前のノートの本文は残らない）", () => {
    const broken = StateField.define<number>({
      create: (state) => {
        if (state.doc.toString().includes("壊す")) throw new Error("装飾の例外");
        return 0;
      },
      update: (v) => v,
    });
    const { ed, notices } = setup([broken]);
    ed.openDocument("prev", { path: "前.md", text: "前のノート", readOnly: false });
    ed.showDocument("prev");
    ed.openDocument("bad", { path: "壊す.md", text: "壊す\n本文", readOnly: false });
    ed.showDocument("bad");
    expect(ed.shownDocId).toBe("bad");
    expect(view(ed).state.doc.toString()).toBe("壊す\n本文");
    expect(ed.isReadOnly("bad")).toBe(true);
    expect(ed.applyEdits("bad", [{ from: 0, to: 0, insert: "x" }])).toEqual({ ok: false, reason: "read-only" });
    expect(ed.getPath("bad")).toBe("壊す.md");
    expect(notices).toEqual([expect.objectContaining({ level: "error", details: ["壊す.md"] })]);
    // 読み込み直した内容でも状態を作れなければ、読み取り専用のまま
    ed.replaceDocument("bad", { text: "壊す\n新しい本文", readOnly: false });
    expect(ed.getText("bad")).toBe("壊す\n新しい本文");
    expect(ed.isReadOnly("bad")).toBe(true);
  });

  it.each([true, false])(
    "代わりの状態で開いたノートを、状態を作れる内容に読み込み直すと、通常の状態に戻る（裏のノート：%s）",
    (background) => {
      const broken = StateField.define<number>({
        create: (state) => {
          if (state.doc.toString().includes("壊す")) throw new Error("装飾の例外");
          return 0;
        },
        update: (v) => v,
      });
      const { ed } = setup([broken]);
      const changes: string[] = [];
      ed.subscribe((e) => {
        if (e.type === "change") changes.push(e.origin);
      });
      ed.openDocument("other", { path: "別.md", text: "別", readOnly: false });
      ed.openDocument("bad", { path: "壊す.md", text: "壊す\n本文", readOnly: false });
      ed.showDocument(background ? "other" : "bad");
      expect(ed.isReadOnly("bad")).toBe(true);

      // 読み込み結果が読み取り専用なら、作り直しても読み取り専用
      ed.replaceDocument("bad", { text: "# 直った\n本文", readOnly: true });
      expect(ed.getText("bad")).toBe("# 直った\n本文");
      expect(ed.isReadOnly("bad")).toBe(true);
      expect(changes).toEqual(["reload"]);
      // 読み込み結果が編集できるなら、編集できる。装飾・アウトラインも通常の状態のもの
      ed.replaceDocument("bad", { text: "# 直った\n本文2", readOnly: false });
      expect(ed.getText("bad")).toBe("# 直った\n本文2");
      expect(ed.isReadOnly("bad")).toBe(false);
      expect(ed.getOutline("bad")?.map((o) => o.text)).toEqual(["直った"]);
      expect(ed.applyEdits("bad", [{ from: 0, to: 0, insert: "x" }])).toEqual({ ok: true });
      expect(ed.getText("bad")).toBe("x# 直った\n本文2");
      ed.showDocument("bad");
      const v = view(ed);
      expect(v.state.doc.toString()).toBe("x# 直った\n本文2");
      expect(v.state.readOnly).toBe(false);
      // 履歴は読み込み直した後の編集だけ（元に戻しても読み込み前に戻らない）
      expect(undo(v)).toBe(true);
      expect(ed.getText("bad")).toBe("# 直った\n本文2");
      expect(undo(v)).toBe(false);
      // 読み込み直しの変更は origin reload で 1 回ずつ知らせる
      expect(changes).toEqual(["reload", "reload", "api", "user"]);
    },
  );
});

describe("解析の失敗の代わりの構文木へ移るとき・戻るときの差分更新（F1）", { timeout: 60_000 }, () => {
  // 失敗の原因より前に、コードブロック・参照の定義・参照リンク・表・段落を置く
  const PRE = "```js\ncode\n```\n\n[id]: /target\n\n[参照][id]\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n段落\n\n";

  function stateOf(text: string): EditorState {
    return createEditorState({ docId: "d", path: "a.md", text, readOnly: false, decorations: editorDecorations() });
  }

  /** 解析を最後まで進め、空の transaction で装飾・定義の一覧に気づかせる */
  function settle(state: EditorState): EditorState {
    ensureSyntaxTree(state, state.doc.length, 1e9);
    return state.update({}).state;
  }

  function apply(state: EditorState, spec: TransactionSpec): EditorState {
    return settle(state.update(spec).state);
  }

  function run(state: EditorState, command: typeof undo): EditorState {
    let next = state;
    expect(command({ state, dispatch: (tr) => (next = tr.state) })).toBe(true);
    return settle(next);
  }

  /** 差分更新の結果を、独立した全体の計算（ブロック装飾は buildBlockState、定義は新しく作った状態）と比べる */
  function expectSameAsFull(state: EditorState): void {
    expect(dump(state.field(blockField).decorations, state)).toEqual(dump(buildBlockState(state).decorations, state));
    expect([...linkDefinitions(state)]).toEqual([...linkDefinitions(settle(stateOf(state.doc.toString())))]);
  }

  /** 失敗していない（原因を消した）ときの期待：前方の表の装飾と参照の定義が戻っている */
  function expectRecovered(state: EditorState): void {
    expect(isFallbackTree(syntaxTree(state))).toBe(false);
    expectSameAsFull(state);
    expect(dump(state.field(blockField).decorations, state).some((d) => d.text.startsWith("| a | b |"))).toBe(true);
    expect(linkDefinitions(state).get("id")).toBe("/target");
  }

  function expectFailed(state: EditorState): void {
    expect(isFallbackTree(syntaxTree(state))).toBe(true);
    expectSameAsFull(state);
    expect(state.field(blockField).decorations.size).toBe(0);
  }

  const removeDeep = (state: EditorState): TransactionSpec => ({ changes: { from: PRE.length, to: state.doc.length } });

  it("開いた直後に失敗したノートで、原因を消すと前方の表・定義が戻り、元に戻す・やり直しでも全体の計算と一致する", () => {
    let s = settle(stateOf(PRE + DEEP));
    expectFailed(s);
    s = apply(s, removeDeep(s));
    expectRecovered(s);
    s = run(s, undo);
    expect(s.doc.toString()).toBe(PRE + DEEP);
    expectFailed(s);
    s = run(s, redo);
    expect(s.doc.toString()).toBe(PRE);
    expectRecovered(s);
  });

  it("貼り付けで失敗したノートで、前方の古い装飾・定義が残らず、原因を消すと戻り、元に戻す・やり直しでも一致する", () => {
    let s = settle(stateOf(PRE));
    expectRecovered(s);
    s = apply(s, { changes: { from: PRE.length, insert: DEEP }, userEvent: "input.paste" });
    expectFailed(s);
    expect(linkDefinitions(s).size).toBe(0);
    s = apply(s, removeDeep(s));
    expectRecovered(s);
    s = run(s, undo);
    expect(s.doc.toString()).toBe(PRE + DEEP);
    expectFailed(s);
    s = run(s, undo);
    expect(s.doc.toString()).toBe(PRE);
    expectRecovered(s);
    s = run(s, redo);
    expectFailed(s);
    s = run(s, redo);
    expectRecovered(s);
  });

  it("失敗したまま前方を編集しても、原因を消すと全体の計算と一致する", () => {
    let s = settle(stateOf(PRE + DEEP));
    s = apply(s, { changes: { from: 0, insert: "[id2]: /two\n\n" } });
    expectFailed(s);
    s = apply(s, { changes: { from: s.doc.length - DEEP.length, to: s.doc.length } });
    expectRecovered(s);
    expect(linkDefinitions(s).get("id2")).toBe("/two");
  });
});

describe("safeParser", () => {
  const top = NodeType.define({ id: 0, name: "Document", top: true });

  class Throwing extends Parser {
    constructor(readonly where: "create" | "advance") {
      super();
    }
    createParse(): PartialParse {
      if (this.where === "create") throw new RangeError("create");
      return {
        advance: () => {
          throw new RangeError("advance");
        },
        parsedPos: 0,
        stopAt: () => {},
        stoppedAt: null,
      };
    }
  }

  it.each(["create", "advance"] as const)("解析器が %s で投げたら、子の無い文書の構文木を返し、失敗を知らせる", (where) => {
    const errors: unknown[] = [];
    const p = safeParser(new Throwing(where), top, (e) => errors.push(e));
    const tree = p.parse("abc");
    expect(tree).toBeInstanceOf(Tree);
    expect(tree.type).toBe(top);
    expect(tree.length).toBe(3);
    expect(tree.topNode.firstChild).toBeNull();
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain(where);
  });
});
