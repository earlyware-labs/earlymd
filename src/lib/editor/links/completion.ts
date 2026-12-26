// `[[` の入力でノート名の候補を出す補完（設計書 9.4、L-03）。
//
// - `[[`（`![[` を含む）の後ろ、`|`・`#`・`]` が出るまでの文字列で、ノート名を部分一致で絞り込む
//   （大文字・小文字を区別しない。`/` を含めば Vault の最上位からのパスでも絞り込む）。
// - 並び順：最近開いたノート → 名前の先頭が一致するもの → 名前の順。
// - 選ぶと `[[ノート名]]` にする（後ろに `]]` が既にあれば付けない）。同じ名前のノートが複数あるときは、
//   区別できるよう Vault の最上位からのパス（拡張子を除く）を入れる（パス付きの Wiki リンクは最上位から探す。11.3）。
// - コードブロック・インラインコードの中では出さない。読み取り専用のノートでも出さない。
// - 日本語 IME：変換中のキー操作（Enter・矢印）は CodeMirror がエディタの操作に使わない（変換の確定に使われる）ので、
//   変換中に候補が選ばれることはない。変換中の文字列でも絞り込みは続け、確定した文字列で絞り込み直す。
//   候補の一覧の開閉も @codemirror/autocomplete が変換の状態を見て行う（変換中に一覧を閉じて入力を乱さない）。
//   さらに念のため、変換中のキー（isComposing・keyCode 229）では補完のキー操作（選ぶ・移動・閉じる）を働かせない
//   （ブラウザによっては変換の確定の Enter が key "Enter" で届くため）。
import {
  autocompletion,
  completionKeymap,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { Prec, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, type Command } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { NoteName, VaultPath } from "../../ipc/generated/contract";
import { vaultPathKey } from "../../ipc/path";
import { documentMeta } from "../setup";

/** 出す候補の最大数。 */
export const MAX_OPTIONS = 50;

export interface WikiCompletionDeps {
  /** ノート名の一覧（まだ無ければ null。候補を出さない）。 */
  readonly names: () => readonly NoteName[] | null;
  /** 最近開いた順の順位（0 が最新。覚えていなければ null）。 */
  readonly recentRank: (path: VaultPath) => number | null;
}

/** 補完を出さない構文（コードの中）。 */
const CODE_NODES = new Set(["InlineCode", "FencedCode", "CodeBlock", "CodeText", "CodeInfo"]);

function stripMd(path: string): string {
  return path.replace(/\.md$/i, "");
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/** 1 つの候補の並べ替えの鍵。 */
interface Scored {
  readonly note: NoteName;
  readonly recent: number;
  readonly prefix: boolean;
  readonly key: string;
}

/**
 * 絞り込みと並べ替え（補完の候補の中身。テストで確かめる）。
 * query は `[[` の後ろの文字列（前の空白は無視する）。
 */
export function rankNoteNames(
  names: readonly NoteName[],
  query: string,
  recentRank: (path: VaultPath) => number | null,
  limit = MAX_OPTIONS,
): NoteName[] {
  const q = vaultPathKey(query.trim());
  const byPath = q.includes("/");
  const scored: Scored[] = [];
  for (const note of names) {
    const nameKey = vaultPathKey(note.name);
    const hay = byPath ? vaultPathKey(stripMd(note.path)) : nameKey;
    if (q !== "" && !hay.includes(q)) continue;
    scored.push({
      note,
      recent: recentRank(note.path) ?? Number.POSITIVE_INFINITY,
      prefix: q !== "" && hay.startsWith(q),
      key: nameKey,
    });
  }
  scored.sort((a, b) => {
    if (a.recent !== b.recent) return a.recent - b.recent;
    if (a.prefix !== b.prefix) return a.prefix ? -1 : 1;
    if (a.key !== b.key) return a.key < b.key ? -1 : 1;
    const pa = vaultPathKey(a.note.path);
    const pb = vaultPathKey(b.note.path);
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
  return scored.slice(0, limit).map((s) => s.note);
}

/** 同じ名前のノートが複数ある名前（キー）。 */
function duplicatedNames(names: readonly NoteName[]): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const n of names) {
    const k = vaultPathKey(n.name);
    if (seen.has(k)) dup.add(k);
    else seen.add(k);
  }
  return dup;
}

// ---- 挿入するリンク ----

/**
 * Wiki リンクの中にそのまま書けない文字。`#` は見出し、`|` は表示名の区切り、`[`・`]` はリンクの境界になる。
 * Wiki リンクは `%XX` を復号しないので、エンコードしても表せない。
 */
const WIKI_UNSAFE = /[#|[\]]/;

/** Wiki リンクの中にそのまま書けるか（前後の空白は解決のときに除かれるので、区切りごとの前後の空白も不可）。 */
export function wikiSafe(target: string): boolean {
  if (WIKI_UNSAFE.test(target)) return false;
  return target.split("/").every((seg) => seg === seg.trim());
}

/**
 * Markdown のリンク先の区切りの中で意味を持つ文字（`%`・`#`・空白・括弧・`<>`・`[]`・`\`・`|`・`` ` ``・`&`・制御文字）
 * だけを `%XX` にする（IPC 契約 `resolve_link` の書き換えの規則と同じ考え方。日本語などはそのまま）。
 * `&` は文字参照、`\` はエスケープとして解かれないようにエンコードする。
 */
export function encodeLinkSegment(segment: string): string {
  // eslint-disable-next-line no-control-regex
  return segment.replace(/[%# ()<>[\]\\|`&\u0000-\u001f\u007f]/g, (c) =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"),
  );
}

/**
 * Markdown のリンクの表示の文字のうち、記法になる文字をエスケープする（Rust の relink.rs の escape_link_text と同じ）。
 * `|` は表の中で列の区切りにならないよう `\|` にする（表の外でも `|` と表示される。TB1、設計書 9.3.1 の 5）。
 */
export function escapeLinkText(text: string): string {
  return text.replace(/[\\[\]*_`<>&|]/g, (c) => `\\${c}`);
}

/** from（フォルダ）から to（パス）への相対パス。 */
function relativePath(fromFolder: string, to: string): string {
  const a = fromFolder === "" ? [] : fromFolder.split("/");
  const b = to.split("/");
  let i = 0;
  while (i < a.length && i < b.length - 1 && vaultPathKey(a[i] ?? "") === vaultPathKey(b[i] ?? "")) i++;
  return [...a.slice(i).map(() => ".."), ...b.slice(i)].join("/");
}

/** 補完で挿入するリンク。 */
export type LinkInsertion =
  /** `[[target]]` */
  | { readonly kind: "wiki"; readonly target: string }
  /** `[text](dest)`（Wiki で表せない名前） */
  | { readonly kind: "markdown"; readonly text: string; readonly dest: string };

/**
 * 選んだノートを一意に指すリンクを決める。
 * - 同じ名前のノートが無ければ `[[名前]]`（Vault 全体からファイル名で探す）
 * - 同じ名前のノートがあれば、Vault の最上位からのパス（拡張子を除く）。最上位のノートも `/名前` と `/` を付け、
 *   ファイル名の検索にならないようにする（11.3 の 3・4。先頭の `/` は最上位からのパスとして解く）
 * - 入れる文字列が Wiki で表せなければ、リンク元のフォルダからの相対パスを区切りごとにエンコードした Markdown リンク
 *   （同じフォルダでも `./` を付け、ファイル名の検索にしない）。リンク元が分からなければ挿入しない（null）。
 */
export function linkInsertion(note: NoteName, duplicated: boolean, source: VaultPath | null): LinkInsertion | null {
  const target = !duplicated ? note.name : note.path.includes("/") ? stripMd(note.path) : `/${stripMd(note.path)}`;
  if (wikiSafe(target)) return { kind: "wiki", target };
  if (source === null) return null;
  const rel = relativePath(folderOf(source), note.path);
  const dest = rel.split("/").map(encodeLinkSegment).join("/");
  return { kind: "markdown", text: escapeLinkText(note.name), dest: rel.includes("/") ? dest : `./${dest}` };
}

/** 状態に結び付いたリンク元のノートのパス（無ければ null）。 */
function sourcePathOf(state: EditorState): VaultPath | null {
  const path = state.field(documentMeta, false)?.path;
  return path === undefined || path === "" ? null : path;
}

/** `[[` の補完の候補を作る関数（CodeMirror の CompletionSource）。 */
export function wikiLinkCompletionSource(deps: WikiCompletionDeps) {
  return (context: CompletionContext): CompletionResult | null => {
    if (context.state.readOnly) return null;
    const before = context.matchBefore(/\[\[[^[\]|#\n]*$/);
    if (before === null) return null;
    for (let n: SyntaxNode | null = syntaxTree(context.state).resolveInner(context.pos, -1); n; n = n.parent) {
      if (CODE_NODES.has(n.name)) return null;
    }
    const names = deps.names();
    if (names === null) return null;
    const query = before.text.slice(2);
    const from = before.from + 2;
    const dup = duplicatedNames(names);
    const options: Completion[] = [];
    for (const note of rankNoteNames(names, query, deps.recentRank)) {
      const duplicated = dup.has(vaultPathKey(note.name));
      // 表示の時点で挿入できないもの（リンク元が分からず Wiki で表せない名前）は出さない
      if (linkInsertion(note, duplicated, sourcePathOf(context.state)) === null) continue;
      const folder = folderOf(note.path);
      options.push({
        label: note.name,
        detail: folder === "" ? undefined : folder,
        type: "text",
        apply: (view, _completion, applyFrom, applyTo) => {
          // 一覧の表示中にリンク元が移動（setDocumentPath）していることがあるので、確定の時点のパスで
          // 挿入するリンク（相対パス）を求め直す
          const insertion = linkInsertion(note, duplicated, sourcePathOf(view.state));
          if (insertion === null) return;
          const hasClosing = view.state.sliceDoc(applyTo, applyTo + 2) === "]]";
          let changeFrom = applyFrom;
          let changeTo = applyTo;
          let text: string;
          if (insertion.kind === "wiki") {
            text = insertion.target + (hasClosing ? "" : "]]");
          } else {
            // `[[` と、後ろの `]]` があればそれも含めて Markdown リンクに置き換える
            changeFrom = applyFrom - 2;
            if (hasClosing) changeTo = applyTo + 2;
            text = `[${insertion.text}](${insertion.dest})`;
          }
          view.dispatch({
            changes: { from: changeFrom, to: changeTo, insert: text },
            selection: { anchor: changeFrom + text.length },
            userEvent: "input.complete",
            scrollIntoView: true,
          });
        },
      });
    }
    // 並べ替えはこちらで済ませているので、CodeMirror の絞り込み・並べ替えは使わない
    return { from, to: context.pos, options, filter: false };
  };
}

/** 直前のキーが IME の変換中に押されたか（エディタごと）。キー操作の前に observer で記録する。 */
const composingKey = new WeakMap<EditorView, boolean>();

const composingKeyObserver = EditorView.domEventObservers({
  keydown(event, view) {
    composingKey.set(view, event.isComposing || event.keyCode === 229);
  },
});

/** 変換中のキーでは働かないようにした補完のキー操作。 */
function guarded(run: Command): Command {
  return (view) => (composingKey.get(view) === true ? false : run(view));
}

const imeSafeCompletionKeymap = completionKeymap.map((b) => ({ ...b, run: b.run && guarded(b.run) }));

/** `[[` の補完の拡張（EditorHooks.extensions に入れる）。Markdown の HTML タグの補完などは出さない。 */
export function wikiLinkCompletion(deps: WikiCompletionDeps): Extension {
  return [
    autocompletion({
      override: [wikiLinkCompletionSource(deps)],
      activateOnTyping: true,
      icons: false,
      defaultKeymap: false,
    }),
    composingKeyObserver,
    Prec.highest(keymap.of(imeSafeCompletionKeymap)),
  ];
}
