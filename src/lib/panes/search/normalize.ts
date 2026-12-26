/**
 * 検索の正規化（E3）。IPC 契約 ipc.md の search の「正規化と一致範囲の規則」1〜4 と同じ手順で、
 * 正規化後の各文字を原文の範囲に対応させる（Rust の B3 と、モックの src/lib/ipc/mock/text.ts と同じ規則）。
 *
 * - 文字列を「正規化の単位」に分ける。コードポイント c の前が単位の境界になるのは、NFKD(c) の最初の文字 d の
 *   正準結合クラスが 0 で、かつ d が前の文字と合成されない（NFKC_Quick_Check が Maybe でない）ときだけ。
 * - 単位ごとに NFKC をかけ、1 コードポイントずつ小文字にしてつなぐ。正規化後の各文字に、元の単位の原文での範囲を対応させる。
 * - 一致した範囲は、最初の文字の単位の始まりから最後の文字の単位の終わりまでの原文に戻す（結合文字の途中で切らない）。
 *
 * 製品のコードがモック（ipc/mock/）に依存しないよう、同じ規則をここに持つ。両者が一致することは normalize.test.ts で確かめる。
 */

export interface NormalizedText {
  readonly normalized: string;
  /** 正規化後の各文字（UTF-16 単位）が来た単位の、原文での始まり */
  readonly starts: readonly number[];
  /** 同じく終わり（含まない） */
  readonly ends: readonly number[];
}

/** 1 文字（コードポイント）ずつ小文字にする（前後の文字によらない） */
export function lowerEach(text: string): string {
  let out = "";
  for (const ch of text) out += ch.toLowerCase();
  return out;
}

/** ccc が 240 の唯一の文字。ccc 1〜239 の文字はこれより前に並べ替えられる */
const YPOGEGRAMMENI = "ͅ";

/** 分解済みの 1 文字 d の ccc が 0 か（正準順序の並べ替えが起きるかで調べる） */
function cccIsZero(d: string): boolean {
  if (d === YPOGEGRAMMENI) return false;
  const probe = `a${YPOGEGRAMMENI}`;
  return (probe + d).normalize("NFD") === probe + d;
}

let combiningBack: Set<string> | null = null;

/**
 * 前の文字と合成されうる文字（NFC/NFKC_Quick_Check が Maybe）か。
 * 一次合成文字 X（NFC(X) = X で、正準分解を持つ）の正準分解の最後の文字がそれに当たる。
 * 正準合成を持つ文字は U+0000〜U+1FFFF にしか無い。表は最初に使うときに 1 回だけ作る。
 */
function combinesBackward(d: string): boolean {
  if (combiningBack === null) {
    const set = new Set<string>();
    for (let cp = 0; cp < 0x20000; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const x = String.fromCodePoint(cp);
      const nfd = x.normalize("NFD");
      if (nfd !== x && x.normalize("NFC") === x) {
        const parts = [...nfd];
        set.add(parts[parts.length - 1]);
      }
    }
    combiningBack = set;
  }
  return combiningBack.has(d);
}

/** コードポイント c の前が正規化の単位の境界になるか */
export function isBoundaryBefore(c: string): boolean {
  const d = [...c.normalize("NFKD")][0] ?? c;
  return cccIsZero(d) && !combinesBackward(d);
}

/** 文字列を正規化の単位に分ける（原文での範囲） */
export function searchUnits(text: string): { start: number; end: number }[] {
  const units: { start: number; end: number }[] = [];
  let pos = 0;
  let start = 0;
  for (const ch of text) {
    if (pos > 0 && isBoundaryBefore(ch)) {
      units.push({ start, end: pos });
      start = pos;
    }
    pos += ch.length;
  }
  if (pos > 0) units.push({ start, end: pos });
  return units;
}

/** 本文・検索語の共通の正規化（原文の範囲の対応つき） */
export function normalizeWithMap(text: string): NormalizedText {
  let normalized = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (const u of searchUnits(text)) {
    const n = lowerEach(text.slice(u.start, u.end).normalize("NFKC"));
    for (let k = 0; k < n.length; k++) {
      starts.push(u.start);
      ends.push(u.end);
    }
    normalized += n;
  }
  return { normalized, starts, ends };
}
