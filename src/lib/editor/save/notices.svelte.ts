/**
 * 外部変更の帯の種類（E6。設計書 8.4）。帯を出すかどうかは共有ストアの externalChange で決め、
 * ここには「変更された・削除された・移動された」のどれかだけを持つ（帯の文言に使う）。
 */
import type { DocId } from "../../stores/tabs.svelte";
import type { VaultPath } from "../../ipc/generated/contract";
import type { ExternalNotice, ExternalNoticeKind } from "./types";

export class SaveNoticeStore {
  #notices = $state<Record<DocId, ExternalNotice>>({});

  get(docId: DocId): ExternalNotice | null {
    return this.#notices[docId] ?? null;
  }

  set(docId: DocId, kind: ExternalNoticeKind, to: VaultPath | null = null): void {
    this.#notices[docId] = { kind, to };
  }

  clear(docId: DocId): void {
    if (!(docId in this.#notices)) return;
    this.#notices = Object.fromEntries(Object.entries(this.#notices).filter(([id]) => id !== docId));
  }
}

/** アプリ全体の帯の情報。テストでは new SaveNoticeStore() で別に作る。 */
export const saveNotices = new SaveNoticeStore();
