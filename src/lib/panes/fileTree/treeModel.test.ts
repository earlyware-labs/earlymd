import { describe, expect, it } from "vitest";
import type { FileEntry, VaultChange } from "../../ipc/generated/contract";
import { vaultPathKey } from "../../ipc/path";
import {
  applyChanges,
  applyChangesToFolders,
  buildRows,
  checkNameInput,
  dropTarget,
  fileNameFor,
  rowDropFolder,
  uniqueChildName,
} from "./treeModel";

const entries: FileEntry[] = [
  { path: "b.md", kind: "note", modified: null, created: null },
  { path: "A.md", kind: "note", modified: null, created: null },
  { path: "仕事", kind: "folder", modified: null, created: null },
  { path: "仕事/会議.md", kind: "note", modified: null, created: null },
  { path: "仕事/資料", kind: "folder", modified: null, created: null },
  { path: "仕事/資料/図.png", kind: "file", modified: null, created: null },
  { path: "attachments", kind: "folder", modified: null, created: null },
  { path: ".obsidian", kind: "folder", modified: null, created: null },
];

const keys = (paths: string[]) => new Set(paths.map(vaultPathKey));
const app = "app" as const;

describe("buildRows（ツリーの行）", () => {
  it("フォルダが先、同じ種類は名前順（大文字・小文字を区別しない）。閉じたフォルダの中身は出さない。隠し項目は出さない", () => {
    const rows = buildRows(entries, keys([]));
    expect(rows.map((r) => r.name)).toEqual(["attachments", "仕事", "A", "b"]);
    expect(rows.find((r) => r.path === "仕事")).toMatchObject({ expanded: false, hasChildren: true, depth: 0 });
    expect(rows.find((r) => r.path === "attachments")?.hasChildren).toBe(false);
  });

  it("開いたフォルダの中身を深さ付きで出す（開閉は大文字・小文字を区別しない）。ノートは拡張子を除く", () => {
    const rows = buildRows(entries, keys(["仕事", "仕事/資料"]));
    expect(rows.map((r) => `${r.depth}:${r.name}`)).toEqual([
      "0:attachments",
      "0:仕事",
      "1:資料",
      "2:図.png",
      "1:会議",
      "0:A",
      "0:b",
    ]);
  });
});

describe("applyChanges（vault-changed の反映）", () => {
  it("作成：親フォルダが一覧に無ければ一緒に足す。同じパスは重ねない", () => {
    const out = applyChanges(entries, [
      { type: "created", path: "新規/下/x.md", kind: "note", origin: app, modified: null, created: null },
      { type: "created", path: "B.MD", kind: "note", origin: app, modified: null, created: null },
    ]);
    expect(out.filter((e) => e.path.startsWith("新規"))).toEqual(
      expect.arrayContaining([
        { path: "新規/下/x.md", kind: "note", modified: null, created: null },
        { path: "新規/下", kind: "folder", modified: null, created: null },
        { path: "新規", kind: "folder", modified: null, created: null },
      ]),
    );
    expect(out.filter((e) => vaultPathKey(e.path) === "b.md")).toHaveLength(1);
  });

  it("削除：フォルダなら配下ごと除く", () => {
    const out = applyChanges(entries, [{ type: "removed", path: "仕事", kind: "folder", origin: app }]);
    expect(out.some((e) => e.path.startsWith("仕事"))).toBe(false);
    expect(out).toHaveLength(entries.length - 4);
  });

  it("名前変更：フォルダなら配下ごと付け替える。modified は項目を増減しない", () => {
    const changes: VaultChange[] = [
      { type: "renamed", from: "仕事", to: "attachments/業務", kind: "folder", origin: app },
      { type: "modified", path: "b.md", fingerprint: { modified: "1", size: 1, sha256: "x" }, origin: "external", created: null },
    ];
    const out = applyChanges(entries, changes);
    expect(out.map((e) => e.path)).toEqual(
      expect.arrayContaining(["attachments/業務", "attachments/業務/会議.md", "attachments/業務/資料/図.png"]),
    );
    expect(out.some((e) => e.path.startsWith("仕事"))).toBe(false);
  });

  it("開いているフォルダの一覧も、削除・名前変更に合わせる", () => {
    const folders = ["仕事", "仕事/資料", "attachments"];
    expect(applyChangesToFolders(folders, [{ type: "renamed", from: "仕事", to: "業務", kind: "folder", origin: app }])).toEqual([
      "業務",
      "業務/資料",
      "attachments",
    ]);
    expect(applyChangesToFolders(folders, [{ type: "removed", path: "仕事/資料", kind: "folder", origin: app }])).toEqual([
      "仕事",
      "attachments",
    ]);
  });
});

describe("名前", () => {
  it("新しいノートの名前は「無題」、同名があれば番号を付ける（大文字・小文字を区別しない）", () => {
    const list: FileEntry[] = [
      { path: "無題.md", kind: "note", modified: null, created: null },
      { path: "無題 1.MD", kind: "note", modified: null, created: null },
    ];
    expect(uniqueChildName(list, "", "無題", "note")).toBe("無題 2.md");
    expect(uniqueChildName(list, "仕事", "無題", "note")).toBe("無題.md");
    expect(uniqueChildName([{ path: "新しいフォルダ", kind: "folder", modified: null, created: null }], "", "新しいフォルダ", "folder")).toBe("新しいフォルダ 1");
  });

  it("ノートは .md を補い、ほかの種類はそのまま", () => {
    expect(fileNameFor("note", " 会議 ")).toBe("会議.md");
    expect(fileNameFor("note", "会議.MD")).toBe("会議.MD");
    expect(fileNameFor("file", "図.png")).toBe("図.png");
  });

  it("明らかに使えない名前は画面で先に断る", () => {
    expect(checkNameInput("")).not.toBeNull();
    expect(checkNameInput("a/b")).not.toBeNull();
    expect(checkNameInput("a:b")).not.toBeNull();
    expect(checkNameInput(".hidden")).not.toBeNull();
    expect(checkNameInput("末尾.")).not.toBeNull();
    expect(checkNameInput("a\u0001")).not.toBeNull();
    expect(checkNameInput("会議 メモ")).toBeNull();
  });

  it("「~$」で始まる名前は断る。先頭の空白は取り除かれる（設計書 6.4。O1）", () => {
    expect(checkNameInput("~$会議")).toContain("「~$」で始まる名前は使えません");
    expect(checkNameInput(" ~$会議")).toContain("「~$」");
    expect(checkNameInput("会議~$")).toBeNull();
    expect(checkNameInput("Desktop.ini")).toContain("OneDrive");
    expect(checkNameInput("a_vti_b")).toContain("OneDrive");
    expect(checkNameInput("a.lock")).toBeNull();
    expect(fileNameFor("note", " 会議")).toBe("会議.md");
  });
});

describe("dropTarget（ドラッグ＆ドロップの移動先）", () => {
  it("フォルダへ落とすとその中、最上位へ落とすと最上位", () => {
    expect(dropTarget("b.md", "仕事")).toBe("仕事/b.md");
    expect(dropTarget("仕事/会議.md", "")).toBe("会議.md");
  });

  it("同じ場所・自分自身・自分の配下へは移動しない", () => {
    expect(dropTarget("仕事/会議.md", "仕事")).toBeNull();
    expect(dropTarget("仕事", "仕事")).toBeNull();
    expect(dropTarget("仕事", "仕事/資料")).toBeNull();
    expect(dropTarget("b.md", "")).toBeNull();
  });
});

describe("rowDropFolder（行の上でのドラッグの落とし先）", () => {
  it("フォルダならその中、ノート・その他のファイルならその親フォルダ（最上位なら空文字列）", () => {
    expect(rowDropFolder({ kind: "folder", path: "仕事/資料" })).toBe("仕事/資料");
    expect(rowDropFolder({ kind: "note", path: "仕事/会議.md" })).toBe("仕事");
    expect(rowDropFolder({ kind: "file", path: "仕事/資料/図.png" })).toBe("仕事/資料");
    expect(rowDropFolder({ kind: "note", path: "b.md" })).toBe("");
  });
});
