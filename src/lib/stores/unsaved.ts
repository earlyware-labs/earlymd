/**
 * 未保存の本文の取り出し（契約は docs/contracts/frontend.md 3.3）。
 *
 * 全文検索（設計書 11.5）で、開いているノートの未保存の内容も検索対象に含めるため、
 * 未保存のノートのパスとエディタの本文（改行は LF）を集める。E3 が検索のたびに呼ぶ。
 */
import type { EditorController } from "../editor/api";
import type { DocumentsStore } from "./documents.svelte";
import type { UnsavedNote } from "../ipc/generated/contract";

export function collectUnsavedTexts(documents: DocumentsStore, editor: EditorController): UnsavedNote[] {
  const out: UnsavedNote[] = [];
  for (const doc of documents.unsaved()) {
    const text = editor.getText(doc.docId);
    if (text !== null) out.push({ path: doc.path, text });
  }
  return out;
}
