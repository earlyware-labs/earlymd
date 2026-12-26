/**
 * エディタ操作の API の仮実装（スタブ）。画面を持たず、メモリ上で本文だけを扱う。
 *
 * 用途：
 * - D1 の本物ができるまで、E レーンがこの API に向けて開発・テストする。
 * - D1 の後も、E レーンの単体テストで CodeMirror の画面を作らずに使う。
 * 文書と変更は本物と同じ @codemirror/state の Text・ChangeSet で持つので、E6 の保存処理（設計書 8.1 の
 * ChangeSet の当てはめ）をこのスタブで試せる。
 * 本物との違い：画面・装飾・元に戻すの履歴は無い。アウトラインは ATX 見出しを行単位で拾うだけの簡易版。
 * 利用者の入力と IME はテスト用の simulate* で起こす。
 */
import { ChangeSet, Text } from "@codemirror/state";
import type {
  ApplyEditsResult,
  ChangeOrigin,
  CursorInfo,
  DocId,
  EditorController,
  EditorEvent,
  EditorListener,
  OpenDocumentInit,
  OutlineItem,
  ReloadInit,
  RevealTarget,
  TextEdit,
  Unsubscribe,
} from "./api";
import type { VaultPath } from "../ipc/generated/contract";

interface StubDoc {
  path: VaultPath;
  readOnly: boolean;
  text: Text;
  /** カーソル（選択範囲の先頭と終わり） */
  anchor: number;
  head: number;
  composing: boolean;
}

/** 改行を LF に揃えて Text にする（CodeMirror の既定の行区切りと同じ）。 */
function toText(s: string): Text {
  return Text.of(s.split(/\r\n?|\n/));
}

export class StubEditorController implements EditorController {
  #docs = new Map<DocId, StubDoc>();
  #shown: DocId | null = null;
  #listeners = new Set<EditorListener>();
  #sourceMode = false;
  #mounted: HTMLElement | null = null;
  #focused = false;

  /** テスト用：reveal で移動した記録。 */
  readonly revealLog: { docId: DocId; target: RevealTarget }[] = [];
  /** テスト用：refreshDecorations を呼ばれた回数。 */
  refreshCount = 0;

  mount(parent: HTMLElement): Unsubscribe {
    this.#mounted = parent;
    return () => {
      if (this.#mounted === parent) this.#mounted = null;
    };
  }

  /** テスト用：取り付けられている要素。 */
  get mountedOn(): HTMLElement | null {
    return this.#mounted;
  }

  /** テスト用：focus が呼ばれたか。 */
  get focused(): boolean {
    return this.#focused;
  }

  openDocument(docId: DocId, init: OpenDocumentInit): void {
    if (this.#docs.has(docId)) return;
    this.#docs.set(docId, {
      path: init.path,
      readOnly: init.readOnly,
      text: toText(init.text),
      anchor: 0,
      head: 0,
      composing: false,
    });
  }

  showDocument(docId: DocId): void {
    if (!this.#docs.has(docId) || this.#shown === docId) return;
    this.#setShown(docId);
  }

  closeDocument(docId: DocId): void {
    if (!this.#docs.delete(docId)) return;
    if (this.#shown === docId) this.#setShown(null);
  }

  hasDocument(docId: DocId): boolean {
    return this.#docs.has(docId);
  }

  get shownDocId(): DocId | null {
    return this.#shown;
  }

  getText(docId: DocId): string | null {
    return this.#docs.get(docId)?.text.toString() ?? null;
  }

  /** テスト用：読み取り専用で開いているか。開いていなければ null。 */
  isReadOnly(docId: DocId): boolean | null {
    return this.#docs.get(docId)?.readOnly ?? null;
  }

  /** テスト用：ノートのパス（setDocumentPath の確認）。 */
  getPath(docId: DocId): VaultPath | null {
    return this.#docs.get(docId)?.path ?? null;
  }

  applyEdits(docId: DocId, edits: readonly TextEdit[]): ApplyEditsResult {
    const doc = this.#docs.get(docId);
    if (!doc) return { ok: false, reason: "not-open" };
    if (doc.readOnly) return { ok: false, reason: "read-only" };
    if (doc.composing) return { ok: false, reason: "composing" };
    const sorted = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
    let prevTo = 0;
    for (const e of sorted) {
      if (e.from < prevTo || e.from > e.to || e.to > doc.text.length) return { ok: false, reason: "invalid-range" };
      prevTo = e.to;
    }
    for (const e of sorted) {
      if (e.expect !== undefined && doc.text.sliceString(e.from, e.to) !== e.expect) {
        return { ok: false, reason: "mismatch" };
      }
    }
    this.#change(docId, doc, sorted, "api");
    return { ok: true };
  }

  replaceDocument(docId: DocId, init: ReloadInit): void {
    const doc = this.#docs.get(docId);
    if (!doc) return;
    doc.readOnly = init.readOnly;
    if (doc.composing) {
      doc.composing = false;
      this.#emit({ type: "composition", docId, composing: false });
    }
    this.#change(docId, doc, [{ from: 0, to: doc.text.length, insert: init.text }], "reload", true);
  }

  setDocumentPath(docId: DocId, path: VaultPath): void {
    const doc = this.#docs.get(docId);
    if (doc) doc.path = path;
  }

  reveal(docId: DocId, target: RevealTarget): boolean {
    const doc = this.#docs.get(docId);
    if (!doc) return false;
    this.showDocument(docId);
    let anchor: number;
    let head: number;
    if ("line" in target) {
      const n = Math.min(Math.max(1, target.line), doc.text.lines);
      anchor = head = doc.text.line(n).from;
    } else {
      const clamp = (p: number) => Math.min(Math.max(0, p), doc.text.length);
      anchor = clamp(target.from);
      head = clamp(target.to ?? target.from);
    }
    doc.anchor = anchor;
    doc.head = head;
    this.#focused = true;
    this.revealLog.push({ docId, target });
    this.#emitCursor(docId, doc);
    return true;
  }

  getCursor(): CursorInfo | null {
    const doc = this.#shown === null ? undefined : this.#docs.get(this.#shown);
    return doc ? cursorOf(doc) : null;
  }

  getOutline(docId: DocId): readonly OutlineItem[] | null {
    const doc = this.#docs.get(docId);
    if (!doc) return null;
    const items: OutlineItem[] = [];
    let fence: string | null = null;
    for (let n = 1; n <= doc.text.lines; n++) {
      const line = doc.text.line(n);
      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line.text);
      if (fenceMatch?.[1]) {
        const mark = fenceMatch[1];
        if (fence === null) fence = mark;
        else if (mark[0] === fence[0] && mark.length >= fence.length) fence = null;
        continue;
      }
      if (fence !== null) continue;
      const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line.text);
      if (m?.[1]) items.push({ level: m[1].length, text: m[2] ?? "", line: n, from: line.from });
    }
    return items;
  }

  isComposing(docId: DocId): boolean {
    return this.#docs.get(docId)?.composing ?? false;
  }

  setSourceMode(on: boolean): void {
    this.#sourceMode = on;
  }

  get sourceMode(): boolean {
    return this.#sourceMode;
  }

  refreshDecorations(): void {
    this.refreshCount += 1;
  }

  focus(): void {
    this.#focused = this.#shown !== null;
  }

  subscribe(listener: EditorListener): Unsubscribe {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // ---- テスト用：利用者の操作を起こす ----

  /** 利用者の入力を起こす（origin "user" の change を通知する）。読み取り専用・範囲外は例外。 */
  simulateInput(docId: DocId, edits: readonly Omit<TextEdit, "expect">[]): void {
    const doc = this.#docs.get(docId);
    if (!doc) throw new Error(`開いていないノートです：${docId}`);
    if (doc.readOnly) throw new Error("読み取り専用のノートには入力できません");
    this.#change(docId, doc, edits, "user");
  }

  /** IME の変換に入る・抜ける（前面のノートだけ）。 */
  simulateComposition(docId: DocId, composing: boolean): void {
    const doc = this.#docs.get(docId);
    if (!doc) throw new Error(`開いていないノートです：${docId}`);
    if (composing && this.#shown !== docId) throw new Error("変換に入れるのは前面のノートだけです");
    if (doc.composing === composing) return;
    doc.composing = composing;
    this.#emit({ type: "composition", docId, composing });
  }

  // ---- 内部 ----

  #change(
    docId: DocId,
    doc: StubDoc,
    edits: readonly Omit<TextEdit, "expect">[],
    origin: ChangeOrigin,
    keepCursorByClamp = false,
  ): void {
    const changes = ChangeSet.of(
      edits.map((e) => ({ from: e.from, to: e.to, insert: toText(e.insert) })),
      doc.text.length,
    );
    doc.text = changes.apply(doc.text);
    if (keepCursorByClamp) {
      doc.anchor = Math.min(doc.anchor, doc.text.length);
      doc.head = Math.min(doc.head, doc.text.length);
    } else {
      doc.anchor = changes.mapPos(doc.anchor);
      doc.head = changes.mapPos(doc.head);
    }
    this.#emit({ type: "change", docId, origin, changes });
    this.#emit({ type: "outline", docId });
    if (this.#shown === docId) this.#emitCursor(docId, doc);
  }

  #setShown(docId: DocId | null): void {
    this.#shown = docId;
    this.#emit({ type: "shown", docId });
    const doc = docId === null ? undefined : this.#docs.get(docId);
    if (docId !== null && doc) this.#emitCursor(docId, doc);
  }

  #emitCursor(docId: DocId, doc: StubDoc): void {
    if (this.#shown === docId) this.#emit({ type: "cursor", docId, cursor: cursorOf(doc) });
  }

  #emit(event: EditorEvent): void {
    for (const l of [...this.#listeners]) l(event);
  }
}

function cursorOf(doc: StubDoc): CursorInfo {
  const line = doc.text.lineAt(doc.head);
  return { line: line.number, column: doc.head - line.from + 1 };
}
