/**
 * エディタの包み（E1）。Vault の切り替え中（switching.svelte.ts）と、ファイルモードの引き継ぎ中のタブ（FM1）は、
 * API による編集（applyEdits）を当てはめずに断る。
 *
 * 断るときの理由は、契約の ApplyEditsResult の範囲で "read-only"（今は編集できない）を返す。
 * 呼び出し側（E7・E9）は、ほかの失敗と同じく失敗・再試行の一覧に入れる。
 * それ以外の操作はそのまま渡す（読み込み直しの replaceDocument は利用者の編集ではないので止めない）。
 */
import type {
  ApplyEditsOptions,
  ApplyEditsResult,
  CursorInfo,
  DocId,
  EditorController,
  EditorListener,
  OpenDocumentInit,
  OutlineItem,
  ReloadInit,
  RevealTarget,
  TextEdit,
  Unsubscribe,
} from "../editor/api";
import type { VaultPath } from "../ipc/generated/contract";

export class GuardedEditor implements EditorController {
  readonly inner: EditorController;
  readonly #locked: (docId: DocId) => boolean;

  /** `locked`：その文書への API による編集を今は断るか（Vault の切り替え中・ファイルモードの引き継ぎ中） */
  constructor(inner: EditorController, locked: (docId: DocId) => boolean) {
    this.inner = inner;
    this.#locked = locked;
  }

  applyEdits(docId: DocId, edits: readonly TextEdit[], options?: ApplyEditsOptions): ApplyEditsResult {
    if (this.#locked(docId)) return { ok: false, reason: "read-only" };
    return this.inner.applyEdits(docId, edits, options);
  }

  mount(parent: HTMLElement): Unsubscribe {
    return this.inner.mount(parent);
  }
  openDocument(docId: DocId, init: OpenDocumentInit): void {
    this.inner.openDocument(docId, init);
  }
  showDocument(docId: DocId): void {
    this.inner.showDocument(docId);
  }
  closeDocument(docId: DocId): void {
    this.inner.closeDocument(docId);
  }
  hasDocument(docId: DocId): boolean {
    return this.inner.hasDocument(docId);
  }
  get shownDocId(): DocId | null {
    return this.inner.shownDocId;
  }
  getText(docId: DocId): string | null {
    return this.inner.getText(docId);
  }
  replaceDocument(docId: DocId, init: ReloadInit): void {
    this.inner.replaceDocument(docId, init);
  }
  setDocumentPath(docId: DocId, path: VaultPath): void {
    this.inner.setDocumentPath(docId, path);
  }
  reveal(docId: DocId, target: RevealTarget): boolean {
    return this.inner.reveal(docId, target);
  }
  getCursor(): CursorInfo | null {
    return this.inner.getCursor();
  }
  getOutline(docId: DocId): readonly OutlineItem[] | null {
    return this.inner.getOutline(docId);
  }
  isComposing(docId: DocId): boolean {
    return this.inner.isComposing(docId);
  }
  setSourceMode(on: boolean): void {
    this.inner.setSourceMode(on);
  }
  get sourceMode(): boolean {
    return this.inner.sourceMode;
  }
  refreshDecorations(): void {
    this.inner.refreshDecorations();
  }
  focus(): void {
    this.inner.focus();
  }
  subscribe(listener: EditorListener): Unsubscribe {
    return this.inner.subscribe(listener);
  }
}
