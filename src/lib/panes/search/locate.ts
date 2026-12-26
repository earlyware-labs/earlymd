/**
 * 検索結果の位置を、エディタの文書の中で探し直す（E3。契約 frontend.md 3.1・3.7 の 7、ipc.md 3.3・search）。
 *
 * IPC は文字位置を返さず、「行番号と行の文字列（LineRef）」と「行の中で一致した原文の文字列（matched）」を返す。
 * 画面は次の順で位置を決める。
 * 1. 行を決める：`at.line` の行が `at.lineText` と同じならその行。違えば（検索の後に編集された）近くの行で
 *    `at.lineText` と同じ行を探す。見つからなければ `at.line` の行。
 * 2. その行の中で `matched` を原文のまま探す（matched は原文の字形なので、全角・半角が検索語と違う一致もこれで見つかる）。
 * 3. 見つからなければ、行と検索語（と matched）を NFKC＋1 文字ずつの小文字化で比べ、一致した範囲を原文の範囲に戻す
 *    （契約と同じ正規化の単位で対応させる。normalize.ts）。
 * 4. それでも見つからなければ、行の先頭へ（`{ line }`）。
 */
import type { RevealTarget } from "../../editor/api";
import type { LineRef } from "../../ipc/generated/contract";
import { lowerEach, normalizeWithMap } from "./normalize";

/** `at.lineText` と同じ行を探す範囲（前後の行数）。 */
export const LINE_SEARCH_RADIUS = 50;

/**
 * 検索の比較に使う正規化（NFKC の後に 1 文字ずつ小文字にする）。契約の保証により、正規化の単位ごとに正規化して
 * つないだ結果（normalize.ts）と同じになる。
 */
export function normalizeForMatch(text: string): string {
  return lowerEach(text.normalize("NFKC"));
}

/** 検索語を正規化して空白で語に分ける（全角の空白は NFKC で半角になる）。 */
export function queryTerms(query: string): string[] {
  return normalizeForMatch(query)
    .split(/\s+/)
    .filter((t) => t !== "");
}

/**
 * 行の中で、正規化すると needle（正規化済み）になる最初の範囲を原文で返す。
 * 契約と同じ正規化の単位で正規化後の各文字を原文の範囲に対応させ、一致の最初の文字の単位の始まりから
 * 最後の文字の単位の終わりまでを返す（結合文字・ハングルの字母の途中で切らない）。
 */
export function findNormalized(line: string, needle: string): { from: number; to: number } | null {
  if (needle === "") return null;
  const { normalized, starts, ends } = normalizeWithMap(line);
  const at = normalized.indexOf(needle);
  if (at < 0) return null;
  return { from: starts[at], to: ends[at + needle.length - 1] };
}

/** 文書の各行の始まりの位置と行の文字列（文書の改行は LF）。 */
function splitDocument(text: string): { lines: string[]; starts: number[] } {
  const lines = text.split("\n");
  const starts: number[] = [];
  let pos = 0;
  for (const l of lines) {
    starts.push(pos);
    pos += l.length + 1;
  }
  return { lines, starts };
}

/** at.lineText と同じ行（0 始まりの添字）。at.line の行が同じならそれ、違えば近い行。無ければ null。 */
function findLine(lines: readonly string[], at: LineRef): number | null {
  const index = at.line - 1;
  if (index >= 0 && index < lines.length && lines[index] === at.lineText) return index;
  for (let d = 1; d <= LINE_SEARCH_RADIUS; d++) {
    for (const i of [index - d, index + d]) {
      if (i >= 0 && i < lines.length && lines[i] === at.lineText) return i;
    }
  }
  return null;
}

/**
 * 検索結果の一致から、エディタの文書上の移動先を求める。
 * @param text エディタの文書（getText の戻り値。改行は LF）
 * @param at 一致した行
 * @param matched 行の中で一致した原文の文字列（先頭のものを優先する）
 * @param query 検索語（3 の探し直しに使う）
 */
export function locateMatch(text: string, at: LineRef, matched: readonly string[], query: string): RevealTarget {
  const { lines, starts } = splitDocument(text);
  const found = findLine(lines, at);
  const index = found ?? at.line - 1;
  if (index < 0 || index >= lines.length) return { line: at.line };
  const line = lines[index];
  const base = starts[index];
  for (const m of matched) {
    if (m === "") continue;
    const i = line.indexOf(m);
    if (i >= 0) return { from: base + i, to: base + i + m.length };
  }
  const needles = [...matched.map(normalizeForMatch), ...queryTerms(query)];
  for (const needle of needles) {
    const r = findNormalized(line, needle);
    if (r !== null) return { from: base + r.from, to: base + r.to };
  }
  return { line: index + 1 };
}

/** 表示用の行の断片（hit は一致した部分）。 */
export interface LineSegment {
  readonly text: string;
  readonly hit: boolean;
}

/** 表示する行の最大の長さ（長い行は一致の前後だけを出す）。 */
export const MAX_LINE_DISPLAY = 200;
/** 長い行で、最初の一致の前に残す文字数。 */
const LEAD = 60;

/**
 * 行を、一致した部分（matched の各文字列の出現。重なれば前のものを採る）とそれ以外に分ける。
 * 長い行は最初の一致の前後だけを残し、切った側に「…」を付ける。
 */
export function lineSegments(lineText: string, matched: readonly string[], max = MAX_LINE_DISPLAY): LineSegment[] {
  const ranges: { from: number; to: number }[] = [];
  for (const m of new Set(matched)) {
    if (m === "") continue;
    let from = 0;
    for (;;) {
      const i = lineText.indexOf(m, from);
      if (i < 0) break;
      ranges.push({ from: i, to: i + m.length });
      from = i + m.length;
    }
  }
  ranges.sort((a, b) => a.from - b.from || b.to - a.to);
  const picked: { from: number; to: number }[] = [];
  for (const r of ranges) {
    if (picked.length === 0 || r.from >= picked[picked.length - 1].to) picked.push(r);
  }
  let start = 0;
  let end = lineText.length;
  if (lineText.length > max) {
    start = Math.max(0, (picked[0]?.from ?? 0) - LEAD);
    end = Math.min(lineText.length, start + max);
    start = Math.max(0, end - max);
  }
  const out: LineSegment[] = [];
  const push = (text: string, hit: boolean) => {
    if (text !== "") out.push({ text, hit });
  };
  if (start > 0) push("…", false);
  let pos = start;
  for (const r of picked) {
    if (r.to <= start || r.from >= end) continue;
    const from = Math.max(r.from, start);
    const to = Math.min(r.to, end);
    push(lineText.slice(pos, from), false);
    push(lineText.slice(from, to), true);
    pos = to;
  }
  push(lineText.slice(pos, end), false);
  if (end < lineText.length) push("…", false);
  return out;
}
