// 大きいノートでの入力の重さ（F1。Q2 で見つかった不具合：1 MB で入力 約 2.5 秒、3 MB で約 9 秒固まった）のテスト。
//
// 測って分かった原因：
// 1. 参照形式のリンクが見えていると、構文木が変わるたび（入力のたび）に文末まで解析し直していた（linkDefinitions）
// 2. ブロック装飾（blockField）が、操作のたびに構文木の全体をたどっていた
// 3. アウトラインが、更新のたびに文末まで解析し、構文木の全体（行の中まで）をたどっていた
//
// ここでは、(a) 直した差分の計算が、毎回全体を計算し直した結果と一致すること、(b) 入力 1 回でたどるノードの数が
// 全体よりずっと少ないこと、(c) 1 MB・3 MB のノートでの入力 1 回の時間の目安、を確かめる。
// 時間は機械の負荷で変わるので、上限はゆるく（目安の 5 倍以上）取り、測った値はログに出す。
import { afterAll, describe, expect, it } from "vitest";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { EditorSelection } from "@codemirror/state";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { blockField, buildBlockState, buildStats } from "./livepreview";
import { createEditorState } from "./setup";
import { editorDecorations } from "./decorations";
import { linkDefinitions } from "./decorators/inline/markdownLink";
import { createCodeMirrorController } from "./codemirror";
import { dump } from "./testing/helpers";

/** 1 節（見出し・段落・参照形式のリンクと定義・リスト・タスク・引用・コード・表・画像を含む） */
function section(i: number): string {
  return [
    `## 見出し ${i}`,
    "",
    `これは **太字** と *斜体* と [[リンク ${i}]] と #タグ を含む段落です。[外部](https://example.com) もある。`,
    `二行目の文章。[参照][r${i}] と \`コード\` と ~~取り消し~~。`,
    "",
    `[r${i}]: https://example.com/${i}`,
    "",
    "- 項目 1",
    "- [ ] タスク",
    "  - 入れ子",
    "",
    "> 引用の行",
    "",
    "```js",
    `const x = ${i};`,
    "```",
    "",
    "| a | b |",
    "|---|---|",
    `| ${i} | 2 |`,
    "",
    "![[画像.png]]",
    "",
    "",
  ].join("\n");
}

/** だいたい bytes バイト（UTF-8）の本文 */
function note(bytes: number): string {
  const parts: string[] = [];
  let len = 0;
  for (let i = 0; len < bytes; i++) {
    const s = section(i);
    parts.push(s);
    len += new TextEncoder().encode(s).length;
  }
  return parts.join("");
}

function fullState(text: string, cursor = 0): EditorState {
  const s0 = createEditorState({ docId: "big", path: "big.md", text, readOnly: false, decorations: editorDecorations() });
  if (!ensureSyntaxTree(s0, s0.doc.length, 60000)) throw new Error("構文解析が終わらない");
  return s0.update({ selection: EditorSelection.cursor(cursor) }).state;
}

/** 解析を最後まで進め、空の transaction で装飾・定義の一覧に気づかせる */
function settle(state: EditorState): EditorState {
  ensureSyntaxTree(state, state.doc.length, 60000);
  return state.update({}).state;
}

function expectBlocksSameAsFull(state: EditorState): void {
  const incremental = state.field(blockField);
  const full = buildBlockState(state);
  expect(dump(incremental.decorations, state)).toEqual(dump(full.decorations, state));
  expect(incremental.revealedSpans).toEqual(full.revealedSpans);
}

/** 決まった種の乱数（mulberry32） */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const measured: string[] = [];
afterAll(() => {
  if (measured.length > 0) console.log(`大きいノートの入力 1 回の時間（中央値）：${measured.join("、")}`);
});

/**
 * 文末までのアウトライン。getOutline は文末までの解析を 1 回 200 ミリ秒までしか待たない（重いときは途中までになる）ので、
 * 最後の見出しが文末の近くに来るまで呼び直す（呼ぶたびに解析が進む）。
 */
function fullOutline(ed: ReturnType<typeof createCodeMirrorController>, docId: string) {
  const len = (ed.getText(docId) ?? "").length;
  let items = ed.getOutline(docId) ?? [];
  for (let i = 0; i < 200 && (items.at(-1)?.from ?? 0) < len - 1000; i++) items = ed.getOutline(docId) ?? [];
  return items;
}

describe("大きいノートの差分更新が、全体の計算と一致する（F1）", { timeout: 120_000 }, () => {
  const text = note(400_000);
  const inserts = ["a", "\n", "\n\n", "```\n", "| x |\n|---|\n| 1 |\n", "![[b.png]]", "[r3]: https://x\n", "## h\n", "- ", "> "];

  it("いろいろな編集・カーソル移動を、解析が途中の構文木のままで続けても、解析を終えると全体の計算と一致する", () => {
    const rand = random(7);
    let s = fullState(text);
    for (let k = 0; k < 120; k++) {
      const len = s.doc.length;
      const at = Math.floor(rand() * len);
      const r = rand();
      let spec: TransactionSpec;
      if (r < 0.45) {
        const ins = inserts[Math.floor(rand() * inserts.length)];
        spec = { changes: { from: at, insert: ins }, selection: { anchor: at + ins.length } };
      } else if (r < 0.75) {
        const to = Math.min(len, at + Math.floor(rand() * 400));
        spec = { changes: { from: at, to }, selection: { anchor: at } };
      } else {
        spec = { selection: { anchor: at } };
      }
      s = s.update(spec).state;
      // ときどき解析を最後まで進める（途中の構文木と最後までの構文木の両方を通る）
      if (k % 7 === 0) s = settle(s);
      if (k % 20 === 0) expectBlocksSameAsFull(settle(s));
    }
    s = settle(s);
    expectBlocksSameAsFull(s);
  });

  it("参照の定義の一覧は、編集を続けても、文末まで解析して集め直した結果と一致する", () => {
    const rand = random(11);
    let s = settle(fullState(text));
    for (let k = 0; k < 80; k++) {
      const len = s.doc.length;
      const at = Math.floor(rand() * len);
      const r = rand();
      if (r < 0.5) {
        const ins = inserts[Math.floor(rand() * inserts.length)];
        s = s.update({ changes: { from: at, insert: ins } }).state;
      } else {
        s = s.update({ changes: { from: at, to: Math.min(len, at + Math.floor(rand() * 300)) } }).state;
      }
      if (k % 5 === 0) s = settle(s);
    }
    s = settle(s);
    const fresh = createEditorState({ docId: "x", path: "x.md", text: s.doc.toString(), readOnly: false });
    expect([...linkDefinitions(s)]).toEqual([...linkDefinitions(fresh)]);
  });

  it("定義を書き換える・消すと、一覧に反映される", () => {
    let s = settle(fullState(text));
    expect(linkDefinitions(s).get("r5")).toBe("https://example.com/5");
    const at = s.doc.toString().indexOf("https://example.com/5\n");
    s = settle(s.update({ changes: { from: at + "https://example.com/".length, to: at + "https://example.com/5".length, insert: "五" } }).state);
    expect(linkDefinitions(s).get("r5")).toBe("https://example.com/五");
    const line = s.doc.lineAt(at);
    s = settle(s.update({ changes: { from: line.from, to: line.to + 1 } }).state);
    expect(linkDefinitions(s).has("r5")).toBe(false);
  });

  it("アウトラインは、編集を続けても、新しく開いたノートのアウトラインと一致する", () => {
    const rand = random(3);
    const ed = createCodeMirrorController();
    ed.openDocument("d", { path: "d.md", text, readOnly: false });
    expect(fullOutline(ed, "d").length).toBeGreaterThan(100);
    for (let k = 0; k < 60; k++) {
      const len = (ed.getText("d") ?? "").length;
      const at = Math.floor(rand() * len);
      if (rand() < 0.5) ed.applyEdits("d", [{ from: at, to: at, insert: inserts[Math.floor(rand() * inserts.length)] }]);
      else ed.applyEdits("d", [{ from: at, to: Math.min(len, at + Math.floor(rand() * 300)), insert: "" }]);
      if (k % 4 === 0) ed.getOutline("d");
    }
    const fresh = createCodeMirrorController();
    fresh.openDocument("f", { path: "f.md", text: ed.getText("d") ?? "", readOnly: false });
    expect(fullOutline(ed, "d")).toEqual(fullOutline(fresh, "f"));
  });
});

describe.each([
  ["1 MB", 1_000_000, 250],
  ["3 MB", 3_000_000, 500],
])("%s のノートでの入力（F1）", (label, bytes, limitMs) => {
  it(`段落への入力 1 回でたどるノードは全体よりずっと少なく、時間の目安は ${limitMs} ミリ秒未満`, () => {
    const text = note(bytes);
    const mid = text.indexOf("これは", Math.floor(text.length / 2));
    let s = fullState(text, mid);
    // 全体をたどったときのノード数
    let all = 0;
    syntaxTree(s).iterate({ enter: () => void all++ });
    s = settle(s);
    expect(linkDefinitions(s).size).toBeGreaterThan(1000);
    const times: number[] = [];
    let visited = 0;
    for (let k = 0; k < 9; k++) {
      const v0 = buildStats.blockVisited;
      const t0 = performance.now();
      s = s.update({ changes: { from: mid + k, insert: "あ" }, selection: { anchor: mid + k + 1 }, userEvent: "input.type" }).state;
      // 参照形式のリンクを表示するときに引く定義（以前は入力のたびにここで文末まで解析し直していた）
      linkDefinitions(s);
      times.push(performance.now() - t0);
      visited = Math.max(visited, buildStats.blockVisited - v0);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    measured.push(`${label} ${median.toFixed(1)} ms`);
    expect(visited).toBeLessThan(all / 100);
    expect(median).toBeLessThan(limitMs);
  }, 120_000);
});

// リンクの一括書き換え（E9）では、1 つの transaction に文書じゅうの数千の変更が入る。覚えた範囲を変更ごとに
// 先頭から写していたため（範囲の数×変更の数）、3 MB のノートで画面が数秒止まった（Q4 の 4 章の 4）。
describe("文書じゅうに数千の変更がある transaction（リンクの一括書き換え。F1）", { timeout: 120_000 }, () => {
  /** 各節の [[リンク i]] を [[りんく i]] に書き換える変更と、いくつかの構造を変える挿入 */
  function manyChanges(doc: string, extra: { at: number; insert: string }[] = []) {
    const out: { from: number; to: number; insert: string }[] = [];
    for (let at = doc.indexOf("[[リンク "); at !== -1; at = doc.indexOf("[[リンク ", at + 1)) {
      out.push({ from: at + 2, to: at + 5, insert: "りんく" });
    }
    for (const e of extra) out.push({ from: e.at, to: e.at, insert: e.insert });
    return out.sort((a, b) => a.from - b.from);
  }

  it("差分更新（ブロック装飾・参照の定義・アウトライン）が、全体の計算と一致する", () => {
    const text = note(400_000);
    const rand = random(5);
    const extra = ["```\n", "| x |\n|---|\n| 1 |\n", "[r3]: https://x\n", "## h\n", "> "].map((insert) => {
      const at = text.indexOf("\n", Math.floor(rand() * text.length)) + 1;
      return { at, insert };
    });
    const changes = manyChanges(text, extra);
    expect(changes.length).toBeGreaterThan(500);
    let s = settle(fullState(text));
    s = s.update({ changes }).state;
    s = settle(s);
    expectBlocksSameAsFull(s);
    const fresh = createEditorState({ docId: "x", path: "x.md", text: s.doc.toString(), readOnly: false });
    expect([...linkDefinitions(s)]).toEqual([...linkDefinitions(fresh)]);

    const ed = createCodeMirrorController();
    ed.openDocument("d", { path: "d.md", text, readOnly: false });
    expect(fullOutline(ed, "d").length).toBeGreaterThan(100);
    expect(ed.applyEdits("d", changes)).toEqual({ ok: true });
    const freshEd = createCodeMirrorController();
    freshEd.openDocument("f", { path: "f.md", text: ed.getText("d") ?? "", readOnly: false });
    expect(fullOutline(ed, "d")).toEqual(fullOutline(freshEd, "f"));
  });

  it("3 MB のノートで約 7,000 個の変更を当てはめる状態の更新が 1.5 秒未満（直す前はこの PC で約 4 秒）", () => {
    let s = settle(fullState(note(3_000_000)));
    const changes = manyChanges(s.doc.toString());
    expect(changes.length).toBeGreaterThan(6000);
    const t0 = performance.now();
    s = s.update({ changes }).state;
    const ms = performance.now() - t0;
    console.log(`3 MB・${changes.length} 個の変更の状態の更新：${ms.toFixed(0)} ms`);
    expect(s.doc.toString()).toContain("[[りんく 10]]");
    expect(ms).toBeLessThan(1500);
  });
});
