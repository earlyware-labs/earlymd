/**
 * アプリ全体で使うエディタ操作の API の置き場所（契約は docs/contracts/frontend.md 3.4）。
 *
 * - E レーンは getEditor() でエディタを取り出して使う（CodeMirror を直接 import しない）。
 * - 既定はスタブ（stub.ts）。本物の生成関数は D1 が作り、起動時（どのノートも開く前に 1 回だけ）に
 *   E1 が setEditor で差し替える。
 */
import type { EditorController } from "./api";
import { StubEditorController } from "./stub";

let current: EditorController = new StubEditorController();

export function getEditor(): EditorController {
  return current;
}

/** 【E1（起動時に 1 回）・テスト】エディタを差し替える。本物の生成関数は D1 が作る。 */
export function setEditor(controller: EditorController): void {
  current = controller;
}
