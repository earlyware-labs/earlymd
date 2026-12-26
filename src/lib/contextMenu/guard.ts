/**
 * 画面全体の右クリックの扱い（設計書 12.7.2。CM1）。App.svelte で 1 回だけ取り付ける。
 *
 * - **B（泡立ちの段階）**：`window` の泡立ちの段階で、すべての `contextmenu` を取り消す。WebView2 の標準のメニューは
 *   Rust（AreDefaultContextMenusEnabled。12.7.2 の A）でも止めているが、A が効く前・失敗したときの補い。
 *   各部品（ファイルツリー・タブ・エディタ）の受け手は先に動いて、自分で取り消す。CodeMirror は既に取り消された
 *   イベントをエディタのイベントとして扱わないので、捕捉の段階では取り消さない。伝播は止めない。
 * - **入力欄の振り分け（捕捉の段階）**：対象が文字の入力欄なら、入力欄のメニュー（inputMenu.ts）を開いて、取り消して
 *   伝播を止める（ファイルツリーの受け手・名前の入力の onInputKey より先に受けるため）。アプリケーションキー・Shift+F10 も同じ。
 * - 入力欄の IME の変換中か・操作の世代（inputState.ts）を記録する。
 */
import { isMenuKey } from "./menuStore.svelte";
import { openInputMenu, type InputMenuDeps } from "./inputMenu";
import { bumpInputGeneration, isTextInput, setInputComposing } from "./inputState";

export function installContextMenuGuard(win: Window = window, deps?: Partial<InputMenuDeps>): () => void {
  const doc = win.document;

  const onContextMenuBubble = (e: MouseEvent): void => {
    e.preventDefault();
  };

  const onContextMenuCapture = (e: MouseEvent): void => {
    const target = e.target;
    if (!isTextInput(target)) return;
    e.preventDefault();
    e.stopPropagation();
    openInputMenu(target, { x: e.clientX, y: e.clientY }, deps);
  };

  const onKeyDownCapture = (e: KeyboardEvent): void => {
    const target = e.target;
    if (!isTextInput(target)) return;
    bumpInputGeneration(target);
    if (!isMenuKey(e)) return;
    e.preventDefault();
    e.stopPropagation();
    // 選択範囲の位置は求めにくいので、入力欄の左下に出す（設計書 12.7.4）
    const r = target.getBoundingClientRect();
    openInputMenu(target, { x: r.left, y: r.bottom }, deps);
  };

  const onEditCapture = (e: Event): void => {
    if (isTextInput(e.target)) bumpInputGeneration(e.target);
  };
  const onCompositionStart = (e: Event): void => {
    if (!isTextInput(e.target)) return;
    setInputComposing(e.target, true);
    bumpInputGeneration(e.target);
  };
  const onCompositionEnd = (e: Event): void => {
    if (isTextInput(e.target)) setInputComposing(e.target, false);
  };
  // selectionchange は入力欄（Chromium は要素に送る）か文書に届く。文書に届いたときはフォーカスのある入力欄の分とする
  const onSelectionChange = (e: Event): void => {
    if (isTextInput(e.target)) bumpInputGeneration(e.target);
    else if (isTextInput(doc.activeElement)) bumpInputGeneration(doc.activeElement);
  };

  win.addEventListener("contextmenu", onContextMenuBubble);
  win.addEventListener("contextmenu", onContextMenuCapture, true);
  win.addEventListener("keydown", onKeyDownCapture, true);
  for (const type of ["input", "paste", "cut"]) win.addEventListener(type, onEditCapture, true);
  win.addEventListener("compositionstart", onCompositionStart, true);
  win.addEventListener("compositionend", onCompositionEnd, true);
  doc.addEventListener("selectionchange", onSelectionChange, true);
  return () => {
    win.removeEventListener("contextmenu", onContextMenuBubble);
    win.removeEventListener("contextmenu", onContextMenuCapture, true);
    win.removeEventListener("keydown", onKeyDownCapture, true);
    for (const type of ["input", "paste", "cut"]) win.removeEventListener(type, onEditCapture, true);
    win.removeEventListener("compositionstart", onCompositionStart, true);
    win.removeEventListener("compositionend", onCompositionEnd, true);
    doc.removeEventListener("selectionchange", onSelectionChange, true);
  };
}
