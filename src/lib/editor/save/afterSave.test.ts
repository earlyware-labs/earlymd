// 自分の保存の後の後始末（afterSave.ts）。save_note でできたノート（別名で保存・元の場所に作り直す）が
// vault-changed なしでファイルツリーに出ること（I2 の実物の確認で見つけた不具合の再発防止）。
import { describe, expect, it } from "vitest";
import { FileTreeStore } from "../../panes/fileTree/treeState.svelte";
import { ownSaveHandler, type SavedTimes } from "./afterSave";

/** 保存の結果の日時（指紋の更新日時と作成日時。TS1） */
const SAVED: SavedTimes = { fingerprint: { modified: "5", size: 1, sha256: "x" }, created: "4" };

function setup(session: number | null) {
  const tree = new FileTreeStore();
  tree.reset([
    { path: "ext", kind: "folder", modified: null, created: null },
    { path: "ext/a.md", kind: "note", modified: null, created: null },
  ]);
  const invalidated: Array<[string, number | null]> = [];
  const handler = ownSaveHandler({
    currentSession: () => session,
    invalidateIndex: (path, s) => invalidated.push([path, s]),
    noteSaved: (path, saved) => tree.noteSaved(path, saved.fingerprint, saved.created),
  });
  return { tree, invalidated, handler };
}

describe("自分の保存の後の後始末", () => {
  it("一覧に無いノート（別名で保存・作り直し）をツリーに足し、索引のキャッシュも捨てる", () => {
    const { tree, invalidated, handler } = setup(3);
    handler("ext/a (コピー).md", 3, SAVED);
    // 日時は保存の結果のもの（TS1）
    expect(tree.find("ext/a (コピー).md")).toEqual({ path: "ext/a (コピー).md", kind: "note", modified: "5", created: "4" });
    expect(invalidated).toEqual([["ext/a (コピー).md", 3]]);
  });

  it("新しいフォルダの中なら親フォルダも足す", () => {
    const { tree, handler } = setup(1);
    handler("new/deep/n.md", 1, SAVED);
    expect(tree.kindOf("new")).toBe("folder");
    expect(tree.kindOf("new/deep")).toBe("folder");
    expect(tree.kindOf("new/deep/n.md")).toBe("note");
  });

  it("既にある（大文字・小文字の違いを含む）なら項目を増やさず、日時だけを保存の結果に合わせる（TS1）", () => {
    const { tree, handler } = setup(1);
    const before = tree.entries.length;
    handler("EXT/A.md", 1, SAVED);
    expect(tree.entries.length).toBe(before);
    expect(tree.find("ext/a.md")).toEqual({ path: "ext/a.md", kind: "note", modified: "5", created: "4" });
    // 同じ日時なら一覧を変えない
    const same = tree.entries;
    handler("ext/a.md", 1, SAVED);
    expect(tree.entries).toBe(same);
  });

  it("保存を始めたときの Vault の番号が今と違えばツリーに足さない（索引の照合は受け手に任せる）", () => {
    const { tree, invalidated, handler } = setup(2);
    handler("old-vault.md", 1, SAVED);
    expect(tree.find("old-vault.md")).toBeNull();
    expect(invalidated).toEqual([["old-vault.md", 1]]);
    // 既にあるノートの日時も変えない（TS1）
    handler("ext/a.md", 1, SAVED);
    expect(tree.find("ext/a.md")).toEqual({ path: "ext/a.md", kind: "note", modified: null, created: null });
  });

  it("Vault を開いていなければ足さない", () => {
    const { tree, handler } = setup(null);
    handler("x.md", null, SAVED);
    expect(tree.find("x.md")).toBeNull();
  });
});
