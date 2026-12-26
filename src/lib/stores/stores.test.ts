import { describe, expect, it } from "vitest";
import { TabsStore, tabTitle } from "./tabs.svelte";
import { DocumentsStore, displayStatus, eolKind, hasUnsavedChanges } from "./documents.svelte";
import { IndexCacheStore } from "./indexCache.svelte";
import type { Fingerprint, NoteContent } from "../ipc/generated/contract";

/** null でないことを確かめて返す（non-null assertion の代わり）。 */
function must<T>(v: T | null): T {
  if (v === null) throw new Error("null です");
  return v;
}

const fp = (sha: string): Fingerprint => ({ modified: "1", size: 1, sha256: sha });
const loaded = (path: string, readOnly: NoteContent["readOnly"] = null): NoteContent => ({
  path,
  text: "",
  fingerprint: fp("a"),
  eol: { crlf: 0, lf: 1, loneCr: 0 },
  bom: false,
  readOnly,
});

describe("TabsStore", () => {
  it("同じノートは 2 つ目のタブを作らず、既存のタブを前面にする（大文字・小文字を区別しない）", () => {
    const t = new TabsStore();
    const a = t.open("メモ.md");
    if (a.docId === null) throw new Error("開けません");
    const b = t.open("仕事/会議.md");
    if (b.docId === null) throw new Error("開けません");
    expect(a.created && b.created).toBe(true);
    expect(t.activeDocId).toBe(b.docId);
    const again = t.open("メモ.MD");
    expect(again).toEqual({ docId: a.docId, created: false });
    expect(t.tabs).toHaveLength(2);
    expect(t.activeDocId).toBe(a.docId);
  });

  it("前面のタブの右隣に開き、前面を閉じると右隣（無ければ左隣）が前面になる", () => {
    const t = new TabsStore();
    const a = must(t.open("a.md").docId);
    const c = must(t.open("c.md").docId);
    t.activate(a);
    const b = must(t.open("b.md").docId);
    expect(t.tabs.map((x) => x.docId)).toEqual([a, b, c]);
    t.close(b);
    expect(t.activeDocId).toBe(c);
    t.close(c);
    expect(t.activeDocId).toBe(a);
    t.close(a);
    expect(t.activeDocId).toBeNull();
    expect(t.activeTab).toBeNull();
  });

  it("Ctrl+Tab 相当の切り替えは端で反対側へ回る", () => {
    const t = new TabsStore();
    const a = must(t.open("a.md").docId);
    const b = must(t.open("b.md").docId);
    t.activateRelative(1);
    expect(t.activeDocId).toBe(a);
    t.activateRelative(-1);
    expect(t.activeDocId).toBe(b);
  });

  it("並べ替えと付け替えで DocId は変わらない", () => {
    const t = new TabsStore();
    const a = must(t.open("a.md").docId);
    const b = must(t.open("b.md").docId);
    t.move(b, 0);
    expect(t.tabs.map((x) => x.docId)).toEqual([b, a]);
    t.retarget(a, "フォルダ/a2.md");
    expect(t.get(a)?.path).toBe("フォルダ/a2.md");
    expect(t.findByPath("a.md")).toBeNull();
    expect(t.findUnder("フォルダ").map((x) => x.docId)).toEqual([a]);
    expect(t.findUnder("フォル")).toEqual([]);
    expect(tabTitle("フォルダ/a2.md")).toBe("a2");
  });
});

describe("DocumentsStore（設計書 8.2 の版番号）", () => {
  it("編集 → 保存 → 保存済み", () => {
    const s = new DocumentsStore();
    s.register("d1", loaded("a.md"));
    expect(displayStatus(must(s.get("d1")))).toBe("saved");
    s.markEdited("d1");
    expect(displayStatus(must(s.get("d1")))).toBe("dirty");
    const t = must(s.beginSave("d1"));
    expect(t.version).toBe(1);
    expect(displayStatus(must(s.get("d1")))).toBe("saving");
    expect(s.finishSave(t, fp("b"))).toBe(true);
    const d = must(s.get("d1"));
    expect(displayStatus(d)).toBe("saved");
    expect(d.fingerprint.sha256).toBe("b");
    expect(d.saving).toBeNull();
  });

  it("保存中の追加入力：二重開始を拒否し、保存が終わっても未保存のまま残り、もう一度保存できる", () => {
    const s = new DocumentsStore();
    s.register("d1", loaded("a.md"));
    s.markEdited("d1");
    const t1 = must(s.beginSave("d1"));
    s.markEdited("d1"); // 保存中の入力
    expect(s.beginSave("d1")).toBeNull(); // 同時に 2 つ走らせない
    expect(s.finishSave(t1, fp("b"))).toBe(true);
    expect(hasUnsavedChanges(must(s.get("d1")))).toBe(true);
    expect(displayStatus(must(s.get("d1")))).toBe("dirty");
    const t2 = must(s.beginSave("d1"));
    expect(t2.version).toBe(2);
    expect(t2.id).not.toBe(t1.id);
    s.finishSave(t2, fp("c"));
    expect(hasUnsavedChanges(must(s.get("d1")))).toBe(false);
    expect(s.unsaved()).toEqual([]);
  });

  it("保存失敗・競合・消失は未保存として扱い、再試行で保存済みに戻る", () => {
    const s = new DocumentsStore();
    s.register("d1", loaded("a.md"));
    s.markEdited("d1");
    s.failSave(must(s.beginSave("d1")), "書き込めませんでした");
    expect(displayStatus(must(s.get("d1")))).toBe("failed");
    expect(must(s.get("d1")).lastError).toBe("書き込めませんでした");
    expect(s.unsaved().map((d) => d.docId)).toEqual(["d1"]);
    s.markBlocked(must(s.beginSave("d1")), "conflict");
    expect(displayStatus(must(s.get("d1")))).toBe("conflict");
    s.markBlocked(must(s.beginSave("d1")), "missing");
    expect(displayStatus(must(s.get("d1")))).toBe("missing");
    s.finishSave(must(s.beginSave("d1")), fp("z"));
    expect(displayStatus(must(s.get("d1")))).toBe("saved");
    expect(must(s.get("d1")).lastError).toBeNull();
  });

  it("再読み込みと保存の交錯：古い保存の成功は無視し、新しい保存中に二重開始させず、古い指紋を採らない", () => {
    const s = new DocumentsStore();
    s.register("d1", loaded("a.md"));
    s.markEdited("d1");
    const t1 = must(s.beginSave("d1")); // 版 1 の保存
    s.markReloaded("d1", { ...loaded("a.md"), fingerprint: fp("reloaded") }); // 保険の動作：t1 を無効にする
    expect(s.isCurrent(t1)).toBe(false);
    s.markEdited("d1");
    const t2 = must(s.beginSave("d1")); // 版 2 の保存
    expect(s.finishSave(t1, fp("old"))).toBe(false); // 古い成功の通知
    const d = must(s.get("d1"));
    expect(d.phase).toBe("saving");
    expect(d.saving).toEqual(t2);
    expect(d.fingerprint.sha256).toBe("reloaded");
    expect(s.beginSave("d1")).toBeNull(); // 版 2 の保存中なので新しい保存は始められない
    expect(s.finishSave(t2, fp("new"))).toBe(true);
    expect(must(s.get("d1")).fingerprint.sha256).toBe("new");
    expect(hasUnsavedChanges(must(s.get("d1")))).toBe(false);
  });

  it("再読み込みと保存の交錯：古い保存の失敗・競合の通知も無視する", () => {
    const s = new DocumentsStore();
    s.register("d1", loaded("a.md"));
    s.markEdited("d1");
    const t1 = must(s.beginSave("d1"));
    s.markReloaded("d1", loaded("a.md"));
    expect(s.failSave(t1, "古い失敗")).toBe(false);
    expect(s.markBlocked(t1, "conflict")).toBe(false);
    const d = must(s.get("d1"));
    expect(displayStatus(d)).toBe("saved");
    expect(d.lastError).toBeNull();
    // 閉じたノートの保存結果も無視する
    const t2 = must(s.beginSave("d1"));
    s.unregister("d1");
    expect(s.finishSave(t2, fp("x"))).toBe(false);
  });

  it("外部変更の帯と読み込み直し（読み取り専用への切り替えを含む）", () => {
    const s = new DocumentsStore();
    s.register("d1", loaded("a.md"));
    s.markEdited("d1");
    s.setExternalChange("d1", true);
    expect(must(s.get("d1")).externalChange).toBe(true);
    s.markReloaded("d1", { ...loaded("a.md", "loneCr"), fingerprint: fp("ext"), eol: { crlf: 1, lf: 0, loneCr: 0 } });
    const d = must(s.get("d1"));
    expect(d.externalChange).toBe(false);
    expect(hasUnsavedChanges(d)).toBe(false);
    expect(eolKind(d.eol)).toBe("crlf");
    expect(displayStatus(d)).toBe("read-only");
    expect(s.beginSave("d1")).toBeNull(); // 読み取り専用は保存しない
    s.markReloaded("d1", loaded("a.md"));
    expect(displayStatus(must(s.get("d1")))).toBe("saved");
  });

  it("E6 へ渡す読み込みの情報：本文（BOM を除く・改行は原文のまま）・BOM・改行の数・指紋をそのまま持つ", () => {
    const s = new DocumentsStore();
    const text = "﻿本文\r\n二行目\n";
    s.register("d1", { ...loaded("a.md"), text, bom: true, eol: { crlf: 1, lf: 1, loneCr: 0 } });
    const d = must(s.get("d1"));
    expect(s.loadedText("d1")).toBe(text); // 本文先頭の U+FEFF も残る（createOriginal(text, bom) に渡す）
    expect(d.bom).toBe(true);
    expect(d.fingerprint).toEqual(fp("a"));
    expect(eolKind(d.eol)).toBe("mixed");
    s.markReloaded("d1", { ...loaded("a.md"), text: "新しい本文" });
    expect(s.loadedText("d1")).toBe("新しい本文");
    s.unregister("d1");
    expect(s.loadedText("d1")).toBeNull();
  });

  it("改行コードの表示の分類", () => {
    expect(eolKind({ crlf: 0, lf: 0, loneCr: 0 })).toBe("none");
    expect(eolKind({ crlf: 0, lf: 3, loneCr: 0 })).toBe("lf");
    expect(eolKind({ crlf: 0, lf: 0, loneCr: 1 })).toBe("cr");
    expect(eolKind({ crlf: 2, lf: 0, loneCr: 1 })).toBe("mixed");
  });

  it("読み取り専用はそれと分かる表示にする。開いていないノートの操作は例外", () => {
    const s = new DocumentsStore();
    s.register("d1", loaded("a.md", "loneCr"));
    expect(displayStatus(must(s.get("d1")))).toBe("read-only");
    s.unregister("d1");
    expect(s.get("d1")).toBeNull();
    expect(() => s.markEdited("d1")).toThrow();
  });
});

describe("IndexCacheStore", () => {
  it("索引の作成中は使えず、完成で使えるようになる", () => {
    const c = new IndexCacheStore();
    expect(c.status).toBe("closed");
    c.setStatus("building");
    expect(c.usable).toBe(false);
    c.setStatus("ready");
    expect(c.usable).toBe(true);
    c.setStatus("rescanning");
    expect(c.usable).toBe(false);
  });

  it("statusChanges は状態が変わったときだけ増える（invalidate・同じ状態では増えない。TS2）", () => {
    const c = new IndexCacheStore();
    expect(c.statusChanges).toBe(0);
    c.setStatus("ready");
    expect(c.statusChanges).toBe(1);
    c.invalidate();
    c.setStatus("ready");
    expect(c.statusChanges).toBe(1);
    c.setStatus("rescanning");
    c.setStatus("ready");
    expect(c.statusChanges).toBe(3);
  });

  it("取得中に索引が変わったら、古い結果を捨てる", () => {
    const c = new IndexCacheStore();
    c.setStatus("ready");
    const gen = c.generation;
    expect(c.setTags(gen, [{ tag: "仕事", count: 2, notes: ["a.md", "b.md"] }])).toBe(true);
    expect(c.tags).toEqual([{ tag: "仕事", count: 2, notes: ["a.md", "b.md"] }]);
    c.invalidate(); // vault-changed
    expect(c.tags).toBeNull();
    expect(c.setNoteNames(gen, [{ name: "古い", path: "古い.md" }])).toBe(false);
    expect(c.noteNames).toBeNull();
    expect(c.setNoteNames(c.generation, [{ name: "メモ", path: "仕事/メモ.md" }])).toBe(true);
    expect(c.noteNames).toEqual([{ name: "メモ", path: "仕事/メモ.md" }]);
  });

  it("バックリンクは 1 ノート分だけ覚え、別のノートには null を返す", () => {
    const c = new IndexCacheStore();
    c.setStatus("ready");
    c.setBacklinks(c.generation, "A.md", [{ path: "B.md", links: [{ line: 3, lineText: "[[A]]" }] }]);
    expect(c.backlinksOf("a.md")).toHaveLength(1);
    expect(c.backlinksOf("C.md")).toBeNull();
  });
});
