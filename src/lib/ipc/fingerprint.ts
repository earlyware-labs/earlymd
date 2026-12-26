// 指紋の比較と、移動後のタブの基準の付け替え（docs/contracts/ipc.md 3.2・3.5）

import type { Fingerprint, MovedNote } from "./generated/contract";

/** 3 つの値すべてが一致すれば同じ指紋 */
export function sameFingerprint(a: Fingerprint, b: Fingerprint): boolean {
  return a.modified === b.modified && a.size === b.size && a.sha256 === b.sha256;
}

/**
 * 移動したノートのタブの、新しい保存の基準（次の `save_note` の `expected`）。
 * タブの基準が移動直前のディスクの指紋と同じときだけ移動後の指紋にする。違えば（移動の前に外部で
 * 変更されていた・競合中）元の基準を保ち、次の保存で `conflict` を受け取る。
 */
export function fingerprintAfterMove(base: Fingerprint, moved: MovedNote): Fingerprint {
  return sameFingerprint(base, moved.before) ? moved.after : base;
}
