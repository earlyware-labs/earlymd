/**
 * 帯（SaveBanner.svelte）の操作の名前（E6）。帯と、帯の操作を案内する警告（manager.ts）が同じ名前を使う
 * （警告が、そのとき帯に出ている操作を案内する）。
 */
import type { DocState } from "../../stores/documents.svelte";

export const BANNER_ACTIONS = {
  /** 保存失敗の帯 */
  retry: "今すぐ再試行",
  /** 競合の帯 */
  chooseConflict: "どちらを残すか選ぶ…",
  /** 消失の帯 */
  chooseMissing: "対処を選ぶ…",
  /** 外部で変更された（未保存の入力あり・なし）・削除された（未保存の入力あり）の帯 */
  check: "今すぐ確かめる",
} as const;

/**
 * 外部で変更されたかもしれない（読み込めなかった）ときに、帯に出る操作の名前。帯の分岐（SaveBanner.svelte）と同じ順で
 * 決める：読み取り専用でなければ保存失敗・競合・消失の帯が先に出る。それ以外は外部変更の帯の「今すぐ確かめる」。
 */
export function bannerActionForExternal(doc: Pick<DocState, "readOnly" | "phase">): string {
  if (doc.readOnly === null) {
    if (doc.phase === "failed") return BANNER_ACTIONS.retry;
    if (doc.phase === "conflict") return BANNER_ACTIONS.chooseConflict;
    if (doc.phase === "missing") return BANNER_ACTIONS.chooseMissing;
  }
  return BANNER_ACTIONS.check;
}
