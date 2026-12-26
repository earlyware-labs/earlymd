/**
 * 改行コードを保ったまま保存する（E6。設計書 8.1、S3 の試作の eol.ts を移したもの）。
 * CodeMirror の ChangeSet を原文に当てはめて、行ごとの改行コードを保ったまま保存する内容を作る。
 *
 * 製品コードでは、原文は read_note の本文から createOriginal(text, bom) で作る（BOM は Rust が判定済み）。
 * parseOriginal・decodeFile・encodeFile はファイルのバイト列から読む場合（テスト）のためのもので、
 * read_note の本文に使ってはいけない（BOM を二度判定する。docs/contracts/ipc.md 3.4）。
 *
 * 考え方（設計書 8.1）
 * - CodeMirror の文書は改行を LF 1 文字に揃えて持つ（既定の行区切りは /\r\n?|\n/）。
 * - 原文の各改行（CRLF・LF）は、文書の LF 1 文字にちょうど 1 対 1 で対応する。
 *   したがって文書上の位置は、それより前にある「2 文字の改行（CRLF）」の数だけずらせば原文上の位置になる。
 *   文書上の位置が CRLF の途中を指すことはあり得ない。
 * - 保存時は、最後に保存した原文に対する ChangeSet を走査し、
 *   変更の無い範囲は原文の文字列をそのまま、挿入された文字列は改行を「多い方の改行コード」にして書き出す。
 * - BOM の有無はファイルを読み込んだときにだけ判定し、本文とは別に持つ。
 *   本文の先頭にある U+FEFF（編集でたまたま先頭に来たものを含む）を BOM として扱うことは無い。
 * - 単独 CR（古い Mac 形式）を含む原文は、編集箇所以外を保ったまま保存できない場合があるため保存を拒否する。
 *   呼び出し側は hasLoneCr で検出して読み取り専用で開く。
 */
import type { ChangeSet } from "@codemirror/state";

/** 新しく入力された改行に使う改行コード。 */
export type NewlineEol = "\r\n" | "\n";

const BOM = String.fromCharCode(0xfeff);
const LINE_BREAK = /\r\n?|\n/g;

/** 最後に保存した（または読み込んだ）原文と、文書との対応表。 */
export interface Original {
  /** ファイルの先頭に UTF-8 BOM があるか（読み込み時に判定した値を引き継ぐ）。 */
  readonly bom: boolean;
  /** BOM を除いた原文（改行は原文のまま）。 */
  readonly body: string;
  /** CodeMirror に渡す文書の文字列（改行は LF のみ）。 */
  readonly docText: string;
  /** CRLF に対応する文書上の LF の位置（昇順）。 */
  readonly crlfDocPositions: readonly number[];
  /** 改行コードごとの個数（cr は単独 CR）。 */
  readonly counts: Readonly<Record<"crlf" | "lf" | "cr", number>>;
}

/** 保存する内容。BOM の有無と本文を分けて持つ。 */
export interface SavedText {
  readonly bom: boolean;
  readonly body: string;
}

/** 単独 CR を含む原文に保存を求めたときの例外。 */
export class LoneCrError extends Error {
  constructor() {
    super("単独 CR を含む原文は、編集箇所以外を保ったまま保存できないため保存しない");
    this.name = "LoneCrError";
  }
}

/** BOM を判定せずに、本文と BOM の有無から原文を作る（保存後の基準の更新に使う）。 */
export function createOriginal(body: string, bom: boolean): Original {
  const crlfDocPositions: number[] = [];
  const counts = { crlf: 0, lf: 0, cr: 0 };
  let docText = "";
  let last = 0;
  let shift = 0; // これまでの CRLF の数（原文と文書の位置の差）
  for (const m of body.matchAll(LINE_BREAK)) {
    const at = m.index;
    docText += body.slice(last, at) + "\n";
    if (m[0] === "\r\n") {
      crlfDocPositions.push(at - shift);
      shift += 1;
      counts.crlf += 1;
    } else if (m[0] === "\n") {
      counts.lf += 1;
    } else {
      counts.cr += 1;
    }
    last = at + m[0].length;
  }
  docText += body.slice(last);
  return { bom, body, docText, crlfDocPositions, counts };
}

/**
 * ファイルから読んだ文字列（BOM を含みうる）を読み込む。BOM を判定するのはここだけ。
 * 保存した後の文字列を読み直すのには使わない（rebase を使う）。
 */
export function parseOriginal(raw: string): Original {
  const bom = raw.startsWith(BOM);
  return createOriginal(bom ? raw.slice(BOM.length) : raw, bom);
}

/** UTF-8 のバイト列から読み込む。UTF-8 として不正なら例外を投げる（設計書 8.1 の 2）。 */
export function decodeFile(bytes: Uint8Array): Original {
  // ignoreBOM: true で BOM を文字列に残し、parseOriginal で有無を記録する。
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return parseOriginal(raw);
}

/** 単独 CR を含むか。含む場合は読み取り専用で開く。 */
export function hasLoneCr(original: Original): boolean {
  return original.counts.cr > 0;
}

/** ファイルに書く文字列（BOM を付ける）。 */
export function toFileText(saved: SavedText): string {
  return (saved.bom ? BOM : "") + saved.body;
}

/** ファイルに書くバイト列（UTF-8）。 */
export function encodeFile(saved: SavedText): Uint8Array {
  return new TextEncoder().encode(toFileText(saved));
}

/** 保存に成功した内容を、次の保存の基準（原文）にする。BOM は判定し直さない。 */
export function rebase(saved: SavedText): Original {
  return createOriginal(saved.body, saved.bom);
}

/** そのノートで多い方の改行コード。同数（改行が無い場合を含む）は fallback を使う。 */
export function preferredEol(original: Original, fallback: NewlineEol = "\n"): NewlineEol {
  const { crlf, lf } = original.counts;
  if (crlf > lf) return "\r\n";
  if (lf > crlf) return "\n";
  return fallback;
}

/** 文書上の位置を原文（BOM を除く）上の位置に変換する。 */
export function docToBodyOffset(original: Original, docPos: number): number {
  // docPos より前（docPos 未満）にある CRLF の数を二分探索で数える。
  const xs = original.crlfDocPositions;
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((xs[mid] ?? 0) < docPos) lo = mid + 1;
    else hi = mid;
  }
  return docPos + lo;
}

export interface ApplyOptions {
  /**
   * 新しい改行に使う改行コードを固定する。省略すると、当てはめる原文で多い方（preferredEol）を使う。
   * ノートを開いたときに決めた値を渡せば、途中で保存を挟んでも新しい改行の改行コードがぶれない。
   */
  readonly eol?: NewlineEol;
  /** eol を省略し、改行の数が同数のときに使う改行コード。既定は LF。 */
  readonly fallbackEol?: NewlineEol;
}

/**
 * 原文に ChangeSet を当てはめて、保存する内容を作る。
 * changes は original.docText から作った文書に対する変更（複数の編集は compose で合成しておく）。
 * 単独 CR を含む原文には LoneCrError を投げる。
 */
export function applyChangesToOriginal(
  original: Original,
  changes: ChangeSet,
  options: ApplyOptions = {},
): SavedText {
  if (hasLoneCr(original)) throw new LoneCrError();
  if (changes.length !== original.docText.length) {
    throw new RangeError(
      `ChangeSet の長さ ${changes.length} が文書の長さ ${original.docText.length} と一致しない`,
    );
  }
  const eol = options.eol ?? preferredEol(original, options.fallbackEol);
  // 原文には単独 CR が無く、文書・挿入文字列には CR が無いので、
  // つなぎ目で CR と LF が隣り合って改行の数が変わることは無い。
  const pieces: string[] = [];
  let docPos = 0; // 原文からそのまま写した範囲の終わり（文書上の位置）
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    pieces.push(
      original.body.slice(docToBodyOffset(original, docPos), docToBodyOffset(original, fromA)),
    );
    pieces.push(inserted.sliceString(0, inserted.length, eol));
    docPos = toA;
  });
  pieces.push(original.body.slice(docToBodyOffset(original, docPos)));
  return { bom: original.bom, body: pieces.join("") };
}

/** 保存する内容の本文を正規化した結果が、エディタの文書と一致するかを確かめる（安全確認用）。 */
export function matchesDoc(saved: SavedText, docText: string): boolean {
  const o = rebase(saved);
  return !hasLoneCr(o) && o.docText === docText;
}
