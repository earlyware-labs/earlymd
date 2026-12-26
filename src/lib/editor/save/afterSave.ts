/**
 * 自分の保存（save_note の saved・savedWithConflictCopy）の後の後始末（E6 の onSaved。I2 でつないだ）。
 *
 * save_note は vault-changed を出さず、監視も自分の書き込みとして通知しない（契約 ipc.md 6 章）。そのため、
 * - 索引のキャッシュを捨てる（タグ・バックリンク・検索。E1 の invalidateIndexAfterSave）
 * - 別名で保存・元の場所に作り直す（expected: null）でできたノートをファイルツリーに足す（E2 の noteSaved。
 *   既にあれば何もしない）
 * のどちらも、ここから行う。保存を始めたときの Vault の番号が今の Vault と一致するときだけツリーに足す
 * （切り替え前の Vault の遅れた保存の完了で、新しい Vault のツリーを変えない）。
 * - 保存で変わった日時（指紋の更新日時・結果の作成日時）をファイルツリーに伝える（TS1。設計書 12.5。番号の照合は同じ）
 */
import type { Fingerprint, VaultPath } from "../../ipc/generated/contract";

/** 保存の結果の日時（save_note の saved・savedWithConflictCopy の指紋と作成日時）。 */
export interface SavedTimes {
  readonly fingerprint: Fingerprint;
  readonly created: string | null;
}

export interface OwnSaveTargets {
  /** 今開いている Vault の番号（開いていなければ null）。 */
  readonly currentSession: () => number | null;
  /** 索引のキャッシュを捨てる（番号の照合は受け手が行う）。 */
  readonly invalidateIndex: (path: VaultPath, session: number | null) => void;
  /** ファイルツリーに無ければ足し、あれば日時を更新する。 */
  readonly noteSaved: (path: VaultPath, saved: SavedTimes) => void;
}

export function ownSaveHandler(
  t: OwnSaveTargets,
): (path: VaultPath, session: number | null, saved: SavedTimes) => void {
  return (path, session, saved) => {
    t.invalidateIndex(path, session);
    if (session !== null && t.currentSession() === session) t.noteSaved(path, saved);
  };
}
