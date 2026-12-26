// Q4（性能試験）で見つけた問題の再発防止：フォルダの移動（vault-changed の renamed）を一覧に当てはめる処理が、
// 移動した項目ごとに一覧の全体を比べ直していたため、5,000 件の Vault で 531 件のフォルダを移動すると画面が 7〜11 秒止まった。
// - 直す前の当てはめ方（項目ごとの addEntry）と、結果の一覧が並びまで同じであること（乱数の変更の列で比べる）
// - 5,000 件の一覧で 531 件のフォルダを移動しても速いこと
import { describe, expect, it } from "vitest";
import type { EntryKind, FileEntry, VaultChange, VaultPath } from "../../ipc/generated/contract";
import { sameVaultPath } from "../../ipc/path";
import { isUnderVaultPath } from "../../stores/paths";
import { applyChanges, buildRows, parentOf, renamedPath } from "./treeModel";

/** 直す前の applyChanges（renamed を項目ごとの addEntry で当てはめる）。比べる相手 */
function addEntryReference(entries: FileEntry[], path: VaultPath, kind: EntryKind): FileEntry[] {
  const out = entries.filter((e) => !sameVaultPath(e.path, path));
  out.push({ path, kind, modified: null, created: null });
  for (let p = parentOf(path); p !== ""; p = parentOf(p)) {
    const parent = p;
    if (!out.some((e) => sameVaultPath(e.path, parent))) out.push({ path: parent, kind: "folder", modified: null, created: null });
  }
  return out;
}
function applyChangesReference(entries: readonly FileEntry[], changes: readonly VaultChange[]): FileEntry[] {
  let out = [...entries];
  for (const c of changes) {
    if (c.type === "created") out = addEntryReference(out, c.path, c.kind);
    else if (c.type === "removed") out = out.filter((e) => !isUnderVaultPath(e.path, c.path));
    else if (c.type === "renamed") {
      const moved: FileEntry[] = [];
      const rest: FileEntry[] = [];
      for (const e of out) {
        const to = renamedPath(e.path, c.from, c.to);
        if (to === null) rest.push(e);
        else moved.push({ path: to, kind: e.kind, modified: null, created: null });
      }
      out = rest;
      if (!moved.some((e) => sameVaultPath(e.path, c.to))) moved.push({ path: c.to, kind: c.kind, modified: null, created: null });
      for (const e of moved) out = addEntryReference(out, e.path, e.kind);
    }
  }
  return out;
}

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const app = "app" as const;

describe("フォルダの移動の当てはめ（Q4）", () => {
  it("直す前の当てはめ方と、結果の一覧が並びまで同じ（乱数の変更の列。大小の違う綴り・重複・取りこぼしを含む）", () => {
    const names = ["a", "B", "b", "仕事", "資料", "x y", "Ä", "ä"];
    for (let seed = 1; seed <= 40; seed++) {
      const rand = mulberry32(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
      const randomPath = (): VaultPath => {
        const depth = 1 + Math.floor(rand() * 3);
        return Array.from({ length: depth }, () => pick(names)).join("/");
      };
      let entries: FileEntry[] = [];
      for (let i = 0; i < 30; i++) {
        const path = randomPath();
        entries.push({ path: rand() < 0.5 ? `${path}.md` : path, kind: rand() < 0.5 ? "note" : "folder", modified: null, created: null });
      }
      // 一覧の中の同じキーの重複・親の欠けも、そのまま入れておく
      entries = entries.concat(entries.slice(0, 3).map((e) => ({ path: e.path.toUpperCase(), kind: e.kind, modified: null, created: null })));
      const changes: VaultChange[] = [];
      for (let i = 0; i < 12; i++) {
        const r = rand();
        if (r < 0.5) {
          const from = rand() < 0.8 ? pick(entries).path : randomPath();
          changes.push({ type: "renamed", from, to: randomPath(), kind: rand() < 0.5 ? "folder" : "note", origin: app });
        } else if (r < 0.75) {
          changes.push({ type: "created", path: randomPath(), kind: rand() < 0.5 ? "folder" : "note", origin: app, modified: null, created: null });
        } else {
          changes.push({ type: "removed", path: pick(entries).path, kind: "folder", origin: app });
        }
      }
      expect(applyChanges(entries, changes), `seed ${seed}`).toEqual(applyChangesReference(entries, changes));
    }
  });

  it("5,000 件の一覧で、531 件のフォルダを移動しても速い（直す前は数秒）", () => {
    const entries: FileEntry[] = [{ path: "ノート", kind: "folder", modified: null, created: null }];
    const folders = ["会議", "個人", "日報/2025", "日報/2026", "研究/論文", "研究/実験 データ", "仕事/案件 A", "仕事/案件 B (旧)"];
    for (const f of ["日報", "研究", "仕事"]) entries.push({ path: `ノート/${f}`, kind: "folder", modified: null, created: null });
    for (const f of folders) entries.push({ path: `ノート/${f}`, kind: "folder", modified: null, created: null });
    for (let i = 0; i < 5000; i++) {
      const folder = i < 531 ? "会議" : folders[1 + (i % (folders.length - 1))];
      entries.push({ path: `ノート/${folder}/議事録 ${i} (project).md`, kind: "note", modified: null, created: null });
    }
    const change: VaultChange = { type: "renamed", from: "ノート/会議", to: "ノート/個人/会議", kind: "folder", origin: app };
    const t0 = performance.now();
    const out = applyChanges(entries, [change]);
    const ms = performance.now() - t0;
    expect(out.filter((e) => e.path.startsWith("ノート/個人/会議/")).length).toBe(531);
    expect(out.some((e) => e.path.startsWith("ノート/会議"))).toBe(false);
    expect(out.length).toBe(entries.length);
    // 直す前はこの PC で数秒（Q4 の計測では画面が 7〜11 秒止まった）。機械の負荷で変わるので上限はゆるく
    expect(ms).toBeLessThan(1000);
  });
});

// ───────────── 並び順（TS1。設計書 12.5 の性能の (a)） ─────────────

describe("行の作り直し（buildRows）の性能：5,000 件で 6 つの並び順", () => {
  const ORDERS = ["nameAsc", "nameDesc", "modifiedDesc", "modifiedAsc", "createdDesc", "createdAsc"] as const;
  /** 実際の日時に近い 18 桁の FILETIME（乱数。同じ値も混ぜる） */
  function filetime(rand: () => number): string {
    return String(133_000_000_000_000_000 + Math.floor(rand() * 1_000_000) * 10_000_000);
  }

  function flat(): FileEntry[] {
    const rand = mulberry32(7);
    return Array.from({ length: 5000 }, (_, i) => ({
      path: `ノート ${i}.md`,
      kind: "note" as const,
      modified: filetime(rand),
      created: filetime(rand),
    }));
  }

  /** フォルダに分かれた 5,000 件（50 フォルダ × 100 件。すべて開く） */
  function nested(): { entries: FileEntry[]; open: Set<string> } {
    const rand = mulberry32(11);
    const entries: FileEntry[] = [];
    const open = new Set<string>();
    for (let f = 0; f < 50; f++) {
      const folder = `フォルダ ${f}`;
      entries.push({ path: folder, kind: "folder", modified: null, created: null });
      open.add(folder.toLowerCase());
      for (let n = 0; n < 100; n++) {
        entries.push({ path: `${folder}/メモ ${n}.md`, kind: "note", modified: filetime(rand), created: filetime(rand) });
      }
    }
    return { entries, open };
  }

  /** 1 回の作り直しの時間（ミリ秒。最初の 1 回は温めとして除き、2 回の中で最も遅いもの。並行して走るほかのテストの邪魔をしないよう少なくする） */
  function measure(run: () => void): number {
    run();
    let worst = 0;
    for (let i = 0; i < 2; i++) {
      const t0 = performance.now();
      run();
      worst = Math.max(worst, performance.now() - t0);
    }
    return worst;
  }

  it("5,000 件が 1 つのフォルダにある場合、どの並び順も 1 回 100 ミリ秒以内", () => {
    const entries = flat();
    for (const order of ORDERS) {
      let rows = 0;
      const ms = measure(() => {
        rows = buildRows(entries, new Set(), order).length;
      });
      expect(rows).toBe(5000);
      expect(ms, `${order}: ${ms.toFixed(1)} ms`).toBeLessThan(100);
    }
  });

  it("フォルダに分かれてすべて開いている場合も、どの並び順も 1 回 100 ミリ秒以内", () => {
    const { entries, open } = nested();
    for (const order of ORDERS) {
      let rows = 0;
      const ms = measure(() => {
        rows = buildRows(entries, open, order).length;
      });
      expect(rows).toBe(5050);
      expect(ms, `${order}: ${ms.toFixed(1)} ms`).toBeLessThan(100);
    }
  });
});
