// ファイルツリーの並び順（TS1。設計書 12.5、F-12）：6 つの並び順の並べ方と、vault-changed での日時の当てはめ。
import { describe, expect, it } from "vitest";
import type { FileEntry, FileSortOrder, VaultChange } from "../../ipc/generated/contract";
import { vaultPathKey } from "../../ipc/path";
import { applyChanges, buildRows, compareFiletime, isTimeOrder, SORT_ORDERS, sortOrderLabel, type EntryTimes } from "./treeModel";

const app = "app" as const;
const ext = "external" as const;

function file(path: string, modified: string | null, created: string | null): FileEntry {
  return { path, kind: path.toLowerCase().endsWith(".md") ? "note" : "file", modified, created };
}

function folder(path: string): FileEntry {
  return { path, kind: "folder", modified: null, created: null };
}

const keys = (paths: string[]) => new Set(paths.map(vaultPathKey));

/** 最上位の行の名前（表示名） */
function names(entries: readonly FileEntry[], order: FileSortOrder, open: string[] = []): string[] {
  return buildRows(entries, keys(open), order).map((r) => `${"  ".repeat(r.depth)}${r.name}`);
}

// 更新日時：c が最新、a が最古。作成日時：a が最新、c が最古（向きを分けて確かめる）
const flat: FileEntry[] = [
  folder("Zfolder"),
  folder("afolder"),
  file("b.md", "200", "200"),
  file("a.md", "100", "300"),
  file("c.png", "300", "100"),
];

describe("6 つの並び順", () => {
  it("選択肢はメニューの順に 6 つで、表示名は設計書 12.5 の表のとおり", () => {
    expect(SORT_ORDERS.map((o) => o.value)).toEqual([
      "nameAsc",
      "nameDesc",
      "modifiedDesc",
      "modifiedAsc",
      "createdDesc",
      "createdAsc",
    ]);
    expect(SORT_ORDERS.map((o) => o.label)).toEqual([
      "ファイル名（A→Z）",
      "ファイル名（Z→A）",
      "更新日時（新しい順）",
      "更新日時（古い順）",
      "作成日時（新しい順）",
      "作成日時（古い順）",
    ]);
    expect(sortOrderLabel("createdAsc")).toBe("作成日時（古い順）");
    expect(isTimeOrder("nameAsc")).toBe(false);
    expect(isTimeOrder("nameDesc")).toBe(false);
    expect(isTimeOrder("modifiedAsc")).toBe(true);
  });

  it("nameAsc（既定）：フォルダが先、名前の昇順（大文字・小文字を区別しない）。引数を省いたときと同じ", () => {
    expect(names(flat, "nameAsc")).toEqual(["afolder", "Zfolder", "a", "b", "c.png"]);
    expect(buildRows(flat, keys([]))).toEqual(buildRows(flat, keys([]), "nameAsc"));
  });

  it("nameDesc：その逆。フォルダも逆（フォルダは先のまま）", () => {
    expect(names(flat, "nameDesc")).toEqual(["Zfolder", "afolder", "c.png", "b", "a"]);
  });

  it("日時の 4 つ：フォルダは先で名前の昇順、ファイルは日時の順（ノートと添付を混ぜる）", () => {
    expect(names(flat, "modifiedDesc")).toEqual(["afolder", "Zfolder", "c.png", "b", "a"]);
    expect(names(flat, "modifiedAsc")).toEqual(["afolder", "Zfolder", "a", "b", "c.png"]);
    expect(names(flat, "createdDesc")).toEqual(["afolder", "Zfolder", "a", "b", "c.png"]);
    expect(names(flat, "createdAsc")).toEqual(["afolder", "Zfolder", "c.png", "b", "a"]);
  });

  it("フォルダの中も同じ規則で並ぶ", () => {
    const nested = [folder("d"), file("d/x.md", "1", "9"), file("d/y.md", "2", "8"), folder("d/sub")];
    expect(names(nested, "modifiedDesc", ["d"])).toEqual(["d", "  sub", "  y", "  x"]);
    expect(names(nested, "createdDesc", ["d"])).toEqual(["d", "  sub", "  x", "  y"]);
  });

  it("日時が同じなら名前の昇順（向きによらない）", () => {
    const same = [file("b.md", "5", "5"), file("A.md", "5", "5"), file("c.md", "5", "5")];
    for (const order of ["modifiedDesc", "modifiedAsc", "createdDesc", "createdAsc"] as const) {
      expect(names(same, order), order).toEqual(["A", "b", "c"]);
    }
  });

  it("日時が分からないファイルは、向きによらず日時の分かるファイルの後ろに名前の昇順", () => {
    const list = [file("z.md", null, null), file("y.md", "2", "2"), file("m.md", null, null), file("x.md", "1", "1")];
    expect(names(list, "modifiedDesc")).toEqual(["y", "x", "m", "z"]);
    expect(names(list, "modifiedAsc")).toEqual(["x", "y", "m", "z"]);
    expect(names(list, "createdDesc")).toEqual(["y", "x", "m", "z"]);
    expect(names(list, "createdAsc")).toEqual(["x", "y", "m", "z"]);
  });

  it("名前の並びは日時を見ない（日時が変わっても並びは同じ）", () => {
    const changed = flat.map((e) => (e.kind === "folder" ? e : { ...e, modified: "999", created: "1" }));
    expect(names(changed, "nameAsc")).toEqual(names(flat, "nameAsc"));
    expect(names(changed, "nameDesc")).toEqual(names(flat, "nameDesc"));
  });

  it("名前の比較は今のまま：数字は自然順でなく符号の順、日本語も符号の順、全角は半角の後", () => {
    const list = ["10.md", "2.md", "あ.md", "ア.md", "亜.md", "Ａ.md", "b.md"].map((p) => file(p, "1", "1"));
    expect(names(list, "nameAsc")).toEqual(["10", "2", "b", "あ", "ア", "亜", "Ａ"]);
    expect(names(list, "nameDesc")).toEqual(["Ａ", "亜", "ア", "あ", "b", "2", "10"]);
  });

  it("大文字・小文字だけが違う名前は、元の綴りの符号の順で一意に決まる（nameDesc は逆）", () => {
    const list = [file("b.md", "1", "1"), file("B.md", "1", "1")];
    expect(buildRows(list, keys([]), "nameAsc").map((r) => r.path)).toEqual(["B.md", "b.md"]);
    expect(buildRows([...list].reverse(), keys([]), "nameAsc").map((r) => r.path)).toEqual(["B.md", "b.md"]);
    expect(buildRows(list, keys([]), "nameDesc").map((r) => r.path)).toEqual(["b.md", "B.md"]);
  });

  it("日時は桁数を比べてから文字列として比べる（FILETIME の 18 桁とモックの小さな数）", () => {
    expect(compareFiletime("9", "10")).toBeLessThan(0);
    expect(compareFiletime("134405694775851505", "134405694775851506")).toBeLessThan(0);
    expect(compareFiletime("134405694775851505", "134405694775851505")).toBe(0);
    expect(compareFiletime("100000000000000000", "99999999999999999")).toBeGreaterThan(0);
  });

  it("止めたときの日時（frozenTimes）があれば、そこにある項目はその日時で並べる。無い項目は今の日時", () => {
    const now = [file("a.md", "100", "1"), file("b.md", "200", "1"), file("new.md", "150", "1")];
    const frozen = new Map<string, EntryTimes>([
      ["a.md", { modified: "300", created: "1" }],
      ["b.md", { modified: "200", created: "1" }],
    ]);
    expect(buildRows(now, keys([]), "modifiedDesc", frozen).map((r) => r.name)).toEqual(["a", "b", "new"]);
    // 名前の並びでは使わない
    expect(buildRows(now, keys([]), "nameDesc", frozen).map((r) => r.name)).toEqual(["new", "b", "a"]);
  });
});

describe("vault-changed での日時", () => {
  const base: FileEntry[] = [folder("d"), file("d/n.md", "10", "5"), file("x.md", "20", "6")];

  it("created は日時つきで足す。フォルダは null", () => {
    const out = applyChanges(base, [
      { type: "created", path: "new/y.md", kind: "note", origin: ext, modified: "30", created: "29" },
    ]);
    expect(out.find((e) => e.path === "new/y.md")).toEqual(file("new/y.md", "30", "29"));
    expect(out.find((e) => e.path === "new")).toEqual(folder("new"));
  });

  it("日時の無い created（画面が先に足したもの）は、既にある項目の日時を消さない", () => {
    const withTimes = applyChanges(base, [
      { type: "created", path: "z.md", kind: "note", origin: app, modified: "40", created: "40" },
    ]);
    const after = applyChanges(withTimes, [
      { type: "created", path: "Z.md", kind: "note", origin: app, modified: null, created: null },
    ]);
    expect(after.filter((e) => vaultPathKey(e.path) === "z.md")).toEqual([file("Z.md", "40", "40")]);
  });

  it("modified は指紋の更新日時と作成日時で更新する（app・external とも）。作成日時が null なら今のまま", () => {
    const changes: VaultChange[] = [
      { type: "modified", path: "x.md", fingerprint: { modified: "50", size: 1, sha256: "h" }, origin: ext, created: "7" },
      { type: "modified", path: "D/N.md", fingerprint: { modified: "60", size: 1, sha256: "h" }, origin: app, created: null },
    ];
    const out = applyChanges(base, changes);
    expect(out.find((e) => e.path === "x.md")).toEqual(file("x.md", "50", "7"));
    expect(out.find((e) => e.path === "d/n.md")).toEqual(file("d/n.md", "60", "5"));
    expect(out).toHaveLength(base.length);
  });

  it("modified の後の作成・削除にも、modified の位置が正しく当たる（再走査で多く届くとき）", () => {
    const out = applyChanges(base, [
      { type: "modified", path: "x.md", fingerprint: { modified: "51", size: 1, sha256: "h" }, origin: ext, created: null },
      { type: "removed", path: "d", kind: "folder", origin: ext },
      { type: "modified", path: "x.md", fingerprint: { modified: "52", size: 1, sha256: "h" }, origin: ext, created: null },
    ]);
    expect(out).toEqual([file("x.md", "52", "6")]);
  });

  it("renamed は日時を引き継ぐ（フォルダなら配下も）", () => {
    const out = applyChanges(base, [
      { type: "renamed", from: "d", to: "e", kind: "folder", origin: ext },
      { type: "renamed", from: "x.md", to: "e/x2.md", kind: "note", origin: app },
    ]);
    expect(out.find((e) => e.path === "e/n.md")).toEqual(file("e/n.md", "10", "5"));
    expect(out.find((e) => e.path === "e/x2.md")).toEqual(file("e/x2.md", "20", "6"));
  });

  it("移動元が一覧に無い renamed の移動先は、日時が分からない", () => {
    const out = applyChanges(base, [{ type: "renamed", from: "missing.md", to: "m.md", kind: "note", origin: ext }]);
    expect(out.find((e) => e.path === "m.md")).toEqual(file("m.md", null, null));
  });
});
