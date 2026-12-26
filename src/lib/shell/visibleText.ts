/**
 * ファイル名・パスなどに含まれる、見えない文字・文字の向きを変える文字を見えるようにする（F1。Q2 で見つかった不具合）。
 *
 * ファイル名に双方向の制御文字（RLO など）があると、`‮gpj.exe` が「exe.jpg」に見えるなど、ファイルツリー・
 * タブ・ダイアログ・通知で誤解を招く。エディタ（CodeMirror の特殊文字の表示）と同じように、そうした文字を
 * 印 `⟨U+202E⟩` に置き換えて表示する。表示だけを変え、ファイル名そのものは変えない（IPC・データ属性には元のまま渡す）。
 *
 * 置き換える文字：
 * - 制御文字（C0・DEL・C1）。ただし keepNewlines のときは改行（LF・CR）と TAB を残す（通知・ダイアログの文言用）
 * - 双方向の制御文字（ALM U+061C、LRM・RLM、LRE・RLE・PDF・LRO・RLO、LRI・RLI・FSI・PDI）
 * - 幅の無い・見えない書式の文字（ソフトハイフン、モンゴル語の母音区切り、ゼロ幅スペース、行・段落の区切り、
 *   単語結合子と見えない演算子、廃止された書式の文字、BOM、行間注釈の文字）
 * 次は残す（正しい文字の並びに要るため）：ZWNJ（U+200C）・ZWJ（U+200D。絵文字の結合など）、異体字セレクタ。
 */

// 文字のコード（16 進）で並べる。正規表現の中に制御文字そのものを書かないため、範囲を数で持つ
const RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x00ad, 0x00ad],
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x200b, 0x200b],
  [0x200e, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
];

const KEEP_FOR_TEXT = new Set([0x09, 0x0a, 0x0d]);

function isInvisible(code: number, keepNewlines: boolean): boolean {
  if (keepNewlines && KEEP_FOR_TEXT.has(code)) return false;
  for (const [lo, hi] of RANGES) if (code >= lo && code <= hi) return true;
  return false;
}

/** 文字の印（例：`⟨U+202E⟩`） */
export function invisibleMark(code: number): string {
  return `⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`;
}

export interface RevealOptions {
  /** 改行（LF・CR）と TAB を残す（通知・ダイアログの文言）。既定は false（ファイル名・パス） */
  readonly keepNewlines?: boolean;
}

/** 見えない文字・向きを変える文字を印に置き換えた表示用の文字列。該当が無ければ text をそのまま返す */
export function revealInvisible(text: string, options: RevealOptions = {}): string {
  const keep = options.keepNewlines ?? false;
  let out: string | null = null;
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!isInvisible(code, keep)) continue;
    out = (out ?? "") + text.slice(last, i) + invisibleMark(code);
    last = i + 1;
  }
  return out === null ? text : out + text.slice(last);
}

/** 文言（通知・ダイアログ）用：改行と TAB は残す */
export function revealInvisibleText(text: string): string {
  return revealInvisible(text, { keepNewlines: true });
}
