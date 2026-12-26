// 存在表示（L-04）・ノート名の取り直し・最近開いたノートのテスト。
import { describe, expect, it, vi } from "vitest";
import type { NoteName } from "../../ipc/generated/contract";
import { IndexCacheStore } from "../../stores/indexCache.svelte";
import type { EditorLink } from "../api";
import { d2State, marked } from "../decorators/inline/testing";
import { createLinkHooks } from "./hooks";
import { NoteNameSync } from "./noteNames.svelte";
import { RecentNotes } from "./recent";
import { classifyLink, NoteNameLookup, statusFromNames } from "./target";

const NAMES: NoteName[] = [
  { name: "a", path: "a.md" },
  { name: "B", path: "B.md" },
  { name: "会議 メモ", path: "仕事/会議 メモ.md" },
  { name: "メモ", path: "仕事/メモ.md" },
  { name: "メモ", path: "日記/メモ.md" },
  { name: "v1.2 メモ", path: "v1.2 メモ.md" },
];

const lookup = new NoteNameLookup(NAMES);

function link(kind: EditorLink["kind"], target: string, heading: string | null = null): EditorLink {
  return { kind, target, heading, from: 0, to: 1 };
}

describe("classifyLink（クリックの扱い）", () => {
  it("Wiki リンクは前後の空白を除き、見出しを付けて resolve_link に渡す", () => {
    expect(classifyLink(link("wiki", " ノート ", " 見出し "))).toEqual({
      type: "resolve",
      target: "ノート#見出し",
      kind: "wiki",
    });
  });

  it("Markdown リンクはエンコードのまま、見出しを元の形に戻して渡す", () => {
    expect(classifyLink(link("markdown", "a%20b.md", "%E8%A6%8B"))).toEqual({
      type: "resolve",
      target: "a%20b.md#%E8%A6%8B",
      kind: "markdown",
    });
  });

  it("外部リンクは http・https だけ開き、ほかは禁止", () => {
    expect(classifyLink(link("external", " https://x.example/ "))).toEqual({ type: "external", url: "https://x.example/" });
    expect(classifyLink(link("external", "javascript:x")).type).toBe("forbidden");
    expect(classifyLink(link("external", "file:///c:/")).type).toBe("forbidden");
  });

  it("Windows のドライブ名（C:/）はスキームとみなさない", () => {
    expect(classifyLink(link("markdown", "C:/a.md")).type).toBe("resolve");
  });
});

describe("statusFromNames（存在・未作成の表示分け。L-04）", () => {
  it.each([
    ["Wiki：ファイル名で探す（大文字・小文字を区別しない）", link("wiki", "b"), "exists"],
    ["Wiki：前後の空白は除く", link("wiki", "  a "), "exists"],
    ["Wiki：拡張子付き", link("wiki", "a.md"), "exists"],
    ["Wiki：無いノート", link("wiki", "無い"), "missing"],
    ["Wiki：パス付きは最上位から", link("wiki", "仕事/会議 メモ"), "exists"],
    ["Wiki：パス付きで別の場所", link("wiki", "日記/会議 メモ"), "missing"],
    ["Wiki：同名が複数でも存在する", link("wiki", "メモ"), "exists"],
    ["Wiki：ドットを含む名前", link("wiki", "v1.2 メモ"), "exists"],
    ["Wiki：見出しだけ（同じノート）", link("wiki", "", "見出し"), "exists"],
    ["Wiki：添付ファイルらしいもの（一覧に無いので不明）", link("wiki", "図.png"), "unknown"],
    ["Wiki：使えない文字", link("wiki", "a:b"), "unknown"],
    ["Wiki：.obsidian", link("wiki", ".obsidian/x"), "unknown"],
    ["Markdown：%XX を復号して探す", link("markdown", "%E4%BC%9A%E8%AD%B0%20%E3%83%A1%E3%83%A2.md"), "exists"],
    ["Markdown：相対パス", link("markdown", "./%E3%83%A1%E3%83%A2.md"), "exists"],
    ["Markdown：../ で上へ", link("markdown", "../a.md"), "exists"],
    ["Markdown：Vault の外", link("markdown", "../../a.md"), "unknown"],
    ["Markdown：%2F を含むものは解決しない", link("markdown", "%E4%BB%95%E4%BA%8B%2Fx.md"), "unknown"],
    ["Markdown：隠したスキーム", link("markdown", "java%73cript:x"), "unknown"],
    ["Markdown：無いノート", link("markdown", "./無い.md"), "missing"],
    ["外部 URL", link("external", "https://x.example/"), "unknown"],
  ] as const)("%s", (_name, l, expected) => {
    expect(statusFromNames(l, "仕事/元.md", lookup)).toBe(expected);
  });
});

describe("D2 の装飾とつないだ表示分け", () => {
  it("存在するリンクと未作成のリンクに別の class が付く", async () => {
    const cache = new IndexCacheStore();
    cache.setStatus("ready");
    const sync = new NoteNameSync({ cache, list: () => Promise.resolve(NAMES), onUpdated: () => {} });
    await sync.sync();
    const hooks = createLinkHooks({
      actionDeps: () => {
        throw new Error("使わない");
      },
      pathOf: () => "a.md",
      noteNames: sync,
      recent: new RecentNotes(),
      vaultRoot: () => null,
    });
    const s = d2State("[[B]] と [[無い]] と [x](%E3%81%AA%E3%81%84.md) と [y](a.md)\n\n末尾", undefined, hooks);
    expect(marked(s, "cm-lp-link-exists")).toEqual(["B", "y"]);
    expect(marked(s, "cm-lp-link-missing")).toEqual(["無い", "x"]);
  });

  it("ノート名の一覧がまだ無ければ unknown", () => {
    const sync = new NoteNameSync({ cache: new IndexCacheStore(), list: () => Promise.resolve([]), onUpdated: () => {} });
    const hooks = createLinkHooks({
      actionDeps: () => {
        throw new Error("使わない");
      },
      pathOf: () => "a.md",
      noteNames: sync,
      recent: new RecentNotes(),
      vaultRoot: () => null,
    });
    expect(hooks.linkStatus("d1", link("wiki", "a"))).toBe("unknown");
  });
});

describe("NoteNameSync（ノート名の取り直し）", () => {
  it("索引ができたら取り、キャッシュに入れ、存在表示を作り直させる", async () => {
    const cache = new IndexCacheStore();
    const list = vi.fn(() => Promise.resolve(NAMES));
    const onUpdated = vi.fn();
    const sync = new NoteNameSync({ cache, list, onUpdated });
    cache.setStatus("building");
    await sync.sync();
    expect(list).not.toHaveBeenCalled();
    cache.setStatus("ready");
    await sync.sync();
    expect(list).toHaveBeenCalledTimes(1);
    expect(cache.noteNames).toBe(NAMES);
    expect(sync.names).toBe(NAMES);
    expect(onUpdated).toHaveBeenCalledTimes(1);
    // 変わっていなければ取り直さない
    await sync.sync();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("索引が変わる（invalidate）と取り直す。取り直す間も前の一覧で表示を続ける", async () => {
    const cache = new IndexCacheStore();
    cache.setStatus("ready");
    let resolveList: (n: NoteName[]) => void = () => {};
    const list = vi.fn(() => new Promise<NoteName[]>((r) => (resolveList = r)));
    const sync = new NoteNameSync({ cache, list, onUpdated: () => {} });
    const first = sync.sync();
    resolveList(NAMES);
    await first;
    cache.invalidate();
    const second = sync.sync();
    expect(sync.lookup?.hasFileName("a.md")).toBe(true);
    const next = [{ name: "新", path: "新.md" }];
    resolveList(next);
    await second;
    expect(sync.names).toBe(next);
    expect(sync.lookup?.hasFileName("a.md")).toBe(false);
  });

  it("取っている間に索引が変わったら、古い結果は使わない", async () => {
    const cache = new IndexCacheStore();
    cache.setStatus("ready");
    let resolveList: (n: NoteName[]) => void = () => {};
    const sync = new NoteNameSync({
      cache,
      list: () => new Promise<NoteName[]>((r) => (resolveList = r)),
      onUpdated: () => {},
    });
    const p = sync.sync();
    cache.invalidate();
    resolveList(NAMES);
    await p;
    expect(sync.names).toBeNull();
    expect(cache.noteNames).toBeNull();
  });

  it("Vault を閉じる・開き直すと一覧を捨てる", async () => {
    const cache = new IndexCacheStore();
    cache.setStatus("ready");
    const onUpdated = vi.fn();
    const sync = new NoteNameSync({ cache, list: () => Promise.resolve(NAMES), onUpdated });
    await sync.sync();
    cache.setStatus("building");
    await sync.sync();
    expect(sync.names).toBeNull();
    expect(sync.lookup).toBeNull();
    expect(onUpdated).toHaveBeenCalledTimes(2);
  });
});

describe("RecentNotes", () => {
  it("新しい順の順位を返す（大文字・小文字を区別しない）", () => {
    const r = new RecentNotes();
    r.record("a.md");
    r.record("b.md");
    r.record("A.md");
    expect(r.rank("a.md")).toBe(0);
    expect(r.rank("b.md")).toBe(1);
    expect(r.rank("c.md")).toBeNull();
    r.clear();
    expect(r.rank("a.md")).toBeNull();
  });
});
