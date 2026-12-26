// Markdown リンクのリンク先の読み取り（設計書 11.2・11.3）。Rust の索引（src-tauri/src/index/parse.rs）と同じ結果にする。
//
// - リンク先は、Markdown のエスケープ（`\` ＋ ASCII の記号）と文字参照（`&amp;`・`&#35;`・`&#x73;`）を解いてから、
//   スキームの判定と `#` での見出しの分割をする（pulldown-cmark が復号した dest_url を使う Rust の markdown_link と同じ）。
//   `%XX` は解かない（契約：markdown のリンク先は URL デコード前。解くのは E7）。
// - スキームは Rust の url_scheme と同じく、`:` の前が 2 文字以上で、英字で始まり英数字・`+`・`-`・`.` だけのもの
//   （`C:/a.md` のような Windows のドライブ名を外部リンクにしない）。
// - 参照形式（`[表示][id]`・`[表示][]`・`[表示]`）は、文書の中の定義（`[id]: リンク先`）を引く。定義が無ければリンクではない。
//   定義は構文木から集め、構文木が変わるたびに作り直す（表示範囲の外の定義の変更にも追従する）。
//   CodeMirror の構文解析は、文書の変更のたびに約 20 ミリ秒、画面では表示範囲の 10 万文字先までしか進まない。
//   定義は文末に書かれることが多いので、最初に一度だけ文末まで解析を進めて集める（長いノートや重いときでも参照が
//   切れない）。その後は StateField（linkDefinitionsField）が定義の一覧を持ち続け、構文木が変わるたびに、解析が
//   済んでいる範囲の定義を集め直し、解析が届いていない範囲の定義は前の一覧（変更で位置をずらしたもの）を使う。
//   以前は構文木が変わるたび（入力のたび）に文末まで解析し直しており、1 MB を超えるノートで入力が固まった（F1）。
//   解析が届いていない範囲の外側の編集（例：前に ``` を足して定義をコードブロックの中に入れる）は、その範囲の
//   解析が進むまで反映されない（表示だけの違いで、ファイルの内容には関係しない）。
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { ChangeSet, StateField } from "@codemirror/state";
import type { ChangeDesc, EditorState, Text, Transaction } from "@codemirror/state";
import { changedTopLevelRegion } from "../../livepreview/treeDiff";
import type { SyntaxNode, Tree } from "@lezer/common";
import { decodeHTMLStrict } from "entities";
import type { EditorLink } from "../../api";
import { childrenNamed } from "./common";
import { UntouchedShift } from "../../untouchedShift";

const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]$/;
// 文字参照（CommonMark：16 進は 1〜6 桁、10 進は 1〜7 桁、名前は英数字。どれも `;` で終わる）
const CHAR_REF = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9]{0,31}));/y;

function decodeCharRef(m: RegExpExecArray): string | null {
  const hex = m[1];
  const dec = m[2];
  if (hex !== undefined || dec !== undefined) {
    const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec ?? "", 10);
    // 0・サロゲート・範囲外は置換文字（CommonMark）
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\uFFFD";
    return String.fromCodePoint(cp);
  }
  // 名前付き：HTML5 の名前だけ（知らない名前は文字参照ではない）
  const decoded = decodeHTMLStrict(m[0]);
  return decoded === m[0] ? null : decoded;
}

/** Markdown のエスケープと文字参照を解く（リンク先・定義のリンク先に使う）。 */
export function decodeMarkdownText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; ) {
    const c = raw[i] ?? "";
    const next = raw[i + 1];
    if (c === "\\" && next !== undefined && ASCII_PUNCTUATION.test(next)) {
      out += next;
      i += 2;
      continue;
    }
    if (c === "&") {
      CHAR_REF.lastIndex = i;
      const m = CHAR_REF.exec(raw);
      const decoded = m ? decodeCharRef(m) : null;
      if (m && decoded !== null) {
        out += decoded;
        i += m[0].length;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

/** URL のスキーム（小文字）。無ければ null（Rust の url_scheme と同じ規則）。 */
export function urlScheme(url: string): string | null {
  const colon = url.indexOf(":");
  if (colon < 2) return null;
  const scheme = url.slice(0, colon);
  return /^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme) ? scheme.toLowerCase() : null;
}

/**
 * Markdown リンクのリンク先の原文（`<...>` を含んでよい）から EditorLink を作る。
 * スキームがあれば外部リンク（target は復号したリンク先全体）、無ければ最初の `#` で見出しを分ける。
 */
export function markdownLinkTo(rawDest: string, from: number, to: number): EditorLink {
  const inner = rawDest.startsWith("<") && rawDest.endsWith(">") ? rawDest.slice(1, -1) : rawDest;
  const url = decodeMarkdownText(inner);
  if (urlScheme(url) !== null) return { kind: "external", target: url, heading: null, from, to };
  const hash = url.indexOf("#");
  return hash < 0
    ? { kind: "markdown", target: url, heading: null, from, to }
    : { kind: "markdown", target: url.slice(0, hash), heading: url.slice(hash + 1), from, to };
}

// ---- 参照の定義 ----

/** 参照のラベルの正規化（CommonMark：前後の空白を除き、空白の並びを 1 つにし、大文字・小文字を区別しない）。 */
export function normalizeLabel(label: string): string {
  return label.trim().replace(/[ \t\r\n]+/g, " ").toUpperCase().toLowerCase();
}

/** 定義を探すときに中に入るブロック（定義は引用・リストの中にも書ける） */
const DEFINITION_CONTAINERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);

const definitionCache = new WeakMap<Tree, ReadonlyMap<string, string>>();

/** 定義 1 つ（位置は今の文書の位置） */
interface DefinitionEntry {
  /** 正規化したラベル */
  readonly key: string;
  /** リンク先の原文 */
  readonly dest: string;
  readonly from: number;
  readonly to: number;
}

/** 文書の中の定義の一覧（文書の順）。complete が false の間は、文末まで解析した一覧になったことがない */
interface DefinitionsCarry {
  readonly entries: readonly DefinitionEntry[];
  readonly complete: boolean;
  /** 一覧の元にした構文木のうち解析がいちばん進んでいたものと、その後の文書の変更（blockField.ts の base と同じ） */
  readonly base: { readonly tree: Tree; readonly changes: ChangeDesc };
}

/**
 * 構文木の中の定義を文書の順に集める（ブロックの階層だけをたどる。行の中には入らない）。
 * `range` を渡せば、その範囲に重なるブロックだけを見る。
 */
function definitionEntries(tree: Tree, doc: Text, range?: { from: number; to: number }): DefinitionEntry[] {
  const out: DefinitionEntry[] = [];
  tree.iterate({
    from: range?.from,
    to: range?.to,
    enter(n) {
      if (n.name === "LinkReference") {
        const label = n.node.getChild("LinkLabel");
        const url = n.node.getChild("URL");
        if (label && url) {
          const text = doc.sliceString(label.from + 1, label.to - 1);
          const key = normalizeLabel(text);
          if (key !== "" && !text.startsWith("^")) {
            out.push({ key, dest: doc.sliceString(url.from, url.to), from: n.from, to: n.to });
          }
        }
        return false;
      }
      return DEFINITION_CONTAINERS.has(n.name);
    },
  });
  return out;
}

/**
 * 一覧を今の状態に合わせる。位置を変更に合わせてずらし（変更が触れた定義は外す）、構文木の最上位のブロックの
 * 並びが base と違いうる範囲（changedTopLevelRegion）の定義だけを集め直す。範囲の外と、解析が届いていない位置の
 * 定義は、前の一覧のものを使う。
 */
function updateCarry(carry: DefinitionsCarry, tr: Transaction): DefinitionsCarry {
  const changes = tr.changes;
  const state = tr.state;
  const tree = syntaxTree(state);
  const kept: DefinitionEntry[] = [];
  // touchesRange・mapPos を定義ごとに呼ぶと、変更の数に比例する（UntouchedShift。F1）
  const shift = new UntouchedShift(changes);
  for (const e of carry.entries) {
    const delta = shift.shift(e.from, e.to);
    if (delta === null) continue;
    kept.push(delta === 0 ? e : { ...e, from: e.from + delta, to: e.to + delta });
  }
  const base = changes.empty ? carry.base : { tree: carry.base.tree, changes: carry.base.changes.composeDesc(changes) };
  // 変更が触れて外した定義も拾い直すため、変更の範囲も集め直す
  let from = Infinity;
  let to = -1;
  const region = changedTopLevelRegion(base.tree, tree, base.changes);
  if (region) {
    from = region.from;
    to = region.to;
  }
  changes.iterChangedRanges((_fa, _ta, fromB, toB) => {
    from = Math.min(from, fromB);
    to = Math.max(to, toB);
  });
  let entries = kept;
  if (to >= from) {
    const r = { from: state.doc.lineAt(Math.min(from, state.doc.length)).from, to: state.doc.lineAt(Math.min(to, state.doc.length)).to };
    const fresh = definitionEntries(tree, state.doc, r);
    const lo = fresh.length > 0 ? Math.min(r.from, fresh[0].from) : r.from;
    const hi = fresh.length > 0 ? Math.max(r.to, fresh[fresh.length - 1].to) : r.to;
    entries = [...kept.filter((e) => e.to < lo), ...fresh, ...kept.filter((e) => e.from > hi)];
  }
  const nextBase =
    tree.length >= base.changes.mapPos(base.tree.length, 1)
      ? { tree, changes: ChangeSet.empty(state.doc.length).desc }
      : base;
  // 解析が届いていない範囲の定義が当てにならなくなった（変更の後ろの解析済みの範囲で、前と同じブロックの並びに
  // 戻る所が無い。例：``` を打って後ろがコードブロックになった）ときは、文末まで揃っていない扱いに戻す
  // （次に定義を引くとき、文末まで解析して集め直す）
  const full = tree.length >= state.doc.length;
  const unreliable = !full && !changes.empty && (region === null ? false : region.to >= tree.length);
  return { entries, complete: full || (carry.complete && !unreliable), base: nextBase };
}

/**
 * 文書の中の参照の定義の一覧を持ち続ける StateField（F1）。インライン装飾（inlineDecorations）が入れる。
 * 無い状態では、linkDefinitions は構文木ごとに文末まで解析して集める。
 */
export const linkDefinitionsField = StateField.define<DefinitionsCarry>({
  create: (state) => {
    const tree = syntaxTree(state);
    return {
      entries: definitionEntries(tree, state.doc),
      complete: tree.length >= state.doc.length,
      base: { tree, changes: ChangeSet.empty(state.doc.length).desc },
    };
  },
  update(value, tr) {
    if (!tr.docChanged && syntaxTree(tr.state) === syntaxTree(tr.startState)) return value;
    return updateCarry(value, tr);
  },
});

const carryCache = new WeakMap<DefinitionsCarry, ReadonlyMap<string, string>>();

/** 一覧から「正規化したラベル → リンク先」を作る（同じラベルは最初の定義） */
function carryMap(carry: DefinitionsCarry): ReadonlyMap<string, string> {
  const cached = carryCache.get(carry);
  if (cached) return cached;
  const defs = new Map<string, string>();
  for (const e of carry.entries) if (!defs.has(e.key)) defs.set(e.key, e.dest);
  carryCache.set(carry, defs);
  return defs;
}

/**
 * 定義を集める前に文末まで構文解析を進めるときの、時間の上限を付けない文書の長さ（文字数）。
 * 解析は 1 秒で約 5 MB 進むので、ここまでの長さは 0.2 秒ほどで必ず文末まで解析する（重いときも結果が変わらない）。
 */
const FULL_PARSE_MAX_LENGTH = 1_000_000;
/**
 * それより長い文書での時間の上限（ミリ秒）。時間内に届かなければ、進んだ分が CodeMirror の解析状態に残り、
 * 次に構文木が変わったとき（編集・スクロールなど）に続きから進む。
 */
const LONG_DOC_PARSE_TIMEOUT_MS = 1000;
/** 時間の上限を付けないときに渡す値（ensureSyntaxTree は時間を必ず取るので、事実上無限の値を渡す） */
const NO_TIMEOUT_MS = 1e9;

/**
 * 文書の中の参照の定義（正規化したラベル → リンク先の原文）。同じラベルは最初の定義が有効（CommonMark）。
 * 脚注の定義（`[^1]: ...`）は含めない。構文木ごとに覚えるので、文書・構文解析が進むたびに作り直される。
 */
export function linkDefinitions(state: EditorState): ReadonlyMap<string, string> {
  // 一覧が文末まで揃っていれば、それを使う（解析し直さない）
  const carry = state.field(linkDefinitionsField, false);
  if (carry?.complete) return carryMap(carry);
  const current = syntaxTree(state);
  const cached = definitionCache.get(current);
  if (cached) return cached;
  // 文末まで解析を進めた構文木（長い文書で時間内に届かなければ、今の構文木）
  const timeout = state.doc.length <= FULL_PARSE_MAX_LENGTH ? NO_TIMEOUT_MS : LONG_DOC_PARSE_TIMEOUT_MS;
  // 文末まで進めた解析は CodeMirror の解析状態に残るので、次の transaction で一覧（linkDefinitionsField）も揃う
  // （今の構文木が文末まで届いていれば解析しない。コードブロックの中の言語の解析は定義に関係しない）
  const tree = current.length >= state.doc.length ? current : (ensureSyntaxTree(state, state.doc.length, timeout) ?? current);
  const defs = new Map<string, string>();
  for (const e of definitionEntries(tree, state.doc)) if (!defs.has(e.key)) defs.set(e.key, e.dest);
  // 届かなかったときも覚える（同じ状態で参照ごとに解析し直して重くならないように）
  definitionCache.set(current, defs);
  definitionCache.set(tree, defs);
  return defs;
}

/** Markdown リンク（インライン形式・参照形式）の各部分。 */
export interface MarkdownLinkParts {
  readonly link: EditorLink;
  /** 表示の文字の範囲 */
  readonly textFrom: number;
  readonly textTo: number;
  /** 表示の後ろの `]` の位置（ここから末尾 `](...)`・`][id]`・`][]`・`]` までを隠す） */
  readonly closeFrom: number;
}

/**
 * Link ノードを読む。インライン形式 `[表示](リンク先 "題")` と、参照形式（明示 `[表示][id]`・省略 `[表示][]`・
 * 短縮 `[表示]`）。参照形式は定義が無ければ null（リンクではない。原文のまま）。脚注 `[^1]` も null。
 */
export function readMarkdownLink(state: EditorState, node: SyntaxNode): MarkdownLinkParts | null {
  const doc = state.doc;
  const marks = childrenNamed(node, "LinkMark");
  const open = marks[0];
  const close = marks[1];
  if (!open || !close || open.from !== node.from || open.to - open.from !== 1) return null;
  const textFrom = open.to;
  const textTo = close.from;
  const parts = (dest: string): MarkdownLinkParts => ({
    link: markdownLinkTo(dest, node.from, node.to),
    textFrom,
    textTo,
    closeFrom: close.from,
  });
  const paren = marks[2];
  if (paren && doc.sliceString(paren.from, paren.to) === "(") {
    const url = node.getChild("URL");
    return parts(url ? doc.sliceString(url.from, url.to) : "");
  }
  const key = referenceKey(state, node);
  if (key === null) return null;
  const dest = linkDefinitions(state).get(key);
  return dest === undefined ? null : parts(dest);
}

/**
 * Link ノードが参照形式（`[表示][id]`・`[表示][]`・`[表示]`）なら、正規化したラベル。インライン形式・脚注・
 * 崩れたものは null。定義があるかどうかは見ない（表の部品が、定義の変化で古くなったかを確かめるのに使う。
 * 設計書 9.3.1 の 6）。
 */
export function referenceKey(state: EditorState, node: SyntaxNode): string | null {
  const doc = state.doc;
  const marks = childrenNamed(node, "LinkMark");
  const open = marks[0];
  const close = marks[1];
  if (!open || !close || open.from !== node.from || open.to - open.from !== 1) return null;
  const paren = marks[2];
  if (paren && doc.sliceString(paren.from, paren.to) === "(") return null;
  const text = doc.sliceString(open.to, close.from);
  const labelNode = node.getChild("LinkLabel");
  let label: string;
  if (labelNode) {
    const inner = doc.sliceString(labelNode.from + 1, labelNode.to - 1);
    label = inner === "" ? text : inner; // `[表示][]` は表示をラベルにする
  } else if (marks.length === 2 && close.to === node.to) {
    label = text; // `[表示]`
  } else {
    return null;
  }
  return label.startsWith("^") ? null : normalizeLabel(label);
}
