/**
 * ファイル名のコピー（設計書 12.8。CN1。U-08）。
 *
 * - `nameForCopy`：パスの最後の要素。ファイルは最後の `.` から後ろ（拡張子）を除く。ただしその `.` が名前の先頭なら除かない
 *   （`.gitignore`、名前が `.md` だけのノート）。フォルダは名前をそのまま。文字は正規化しない（12.8.1）。
 * - `startNameCopy`：クリップボードへの書き込みを**待たずに**始める（呼んだ時点で文書にフォーカスがあること。12.8.4）。
 *   失敗したら警告の通知を出す。成功は知らせない（D-7 の (3)）。
 */
import { writeClipboardText } from "./clipboard";
import { notify as appNotify, type NotificationLevel } from "../shell/notifications.svelte";

/** コピーする対象の種類（ノート・添付は file） */
export type CopyNameKind = "file" | "folder";

/** パス（`VaultPath` の `/`、`FilePath` の `\`・`/`）からコピーする名前を求める */
export function nameForCopy(path: string, kind: CopyNameKind): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const last = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  if (kind === "folder") return last;
  const dot = last.lastIndexOf(".");
  return dot > 0 ? last.slice(0, dot) : last;
}

/** 失敗の知らせ（12.8.4） */
export function copyFailedMessage(kind: CopyNameKind): string {
  const what = kind === "folder" ? "フォルダ名" : "ファイル名";
  return `${what}をコピーできませんでした。もう一度お試しください（ほかのアプリがクリップボードを使っていることがあります）`;
}

export interface CopyNameDeps {
  readonly write: (text: string) => Promise<void>;
  readonly notify: (level: NotificationLevel, message: string) => void;
}

export function appCopyNameDeps(): CopyNameDeps {
  return {
    write: writeClipboardText,
    notify: (level, message) => {
      appNotify(level, message);
    },
  };
}

/**
 * 名前の書き込みを始める。書き込みは同期の処理の中で呼ぶ（この関数は待たない）。返す Promise は結果の処理まで終わったら
 * 解決する（試験用。呼ぶ側は待たない）。
 */
export function startNameCopy(name: string, kind: CopyNameKind, deps: CopyNameDeps = appCopyNameDeps()): Promise<void> {
  let writing: Promise<void>;
  try {
    writing = deps.write(name);
  } catch (e) {
    writing = Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
  return writing.then(
    () => undefined,
    () => {
      deps.notify("warning", copyFailedMessage(kind));
    },
  );
}
