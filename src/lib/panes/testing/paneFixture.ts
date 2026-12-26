/**
 * 検索・タグ・バックリンク・アウトラインのペインのテスト用の共通の準備（E3・E4・E5）。
 * メモリ上の Vault（MockBackend）、エディタのスタブ、別に作ったストアで、E1 の openNote を本物のまま動かす。
 */
import { StubEditorController } from "../../editor/stub";
import type { DocId } from "../../editor/api";
import type { VaultPath } from "../../ipc/generated/contract";
import { MockBackend, type MockFileSeed } from "../../ipc/mock/mockBackend";
import type { ShellContext } from "../../shell/context";
import { describeError } from "../../shell/labels";
import { openNote } from "../../shell/openNote";
import { DocumentsStore } from "../../stores/documents.svelte";
import { IndexCacheStore } from "../../stores/indexCache.svelte";
import { TabsStore } from "../../stores/tabs.svelte";

export interface PaneFixture {
  readonly mock: MockBackend;
  readonly editor: StubEditorController;
  readonly ctx: ShellContext;
  readonly cache: IndexCacheStore;
  readonly notes: { level: string; message: string }[];
  /** E1 の openNote（開けたら DocId）。 */
  readonly open: (path: VaultPath) => Promise<DocId | null>;
}

/** Vault を開いた状態を作る。ready なら索引を完成させ、キャッシュも ready にする。 */
export async function paneFixture(files: Record<string, MockFileSeed>, ready = true): Promise<PaneFixture> {
  const mock = new MockBackend({ root: "C:\v", files, autoIndex: false });
  await mock.invoke("open_vault", { path: "C:\v" });
  const editor = new StubEditorController();
  const notes: { level: string; message: string }[] = [];
  const ctx: ShellContext = {
    tabs: new TabsStore(),
    documents: new DocumentsStore(),
    editor,
    readNote: (path) => mock.invoke("read_note", { path }),
    notify: (level, message) => notes.push({ level, message }),
  };
  const cache = new IndexCacheStore();
  cache.setStatus("building");
  if (ready) {
    mock.completeIndexing();
    cache.setStatus("ready");
  }
  const open = async (path: VaultPath) => {
    const r = await openNote(path, undefined, ctx);
    return r.ok ? r.docId : null;
  };
  return { mock, editor, ctx, cache, notes, open };
}

export { describeError };

/** 待っている Promise・タイマー（0 ミリ秒）を進める。 */
export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}

/** 外から解決する Promise。 */
export function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
