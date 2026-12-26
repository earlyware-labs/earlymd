// @vitest-environment jsdom
//
// タグのペインの並び順（TS2。設計書 12.9、S-06）：4 つの並び順の並べ方（階層・同じ数・名前の比べ方）、状態（選ぶ・保存・
// 取り直しでの並べ直し）、取り直しの間に前の木を出し続けること（古い応答を混ぜない）。後半は E1 の openVaultAt を通して、
// Vault ごとの状態（tagSortOrder）との結合を確かめる。
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TagEntry, TagSortOrder } from "../../ipc/generated/contract";
import { StubEditorController } from "../../editor/stub";
import { ipc, setIpcBackend } from "../../ipc/ipc";
import { MockBackend } from "../../ipc/mock/mockBackend";
import type { ShellContext } from "../../shell/context";
import { flushVaultState, openVaultAt, updateVaultState, workspace } from "../../shell/workspace.svelte";
import { indexCache } from "../../stores/indexCache.svelte";
import { DocumentsStore } from "../../stores/documents.svelte";
import { TabsStore } from "../../stores/tabs.svelte";
import { DeferredBackend } from "../fileTree/testing/deferredBackend";
import { deferred, describeError, flush, paneFixture, type PaneFixture } from "../testing/paneFixture";
import { installTagsOrder } from "./appTags";
import { TagsState } from "./tagsState.svelte";
import { buildTagTree, TAG_SORT_ORDERS, tagSortOrderLabel, visibleTagRows, type TagNode } from "./tagTree";

const e = (tag: string, count: number, notes: string[] = Array.from({ length: count }, (_, i) => `${tag}-${i}.md`)): TagEntry => ({
  tag,
  count,
  notes,
});

// 大文字・小文字、数字（自然順にしない）、全角、日本語（ひらがな・カタカナ・漢字）、階層、同じ数を含む
const ENTRIES: TagEntry[] = [
  e("仕事", 4),
  e("仕事/会議", 3),
  e("仕事/会議/週次", 2),
  e("仕事/会議/月次", 2),
  e("仕事/日報", 1),
  e("apple", 2),
  e("Banana", 5),
  e("v10", 3),
  e("v2", 3),
  e("ａｂｃ", 1),
  e("あ", 1),
  e("ア", 1),
  e("亜", 1),
];

const names = (nodes: readonly TagNode[]) => nodes.map((n) => n.name);
function child(nodes: readonly TagNode[], name: string): TagNode {
  const n = nodes.find((x) => x.name === name);
  if (!n) throw new Error(name);
  return n;
}

describe("並べ方（tagTree。設計書 12.9.1）", () => {
  it("選択肢の表示と順（メニューの並び）", () => {
    expect(TAG_SORT_ORDERS.map((o) => [o.value, o.label])).toEqual([
      ["nameAsc", "タグ名（A→Z）"],
      ["nameDesc", "タグ名（Z→A）"],
      ["countDesc", "該当数（多い順）"],
      ["countAsc", "該当数（少ない順）"],
    ]);
    expect(tagSortOrderLabel("countAsc")).toBe("該当数（少ない順）");
  });

  it("nameAsc：キー（小文字）の符号の順。大文字・小文字を区別せず、数字の自然順にしない。日本語は符号の順、全角は後", () => {
    const tree = buildTagTree(ENTRIES, "nameAsc");
    expect(names(tree)).toEqual(["apple", "Banana", "v10", "v2", "あ", "ア", "亜", "仕事", "ａｂｃ"]);
    // 既定（引数なし）も同じ
    expect(names(buildTagTree(ENTRIES))).toEqual(names(tree));
    const work = child(tree, "仕事");
    expect(names(work.children)).toEqual(["会議", "日報"]);
    expect(names(child(work.children, "会議").children)).toEqual(["月次", "週次"]);
  });

  it("nameDesc：どの階層でも nameAsc のちょうど逆", () => {
    const asc = buildTagTree(ENTRIES, "nameAsc");
    const desc = buildTagTree(ENTRIES, "nameDesc");
    expect(names(desc)).toEqual(names(asc).reverse());
    const work = child(desc, "仕事");
    expect(names(work.children)).toEqual(["日報", "会議"]);
    expect(names(child(work.children, "会議").children)).toEqual(["週次", "月次"]);
  });

  it("countDesc：件数の多い順、同じ数はタグ名の昇順。親の位置は子孫を含む件数", () => {
    const tree = buildTagTree(ENTRIES, "countDesc");
    expect(tree.map((n) => [n.name, n.count])).toEqual([
      ["Banana", 5],
      ["仕事", 4], // 子孫を含む件数（4）で、v10・v2（3）より上
      ["v10", 3],
      ["v2", 3],
      ["apple", 2],
      ["あ", 1],
      ["ア", 1],
      ["亜", 1],
      ["ａｂｃ", 1],
    ]);
    const work = child(tree, "仕事");
    expect(names(work.children)).toEqual(["会議", "日報"]);
    expect(names(child(work.children, "会議").children)).toEqual(["月次", "週次"]);
  });

  it("countAsc：件数の少ない順、同じ数は（向きによらず）タグ名の昇順。子は親の外に出ない", () => {
    const tree = buildTagTree(ENTRIES, "countAsc");
    expect(names(tree)).toEqual(["あ", "ア", "亜", "ａｂｃ", "apple", "v10", "v2", "仕事", "Banana"]);
    const work = child(tree, "仕事");
    expect(names(work.children)).toEqual(["日報", "会議"]);
    expect(names(child(work.children, "会議").children)).toEqual(["月次", "週次"]);
    // 子は親の下だけにある
    expect(tree.some((n) => n.name === "会議" || n.name === "日報")).toBe(false);
  });

  it("親が欠けていて子のノートから補った場合も、補った件数で並ぶ", () => {
    const entries = [e("x/a", 1, ["n1.md"]), e("x/b", 2, ["n1.md", "n2.md"]), e("y", 3), e("z", 1)];
    expect(buildTagTree(entries, "countDesc").map((n) => [n.name, n.count])).toEqual([
      ["y", 3],
      ["x", 2],
      ["z", 1],
    ]);
    expect(names(buildTagTree(entries, "countAsc"))).toEqual(["z", "x", "y"]);
  });

  it("visibleTagRows は開いた階層の子だけを、並べた順に出す", () => {
    const tree = buildTagTree(ENTRIES, "countAsc");
    const rows = visibleTagRows(tree, new Set(["仕事", "仕事/会議"]));
    const at = rows.findIndex((r) => r.node.name === "仕事");
    expect(rows.slice(at, at + 5).map((r) => [r.node.name, r.depth])).toEqual([
      ["仕事", 0],
      ["日報", 1],
      ["会議", 1],
      ["月次", 2],
      ["週次", 2],
    ]);
    expect(rows[at + 5].node.name).toBe("Banana");
  });
});

// ───────────── 状態（TagsState） ─────────────

function makeState(f: PaneFixture, getTags: () => Promise<TagEntry[]>): { state: TagsState; persisted: TagSortOrder[] } {
  const persisted: TagSortOrder[] = [];
  const state = new TagsState({
    cache: f.cache,
    getTags,
    openNote: (path) => f.open(path),
    describeError,
    persistOrder: (order) => persisted.push(order),
  });
  return { state, persisted };
}

const rowNames = (state: TagsState) => state.rows.map((r) => r.node.name);

describe("並び順の状態（設計書 12.9.3〜12.9.5）", () => {
  it("既定は nameAsc。選ぶと並びが変わって保存され、同じ並び順を選んでも保存しない。選んだタグ・開いた階層は変わらない", async () => {
    const f = await paneFixture({});
    const { state, persisted } = makeState(f, () => Promise.resolve(ENTRIES));
    await state.sync();
    expect(state.sortOrder).toBe("nameAsc");
    state.select("仕事/会議");
    state.toggle("仕事");
    state.setSortOrder("countDesc");
    expect(rowNames(state).slice(0, 4)).toEqual(["Banana", "仕事", "会議", "日報"]);
    expect(state.selected?.tag).toBe("仕事/会議");
    expect(state.expanded.has("仕事")).toBe(true);
    state.setSortOrder("countDesc");
    expect(persisted).toEqual(["countDesc"]);
  });

  it("取り直して件数が変わると、その場の並び順ですぐ並び直る。選んだタグはキーで保たれる", async () => {
    const f = await paneFixture({});
    let list = [e("a", 1), e("b", 2), e("c", 3)];
    const { state } = makeState(f, () => Promise.resolve(list));
    await state.sync();
    state.setSortOrder("countDesc");
    state.select("a");
    expect(rowNames(state)).toEqual(["c", "b", "a"]);
    list = [e("a", 5), e("b", 2), e("c", 3)];
    f.cache.invalidate();
    await state.sync();
    expect(rowNames(state)).toEqual(["a", "c", "b"]);
    expect(state.selected?.count).toBe(5);
  });

  it("restoreSortOrder：読み込む前に選んでいなければ読み込んだ値、選んでいれば選んだ方を残して保存し直す。resetForVault で既定に戻る", async () => {
    const f = await paneFixture({});
    const { state, persisted } = makeState(f, () => Promise.resolve(ENTRIES));
    state.restoreSortOrder("countAsc");
    expect(state.sortOrder).toBe("countAsc");
    expect(persisted).toEqual([]);
    state.resetForVault();
    expect(state.sortOrder).toBe("nameAsc");
    state.setSortOrder("nameDesc");
    state.restoreSortOrder("countAsc");
    expect(state.sortOrder).toBe("nameDesc");
    expect(persisted).toEqual(["nameDesc", "nameDesc"]);
    state.resetForVault();
    state.restoreSortOrder("countDesc");
    expect(state.sortOrder).toBe("countDesc");
  });
});

describe("取り直しの間の表示（設計書 12.9.4）", () => {
  it("一度受け取った後は、取り直しの間も前の木を出し、届いたら差し替える。最初の一覧の前は loading", async () => {
    const f = await paneFixture({});
    let next = deferred<TagEntry[]>();
    const { state } = makeState(f, () => next.promise);
    const first = state.sync();
    expect(state.view.kind).toBe("loading");
    next.resolve([e("a", 1), e("b", 2)]);
    await first;
    state.select("a");
    expect(rowNames(state)).toEqual(["a", "b"]);
    next = deferred();
    f.cache.invalidate();
    const second = state.sync();
    // 取り直しの間：前の木（前の件数のまま）。選んだタグのノートも前の内容
    expect(state.view.kind).toBe("ready");
    expect(rowNames(state)).toEqual(["a", "b"]);
    expect(state.selected?.notes).toEqual(["a-0.md"]);
    // 並び順を変えると前の木も並び直る
    state.setSortOrder("countDesc");
    expect(rowNames(state)).toEqual(["b", "a"]);
    next.resolve([e("a", 3), e("c", 1)]);
    await second;
    expect(rowNames(state)).toEqual(["a", "c"]);
    expect(state.selected?.count).toBe(3);
  });

  it("取り直しに失敗したらエラーを出し、前の木は捨てる（次の取り直しの間は loading）", async () => {
    const f = await paneFixture({});
    let fail = false;
    let next = deferred<TagEntry[]>();
    const { state } = makeState(f, () => (fail ? Promise.reject(new Error("読めない")) : next.promise));
    const p = state.sync();
    next.resolve([e("a", 1)]);
    await p;
    fail = true;
    f.cache.invalidate();
    await state.sync();
    expect(state.view.kind).toBe("error");
    expect(state.rows).toEqual([]);
    fail = false;
    next = deferred();
    f.cache.invalidate();
    const q = state.sync();
    expect(state.view.kind).toBe("loading");
    next.resolve([e("b", 1)]);
    await q;
    expect(rowNames(state)).toEqual(["b"]);
  });

  it("古い応答：取り直し A の途中で索引が変わり、B が先に届いた後に A が届いても、B の一覧のまま", async () => {
    const f = await paneFixture({});
    const queue: ReturnType<typeof deferred<TagEntry[]>>[] = [];
    const { state } = makeState(f, () => {
      const d = deferred<TagEntry[]>();
      queue.push(d);
      return d.promise;
    });
    const p0 = state.sync();
    queue[0].resolve([e("first", 1)]);
    await p0;
    f.cache.invalidate();
    const pa = state.sync(); // A
    f.cache.invalidate();
    const pb = state.sync(); // B
    queue[2].resolve([e("new", 2)]);
    await pb;
    expect(rowNames(state)).toEqual(["new"]);
    queue[1].resolve([e("old", 9)]);
    await pa;
    expect(rowNames(state)).toEqual(["new"]);
    expect(state.view.kind).toBe("ready");
    state.select("new");
    expect(state.selected?.notes).toEqual(["new-0.md", "new-1.md"]);
  });

  it("索引が使えなくなる（再走査）と前の木を出さず、その前の応答が遅れて届いても生き返らない（ペインが隠れていても）", async () => {
    const f = await paneFixture({});
    const queue: ReturnType<typeof deferred<TagEntry[]>>[] = [];
    const { state } = makeState(f, () => {
      const d = deferred<TagEntry[]>();
      queue.push(d);
      return d.promise;
    });
    const stop = state.watch(0);
    try {
      await flush();
      queue[0].resolve([e("before", 1)]);
      await flush();
      expect(rowNames(state)).toEqual(["before"]);
      f.cache.invalidate();
      await flush(); // 取り直し（queue[1]）が始まる。結果はまだ
      expect(queue).toHaveLength(2);
      // ここから view・rows を読まない（ペインが隠れている）
      f.cache.setStatus("rescanning");
      await flush();
      queue[1].resolve([e("late", 1)]);
      await flush();
      f.cache.setStatus("ready");
      // 取り直し（queue[2]）の結果の前：前の木（before）も遅れた応答（late）も出さない
      expect(state.view.kind).toBe("loading");
      expect(state.rows).toEqual([]);
      await flush();
      queue[queue.length - 1].resolve([e("after", 1)]);
      await flush();
      expect(rowNames(state)).toEqual(["after"]);
    } finally {
      stop();
    }
  });

  it("ペインが隠れている間（view・rows を読まない）に受け入れた一覧も、次の取り直しの間に出す前の一覧になる", async () => {
    const f = await paneFixture({});
    let list = [e("A", 1)];
    let next: ReturnType<typeof deferred<TagEntry[]>> | null = null;
    const { state } = makeState(f, () => (next ? next.promise : Promise.resolve(list)));
    await state.sync();
    expect(rowNames(state)).toEqual(["A"]);
    // ここから読まない：B を受け入れる
    list = [e("B", 2)];
    f.cache.invalidate();
    await state.sync();
    next = deferred();
    f.cache.invalidate();
    const p = state.sync();
    // 取り直しの間：A ではなく B
    expect(rowNames(state)).toEqual(["B"]);
    state.select("b");
    expect(state.selected?.notes).toEqual(["B-0.md", "B-1.md"]);
    next.resolve([e("C", 1)]);
    await p;
    expect(rowNames(state)).toEqual(["C"]);
  });

  it("索引の状態の変化が続けて起きても（再走査の始まりと終わりの間に何も挟まない）、前の木は出さない", async () => {
    const f = await paneFixture({});
    let next: ReturnType<typeof deferred<TagEntry[]>> | null = null;
    const { state } = makeState(f, () => (next ? next.promise : Promise.resolve([e("A", 1)])));
    const stop = state.watch(0);
    try {
      await flush();
      expect(rowNames(state)).toEqual(["A"]);
      state.select("a");
      expect(state.selected?.notes).toEqual(["A-0.md"]);
      next = deferred();
      f.cache.setStatus("rescanning");
      f.cache.setStatus("ready");
      expect(state.view.kind).toBe("loading");
      expect(state.rows).toEqual([]);
      expect(state.selected).toBeNull();
    } finally {
      stop();
    }
  });

  it("Vault の切り替え：切り替え先の一覧を受け取った後に前の Vault の応答が届いても、表示は切り替え先のまま", async () => {
    const f = await paneFixture({});
    const queue: ReturnType<typeof deferred<TagEntry[]>>[] = [];
    const { state } = makeState(f, () => {
      const d = deferred<TagEntry[]>();
      queue.push(d);
      return d.promise;
    });
    const stop = state.watch(0);
    try {
      await flush();
      queue[0].resolve([{ tag: "共通", count: 1, notes: ["前の Vault.md"] }]);
      await flush();
      state.select("共通");
      expect(state.selected?.notes).toEqual(["前の Vault.md"]);
      f.cache.invalidate();
      await flush(); // 前の Vault の取り直し（queue[1]）が始まる
      expect(queue).toHaveLength(2);
      // Vault の切り替え（E1 の順：閉じる → 開き始める → 作成中 → 使える）
      f.cache.setStatus("closed");
      state.resetForVault();
      state.resetForVault();
      f.cache.setStatus("building");
      expect(state.rows).toEqual([]);
      f.cache.setStatus("ready");
      expect(state.view.kind).toBe("loading");
      await flush();
      queue[queue.length - 1].resolve([{ tag: "共通", count: 2, notes: ["次の Vault.md", "次の Vault 2.md"] }]);
      await flush();
      state.select("共通");
      expect(state.selected?.notes).toEqual(["次の Vault.md", "次の Vault 2.md"]);
      // 前の Vault の応答が遅れて届く
      queue[1].resolve([{ tag: "共通", count: 9, notes: ["前の Vault.md"] }, { tag: "古い", count: 1, notes: ["x.md"] }]);
      await flush();
      expect(rowNames(state)).toEqual(["共通"]);
      expect(state.selected?.notes).toEqual(["次の Vault.md", "次の Vault 2.md"]);
      // 次の取り直しの間も、前の Vault の一覧は出ない（出るのは切り替え先の一覧）
      const held = deferred<TagEntry[]>();
      f.cache.invalidate();
      queue.length = 0;
      await flush();
      expect(rowNames(state)).toEqual(["共通"]);
      expect(state.selected?.notes).toEqual(["次の Vault.md", "次の Vault 2.md"]);
      held.resolve([]);
    } finally {
      stop();
    }
  });

  it("resetForVault（Vault を閉じた・開き始めた）で前の木を捨てる", async () => {
    const f = await paneFixture({});
    const { state } = makeState(f, () => Promise.resolve([e("a", 1)]));
    await state.sync();
    expect(rowNames(state)).toEqual(["a"]);
    state.resetForVault();
    f.cache.invalidate();
    expect(state.view.kind).toBe("loading");
  });
});

// ───────────── Vault ごとの状態との結合（E1 の openVaultAt を通す） ─────────────

const ROOT = "C:\\v";
const OTHER = "C:\\w";
let backend: DeferredBackend;
let ctx: ShellContext;
let uninstall: () => void = () => {};

beforeAll(() => {
  const mock = new MockBackend({ root: ROOT, files: { "a.md": "#a" }, autoIndex: false });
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

async function install(): Promise<TagsState> {
  const f = await paneFixture({});
  const state = new TagsState({
    cache: f.cache,
    getTags: () => Promise.resolve([]),
    openNote: () => Promise.resolve(null),
    describeError,
    persistOrder: (order) => void updateVaultState({ tagSortOrder: order }).catch(() => {}),
  });
  uninstall = installTagsOrder(state);
  return state;
}

describe("Vault ごとの状態との結合（設計書 12.9.5）", () => {
  it("選んだ並び順を set_vault_state で保存し（fileSortOrder などは壊さない）、開き直すと戻る", async () => {
    const state = await install();
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    await updateVaultState({ fileSortOrder: "modifiedDesc", expandedFolders: ["x"] });
    state.setSortOrder("countDesc");
    await flushVaultState(ctx);
    const saved = await ipc.getVaultState();
    expect(saved.tagSortOrder).toBe("countDesc");
    expect(saved.fileSortOrder).toBe("modifiedDesc");
    expect(saved.expandedFolders).toEqual(["x"]);

    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    expect(state.sortOrder).toBe("countDesc");
  });

  it("状態を読み込む前に選んだ並び順は、読み込んだ値で上書きされずに保存し直される", async () => {
    const state = await install();
    backend.hold("get_vault_state");
    const p = openVaultAt(ROOT, ctx);
    await backend.waitForHeld("get_vault_state");
    expect(state.sortOrder).toBe("nameAsc"); // 読み込むまでは既定
    state.setSortOrder("countAsc");
    backend.release("get_vault_state");
    expect(await p).toBe(true);
    expect(state.sortOrder).toBe("countAsc");
    await flushVaultState(ctx);
    const saved = await ipc.getVaultState();
    expect(saved.tagSortOrder).toBe("countAsc");
    expect(saved.fileSortOrder).toBe("modifiedDesc");
  });

  it("並び順が保存されていない Vault に切り替えると nameAsc になる", async () => {
    const state = await install();
    expect(await openVaultAt(ROOT, ctx)).toBe(true);
    expect(state.sortOrder).toBe("countAsc");
    const other = new MockBackend({ root: OTHER, files: { "z.md": "z" }, autoIndex: false });
    setIpcBackend(new DeferredBackend(other));
    try {
      expect(await openVaultAt(OTHER, ctx)).toBe(true);
      expect(state.sortOrder).toBe("nameAsc");
    } finally {
      setIpcBackend(backend);
    }
    expect(workspace.vault?.root).toBe(OTHER);
  });

  it("実際の Vault の切り替え（openVaultAt・installTagsOrder・アプリの索引のキャッシュ）：前の Vault の遅れた get_tags の応答は、切り替え先の表示を変えない", async () => {
    const first = new DeferredBackend(new MockBackend({ root: "C:\\t1", files: { "a.md": "#共通\n" }, autoIndex: false }));
    const second = new DeferredBackend(
      new MockBackend({ root: "C:\\t2", files: { "b.md": "#共通\n", "c.md": "#共通\n" }, autoIndex: false }),
    );
    const state = new TagsState({
      cache: indexCache,
      getTags: () => ipc.getTags(),
      openNote: () => Promise.resolve(null),
      describeError,
    });
    uninstall = installTagsOrder(state);
    setIpcBackend(first);
    try {
      expect(await openVaultAt("C:\\t1", ctx)).toBe(true);
      // 索引の完成（index-ready）：E1 のイベントの受け手の代わりに、受け手と同じくキャッシュを使える状態にする
      const ready = (b: DeferredBackend) => {
        (b.inner as MockBackend).completeIndexing();
        indexCache.setStatus("ready");
      };
      ready(first);
      expect(indexCache.usable).toBe(true);
      await state.sync();
      state.select("共通");
      expect(state.selected?.notes).toEqual(["a.md"]);
      // 前の Vault で取り直しを始め、応答を止める
      indexCache.invalidate();
      first.hold("get_tags");
      const late = state.sync();
      await first.waitForHeld("get_tags");
      // 別の Vault を開き、その一覧を受け取ってタグを選ぶ
      setIpcBackend(second);
      expect(await openVaultAt("C:\\t2", ctx)).toBe(true);
      expect(state.rows).toEqual([]); // 開いた直後：前の Vault の木は出さない
      ready(second);
      expect(state.view.kind).toBe("loading"); // 切り替え先の一覧の前：前の Vault の木は出さない
      await state.sync();
      state.select("共通");
      expect(state.selected?.notes).toEqual(["b.md", "c.md"]);
      // 前の Vault の応答が遅れて届く
      first.release("get_tags");
      await late;
      expect(state.view.kind).toBe("ready");
      expect(state.rows.map((r) => [r.node.name, r.node.count])).toEqual([["共通", 2]]);
      expect(state.selected?.notes).toEqual(["b.md", "c.md"]);
      // 次の取り直しの間に出る前の木も、切り替え先のもの
      indexCache.invalidate();
      second.hold("get_tags");
      const next = state.sync();
      await second.waitForHeld("get_tags");
      expect(state.rows.map((r) => [r.node.name, r.node.count])).toEqual([["共通", 2]]);
      expect(state.selected?.notes).toEqual(["b.md", "c.md"]);
      second.release("get_tags");
      await next;
    } finally {
      setIpcBackend(backend);
    }
  });
});
