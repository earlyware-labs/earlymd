// リンク先の文字列の扱い（設計書 6.1 (3)・11.3、IPC 契約 `resolve_link`・`open_external`）。
//
// - 外部 URL の判定：開いてよいのは http・https だけ。それ以外のスキーム（javascript:・file:・mailto: など）は開かない。
//   D2 が文字参照（`&#106;avascript:`）とエスケープを解いた後のリンク先を渡すので、ここではそれを判定する。
//   さらに、`%XX` で隠したスキーム（`java%73cript:`）や、前後の空白・制御文字で隠したものも外部 URL として扱い、
//   ノートのパスとしても解決しない（禁止スキームのリンクがノートの作成に化けないため）。
// - resolve_link に渡す文字列：Wiki リンクは前後の空白を除く（B2 の申し送り、IPC 契約 1.2）。Markdown リンクは
//   URL エンコードのまま渡す（復号は Rust が区切りごとに 1 回だけ行う。ここで復号すると二重に復号してしまう）。
// - 存在表示（linkStatus）用の解決：索引のキャッシュ（ノート名の一覧）だけを見て、Rust の 11.3 の規則を簡易に再現する。
//   Markdown リンクのパスの `%XX` の復号はここで行う（契約 frontend.md 3.5・api.ts の EditorLink.target）。
import type { LinkKind as IpcLinkKind, NoteName, VaultPath } from "../../ipc/generated/contract";
import { vaultPathKey } from "../../ipc/path";
import type { EditorLink, LinkStatus } from "../api";

/** URL のスキーム（小文字）。無ければ null。D2 の urlScheme と同じ規則（`C:/a.md` のドライブ名はスキームにしない）。 */
export function schemeOf(url: string): string | null {
  const colon = url.indexOf(":");
  if (colon < 2) return null;
  const scheme = url.slice(0, colon);
  return /^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme) ? scheme.toLowerCase() : null;
}

/** 空白・制御文字（URL の解析で読み飛ばされうるもの）を取り除いた文字列。スキームの判定にだけ使う。 */
function stripInvisible(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/g, "");
}

/** `%XX` を 1 回だけ復号する（decodeURIComponent 相当。不正な並びなら元のまま）。 */
export function decodePercent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** 外部 URL として開いてよいもの（http・https）か。 */
export function isWebUrl(url: string): boolean {
  const scheme = schemeOf(url.trim());
  return scheme === "http" || scheme === "https";
}

/**
 * Markdown リンクのリンク先が、隠したスキーム（`%XX`・空白・制御文字で隠した `javascript:` など）を持つか。
 * 持つものはノートのパスとして解決しない（開かない）。
 */
export function hasHiddenScheme(target: string): boolean {
  const candidates = [target, decodePercent(target)];
  return candidates.some((t) => schemeOf(stripInvisible(t)) !== null);
}

/** クリックしたリンクの扱いの分類。 */
export type LinkAction =
  /** 既定のブラウザに渡す（open_external） */
  | { readonly type: "external"; readonly url: string }
  /** 開かない（http・https 以外のスキーム） */
  | { readonly type: "forbidden"; readonly url: string }
  /** resolve_link で解決する */
  | { readonly type: "resolve"; readonly target: string; readonly kind: IpcLinkKind };

/** クリックされたリンクをどう扱うか決める。 */
export function classifyLink(link: EditorLink): LinkAction {
  switch (link.kind) {
    case "external": {
      const url = link.target.trim();
      return isWebUrl(url) ? { type: "external", url } : { type: "forbidden", url: link.target };
    }
    case "markdown": {
      if (hasHiddenScheme(link.target)) return { type: "forbidden", url: link.target };
      // 見出しは D2 が最初の `#` で分けたもの。元の形に戻して渡す（Rust がエンコードされていない最初の `#` で分け直す）
      const target = link.heading === null ? link.target : `${link.target}#${link.heading}`;
      return { type: "resolve", target, kind: "markdown" };
    }
    case "wiki":
    case "embed": {
      // 前後の空白を除く（`[[ ノート # 見出し ]]` は `ノート#見出し`。IPC 契約 1.2）
      const path = link.target.trim();
      const target = link.heading === null ? path : `${path}#${link.heading.trim()}`;
      return { type: "resolve", target, kind: "wiki" };
    }
  }
}

// ---- 存在表示（linkStatus）用の簡易の解決 ----

function parentOf(path: VaultPath): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

function endsWithMd(path: string): boolean {
  return /\.md$/i.test(path);
}

/** 区切りごとに `.`・`..` を解いたパス。Vault の外に出るなら null。 */
function normalizeSegments(segments: readonly string[]): string | null {
  const out: string[] = [];
  for (const s of segments) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(s);
  }
  return out.join("/");
}

/**
 * 添付ファイルらしい拡張子（`.pdf`・`.png` など）。ノート名の一覧には添付ファイルが無いので、これらは
 * 存在するかどうかをキャッシュから判断できない（unknown にする）。`v1.2 メモ`・`2026.11.17` は対象にしない。
 */
const ATTACHMENT_LIKE = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;

/** パスの検証（Rust のパス検証の一部）。キャッシュでの判断に使うだけで、最終的な判断は Rust が行う。 */
function looksInvalid(path: string): boolean {
  if (/[<>:"|?*\\]/.test(path)) return true;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(path)) return true;
  return path.split("/").some((s) => s.toLowerCase() === ".obsidian");
}

/** ノート名の一覧から作る、存在の問い合わせ用の表（索引のキャッシュが変わるたびに作り直す）。 */
export class NoteNameLookup {
  readonly #paths = new Set<string>();
  readonly #fileNames = new Set<string>();

  constructor(names: readonly NoteName[]) {
    for (const n of names) {
      this.#paths.add(vaultPathKey(n.path));
      this.#fileNames.add(vaultPathKey(baseName(n.path)));
    }
  }

  hasPath(path: string): boolean {
    return this.#paths.has(vaultPathKey(path));
  }

  hasFileName(name: string): boolean {
    return this.#fileNames.has(vaultPathKey(name));
  }
}

/**
 * リンクの表示分け（L-04）をノート名の一覧だけで決める。Rust の resolve_link（設計書 11.3）と同じ規則で
 * 探し、見つかれば exists、見つからなければ missing。キャッシュで判断できないもの（添付ファイルらしいもの、
 * 解決できないリンク）は unknown。
 */
export function statusFromNames(link: EditorLink, source: VaultPath | null, lookup: NoteNameLookup): LinkStatus {
  if (link.kind === "external") return "unknown";
  const markdown = link.kind === "markdown";
  if (markdown && hasHiddenScheme(link.target)) return "unknown";
  const raw = markdown ? link.target : link.target.trim();
  // 見出しだけのリンク（同じノートの中）
  if (raw === "") return source === null ? "unknown" : "exists";
  let wanted: string | null;
  if (markdown) {
    if (/%(2f|5c)/i.test(raw)) return "unknown";
    const segments = raw.split("/").map(decodePercent);
    if (raw.includes("/")) {
      if (source === null) return "unknown";
      const base = parentOf(source);
      wanted = normalizeSegments([...(base === "" ? [] : base.split("/")), ...segments]);
    } else {
      wanted = segments[0] ?? "";
      if (wanted === "." || wanted === "..") wanted = null;
    }
  } else if (raw.includes("/")) {
    const segments = raw.replace(/^\/+/, "").split("/");
    // Wiki リンクは Vault の最上位から。`..` は Rust のパス検証で拒否される
    wanted = segments.includes("..") ? null : normalizeSegments(segments);
  } else {
    wanted = raw;
  }
  if (wanted === null || wanted === "" || looksInvalid(wanted)) return "unknown";
  const md = endsWithMd(wanted) ? wanted : `${wanted}.md`;
  const found = raw.includes("/") ? lookup.hasPath(md) : lookup.hasFileName(md);
  if (found) return "exists";
  // `.md` 以外のそのままの名前（添付ファイル）はキャッシュに無いので判断しない
  if (!endsWithMd(wanted) && ATTACHMENT_LIKE.test(baseName(wanted))) return "unknown";
  return "missing";
}
