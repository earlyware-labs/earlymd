// 数式と Wiki リンクの境界の判定（Rust の索引 B1 と同じ結果にするための共通部分）。
//
// 正は src-tauri/src/index/parse.rs（pulldown-cmark 0.13 の ENABLE_MATH・ENABLE_WIKILINKS）。
// pulldown-cmark の規則を、@lezer/markdown の行内パーサー（左から順に読む）で再現する。
// 同じ入力に対する結果は tests/fixtures/syntax-cases.json を Rust と TS の両方のテストで確かめる。
//
// 数式（pulldown-cmark の math）：
// - `$` は直後が空白（ASCII の空白・改行・文末）でなければ開ける。`$$` は表示数式の開き。
// - 開きの後、同じ波括弧の深さにある最初の `$` だけが閉じの候補になる（間の `{` `}` は釣り合っていること。
//   開きより浅い `}` が来たら、その開きはもう閉じられない）。
//   - 行内の `$`：候補の直前が空白でなく、候補が行頭（引用・リストの印と字下げを除いた行の先頭）でなければ閉じる。
//     閉じられなければ、その開きは数式にならない（後ろの `$` を探し続けない）。
//   - `$$`：候補が `$$` なら閉じる。そうでなければ数式にならない。
// - 数式は段落（行内の範囲）の中なら改行をまたぐ。数式ブロック（ブロック要素）は無い。
// - `\` ＋ ASCII の記号はエスケープ（`\$` は区切りにならない）。インラインコードは数式の判定では読み飛ばさない。
//
// Wiki リンク（pulldown-cmark の wikilinks）：
// - `[[` から最初の `]]` まで（改行をまたいでよい）。途中に `[[` があれば内側が優先（外側はリンクにしない）。
//   `[[[` は最後の `[[` から。
// - インラインコード・数式・エスケープ・インラインの HTML（コメント・タグなど）・自動リンクの中の `]]`・`[[` は
//   区切りにならない。
// - 中で Markdown のインラインリンク（`[a](b)`。Wiki の `[` を開きにするものを含む）ができたら、Wiki リンクにしない
//   （B1 はリンクができると外側の開きを無効にする）。画像（`![a](b)`）・自動リンクでは無効にならない。
// - 中身の最初の `|` より前（`|` が無ければ中身全体）が空ならリンクにしない（`[[]]`・`[[|表示名]]`）。
//   空白だけ（`[[ ]]`）はリンクにする。
// - リンク先の中の数式は数式にしない。表示名の中の数式は数式にする。
// 再現していないもの：Wiki リンクの中の参照形式のリンク（`[a][id]`・`[id]`。定義が文書のどこにあるかによる）。
import type { InlineContext } from "@lezer/markdown";

const DOLLAR = 36;
const BACKSLASH = 92;
const BACKTICK = 96;
const BRACE_OPEN = 123;
const BRACE_CLOSE = 125;
const BRACKET_OPEN = 91;
const BRACKET_CLOSE = 93;
const BANG = 33;
const ANGLE_OPEN = 60;
const PAREN_OPEN = 40;
const PAREN_CLOSE = 41;
const PIPE = 124;
const NEWLINE = 10;

/** ASCII の空白（pulldown-cmark の is_ascii_whitespace と同じ）。文末（-1）も空白とみなす。 */
export function isAsciiWhitespace(c: number): boolean {
  return c < 0 || c === 32 || c === 9 || c === 10 || c === 11 || c === 12 || c === 13;
}

/** ASCII の記号（`\` でエスケープできる文字）。 */
export function isAsciiPunctuation(c: number): boolean {
  return (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
}

/**
 * pos が行の先頭か（引用・リストの印と字下げを除く）。
 * @lezer/markdown は行内の文字列で、囲みの印を空白に置き換えて位置を保つので、改行までが空白だけなら行頭。
 */
function atLineStart(cx: InlineContext, pos: number): boolean {
  for (let q = pos - 1; q >= cx.offset; q--) {
    const c = cx.char(q);
    if (c === NEWLINE) return true;
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}

/** 数式の範囲。 */
export interface MathSpan {
  readonly from: number;
  readonly to: number;
  /** `$$`（表示数式）か */
  readonly display: boolean;
}

/** pos の `$` から始まる数式を探す。数式にならなければ null。 */
export function findMath(cx: InlineContext, pos: number): MathSpan | null {
  if (cx.char(pos) !== DOLLAR) return null;
  const display = cx.char(pos + 1) === DOLLAR;
  if (!display && isAsciiWhitespace(cx.char(pos + 1))) return null;
  let depth = 0;
  for (let q = pos + (display ? 2 : 1); q < cx.end; q++) {
    const c = cx.char(q);
    if (c === BACKSLASH) {
      if (isAsciiPunctuation(cx.char(q + 1))) q++;
    } else if (c === BRACE_OPEN) {
      depth++;
    } else if (c === BRACE_CLOSE) {
      if (depth === 0) return null;
      depth--;
    } else if (c === DOLLAR && depth === 0) {
      if (display) return cx.char(q + 1) === DOLLAR ? { from: pos, to: q + 2, display } : null;
      const canClose = !atLineStart(cx, q) && !isAsciiWhitespace(cx.char(q - 1));
      return canClose ? { from: pos, to: q + 1, display } : null;
    }
  }
  return null;
}

/** after 以降で、長さがちょうど n の ` の並び（インラインコードの閉じ）の先頭。無ければ -1。 */
function codeSpanClose(cx: InlineContext, after: number, n: number): number {
  for (let q = after; q < cx.end; ) {
    if (cx.char(q) !== BACKTICK) {
      q++;
      continue;
    }
    let len = 0;
    while (cx.char(q + len) === BACKTICK) len++;
    if (len === n) return q;
    q += len;
  }
  return -1;
}

// インラインの HTML と自動リンク（CommonMark の定義。B1 はこれらを 1 つの要素として読み、中の記号を解釈しない）
const INLINE_HTML = new RegExp(
  [
    /<[A-Za-z][A-Za-z0-9.+-]{1,31}:[^<>\p{Cc} ]*>/u, // 自動リンク（URI。空白・制御文字を含まない）
    /<[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*>/, // 自動リンク（メール）
    /<!-->/,
    /<!--->/,
    /<!--[\s\S]*?-->/, // コメント
    /<\?[\s\S]*?\?>/, // 処理命令
    /<![A-Za-z][^>]*>/, // 宣言
    /<!\[CDATA\[[\s\S]*?\]\]>/,
    /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/, // 開きタグ
    /<\/[A-Za-z][A-Za-z0-9-]*\s*>/, // 閉じタグ
  ]
    .map((r) => r.source)
    .join("|"),
  "uy",
);

/** pos の `<` から始まるインラインの HTML・自動リンクの終わり。当てはまらなければ -1。 */
function inlineHtmlEnd(cx: InlineContext, pos: number): number {
  INLINE_HTML.lastIndex = 0;
  const m = INLINE_HTML.exec(cx.slice(pos, cx.end));
  return m ? pos + m[0].length : -1;
}

/**
 * pos の `(` から始まるインラインリンクの後半（`(リンク先 "タイトル")`）の終わり。当てはまらなければ -1。
 * CommonMark の規則：リンク先は `<...>` か、空白・制御文字を含まず括弧が釣り合う文字列。タイトルは空白の後の
 * `"..."`・`'...'`・`(...)`。
 */
function inlineLinkTailEnd(cx: InlineContext, pos: number): number {
  let p = pos + 1;
  const skipSpace = () => {
    const from = p;
    while (p < cx.end && isAsciiWhitespace(cx.char(p))) p++;
    return p > from;
  };
  skipSpace();
  if (cx.char(p) === ANGLE_OPEN) {
    for (p++; ; p++) {
      const c = cx.char(p);
      if (c < 0 || c === NEWLINE || c === ANGLE_OPEN) return -1;
      if (c === BACKSLASH && isAsciiPunctuation(cx.char(p + 1))) p++;
      else if (c === 62) {
        p++;
        break;
      }
    }
  } else {
    let depth = 0;
    for (; p < cx.end; p++) {
      const c = cx.char(p);
      if (c <= 32) break;
      if (c === BACKSLASH && isAsciiPunctuation(cx.char(p + 1))) p++;
      else if (c === PAREN_OPEN) depth++;
      else if (c === PAREN_CLOSE) {
        if (depth === 0) break;
        depth--;
      }
    }
    if (depth !== 0) return -1;
  }
  if (skipSpace()) {
    const open = cx.char(p);
    const closeChar = open === PAREN_OPEN ? PAREN_CLOSE : open;
    if (open === 34 || open === 39 || open === PAREN_OPEN) {
      for (p++; ; p++) {
        const c = cx.char(p);
        if (c < 0) return -1;
        if (c === BACKSLASH && isAsciiPunctuation(cx.char(p + 1))) p++;
        else if (c === closeChar) {
          p++;
          break;
        }
      }
      skipSpace();
    }
  }
  return cx.char(p) === PAREN_CLOSE ? p + 1 : -1;
}

/** Wiki リンクの区切りの位置。 */
export interface WikiSpan {
  /** `[[`（または `![[`）の直後 */
  readonly innerFrom: number;
  /** 閉じの `]]` の先頭 */
  readonly close: number;
  /** 最初の `|` の位置（無ければ -1） */
  readonly pipe: number;
  /** 表示名の中の数式 */
  readonly math: readonly MathSpan[];
}

/** start（`[[` または `![[` の先頭）から始まる Wiki リンクを探す。openLen は開きの長さ。リンクにならなければ null。 */
export function findWikiLink(cx: InlineContext, start: number, openLen: number): WikiSpan | null {
  const innerFrom = start + openLen;
  if (cx.char(innerFrom) === BRACKET_OPEN) return null; // `[[[`：後ろの `[[` が優先
  const math: MathSpan[] = [];
  // 角括弧の開き（B1 の link_stack）。Wiki の開きの `[`（埋め込みは `![` と `[`）から始まる
  const openers: ("link" | "image")[] = openLen === 3 ? ["image", "link"] : ["link", "link"];
  let close = -1;
  for (let q = innerFrom; q < cx.end - 1; ) {
    const c = cx.char(q);
    if (c === BACKSLASH && isAsciiPunctuation(cx.char(q + 1))) {
      q += 2;
    } else if (c === ANGLE_OPEN) {
      const end = inlineHtmlEnd(cx, q);
      q = end < 0 ? q + 1 : end;
    } else if (c === BACKTICK) {
      let n = 0;
      while (cx.char(q + n) === BACKTICK) n++;
      const end = codeSpanClose(cx, q + n, n);
      q = end < 0 ? q + n : end + n;
    } else if (c === DOLLAR) {
      const m = findMath(cx, q);
      if (m) {
        math.push(m);
        q = m.to;
      } else {
        q++;
      }
    } else if (c === BRACKET_OPEN && cx.char(q + 1) === BRACKET_OPEN) {
      return null; // 内側の `[[` が優先
    } else if (c === BANG && cx.char(q + 1) === BRACKET_OPEN) {
      if (cx.char(q + 2) === BRACKET_OPEN) return null; // 内側の `![[` が優先
      openers.push("image");
      q += 2;
    } else if (c === BRACKET_OPEN) {
      openers.push("link");
      q++;
    } else if (c === BRACKET_CLOSE && cx.char(q + 1) === BRACKET_CLOSE) {
      close = q;
      break;
    } else if (c === BRACKET_CLOSE) {
      const opener = openers.pop();
      const end = cx.char(q + 1) === PAREN_OPEN ? inlineLinkTailEnd(cx, q + 1) : -1;
      if (end < 0) {
        q++;
      } else if (opener === "image") {
        q = end; // 画像は外側を無効にしない
      } else {
        return null; // Markdown のリンクができた：B1 は外側の Wiki の開きを無効にする
      }
    } else {
      q++;
    }
  }
  if (close < 0) return null;
  // 中身が `\` ＋記号で始まるとき、B1 はリンクの文字列を記号から数える
  const bodyStart =
    cx.char(innerFrom) === BACKSLASH && isAsciiPunctuation(cx.char(innerFrom + 1)) ? innerFrom + 1 : innerFrom;
  if (close <= bodyStart) return null;
  let pipe = -1;
  for (let q = bodyStart; q < close; q++) {
    if (cx.char(q) === PIPE) {
      pipe = q;
      break;
    }
  }
  if (pipe === bodyStart) return null; // `|` より前が空
  return { innerFrom, close, pipe, math: pipe < 0 ? [] : math.filter((m) => m.from > pipe) };
}
