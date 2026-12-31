/**
 * 保存のダイアログ（E6）の状態。SaveDialogs.svelte が表示し、SaveManager は SaveUi として尋ねる。
 * 一度に 1 つだけ出し、重なった問いは順に出す（終了時の保存で競合と未保存の確認が続く場合など）。
 */
import type { VaultPath } from "../../ipc/generated/contract";
import type { DocId } from "../../stores/tabs.svelte";
import type {
  ConflictChoice,
  ConflictRequest,
  MissingChoice,
  MissingRequest,
  PathRequest,
  SaveUi,
  UnsavedChoice,
  UnsavedRequest,
} from "./types";

export type SaveDialogRequest =
  | { readonly kind: "conflict"; readonly request: ConflictRequest }
  | { readonly kind: "missing"; readonly request: MissingRequest }
  | { readonly kind: "unsaved"; readonly request: UnsavedRequest }
  | { readonly kind: "path"; readonly request: PathRequest };

interface Pending {
  readonly dialog: SaveDialogRequest;
  readonly resolve: (answer: string | null) => void;
}

export class SaveDialogStore implements SaveUi {
  #queue = $state<Pending[]>([]);

  /** 表示中の問い（無ければ null）。 */
  get current(): SaveDialogRequest | null {
    return this.#queue[0]?.dialog ?? null;
  }

  /** 表示中の問いに答える（答えの種類は問いの種類ごとの選択肢。path は入力したパスか null）。 */
  answer(value: string | null): void {
    const [head, ...rest] = this.#queue;
    if (!head) return;
    this.#queue = rest;
    head.resolve(value);
  }

  askConflict(request: ConflictRequest): Promise<ConflictChoice> {
    return this.#ask({ kind: "conflict", request }, "later") as Promise<ConflictChoice>;
  }

  askMissing(request: MissingRequest): Promise<MissingChoice> {
    return this.#ask({ kind: "missing", request }, "later") as Promise<MissingChoice>;
  }

  askUnsaved(request: UnsavedRequest): Promise<UnsavedChoice> {
    return this.#ask({ kind: "unsaved", request }, "cancel") as Promise<UnsavedChoice>;
  }

  askPath(request: PathRequest): Promise<VaultPath | null> {
    return this.#ask({ kind: "path", request }, null);
  }

  /** そのノートの消失の選択を取り下げる（「後で決める」で終わらせる。O1） */
  withdrawMissing(docId: DocId): void {
    const keep = [];
    for (const item of this.#queue) {
      if (item.dialog.kind === "missing" && item.dialog.request.docId === docId) item.resolve("later");
      else keep.push(item);
    }
    this.#queue = keep;
  }

  /**
   * そのノートの消失の選択の移動先を差し替える（WX9）。ほかの問いは同じ値のまま残す（表示中の入力を消さないため）。
   */
  updateMissing(docId: DocId, movedTo: VaultPath | null): void {
    this.#queue = this.#queue.map((item) => {
      const { dialog } = item;
      if (dialog.kind !== "missing" || dialog.request.docId !== docId || dialog.request.movedTo === movedTo) return item;
      return { ...item, dialog: { kind: "missing", request: { ...dialog.request, movedTo } } };
    });
  }

  #ask(dialog: SaveDialogRequest, fallback: string | null): Promise<string | null> {
    return new Promise((resolve) => {
      this.#queue = [...this.#queue, { dialog, resolve: (v) => resolve(v ?? fallback) }];
    });
  }
}

/** アプリ全体の保存のダイアログ。 */
export const saveDialogs = new SaveDialogStore();
