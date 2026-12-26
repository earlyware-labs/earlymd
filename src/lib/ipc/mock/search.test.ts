// 検索の正規化の規則（docs/contracts/ipc.md の `search`。B3 も同じ規則で実装する）

import { describe, expect, it } from "vitest";
import { ipc, setIpcBackend } from "../ipc";
import { MockBackend } from "./mockBackend";
import { lowerEach, matchedSubstrings, normalizeForSearch, searchTerms, searchUnits } from "./text";

function find(line: string, query: string): string[] {
  return matchedSubstrings(line, searchTerms(query));
}

describe("正規化の単位", () => {
  it("半角カナと濁点・半濁点を 1 つの単位にまとめて合成する", () => {
    expect(normalizeForSearch("ｶﾞｯﾂﾎﾟ").normalized).toBe("ガッツポ");
    // 本文と検索語が同じ規則なので、どちらの向きでも一致する
    expect(find("ｶﾞｲﾄﾞ", "ガイド")).toEqual(["ｶﾞｲﾄﾞ"]);
    expect(find("ガイド", "ｶﾞｲﾄﾞ")).toEqual(["ガイド"]);
    expect(find("カ\u3099ラス", "ガラ")).toEqual(["カ\u3099ラ"]);
  });

  it("合字の一部だけが一致しても、空文字列ではなく合字全体を返す", () => {
    expect(find("ﬀ", "f")).toEqual(["ﬀ", "ﬀ"]);
    expect(find("o\ufb03ce", "office")).toEqual(["o\ufb03ce"]);
    expect(find("o\ufb03ce", "ice")).toEqual(["\ufb03ce"]);
    for (const piece of find("ﬀﬁﬂ ㍿", "f")) {
      expect(piece).not.toBe("");
    }
  });

  it("全角・半角、大文字・小文字を区別しない。語は全角の空白でも分かれる", () => {
    expect(searchTerms("ＡＢＣ　xyz")).toEqual(["abc", "xyz"]);
    expect(find("全角ＡＢＣと Abc", "abc")).toEqual(["ＡＢＣ", "Abc"]);
    expect(find("①②", "1")).toEqual(["①"]);
  });

  it("サロゲートペアの文字を壊さない", () => {
    expect(find("𠮷野家", "野")).toEqual(["野"]);
    expect(find("𠮷野家", "𠮷")).toEqual(["𠮷"]);
  });

  it("正規化後の各文字は、元の単位の範囲に対応する", () => {
    const n = normalizeForSearch("aｶﾞb");
    expect(n.normalized).toBe("aガb");
    expect(n.starts).toEqual([0, 1, 3]);
    expect(n.ends).toEqual([1, 3, 4]);
  });
});

describe("search コマンド（モック）", () => {
  it("半角カナの本文を全角の検索語で探し、原文の一致文字列を返す", async () => {
    const mock = new MockBackend({ root: "C:\\V", files: { "a.md": "ﾃﾞｰﾀﾍﾞｰｽ の話\n", "b.md": "関係ない\n" }, autoIndex: false });
    setIpcBackend(mock);
    await ipc.openVault("C:\\V");
    mock.completeIndexing();
    const result = await ipc.search({ query: "データ", unsaved: [], maxNotes: null });
    expect(result.notes).toEqual([
      {
        path: "a.md",
        matches: [{ at: { line: 1, lineText: "ﾃﾞｰﾀﾍﾞｰｽ の話" }, matched: ["ﾃﾞｰﾀ"], before: null, after: "" }],
      },
    ]);
  });
  it("結果をパスのキーの順（1 文字ずつ小文字にしたコードポイントの順。Rust と同じ）に並べ、上限で打ち切る", async () => {
    const files = { "b.md": "語", "A.md": "語", "c/z.md": "語", "a/b.md": "語", "日本.md": "語", "Ω.md": "語", "none.md": "無し" };
    const mock = new MockBackend({ root: "C:\\V", files, autoIndex: false });
    setIpcBackend(mock);
    await ipc.openVault("C:\\V");
    mock.completeIndexing();
    const all = await ipc.search({ query: "語", unsaved: [], maxNotes: null });
    // `.`（U+002E）は `/`（U+002F）より前。Ω の小文字 ω（U+03C9）は日（U+65E5）より前
    expect(all.notes.map((n) => n.path)).toEqual(["A.md", "a/b.md", "b.md", "c/z.md", "Ω.md", "日本.md"]);
    expect(all.truncated).toBe(false);
    const two = await ipc.search({ query: "語", unsaved: [], maxNotes: 2 });
    expect(two.notes.map((n) => n.path)).toEqual(["A.md", "a/b.md"]);
    expect(two.truncated).toBe(true);
  });
  it("未保存の本文のパスが共通のパス検証に違反すれば invalidPath（検索語が空でも、索引の作成中でも）", async () => {
    const mock = new MockBackend({ root: "C:\\V", files: { "a.md": "needle" }, autoIndex: false });
    setIpcBackend(mock);
    await ipc.openVault("C:\\V");
    const cases: Array<[string, string]> = [
      ["../outside.md", "outsideVault"],
      ["C:/Windows/x.md", "outsideVault"],
      ["/abs.md", "outsideVault"],
      [".obsidian/private.md", "obsidianFolder"],
      ["CON.md", "invalidName"],
      ["a?.md", "invalidName"],
      ["", "vaultRoot"],
    ];
    const check = async () => {
      for (const [path, violation] of cases) {
        for (const query of ["needle", ""]) {
          const unsaved = [
            { path: "a.md", text: "needle" },
            { path, text: "needle" },
          ];
          await expect(ipc.search({ query, unsaved, maxNotes: null })).rejects.toMatchObject({
            detail: { kind: "invalidPath", path, violation },
          });
        }
      }
    };
    await check(); // 索引の作成中
    mock.completeIndexing();
    await check();
    const ok = await ipc.search({ query: "書きかけ", unsaved: [{ path: "a.md", text: "書きかけ" }], maxNotes: null });
    expect(ok.notes.map((n) => n.path)).toEqual(["a.md"]);
  });
});

describe("単位ごとの正規化は、文字列全体の NFKC（と 1 文字ずつの小文字化）と必ず一致する", () => {
  const whole = (text: string) => lowerEach(text.normalize("NFKC"));

  it("後続の結合文字による並べ替え・合成が欠けない", () => {
    // a + U+0315（ccc 232）+ U+0300（ccc 230）：全体の NFKC は à + U+0315
    expect("a\u0315\u0300".normalize("NFKC")).toBe("à\u0315");
    expect(normalizeForSearch("a\u0315\u0300").normalized).toBe("à\u0315");
    expect(find("xa\u0315\u0300y", "à")).toEqual(["a\u0315\u0300"]);
    // 結合文字が 3 つ以上
    for (const text of ["o\u0328\u0304\u0301", "a\u0323\u0302\u0301", "e\u0327\u0306\u0315\u0300"]) {
      expect(normalizeForSearch(text).normalized).toBe(whole(text));
    }
  });

  it("順序の違う正準等価な文字列は同じ結果になり、互いに検索できる", () => {
    const a = "a\u0323\u0302"; // ccc 220, 230
    const b = "a\u0302\u0323";
    expect(normalizeForSearch(a).normalized).toBe(normalizeForSearch(b).normalized);
    expect(normalizeForSearch(a).normalized).toBe("ậ");
    expect(find(`x${a}y`, b)).toEqual([a]);
    expect(find(`x${b}y`, "ậ")).toEqual([b]);
  });

  it("ccc 0 でも前の文字と合成される文字（ハングルの字母・オリヤ文字・半角の濁点）で単位を切らない", () => {
    for (const text of ["\u1100\u1161\u11a8", "\u0b47\u0b3e", "ｶﾞ", "カ\u3099", "\u1100\u1161\u0300\u11a8"]) {
      expect(normalizeForSearch(text).normalized).toBe(whole(text));
    }
    expect(find("\u1100\u1161\u11a8", "각")).toEqual(["\u1100\u1161\u11a8"]);
    expect(find("x\u0b47\u0b3ey", "\u0b4b")).toEqual(["\u0b47\u0b3e"]);
  });

  it("ランダムな文字列でも全体の NFKC と一致し、一致文字列から原文の位置を戻せる", () => {
    // 固定の種の乱数（外部ライブラリは使わない）
    let seed = 20261116;
    const rand = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % n;
    };
    const alphabet = [
      "a", "e", "o", "A", "Σ", "İ", "f", "ﬀ", "ﬃ", "ｶ", "ﾊ", "ﾞ", "ﾟ", "カ", "は", "\u3099", "\u309a",
      "\u0300", "\u0301", "\u0302", "\u0315", "\u0323", "\u0327", "\u0328", "\u0345", "\u0334",
      "\u1100", "\u1161", "\u11a8", "가", "\u0b47", "\u0b3e", "\u0b57", "①", "㍿", "Å", "\u212b",
      "ﬁ", "𠮷", "\u0f73", "\u0f71", "\u0f72", " ", "Ａ", "ｱ",
    ];
    for (let i = 0; i < 3000; i++) {
      let text = "";
      const len = 1 + rand(12);
      for (let k = 0; k < len; k++) {
        text += alphabet[rand(alphabet.length)];
      }
      const n = normalizeForSearch(text);
      expect(n.normalized, JSON.stringify(text)).toBe(whole(text));
      expect(n.starts.length).toBe(n.normalized.length);

      // 正規化後の任意の範囲を検索語にしても、戻した原文は空でなく、それを正規化すると検索語を含む
      if (n.normalized.length === 0) continue;
      const from = rand(n.normalized.length);
      const term = n.normalized.slice(from, from + 1 + rand(3));
      if (term.trim() !== term || term === "") continue;
      const pieces = matchedSubstrings(text, [term]);
      expect(pieces.length, JSON.stringify([text, term])).toBeGreaterThan(0);
      for (const piece of pieces) {
        expect(piece).not.toBe("");
        expect(text.includes(piece)).toBe(true);
        expect(normalizeForSearch(piece).normalized.includes(term), JSON.stringify([text, term, piece])).toBe(true);
      }
    }
  });

  it("単位の境界は原文の範囲として返り、各単位を正規化してつなぐと全体に一致する", () => {
    const text = "Xa\u0315\u0300ｶﾞ\u1100\u1161!";
    const units = searchUnits(text);
    expect(units.map((u) => text.slice(u.start, u.end))).toEqual(["X", "a\u0315\u0300", "ｶﾞ", "\u1100\u1161", "!"]);
    expect(units.map((u) => text.slice(u.start, u.end).normalize("NFKC")).join("")).toBe(text.normalize("NFKC"));
  });
});
