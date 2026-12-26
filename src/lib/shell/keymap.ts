/**
 * キー操作の対応表（設計書 12.2）。
 *
 * キーの押下を、画面全体の操作（commands.ts の CommandId）に変える。ここに無いキーは扱わず、
 * エディタ（CodeMirror）に任せる。ノート内の検索・置換（Ctrl+F・Ctrl+H）はエディタ自身が持つ（D1）ので、
 * ここでは横取りしない。
 */
import type { CommandId } from "./commands";
import type { AppMode } from "./mode";

/** KeyboardEvent のうち、判定に使う部分（テストでは素のオブジェクトを渡す）。 */
export interface KeyLike {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing?: boolean;
}

/**
 * `\` のキーか。日本語配列では `\` が「¥」キー（IntlYen）と「ろ」キー（IntlRo）にあり、Shift を押すと
 * key が `|`・`_` に変わるので、物理キーの code でも判定する。
 */
function isBackslash(e: KeyLike): boolean {
  return (
    e.code === "Backslash" ||
    e.code === "IntlYen" ||
    e.code === "IntlRo" ||
    e.key === "\\" ||
    e.key === "¥" ||
    e.key === "|"
  );
}

/**
 * 押されたキーに対応する操作。無ければ null（既定の動作・エディタに任せる）。
 * `mode` が `file`（ファイルモード）のときだけ Ctrl+O を「ファイルを開く」にする（設計書 12.6.6。Vault モードは変えない）。
 */
export function commandForKey(e: KeyLike, mode: AppMode = "vault"): CommandId | null {
  // IME の変換中のキー（確定の Enter など）は扱わない
  if (e.isComposing === true) return null;
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;

  if (key === "Tab") return e.shiftKey ? "tab.previous" : "tab.next";
  if (isBackslash(e)) return e.shiftKey ? "pane.toggleRight" : "pane.toggleLeft";
  if (e.shiftKey) {
    if (key === "f" || e.code === "KeyF") return "search.vault";
    return null;
  }
  switch (key) {
    case "s":
      return "note.save";
    case "n":
      return "note.new";
    case "w":
      return "tab.close";
    case "e":
      return "editor.toggleSource";
    case "o":
      return mode === "file" ? "file.open" : null;
    default:
      return null;
  }
}
