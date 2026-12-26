/**
 * 索引を使うペイン（検索・タグ・バックリンク）の、索引が使えない間の文言（設計書 11.1、契約 frontend.md 2.4）。
 */
import { IpcCallError, toIpcError } from "../../ipc/backend";
import type { IndexStatus } from "../../stores/indexCache.svelte";

/** 索引が使えなければ、その理由の文言。使えれば null。 */
export function indexNotice(status: IndexStatus): string | null {
  switch (status) {
    case "closed":
      return "ノート保管フォルダを開いていません";
    case "building":
    case "rescanning":
      return "索引を作成中…";
    case "ready":
      return null;
  }
}

/** IPC のエラーが「索引の作成中」（indexNotReady）か。ラッパーの IpcCallError と、IpcError の形の値の両方を受け付ける。 */
export function isIndexNotReady(error: unknown): boolean {
  if (error instanceof IpcCallError) return error.detail.kind === "indexNotReady";
  return toIpcError(error).kind === "indexNotReady";
}
