/**
 * 何もしない EditorHooks（契約 docs/contracts/frontend.md 3.5・7 章）。
 *
 * E7（リンクの操作）ができるまで、本物のエディタ（createCodeMirrorController）に渡して動かすためのもの。
 * リンクのクリックは無視し、リンクの表示分けは常に unknown、追加の拡張は無い。Vault の場所は無し（null）。
 * E7 が本物の EditorHooks を作ったら、E1 の起動処理でそれに差し替える。
 */
import type { EditorHooks } from "./api";

export const noopEditorHooks: EditorHooks = Object.freeze({
  onLinkActivate: () => {},
  linkStatus: () => "unknown" as const,
  extensions: Object.freeze([]),
  vaultRoot: () => null,
});
