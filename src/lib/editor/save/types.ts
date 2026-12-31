/**
 * 保存管理（E6）の画面とのやり取りの型。SaveManager は利用者に尋ねるときにこれだけを使う
 * （アプリでは dialogs.svelte.ts のダイアログ、テストでは決めた答えを返す偽物）。
 */
import type { DisplayStatus } from "../../stores/documents.svelte";
import type { DocId } from "../../stores/tabs.svelte";
import type { VaultPath } from "../../ipc/generated/contract";
import type { UnsavedGuardReason } from "../../shell/guards";

/** 競合（設計書 8.4）：自分の内容で上書き／外部の内容を読み込む／自分の内容を別名で保存／後で決める。 */
export type ConflictChoice = "overwrite" | "reload" | "save-as" | "later";

/** ファイルの消失（設計書 8.4）：元の場所に作り直す／別の場所に保存／破棄／後で決める。 */
export type MissingChoice = "recreate" | "save-elsewhere" | "discard" | "later";

/** 未保存の確認（設計書 8.2）：保存／別名で保存／破棄／取りやめる。 */
export type UnsavedChoice = "save" | "save-as" | "discard" | "cancel";

export interface ConflictRequest {
  readonly docId: DocId;
  readonly path: VaultPath;
  /** エディタの今の本文（LF）。 */
  readonly mine: string;
  /** ディスクの今の本文。読めなければ null。 */
  readonly disk: string | null;
}

export interface MissingRequest {
  readonly docId: DocId;
  readonly path: VaultPath;
  /** 外部で名前変更・移動された場合の移動先（分かれば）。 */
  readonly movedTo: VaultPath | null;
  /** 破棄すると何が起きるかの説明に使う（未保存の確認の中から尋ねたときは、タブはその操作で閉じる）。 */
  readonly withinLeave: boolean;
}

export interface UnsavedRequest {
  readonly docId: DocId;
  readonly path: VaultPath;
  readonly status: DisplayStatus;
  /** 直前の保存失敗の理由。 */
  readonly lastError: string | null;
  readonly reason: UnsavedGuardReason;
  /** 何件目か（1 始まり）と全体の件数。 */
  readonly index: number;
  readonly total: number;
}

export interface PathRequest {
  readonly title: string;
  readonly message: string;
  /** 入力欄の初期値（Vault からの相対パス）。 */
  readonly initial: VaultPath;
  /** 別名で保存する元のノートのパス（ファイルモードの保存ダイアログの最初のフォルダに使う。FM1） */
  readonly source?: VaultPath;
}

/** 利用者に尋ねる口。 */
export interface SaveUi {
  askConflict(request: ConflictRequest): Promise<ConflictChoice>;
  askMissing(request: MissingRequest): Promise<MissingChoice>;
  askUnsaved(request: UnsavedRequest): Promise<UnsavedChoice>;
  /** 保存先のパスを尋ねる。取りやめたら null。 */
  askPath(request: PathRequest): Promise<VaultPath | null>;
  /**
   * そのノートについて尋ねている・尋ねる予定の消失の選択を取り下げる（「後で決める」の答えで終わらせる）。
   * 消失の選択の途中で同じパスにファイルが作り直されたときに呼ぶ（O1）。
   */
  withdrawMissing?(docId: DocId): void;
  /**
   * そのノートについて尋ねている・尋ねる予定の消失の選択の、移動先だけを差し替える（分からなければ null）。
   * 選択は閉じず、答えも変えない。帯の移動先が変わったときに呼ぶ（WX9）。
   */
  updateMissing?(docId: DocId, movedTo: VaultPath | null): void;
}

/** 外部変更の帯の種類（設計書 8.4）。 */
export type ExternalNoticeKind = "modified" | "removed" | "renamed";

export interface ExternalNotice {
  readonly kind: ExternalNoticeKind;
  /** renamed の移動先。 */
  readonly to: VaultPath | null;
}
