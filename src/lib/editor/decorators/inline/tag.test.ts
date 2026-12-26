// `#タグ` の規則が Rust の索引（設計書 11.2、src-tauri/src/index/parse/tests.rs のタグのテスト）と同じであることを確かめる。
// 各ケースは Rust のテスト（関数名を併記）と同じ入力・同じ結果にしてある。
import { describe, expect, it } from "vitest";
import { buildInlineDecorations } from "../../livepreview";
import { d2State, marked } from "./testing";

/** 本文のタグの名前（`#` を除く）を現れた順に返す。 */
function tagNames(text: string): string[] {
  return marked(d2State(text, 0), "cm-lp-tag").map((t) => t.slice(1));
}

describe("本文のタグ（Rust の索引と同じ規則）", () => {
  it("body_tags：日本語・/・_・-・数字の混在。数字だけ（全角を含む）はタグにしない。全角空白の後も始まり", () => {
    const text = "#日本語 本文 #仕事/会議 #a_b-c #タグ123 #123 #１２３ #2024年　#全角空白の後";
    expect(tagNames(text)).toEqual(["日本語", "仕事/会議", "a_b-c", "タグ123", "2024年", "全角空白の後"]);
  });

  it("tag_ranges_include_hash：範囲は # を含み、句読点で終わる", () => {
    expect(marked(d2State("あ #タグ。終わり", 0), "cm-lp-tag")).toEqual(["#タグ"]);
  });

  it("hash_that_is_not_a_tag：直前が文字・URL の断片・エスケープ・記号だけ・# の連続", () => {
    expect(tagNames("a#b https://example.com/#frag \\#esc # ## #! #-")).toEqual(["-"]);
  });

  it("tag_after_emphasis_marker：強調の記号の直後", () => {
    expect(tagNames("**#強調** _#下線_")).toEqual(["強調", "下線"]);
  });

  it("tags_in_link_text_are_ignored：リンク・Wiki リンク・画像の中", () => {
    expect(tagNames("[#a](x.md) [[n|#b]] ![#c](i.png)")).toEqual([]);
  });

  it("tag_at_line_start_is_not_heading：行頭の #タグ は見出しではない。#5 はタグでない", () => {
    expect(tagNames("#タグ\n# 見出し\n#5\n")).toEqual(["タグ"]);
  });

  it("tags_in_html_are_ignored：HTML ブロックの中", () => {
    expect(tagNames("<div>\n#html\n</div>\n")).toEqual([]);
  });

  it("コード・数式・コードブロックの中は対象外（11.2 の除外範囲）", () => {
    expect(tagNames("`#a` $#b$ と\n\n```\n#c\n```\n\n    #d\n")).toEqual([]);
  });

  it("見出し・表のセル・タスク・引用・リストの中の文字列は対象", () => {
    const text = "# 見出し #h\n\n| #a | b |\n| - | - |\n\n- [ ] #todo\n\n> #引用\n\n- #項目\n";
    expect(tagNames(text)).toEqual(["h", "a", "todo", "引用", "項目"]);
  });

  it("フロントマターの中の # は本文のタグにしない", () => {
    expect(tagNames("---\ntitle: x #y\n---\n#本文")).toEqual(["本文"]);
  });

  it("インラインの HTML の直後（文字列の部分の先頭）は始まりになる", () => {
    expect(tagNames("<b>#a</b> x<i>#b</i>")).toEqual(["a", "b"]);
  });

  it("エスケープの後ろの # は始まりにならない", () => {
    expect(tagNames("\\*#n \\##m")).toEqual([]);
  });

  it("サロゲートペアの文字（𠮷）もタグの文字。直前が 𠮷 の # は始まりにならない", () => {
    expect(tagNames("#𠮷野家 𠮷#x")).toEqual(["𠮷野家"]);
  });

  it("タグは記号を隠さず、カーソル行でも見た目を付けたまま", () => {
    const s = d2State("本文 #タグ", 2);
    expect(marked(s, "cm-lp-tag")).toEqual(["#タグ"]);
  });
});

describe("表示範囲だけを計算する（空行の無い長い段落・長い 1 行）", () => {
  /** 指定の表示範囲で計算したタグの範囲 */
  function tagsIn(s: ReturnType<typeof d2State>, from: number, to: number): [number, number][] {
    const set = buildInlineDecorations(s, [{ from, to }]);
    const out: [number, number][] = [];
    for (let it = set.iter(); it.value; it.next()) {
      if ((it.value.spec as { class?: string }).class === "cm-lp-tag") out.push([it.from, it.to]);
    }
    return out;
  }

  it("1 万行の段落でも、表示範囲の分だけを計算する", () => {
    const doc = Array<string>(10000).fill("text #tag").join("\n") + "\n\nend";
    const s = d2State(doc, doc.length);
    const tags = tagsIn(s, 0, 50);
    expect(tags.length).toBeGreaterThan(0);
    expect(tags.length).toBeLessThanOrEqual(6);
    expect(tags.every(([, t]) => t <= 60)).toBe(true);
    // 段落の途中の範囲でも同じ
    const mid = doc.length / 2;
    const midTags = tagsIn(s, mid, mid + 50);
    expect(midTags.length).toBeLessThanOrEqual(6);
    expect(midTags.every(([f, t]) => t >= mid && f <= mid + 60)).toBe(true);
  });

  it("折り返される長い 1 行でも、表示範囲の分だけを計算し、境界をまたぐタグは丸ごと含める", () => {
    const doc = "語 #タグ名 ".repeat(20000) + "\n\nend";
    const s = d2State(doc, doc.length);
    const at = doc.indexOf("#タグ名", 50000);
    // 範囲の始まりがタグの途中（`#タ|グ名`）、終わりもタグの途中
    const end = doc.indexOf("#タグ名", at + 30) + 2;
    const tags = tagsIn(s, at + 2, end);
    expect(tags[0]).toEqual([at, at + 4]);
    expect(tags.at(-1)).toEqual([end - 2, end + 2]);
    expect(tags.length).toBeLessThanOrEqual(6);
  });

  it("表示範囲で切った結果は、全体を走査した結果のうち表示範囲にかかるものと同じ", () => {
    const line = "前 #a **#強調**_#下線_ `#code` [#l](x.md) \\#esc a#b <b>#h</b> #数字123 #123 #𠮷 ~~#消~~";
    const doc = Array<string>(300).fill(line).join("\n") + "\n\nend";
    const s = d2State(doc, doc.length);
    const all = tagsIn(s, 0, doc.length);
    // 1 行に #a・#強調・#下線・#h・#数字123・#𠮷・#消 の 7 つ
    expect(tagNames(line)).toEqual(["a", "強調", "下線", "h", "数字123", "𠮷", "消"]);
    expect(all.length).toBe(300 * 7);
    for (let from = 0; from < 3000; from += 7) {
      for (const len of [1, 5, 23]) {
        const to = from + len;
        expect(tagsIn(s, from, to), `${from}〜${to}`).toEqual(all.filter(([f, t]) => f < to && t > from));
      }
    }
  });
});
