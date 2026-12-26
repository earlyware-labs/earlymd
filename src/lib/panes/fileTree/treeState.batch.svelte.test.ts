// @vitest-environment jsdom
// PF1：ファイルツリーが vault-changed の変更をためて、1 フレームの分をまとめて当てはめること。
// リンクの書き換えは書き換えたノート 1 件ごとに vault-changed が届くので、1 件ずつ一覧と行を作り直すと画面が追いつかなかった。
// - まとめる：何個ためても予約は 1 回、当てはめで行（rows）の作り直しは 1 回
// - 順番：画面が自分で起こす変更（applyChanges・noteSaved・replaceAll・選択など）の前に、ためた変更を先に当てはめる
// - 捨てる：新しい一覧で作り直す（reset。Vault を閉じた・開き終えた）ときは捨て、予約も取り消す
// - 読む：画面の処理から読む（find・kindOf・entries）ときは先に当てはめる。描画・派生の値の中では当てはめない
// - 既定の予約（frameScheduler）：次のフレームか FLUSH_FALLBACK_MS の早い方で 1 回だけ
// ファイル名を .svelte.test.ts にして、テストの中で $effect・$derived を使う。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileEntry, VaultChange } from "../../ipc/generated/contract";
import { FLUSH_FALLBACK_MS, FileTreeStore, frameScheduler, type FlushScheduler } from "./treeState.svelte";

/** 手で動かす予約。予約された回数・取り消された回数を数える。 */
class ManualScheduler {
  scheduled = 0;
  cancelled = 0;
  #flush: (() => void) | null = null;
  readonly schedule: FlushScheduler = (flush) => {
    this.scheduled++;
    this.#flush = flush;
    return () => {
      if (this.#flush === flush) {
        this.#flush = null;
        this.cancelled++;
      }
    };
  };
  get waiting(): boolean {
    return this.#flush !== null;
  }
  run(): void {
    const f = this.#flush;
    this.#flush = null;
    f?.();
  }
}

const note = (path: string, modified: string | null = "100"): FileEntry => ({ path, kind: "note", modified, created: "50" });
const folder = (path: string): FileEntry => ({ path, kind: "folder", modified: null, created: null });
const created = (path: string): VaultChange => ({ type: "created", path, kind: "note", origin: "external", modified: "200", created: "200" });
const removed = (path: string): VaultChange => ({ type: "removed", path, kind: "note", origin: "external" });
const modified = (path: string, at: string): VaultChange => ({
  type: "modified",
  path,
  origin: "app",
  fingerprint: { modified: at, size: 1, sha256: "x" },
  created: null,
});
const renamed = (from: string, to: string, kind: "note" | "folder" = "folder"): VaultChange => ({ type: "renamed", from, to, kind, origin: "app" });

function setup(entries: FileEntry[] = [folder("会議"), note("会議/a.md"), note("会議/b.md"), folder("個人"), note("メモ.md")]) {
  const sched = new ManualScheduler();
  const persisted: string[][] = [];
  const store = new FileTreeStore((f) => persisted.push([...f]), () => {}, sched.schedule);
  store.reset(entries);
  return { store, sched, persisted };
}

/** rows を読まずに一覧の中身を見る（$effect.tracking() の中で読むので、ためた変更を当てはめない） */
function rawPaths(store: FileTreeStore): string[] {
  let out: string[] = [];
  const stop = $effect.root(() => {
    // 派生の値の計算の中で読む（$effect.tracking() が真）
    const d = $derived(store.entries.map((e) => e.path));
    const read = () => d;
    out = read();
  });
  stop();
  return out;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.useRealTimers();
});

/** $effect の実行を待つ（effect はマイクロタスクでまとめて走る） */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

describe("まとめて当てはめる", () => {
  it("何個ためても予約は 1 回で、予約が動くまで一覧は変わらず、動いたら届いた順にすべて当てはめる", () => {
    const { store, sched } = setup();
    store.queueChanges([modified("会議/a.md", "300")]);
    store.queueChanges([created("会議/c.md")]);
    store.queueChanges([removed("会議/c.md"), created("会議/d.md")]);
    store.queueChanges([]);
    expect(sched.scheduled).toBe(1);
    expect(rawPaths(store)).not.toContain("会議/d.md");
    expect(sched.waiting).toBe(true); // 派生の値の中で読んでも当てはめていない
    sched.run();
    expect(store.find("会議/a.md")?.modified).toBe("300");
    expect(store.find("会議/c.md")).toBeNull(); // created の後の removed（順番どおり）
    expect(store.find("会議/d.md")).not.toBeNull();
    // 当てはめた後に届いた変更は、新しく予約する
    store.queueChanges([modified("会議/b.md", "400")]);
    expect(sched.scheduled).toBe(2);
  });

  it("690 個の modified を 1 フレームでまとめると、行（rows）の作り直しは 1 回だけ", async () => {
    const entries = [folder("会議"), ...Array.from({ length: 690 }, (_, i) => note(`会議/n${i}.md`))];
    const { store, sched } = setup(entries);
    store.setExpanded("会議", true);
    let runs = 0;
    cleanups.push(
      $effect.root(() => {
        $effect(() => {
          void store.rows;
          runs++;
        });
      }),
    );
    await settle();
    expect(runs).toBe(1);
    for (let i = 0; i < 690; i++) store.queueChanges([modified(`会議/n${i}.md`, String(1000 + i))]);
    await settle();
    expect(runs).toBe(1); // ためるだけでは作り直さない
    sched.run();
    await settle();
    expect(runs).toBe(2);
    expect(store.find("会議/n689.md")?.modified).toBe("1689");
  });
});

describe("画面が自分で起こす変更の前に、ためた変更を先に当てはめる（順番）", () => {
  it("applyChanges：ためた created の後に画面の removed（逆にすると残る）", () => {
    const { store, sched } = setup();
    store.queueChanges([created("会議/新.md")]);
    store.applyChanges([removed("会議/新.md")]);
    expect(store.find("会議/新.md")).toBeNull();
    expect(sched.waiting).toBe(false); // 予約は取り消した
    expect(sched.cancelled).toBe(1);
  });

  it("フォルダの移動：監視からの renamed と書き換えの modified がたまったまま、画面が renamed を当てはめて reveal・select する", () => {
    const { store } = setup();
    store.setExpanded("会議", true);
    store.queueChanges([renamed("会議", "個人/会議")]);
    store.queueChanges([modified("個人/会議/a.md", "900")]);
    store.applyChanges([renamed("会議", "個人/会議")]); // 同じ移動を画面も当てはめる（moveAndPresent）
    store.reveal("個人/会議");
    store.select("個人/会議");
    expect(store.find("個人/会議/a.md")?.modified).toBe("900");
    expect(store.find("会議")).toBeNull();
    expect(store.expandedFolders).toEqual(["個人/会議", "個人"]);
    expect(store.selected).toBe("個人/会議");
  });

  it("noteSaved：ためた renamed（ノートの移動）の後なので、移動先の項目の日時を更新し、二重に足さない", () => {
    const { store } = setup();
    store.queueChanges([renamed("メモ.md", "個人/メモ.md", "note")]);
    store.noteSaved("個人/メモ.md", { modified: "777", size: 1, sha256: "x" });
    expect(store.entries.filter((e) => e.path === "個人/メモ.md")).toHaveLength(1);
    expect(store.find("個人/メモ.md")?.modified).toBe("777");
    expect(store.find("メモ.md")).toBeNull();
  });

  it("replaceAll：ためた renamed で選択と名前の入力中の行を付け替えてから、一覧を置き換える", () => {
    const { store } = setup();
    store.select("会議/a.md");
    store.startEditing({ mode: "rename", path: "会議/b.md" });
    store.queueChanges([renamed("会議", "個人/会議")]);
    store.replaceAll([folder("個人"), folder("個人/会議"), note("個人/会議/a.md"), note("個人/会議/b.md")]);
    expect(store.selected).toBe("個人/会議/a.md");
    expect(store.editing).toEqual({ mode: "rename", path: "個人/会議/b.md" });
  });

  it("選択・開いているフォルダ・入力中の行・並べ直しの停止を変える前にも当てはめる", () => {
    for (const act of [
      (s: FileTreeStore) => s.select(null),
      (s: FileTreeStore) => s.setExpanded("個人", true),
      (s: FileTreeStore) => s.toggle("個人"),
      (s: FileTreeStore) => s.reveal("個人/x.md"),
      (s: FileTreeStore) => s.collapseAll(),
      (s: FileTreeStore) => s.startEditing({ mode: "create", kind: "note", folder: "" }),
      (s: FileTreeStore) => s.endEditing(),
      (s: FileTreeStore) => s.freeze("treeDrag"),
      (s: FileTreeStore) => s.restoreExpanded([]),
    ]) {
      const { store, sched } = setup();
      store.queueChanges([created("会議/新.md")]);
      act(store);
      expect(sched.waiting).toBe(false);
      expect(rawPaths(store)).toContain("会議/新.md");
    }
  });

  it("並べ直しの停止：止める前の日時の変化は写しに入り、止めている間の日時の変化は並びを変えない", () => {
    const { store, sched } = setup([folder("会議"), note("会議/a.md", "100"), note("会議/b.md", "200")]);
    store.setSortOrder("modifiedDesc");
    store.setExpanded("会議", true);
    store.queueChanges([modified("会議/a.md", "300")]); // 止める前に届いた
    store.freeze("treeDrag");
    expect(store.rows.map((r) => r.path)).toEqual(["会議", "会議/a.md", "会議/b.md"]);
    store.queueChanges([modified("会議/b.md", "400")]); // 止めている間に届いた
    sched.run();
    expect(store.rows.map((r) => r.path)).toEqual(["会議", "会議/a.md", "会議/b.md"]);
    store.unfreeze("treeDrag");
    expect(store.rows.map((r) => r.path)).toEqual(["会議", "会議/b.md", "会議/a.md"]);
  });
});

describe("新しい一覧で作り直すときは捨てる", () => {
  it("reset：ためた変更を捨て、予約を取り消す（後で予約が動いても当てはめない）", () => {
    const { store, sched } = setup();
    store.queueChanges([created("前の/幽霊.md")]);
    store.reset([note("新しい.md")]);
    expect(sched.waiting).toBe(false);
    expect(sched.cancelled).toBe(1);
    store.flushPending();
    expect(store.entries.map((e) => e.path)).toEqual(["新しい.md"]);
  });
});

describe("読むときに当てはめる", () => {
  it("find・kindOf・entries・targetFolder は、ためた変更を当てはめてから読む", () => {
    for (const read of [
      (s: FileTreeStore) => s.find("会議/新.md") !== null,
      (s: FileTreeStore) => s.kindOf("会議/新.md") === "note",
      (s: FileTreeStore) => s.entries.some((e) => e.path === "会議/新.md"),
      (s: FileTreeStore) => (s.targetFolder(), s.find("会議/新.md") !== null),
    ]) {
      const { store, sched } = setup();
      store.queueChanges([created("会議/新.md")]);
      expect(read(store)).toBe(true);
      expect(sched.waiting).toBe(false);
    }
  });

  it("描画・派生の値の中で読んでも当てはめない（状態を書き換えない）。予約が動けば派生の値も変わる", async () => {
    const { store, sched } = setup();
    // ためた後に、派生の値を初めて計算する（ためた変更がある間に、$effect.tracking() が真の find を通る）
    store.queueChanges([created("会議/新.md")]);
    const seen: boolean[] = [];
    let evaluated = 0;
    cleanups.push(
      $effect.root(() => {
        const has = $derived.by(() => {
          evaluated++;
          return store.find("会議/新.md") !== null;
        });
        $effect(() => {
          seen.push(has);
        });
      }),
    );
    await settle();
    expect(evaluated).toBe(1);
    expect(seen).toEqual([false]); // 古い一覧を返した
    expect(sched.waiting).toBe(true); // 当てはめていない（予約が残る）
    sched.run();
    await settle();
    expect(seen).toEqual([false, true]);
  });
});

describe("既定の予約（frameScheduler）", () => {
  it("requestAnimationFrame が無い（表示されていない・テストの環境）ときは FLUSH_FALLBACK_MS 後に 1 回だけ呼ぶ。取り消せば呼ばない", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", undefined);
    try {
      const f = vi.fn();
      frameScheduler(f);
      vi.advanceTimersByTime(FLUSH_FALLBACK_MS - 1);
      expect(f).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(f).toHaveBeenCalledTimes(1);
      const g = vi.fn();
      frameScheduler(g)();
      vi.advanceTimersByTime(FLUSH_FALLBACK_MS * 2);
      expect(g).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("次のフレームで呼び、その後に時間が来ても二度は呼ばない。取り消せばフレームも時間も呼ばない", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames[id - 1] = () => {};
    });
    try {
      const f = vi.fn();
      frameScheduler(f);
      frames[0](0);
      expect(f).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(FLUSH_FALLBACK_MS);
      expect(f).toHaveBeenCalledTimes(1);
      const g = vi.fn();
      frameScheduler(g)();
      frames[1](0);
      vi.advanceTimersByTime(FLUSH_FALLBACK_MS);
      expect(g).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
