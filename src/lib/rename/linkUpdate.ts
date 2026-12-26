/**
 * リンクの一括書き換えの画面側（E9。設計書 11.4 の手順 4・5、F-07、契約 docs/contracts/ipc.md 3.5・update_links、
 * docs/contracts/frontend.md 3.7 の 6）。
 *
 * - 開いているノートは Rust がファイルを書き換えず、書き換え内容を `openNoteEdits` で返す。ここでそれを
 *   エディタの編集操作（applyEdits）として当てはめる。保存は通常の自動保存に任せる。
 *   - `LinkEdit` は行ごとに 1 件で、`original` は行全体・`replacement` は書き換えた後の行全体（契約 1.4）。
 *   - **位置のたどり方**：IPC に openNotes を渡した時点の本文を OpenNoteTracker が控え、その後のエディタの変更
 *     （change 通知の ChangeSet）を合成して持つ。`at.line` の行を、控えの本文での位置から今の文書の位置へ写す。
 *     次のどれかなら当てはめずに飛ばし、一覧に出す（同じ内容の別の行を代わりに使うことはしない）。
 *     - 控えの本文のその行が `original` と違う
 *     - その後の変更がその行に触れた（書き換え・削除・行の前後への入力を含む）
 *     - 写した先が今の文書の 1 行全体で、`original` とまったく同じでない
 *     - 当てはめる直前の今の文書を製品の構文解析（markdownSupport）にかけ、書き換える部分がリンクのノードで
 *       なくなっている（リストの中のフェンスやフロントマターが足されて、コード・メタデータになった など）。
 *       当てはめるのはリンクのノードの部分だけ（行のほかの部分は変えない）
 *     - その後に読み込み直された（origin "reload" の変更。差分がリンクの行の外だけでも、別の文書への差し替えとみなす）
 *   - 1 つのノートの編集は 1 回の applyEdits（1 つの transaction。元に戻す 1 回で戻る）にまとめ、`expect`
 *     を付ける。今の本文の該当行だけを置き換えるので、未保存の内容は失われない。
 * - `notUpdated`（Rust が書き換えなかったノート）と、当てはめられなかった開いているノートを、ノートごとに
 *   （パスの比較の規則で）まとめて一覧にする。1 つのノートに複数の理由がありうる。
 *   「もう一度試す」は update_links を呼ぶ（notes・openNotes は今の＝移動後のパス）。
 * - `preview_rename` の件数と、ここで数える書き換えたノートの数は別のもの（契約 update_links）。混ぜて示さない。
 */
import { ensureSyntaxTree } from "@codemirror/language";
import { ChangeSet, EditorState, Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import type {
  LinkEdit,
  LinkUpdateConflictCopy,
  LinkUpdateReport,
  LinkUpdateSkipReason,
  OpenNote,
  OpenNoteEdits,
  VaultPath,
} from "../ipc/generated/contract";
import type { ApplyEditsResult, EditorController, TextEdit, Unsubscribe } from "../editor/api";
import { markdownSupport } from "../editor/setup";
import { ipc } from "../ipc/ipc";
import { sameVaultPath, vaultPathKey } from "../ipc/path";
import type { RelocateContext } from "../stores/relocate";
import type { DocId } from "../stores/tabs.svelte";
import { collectOpenNotes } from "./retarget";

/** 元に戻すの履歴に付ける操作名。 */
export const LINK_UPDATE_USER_EVENT = "input.api.linkUpdate";

/** 開いているノートに当てはめられなかった理由。 */
export type OpenEditFailure =
  /** タブが閉じられた・読み込み中で、エディタにノートが無い（または openNotes を渡した時点で無かった）。 */
  | "not-open"
  | "read-only"
  /** 日本語入力の変換中。 */
  | "composing"
  /** リンクのある行が、openNotes を渡した後に編集・削除された（たどれない場合を含む）。 */
  | "line-changed"
  /** 今の文書の構文解析で、書き換える部分がリンクとして確かめられない（コード・フロントマターの中になった等）。 */
  | "not-link"
  /** openNotes を渡した後に読み込み直された（外部の変更の読み込み）。 */
  | "reloaded"
  | "mismatch"
  | "invalid-range";

/** 書き換えなかった理由 1 つ。 */
export interface ProblemReason {
  /** Rust が書き換えなかった（notUpdated）か、開いているノートに当てはめられなかったか。 */
  readonly source: "rust" | "editor";
  /** 理由の説明（画面に出す文言）。 */
  readonly message: string;
}

/** 一覧に出す 1 件（ノートごと。理由は 1 つ以上）。 */
export interface LinkUpdateProblem {
  readonly path: VaultPath;
  readonly reasons: readonly ProblemReason[];
}

/** 書き換えの結果（rename_entry・update_links 1 回分）。 */
export interface LinkUpdateOutcome {
  /** Rust が書き換えて保存した（開いていない）ノート。 */
  readonly rewritten: readonly VaultPath[];
  /** エディタの編集として書き換えた開いているノート（一部だけのものを含む。保存は自動保存）。 */
  readonly edited: readonly VaultPath[];
  /** 書き換えなかった・一部を書き換えられなかったノート（ノートごとに 1 件）。 */
  readonly problems: readonly LinkUpdateProblem[];
  /**
   * 書き換えて保存したノートのうち、置き換えの直前に外部で書き換えられていたため、外部の内容を競合コピーに残したもの
   * （LinkUpdateReport.conflictCopies。F1 で追加。無い応答は空として扱う）。
   */
  readonly conflictCopies: readonly LinkUpdateConflictCopy[];
}

/** 競合コピー 1 件の説明（結果の一覧・通知に出す）。 */
export function conflictCopyLabel(c: LinkUpdateConflictCopy): string {
  return `${c.path}：保存する直前に外部で書き換えられていたため、外部の内容を「${c.copy}」に残しました`;
}

/** notUpdated の理由の説明。 */
export function skipReasonLabel(reason: LinkUpdateSkipReason): string {
  switch (reason.kind) {
    case "fingerprintMismatch":
      return "索引を作った後に変更されていたため、書き換えませんでした";
    case "notFound":
      return "ノートが見つかりませんでした";
    case "inUse":
      return "ほかのアプリが使用中でした";
    case "failed":
      return `書き換えに失敗しました（${reason.message}）`;
  }
}

/** 開いているノートに当てはめられなかった理由の説明。skipped・total は飛ばした行の数と、そのノートの編集の数。 */
export function openEditFailureLabel(failure: OpenEditFailure, skipped = 0, total = 0): string {
  const lines = skipped >= total ? "リンクのある行" : `リンクのある行のうち ${skipped} 行`;
  switch (failure) {
    case "not-open":
      return "タブが閉じられた・読み込み中のため、書き換えませんでした";
    case "read-only":
      return "読み取り専用で開いているため、書き換えませんでした";
    case "composing":
      return "日本語入力の変換中だったため、書き換えませんでした";
    case "line-changed":
      return `${lines}が書き換えの準備中に編集・削除されていたため、その行は書き換えませんでした`;
    case "not-link":
      return `${lines}が、今はリンクとして解析されない（コードやフロントマターの中になった など）ため、その行は書き換えませんでした`;
    case "reloaded":
      return "書き換えの準備中にノートが読み込み直されたため、書き換えませんでした";
    case "mismatch":
    case "invalid-range":
      return "本文が変わっていたため、書き換えませんでした";
  }
}

/** パスとは別に集めた理由を、ノートごとにまとめる（パスの比較の規則：vaultPathKey。並びは最初に出た順）。 */
export function groupProblems(
  items: readonly { readonly path: VaultPath; readonly reasons: readonly ProblemReason[] }[],
): LinkUpdateProblem[] {
  const byKey = new Map<string, { path: VaultPath; reasons: ProblemReason[] }>();
  for (const item of items) {
    const key = vaultPathKey(item.path);
    const entry = byKey.get(key);
    if (entry === undefined) byKey.set(key, { path: item.path, reasons: [...item.reasons] });
    else entry.reasons.push(...item.reasons);
  }
  return [...byKey.values()];
}

/** リンクとして書き換えてよい構文木のノード（製品の構文解析。D1 の markdownSupport の名前）。 */
const LINK_NODES = new Set(["WikiLink", "WikiEmbed", "Link", "Image", "Autolink", "LinkReference"]);

/** 構文解析を待つ上限（ミリ秒）。終わらなければ確かめられないとして飛ばす。 */
const PARSE_TIMEOUT_MS = 500;

/**
 * この長さ（文字数）以上のノートは、openNotes を控えた時点の本文を、IPC の応答を待つ間に少しずつ解析しておく
 * （F1。Q4 の 4 章の 4：3 MB のノートでは、当てはめる直前に本文全体を解析すると約 0.5〜1 秒画面が止まった）。
 * これより短いノートは、当てはめる直前に解析しても数十ミリ秒で終わる。
 */
export const PREPARSE_MIN_LENGTH = 100_000;
/** 待つ間の解析 1 回の時間（ミリ秒）。画面の操作を妨げないよう短く区切る。 */
const PREPARSE_SLICE_MS = 8;

/** 製品の構文解析（markdownSupport：CommonMark・GFM・Wiki リンク・フロントマター）を付けた、エディタとは別の状態。 */
function parseState(text: string): EditorState {
  return EditorState.create({ doc: text, extensions: [markdownSupport()] });
}

/**
 * 今の文書を製品の構文解析にかけた結果。終わらなければ null。エディタの状態には触れず、本文から別に作る。
 * prepared（控えた時点の本文を解析しかけた状態）と、その後の変更 changes があれば、それに変更を当てはめて
 * 解析し直す（変わっていない部分は前の解析を使う）。
 */
function parseNow(
  text: string,
  prepared?: { readonly state: EditorState; readonly changes: ChangeSet },
): { readonly state: EditorState; readonly tree: Tree } | null {
  let state: EditorState | null = null;
  if (prepared !== undefined) {
    const next = prepared.changes.empty ? prepared.state : prepared.state.update({ changes: prepared.changes }).state;
    // 念のため、今の本文と同じになったことを確かめる（違えば本文から解析し直す）
    if (next.doc.length === text.length && next.doc.toString() === text) state = next;
  }
  state ??= parseState(text);
  const tree = ensureSyntaxTree(state, state.doc.length, PARSE_TIMEOUT_MS);
  return tree === null ? null : { state, tree };
}

/** 行の中のリンクのノード（いちばん外側のもの）の範囲。並びは位置の順。 */
function linkNodesIn(tree: Tree, from: number, to: number): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  tree.iterate({
    from,
    to,
    enter: (node) => {
      if (!LINK_NODES.has(node.name)) return undefined;
      if (node.from >= from && node.to <= to) out.push({ from: node.from, to: node.to });
      return false; // 内側（Link の中の Image など）は見ない
    },
  });
  return out;
}

/**
 * 行全体の書き換え（original → replacement）を、今の文書でリンクのノードの部分だけを置き換える編集にする。
 * リンク以外の部分（ノードの間の文字列）が replacement にも順に同じまま残る分け方が無ければ null
 * （リンクでない部分が変わる＝今はコード・フロントマターの中などでリンクではない）。
 */
function linkSegmentEdits(
  doc: string,
  tree: Tree,
  lineFrom: number,
  lineTo: number,
  replacement: string,
): TextEdit[] | null {
  const nodes = linkNodesIn(tree, lineFrom, lineTo);
  if (nodes.length === 0) return null;
  const gaps: string[] = [];
  let pos = lineFrom;
  for (const n of nodes) {
    gaps.push(doc.slice(pos, n.from));
    pos = n.to;
  }
  gaps.push(doc.slice(pos, lineTo));
  const first = gaps[0];
  const last = gaps[gaps.length - 1];
  if (!replacement.startsWith(first) || replacement.length < first.length + last.length || !replacement.endsWith(last)) {
    return null;
  }
  const end = replacement.length - last.length;
  const pieces: string[] = [];
  let cursor = first.length;
  for (let i = 1; i < gaps.length - 1; i++) {
    const at = replacement.indexOf(gaps[i], cursor);
    if (at === -1 || at + gaps[i].length > end) return null;
    pieces.push(replacement.slice(cursor, at));
    cursor = at + gaps[i].length;
  }
  pieces.push(replacement.slice(cursor, end));
  const edits: TextEdit[] = [];
  nodes.forEach((n, i) => {
    const old = doc.slice(n.from, n.to);
    if (pieces[i] !== old) edits.push({ from: n.from, to: n.to, insert: pieces[i], expect: old });
  });
  return edits;
}

interface Snapshot {
  /** openNotes を渡した時点の本文。 */
  readonly text: string;
  /** その後の変更を合成したもの（null なら合成できなかった＝たどれない）。 */
  changes: ChangeSet | null;
  /** その後に読み込み直された（origin "reload" の変更があった）。 */
  reloaded: boolean;
  /** 長いノートだけ：控えた本文を、待つ間に少しずつ解析している状態（PREPARSE_MIN_LENGTH）。 */
  readonly prepared: EditorState | null;
  /** prepared の解析が文末まで届いた。 */
  preparsed: boolean;
}

/**
 * openNotes を渡した時点の開いているノートの本文を控え、その後のエディタの変更を追う。
 * collect を rename_entry・update_links に渡す openNotes を集めるときに同期で呼び、結果を当てはめ終えたら dispose する。
 */
export class OpenNoteTracker {
  readonly #editor: EditorController;
  readonly #docs = new Map<DocId, Snapshot>();
  #unsubscribe: Unsubscribe | null;
  /** 待つ間の解析の次の 1 回（無ければ null） */
  #preparseTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(editor: EditorController) {
    this.#editor = editor;
    this.#unsubscribe = editor.subscribe((e) => {
      if (e.type !== "change") return;
      const snap = this.#docs.get(e.docId);
      if (snap === undefined || snap.changes === null) return;
      // 読み込み直しは、差分が小さくても（リンクの行の外だけでも）別の文書への差し替えとして扱い、追跡をやめる
      if (e.origin === "reload") {
        snap.reloaded = true;
        snap.changes = null;
        return;
      }
      try {
        snap.changes = snap.changes.compose(e.changes);
      } catch {
        snap.changes = null;
      }
    });
  }

  /** タブで開いているすべてのノートを集め（collectOpenNotes と同じもの）、それぞれの今の本文を控える。 */
  collect(ctx: RelocateContext): OpenNote[] {
    const notes = collectOpenNotes(ctx);
    this.#stopPreparse();
    this.#docs.clear();
    for (const t of ctx.tabs.tabs) {
      const text = this.#editor.getText(t.docId);
      if (text === null) continue;
      const prepared = text.length >= PREPARSE_MIN_LENGTH ? parseState(text) : null;
      this.#docs.set(t.docId, { text, changes: ChangeSet.empty(text.length), reloaded: false, prepared, preparsed: false });
    }
    this.#schedulePreparse();
    return notes;
  }

  /**
   * 長いノートの控えた本文を、短い時間ずつ解析する（IPC の応答を待つ間。解析の進みは状態の中に残る）。
   * 終わったもの・追跡をやめたものは飛ばし、すべて終われば止まる。
   */
  #schedulePreparse(): void {
    const pending = [...this.#docs.values()].find((s) => s.prepared !== null && !s.preparsed && s.changes !== null);
    const state = pending?.prepared;
    if (pending === undefined || state == null) return;
    this.#preparseTimer = setTimeout(() => {
      this.#preparseTimer = null;
      if (ensureSyntaxTree(state, state.doc.length, PREPARSE_SLICE_MS) !== null) pending.preparsed = true;
      this.#schedulePreparse();
    }, 0);
  }

  #stopPreparse(): void {
    if (this.#preparseTimer !== null) clearTimeout(this.#preparseTimer);
    this.#preparseTimer = null;
  }

  /**
   * そのノートの LinkEdit を今の文書の編集にする。たどれた行だけを edits に入れ、残りは理由とともに skipped に入れる。
   * 控えが無ければ null（openNotes を渡した時点で開いていなかった・読み込み中だった）。
   */
  plan(
    docId: DocId,
    edits: readonly LinkEdit[],
  ): { readonly edits: TextEdit[]; readonly skipped: { edit: LinkEdit; failure: OpenEditFailure }[] } | null {
    const snap = this.#docs.get(docId);
    const current = this.#editor.getText(docId);
    if (snap === undefined || current === null) return null;
    const planned: TextEdit[] = [];
    const skipped: { edit: LinkEdit; failure: OpenEditFailure }[] = [];
    if (snap.reloaded) {
      for (const edit of edits) skipped.push({ edit, failure: "reloaded" });
      return { edits: planned, skipped };
    }
    const before = Text.of(snap.text.split("\n"));
    const now = Text.of(current.split("\n"));
    let parsed: ReturnType<typeof parseNow> | undefined;
    const used = new Set<number>();
    for (const edit of edits) {
      const changes = snap.changes;
      const n = edit.at.line;
      if (changes === null || !Number.isInteger(n) || n < 1 || n > before.lines || used.has(n)) {
        skipped.push({ edit, failure: "line-changed" });
        continue;
      }
      const line = before.line(n);
      // 控えの本文のその行が original と違う・その後の変更がその行に触れた → たどらない
      if (line.text !== edit.original || changes.touchesRange(line.from, line.to) !== false) {
        skipped.push({ edit, failure: "line-changed" });
        continue;
      }
      const from = changes.mapPos(line.from, 1);
      const to = changes.mapPos(line.to, -1);
      const target = from <= now.length ? now.lineAt(from) : null;
      if (target === null || target.from !== from || target.to !== to || target.text !== edit.original) {
        skipped.push({ edit, failure: "line-changed" });
        continue;
      }
      // 当てはめる直前に、今の文書の構文解析で、書き換える部分が今もリンクであることを確かめる
      // （その後にリストの中のフェンスやフロントマターが足されて、コード・メタデータになっていないか）
      if (parsed === undefined) {
        parsed = parseNow(current, snap.prepared === null ? undefined : { state: snap.prepared, changes });
      }
      const segments = parsed === null ? null : linkSegmentEdits(current, parsed.tree, from, to, edit.replacement);
      if (segments === null) {
        skipped.push({ edit, failure: "not-link" });
        continue;
      }
      used.add(n);
      planned.push(...segments);
    }
    planned.sort((a, b) => a.from - b.from);
    return { edits: planned, skipped };
  }

  dispose(): void {
    this.#stopPreparse();
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#docs.clear();
  }
}

/** 今のパスで開いているタブ（読み込み済みならストアのパス、読み込み中ならタブのパスで比べる）。 */
function findOpenDoc(ctx: RelocateContext, path: VaultPath): DocId | null {
  for (const t of ctx.tabs.tabs) {
    const current = ctx.documents.get(t.docId)?.path ?? t.path;
    if (sameVaultPath(current, path)) return t.docId;
  }
  return null;
}

function failureOf(result: ApplyEditsResult): OpenEditFailure | null {
  return result.ok ? null : result.reason;
}

/**
 * openNoteEdits を開いているノートのエディタに当てはめる（ノートごとに 1 回の applyEdits）。
 * tracker は openNotes を集めたもの。当てはめたノートと、当てはめられなかったノート（一部を含む）を返す。
 */
export function applyOpenNoteEdits(
  ctx: RelocateContext,
  entries: readonly OpenNoteEdits[],
  tracker: OpenNoteTracker,
): { readonly edited: VaultPath[]; readonly problems: LinkUpdateProblem[] } {
  const edited: VaultPath[] = [];
  const problems: LinkUpdateProblem[] = [];
  const reason = (failure: OpenEditFailure, skipped = 0, total = 0): ProblemReason => ({
    source: "editor",
    message: openEditFailureLabel(failure, skipped, total),
  });
  for (const entry of entries) {
    if (entry.edits.length === 0) continue;
    const docId = findOpenDoc(ctx, entry.path);
    const plan = docId === null ? null : tracker.plan(docId, entry.edits);
    if (docId === null || plan === null) {
      problems.push({ path: entry.path, reasons: [reason("not-open")] });
      continue;
    }
    if (ctx.editor.isComposing(docId)) {
      problems.push({ path: entry.path, reasons: [reason("composing")] });
      continue;
    }
    const reasons: ProblemReason[] = [];
    if (plan.edits.length > 0) {
      const failure = failureOf(ctx.editor.applyEdits(docId, plan.edits, { userEvent: LINK_UPDATE_USER_EVENT }));
      if (failure !== null) {
        problems.push({ path: entry.path, reasons: [reason(failure)] });
        continue;
      }
      edited.push(entry.path);
    }
    for (const failure of ["reloaded", "line-changed", "not-link"] as const) {
      const count = plan.skipped.filter((s) => s.failure === failure).length;
      if (count > 0) reasons.push(reason(failure, count, entry.edits.length));
    }
    if (reasons.length > 0) problems.push({ path: entry.path, reasons });
  }
  return { edited, problems };
}

/** LinkUpdateReport を受け取り、開いているノートに当てはめて結果をまとめる（問題はノートごと）。 */
export function applyLinkUpdateReport(
  ctx: RelocateContext,
  report: LinkUpdateReport,
  tracker: OpenNoteTracker,
): LinkUpdateOutcome {
  const applied = applyOpenNoteEdits(ctx, report.openNoteEdits, tracker);
  return {
    rewritten: report.rewritten,
    edited: applied.edited,
    conflictCopies: report.conflictCopies ?? [],
    problems: groupProblems([
      ...report.notUpdated.map((i) => ({
        path: i.path,
        reasons: [{ source: "rust" as const, message: skipReasonLabel(i.reason) }],
      })),
      ...applied.problems,
    ]),
  };
}

export type RetryLinkUpdateResult =
  | { readonly ok: true; readonly outcome: LinkUpdateOutcome }
  /** 待つ間に Vault が切り替わった（結果は当てはめていない）。 */
  | { readonly ok: false; readonly reason: "vault-changed" }
  | { readonly ok: false; readonly reason: "failed"; readonly error: unknown };

/**
 * 「もう一度試す」（11.4 の 5）。update_links を、notes（前回の一覧から選んだノート）と、
 * タブで開いているすべてのノート（今の＝移動後のパスと未保存の本文。契約 update_links 1.4）で呼び、
 * 返った openNoteEdits を当てはめる。from は移動前、to は移動後のパス。
 */
export async function retryLinkUpdate(
  ctx: RelocateContext,
  request: { readonly from: VaultPath; readonly to: VaultPath; readonly notes: readonly VaultPath[] },
  updateLinks: typeof ipc.updateLinks = ipc.updateLinks,
): Promise<RetryLinkUpdateResult> {
  const gen = ctx.tabs.vaultGeneration;
  // 同じノートを 2 度渡さない
  const seen = new Set<string>();
  const notes = request.notes.filter((p) => {
    const key = vaultPathKey(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const tracker = new OpenNoteTracker(ctx.editor);
  try {
    let report: LinkUpdateReport;
    try {
      report = await updateLinks({ from: request.from, to: request.to, notes, openNotes: tracker.collect(ctx) });
    } catch (error) {
      if (ctx.tabs.vaultGeneration !== gen) return { ok: false, reason: "vault-changed" };
      return { ok: false, reason: "failed", error };
    }
    if (ctx.tabs.vaultGeneration !== gen) return { ok: false, reason: "vault-changed" };
    return { ok: true, outcome: applyLinkUpdateReport(ctx, report, tracker) };
  } finally {
    tracker.dispose();
  }
}
