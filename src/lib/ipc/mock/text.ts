// モック IPC の中だけで使う簡易の文字列処理。
// 実物（Rust の B1・B2・B3）の規則を簡略化したもので、コードブロック内の除外などは行わない。

import type { EolCounts, PathViolation } from "../generated/contract";
import { vaultPathKey } from "../path";

const encoder = new TextEncoder();

/** UTF-8 でのバイト数 */
export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

/**
 * 内容から 64 桁の 16 進の値を作る（モック用。本物の SHA-256 ではない。
 * 同じ内容なら同じ値、違う内容なら実用上違う値になればよい）
 */
export function mockHash(text: string): string {
  let out = "";
  for (let seed = 0; seed < 8; seed++) {
    let h = (0x811c9dc5 ^ seed) >>> 0;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, "0");
  }
  return out;
}

/** 行に分ける。改行は CRLF・LF・単独 CR をどれも 1 つと数える（契約の行番号の数え方） */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

export function countEols(text: string): EolCounts {
  let crlf = 0;
  let lf = 0;
  let loneCr = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\r") {
      if (text[i + 1] === "\n") {
        crlf++;
        i++;
      } else {
        loneCr++;
      }
    } else if (c === "\n") {
      lf++;
    }
  }
  return { crlf, lf, loneCr };
}

// ───── パス ─────

/** パスの比較用のキー（契約の規則。src/lib/ipc/path.ts） */
export function lower(path: string): string {
  return vaultPathKey(path);
}

export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

export function joinPath(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

export function stripMd(name: string): string {
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

/** `.md`（大文字・小文字を問わない）で終わるか（IPC 契約 1.2 の拡張子の規則。Rust の `resolve::ends_with_md`） */
export function endsWithMd(name: string): boolean {
  return name.toLowerCase().endsWith(".md");
}

/** コードポイントの順で比べる（Rust の String・`VaultPath` のキーの順と同じ） */
export function compareKeys(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = (x[i].codePointAt(0) ?? 0) - (y[i].codePointAt(0) ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** `path` が `base` そのもの、またはその配下か（大文字・小文字を区別しない） */
export function isSameOrUnder(path: string, base: string): boolean {
  const p = lower(path);
  const b = lower(base);
  return p === b || p.startsWith(`${b}/`);
}

const INVALID_CHARS = /[<>:"|?*\\]/;

/** 制御文字（U+0000〜U+001F）を含むか */
function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) < 0x20) {
      return true;
    }
  }
  return false;
}
/** Windows の予約名（Rust の `vault::RESERVED_NAMES` と同じ。比べるときは 1 文字ずつ小文字にする） */
const RESERVED_NAMES: readonly string[] = [
  "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM0", "COM1", "COM2", "COM3", "COM4",
  "COM5", "COM6", "COM7", "COM8", "COM9", "COM¹", "COM²", "COM³", "LPT0", "LPT1", "LPT2", "LPT3",
  "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "LPT¹", "LPT²", "LPT³",
];

/** 1 つの名前の長さの上限（UTF-16 の単位。NTFS の上限。Rust の `MAX_NAME_UTF16`） */
const MAX_NAME_UTF16 = 255;

/** 1 文字（コードポイント）ずつ小文字にする（Rust の `char::to_lowercase` と同じ。`VaultPath` のキーと同じ規則） */
function keyOf(s: string): string {
  let out = "";
  for (const c of s) out += c.toLowerCase();
  return out;
}

const RESERVED_KEYS: ReadonlySet<string> = new Set(RESERVED_NAMES.map(keyOf));

/**
 * 末尾の空白（Rust の `str::trim_end` と同じ Unicode の White_Space）。
 * JavaScript の `trimEnd` は U+FEFF を含み U+0085 を含まないので使わない。
 */
const TRAILING_WHITE_SPACE =
  /[\t\n\v\f\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+$/u;

/**
 * 1 つの名前が Windows のファイル名として使えるか（Rust の `vault::check_name` と同じ規則）。
 * 禁止文字（`<>:"|?*`、`\`、制御文字）、末尾の `.`・空白、UTF-16 で 255 単位を超える長さ、
 * 予約名（最初の `.` より前を、後ろの空白を除いて比べる。`CON.md`・`nul .txt` も使えない）を拒否する。
 */
function isValidName(name: string): boolean {
  if (INVALID_CHARS.test(name) || hasControlChar(name)) return false;
  if (name.endsWith(".") || name.endsWith(" ")) return false;
  if (name.length > MAX_NAME_UTF16) return false; // string.length は UTF-16 の単位数
  const stem = (name.split(".")[0] ?? name).replace(TRAILING_WHITE_SPACE, "");
  return !RESERVED_KEYS.has(keyOf(stem));
}

/**
 * 新しく付ける名前として使えるか（Rust の `vault::check_new_name` と同じ規則。設計書 6.4。O1）。
 * 空白（U+0020）で始まる名前・`~$` で始まる名前は使えない（OneDrive が同期できない・同期しない）。
 * OneDrive・SharePoint で使えない名前（名前全体が `.lock`・`desktop.ini`、`_vti_` を含む、`゛`・`ဧ` で始まる。
 * 大文字・小文字を区別しない）も使えない。
 */
export function isSyncableNewName(name: string): boolean {
  const lowerName = name.toLowerCase();
  return (
    !name.startsWith(" ") &&
    !name.startsWith("~$") &&
    !name.startsWith("\u309B") &&
    !name.startsWith("\u1027") &&
    lowerName !== ".lock" &&
    lowerName !== "desktop.ini" &&
    !lowerName.includes("_vti_")
  );
}

/**
 * パスを正規化した後の最後の要素（空の要素・`.` を除き、`..` を打ち消す。Rust の `check_new_entry_name` と同じ）。
 * 実際に作られる名前を新しい名前の規則で調べるのに使う
 */
export function lastNormalizedName(path: string): string {
  const parts: string[] = [];
  for (const part of path.split(/[\\/]/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts[parts.length - 1] ?? "";
}

/** 添付の元の名前から、先頭の空白・`~$` を取り除く（Rust の `vault::strip_unsyncable_prefix` と同じ） */
export function stripUnsyncablePrefix(name: string): string {
  let rest = name;
  for (;;) {
    let next = rest.replace(/^ +/, "");
    if (next.startsWith("~$")) next = next.slice(2);
    if (next === rest) return rest;
    rest = next;
  }
}

/** 共通のパス検証（設計書 6.2）の簡易版。問題なければ null */
export function checkPath(path: string): PathViolation | null {
  if (path === "" || path.startsWith("/") || /^[a-zA-Z]:/.test(path)) {
    return path === "" ? "vaultRoot" : "outsideVault";
  }
  const segments = path.split("/");
  for (const s of segments) {
    if (s === ".." || s === "." || s === "") {
      return "outsideVault";
    }
  }
  for (const s of segments) {
    if (s.toLowerCase() === ".obsidian") {
      return "obsidianFolder";
    }
  }
  for (const s of segments) {
    if (!isValidName(s)) {
      return "invalidName";
    }
  }
  return null;
}

/**
 * 添付フォルダの設定値（`set_settings` の `attachmentFolder`）を字面で検証して正規化する（C1。Rust の
 * `config::normalize_attachment_folder`・`vault::check_relative` と同じ規則・同じ順）。
 * `\` も区切りとし、空の要素と `.` を除き、`..` を手前の要素と打ち消す。空文字列は Vault の最上位（許す）。
 */
export function normalizeAttachmentFolder(raw: string): { ok: string } | { violation: PathViolation } {
  const unified = raw.replaceAll("\\", "/");
  if (unified.startsWith("/")) return { violation: "outsideVault" };
  const parts: string[] = [];
  const segments = unified.split("/");
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i] ?? "";
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (parts.pop() === undefined) return { violation: "outsideVault" };
      continue;
    }
    if (i === 0 && /^[a-zA-Z]:/.test(s)) return { violation: "outsideVault" };
    if (!isValidName(s)) return { violation: "invalidName" };
    parts.push(s);
  }
  if (parts.some((s) => s.toLowerCase() === ".obsidian")) return { violation: "obsidianFolder" };
  return { ok: parts.join("/") };
}

/** `Settings.lastVault` に使える絶対パスか（Windows の `Path::is_absolute` と同じ：`C:\`・`C:/`・`\\server\share`） */
export function isAbsoluteWindowsPath(path: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(path);
}

/** 走査・監視から除外するもの（設計書 13 章の補足）：`.` で始まるフォルダ・ファイル */
export function isHidden(path: string): boolean {
  return path.split("/").some((s) => s.startsWith("."));
}

/**
 * 残った一時ファイル・バックアップ（`.<名前>.<乱数>.tmp`・`.bak.tmp`・前の版の `.bak`）なら種類と元の名前
 * （Rust の `fs_ops::parse_leftover_name` と同じ規則）。
 * - 種類の判定と、元のノートの名前の推定を分ける。`.bak.tmp` を `.tmp` より先に調べ、新しい形のバックアップと
 *   みなすのは乱数が生成側の形（16 桁の小文字の 16 進数）のときだけ（合わないものは一時ファイル）。
 * - 元の名前は、`.<元の名前>.<乱数>` の `<元の名前>` がノートの名前（`.md` で終わる）のときだけ推定する。
 *   切り詰めた名前（印 `~` で終わる）・別の用途の一時ファイルなど、推定できなければ original は null。
 */
export function leftoverInfo(path: string): { kind: "tmp" | "bak"; original: string | null } | null {
  const name = baseName(path);
  if (!name.startsWith(".")) return null;
  const rest = name.slice(1);
  const lowerRest = rest.toLowerCase();
  const newBak = lowerRest.endsWith(".bak.tmp") && /\.[0-9a-f]{16}$/.test(rest.slice(0, rest.length - 8));
  let kind: "tmp" | "bak";
  let suffix: number;
  if (newBak) {
    kind = "bak";
    suffix = 8;
  } else if (lowerRest.endsWith(".tmp")) {
    kind = "tmp";
    suffix = 4;
  } else if (lowerRest.endsWith(".bak")) {
    kind = "bak";
    suffix = 4;
  } else {
    return null;
  }
  const stem = rest.slice(0, rest.length - suffix);
  if (stem === "") return null;
  const dot = stem.lastIndexOf(".");
  const original = dot > 0 && dot < stem.length - 1 ? stem.slice(0, dot) : "";
  const lowerOriginal = original.toLowerCase();
  const isNote = lowerOriginal.endsWith(".md") && lowerOriginal.length > 3;
  return { kind, original: isNote ? joinPath(parentOf(path), original) : null };
}

// ───── リンク ─────

export interface FoundLink {
  /** 1 始まりの行番号 */
  line: number;
  lineText: string;
  /** 行の中でのリンクの先頭の位置（UTF-16） */
  column: number;
  /** リンク全体の文字列 */
  text: string;
  kind: "wiki" | "markdown";
  /** リンク先（見出し・表示名を除く。Markdown はエンコードされたまま） */
  target: string;
  /** 見出し（Markdown はエンコードされたまま） */
  heading: string | null;
}

const WIKI = /(!?)\[\[([^\]|#]*)(#[^\]|]*)?(\|[^\]]*)?\]\]/g;
const MARKDOWN = /(!?)\[([^\]]*)\]\(([^)\s]+)\)/g;

/**
 * Markdown リンクの宛先を、エンコードされていない最初の `#` でパスと見出しに分ける。
 * デコードはこの後で行う（`%23` は見出しの区切りではなくファイル名の `#`）
 */
export function splitMarkdownTarget(raw: string): { path: string; heading: string | null } {
  const hash = raw.indexOf("#");
  return hash < 0 ? { path: raw, heading: null } : { path: raw.slice(0, hash), heading: raw.slice(hash + 1) };
}

/** `%XX` をデコードする（decodeURIComponent 相当。不正な並びなら元のまま） */
export function decodeComponent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** ノートの中のリンク（外部 URL は除く） */
export function findLinks(text: string): FoundLink[] {
  const out: FoundLink[] = [];
  splitLines(text).forEach((lineText, i) => {
    for (const m of lineText.matchAll(WIKI)) {
      out.push({
        line: i + 1,
        lineText,
        column: m.index,
        text: m[0],
        kind: "wiki",
        target: m[2],
        heading: m[3] === undefined ? null : m[3].slice(1),
      });
    }
    for (const m of lineText.matchAll(MARKDOWN)) {
      const raw = m[3];
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
        continue;
      }
      const { path, heading } = splitMarkdownTarget(raw);
      out.push({ line: i + 1, lineText, column: m.index, text: m[0], kind: "markdown", target: path, heading });
    }
  });
  return out;
}

/**
 * Markdown リンクの相対パス（エンコードされたまま。見出しは分けたもの）を Vault からのパスにする。
 * `/` で区切ってから区切りごとにデコードする。`..` で外に出れば null
 */
export function resolveRelative(sourceDir: string, relative: string): string | null {
  const parts = sourceDir === "" ? [] : sourceDir.split("/");
  for (const raw of relative.split("/")) {
    const s = decodeComponent(raw);
    if (s === "" || s === ".") {
      continue;
    }
    if (s === "..") {
      if (parts.length === 0) {
        return null;
      }
      parts.pop();
    } else {
      parts.push(s);
    }
  }
  return parts.join("/");
}

/** `from` のフォルダから `to` への相対パス（Markdown リンクの書き換え用） */
export function relativePath(fromDir: string, to: string): string {
  const a = fromDir === "" ? [] : fromDir.split("/");
  const b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && lower(a[i]) === lower(b[i])) {
    i++;
  }
  const up = a.slice(i).map(() => "..");
  return [...up, ...b.slice(i)].join("/");
}

/** Markdown リンクに書くパス：区切りごとに、リンクの中で意味を持つ文字（`%`・`#`・空白・括弧など）だけをエンコードする */
export function encodeLinkPath(path: string): string {
  return path
    .split("/")
    .map((seg) => seg.replace(/[%#?\s()<>[\]^`{}|\\]/g, (c) => encodeURIComponent(c)))
    .join("/");
}

// ───── タグ ─────

const TAG = /(?:^|[\s(])#([\p{L}\p{N}_\-/]+)/gu;

/** 本文のタグ（`#` を除く。数字だけのものは除く） */
export function findTags(text: string): string[] {
  const tags = new Set<string>();
  for (const m of text.matchAll(TAG)) {
    const tag = m[1].replace(/\/+$/, "");
    if (tag !== "" && !/^\d+$/.test(tag)) {
      tags.add(tag);
    }
  }
  return [...tags];
}

// ───── 検索 ─────
//
// 規則（B3 も同じ規則で Rust に実装する。docs/contracts/ipc.md 5 章 `search`）：
// 1. 本文と検索語を同じ関数 `normalizeForSearch` で正規化する。
// 2. 文字列を「正規化の単位」に分ける。コードポイント c の前は、次の条件を両方満たすときだけ単位の境界にする
//    （UAX #15 の「境界の前」。ICU の Normalizer2::hasBoundaryBefore と同じ）。
//    - d ＝ NFKD(c) の最初のコードポイントの正準結合クラス（ccc）が 0（基底文字）
//    - d の NFKC_Quick_Check が Maybe でない（前の文字と合成されない。例：結合用の濁点 U+3099 は ccc 8、
//      ハングルの中声・終声 U+1161・U+11A8、オリヤ文字 U+0B3E は ccc 0 だが Maybe）
//    この境界では、前後の文字が NFKC で並べ替え・合成されることは無い。したがって
//    「単位ごとの NFKC をつないだもの」は「文字列全体の NFKC」と必ず一致する。
// 3. 単位ごとに NFKC をかけ、その結果を 1 文字（コードポイント）ずつ小文字にしてつなぐ。
//    結果は「文字列全体の NFKC を 1 文字ずつ小文字にしたもの」と必ず一致する。
//    正規化後の各文字（UTF-16 単位）には、元の単位の原文での範囲を対応させる。
// 4. 一致した範囲を、最初の文字の単位の始まりから最後の文字の単位の終わりまでの原文に戻す
//    （合字 ﬀ の一部だけが一致しても ﬀ 全体）。したがって一致文字列は空にならない。
//
// JavaScript には ccc や NFKC_Quick_Check を引く手段が無いので、下の `cccIsZero` と
// `combinesBackward` は正規化の結果から同じ値を求めている（Rust では unicode-normalization の
// `canonical_combining_class` と quick check で直接引ける）。

export interface NormalizedText {
  normalized: string;
  /** 正規化後の各文字（UTF-16 単位）が来た単位の、原文での始まり */
  starts: number[];
  /** 同じく終わり（含まない） */
  ends: number[];
}

/** 1 文字（コードポイント）ずつ小文字にする（前後の文字によらない） */
export function lowerEach(text: string): string {
  let out = "";
  for (const ch of text) {
    out += ch.toLowerCase();
  }
  return out;
}

/** ccc が 240 の唯一の文字。ccc 1〜239 の文字はこれより前に並べ替えられる */
const YPOGEGRAMMENI = "\u0345";

/** 分解済みの 1 文字 d の ccc が 0 か（正準順序の並べ替えが起きるかで調べる） */
function cccIsZero(d: string): boolean {
  if (d === YPOGEGRAMMENI) {
    return false;
  }
  const probe = `a${YPOGEGRAMMENI}`;
  return (probe + d).normalize("NFD") === probe + d;
}

let combiningBack: Set<string> | null = null;

/**
 * 前の文字と合成されうる文字（NFC/NFKC_Quick_Check が Maybe）の集合。
 * 一次合成文字 X（NFC(X) = X で、正準分解を持つ）の正準分解の最後の文字がそれに当たる。
 * 正準合成を持つ文字は U+0000〜U+1FFFF にしか無い。
 */
function combinesBackward(d: string): boolean {
  if (combiningBack === null) {
    combiningBack = new Set();
    for (let cp = 0; cp < 0x20000; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) {
        continue;
      }
      const x = String.fromCodePoint(cp);
      const nfd = x.normalize("NFD");
      if (nfd !== x && x.normalize("NFC") === x) {
        const parts = [...nfd];
        combiningBack.add(parts[parts.length - 1]);
      }
    }
  }
  return combiningBack.has(d);
}

/** コードポイント c の前が正規化の単位の境界になるか（規則 2） */
export function isBoundaryBefore(c: string): boolean {
  const d = [...c.normalize("NFKD")][0] ?? c;
  return cccIsZero(d) && !combinesBackward(d);
}

/** 文字列を正規化の単位に分ける（原文での範囲） */
export function searchUnits(text: string): Array<{ start: number; end: number }> {
  const units: Array<{ start: number; end: number }> = [];
  let pos = 0;
  let start = 0;
  for (const ch of text) {
    if (pos > 0 && isBoundaryBefore(ch)) {
      units.push({ start, end: pos });
      start = pos;
    }
    pos += ch.length;
  }
  if (pos > 0) {
    units.push({ start, end: pos });
  }
  return units;
}

/** 本文・検索語の共通の正規化（上の規則 1〜3） */
export function normalizeForSearch(text: string): NormalizedText {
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

/** 検索語を正規化して空白で分ける（全角の空白も NFKC で半角になる） */
export function searchTerms(query: string): string[] {
  return normalizeForSearch(query).normalized.split(/\s+/).filter((t) => t !== "");
}

/** 行の中で語が一致した部分の原文の文字列（上の規則 4。空文字列は返さない） */
export function matchedSubstrings(lineText: string, terms: readonly string[]): string[] {
  const { normalized, starts, ends } = normalizeForSearch(lineText);
  const out: string[] = [];
  for (const term of terms) {
    if (term === "") {
      continue;
    }
    let from = 0;
    for (;;) {
      const at = normalized.indexOf(term, from);
      if (at < 0) {
        break;
      }
      const piece = lineText.slice(starts[at], ends[at + term.length - 1]);
      if (piece !== "") {
        out.push(piece);
      }
      from = at + term.length;
    }
  }
  return out;
}
