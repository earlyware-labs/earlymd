// 検索結果の位置の探し直し（E3。契約 frontend.md 3.1・3.7 の 7、ipc.md 3.3・search の規則）。
import { describe, expect, it } from "vitest";
import type { RevealTarget } from "../../editor/api";
import { MockBackend } from "../../ipc/mock/mockBackend";
import { findNormalized, lineSegments, locateMatch, normalizeForMatch, queryTerms } from "./locate";

function slice(text: string, target: RevealTarget): string {
  if ("line" in target) throw new Error(`範囲になっていません：line ${target.line}`);
  return text.slice(target.from, target.to);
}

describe("locateMatch", () => {
  const text = "# 見出し\n前の行\n全角ＡＢＣと半角ｶﾞｲﾄﾞの説明\n後の行";

  it("行の中で一致文字列（原文の字形）を探し、その範囲を返す", () => {
    const at = { line: 3, lineText: "全角ＡＢＣと半角ｶﾞｲﾄﾞの説明" };
    const r = locateMatch(text, at, ["ｶﾞｲﾄﾞ"], "ガイド");
    expect(slice(text, r)).toBe("ｶﾞｲﾄﾞ");
    expect(r).toEqual({ from: text.indexOf("ｶﾞｲﾄﾞ"), to: text.indexOf("ｶﾞｲﾄﾞ") + "ｶﾞｲﾄﾞ".length });
  });

  it("検索の後に上へ行が足されても、行の文字列が同じ近くの行を探す", () => {
    const edited = `追加1\n追加2\n${text}`;
    const r = locateMatch(edited, { line: 3, lineText: "全角ＡＢＣと半角ｶﾞｲﾄﾞの説明" }, ["ＡＢＣ"], "abc");
    expect(slice(edited, r)).toBe("ＡＢＣ");
    expect(edited.slice(0, "from" in r ? r.from : 0).split("\n").length).toBe(5);
  });

  it("一致文字列が行に無ければ（編集された）、検索語を NFKC で比べて探す", () => {
    const edited = "# 見出し\n前の行\n書き換えた行：ｇｕｉｄｅ と ガイド\n後の行";
    const r = locateMatch(edited, { line: 3, lineText: "元の行 GUIDE" }, ["GUIDE"], "Guide");
    // 原文の GUIDE は無いが、NFKC と小文字化で ｇｕｉｄｅ と一致する
    expect(slice(edited, r)).toBe("ｇｕｉｄｅ");
    const r2 = locateMatch(edited, { line: 3, lineText: "元の行 ｶﾞｲﾄﾞ" }, ["ｶﾞｲﾄﾞ"], "zzz");
    // matched（ｶﾞｲﾄﾞ）を NFKC にした「ガイド」で見つかる
    expect(slice(edited, r2)).toBe("ガイド");
  });

  it("どれも見つからなければ行の先頭へ（行が無くなっていれば元の行番号）", () => {
    expect(locateMatch(text, { line: 2, lineText: "違う" }, ["無い"], "無い")).toEqual({ line: 2 });
    expect(locateMatch("a", { line: 9, lineText: "x" }, ["x"], "x")).toEqual({ line: 9 });
  });

  it("複数の一致文字列は先頭のものを優先する", () => {
    const t = "abc ABC";
    expect(locateMatch(t, { line: 1, lineText: t }, ["ABC", "abc"], "abc")).toEqual({ from: 4, to: 7 });
  });

  it("モックの search の結果（matched）から、全角・半角の違う一致の位置へ移動できる", async () => {
    const body = "一行目\r\n二行目は ﾃｽﾄ と ＴＥＳＴ\r\n三行目 oﬃce\r\n";
    const mock = new MockBackend({ root: "C:\\v", files: { "a.md": body }, autoIndex: false });
    await mock.invoke("open_vault", { path: "C:\\v" });
    mock.completeIndexing();
    // エディタの文書は改行を LF に揃えたもの
    const doc = body.replace(/\r\n/g, "\n");
    for (const [query, expected] of [
      ["テスト", "ﾃｽﾄ"],
      ["test", "ＴＥＳＴ"],
      ["office", "oﬃce"],
      ["ffi", "ﬃ"],
    ] as const) {
      const r = await mock.invoke("search", { query, unsaved: [], maxNotes: null });
      const m = r.notes[0]?.matches[0];
      if (!m) throw new Error(`一致がありません：${query}`);
      expect(slice(doc, locateMatch(doc, m.at, m.matched, query))).toBe(expected);
    }
  });
});

describe("findNormalized", () => {
  it("正規化すると一致する最初の最小の範囲を原文で返す", () => {
    expect(findNormalized("xxＡＢＣyyabc", "abc")).toEqual({ from: 2, to: 5 });
    expect(findNormalized("ｶﾞｲﾄﾞ", "ガイド")).toEqual({ from: 0, to: 5 });
    expect(findNormalized("oﬃce", "ff")).toEqual({ from: 1, to: 2 });
    expect(findNormalized("abc", "d")).toBeNull();
    expect(findNormalized("abc", "")).toBeNull();
  });

  it("サロゲートペアを分けない", () => {
    const line = "😀ＡＢ😀";
    const r = findNormalized(line, "ab");
    expect(r && line.slice(r.from, r.to)).toBe("ＡＢ");
  });

  it("大文字・小文字を区別しない（語末の Σ も 1 文字ずつ小文字にする）", () => {
    expect(normalizeForMatch("ΟΔΟΣ")).toBe("οδοσ");
    expect(queryTerms("Ａ　ｂ  C")).toEqual(["a", "b", "c"]);
  });
});

describe("lineSegments", () => {
  it("一致した部分とそれ以外に分ける（重なりは前のもの）", () => {
    expect(lineSegments("abcabc", ["bc", "c"])).toEqual([
      { text: "a", hit: false },
      { text: "bc", hit: true },
      { text: "a", hit: false },
      { text: "bc", hit: true },
    ]);
  });

  it("長い行は最初の一致の前後だけを残して「…」を付ける", () => {
    const line = `${"x".repeat(300)}HIT${"y".repeat(300)}`;
    const segs = lineSegments(line, ["HIT"], 100);
    expect(segs[0]).toEqual({ text: "…", hit: false });
    expect(segs[segs.length - 1]).toEqual({ text: "…", hit: false });
    expect(segs.some((s) => s.hit && s.text === "HIT")).toBe(true);
    const shown = segs.slice(1, -1).map((s) => s.text).join("");
    expect(shown.length).toBe(100);
  });

  it("一致が無ければ行をそのまま返す", () => {
    expect(lineSegments("<b>タグ</b>", [])).toEqual([{ text: "<b>タグ</b>", hit: false }]);
  });
});

describe("結合文字・ハングルの字母（契約の正規化の単位で原文の範囲に戻す）", () => {
  it("一致文字列が消えた後の探し直しで、結合文字で合成された文字の一部を選ばない", () => {
    const text = "xxå a"; // 表示は xxå a
    expect(locateMatch(text, { line: 1, lineText: "Ａ" }, ["Ａ"], "a")).toEqual({ from: 5, to: 6 });
  });

  it("合成された文字に一致したら、結合文字を含めた範囲を返す", () => {
    expect(findNormalized("xxå a", "å")).toEqual({ from: 2, to: 4 });
    // 複数の結合文字（ccc の違うもの）を 1 つの単位として扱う
    expect(findNormalized("zà̕z", "à")).toEqual({ from: 1, to: 4 });
    // 結合文字の順序が違う正準等価な文字列
    expect(findNormalized("ậ", normalizeForMatch("ậ"))).toEqual({ from: 0, to: 3 });
  });

  it("ハングルの字母の並びを合成した音節で探し、字母の途中で切らない", () => {
    const line = "x각 y"; // ᄀ + ᅡ + ᆨ ＝ 각
    expect(findNormalized(line, "각")).toEqual({ from: 1, to: 4 });
    expect(findNormalized(line, "가")).toBeNull();
    expect(locateMatch(line, { line: 1, lineText: "古い行" }, ["消えた語"], "각")).toEqual({ from: 1, to: 4 });
  });

  it("半角の濁点は直前の文字と同じ単位にする", () => {
    expect(findNormalized("ｶﾞｲﾄﾞ", "ド")).toEqual({ from: 3, to: 5 });
  });
});
