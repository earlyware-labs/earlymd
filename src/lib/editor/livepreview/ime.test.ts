import { describe, expect, it } from "vitest";
import { blockField, buildStats, imeComposing, setComposing } from ".";
import { dump, stateOf } from "../testing/helpers";

const TABLE = "| 名前 | 説明 |\n| --- | --- |\n| りんご | 赤い |";
const DOC = `段落\n\n${TABLE}\n\n後`;
const tFrom = DOC.indexOf("| 名前");
const hasTableWidget = (s: ReturnType<typeof stateOf>) =>
  dump(s.field(blockField).decorations, s).some((x) => x.kind === "widget" && x.from === tFrom);

describe("IME 変換中の更新停止（状態の側）", () => {
  it("compose の入力で変換中になり、setComposing(false) が来るまで変換中のまま", () => {
    const s0 = stateOf(DOC, 0);
    expect(s0.field(imeComposing)).toBe(false);
    const s1 = s0.update({ changes: { from: 0, insert: "か" }, userEvent: "input.type.compose.start" }).state;
    expect(s1.field(imeComposing)).toBe(true);
    // 変換中に来る、userEvent の無い選択範囲だけの更新でも変換中のまま
    const s2 = s1.update({ selection: { anchor: 1 } }).state;
    expect(s2.field(imeComposing)).toBe(true);
    const s3 = s2.update({ effects: setComposing.of(false) }).state;
    expect(s3.field(imeComposing)).toBe(false);
  });

  it("変換中は表の中にカーソルが移っても装飾を計算し直さず、確定後にまとめて更新する", () => {
    const s0 = stateOf(DOC, 0);
    expect(hasTableWidget(s0)).toBe(true);
    const before = buildStats.block;
    // 変換中の変更（段落に「か」を入力）と、変換中の選択範囲の移動
    const s1 = s0.update({ changes: { from: 0, insert: "か" }, userEvent: "input.type.compose.start" }).state;
    const s2 = s1.update({ selection: { anchor: DOC.indexOf("りんご") + 1 } }).state;
    expect(buildStats.block).toBe(before);
    // 位置だけずれて、表の部品はそのまま
    expect(dump(s2.field(blockField).decorations, s2).some((x) => x.kind === "widget" && x.from === tFrom + 1)).toBe(true);
    // 確定
    const s3 = s2.update({ effects: setComposing.of(false) }).state;
    expect(buildStats.block).toBe(before + 1);
    expect(dump(s3.field(blockField).decorations, s3).some((x) => x.kind === "widget")).toBe(false);
  });

  it("表のセル内で変換中：記法表示のまま変わらず、確定後も記法表示", () => {
    const cell = DOC.indexOf("赤い");
    const s0 = stateOf(DOC, cell);
    expect(hasTableWidget(s0)).toBe(false);
    const before = dump(s0.field(blockField).decorations, s0);
    let s = s0;
    let prevLen = 0;
    for (const ch of ["ｓ", "す", "すご", "凄"]) {
      // 変換中の文字が入れ替わっていく様子を模擬
      s = s.update({
        changes: { from: cell, to: cell + prevLen, insert: ch },
        selection: { anchor: cell + ch.length },
        userEvent: "input.type.compose",
      }).state;
      prevLen = ch.length;
    }
    const during = dump(s.field(blockField).decorations, s);
    expect(during.map((d) => d.kind)).toEqual(before.map((d) => d.kind));
    const after = s.update({ effects: setComposing.of(false) }).state;
    expect(after.doc.toString()).toContain("| りんご | 凄赤い |");
    expect(dump(after.field(blockField).decorations, after).some((x) => x.kind === "widget" && x.from === tFrom)).toBe(false);
  });
});
