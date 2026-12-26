// 改行コードの保持（S3 から移したテスト）
import { ChangeSet, EditorState, type ChangeSpec } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  LoneCrError,
  applyChangesToOriginal,
  decodeFile,
  docToBodyOffset,
  encodeFile,
  hasLoneCr,
  matchesDoc,
  parseOriginal,
  preferredEol,
  rebase,
  toFileText,
  type Original,
} from "./eol";

// ソースに BOM の文字そのものを書かないよう、文字コードから作る
const BOM = String.fromCharCode(0xfeff);

/** 原文を読み込み、エディタの状態を作る。 */
function open(raw: string): { original: Original; state: EditorState } {
  const original = parseOriginal(raw);
  return { original, state: EditorState.create({ doc: original.docText }) };
}

/** 編集を 1 回行い、新しい状態とその ChangeSet を返す。 */
function edit(state: EditorState, spec: ChangeSpec): { state: EditorState; changes: ChangeSet } {
  const tr = state.update({ changes: spec });
  return { state: tr.state, changes: tr.changes };
}

/** 原文に編集を順に行い、合成した ChangeSet を当てはめてファイルに書く文字列を返す。 */
function saveAfter(raw: string, specs: ChangeSpec[]): string {
  const { original, state: s0 } = open(raw);
  let state = s0;
  let composed = ChangeSet.empty(state.doc.length);
  for (const spec of specs) {
    const r = edit(state, spec);
    state = r.state;
    composed = composed.compose(r.changes);
  }
  const saved = applyChangesToOriginal(original, composed);
  expect(matchesDoc(saved, state.doc.toString())).toBe(true);
  expect(saved.bom).toBe(original.bom);
  return toFileText(saved);
}

describe("読み込み", () => {
  it("改行を LF に揃え、行ごとの改行コードと BOM を記録する", () => {
    const o = parseOriginal(BOM + "a\r\nb\nc\r\n");
    expect(o.bom).toBe(true);
    expect(o.docText).toBe("a\nb\nc\n");
    expect(o.crlfDocPositions).toEqual([1, 5]);
    expect(o.counts).toEqual({ crlf: 2, lf: 1, cr: 0 });
  });

  it("文書上の位置を原文上の位置に変換する（CRLF の途中を指すことは無い）", () => {
    const o = parseOriginal("ab\r\ncd\ne\r\n");
    // 文書 "ab\ncd\ne\n"
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map((p) => docToBodyOffset(o, p))).toEqual([
      0, 1, 2, 4, 5, 6, 7, 8, 10,
    ]);
  });

  it("UTF-8 のバイト列から読み込み、そのまま書き戻すとバイト単位で一致する", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0xe3, 0x81, 0x82, 0x0d, 0x0a, 0x62, 0x0a]);
    const o = decodeFile(bytes);
    expect(o.bom).toBe(true);
    expect(o.docText).toBe("あ\nb\n");
    const saved = applyChangesToOriginal(o, ChangeSet.empty(o.docText.length));
    expect(encodeFile(saved)).toEqual(bytes);
  });

  it("UTF-8 として不正なバイト列は例外になる", () => {
    expect(() => decodeFile(new Uint8Array([0x61, 0xff, 0x62]))).toThrow();
  });
});

describe("変更が無いとき", () => {
  const samples = [
    "",
    BOM,
    "a",
    "\r\n",
    "\n",
    "a\r\nb\nc",
    "a\r\nb\nc\r\n",
    BOM + "# 見出し\r\n\r\n本文😀\n- [ ] 項目\r\n",
    BOM + BOM + "a\r\n", // BOM の後ろの本文が U+FEFF で始まる
  ];
  for (const raw of samples) {
    it(`原文がそのまま返る: ${JSON.stringify(raw)}`, () => {
      const { original } = open(raw);
      const saved = applyChangesToOriginal(original, ChangeSet.empty(original.docText.length));
      expect(toFileText(saved)).toBe(raw);
      // 何かを入れてすぐ消した場合（合成すると空の変更になる）も同じ
      expect(saveAfter(raw, [{ from: 0, insert: "xyz" }, { from: 0, to: 3 }])).toBe(raw);
    });
  }
});

describe("行内の編集", () => {
  it("編集した行以外は改行コードを含めて変わらない", () => {
    const raw = "aaa\r\nbbb\nccc\r\nddd\n";
    // "bbb" の後ろに "X" を挿入（文書 "aaa\nbbb\n..." の位置 7）
    expect(saveAfter(raw, [{ from: 7, insert: "X" }])).toBe("aaa\r\nbbbX\nccc\r\nddd\n");
  });

  it("行の末尾（改行の直前）と次の行の先頭（改行の直後）への挿入", () => {
    const raw = "ab\r\ncd\n";
    expect(saveAfter(raw, [{ from: 2, insert: "X" }])).toBe("abX\r\ncd\n");
    expect(saveAfter(raw, [{ from: 3, insert: "X" }])).toBe("ab\r\nXcd\n");
  });

  it("サロゲートペアや日本語を含む行の置換", () => {
    const raw = "😀あい\r\nう\n";
    // "あ" を "か" に置換（"😀" は 2 単位）
    expect(saveAfter(raw, [{ from: 2, to: 3, insert: "か" }])).toBe("😀かい\r\nう\n");
  });
});

describe("新しく入力された改行", () => {
  it("CRLF が多いノートでは CRLF を使う", () => {
    expect(saveAfter("a\r\nb\r\nc\n", [{ from: 1, insert: "\nX" }])).toBe("a\r\nX\r\nb\r\nc\n");
  });

  it("LF が多いノートでは LF を使う", () => {
    expect(saveAfter("a\nb\nc\r\n", [{ from: 5, insert: "\nX" }])).toBe("a\nb\nc\nX\r\n");
  });

  it("同数・改行が無いときは既定値（LF）、指定があればそれを使う", () => {
    const o = parseOriginal("a\r\nb\n");
    expect(preferredEol(o)).toBe("\n");
    expect(preferredEol(o, "\r\n")).toBe("\r\n");
    expect(preferredEol(parseOriginal("abc"))).toBe("\n");
    const { state } = open("abc");
    const { changes } = edit(state, { from: 3, insert: "\n" });
    const saved = applyChangesToOriginal(parseOriginal("abc"), changes, { fallbackEol: "\r\n" });
    expect(toFileText(saved)).toBe("abc\r\n");
  });

  it("貼り付けた複数行の文字列の改行もすべて多い方に揃える", () => {
    expect(saveAfter("a\r\nb\r\n", [{ from: 2, insert: "x\ny\nz\n" }])).toBe(
      "a\r\nx\r\ny\r\nz\r\nb\r\n",
    );
  });
});

describe("行の分割と結合", () => {
  it("CRLF の行を分割すると、前半に新しい改行、後半に元の CRLF が付く", () => {
    // LF が多いノート
    expect(saveAfter("abcd\r\ne\nf\n", [{ from: 2, insert: "\n" }])).toBe("ab\ncd\r\ne\nf\n");
  });

  it("CRLF の行と LF の行を結合すると、後ろの行の改行コードが残る", () => {
    // "a" と "b" の間の改行（CRLF）を削除
    expect(saveAfter("a\r\nb\nc\r\n", [{ from: 1, to: 2 }])).toBe("ab\nc\r\n");
    // "b" と "c" の間の改行（LF）を削除
    expect(saveAfter("a\r\nb\nc\r\n", [{ from: 3, to: 4 }])).toBe("a\r\nbc\r\n");
  });

  it("Backspace で行頭から前の行に結合する（改行の後ろ側から削除）", () => {
    const raw = "a\r\nb\r\nc\n";
    expect(saveAfter(raw, [{ from: 3, to: 4 }])).toBe("a\r\nbc\n");
  });
});

describe("CRLF をまたぐ範囲の削除", () => {
  it("行の途中から次の行の途中までを消すと、間の CRLF は 2 バイトとも消え、CR が残らない", () => {
    // 文書 "ab\ncd\n"、"b\nc" を削除
    const out = saveAfter("ab\r\ncd\n", [{ from: 1, to: 4 }]);
    expect(out).toBe("ad\n");
    expect(out).not.toContain("\r");
  });

  it("CRLF の直前で終わる削除・直後から始まる削除は CRLF を残す", () => {
    expect(saveAfter("ab\r\ncd\r\n", [{ from: 0, to: 2 }])).toBe("\r\ncd\r\n");
    expect(saveAfter("ab\r\ncd\r\n", [{ from: 3, to: 5 }])).toBe("ab\r\n\r\n");
  });

  it("複数の CRLF をまたぐ削除と、同じ場所への改行入りの挿入", () => {
    // LF が多いノート。文書 "a\nb\nc\nd\ne" の "b\nc\nd" を "X\nY" に置換
    expect(saveAfter("a\r\nb\r\nc\nd\ne\nf\nz", [{ from: 2, to: 7, insert: "X\nY" }])).toBe(
      "a\r\nX\nY\ne\nf\nz",
    );
  });

  it("全体を選択して削除すると空になり、BOM は残る", () => {
    expect(saveAfter(BOM + "a\r\nb\n", [{ from: 0, to: 4 }])).toBe(BOM);
  });
});

describe("末尾の改行", () => {
  it("末尾に改行が無いノートの最後に追記する", () => {
    expect(saveAfter("a\r\nb", [{ from: 3, insert: "c" }])).toBe("a\r\nbc");
  });

  it("末尾に改行が無いノートに改行を足すと多い方の改行コードになる", () => {
    expect(saveAfter("a\r\nb", [{ from: 3, insert: "\n" }])).toBe("a\r\nb\r\n");
  });

  it("末尾の改行（CRLF）を消すと 2 バイトとも消える", () => {
    expect(saveAfter("a\nb\r\n", [{ from: 3, to: 4 }])).toBe("a\nb");
  });

  it("末尾の改行の後ろ（空の最終行）に追記しても元の改行は変わらない", () => {
    expect(saveAfter("a\nb\r\n", [{ from: 4, insert: "c" }])).toBe("a\nb\r\nc");
  });
});

describe("空の文書", () => {
  it("空のファイルに書き込む", () => {
    expect(saveAfter("", [{ from: 0, insert: "a\nb" }])).toBe("a\nb");
  });

  it("BOM だけのファイルに書き込むと BOM が残る", () => {
    expect(saveAfter(BOM, [{ from: 0, insert: "a" }])).toBe(BOM + "a");
  });

  it("改行だけのファイル", () => {
    expect(saveAfter("\r\n", [{ from: 0, insert: "a" }])).toBe("a\r\n");
    expect(saveAfter("\r\n", [{ from: 1, insert: "a" }])).toBe("\r\na");
  });
});

describe("本文中の U+FEFF を BOM と取り違えない", () => {
  it("BOM なしの原文で先頭の文字を消して U+FEFF が先頭に来ても、照合が通り本文を失わない", () => {
    const { original, state: s0 } = open("a" + BOM + "b\r\nc\n");
    expect(original.bom).toBe(false);
    const r = edit(s0, { from: 0, to: 1 });
    const saved = applyChangesToOriginal(original, r.changes);
    expect(saved).toEqual({ bom: false, body: BOM + "b\r\nc\n" });
    expect(matchesDoc(saved, r.state.doc.toString())).toBe(true);
    // 保存後の基準の更新で U+FEFF を BOM として外さない
    const base = rebase(saved);
    expect(base.bom).toBe(false);
    expect(base.docText).toBe(r.state.doc.toString());
  });

  it("原文 'ab\\r\\nc\\n' の先頭の 'a' を削除する", () => {
    expect(saveAfter("ab\r\nc\n", [{ from: 0, to: 1 }])).toBe("b\r\nc\n");
  });

  it("BOM なしの原文の先頭に U+FEFF を貼り付けても、BOM ありにならない", () => {
    const { original, state: s0 } = open("ab\r\nc\n");
    const r = edit(s0, { from: 0, insert: BOM + "x" });
    const saved = applyChangesToOriginal(original, r.changes);
    expect(saved).toEqual({ bom: false, body: BOM + "xab\r\nc\n" });
    expect(matchesDoc(saved, r.state.doc.toString())).toBe(true);
    expect(rebase(saved).docText).toBe(r.state.doc.toString());
  });

  it("BOM ありの原文の先頭に U+FEFF を貼り付けると、BOM と本文の U+FEFF の両方が残る", () => {
    const { original, state: s0 } = open(BOM + "a\n");
    const r = edit(s0, { from: 0, insert: BOM });
    const saved = applyChangesToOriginal(original, r.changes);
    expect(saved).toEqual({ bom: true, body: BOM + "a\n" });
    expect(toFileText(saved)).toBe(BOM + BOM + "a\n");
    expect(matchesDoc(saved, r.state.doc.toString())).toBe(true);
  });

  it("保存して基準を更新した後の編集・保存でも U+FEFF と BOM の有無が保たれる", () => {
    const { original, state: s0 } = open("a" + BOM + "b\r\nc\n");
    const r1 = edit(s0, { from: 0, to: 1 }); // 先頭が U+FEFF になる
    const base = rebase(applyChangesToOriginal(original, r1.changes));
    const r2 = edit(r1.state, { from: 3, insert: "X" }); // "c" の前に挿入
    const saved2 = applyChangesToOriginal(base, r2.changes);
    expect(saved2).toEqual({ bom: false, body: BOM + "b\r\nXc\n" });
    expect(matchesDoc(saved2, r2.state.doc.toString())).toBe(true);
  });
});

describe("複数回の編集（ChangeSet の合成）", () => {
  it("合成した ChangeSet を当てはめた結果と、1 回ずつ保存した結果が一致する", () => {
    const raw = BOM + "one\r\ntwo\nthree\r\nfour\nfive\r\n";
    const specs: ChangeSpec[] = [
      { from: 3, insert: "!" }, // one!
      { from: 5, to: 8, insert: "2\n2" }, // two → 2\n2
      { from: 0, to: 1 }, // 先頭の o を削除
      [
        { from: 10, insert: "[" },
        { from: 15, insert: "]" },
      ],
    ];
    const composedOut = saveAfter(raw, specs);

    // 1 回ずつ保存する（保存のたびに原文を更新する）
    let current = raw;
    for (const spec of specs) current = saveAfter(current, [spec]);
    expect(composedOut).toBe(current);
    // 編集していない行はそのまま
    expect(composedOut.endsWith("\nfive\r\n")).toBe(true);
  });

  it("保存中に追加入力があった場合：保存した分を原文に反映し、残りの変更を次に当てはめる", () => {
    const raw = "a\r\nb\nc\r\n";
    const { original, state: s0 } = open(raw);
    // 保存開始までの変更 C
    const c = edit(s0, { from: 0, insert: "X" });
    // 保存中の追加入力 D（C の後の文書に対する変更）
    const d = edit(c.state, { from: 6, insert: "\nY" });

    // 1 回目の保存：C だけを当てはめる
    const saved1 = applyChangesToOriginal(original, c.changes);
    expect(toFileText(saved1)).toBe("Xa\r\nb\nc\r\n");
    // 保存に成功したら、保存した内容を新しい原文にし、D を当てはめる
    const base2 = rebase(saved1);
    expect(base2.docText).toBe(c.state.doc.toString());
    const saved2 = applyChangesToOriginal(base2, d.changes);
    // 保存に失敗した場合は C と D を合成して元の原文に当てはめる
    const retry = applyChangesToOriginal(original, c.changes.compose(d.changes));
    expect(saved2).toEqual(retry);
    expect(matchesDoc(saved2, d.state.doc.toString())).toBe(true);
  });

  it("ChangeSet の長さが原文と合わないときは例外になる", () => {
    const o = parseOriginal("abc");
    expect(() => applyChangesToOriginal(o, ChangeSet.empty(5))).toThrow(RangeError);
  });
});

describe("単独 CR（古い Mac 形式）", () => {
  it("単独 CR を含む原文を検出する", () => {
    expect(hasLoneCr(parseOriginal("a\rb\nc\r\n"))).toBe(true);
    expect(hasLoneCr(parseOriginal("a\r\nb\nc"))).toBe(false);
    expect(hasLoneCr(parseOriginal("a\r"))).toBe(true);
  });

  it("単独 CR を含む原文には、変更が無くても保存を拒否する（読み取り専用で開く前提）", () => {
    const { original, state } = open("a\r\rX\nb\n");
    expect(() => applyChangesToOriginal(original, ChangeSet.empty(original.docText.length))).toThrow(
      LoneCrError,
    );
    // X だけを消すと、単独 CR を保ったままでは改行の数を保てない
    const r = edit(state, { from: 3, to: 4 });
    expect(() => applyChangesToOriginal(original, r.changes)).toThrow(LoneCrError);
  });

  it("単独 CR が混ざった保存内容は照合で不一致になる", () => {
    expect(matchesDoc({ bom: false, body: "a\rb" }, "a\nb")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// プロパティテスト（固定の種で再現できる乱数を使う）
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// BMP の文字だけを使う（サロゲートペアの途中で切る編集は CodeMirror の通常操作では起きないため除く）。
// 本文中の U+FEFF も混ぜる。
const CHARS = ["a", "b", "#", " ", "あ", "漢", "-", "[", BOM];

function randomText(rnd: () => number, maxLen: number, newlineRate: number): string {
  const n = Math.floor(rnd() * (maxLen + 1));
  let s = "";
  for (let i = 0; i < n; i++) {
    s += rnd() < newlineRate ? "\n" : (CHARS[Math.floor(rnd() * CHARS.length)] ?? "a");
  }
  return s;
}

function randomOriginal(rnd: () => number, withLoneCr: boolean): string {
  const lines = Math.floor(rnd() * 12);
  let s = rnd() < 0.3 ? BOM : "";
  for (let i = 0; i < lines; i++) {
    s += randomText(rnd, 6, 0);
    const r = rnd();
    s += withLoneCr && r < 0.15 ? "\r" : r < 0.55 ? "\r\n" : "\n";
  }
  if (rnd() < 0.5) s += randomText(rnd, 6, 0); // 末尾に改行が無い場合
  return s;
}

function randomSpec(rnd: () => number, docLength: number): ChangeSpec {
  const a = Math.floor(rnd() * (docLength + 1));
  const b = Math.floor(rnd() * (docLength + 1));
  const kind = rnd();
  const from = Math.min(a, b);
  const to = Math.max(a, b);
  if (kind < 0.35) return { from: a, insert: randomText(rnd, 4, 0.3) };
  if (kind < 0.7) return { from, to };
  return { from, to, insert: randomText(rnd, 4, 0.3) };
}

/** 原文の 1 行（改行コードを含む）の、文書上の範囲 [start, end)。 */
function docLines(o: Original): Array<{ start: number; end: number }> {
  const res: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i < o.docText.length; i++) {
    if (o.docText[i] === "\n") {
      res.push({ start, end: i + 1 });
      start = i + 1;
    }
  }
  res.push({ start, end: o.docText.length });
  return res;
}

describe("プロパティテスト：ランダムな編集", () => {
  it("変更していない行は改行コードを含めて 1 文字も変わらない（CRLF・LF の混在）", () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const rnd = mulberry32(seed);
      const raw = randomOriginal(rnd, false);
      const { original, state: s0 } = open(raw);
      let state = s0;
      let composed = ChangeSet.empty(state.doc.length);
      const steps = 1 + Math.floor(rnd() * 5);
      for (let i = 0; i < steps; i++) {
        const r = edit(state, randomSpec(rnd, state.doc.length));
        state = r.state;
        composed = composed.compose(r.changes);
      }
      const saved = applyChangesToOriginal(original, composed);
      const ctx = `seed=${seed} raw=${JSON.stringify(raw)} out=${JSON.stringify(saved)}`;

      // 1) 保存した内容を読み直すとエディタの文書と一致する（単独 CR も生じない）
      expect(matchesDoc(saved, state.doc.toString()), ctx).toBe(true);
      // 2) BOM の有無は変わらない
      expect(saved.bom, ctx).toBe(original.bom);

      // 3) 変更が触れていない行は、原文と同じ文字列（改行コードを含む）が対応する位置にある
      const base = rebase(saved);
      for (const { start, end } of docLines(original)) {
        let touched = false;
        composed.iterChangedRanges((fromA, toA) => {
          if (fromA < end && toA > start) touched = true; // 範囲が重なる
          if (fromA === toA && fromA > start && fromA < end) touched = true; // 行の内側への挿入
        });
        if (touched) continue;
        const newStart = composed.mapPos(start, 1);
        const newEnd = newStart + (end - start);
        const before = original.body.slice(
          docToBodyOffset(original, start),
          docToBodyOffset(original, end),
        );
        const after = base.body.slice(docToBodyOffset(base, newStart), docToBodyOffset(base, newEnd));
        expect(after, `${ctx} line=[${start},${end})`).toBe(before);
      }

      // 4) 変更が無ければ原文とバイト単位で一致する
      if (composed.empty) expect(encodeFile(saved), ctx).toEqual(new TextEncoder().encode(raw));
    }
  });

  it("途中で保存を挟んでも、まとめて保存した結果と一致する", () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const rnd = mulberry32(seed * 7919);
      const raw = randomOriginal(rnd, false);
      let { original: base, state } = open(raw);
      const first = base;
      // 新しい改行の改行コードは開いたときに決めて固定する
      const eol = preferredEol(first);
      let pending = ChangeSet.empty(state.doc.length);
      let all = ChangeSet.empty(state.doc.length);
      const steps = 2 + Math.floor(rnd() * 6);
      for (let i = 0; i < steps; i++) {
        const r = edit(state, randomSpec(rnd, state.doc.length));
        state = r.state;
        pending = pending.compose(r.changes);
        all = all.compose(r.changes);
        if (rnd() < 0.4) {
          base = rebase(applyChangesToOriginal(base, pending, { eol }));
          expect(base.docText).toBe(state.doc.toString());
          pending = ChangeSet.empty(state.doc.length);
        }
      }
      const incremental = applyChangesToOriginal(base, pending, { eol });
      const ctx = `seed=${seed} raw=${JSON.stringify(raw)}`;
      expect(matchesDoc(incremental, state.doc.toString()), ctx).toBe(true);
      expect(incremental, ctx).toEqual(applyChangesToOriginal(first, all, { eol }));
    }
  });

  it("単独 CR を含む原文は必ず検出され、保存を拒否する", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const rnd = mulberry32(seed * 104729);
      const raw = randomOriginal(rnd, true);
      const { original, state } = open(raw);
      const ctx = `seed=${seed} raw=${JSON.stringify(raw)}`;
      const loneCr = /\r(?!\n)/.test(raw);
      expect(hasLoneCr(original), ctx).toBe(loneCr);
      const r = edit(state, randomSpec(rnd, state.doc.length));
      if (loneCr) {
        expect(() => applyChangesToOriginal(original, r.changes), ctx).toThrow(LoneCrError);
      } else {
        const saved = applyChangesToOriginal(original, r.changes);
        expect(matchesDoc(saved, r.state.doc.toString()), ctx).toBe(true);
      }
    }
  });
});
