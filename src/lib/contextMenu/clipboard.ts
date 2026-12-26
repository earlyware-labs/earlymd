/**
 * クリップボードを読み書きする唯一の場所（設計書 12.7.5。CM1。書き込みは 12.8.4。CN1）。
 *
 * - 読むのは、利用者がメニュー（エディタ・入力欄）の「貼り付け」を選んだときだけ。ほかのファイルで
 *   `navigator.clipboard` を使わないことを ESLint（eslint.config.js の no-restricted-properties）で確かめる。
 * - 書くのは、利用者がタブ・ファイルツリーのメニューの「ファイル名のコピー」「フォルダ名のコピー」を選んだときだけ
 *   （`writeClipboardText`）。利用者の操作の中で呼べば、権限の要求も確認の画面も起きない（CN1a で実物を確かめた）。
 *   エディタ・入力欄の切り取り・コピーは `document.execCommand` のまま。
 * - 読み取りには WebView2 の権限 `ClipboardRead` が要る。Rust（webview_guard.rs の decide_permission）が許すので、
 *   確認の画面は出ない。OS のクリップボードを読むだけで、通信はしない。
 * - Ctrl+V は `paste` イベントのデータを使うので、ここを通らない。
 */

/** メニューの「貼り付け」で読んだ内容 */
export interface ClipboardContent {
  /** `text/plain`（無ければ空） */
  readonly text: string;
  /** 受け付ける形式の画像（最初の 1 つ。無ければ null） */
  readonly image: { readonly blob: Blob; readonly type: string } | null;
}

/** クリップボードの文字列と画像を読む。読めなければ reject（権限・フォーカス・ほかのアプリが開いたままなど） */
export async function readClipboard(acceptImage: (type: string) => boolean): Promise<ClipboardContent> {
  const items = await navigator.clipboard.read();
  let text = "";
  let image: ClipboardContent["image"] = null;
  for (const item of items) {
    if (text === "" && item.types.includes("text/plain")) {
      text = await (await item.getType("text/plain")).text();
    }
    if (image === null) {
      const type = item.types.find((t) => acceptImage(t));
      if (type !== undefined) image = { blob: await item.getType(type), type };
    }
  }
  return { text, image };
}

/** クリップボードの文字列を読む（入力欄の貼り付け）。読めなければ reject */
export function readClipboardText(): Promise<string> {
  return navigator.clipboard.readText();
}

/**
 * 読んだ内容から、Ctrl+V と同じ形の `paste` イベントを作る（設計書 12.7.5 の 5）。エディタの本文の要素に送ると、
 * Ctrl+V と同じ受け手（paste.ts の attachmentInput と CodeMirror の既定の貼り付け）が同じ規則で扱う。
 */
export function createPasteEvent(content: ClipboardContent): Event {
  const data = new DataTransfer();
  if (content.text !== "") data.setData("text/plain", content.text);
  if (content.image !== null) {
    const ext = content.image.type.split("/")[1]?.split("+")[0] ?? "png";
    data.items.add(new File([content.image.blob], `image.${ext}`, { type: content.image.type }));
  }
  return new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
}

/**
 * 文字列（`text/plain`）をクリップボードに書く（設計書 12.8.4）。書けなければ reject。
 * Chromium は呼んだ時点で文書にフォーカスがあることを求めるので、利用者の操作の処理の中で、待たずに呼ぶこと。
 */
export function writeClipboardText(text: string): Promise<void> {
  return navigator.clipboard.writeText(text);
}
