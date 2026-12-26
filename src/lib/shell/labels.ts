/**
 * 画面の文言（日本語。U-05）のうち、状態から決まるもの。
 * ステータスバー・タブの表示と、IPC のエラーの説明に使う。
 */
import type { IpcError, LeftoverFile, ReadOnlyReason } from "../ipc/generated/contract";
import { IpcCallError, toIpcError } from "../ipc/backend";
import type { DisplayStatus, EolKind } from "../stores/documents.svelte";
import type { IndexStatus } from "../stores/indexCache.svelte";
import type { CommandId } from "./commands";

/** 保存の状態の表示（設計書 8.2）。 */
export function statusLabel(status: DisplayStatus): string {
  switch (status) {
    case "saved":
      return "保存済み";
    case "dirty":
      return "未保存 ●";
    case "saving":
      return "保存中…";
    case "failed":
      return "保存失敗 ⚠";
    case "conflict":
      return "競合 ⚠";
    case "missing":
      return "削除された ⚠";
    case "read-only":
      return "読み取り専用";
  }
}

/** タブの名前の後ろに付ける印（未保存は ●、保存の問題は ⚠）。印が無ければ空文字列。 */
export function tabMark(status: DisplayStatus | null): string {
  switch (status) {
    case "dirty":
    case "saving":
      return "●";
    case "failed":
    case "conflict":
    case "missing":
      return "⚠";
    default:
      return "";
  }
}

export function readOnlyReasonLabel(reason: ReadOnlyReason): string {
  switch (reason) {
    case "invalidUtf8":
      return "UTF-8 として読めない文字を含むため、読み取り専用で開いています";
    case "loneCr":
      return "単独の CR の改行を含むため、読み取り専用で開いています";
  }
}

/** 改行コードの表示。改行が無ければ空文字列。 */
export function eolLabel(kind: EolKind): string {
  switch (kind) {
    case "lf":
      return "LF";
    case "crlf":
      return "CRLF";
    case "cr":
      return "CR";
    case "mixed":
      return "改行混在";
    case "none":
      return "";
  }
}

export function encodingLabel(bom: boolean): string {
  return bom ? "UTF-8（BOM 付き）" : "UTF-8";
}

/** 索引の状態の表示（ready・closed は表示しない）。 */
export function indexStatusLabel(status: IndexStatus): string {
  switch (status) {
    case "building":
      return "索引を作成中…";
    case "rescanning":
      return "ファイル一覧を再走査中…";
    default:
      return "";
  }
}

export function cursorLabel(cursor: { line: number; column: number } | null): string {
  return cursor ? `行 ${cursor.line}, 列 ${cursor.column}` : "";
}

/** 担当タスクが登録する前の操作の名前（「準備中」の通知に使う）。 */
export function commandLabel(id: CommandId): string {
  switch (id) {
    case "note.save":
      return "保存";
    case "note.new":
      return "新規ノート";
    case "tab.close":
      return "タブを閉じる";
    case "tab.closeSaved":
      return "保存済みのタブをすべて閉じる";
    case "tab.next":
    case "tab.previous":
      return "タブの切り替え";
    case "search.vault":
      return "ノート保管フォルダ全体を検索";
    case "editor.toggleSource":
      return "ソース表示の切り替え";
    case "pane.toggleLeft":
      return "左ペインの開閉";
    case "pane.toggleRight":
      return "右ペインの開閉";
    case "vault.open":
      return "ノート保管フォルダを開く";
    case "app.about":
      return "このアプリについて";
    case "file.open":
      return "ファイルを開く";
    case "file.openAsVault":
      return "このフォルダをノート保管フォルダとして開く";
  }
}

/** IPC のエラーを利用者向けの文に直す。 */
export function describeIpcError(error: IpcError): string {
  switch (error.kind) {
    case "noVault":
      return "ノート保管フォルダを開いていません";
    case "invalidPath":
      if (error.violation === "unsyncableName") {
        return `空白や「~$」で始まる名前、「desktop.ini」「.lock」「_vti_」を含む名前などは使えません（OneDrive などで同期できないため）：${error.path}`;
      }
      return `このパスは扱えません：${error.path}`;
    case "notFound":
      return `見つかりません：${error.path}`;
    case "alreadyExists":
      return `同じ名前のものが既にあります：${error.path}`;
    case "wrongKind":
      return `種類が違います（フォルダとファイルの取り違えなど）：${error.path}`;
    case "accessDenied":
      return `アクセスが拒否されました：${error.path}`;
    case "inUse":
      return `ほかのアプリが使用中です：${error.path}`;
    case "saveFailed":
      return `保存に失敗しました：${error.path}（${error.message}）`;
    case "saveRecoveryFailed":
      return `保存に失敗し、自動で元に戻せませんでした：${error.path}（${error.message}）`;
    case "indexNotReady":
      return "索引を作成中です。しばらく待ってからもう一度試してください";
    case "rescanning":
      return "ファイル一覧を再走査中です。終わってからもう一度試してください";
    case "forbiddenUrl":
      return `この URL は開けません：${error.url}`;
    case "invalidSettings":
      return `設定の値が正しくありません（${error.message}）`;
    case "io":
      return error.path === null ? `入出力のエラー（${error.message}）` : `入出力のエラー：${error.path}（${error.message}）`;
    case "internal":
      return `内部のエラー（${error.message}）`;
  }
}

/** 例外を利用者向けの文に直す（IPC のエラー（IpcCallError、または IpcError の形の値）なら種類ごとの文）。 */
export function describeError(error: unknown): string {
  if (error instanceof IpcCallError) return describeIpcError(error.detail);
  if (error instanceof Error) return error.message;
  return describeIpcError(toIpcError(error));
}

/** 残っていた一時ファイル・バックアップの 1 件の説明（設計書 8.3）。 */
export function leftoverLabel(file: LeftoverFile): string {
  const kind = file.kind === "tmp" ? "一時ファイル" : "バックアップ";
  return file.original === null ? `${file.path}（${kind}）` : `${file.path}（${file.original} の${kind}）`;
}
