/**
 * アプリで使うアウトラインのペインの状態を作る（E5）。
 */
import { getEditor } from "../../editor/controller";
import { tabs } from "../../stores/tabs.svelte";
import { OutlineState } from "./outlineState.svelte";

export function createAppOutline(): OutlineState {
  return new OutlineState({ editor: getEditor, activeDocId: () => tabs.activeDocId });
}
