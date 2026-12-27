// 長い段落を区切って解析する（PF4。設計書 9.6、longParagraph.ts）の試験。
//
// - 区切りの位置（行の境目・字数）と、区切らないもの（表・引用やリストの記号の無い続きの行・Setext の下線など）
// - 区切りの前後の書式（行の中で閉じる書式はそのまま。区切りをまたぐ書式は記法のまま）
// - 小さなノート（2 万字以上の段落が無い）では、区切らない構成と同じ木になる
// - 入力のたびに段落全体を解析し直さない（解析した字数と時間）
// - 編集の後の木（使い回しを含む）が、最初から解析し直した木と同じ
import { markdown } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { EditorState, Transaction } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { GFM, MarkdownParser } from "@lezer/markdown";
import { afterAll, describe, expect, it } from "vitest";
import data from "../../../../tests/fixtures/syntax-cases.json";
import { createEditorState, markdownSupport } from "../setup";
import { obsidianSyntax } from ".";
import { LONG_PARAGRAPH_LIMIT, longParagraphSyntax, startsPlainParagraph } from "./longParagraph";

/** 区切らない構成（PF4 の前と同じ） */
const plain = (): Extension => markdown({ extensions: [GFM, obsidianSyntax] });
/** limit 字で区切る構成（試験のために短くする） */
const broken = (limit: number): Extension => markdown({ extensions: [GFM, obsidianSyntax, longParagraphSyntax(limit)] });

function treeOf(doc: string, ext: Extension): { name: string; from: number; to: number }[] {
  const state = EditorState.create({ doc, extensions: [ext] });
  const tree = ensureSyntaxTree(state, doc.length, 60_000);
  if (!tree) throw new Error("構文解析が終わらない");
  const out: { name: string; from: number; to: number }[] = [];
  tree.iterate({ enter: (n) => void out.push({ name: n.name, from: n.from, to: n.to }) });
  return out;
}
const dumpOf = (doc: string, ext: Extension): string[] => treeOf(doc, ext).map((n) => `${n.name}:${n.from}-${n.to}`);
const nodes = (doc: string, ext: Extension, name: string): { from: number; to: number }[] =>
  treeOf(doc, ext)
    .filter((n) => n.name === name)
    .map((n) => ({ from: n.from, to: n.to }));
/**
 * 段落の中の書式（行の中の）を除いた、ブロックの並び（Paragraph の数は数えない）。段落そのものの範囲の Task と
 * Setext の見出しは、区切ると範囲が区切った段落の分だけになる（設計書 9.6 の制限）ので、Task は始まり、
 * Setext の見出しは終わり（下線）だけを比べる
 */
const BLOCKS = new Set(["Blockquote", "BulletList", "OrderedList", "ListItem", "Table", "TableRow", "TableHeader", "SetextHeading1", "SetextHeading2", "ATXHeading1", "ATXHeading2", "FencedCode", "CodeBlock", "HTMLBlock", "LinkReference", "Task", "HorizontalRule", "Frontmatter"]);
const blocksOf = (doc: string, ext: Extension): string[] =>
  treeOf(doc, ext)
    .filter((n) => BLOCKS.has(n.name))
    .map((n) => (n.name === "Task" ? `Task:${n.from}` : n.name.startsWith("SetextHeading") ? `${n.name}:…-${n.to}` : `${n.name}:${n.from}-${n.to}`));

/** 行を n 本（各行 10 字＋改行。区切りの位置を数えやすくする） */
const lines = (n: number, prefix = "", mark = "a"): string[] => Array.from({ length: n }, (_, i) => `${prefix}${mark}${String(i).padStart(8, "0")}x`);

describe("区切りの位置", () => {
  it("段落の字数が limit 以上になった後の行の境目で区切る（区切った後の段落も同じ決まり）", () => {
    // 1 行 10 字。段落の中身は「行＋改行」で増え、11 字×10 行目の前で 109 字（limit 100 以上）
    const doc = lines(35).join("\n");
    const paras = nodes(doc, broken(100), "Paragraph");
    const starts = paras.map((p) => p.from);
    expect(starts).toEqual([0, 110, 220, 330]);
    // どれも行の先頭から始まり、前の段落は次の段落の 1 字前（改行）で終わる
    for (let i = 1; i < paras.length; i++) {
      expect(doc[paras[i].from - 1]).toBe("\n");
      expect(paras[i - 1].to).toBe(paras[i].from - 1);
    }
    expect(paras.at(-1)?.to).toBe(doc.length);
    // 区切らない構成では 1 つ
    expect(nodes(doc, plain(), "Paragraph")).toEqual([{ from: 0, to: doc.length }]);
  });

  it("製品の構成（markdownSupport）は 2 万字で区切る", () => {
    expect(LONG_PARAGRAPH_LIMIT).toBe(20_000);
    const doc = lines(5000).join("\n"); // 54,999 字
    const paras = nodes(doc, markdownSupport(), "Paragraph");
    expect(paras.length).toBe(3);
    for (const p of paras.slice(0, -1)) {
      const len = p.to - p.from;
      expect(len).toBeGreaterThanOrEqual(LONG_PARAGRAPH_LIMIT);
      expect(len).toBeLessThan(LONG_PARAGRAPH_LIMIT + 11);
    }
  });

  it("2 万字に届かない段落は区切らない", () => {
    const doc = lines(1800).join("\n"); // 19,799 字
    expect(nodes(doc, markdownSupport(), "Paragraph")).toEqual([{ from: 0, to: doc.length }]);
  });

  it("改行の無い長い 1 行は区切れない（残る制限）", () => {
    const doc = "あ".repeat(50_000);
    expect(nodes(doc, markdownSupport(), "Paragraph")).toEqual([{ from: 0, to: doc.length }]);
  });

  it("4 文字以上字下げした続きの行では区切らない（残る制限）", () => {
    const doc = ["先頭の行", ...lines(30, "    ")].join("\n");
    expect(nodes(doc, broken(50), "Paragraph")).toEqual([{ from: 0, to: doc.length }]);
  });

  it("引用・リストの中の段落も、記号のある行で区切り、引用・リストの外に出ない", () => {
    const quote = lines(30, "> ").join("\n");
    expect(nodes(quote, broken(100), "Paragraph").length).toBeGreaterThan(1);
    expect(blocksOf(quote, broken(100))).toEqual(blocksOf(quote, plain()));
    const list = ["- 項目", ...lines(30, "  ")].join("\n");
    expect(nodes(list, broken(100), "Paragraph").length).toBeGreaterThan(1);
    expect(blocksOf(list, broken(100))).toEqual(blocksOf(list, plain()));
  });
});

describe("区切らないもの", () => {
  it("表（2 万字を超える 1,000 行の表）は 1 つの表のまま", () => {
    const rows = ["| a | b | c | d | e |", "|---|---|---|---|---|"];
    for (let i = 0; i < 1000; i++) rows.push(`| ${i} | 項目${i} | **太字** | [[リンク${i}]] | 終わり |`);
    const doc = `# 表\n\n${rows.join("\n")}\n`;
    expect(doc.length).toBeGreaterThan(LONG_PARAGRAPH_LIMIT);
    expect(nodes(doc, markdownSupport(), "Table").length).toBe(1);
    expect(nodes(doc, markdownSupport(), "TableRow").length).toBe(1000);
    expect(dumpOf(doc, markdownSupport())).toEqual(dumpOf(doc, plain()));
  });

  it("見出しの行が limit を超える表も区切らない（2 行目の前）", () => {
    const doc = [`| ${"あ".repeat(120)} | b |`, "|---|---|", "| 1 | 2 |"].join("\n");
    expect(dumpOf(doc, broken(50))).toEqual(dumpOf(doc, plain()));
  });

  it("引用の記号の無い続きの行（lazy continuation）では区切らない", () => {
    const doc = ["> 引用の始まり", ...lines(30)].join("\n");
    expect(blocksOf(doc, broken(50))).toEqual(blocksOf(doc, plain()));
    // どの行の前でも区切れないので、段落は 1 つのまま
    expect(nodes(doc, broken(50), "Paragraph").length).toBe(1);
  });

  it("リストの字下げの足りない続きの行（lazy continuation）では区切らない", () => {
    const doc = ["- 項目の始まり", ...lines(30)].join("\n");
    expect(blocksOf(doc, broken(50))).toEqual(blocksOf(doc, plain()));
  });

  // limit を超えた直後の行が、新しいブロックの始まりとしては別の読みになる形
  const risky: [string, string][] = [
    ["Setext の見出しの下線（=）", "======"],
    ["Setext の見出しの下線（-）", "------"],
    ["空のリストの項目", "-"],
    ["1 以外の番号付きリスト", "2. 二番"],
    ["1 以外の番号付きリスト（括弧）", "7) 七番"],
    ["HTML ブロック（7 番目の形）", "<custom-tag>"],
    ["HTML ブロック（div）", "<div>"],
    ["参照形式のリンクの定義", "[ref]: https://example.com"],
    ["複数行の参照形式のラベルの始まり", "[ref"],
    ["表の始まり", "| x | y |\n|---|---|"],
  ];
  it.each(risky)("%s の行の前では区切らない（読みが同じ）", (_name, line) => {
    const doc = ["| 先頭の行に縦棒", ...lines(5), line, ...lines(5)].join("\n");
    expect(blocksOf(doc, broken(60))).toEqual(blocksOf(doc, plain()));
    const docB = [...lines(6), line, ...lines(5)].join("\n");
    expect(blocksOf(docB, broken(60))).toEqual(blocksOf(docB, plain()));
  });

  it("タスクの中の長い段落で、`[ ]` で始まる行の前では区切らない", () => {
    const doc = ["- [ ] タスク", ...lines(6, "  "), "  [ ] 中の行", ...lines(5, "  ")].join("\n");
    expect(blocksOf(doc, broken(60))).toEqual(blocksOf(doc, plain()));
  });

  it("コードブロック・HTML ブロック・フロントマターは段落ではないので変わらない", () => {
    const big = lines(3000).join("\n");
    const doc = `---\ntitle: x\n${big}\n---\n\n\`\`\`js\n${big}\n\`\`\`\n\n<div>\n${big}\n</div>\n`;
    expect(dumpOf(doc, markdownSupport())).toEqual(dumpOf(doc, plain()));
  });

  it("書きかけの参照形式のリンクの定義（題が長い）は区切らない", () => {
    const doc = ['[ref]: https://example.com "題の始まり', ...lines(10), '題の終わり"'].join("\n");
    expect(blocksOf(doc, broken(50))).toEqual(blocksOf(doc, plain()));
  });

  it("startsPlainParagraph：ふつうの文の行は区切ってよい・| を含む行の前では区切らない", () => {
    for (const t of ["行 1 **太字**", "[外部](https://e.invalid)", "[[リンク]] の行", "#タグ", "2026年の行", "-1 度", "*強調* の行"]) {
      expect(startsPlainParagraph(t), t).toBe(true);
    }
    for (const t of ["| 縦棒だけ |", "a | b", "ログ 1|2"]) expect(startsPlainParagraph(t), t).toBe(false);
  });

  it("最初の行に | がある長い段落は区切らない（後の行で表が始まらない読みを保つ）", () => {
    // 区切ると、後の段落には TableParser が付かず、後の「見出し行＋区切りの行」が表に化けた
    for (const sep of ["|---|---|", "|---\u00a0|---|", "|---\f|---|"]) {
      const doc = ["| start", ...lines(10), "| x | y |", sep, "end"].join("\n");
      expect(nodes(doc, plain(), "Table"), sep).toEqual([]);
      expect(dumpOf(doc, broken(50)), sep).toEqual(dumpOf(doc, plain()));
    }
  });

  it("最初の行に | の無い長い段落は、区切った後も、後の表が段落を途中で終わらせる（区切らないときと同じ）", () => {
    const doc = [...lines(10), "| x | y |", "|---|---|", "| 1 | 2 |", "end"].join("\n");
    expect(nodes(doc, plain(), "Table").length).toBe(1);
    expect(blocksOf(doc, broken(50))).toEqual(blocksOf(doc, plain()));
  });
});

describe("区切りの前後の書式", () => {
  it("行の中で閉じる書式は、区切りの前後でも同じに解析される", () => {
    const doc = Array.from({ length: 12 }, (_, i) => `行${i} **太字** [外](https://e.invalid/${i}) [[w${i}]] \`c\``).join("\n");
    const names = ["StrongEmphasis", "Link", "WikiLink", "InlineCode"];
    for (const name of names) {
      expect(nodes(doc, broken(100), name), name).toEqual(nodes(doc, plain(), name));
    }
    expect(nodes(doc, broken(100), "Paragraph").length).toBeGreaterThan(1);
  });

  it("区切りをまたぐ書式（行をまたぐ強調）は、区切った所で切れて記法のまま（設計書 9.6 の制限）", () => {
    // 6 行目（区切りの前の段落の最後）で開き、7 行目（区切りの後）で閉じる強調
    const head = lines(5).join("\n");
    const doc = `${head}\n前 **ま\nたぐ** 後\n${lines(5).join("\n")}`;
    const at = doc.indexOf("**ま");
    expect(nodes(doc, plain(), "StrongEmphasis").map((n) => n.from)).toEqual([at]);
    expect(nodes(doc, broken(60), "StrongEmphasis")).toEqual([]);
    expect(nodes(doc, broken(60), "Paragraph").some((p) => p.from === doc.indexOf("たぐ"))).toBe(true);
  });
});

describe("小さなノート（2 万字以上の段落が無い）では今までと同じ木", () => {
  const cases = (data as { cases: { name: string; text: string }[] }).cases;
  it.each(cases.map((c) => [c.name, c.text] as const))("共通のテストデータ：%s", (_name, text) => {
    expect(dumpOf(text, markdownSupport())).toEqual(dumpOf(text, plain()));
  });

  it("いろいろな記法を含む約 300 KB のノート（段落は短い）", () => {
    const section = (i: number): string =>
      [
        `## 見出し ${i}`,
        "",
        `これは **太字** と *斜体* と [[リンク ${i}]] と #タグ を含む段落です。[外部](https://example.com) もある。`,
        `二行目。[参照][r${i}] と \`コード\` と ~~取り消し~~ と $x^2$。`,
        "",
        `[r${i}]: https://example.com/${i}`,
        "",
        "- 項目 1",
        "- [ ] タスク",
        "  - 入れ子",
        "",
        "> 引用の行",
        "続きの行",
        "",
        "```js",
        `const x = ${i};`,
        "```",
        "",
        "| a | b |",
        "|---|---|",
        `| ${i} | 2 |`,
        "",
        "見出し風",
        "---",
        "",
        "<div>html</div>",
        "",
        "![[画像.png]]",
        "",
      ].join("\n");
    const doc = Array.from({ length: 1000 }, (_, i) => section(i)).join("\n");
    expect(doc.length).toBeGreaterThan(200_000);
    expect(dumpOf(doc, markdownSupport())).toEqual(dumpOf(doc, plain()));
  });
});

describe("いろいろな行を混ぜた段落で、区切ってもブロックの並びが変わらない", () => {
  // 決まった乱数（毎回同じ）
  function rng(seed: number): () => number {
    let s = seed;
    return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  }
  const kinds = ["文の行 **強**", "[外](https://e.invalid) の行", "> 引用", "- 項目", "-", "2. 番号", "1. 番号", "  字下げ", "    深い字下げ", "<span>x</span>", "<div>", "[r]: /u", "[r", "| a | b |", "|---|---|", "===", "---", "[ ] タスク", "# 見出し", "", "```", "~~~", "続きの行"];
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("種 %i", (seed) => {
    const r = rng(seed);
    const docLines: string[] = [];
    for (let i = 0; i < 400; i++) docLines.push(r() < 0.6 ? `行${i} の文` : kinds[Math.floor(r() * kinds.length)]);
    const doc = docLines.join("\n");
    expect(blocksOf(doc, broken(40))).toEqual(blocksOf(doc, plain()));
  });
});

// ---- 入力のたびに段落全体を解析し直さない ----

/** 段落の行の中の解析（parseInline）で読んだ字数 */
let inlineChars = 0;
let inlineLongest = 0;
const proto = MarkdownParser.prototype as unknown as { parseInline(text: string, offset: number): unknown };
const original = proto.parseInline;
proto.parseInline = function (this: MarkdownParser, text: string, offset: number) {
  inlineChars += text.length;
  inlineLongest = Math.max(inlineLongest, text.length);
  return original.call(this, text, offset);
};
afterAll(() => {
  proto.parseInline = original;
});
function takeInline(): { chars: number; longest: number } {
  const r = { chars: inlineChars, longest: inlineLongest };
  inlineChars = 0;
  inlineLongest = 0;
  return r;
}

/** Q2 の G3 と同じ作りの、空行の無い大きな段落（1 行にリンク・画像・Wiki リンクなど） */
function hugeParagraph(mb: number): string {
  const chunk: string[] = [];
  for (let n = 0; n < 2000; n++) chunk.push(`行 ${n} **太字** [[リンク${n % 50}]] #タグ${n % 30} \`code\` [外部](https://q2.invalid/${n}) ![](https://q2.invalid/${n}.png) <b>html</b>`);
  const block = chunk.join("\n");
  const parts = ["# 巨大なノート\n"];
  for (let size = 0; size < mb * 1024 * 1024; size += new TextEncoder().encode(block).length + 1) parts.push(block);
  parts.push("q2hugeend 末尾の語\n");
  return parts.join("\n");
}

/**
 * f の間だけ、CodeMirror の解析の時間の割り当て（本文を変えた state を作るときの 20 ms。Date.now() で測る）を決まった形にする。
 * 割り当てが切れると、CodeMirror は途中の木で返し、残りを後で解析する。切れるかどうかを実時間で決めると、
 * 機械の負荷で通る道が変わり、時間が大きく揺れる（TF3）。
 * 解析は、1 回目の読み出しで締め切りを決め、advance を 1 回進めるごとに「時間切れか」を確かめる（2 回目からの読み出し）。
 * f には固定した時刻を渡す。f は取引の時刻（Transaction.time）にそれを使い、解析のほかに時計を読ませないこと。
 * - cut = null：時計を止める。割り当てが切れず、update の中で解析を終える
 * - cut = k：k 回目の確かめで初めて時間切れを返す（advance を k 回進めた後で途中の木にする）
 * clockReads は Date.now() を読んだ回数、expired は時間切れを返したか
 */
function withParseBudget<T>(cut: number | null, f: (now: number) => T): { value: T; clockReads: number; expired: boolean } {
  const real = Date.now;
  const start = real();
  let clockReads = 0;
  let expired = false;
  Date.now = () => {
    clockReads++;
    if (cut !== null && clockReads > cut) {
      expired = true;
      return start + 3_600_000;
    }
    return start;
  };
  try {
    const value = f(start);
    return { value, clockReads, expired };
  } finally {
    Date.now = real;
  }
}

describe("大きな 1 段落（Q2 の G3 のノート）の開く・入力", () => {
  const log: string[] = [];
  afterAll(() => console.log(log.join("\n")));

  it("3 MB の 1 段落：開く・全体の解析・文末と真ん中への 1 文字が速く、入力で段落全体を解析し直さない", () => {
    const text = hugeParagraph(3);
    takeInline();
    let t = performance.now();
    let state = createEditorState({ docId: "d", path: "huge.md", text, readOnly: false });
    const openMs = performance.now() - t;
    log.push(`開く：${Math.round(openMs)} ms（読んだ字数 ${takeInline().chars.toLocaleString()}）`);
    t = performance.now();
    expect(ensureSyntaxTree(state, state.doc.length, 60_000)).not.toBeNull();
    const fullMs = performance.now() - t;
    const full = takeInline();
    log.push(`全体の解析：${Math.round(fullMs)} ms（読んだ字数 ${full.chars.toLocaleString()}・最長 ${full.longest.toLocaleString()} 字）`);
    // 段落は 2 万字ほどに区切られている（PF4 の前は 280 万字の 1 回）
    expect(full.longest).toBeLessThan(LONG_PARAGRAPH_LIMIT + 1000);
    for (const [name, at] of [
      ["文末", text.length],
      ["真ん中", Math.floor(text.length / 2)],
      ["先頭の近く", 200],
    ] as const) {
      const edit = (now: number) => state.update({ changes: { from: at, insert: "x" }, annotations: Transaction.time.of(now) }).state;
      // 1. 割り当てが切れない道：入力 1 回の後の解析を、update の中で全体の木まで終える
      t = performance.now();
      const whole = withParseBudget(null, edit);
      const wholeDone = syntaxTreeAvailable(whole.value);
      const tree = ensureSyntaxTree(whole.value, whole.value.doc.length, 60_000);
      const ms = performance.now() - t;
      const r = takeInline();
      log.push(`${name}に 1 文字（割り当てが切れない。全体の木まで）：${Math.round(ms)} ms（読んだ字数 ${r.chars.toLocaleString()}）`);
      // 割り当てを Date.now() で測り、update の中で全体の木まで解析したこと（測り方が変わると、この試験の道が決まらなくなる）
      expect(whole.clockReads).toBeGreaterThan(0);
      expect(wholeDone).toBe(true);
      expect(tree).not.toBeNull();
      // 入力 1 回で読むのは区切った段落の数個分（PF4 の前は段落全体の 280 万字）
      expect(r.chars).toBeLessThan(LONG_PARAGRAPH_LIMIT * 5);
      // 時間は機械の負荷で変わるので、上限はゆるく取る（ふだんは 10〜20 ms。PF4 の前は 6〜15 秒）
      expect(ms).toBeLessThan(1500);
      // 2. 割り当てが切れる道（重いとき）：update は途中の木で返り、残りは後で解析する。
      //    cut は初めて時間切れを返す確かめの番号。5 は、重いときの道と同じ字数を読む位置（真ん中で 31,647 字）
      for (const cut of [1, 5]) {
        t = performance.now();
        const part = withParseBudget(cut, edit);
        const applyMs = performance.now() - t;
        const partDone = syntaxTreeAvailable(part.value);
        t = performance.now();
        const rest = ensureSyntaxTree(part.value, part.value.doc.length, 60_000);
        const restMs = performance.now() - t;
        const p = takeInline();
        log.push(`${name}に 1 文字（${cut} 回目の確かめで割り当てが切れる）：update ${Math.round(applyMs)} ms・残りの解析 ${Math.round(restMs)} ms（読んだ字数 ${p.chars.toLocaleString()}）`);
        // 時間切れを返し、update が途中の木で返ったこと
        expect(part.expired).toBe(true);
        expect(partDone).toBe(false);
        expect(rest).not.toBeNull();
        // 途中で切っても、段落全体を読み直さない
        expect(p.chars).toBeLessThan(LONG_PARAGRAPH_LIMIT * 5);
        // 入力で待つのは update（途中の木を閉じる所まで）。PF4 の前は、ここで段落全体を解析していた
        expect(applyMs).toBeLessThan(1500);
        // 残りの解析は、ふだんは 0.3〜0.5 秒で、重いときはその数倍になる。この道では、update と残りの合計に 1,500 ms の上限をかけない
        //    （負荷で揺れるため）。残りの解析だけが遅くなる退行は、全体の解析と同じ 15,000 ms の上限でしか見ない。段落全体の読み直しは字数で見る
        expect(restMs).toBeLessThan(15_000);
      }
      state = whole.value;
    }
    // 目安（PF3 の見積もりは 8〜29 ms）の 50 倍まで
    expect(openMs).toBeLessThan(1500);
    expect(fullMs).toBeLessThan(15_000);
  }, 120_000);
});

describe("編集の後の木（前の木の使い回し）が、最初から解析した木と同じ", () => {
  /** state に changes を当てて全体を解析した木と、同じ本文を最初から解析した木 */
  function incAndFresh(doc: string, changes: { from: number; to: number; insert: string }, ext: Extension): [string[], string[]] {
    let state = EditorState.create({ doc, extensions: [ext] });
    ensureSyntaxTree(state, state.doc.length, 60_000);
    state = state.update({ changes }).state;
    const tree = ensureSyntaxTree(state, state.doc.length, 60_000);
    if (!tree) throw new Error("構文解析が終わらない");
    const inc: string[] = [];
    tree.iterate({ enter: (n) => void inc.push(`${n.name}:${n.from}-${n.to}`) });
    return [inc, dumpOf(state.doc.toString(), ext)];
  }

  it("区切りの次の、さらに次の行を表の区切りの行に変えても、最初から解析した木と同じ（製品の長さ）", () => {
    const doc = `| start\n${"a".repeat(20000)}\n| ${"h".repeat(500)} | y |\n| not delimiter |\nend\nmore`;
    const at = doc.indexOf("| not delimiter |");
    const [inc, fresh] = incAndFresh(doc, { from: at, to: at + 17, insert: "|---|---|" }, markdownSupport());
    expect(inc).toEqual(fresh);
    // 最初の行に | のない形（区切りが起きる）でも同じ
    const doc2 = `${"a".repeat(20000)}\nふつうの行\n| ${"h".repeat(500)} | y |\n| not delimiter |\nend\nmore`;
    const at2 = doc2.indexOf("| not delimiter |");
    const [inc2, fresh2] = incAndFresh(doc2, { from: at2, to: at2 + 17, insert: "|---|---|" }, markdownSupport());
    expect(inc2).toEqual(fresh2);
  });

  it("区切りの前後の行を 1 行ずつ、いろいろな形に変えても、最初から解析した木と同じ（区切り 60 字）", () => {
    const base = [...lines(5), "長い行の" + "あ".repeat(80), ...lines(3), "| x | y |", "ふつうの行", ...lines(4)];
    const forms = ["===", "---", "-", "2. 番号", "<div>", "[r]: /u", "|---|---|", "| a | b |", "> 引用", "    字下げ", "", "# 見出し", "ふつう"];
    const ext = broken(60);
    for (let li = 4; li < 12; li++) {
      for (const form of forms) {
        const doc = base.join("\n");
        const from = base.slice(0, li).reduce((n, l) => n + l.length + 1, 0);
        const [inc, fresh] = incAndFresh(doc, { from, to: from + base[li].length, insert: form }, ext);
        expect(inc, `行 ${li} を「${form}」に`).toEqual(fresh);
      }
    }
  });

  function rng(seed: number): () => number {
    let s = seed;
    return () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  }
  const pieces = ["x", "\n", "\n\n", "**", "[a](u)", "> ", "- ", "| a |\n|---|\n", "===", "<div>", "    ", "長い文の続き"];
  it.each([11, 12, 13, 14, 15])("種 %i（区切りの長さ 60 字・編集 60 回）", (seed) => {
    const r = rng(seed);
    const ext = broken(60);
    const start = Array.from({ length: 80 }, (_, i) => (i % 17 === 5 ? "> 引用の行" : i % 13 === 7 ? "| a | b |" : `行${i} **強** [外](u) の文`)).join("\n");
    let state = EditorState.create({ doc: start, extensions: [ext] });
    ensureSyntaxTree(state, state.doc.length, 60_000);
    for (let k = 0; k < 60; k++) {
      const len = state.doc.length;
      const from = Math.floor(r() * len);
      const del = r() < 0.4 ? Math.min(len - from, Math.floor(r() * 30)) : 0;
      const insert = r() < 0.8 ? pieces[Math.floor(r() * pieces.length)] : "";
      state = state.update({ changes: { from, to: from + del, insert } }).state;
      const tree = ensureSyntaxTree(state, state.doc.length, 60_000);
      if (!tree) throw new Error("構文解析が終わらない");
      const inc: string[] = [];
      tree.iterate({ enter: (n) => void inc.push(`${n.name}:${n.from}-${n.to}`) });
      expect(inc, `編集 ${k}`).toEqual(dumpOf(state.doc.toString(), ext));
    }
  });
});
