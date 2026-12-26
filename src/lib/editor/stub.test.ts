import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { StubEditorController } from "./stub";
import { getEditor, setEditor } from "./controller";
import type { EditorEvent } from "./api";
import { DocumentsStore } from "../stores/documents.svelte";
import { collectUnsavedTexts } from "../stores/unsaved";

/** null でないことを確かめて返す（non-null assertion の代わり）。 */
function must<T>(v: T | null): T {
  if (v === null) throw new Error("null です");
  return v;
}

function setup() {
  const ed = new StubEditorController();
  const events: EditorEvent[] = [];
  ed.subscribe((e) => events.push(e));
  return { ed, events };
}

describe("StubEditorController", () => {
  it("開く・前面に出す・本文を取り出す（改行は LF に揃える）", () => {
    const { ed, events } = setup();
    ed.openDocument("d1", { path: "a.md", text: "一行目\r\n二行目\n", readOnly: false });
    expect(ed.hasDocument("d1")).toBe(true);
    expect(ed.getText("d1")).toBe("一行目\n二行目\n");
    expect(ed.shownDocId).toBeNull();
    ed.showDocument("d1");
    expect(ed.shownDocId).toBe("d1");
    expect(events[0]).toEqual({ type: "shown", docId: "d1" });
    expect(ed.getCursor()).toEqual({ line: 1, column: 1 });
    expect(ed.getText("none")).toBeNull();
  });

  it("編集を当てはめると、変更前の文書に対する ChangeSet を通知する", () => {
    const { ed, events } = setup();
    const before = "[[古い名前]] と [[古い名前|表示]]";
    ed.openDocument("d1", { path: "a.md", text: before, readOnly: false });
    const r = ed.applyEdits("d1", [
      { from: 13, to: 17, insert: "新しい名前", expect: "古い名前" },
      { from: 2, to: 6, insert: "新しい名前", expect: "古い名前" },
    ]);
    expect(r).toEqual({ ok: true });
    expect(ed.getText("d1")).toBe("[[新しい名前]] と [[新しい名前|表示]]");
    const change = events.find((e) => e.type === "change");
    if (change?.type !== "change") throw new Error("change が通知されていない");
    expect(change.origin).toBe("api");
    expect(change.changes.apply(Text.of([before])).toString()).toBe(ed.getText("d1"));
  });

  it("expect が一致しない・範囲が重なる・変換中・読み取り専用・開いていないときは何も変えない", () => {
    const { ed, events } = setup();
    ed.openDocument("d1", { path: "a.md", text: "abcdef", readOnly: false });
    ed.openDocument("ro", { path: "b.md", text: "x", readOnly: true });
    expect(ed.applyEdits("d1", [{ from: 0, to: 1, insert: "z", expect: "b" }])).toEqual({ ok: false, reason: "mismatch" });
    expect(
      ed.applyEdits("d1", [
        { from: 0, to: 3, insert: "" },
        { from: 2, to: 4, insert: "" },
      ]),
    ).toEqual({ ok: false, reason: "invalid-range" });
    expect(ed.applyEdits("d1", [{ from: 5, to: 9, insert: "" }])).toEqual({ ok: false, reason: "invalid-range" });
    expect(ed.applyEdits("ro", [{ from: 0, to: 1, insert: "y" }])).toEqual({ ok: false, reason: "read-only" });
    expect(ed.applyEdits("none", [])).toEqual({ ok: false, reason: "not-open" });
    ed.showDocument("d1");
    ed.simulateComposition("d1", true);
    expect(ed.isComposing("d1")).toBe(true);
    expect(ed.applyEdits("d1", [{ from: 0, to: 0, insert: "z" }])).toEqual({ ok: false, reason: "composing" });
    ed.simulateComposition("d1", false);
    expect(ed.getText("d1")).toBe("abcdef");
    expect(events.some((e) => e.type === "change")).toBe(false);
    expect(events.filter((e) => e.type === "composition").map((e) => e.type === "composition" && e.composing)).toEqual([
      true,
      false,
    ]);
  });

  it("前面に出ていないノートにも編集を当てはめられる", () => {
    const { ed } = setup();
    ed.openDocument("d1", { path: "a.md", text: "前面", readOnly: false });
    ed.openDocument("d2", { path: "b.md", text: "裏", readOnly: false });
    ed.showDocument("d1");
    expect(ed.applyEdits("d2", [{ from: 1, to: 1, insert: "側" }])).toEqual({ ok: true });
    expect(ed.getText("d2")).toBe("裏側");
    expect(ed.shownDocId).toBe("d1");
  });

  it("指定行・範囲へ移動すると、そのノートを前面に出してカーソルを置く", () => {
    const { ed } = setup();
    ed.openDocument("d1", { path: "a.md", text: "1\n2\n三行目の文字", readOnly: false });
    expect(ed.reveal("d1", { line: 3 })).toBe(true);
    expect(ed.shownDocId).toBe("d1");
    expect(ed.getCursor()).toEqual({ line: 3, column: 1 });
    ed.reveal("d1", { from: 8, to: 10 });
    expect(ed.getCursor()).toEqual({ line: 3, column: 7 }); // カーソルは選択範囲の終わり（to）
    expect(ed.reveal("d1", { line: 99 })).toBe(true);
    expect(ed.getCursor()).toEqual({ line: 3, column: 1 });
    expect(ed.reveal("none", { line: 1 })).toBe(false);
    expect(ed.revealLog).toHaveLength(3);
    expect(ed.focused).toBe(true);
  });

  it("利用者の入力は origin user、差し替えは origin reload で通知する", () => {
    const { ed, events } = setup();
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.simulateInput("d1", [{ from: 3, to: 3, insert: "d" }]);
    ed.replaceDocument("d1", { text: "外部\r\nの内容", readOnly: false });
    const origins = events.flatMap((e) => (e.type === "change" ? [e.origin] : []));
    expect(origins).toEqual(["user", "reload"]);
    expect(ed.getText("d1")).toBe("外部\nの内容");
  });

  it("読み込み直しで、編集できる⇔読み取り専用を両方向に切り替える", () => {
    const { ed, events } = setup();
    ed.openDocument("d1", { path: "a.md", text: "abc", readOnly: false });
    ed.showDocument("d1");
    ed.simulateComposition("d1", true);
    ed.replaceDocument("d1", { text: "単独CR", readOnly: true });
    expect(ed.isReadOnly("d1")).toBe(true);
    expect(ed.isComposing("d1")).toBe(false); // 変換は打ち切る
    expect(events.at(-4)).toEqual({ type: "composition", docId: "d1", composing: false });
    expect(ed.applyEdits("d1", [{ from: 0, to: 0, insert: "x" }])).toEqual({ ok: false, reason: "read-only" });
    expect(() => ed.simulateInput("d1", [{ from: 0, to: 0, insert: "x" }])).toThrow();
    ed.replaceDocument("d1", { text: "直った", readOnly: false });
    expect(ed.isReadOnly("d1")).toBe(false);
    expect(ed.applyEdits("d1", [{ from: 3, to: 3, insert: "！" }])).toEqual({ ok: true });
    expect(ed.getText("d1")).toBe("直った！");
  });

  it("アウトラインはコードブロックの中の # を拾わない", () => {
    const { ed } = setup();
    ed.openDocument("d1", {
      path: "a.md",
      text: "# 見出し1\n本文\n```\n# コメント\n```\n## 見出し2 ##\n#タグ",
      readOnly: false,
    });
    expect(ed.getOutline("d1")).toEqual([
      { level: 1, text: "見出し1", line: 1, from: 0 },
      { level: 2, text: "見出し2", line: 6, from: 25 },
    ]);
  });

  it("閉じる・パスの付け替え・ソース表示・装飾の作り直し", () => {
    const { ed, events } = setup();
    ed.openDocument("d1", { path: "a.md", text: "", readOnly: false });
    ed.showDocument("d1");
    ed.setDocumentPath("d1", "b/a.md");
    expect(ed.getPath("d1")).toBe("b/a.md");
    ed.setSourceMode(true);
    expect(ed.sourceMode).toBe(true);
    ed.refreshDecorations();
    expect(ed.refreshCount).toBe(1);
    ed.closeDocument("d1");
    expect(ed.hasDocument("d1")).toBe(false);
    expect(ed.shownDocId).toBeNull();
    expect(events.at(-1)).toEqual({ type: "shown", docId: null });
    expect(ed.getCursor()).toBeNull();
  });
});

describe("契約どうしのつながり", () => {
  it("getEditor は既定でスタブを返し、setEditor で差し替えられる", () => {
    const original = getEditor();
    expect(original).toBeInstanceOf(StubEditorController);
    const other = new StubEditorController();
    setEditor(other);
    expect(getEditor()).toBe(other);
    setEditor(original);
  });

  it("変更通知で版番号を増やし（E6 の役割の最小形）、未保存の本文を検索用に集められる", () => {
    const ed = new StubEditorController();
    const docs = new DocumentsStore();
    const fingerprint = { modified: "0", size: 0, sha256: "" };
    for (const [id, path] of [
      ["d1", "a.md"],
      ["d2", "b.md"],
    ] as const) {
      docs.register(id, { path, text: "", fingerprint, eol: { crlf: 0, lf: 1, loneCr: 0 }, bom: false, readOnly: null });
      ed.openDocument(id, { path, text: "本文", readOnly: false });
    }
    ed.subscribe((e) => {
      if (e.type === "change" && e.origin !== "reload") docs.markEdited(e.docId);
    });
    ed.simulateInput("d2", [{ from: 2, to: 2, insert: "を追加" }]);
    expect(must(docs.get("d2")).editVersion).toBe(1);
    expect(collectUnsavedTexts(docs, ed)).toEqual([{ path: "b.md", text: "本文を追加" }]);
  });
});
