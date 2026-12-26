/**
 * エディタに入れる装飾・部品の一覧（D2〜D6 が自分の分を 1 行ずつ足す）。
 *
 * 装飾は livepreview/ の登録先に入れるだけで、IME 変換中の停止・カーソル位置による記法表示・
 * ソース表示の切り替えが効く。例：
 *
 *   import { inlineDecorators } from "./livepreview";
 *   import { strongDecorator } from "./decorators/inline/strong";
 *   ...
 *   inlineDecorators.of(strongDecorator),
 */
import type { Extension } from "@codemirror/state";
import { inlineDecorations } from "./decorators/inline";
import { blockDecorations } from "./decorators/block";
import { taskCheckboxes } from "./widgets/checkbox";
import { attachmentInput } from "./paste";
import { editorContextMenu } from "./contextMenu";

export function editorDecorations(): Extension {
  return [
    // D2：インライン装飾（decorators/inline/）
    inlineDecorations(),
    // D3：ブロック装飾（decorators/block/）
    blockDecorations(),
    // D5：チェックボックス（widgets/checkbox.ts）
    taskCheckboxes(),
    // D6：画像の貼り付けとファイルのドロップ（paste.ts）
    attachmentInput(),
    // CM1：右クリックのメニュー（contextMenu.ts。設計書 12.7.3）
    editorContextMenu(),
  ];
}
