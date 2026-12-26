/**
 * エディタの通知（cursor・shown・change）から、ステータスバーと中央の表示に使う値を作る（E1）。
 */
import type { CursorInfo, EditorController, Unsubscribe } from "../editor/api";
import type { DocId } from "../stores/tabs.svelte";

export class EditorStatus {
  #cursor = $state<CursorInfo | null>(null);
  #shown = $state<DocId | null>(null);
  #sourceMode = $state(false);
  /** 文書が変わるたびに 1 増える（スタブの簡易表示を作り直す合図）。 */
  #revision = $state(0);
  /**
   * IME の変換に入る・抜けるたびに 1 増える。変換の状態（editor.isComposing）は反応する状態ではないので、
   * それを読む表示（保存済みのタブをまとめて閉じるメニューの有効・無効。設計書 12.4）がこれに依存して作り直す。
   */
  #compositionRevision = $state(0);

  get cursor(): CursorInfo | null {
    return this.#cursor;
  }

  get shownDocId(): DocId | null {
    return this.#shown;
  }

  get sourceMode(): boolean {
    return this.#sourceMode;
  }

  get revision(): number {
    return this.#revision;
  }

  get compositionRevision(): number {
    return this.#compositionRevision;
  }

  /** エディタの通知を受け始める。戻り値を呼ぶとやめる。 */
  attach(editor: EditorController): Unsubscribe {
    this.#shown = editor.shownDocId;
    this.#cursor = editor.getCursor();
    this.#sourceMode = editor.sourceMode;
    return editor.subscribe((event) => {
      switch (event.type) {
        case "cursor":
          if (event.docId === editor.shownDocId) this.#cursor = event.cursor;
          break;
        case "shown":
          this.#shown = event.docId;
          this.#cursor = editor.getCursor();
          this.#revision += 1;
          break;
        case "change":
          this.#revision += 1;
          break;
        case "composition":
          this.#compositionRevision += 1;
          break;
        default:
          break;
      }
    });
  }

  /** ソース表示の切り替えの後に呼ぶ（エディタに通知の種類が無いため）。 */
  refreshSourceMode(editor: EditorController): void {
    this.#sourceMode = editor.sourceMode;
  }
}

export const editorStatus = new EditorStatus();
