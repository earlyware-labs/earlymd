// 長いノート（数千行、表・コードブロック・画像が多い）での差分更新（設計書 9.1、実装計画 D3 の完了条件）。
//
// 確かめること：
// - 編集・カーソル移動で装飾関数を呼ぶのは、変わったブロックだけ（buildStats.blockDecorate で数える）
// - 変わっていないブロックの部品は同じもの（同じインスタンス）を使い続ける → DOM を作り直さず、表示がずれない
// - 差分更新の結果は、毎回全体を計算し直した結果と常に一致する（構文の変化が編集の範囲の外に及ぶ場合を含む）
// - IME 変換中は付け直さず、確定後に変わったブロックだけ作り直す
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { WidgetType } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { blockField, buildBlockState, buildStats, setComposing } from "../../livepreview";
import { dump } from "../../testing/helpers";
import { d3State, settle, widgets } from "./testHelpers";

const SECTIONS = 300;

function section(i: number): string {
  return [
    `## 節 ${i}`,
    "",
    `本文 ${i} の段落。**強調** と \`code\` を含む。`,
    "",
    "| 列 A | 列 B | 列 C |",
    "| --- | :---: | ---: |",
    `| a${i} | b${i} | c${i} |`,
    `| d${i} | e${i} | f${i} |`,
    "",
    "```ts",
    `const v${i} = ${i};`,
    `function f${i}() {`,
    `  return v${i} * 2;`,
    "}",
    "```",
    "",
    `![[attachments/img${i}.png]]`,
    "",
  ].join("\n");
}

const LONG = Array.from({ length: SECTIONS }, (_, i) => section(i)).join("\n");

/** 差分更新の結果が、全体を計算し直した結果と一致するか */
function expectSameAsFullBuild(state: EditorState): void {
  const incremental = state.field(blockField);
  const full = buildBlockState(state);
  expect(dump(incremental.decorations, state)).toEqual(dump(full.decorations, state));
  expect(incremental.revealedSpans).toEqual(full.revealedSpans);
  const a = widgets(state);
  const fullWidgets: WidgetType[] = [];
  const iter = full.decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec as { widget?: WidgetType };
    if (spec.widget) fullWidgets.push(spec.widget);
    iter.next();
  }
  expect(a.length).toBe(fullWidgets.length);
  a.forEach((w, i) => expect((w.widget as WidgetType).eq(fullWidgets[i])).toBe(true));
}

function apply(state: EditorState, spec: TransactionSpec): EditorState {
  return settle(state.update(spec).state);
}

/** 部品の位置 → 部品（同じインスタンスかを比べる） */
function widgetMap(state: EditorState): Map<number, unknown> {
  return new Map(widgets(state).map((w) => [w.from, w.widget]));
}

describe("長いノートでの差分更新", () => {
  const base = d3State(LONG, LONG.length);

  it("長いノートの前提（数千行、表・コードブロック・画像がそれぞれ数百）", () => {
    expect(base.doc.lines).toBeGreaterThan(5000);
    // 表・コードブロックの言語名・画像の部品が節ごとに 1 つずつ
    expect(widgets(base)).toHaveLength(SECTIONS * 3);
  });

  it("コードブロックの中の 1 文字の入力では、そのブロックだけ作り直し、ほかの部品は同じものを使う", () => {
    const s0 = apply(base, { selection: { anchor: LONG.indexOf("return v150") } });
    const before = widgetMap(s0);
    const pos = s0.selection.main.head;
    const n0 = buildStats.blockDecorate;
    const s1 = apply(s0, { changes: { from: pos, insert: "x" }, selection: { anchor: pos + 1 } });
    expect(buildStats.blockDecorate - n0).toBe(1);
    // 後ろの部品は位置が 1 ずれただけで、同じインスタンス
    const after = widgetMap(s1);
    let reused = 0;
    for (const [from, w] of before) {
      const moved = from > pos ? from + 1 : from;
      if (after.get(moved) === w) reused++;
    }
    expect(reused).toBe(before.size);
    expectSameAsFullBuild(s1);
  });

  it("段落の中の入力では装飾関数を 1 度も呼ばない（位置をずらすだけ）", () => {
    const pos = LONG.indexOf("本文 100 の段落") + 2;
    const s0 = apply(base, { selection: { anchor: pos } });
    const n0 = buildStats.blockDecorate;
    let s = s0;
    for (const ch of "追記した文字") {
      const head = s.selection.main.head;
      s = apply(s, { changes: { from: head, insert: ch }, selection: { anchor: head + 1 } });
    }
    expect(buildStats.blockDecorate - n0).toBe(0);
    expectSameAsFullBuild(s);
  });

  it("表から別の表へカーソルを移すと、その 2 つの表だけ作り直す", () => {
    const s0 = apply(base, { selection: { anchor: LONG.indexOf("| a10 |") } });
    expect(widgets(s0)).toHaveLength(SECTIONS * 3 - 1);
    const n0 = buildStats.blockDecorate;
    const s1 = apply(s0, { selection: { anchor: LONG.indexOf("| e200 |") } });
    expect(buildStats.blockDecorate - n0).toBe(2);
    expect(widgets(s1)).toHaveLength(SECTIONS * 3 - 1);
    expectSameAsFullBuild(s1);
  });

  it("``` を打って後ろ全体がコードブロックになっても、消して戻しても、全体の計算と一致する", () => {
    const pos = LONG.indexOf("## 節 150");
    const s1 = apply(base, { changes: { from: pos, insert: "```\n" }, selection: { anchor: pos + 4 } });
    expectSameAsFullBuild(s1);
    // 節 150 以降の表・画像は、閉じていないコードブロックに飲み込まれる
    expect(widgets(s1).length).toBeLessThan(SECTIONS * 3);
    const s2 = apply(s1, { changes: { from: pos, to: pos + 4 }, selection: { anchor: pos } });
    expectSameAsFullBuild(s2);
    expect(widgets(s2)).toHaveLength(SECTIONS * 3);
  });

  it("いろいろな編集を続けても、差分更新の結果は全体の計算と常に一致する", () => {
    // 再現できる擬似乱数
    let seed = 12345;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const inserts = ["a", "\n", "|", "| x |", "```", "\n```\n", "![[p.png]]", "![](https://e.com/a.png)", "~~~\n", " ", "--- |"];
    let s = base;
    for (let step = 0; step < 60; step++) {
      const len = s.doc.length;
      const kind = rand(4);
      if (kind === 0) {
        s = apply(s, { selection: { anchor: rand(len + 1) } });
      } else if (kind === 1) {
        const from = rand(len);
        const to = Math.min(len, from + rand(30));
        s = apply(s, { changes: { from, to }, selection: { anchor: from } });
      } else {
        const at = rand(len + 1);
        const text = inserts[rand(inserts.length)];
        s = apply(s, { changes: { from: at, insert: text }, selection: { anchor: at + text.length } });
      }
      expectSameAsFullBuild(s);
    }
  });

  it("IME 変換中は付け直さず、確定後に変換したブロックだけ作り直す", () => {
    const cell = LONG.indexOf("e250 |");
    const s0 = apply(base, { selection: { anchor: cell } });
    const n0 = buildStats.blockDecorate;
    const b0 = buildStats.block;
    let s = s0;
    let prev = 0;
    for (const ch of ["ｋ", "か", "かん", "漢"]) {
      s = s.update({
        changes: { from: cell, to: cell + prev, insert: ch },
        selection: { anchor: cell + ch.length },
        userEvent: "input.type.compose",
      }).state;
      prev = ch.length;
    }
    // 変換中に別の表へカーソルが動いても計算し直さない
    s = s.update({ selection: { anchor: LONG.indexOf("| a10 |") + 1 } }).state;
    expect(buildStats.block - b0).toBe(0);
    expect(buildStats.blockDecorate - n0).toBe(0);
    // 確定：変換した表と、カーソルが入った表の 2 つだけ作り直す
    s = settle(s.update({ effects: setComposing.of(false) }).state);
    expect(buildStats.blockDecorate - n0).toBe(2);
    expect(s.doc.toString()).toContain("| d250 | 漢e250 |");
    expectSameAsFullBuild(s);
  });
});
