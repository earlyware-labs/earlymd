// インライン装飾（D2）の単体テスト。設計書 9.1 の表示の切り替え（カーソル行・記法表示中のブロック・ソース表示）と、
// 記法ごとの表示（9.3）を、構文木から作った装飾で確かめる（画面は使わない）。
import { describe, expect, it } from "vitest";
import { blockDecorators, buildInlineDecorations, setSourceMode } from "../../livepreview";
import type { EditorLink, EditorHooks, LinkStatus } from "../../api";
import { noopEditorHooks } from "../../hooks";
import { tableDecorator } from "../../testing/sampleDecorators";
import { decos, d2State, hiddenOf, linesWith, marked } from "./testing";
import { linkAt } from "./link";
import { markdownHighlightStyle } from "./theme";
import { tags } from "@lezer/highlight";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { editorDecorations } from "../../decorations";
import { createEditorState } from "../../setup";

const DOC = [
  "# 見出し #タグ ##",
  "",
  "本文 **太字** と *斜体* と ~~消~~ と `code` と [リンク](note.md#見出し) と [[ノート|表示名]] と \\*",
  "",
  "終わり",
].join("\n");

describe("カーソルの位置による表示の切り替え（9.1）", () => {
  it("カーソルの無い行は記号を隠して整形表示する", () => {
    const s = d2State(DOC);
    expect(hiddenOf(s)).toEqual([
      "# ",
      " ##",
      "**",
      "**",
      "*",
      "*",
      "~~",
      "~~",
      "`",
      "`",
      "[",
      "](note.md#見出し)",
      "[[ノート|",
      "]]",
      "\\",
    ]);
    expect(marked(s, "cm-lp-strong")).toEqual(["太字"]);
    expect(marked(s, "cm-lp-em")).toEqual(["斜体"]);
    expect(marked(s, "cm-lp-strike")).toEqual(["消"]);
    expect(marked(s, "cm-lp-code")).toEqual(["code"]);
    expect(marked(s, "cm-lp-link")).toEqual(["リンク", "表示名"]);
    expect(marked(s, "cm-lp-tag")).toEqual(["#タグ"]);
    expect(linesWith(s, "cm-lp-h1")).toEqual([1]);
  });

  it("カーソルのある行は記号を表示し、見た目の class は残す", () => {
    const s = d2State(DOC, DOC.indexOf("本文"));
    // 見出しの行（カーソルが無い）だけ隠れる
    expect(hiddenOf(s)).toEqual(["# ", " ##"]);
    expect(marked(s, "cm-lp-strong")).toEqual(["太字"]);
    expect(marked(s, "cm-lp-link")).toEqual(["リンク", "表示名"]);
    // 記号は薄く表示する
    expect(marked(s, "cm-lp-mark")).toEqual(
      expect.arrayContaining(["**", "*", "~~", "`", "[", "](note.md#見出し)", "[[", "]]", "|"]),
    );
  });

  it("見出しの行にカーソルがあっても行の class は付けたまま（行の高さが変わらない）", () => {
    const s = d2State(DOC, 3);
    expect(linesWith(s, "cm-lp-h1")).toEqual([1]);
    expect(hiddenOf(s)).not.toContain("# ");
    expect(marked(s, "cm-lp-mark")).toEqual(expect.arrayContaining(["#", "##"]));
  });

  it("選択範囲が触れている行はすべて記法表示になる", () => {
    const doc = "**a**\n**b**\n**c**";
    const base = d2State(doc);
    // 1 行目から 2 行目までの選択：3 行目だけ隠れる
    const s = base.update({ selection: { anchor: 1, head: 7 } }).state;
    expect(decos(s).filter((d) => d.kind === "hide").map((d) => d.from)).toEqual([12, 15]);
  });

  it("記法表示中のブロック（表）の中では、別の行の記号も隠さない", () => {
    const doc = "| **a** | b |\n| - | - |\n| c | d |\n\n**外**\n\n終わり";
    const extra = blockDecorators.of(tableDecorator);
    const inTable = d2State(doc, doc.indexOf("c |"), noopEditorHooks, extra);
    expect(hiddenOf(inTable)).toEqual(["**", "**"]);
    expect(decos(inTable).filter((d) => d.kind === "hide").every((d) => d.from > doc.indexOf("外") - 3)).toBe(true);
  });

  it("ソース表示（E-02）では装飾をすべて外す", () => {
    const s = d2State(DOC).update({ effects: setSourceMode.of(true) }).state;
    expect(buildInlineDecorations(s, [{ from: 0, to: s.doc.length }]).size).toBe(0);
  });

  it("見えている範囲の外は計算しない", () => {
    const s = d2State(DOC);
    expect(dumpRange(s, 0, 5)).toEqual(["# ", " ##"]);
  });
});

function dumpRange(s: ReturnType<typeof d2State>, from: number, to: number): string[] {
  const set = buildInlineDecorations(s, [{ from, to }]);
  const out: string[] = [];
  for (let it = set.iter(); it.value; it.next()) {
    if (it.value.point && !(it.value.spec as { widget?: unknown }).widget && it.from < it.to) {
      out.push(s.doc.sliceString(it.from, it.to));
    }
  }
  return out;
}

describe("見出し", () => {
  it("見出しの大きさは行の class（1〜6）", () => {
    const doc = "# a\n## b\n### c\n#### d\n##### e\n###### f\n\n終わり";
    const s = d2State(doc);
    for (let level = 1; level <= 6; level++) expect(linesWith(s, `cm-lp-h${level}`)).toEqual([level]);
  });

  it("Setext 形式は文字の行に大きさを付け、下線は薄く出す（隠さない）", () => {
    const doc = "題\n===\n\n副題\n---\n\n終わり";
    const s = d2State(doc);
    expect(linesWith(s, "cm-lp-h1")).toEqual([1]);
    expect(linesWith(s, "cm-lp-h2")).toEqual([4]);
    expect(linesWith(s, "cm-lp-setext-mark")).toEqual([2, 5]);
    expect(hiddenOf(s)).toEqual([]);
  });

  it("見出しの色分けで下線を付けない（defaultHighlightStyle の見出しの下線を外す）", () => {
    const heading = markdownHighlightStyle.specs.filter((spec) =>
      (Array.isArray(spec.tag) ? spec.tag : [spec.tag]).includes(tags.heading),
    );
    expect(heading).toHaveLength(1);
    expect(heading[0]?.textDecoration).toBe("none");
    expect(heading[0]?.fontWeight).toBe("bold");
  });
});

describe("リンク", () => {
  const statuses: Record<string, LinkStatus> = { 有る: "exists", 無い: "missing" };
  const seen: EditorLink[] = [];
  const hooks: EditorHooks = {
    ...noopEditorHooks,
    linkStatus: (_docId, link) => {
      seen.push(link);
      return statuses[link.target] ?? "unknown";
    },
  };

  it("Wiki リンク：表示名が無ければ [[ ]] を隠し、表示名があれば 対象| も隠す", () => {
    const doc = "[[ノート]] と [[ノート#見出し|表示]] と [[#見出し]]\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual(["[[", "]]", "[[ノート#見出し|", "]]", "[[", "]]"]);
    expect(marked(s, "cm-lp-link")).toEqual(["ノート", "表示", "#見出し"]);
  });

  it("存在・未作成・不明を EditorHooks.linkStatus に問い合わせて表示を分ける（L-04）", () => {
    seen.length = 0;
    const doc = "[[有る]] [[無い#h]] [x](無い) [y](https://example.com)\n\n終わり";
    const s = d2State(doc, undefined, hooks);
    expect(marked(s, "cm-lp-link-exists")).toEqual(["有る"]);
    expect(marked(s, "cm-lp-link-missing")).toEqual(["無い#h", "x"]);
    expect(marked(s, "cm-lp-link-external")).toEqual(["y"]);
    // 外部リンクは問い合わせない
    const unique = [...new Set(seen.map((l) => JSON.stringify([l.kind, l.target, l.heading])))].map(
      (j) => JSON.parse(j) as unknown,
    );
    expect(unique).toEqual([
      ["wiki", "有る", null],
      ["wiki", "無い", "h"],
      ["markdown", "無い", null],
    ]);
  });

  it("位置からリンクを読む（種類・リンク先・見出し・範囲）", () => {
    const doc =
      "[a](dir/note.md#節) [b](<a b.md>) [c](https://example.com/#x) <https://example.org> <me@example.com> https://bare.example/p [[n#h|al]]";
    const s = d2State(doc);
    const at = (needle: string) => linkAt(s, doc.indexOf(needle));
    expect(at("a]")).toEqual({ kind: "markdown", target: "dir/note.md", heading: "節", from: 0, to: 18 });
    expect(at("b]")).toMatchObject({ kind: "markdown", target: "a b.md", heading: null });
    expect(at("c]")).toMatchObject({ kind: "external", target: "https://example.com/#x", heading: null });
    expect(at("example.org")).toMatchObject({ kind: "external", target: "https://example.org" });
    expect(at("me@")).toMatchObject({ kind: "external", target: "mailto:me@example.com" });
    expect(at("bare")).toMatchObject({ kind: "external", target: "https://bare.example/p" });
    expect(at("al]]")).toMatchObject({ kind: "wiki", target: "n", heading: "h" });
    expect(linkAt(s, doc.indexOf("al]]"))?.to).toBe(doc.length);
  });

  it("自動リンクは < > を隠し、URL だけの文字列は見た目だけ付ける", () => {
    const doc = "<https://example.org> と https://bare.example\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual(["<", ">"]);
    expect(marked(s, "cm-lp-link")).toEqual(["https://example.org", "https://bare.example"]);
  });

  it("定義のある参照形式はリンクとして装飾する。空の表示・画像・埋め込みは装飾しない（原文のまま）", () => {
    const doc = "[参照][id] と [](x.md) と ![画像](a.png) と ![[埋め込み]]\n\n[id]: x.md\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual(["[", "][id]"]);
    expect(marked(s, "cm-lp-link")).toEqual(["参照"]);
  });

  it("行をまたぐ Wiki リンクは記号を隠さない（見た目だけ）", () => {
    const doc = "前 [[複数\n行|表示]] 後\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual([]);
    expect(marked(s, "cm-lp-link")).toEqual(["表示"]);
  });
});

describe("水平線・引用・リスト", () => {
  it("水平線：カーソルの無い行は記号を隠して線を引く。カーソル行は記号を出す", () => {
    const doc = "前\n\n***\n\n後";
    expect(hiddenOf(d2State(doc))).toEqual(["***"]);
    expect(linesWith(d2State(doc), "cm-lp-hr")).toEqual([3]);
    const on = d2State(doc, doc.indexOf("***"));
    expect(hiddenOf(on)).toEqual([]);
    expect(linesWith(on, "cm-lp-hr-src")).toEqual([3]);
  });

  it("引用：行に class を付け、カーソルの無い行は > を隠す（入れ子も）", () => {
    const doc = "> 一\n> > 二\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual(["> ", "> ", "> "]);
    expect(linesWith(s, "cm-lp-quote")).toEqual([1, 2, 2]);
    const on = d2State(doc, 1);
    expect(hiddenOf(on)).toEqual(["> ", "> "]);
  });

  it("リスト：- は • に置き換え、番号とタスクの記号は置き換えない", () => {
    const doc = "- a\n* b\n1. c\n- [ ] d\n\n終わり";
    const s = d2State(doc);
    // タスクの行の部品（`- [ ]` を置き換えるチェックボックス）は D5 のもの。D2 の `•` だけを数える
    const bullets = (st: typeof s): string[] =>
      decos(st)
        .filter((d) => d.kind === "widget" && !d.text.includes("["))
        .map((d) => d.text);
    expect(bullets(s)).toEqual(["-", "*"]);
    expect(marked(s, "cm-lp-listmark")).toEqual(["1.", "-"]);
    const on = d2State(doc, 1);
    expect(bullets(on)).toEqual(["*"]);
  });
});

describe("フロントマター", () => {
  it("フロントマターの中は整形しない（見出し・水平線にしない）。行に class を付ける", () => {
    const doc = "---\ntitle: **a**\ntags: [x]\n---\n\n# 本文\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual(["# "]);
    expect(linesWith(s, "cm-lp-frontmatter")).toEqual([1, 2, 3, 4]);
    expect(linesWith(s, "cm-lp-h2")).toEqual([]);
  });

  it("閉じが無ければフロントマターではない", () => {
    const doc = "---\n\n**a**\n\n終わり";
    expect(linesWith(d2State(doc), "cm-lp-frontmatter")).toEqual([]);
    expect(hiddenOf(d2State(doc))).toContain("**");
  });

  it("YAML の複数行の文字列にコードフェンス・HTML があっても、後ろの本文の強調・タグ・リンクを認識する", () => {
    const doc = "---\ndescription: |\n  ```\n  <div>\n---\n\n**body** #tag [[note]] [a](b.md)\n\nend";
    const s = d2State(doc);
    expect(linesWith(s, "cm-lp-frontmatter")).toEqual([1, 2, 3, 4, 5]);
    expect(hiddenOf(s)).toEqual(["**", "**", "[[", "]]", "[", "](b.md)"]);
    expect(marked(s, "cm-lp-strong")).toEqual(["body"]);
    expect(marked(s, "cm-lp-tag")).toEqual(["#tag"]);
    expect(marked(s, "cm-lp-link")).toEqual(["note", "a"]);
    expect(linkAt(s, doc.indexOf("note"))).toMatchObject({ kind: "wiki", target: "note" });
  });
});

describe("リンク先の読み取り（Rust の索引と共通の入力。src-tauri/src/index/parse/tests.rs）", () => {
  const linksOf = (doc: string) => {
    const s = d2State(doc);
    const out: EditorLink[] = [];
    for (const d of decos(s)) {
      if (d.kind !== "mark" || !(d.cls ?? "").split(" ").includes("cm-lp-link")) continue;
      const link = linkAt(s, d.from);
      if (link) out.push(link);
    }
    return out;
  };

  it("external_links：スキームは 2 文字以上（C:/note.md は外部にしない）。外部リンクは見出しを分けない", () => {
    const doc =
      "[a](https://example.com/a%20b#x) [b](HTTP://x) [c](javascript:alert(1)) <https://auto.example> <me@example.com> [d](C:/note.md) [e](mailto:a@b)";
    expect(linksOf(doc).map((l) => [l.kind, l.target, l.heading])).toEqual([
      ["external", "https://example.com/a%20b#x", null],
      ["external", "HTTP://x", null],
      ["external", "javascript:alert(1)", null],
      ["external", "https://auto.example", null],
      ["external", "mailto:me@example.com", null],
      ["markdown", "C:/note.md", null],
      ["external", "mailto:a@b", null],
    ]);
  });

  it("文字参照・エスケープを解いてからスキームと見出しを分ける（%XX は解かない）", () => {
    const doc =
      "[x](note&#35;heading) [y](java&#x73;cript:alert(1)) [z](foo\\(bar\\).md) [w](a%20b.md#%E7%AF%80) [v](<a b.md&num;h>)";
    expect(linksOf(doc).map((l) => [l.kind, l.target, l.heading])).toEqual([
      ["markdown", "note", "heading"],
      ["external", "javascript:alert(1)", null],
      ["markdown", "foo(bar).md", null],
      ["markdown", "a%20b.md", "%E7%AF%80"],
      ["markdown", "a b.md", "h"],
    ]);
  });

  it("references_that_are_not_fragment_delimiters：&amp; はパスの一部、成り立たない &#xZZ; の # は区切り", () => {
    expect(linksOf("[x](a&amp;b.md#h) [y](a&#xZZ;b.md)").map((l) => [l.target, l.heading])).toEqual([
      ["a&b.md", "h"],
      ["a&", "xZZ;b.md"],
    ]);
  });

  it("rewrite_then_reparse_keeps_everything_else：インライン・参照（明示・省略・短縮）・複数行の定義で、リンク先と見出しを読む", () => {
    const doc =
      "# 見出し\n\n日本語の[文書](旧ノート.md&#35;節 \"題\")と![図](<旧ノート.md\\#図>)と[参照][r]と[省略][]と[r]\n\n[r]:\n  旧ノート.md&num;参照先 '題'\n[省略]: <旧ノート.md#節2>\n\n#タグ\n";
    // 画像（埋め込み）は D3 の範囲なので、ここではリンク 4 つ
    expect(linksOf(doc).map((l) => [l.kind, l.target, l.heading, doc.slice(l.from, l.to)])).toEqual([
      ["markdown", "旧ノート.md", "節", "[文書](旧ノート.md&#35;節 \"題\")"],
      ["markdown", "旧ノート.md", "参照先", "[参照][r]"],
      ["markdown", "旧ノート.md", "節2", "[省略][]"],
      ["markdown", "旧ノート.md", "参照先", "[r]"],
    ]);
  });
});

describe("参照形式のリンク", () => {
  it("明示・省略・短縮の参照は、記号を隠して表示し、定義のリンク先を読む", () => {
    const doc = "[明示][ID] [省略][] [短縮] [未定義][無い] [無い] [^1]\n\n> [id]: a.md#h\n\n[省略]: https://example.com\n[短縮]: <b c.md>\n[^1]: 脚注\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual(["[", "][ID]", "[", "][]", "[", "]", "> "]);
    expect(marked(s, "cm-lp-link")).toEqual(["明示", "省略", "短縮"]);
    expect(linkAt(s, 1)).toEqual({ kind: "markdown", target: "a.md", heading: "h", from: 0, to: 8 });
    expect(linkAt(s, doc.indexOf("省略"))).toMatchObject({ kind: "external", target: "https://example.com" });
    expect(linkAt(s, doc.indexOf("短縮"))).toMatchObject({ kind: "markdown", target: "b c.md" });
    // 未定義の参照・脚注はリンクではない
    expect(linkAt(s, doc.indexOf("未定義"))).toBeNull();
    expect(linkAt(s, doc.indexOf("[無い]") + 1)).toBeNull();
    expect(linkAt(s, doc.indexOf("^1"))).toBeNull();
  });

  it("ラベルは大文字・小文字と空白の並びを区別しない。同じラベルは最初の定義が有効", () => {
    const doc = "[x][Foo  Bar]\n\n[foo bar]: first.md\n[FOO BAR]: second.md\n";
    expect(linkAt(d2State(doc), 1)).toMatchObject({ target: "first.md" });
  });

  it("表示範囲の外の定義を変える・消すと、表示範囲の中の参照が追従する", () => {
    const filler = "段落\n\n".repeat(2000);
    const doc = `[参照][r] の行\n\n${filler}[r]: old.md\n`;
    const targets: string[] = [];
    const hooks: EditorHooks = {
      ...noopEditorHooks,
      linkStatus: (_d, link) => {
        targets.push(link.target);
        return "unknown";
      },
    };
    const top = [{ from: 0, to: 10 }];
    let s = d2State(doc, 0, hooks);
    const first = buildInlineDecorations(s, top);
    expect(first.size).toBeGreaterThan(0);
    expect(targets.at(-1)).toBe("old.md");
    // 文末の定義を書き換える
    const at = doc.indexOf("old.md");
    s = s.update({ changes: { from: at, to: at + 3, insert: "new" } }).state;
    buildInlineDecorations(s, top);
    expect(targets.at(-1)).toBe("new.md");
    expect(linkAt(s, 1)?.target).toBe("new.md");
    // 定義を消すとリンクでなくなる
    const defFrom = s.doc.toString().indexOf("[r]: new.md");
    s = s.update({ changes: { from: defFrom, to: defFrom + "[r]: new.md".length } }).state;
    expect(linkAt(s, 1)).toBeNull();
    expect(dumpHidden(s, top)).toEqual([]);
  });

  it("構文解析が文末まで進んでいなくても、文末の定義を引く（画面の解析は表示範囲の 10 万文字先で止まる）", () => {
    const filler = "段落\n\n".repeat(40000); // 16 万文字
    const doc = `[参照][r] の行\n\n${filler}[r]: end.md\n`;
    // d2State と違い、作った直後（解析は先頭の数千文字だけ）の状態を使う
    const s = createEditorState({ docId: "d1", path: "a.md", text: doc, readOnly: false, decorations: editorDecorations() });
    expect(syntaxTree(s).length).toBeLessThan(doc.length);
    expect(linkAt(s, 1)).toMatchObject({ kind: "markdown", target: "end.md" });
    // 末尾の定義を変えた直後（変更のときの解析は時間で区切られる）も追従する
    const at = doc.indexOf("end.md");
    const s2 = s.update({ changes: { from: at, to: at + 3, insert: "fin" } }).state;
    expect(linkAt(s2, 1)).toMatchObject({ target: "fin.md" });
  });
});

function dumpHidden(s: ReturnType<typeof d2State>, ranges: { from: number; to: number }[]): string[] {
  const set = buildInlineDecorations(s, ranges);
  const out: string[] = [];
  for (let it = set.iter(); it.value; it.next()) {
    if (it.value.point && it.from < it.to) out.push(s.doc.sliceString(it.from, it.to));
  }
  return out;
}

describe("生の HTML は描画しない（設計書 6.3）", () => {
  it("インラインの HTML・HTML ブロックの記号は隠さず、HTML の中の記法も整形しない", () => {
    const doc = "前 <b>太</b> <span style=\"color:red\">赤</span>\n\n<div>\n**中** #タグ\n</div>\n\n終わり";
    const s = d2State(doc);
    expect(hiddenOf(s)).toEqual([]);
    expect(marked(s, "cm-lp-tag")).toEqual([]);
    expect(marked(s, "cm-lp-strong")).toEqual([]);
  });

  it("HTML のタグの外にある記法は整形する", () => {
    const doc = "<b>**太**</b>\n\n終わり";
    expect(hiddenOf(d2State(doc))).toEqual(["**", "**"]);
  });
});

describe("崩れた記法は原文のまま", () => {
  it("閉じていない強調・リンク・Wiki リンク", () => {
    const doc = "**閉じない と [リンク](x と [[閉じない\n\n終わり";
    expect(hiddenOf(d2State(doc))).toEqual([]);
  });
});

describe("フロントマターの閉じの行の末尾の空白（長さに関係なく Rust の find_frontmatter と同じ）", () => {
  const BODY = "\n\n**本文** #tag [[note]] [a](b.md)\n\nend";
  const expectBody = (s: ReturnType<typeof d2State>, fm: boolean) => {
    expect(linesWith(s, "cm-lp-frontmatter").length > 0).toBe(fm);
    expect(marked(s, "cm-lp-strong")).toEqual(["本文"]);
    expect(marked(s, "cm-lp-tag")).toEqual(["#tag"]);
    expect(marked(s, "cm-lp-link")).toEqual(["note", "a"]);
  };

  it("閉じの --- の後ろに長い空白（空白・タブ・全角空白）があっても閉じとして認識し、本文を認識する", () => {
    for (const tail of [" ".repeat(62), " ".repeat(5000), "\t 　".repeat(3000)]) {
      const doc = `---\ntitle: x\n---${tail}${BODY}`;
      const s = d2State(doc);
      expect(linesWith(s, "cm-lp-frontmatter")).toEqual([1, 2, 3]);
      expectBody(s, true);
    }
  });

  it("開きの --- の後ろの長い空白も同じ", () => {
    const s = d2State(`---${" ".repeat(5000)}\ntitle: x\n---${BODY}`);
    expect(linesWith(s, "cm-lp-frontmatter")).toEqual([1, 2, 3]);
    expectBody(s, true);
  });

  it("空白でない文字（BOM・文字）が後ろにあれば閉じではない", () => {
    for (const tail of [" ".repeat(100) + "x", " ".repeat(100) + "﻿"]) {
      const s = d2State(`---\ntitle: x\n---${tail}${BODY}`);
      expect(linesWith(s, "cm-lp-frontmatter")).toEqual([]);
    }
  });

  it("閉じの行の長い空白を編集しても（増分解析）、フロントマターの判定と本文の認識が正しい", () => {
    const head = "---\ntitle: x\n---";
    let s = d2State(`${head}${" ".repeat(5000)}${BODY}`);
    expectBody(s, true);
    const mid = head.length + 2500;
    // 空白を足す・消す → 閉じのまま
    s = d2State(s.update({ changes: { from: mid, insert: " ".repeat(3000) } }).state.doc.toString());
    s = s.update({ changes: { from: mid, insert: "\t　" } }).state;
    expectBody(ensureParsed(s), true);
    s = ensureParsed(s.update({ changes: { from: mid, to: mid + 2000 } }).state);
    expectBody(s, true);
    // 空白の途中に文字を入れる → 閉じでなくなる（本文は 2 行目以降の段落の後ろに続く）
    s = ensureParsed(s.update({ changes: { from: mid, insert: "x" } }).state);
    expect(linesWith(s, "cm-lp-frontmatter")).toEqual([]);
    // 文字を消す → 閉じに戻る
    s = ensureParsed(s.update({ changes: { from: mid, to: mid + 1 } }).state);
    expectBody(s, true);
  });
});

function ensureParsed(s: ReturnType<typeof d2State>): ReturnType<typeof d2State> {
  if (!ensureSyntaxTree(s, s.doc.length, 5000)) throw new Error("構文解析が終わらない");
  // ensureSyntaxTree は解析を進めるだけで、この状態の syntaxTree() は古い（途中までの）木のまま。
  // 更新した状態を作ると、進めた木が syntaxTree() に出る（testing/helpers.ts の stateOf と同じ）
  const next = s.update({}).state;
  if (syntaxTree(next).length < next.doc.length) throw new Error("構文木が最後まで無い");
  return next;
}
