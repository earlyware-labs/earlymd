/**
 * アウトラインのペインの状態（E5。設計書 12.1、U-03、契約 frontend.md 3.2・3.3）。
 *
 * - 前面のノートの見出しを、エディタの構文木から作った getOutline（D1。フロントマターの中は含めない）で取る。
 * - エディタの通知（outline・shown）と前面のタブの変化で取り直す。cursor の通知で、カーソルのある見出しを示す。
 * - クリックで見出しへ移動する（reveal）。
 */
import { untrack } from "svelte";
import type { DocId, EditorController, OutlineItem } from "../../editor/api";

export interface OutlineDeps {
  /** 使うエディタ（呼んだ時点のもの）。 */
  readonly editor: () => EditorController;
  /** 前面のノート（無ければ null）。$state から読むこと（変化を追う）。 */
  readonly activeDocId: () => DocId | null;
}

export type OutlineView =
  | { readonly kind: "no-note" }
  /** まだ読み込んでいない（エディタに無い） */
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly docId: DocId; readonly items: readonly OutlineItem[] };

export class OutlineState {
  readonly #deps: OutlineDeps;
  #docId = $state<DocId | null>(null);
  #items = $state<readonly OutlineItem[] | null>(null);
  #cursorLine = $state<number | null>(null);

  constructor(deps: OutlineDeps) {
    this.#deps = deps;
  }

  get view(): OutlineView {
    const docId = this.#deps.activeDocId();
    if (docId === null) return { kind: "no-note" };
    if (this.#docId !== docId || this.#items === null) return { kind: "loading" };
    return { kind: "ready", docId, items: this.#items };
  }

  /** カーソルのある見出し（カーソルより前の最後の見出し）の添字。無ければ -1。 */
  get currentIndex(): number {
    const items = this.#items;
    const line = this.#cursorLine;
    if (items === null || line === null) return -1;
    let found = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i].line <= line) found = i;
      else break;
    }
    return found;
  }

  /** 前面のノートの見出しを取り直す。 */
  refresh(): void {
    const docId = this.#deps.activeDocId();
    if (docId !== this.#docId) this.#cursorLine = docId === null ? null : (this.#deps.editor().getCursor()?.line ?? null);
    this.#docId = docId;
    this.#items = docId === null ? null : this.#deps.editor().getOutline(docId);
  }

  /** 見出しへ移動する。 */
  reveal(item: OutlineItem): boolean {
    const docId = this.#docId;
    if (docId === null) return false;
    return this.#deps.editor().reveal(docId, { from: item.from });
  }

  /** エディタの通知と前面のタブの変化を見て取り直す。戻り値を呼ぶと止める。 */
  watch(): () => void {
    const unsubscribe = this.#deps.editor().subscribe((event) => {
      switch (event.type) {
        case "outline":
          if (event.docId === this.#deps.activeDocId()) this.refresh();
          break;
        case "shown":
          this.refresh();
          break;
        case "cursor":
          if (event.docId === this.#docId) this.#cursorLine = event.cursor.line;
          break;
        default:
          break;
      }
    });
    const stop = $effect.root(() => {
      $effect(() => {
        void this.#deps.activeDocId();
        untrack(() => this.refresh());
      });
    });
    return () => {
      unsubscribe();
      stop();
    };
  }
}
