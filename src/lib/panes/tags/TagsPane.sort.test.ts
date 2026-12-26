// @vitest-environment jsdom
//
// タグのペインの並び順の画面（TS2。設計書 12.9.3・12.9.4、S-06）：上の欄の「並び順」のボタンとメニュー（共通の SortMenu）、
// 索引の状態によらずボタンが出ること、取り直しで行が差し替わったときのスクロールの位置とフォーカスの戻し方・移し先。
import { afterEach, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import type { TagEntry } from "../../ipc/generated/contract";
import { deferred, describeError, flush, paneFixture, type PaneFixture } from "../testing/paneFixture";
import TagsPane from "./TagsPane.svelte";
import { TagsState } from "./tagsState.svelte";

const e = (tag: string, count: number): TagEntry => ({ tag, count, notes: Array.from({ length: count }, (_, i) => `${tag}-${i}.md`) });

let app: ReturnType<typeof mount> | null = null;
let target: HTMLElement;
let stopWatch: () => void = () => {};

afterEach(() => {
  stopWatch();
  stopWatch = () => {};
  if (app) unmount(app);
  app = null;
  target?.remove();
  document.body.innerHTML = "";
});

interface Setup {
  readonly f: PaneFixture;
  readonly state: TagsState;
  setList(list: TagEntry[] | Error): void;
  /** 次の get_tags を待たせる（返した deferred を解くまで） */
  hold(): ReturnType<typeof deferred<TagEntry[]>>;
}

async function setup(list: TagEntry[] | Error, ready = true): Promise<Setup> {
  const f = await paneFixture({}, ready);
  let current: TagEntry[] | Error = list;
  let held: ReturnType<typeof deferred<TagEntry[]>> | null = null;
  const state = new TagsState({
    cache: f.cache,
    getTags: () => {
      if (held) {
        const h = held;
        held = null;
        return h.promise;
      }
      return current instanceof Error ? Promise.reject(current) : Promise.resolve(current);
    },
    openNote: () => Promise.resolve(null),
    describeError,
  });
  stopWatch = state.watch(0);
  target = document.createElement("div");
  document.body.append(target);
  app = mount(TagsPane, { target, props: { tags: state } });
  await flush();
  flushSync();
  return {
    f,
    state,
    setList: (l) => {
      current = l;
    },
    hold: () => {
      held = deferred();
      return held;
    },
  };
}

const button = () => target.querySelector<HTMLButtonElement>(".tags-pane .toolbar .sort-button");
const menu = () => target.querySelector<HTMLElement>(".sort-menu[role='menu']");
function must<T>(v: T | null | undefined, what: string): T {
  if (v === null || v === undefined) throw new Error(`ありません：${what}`);
  return v;
}
const rowEls = () => [...target.querySelectorAll<HTMLElement>(".tag-tree [role='treeitem']")];
const rowNames = () => rowEls().map((r) => r.dataset.tag);
const row = (tag: string) => {
  const r = rowEls().find((x) => x.dataset.tag === tag);
  if (!r) throw new Error(`行がありません：${tag}`);
  return r;
};
const tree = () => target.querySelector<HTMLElement>(".tag-tree");
function key(el: Element, k: string): void {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  flushSync();
}
/** 索引を変えて取り直し、行が差し替わるまで進める */
async function refetch(s: Setup, list: TagEntry[] | Error): Promise<void> {
  s.setList(list);
  s.f.cache.invalidate();
  await flush();
  flushSync();
}

describe("並び順のボタンとメニュー（設計書 12.9.3）", () => {
  it("上の欄にボタンがあり、メニューは 4 項目。今の並び順に印。選ぶと行が並び直り、ボタンへフォーカスが戻る", async () => {
    await setup([e("a", 1), e("b", 3), e("c", 2)]);
    const b = button();
    expect(b).not.toBeNull();
    expect(b?.getAttribute("aria-label")).toBe("並び順：タグ名（A→Z）");
    expect(b?.getAttribute("aria-haspopup")).toBe("menu");
    expect(b?.getAttribute("aria-expanded")).toBe("false");
    expect(rowNames()).toEqual(["a", "b", "c"]);
    b?.click();
    await flush();
    flushSync();
    expect(menu()?.getAttribute("aria-label")).toBe("タグの並び順");
    expect(b?.getAttribute("aria-expanded")).toBe("true");
    const items = [...(menu()?.querySelectorAll<HTMLElement>("[role='menuitemradio']") ?? [])];
    expect(items.map((i) => i.textContent?.replace("✓", "").trim())).toEqual([
      "タグ名（A→Z）",
      "タグ名（Z→A）",
      "該当数（多い順）",
      "該当数（少ない順）",
    ]);
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    expect(document.activeElement).toBe(items[0]);
    // ↓ 2 回で該当数（多い順）、Enter で選ぶ
    key(must(menu(), "メニュー"), "ArrowDown");
    key(must(menu(), "メニュー"), "ArrowDown");
    expect(document.activeElement).toBe(items[2]);
    (document.activeElement as HTMLElement).click();
    flushSync();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button());
    expect(rowNames()).toEqual(["b", "c", "a"]);
    expect(button()?.getAttribute("aria-label")).toBe("並び順：該当数（多い順）");
  });

  it("キーボード：ボタンの ↓ で開き今の項目へ。Home・End・端で回る。Esc でボタンへ戻る", async () => {
    await setup([e("a", 1)]);
    button()?.focus();
    key(must(button(), "ボタン"), "ArrowDown");
    await flush();
    flushSync();
    const items = [...(menu()?.querySelectorAll<HTMLElement>("[role='menuitemradio']") ?? [])];
    expect(document.activeElement).toBe(items[0]);
    key(must(menu(), "メニュー"), "End");
    expect(document.activeElement).toBe(items[3]);
    key(must(menu(), "メニュー"), "ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    key(must(menu(), "メニュー"), "ArrowUp");
    expect(document.activeElement).toBe(items[3]);
    key(must(menu(), "メニュー"), "Home");
    expect(document.activeElement).toBe(items[0]);
    key(must(menu(), "メニュー"), "Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("索引の作成中・読み込み中・エラー・タグが 0 個でもボタンが出て選べ、一覧が出たときにその並び順になる", async () => {
    const s = await setup([e("a", 1), e("b", 2)], false);
    // 索引の作成中（文言はアプリ全体の索引の状態から作るので、ここでは状態と表示の有無を見る）
    expect(s.state.view.kind).toBe("unavailable");
    expect(target.querySelector(".tags-pane .notice")).not.toBeNull();
    expect(button()).not.toBeNull();
    s.state.setSortOrder("countDesc");
    flushSync();
    expect(button()?.getAttribute("aria-label")).toBe("並び順：該当数（多い順）");
    const h = s.hold();
    s.f.mock.completeIndexing();
    s.f.cache.setStatus("ready");
    await flush();
    flushSync();
    expect(target.textContent).toContain("タグを読み込み中");
    expect(button()).not.toBeNull();
    h.resolve([e("a", 1), e("b", 2)]);
    await flush();
    flushSync();
    expect(rowNames()).toEqual(["b", "a"]);
    await refetch(s, []);
    expect(target.textContent).toContain("タグはありません");
    expect(button()).not.toBeNull();
    await refetch(s, new Error("読めない"));
    expect(target.textContent).toContain("タグを読み込めませんでした");
    expect(button()).not.toBeNull();
  });

  it("Vault を開いていないときは上の欄を出さない", async () => {
    const s = await setup([e("a", 1)]);
    s.f.cache.setStatus("closed");
    await flush();
    flushSync();
    expect(button()).toBeNull();
  });
});

describe("取り直しの間の表示（設計書 12.9.4）", () => {
  it("取り直しの間も前の木の行が出たまま（「タグを読み込み中…」を出さない）。同じタグの行の要素は保たれる", async () => {
    const s = await setup([e("a", 1), e("b", 2)]);
    const before = row("a");
    const h = s.hold();
    s.f.cache.invalidate();
    await flush();
    flushSync();
    expect(target.textContent).not.toContain("タグを読み込み中");
    expect(rowNames()).toEqual(["a", "b"]);
    h.resolve([e("a", 5), e("b", 2)]);
    await flush();
    flushSync();
    expect(row("a")).toBe(before);
    expect(row("a").querySelector(".count")?.textContent).toBe("5");
  });

  it("フォーカスのある行が並べ替えで動いても（その行が動く・ほかの行が動く）、フォーカスはその行に残る", async () => {
    const s = await setup([e("a", 1), e("b", 2), e("c", 3)]);
    s.state.setSortOrder("countDesc");
    flushSync();
    expect(rowNames()).toEqual(["c", "b", "a"]);
    const a = row("a");
    a.focus();
    await refetch(s, [e("a", 9), e("b", 2), e("c", 3)]); // a が先頭へ動く
    expect(rowNames()).toEqual(["a", "c", "b"]);
    expect(row("a")).toBe(a);
    expect(document.activeElement).toBe(a);
    await refetch(s, [e("a", 9), e("b", 20), e("c", 30)]); // ほかの行が a の前へ動く
    expect(rowNames()).toEqual(["c", "b", "a"]);
    expect(document.activeElement).toBe(a);
  });

  it("取り直しの間に利用者がほかの所へフォーカスを移していたら、行へ戻さない", async () => {
    const s = await setup([e("a", 1), e("b", 2)]);
    const outside = document.createElement("input");
    document.body.append(outside);
    row("a").focus();
    const h = s.hold();
    s.f.cache.invalidate();
    await flush();
    outside.focus();
    h.resolve([e("a", 3), e("b", 2)]);
    await flush();
    flushSync();
    expect(document.activeElement).toBe(outside);
    // 行が消えた場合も、ほかの所のフォーカスは奪わない
    await refetch(s, [e("b", 2)]);
    expect(document.activeElement).toBe(outside);
  });

  it("フォーカスのある行のタグが無くなったら、ほかの行が残ればツリー自体へ、最後のタグならボタンへ", async () => {
    const s = await setup([e("a", 1), e("b", 2)]);
    row("b").focus();
    await refetch(s, [e("a", 1)]);
    expect(document.activeElement).toBe(tree());
    row("a").focus();
    await refetch(s, []);
    expect(target.textContent).toContain("タグはありません");
    expect(document.activeElement).toBe(button());
  });

  it("続けて消える：行が消えてツリー自体へ移った後、残りのタグも消えたらボタンへ", async () => {
    const s = await setup([e("a", 1), e("b", 2)]);
    row("b").focus();
    await refetch(s, [e("a", 1)]);
    expect(document.activeElement).toBe(tree());
    await refetch(s, []);
    expect(document.activeElement).toBe(button());
  });

  it("ツリー自体にフォーカスがあるまま取り直しに失敗した・索引が使えなくなったら、ボタンへ移す", async () => {
    const s = await setup([e("a", 1)]);
    must(tree(), "ツリー").focus();
    await refetch(s, new Error("読めない"));
    expect(document.activeElement).toBe(button());
    await refetch(s, [e("a", 1)]);
    must(tree(), "ツリー").focus();
    s.f.cache.setStatus("rescanning");
    await flush();
    flushSync();
    expect(tree()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it("行にフォーカスがあるまま取り直しに失敗したら、ボタンへ移す", async () => {
    const s = await setup([e("a", 1)]);
    row("a").focus();
    await refetch(s, new Error("読めない"));
    expect(target.textContent).toContain("タグを読み込めませんでした");
    expect(document.activeElement).toBe(button());
  });

  it("スクロールの位置：差し替えでずれたら、差し替えの直前の値に戻す", async () => {
    const s = await setup([e("a", 1), e("b", 2)]);
    const t = must(tree(), "ツリー");
    // jsdom はレイアウトを持たないので、scrollTop を差し替える：差し替えの直前の読み取りは 120、その後は 0（ずれた）を返す
    let reads = 0;
    let armed = false;
    const assigned: number[] = [];
    Object.defineProperty(t, "scrollTop", {
      configurable: true,
      get: () => (armed && reads++ === 0 ? 120 : 0),
      set: (v: number) => assigned.push(v),
    });
    armed = true;
    await refetch(s, [e("a", 1), e("b", 2), e("c", 3)]);
    expect(assigned).toEqual([120]);
  });
});
