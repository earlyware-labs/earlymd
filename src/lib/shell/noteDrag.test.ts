import { describe, expect, it } from "vitest";
import { TAB_DRAG_TYPE, TAB_NOTE_DRAG_TYPE, tabNoteSource, type TabNoteLookup } from "./noteDrag.svelte";

// タブからツリーへのドラッグの判別（FX3）
const lookup: TabNoteLookup = {
  pathOf: (docId) => ({ "doc-1": "仕事/会議.md", "doc-2": "読み込み中.md", "doc-3": "" })[docId] ?? null,
  isLoaded: (docId) => docId !== "doc-2",
};

describe("tabNoteSource（ツリーへ落とせるタブのノート）", () => {
  it("ノートの印のあるタブのドラッグなら、今のタブのパスを返す", () => {
    expect(tabNoteSource([TAB_DRAG_TYPE, TAB_NOTE_DRAG_TYPE], "doc-1", lookup)).toBe("仕事/会議.md");
  });

  it("タブのドラッグでない（ツリーの行・ファイル・文字列・ドラッグ中のタブが無い）なら null", () => {
    expect(tabNoteSource(["application/x-earlymd-path", "text/plain"], "doc-1", lookup)).toBeNull();
    expect(tabNoteSource(["Files"], "doc-1", lookup)).toBeNull();
    expect(tabNoteSource([TAB_DRAG_TYPE, TAB_NOTE_DRAG_TYPE], null, lookup)).toBeNull();
  });

  it("ノートの印が無い・タブが無い・パスが無い・読み込み中なら null", () => {
    expect(tabNoteSource([TAB_DRAG_TYPE], "doc-1", lookup)).toBeNull();
    expect(tabNoteSource([TAB_DRAG_TYPE, TAB_NOTE_DRAG_TYPE], "doc-9", lookup)).toBeNull();
    expect(tabNoteSource([TAB_DRAG_TYPE, TAB_NOTE_DRAG_TYPE], "doc-3", lookup)).toBeNull();
    expect(tabNoteSource([TAB_DRAG_TYPE, TAB_NOTE_DRAG_TYPE], "doc-2", lookup)).toBeNull();
  });
});
