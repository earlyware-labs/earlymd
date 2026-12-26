// ファイルツリーの並び順の状態（TS1。設計書 12.5）：並び順の選択・保存・復元、日時の更新での並べ直しと、
// ドラッグ中・名前の入力中の並べ直しの停止。後半は E1 の openVaultAt を通して、Vault ごとの状態との結合を確かめる。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FileEntry, FileSortOrder, VaultChange } from "../../ipc/generated/contract";
import { StubEditorController } from "../../editor/stub";
import { ipc, setIpcBackend } from "../../ipc/ipc";
import { MockBackend } from "../../ipc/mock/mockBackend";
import type { ShellContext } from "../../shell/context";
import { flushVaultState, openVaultAt, updateVaultState, workspace } from "../../shell/workspace.svelte";
import { DocumentsStore } from "../../stores/documents.svelte";
import { TabsStore } from "../../stores/tabs.svelte";
import { DeferredBackend } from "./testing/deferredBackend";
import { FileTreeStore, installFileTree } from "./treeState.svelte";

const ext = "external" as const;

function file(path: string, modified: string, created = "1"): FileEntry {
  return { path, kind: "note", modified, created };
}

function names(store: FileTreeStore): string[] {
  return store.rows.map((r) => r.name);
}

function modifiedChange(path: string, modified: string, created: string | null = null): VaultChange {
  return { type: "modified", path, fingerprint: { modified, size: 1, sha256: "h" }, origin: ext, created };
}

describe("並び順の選択と保存", () => {
  it("既定は nameAsc。選ぶと並びが変わって保存され、同じ並び順を選んでも保存しない", () => {
    const saved: FileSortOrder[] = [];
    const store = new FileTreeStore(undefined, (o) => saved.push(o));
    store.reset([file("a.md", "1"), file("b.md", "2")]);
    expect(store.sortOrder).toBe("nameAsc");
    expect(names(store)).toEqual(["a", "b"]);
    store.setSortOrder("modifiedDesc");
    expect(names(store)).toEqual(["b", "a"]);
    store.setSortOrder("modifiedDesc");
    expect(saved).toEqual(["modifiedDesc"]);
  });

  it("読み込んだ並び順を戻す。読み込む前に利用者が選んでいれば、その並び順を残して保存し直す", () => {
    const saved: FileSortOrder[] = [];
    const store = new FileTreeStore(undefined, (o) => saved.push(o));
    store.reset([]);
    store.restoreSortOrder("createdAsc");
    expect(store.sortOrder).toBe("createdAsc");
    expect(saved).toEqual([]);

    store.reset([]);
    store.setSortOrder("nameDesc");
    store.restoreSortOrder("createdAsc");
    expect(store.sortOrder).toBe("nameDesc");
    expect(saved).toEqual(["nameDesc", "nameDesc"]);
  });

  it("新しい Vault の一覧で作り直すと、並び順は nameAsc に戻る（保存はしない）", () => {
    const saved: FileSortOrder[] = [];
    const store = new FileTreeStore(undefined, (o) => saved.push(o));
    store.reset([]);
    store.setSortOrder("createdDesc");
    store.reset([file("a.md", "1")]);
    expect(store.sortOrder).toBe("nameAsc");
    expect(saved).toEqual(["createdDesc"]);
    // 作り直した後は、読み込んだ並び順をそのまま戻す
    store.restoreSortOrder("modifiedAsc");
    expect(store.sortOrder).toBe("modifiedAsc");
  });
});

describe("日時の更新と並べ直し", () => {
  function timeStore(): FileTreeStore {
    const store = new FileTreeStore();
    store.reset([file("a.md", "1"), file("b.md", "2"), file("c.md", "3")]);
    store.setSortOrder("modifiedDesc");
    return store;
  }

  it("modified（external・app）で日時が変わるとすぐ並び直る。選んでいる項目はパスで付いたまま", () => {
    const store = timeStore();
    store.select("a.md");
    expect(names(store)).toEqual(["c", "b", "a"]);
    store.applyChanges([modifiedChange("a.md", "9")]);
    expect(names(store)).toEqual(["a", "c", "b"]);
    expect(store.selected).toBe("a.md");
  });

  it("自分の保存（noteSaved）で更新日時と作成日時が変わる。無いノートは日時つきで足す", () => {
    const store = timeStore();
    store.noteSaved("b.md", { modified: "10", size: 1, sha256: "h" }, "1");
    expect(names(store)).toEqual(["b", "c", "a"]);
    store.noteSaved("new.md", { modified: "11", size: 1, sha256: "h" }, "11");
    expect(names(store)).toEqual(["new", "b", "c", "a"]);
    expect(store.find("new.md")).toEqual(file("new.md", "11", "11"));
    store.setSortOrder("createdAsc");
    expect(names(store)).toEqual(["a", "b", "c", "new"]);
  });

  it("再走査の一覧の置き換え（vault-rescan の finished）で日時も置き換わる", () => {
    const store = timeStore();
    store.replaceAll([file("a.md", "30"), file("b.md", "20"), file("c.md", "10")]);
    expect(names(store)).toEqual(["a", "b", "c"]);
  });

  it("ツリーの行のドラッグ中は日時の変化で並びが変わらず、終わると並び直る", () => {
    const store = timeStore();
    store.freeze("treeDrag");
    expect(store.frozen).toBe(true);
    store.applyChanges([modifiedChange("a.md", "9")]);
    expect(names(store)).toEqual(["c", "b", "a"]);
    store.unfreeze("treeDrag");
    expect(store.frozen).toBe(false);
    expect(names(store)).toEqual(["a", "c", "b"]);
  });

  it("タブのドラッグ中も止める。理由が両方なくなるまで止めたまま", () => {
    const store = timeStore();
    store.freeze("tabDrag");
    store.freeze("treeDrag");
    store.applyChanges([modifiedChange("a.md", "9")]);
    store.unfreeze("treeDrag");
    expect(names(store)).toEqual(["c", "b", "a"]);
    store.unfreeze("tabDrag");
    expect(names(store)).toEqual(["a", "c", "b"]);
  });

  it("名前の入力中（作成・名前変更）も止め、終わると並び直る", () => {
    const store = timeStore();
    store.startEditing({ mode: "rename", path: "b.md" });
    expect(store.frozen).toBe(true);
    store.noteSaved("a.md", { modified: "9", size: 1, sha256: "h" }, null);
    expect(names(store)).toEqual(["c", "b", "a"]);
    store.endEditing();
    expect(names(store)).toEqual(["a", "c", "b"]);

    store.startEditing({ mode: "create", kind: "note", folder: "" });
    store.applyChanges([modifiedChange("b.md", "99")]);
    expect(names(store)).toEqual(["a", "c", "b"]);
    store.endEditing();
    expect(names(store)).toEqual(["b", "a", "c"]);
  });

  it("止めている間も、追加・削除・名前変更・並び順の変更は当てはめる。追加は今の日時、名前変更は止めたときの日時を引き継ぐ", () => {
    const store = new FileTreeStore();
    store.reset([
      { path: "d", kind: "folder", modified: null, created: null },
      file("d/x.md", "5"),
      file("a.md", "1"),
      file("b.md", "2"),
    ]);
    store.setSortOrder("modifiedDesc");
    store.setExpanded("d", true);
    store.freeze("treeDrag");
    store.applyChanges([
      modifiedChange("a.md", "9"),
      { type: "created", path: "n.md", kind: "note", origin: ext, modified: "3", created: "3" },
      { type: "renamed", from: "a.md", to: "a2.md", kind: "note", origin: ext },
      { type: "renamed", from: "d", to: "e", kind: "folder", origin: ext },
      { type: "removed", path: "b.md", kind: "note", origin: ext },
    ]);
    // a2 は止めたときの日時（1）で並ぶ。n は今の日時（3）
    expect(store.rows.map((r) => r.path)).toEqual(["e", "e/x.md", "n.md", "a2.md"]);
    store.setSortOrder("nameDesc");
    expect(store.rows.map((r) => r.path)).toEqual(["e", "e/x.md", "n.md", "a2.md"]);
    store.setSortOrder("modifiedDesc");
    store.unfreeze("treeDrag");
    expect(store.rows.map((r) => r.path)).toEqual(["e", "e/x.md", "a2.md", "n.md"]);
  });

  it("入力の対象が外部で削除されて入力が終わると、停止も解ける（ドラッグ中なら止めたまま）", () => {
    const store = timeStore();
    store.startEditing({ mode: "rename", path: "a.md" });
    store.applyChanges([{ type: "removed", path: "a.md", kind: "note", origin: ext }]);
    expect(store.editing).toBeNull();
    expect(store.frozen).toBe(false);
    store.applyChanges([modifiedChange("b.md", "9")]);
    expect(names(store)).toEqual(["b", "c"]);

    // ドラッグも重なっていれば、ドラッグが終わるまで止めたまま
    store.freeze("treeDrag");
    store.startEditing({ mode: "create", kind: "note", folder: "" });
    store.endEditing();
    expect(store.frozen).toBe(true);
    store.unfreeze("treeDrag");
    expect(store.frozen).toBe(false);
  });

  it("作成先のフォルダが削除されたとき・再走査で入力の対象が消えたときも、停止が解ける", () => {
    const store = new FileTreeStore();
    store.reset([{ path: "d", kind: "folder", modified: null, created: null }, file("a.md", "1"), file("b.md", "2")]);
    store.setSortOrder("modifiedDesc");
    store.startEditing({ mode: "create", kind: "note", folder: "d" });
    store.applyChanges([{ type: "removed", path: "d", kind: "folder", origin: ext }]);
    expect(store.frozen).toBe(false);

    store.startEditing({ mode: "rename", path: "a.md" });
    store.replaceAll([file("b.md", "2"), file("c.md", "5")]);
    expect(store.editing).toBeNull();
    expect(store.frozen).toBe(false);
    expect(names(store)).toEqual(["c", "b"]);
  });

  it("止めている間に削除して同じ名前で作り直した項目は、今の日時で並ぶ（前の日時を使わない）", () => {
    const store = timeStore();
    store.freeze("treeDrag");
    store.applyChanges([
      { type: "removed", path: "a.md", kind: "note", origin: ext },
      { type: "created", path: "a.md", kind: "note", origin: ext, modified: "9", created: "9" },
    ]);
    expect(names(store)).toEqual(["a", "c", "b"]);
    store.unfreeze("treeDrag");
    expect(names(store)).toEqual(["a", "c", "b"]);
  });

  it("止めている間に移動先を削除して別の項目をそこへ移すと、移動元の日時を引き継ぐ。フォルダの削除と作り直しも同じ", () => {
    const store = new FileTreeStore();
    store.reset([
      { path: "d", kind: "folder", modified: null, created: null },
      file("d/x.md", "5"),
      file("a.md", "1"),
      file("b.md", "8"),
      file("c.md", "3"),
    ]);
    store.setSortOrder("modifiedDesc");
    store.setExpanded("d", true);
    store.freeze("treeDrag");
    store.applyChanges([
      { type: "removed", path: "b.md", kind: "note", origin: ext },
      { type: "renamed", from: "a.md", to: "b.md", kind: "note", origin: ext },
      { type: "removed", path: "d", kind: "folder", origin: ext },
      { type: "created", path: "d", kind: "folder", origin: ext, modified: null, created: null },
      { type: "created", path: "d/x.md", kind: "note", origin: ext, modified: "1", created: "1" },
      { type: "created", path: "d/y.md", kind: "note", origin: ext, modified: "2", created: "2" },
    ]);
    store.setExpanded("d", true); // 削除で閉じた一覧から外れるので開き直す
    // b（元の a）は止めたときの a の日時（1）で、c（3）の後ろ。d の中は今の日時（y が新しい）
    expect(store.rows.map((r) => r.path)).toEqual(["d", "d/y.md", "d/x.md", "c.md", "b.md"]);
  });

  it("同じ名前変更が二度届いても（画面の当てはめと vault-changed）、止めたときの日時を保つ。フォルダの配下も同じ", () => {
    const store = new FileTreeStore();
    store.reset([
      { path: "d", kind: "folder", modified: null, created: null },
      file("d/x.md", "1"),
      file("d/y.md", "2"),
      file("a.md", "1"),
      file("b.md", "2"),
    ]);
    store.setSortOrder("modifiedDesc");
    store.setExpanded("d", true);
    store.freeze("treeDrag");
    store.noteSaved("a.md", { modified: "9", size: 1, sha256: "h" }, null);
    store.applyChanges([modifiedChange("d/x.md", "9")]);
    const rename: VaultChange[] = [
      { type: "renamed", from: "a.md", to: "z.md", kind: "note", origin: "app" },
      { type: "renamed", from: "d", to: "e", kind: "folder", origin: "app" },
    ];
    store.applyChanges(rename);
    store.setExpanded("e", true);
    const once = store.rows.map((r) => r.path);
    expect(once).toEqual(["e", "e/y.md", "e/x.md", "b.md", "z.md"]);
    store.applyChanges(rename);
    expect(store.rows.map((r) => r.path)).toEqual(once);
    store.unfreeze("treeDrag");
    expect(store.rows.map((r) => r.path)).toEqual(["e", "e/x.md", "e/y.md", "z.md", "b.md"]);
  });

  it("再走査で無くなった項目の写しは捨て、後で同じパスに作られた項目は今の日時で並ぶ", () => {
    const store = timeStore();
    store.freeze("treeDrag");
    store.replaceAll([file("b.md", "2"), file("c.md", "3")]);
    store.applyChanges([{ type: "created", path: "a.md", kind: "note", origin: ext, modified: "9", created: "9" }]);
    expect(names(store)).toEqual(["a", "c", "b"]);
  });

  it("名前の並びでは、日時が変わっても並びは変わらない", () => {
    const store = timeStore();
    store.setSortOrder("nameAsc");
    store.applyChanges([modifiedChange("a.md", "9")]);
    expect(names(store)).toEqual(["a", "b", "c"]);
  });
});

// ───────────── Vault ごとの状態との結合（E1 の openVaultAt を通す） ─────────────

const ROOT = "C:\\v";
const OTHER = "C:\\w";
let mock: MockBackend;
let backend: DeferredBackend;
let ctx: ShellContext;
let uninstall: () => void = () => {};

beforeAll(() => {
  mock = new MockBackend({
    root: ROOT,
    files: { "a.md": { text: "a", modified: 30, created: 10 }, "b.md": { text: "b", modified: 20, created: 30 } },
    autoIndex: false,
  });
  backend = new DeferredBackend(mock);
  setIpcBackend(backend);
  ctx = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor: new StubEditorController(),
    readNote: (path) => ipc.readNote(path),
    notify: () => {},
  };
});

afterEach(() => {
  uninstall();
  uninstall = () => {};
});

/** アプリと同じく、開いているフォルダと並び順を Vault ごとの状態に保存するツリーをつなぐ。 */
async function install(): Promise<FileTreeStore> {
  const store = new FileTreeStore(
    (folders) => void updateVaultState({ expandedFolders: [...folders] }).catch(() => {}),
    (order) => void updateVaultState({ fileSortOrder: order }).catch(() => {}),
  );
  uninstall = await installFileTree(store);
  return store;
}

describe("Vault ごとの状態との結合", () => {
  it("選んだ並び順を set_vault_state で保存し（ほかの項目は壊さない）、開き直すと戻る", async () => {
    const store = await install();
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    store.setExpanded("x", true);
    store.setSortOrder("modifiedAsc");
    await flushVaultState(ctx);
    const state = await ipc.getVaultState();
    expect(state.fileSortOrder).toBe("modifiedAsc");
    expect(state.expandedFolders).toEqual(["x"]);

    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    expect(store.sortOrder).toBe("modifiedAsc");
    expect(names(store)).toEqual(["b", "a"]);
  });

  it("状態を読み込む前に選んだ並び順は、読み込んだ値で上書きされずに保存し直される", async () => {
    const store = await install();
    backend.hold("get_vault_state");
    const p = openVaultAt(ROOT, ctx);
    await backend.waitForHeld("get_vault_state");
    expect(store.sortOrder).toBe("nameAsc"); // 読み込むまでは既定
    store.setSortOrder("createdDesc");
    backend.release("get_vault_state");
    expect(await p).toBe(true);
    expect(store.sortOrder).toBe("createdDesc");
    expect(names(store)).toEqual(["b", "a"]);
    await flushVaultState(ctx);
    expect((await ipc.getVaultState()).fileSortOrder).toBe("createdDesc");
  });

  it("並び順が保存されていない Vault に切り替えると nameAsc になる", async () => {
    const store = await install();
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    expect(store.sortOrder).toBe("createdDesc");
    const other = new MockBackend({ root: OTHER, files: { "z.md": "z", "y.md": "y" }, autoIndex: false });
    setIpcBackend(new DeferredBackend(other));
    try {
      expect(await openVaultAt(OTHER, ctx)).toBe(true);
      expect(store.sortOrder).toBe("nameAsc");
      expect(names(store)).toEqual(["y", "z"]);
    } finally {
      setIpcBackend(backend);
    }
    expect(workspace.vault?.root).toBe(OTHER);
  });
});
