/**
 * エディタ操作の API の本物（契約 docs/contracts/frontend.md 3 章）。CodeMirror 6 で作る。
 *
 * 1 つの EditorView で、開いているノートごとの EditorState（本文・選択範囲・元に戻すの履歴）を
 * 切り替えて表示する。前面のノートの状態は EditorView が持ち、裏のノートの状態はここで持つ。
 * 裏のノートへの編集（applyEdits など）は EditorState の上で当てはめる。
 *
 * mount の前でも、画面を持たずにすべての操作が使える（前面のノートも EditorState の上で扱う）。
 *
 * 起動時に E1 が `setEditor(createCodeMirrorController(hooks))` を呼ぶ（3.4）。
 */
import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { Annotation, EditorState, StateField, Transaction } from "@codemirror/state";
import type { Extension, Text, TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type {
  ApplyEditsOptions,
  ApplyEditsResult,
  ChangeOrigin,
  CursorInfo,
  DocId,
  EditorController,
  EditorEvent,
  EditorHooks,
  EditorListener,
  OpenDocumentInit,
  OutlineItem,
  ReloadInit,
  RevealTarget,
  TextEdit,
  Unsubscribe,
} from "./api";
import type { VaultPath } from "../ipc/generated/contract";
import { editorDecorations } from "./decorations";
import { noopEditorHooks } from "./hooks";
import { notify } from "../shell/notifications.svelte";
import type { NotificationLevel } from "../shell/notifications.svelte";
import { imeComposing, refreshDecorations, setComposing, setSourceMode } from "./livepreview";
import { changedTopLevelRegion } from "./livepreview/treeDiff";
import { UntouchedShift } from "./untouchedShift";
import {
  createEditorState,
  documentMeta,
  historyCompartment,
  historyExtension,
  readOnlyCompartment,
  readOnlyExtension,
  setDocumentMeta,
} from "./setup";

/** 変更の出どころ（EditorEvent の origin）。付いていない変更は利用者の入力（user）。 */
const changeOrigin = Annotation.define<ChangeOrigin>();

/** アウトラインを作るとき、構文解析を待つ上限（ミリ秒）。超えたら解析済みの範囲だけで作る。 */
const OUTLINE_PARSE_TIMEOUT = 200;

/** 見出しを入れうるブロック（アウトラインを作るときに中に入るもの） */
const OUTLINE_CONTAINERS = new Set(["Document", "Blockquote", "BulletList", "OrderedList", "ListItem"]);

/**
 * 変更が、解析が届いていない範囲の構文に影響しないと言えるか。今の構文木が文末まで届いている、または
 * 変更の後ろの解析済みの範囲で前と同じブロックの並びに戻っている（changedTopLevelRegion がそこで終わる）とき。
 */
function unaffectedBeyondParse(tr: Transaction): boolean {
  const tree = syntaxTree(tr.state);
  if (tree.length >= tr.state.doc.length) return true;
  const region = changedTopLevelRegion(syntaxTree(tr.startState), tree, tr.changes);
  return region === null || region.to < tree.length;
}

/** アウトラインの見出し 1 つ（位置は今の文書の位置。from・to は見出しのノードの範囲） */
interface CarriedHeading {
  readonly level: number;
  readonly text: string;
  readonly from: number;
  readonly to: number;
}

/** 構文木ごとのアウトライン（同じ構文木・同じ文書・同じ前回の見出しなら作り直さない） */
const outlineCache = new WeakMap<
  Tree,
  { readonly doc: Text; readonly carry: readonly CarriedHeading[] | undefined; readonly items: readonly OutlineItem[] }
>();

const HEADING_LEVEL: Readonly<Record<string, number>> = {
  ATXHeading1: 1,
  ATXHeading2: 2,
  ATXHeading3: 3,
  ATXHeading4: 4,
  ATXHeading5: 5,
  ATXHeading6: 6,
  SetextHeading1: 1,
  SetextHeading2: 2,
};

/**
 * 代わりの状態（fallbackState）で開いたノートの印。読み込み直し（replaceDocument）では通常の状態の作り直しを
 * 試し、作れなければ読み取り専用のままにする。
 */
const fallbackMark = StateField.define<boolean>({ create: () => true, update: (v) => v });

/** 裏に回したノートの変換の終了（通知はノートの切り替えの後で出す）。 */
interface DetachedComposition {
  readonly docId: DocId;
  readonly tr: Transaction;
}

interface Entry {
  /** 裏のノートの状態。前面に出ている間は EditorView の状態が正しい（#stateOf で読む）。 */
  state: EditorState;
  /** 裏にある間に refreshDecorations が呼ばれた（前面に出すときに作り直す）。 */
  stale: boolean;
}

export interface CodeMirrorControllerOptions {
  /** 装飾・部品（既定は decorations.ts の一覧）。テストで差し替える。 */
  readonly decorations?: Extension;
  /** 通知を出す関数（既定はアプリの通知 notify）。テストで差し替える。 */
  readonly notify?: (level: NotificationLevel, message: string, details: readonly string[]) => void;
}

export class CodeMirrorEditorController implements EditorController {
  readonly #hooks: EditorHooks;
  readonly #decorations: Extension;
  readonly #notify: NonNullable<CodeMirrorControllerOptions["notify"]>;
  /** ノートごとの、前回アウトラインを作ったときの見出し（今の文書の位置。getOutline を参照）。 */
  readonly #outlineCarry = new Map<DocId, readonly CarriedHeading[]>();
  /** 構文解析の失敗を知らせたノート（ノートごとに 1 回だけ知らせる。閉じたら忘れる）。 */
  readonly #parseFailureNotified = new Set<DocId>();
  readonly #docs = new Map<DocId, Entry>();
  readonly #listeners = new Set<EditorListener>();
  #shown: DocId | null = null;
  #view: EditorView | null = null;
  #sourceMode = false;
  /** #withDeferredEvents の間にためている通知。 */
  #deferred: EditorEvent[] | null = null;

  constructor(hooks: EditorHooks = noopEditorHooks, options: CodeMirrorControllerOptions = {}) {
    this.#hooks = hooks;
    this.#decorations = options.decorations ?? editorDecorations();
    this.#notify = options.notify ?? ((level, message, details) => notify(level, message, { details }));
  }

  // ---- 画面 ----

  mount(parent: HTMLElement): Unsubscribe {
    this.#unmount();
    const view = new EditorView({
      state: this.#shownEntry()?.state ?? this.#blankState(),
      parent,
      dispatchTransactions: (trs, v) => {
        v.update(trs);
        const docId = this.#shown;
        if (this.#view === v && docId !== null) this.#afterTransactions(docId, trs);
      },
    });
    this.#view = view;
    return () => {
      if (this.#view === view) this.#unmount();
    };
  }

  /** 取り付けている EditorView（D レーンのテスト・部品用。E レーンは使わない）。 */
  get view(): EditorView | null {
    return this.#view;
  }

  #unmount(): void {
    const view = this.#view;
    if (!view) return;
    const ended = this.#detachShown();
    this.#view = null;
    view.destroy();
    // 状態を保存して画面を外した後で知らせる（受け手が同期的に編集しても、保存した状態に当てはまる）
    if (ended) this.#afterTransactions(ended.docId, [ended.tr]);
  }

  /** ノートを表示していないときの空の状態（読み取り専用）。 */
  #blankState(): EditorState {
    return EditorState.create({ doc: "", extensions: [EditorState.readOnly.of(true), EditorView.editable.of(false)] });
  }

  // ---- ノートの開閉と切り替え ----

  openDocument(docId: DocId, init: OpenDocumentInit): void {
    if (this.#docs.has(docId)) return;
    let state: EditorState;
    try {
      state = this.#createState(docId, init.path, init.text, init.readOnly);
    } catch (error) {
      // 状態を作れなかった（装飾・拡張の例外など）。ノートを開かないままにすると、タブだけが切り替わって
      // 前のノートの本文が表示され続ける（Q2）。装飾も構文解析も無い読み取り専用の状態で必ず開く（F1）
      console.error("ノートの表示の準備に失敗した", error);
      state = fallbackState(docId, init);
      this.#notify("error", "ノートを整形して表示できなかったため、装飾なしの読み取り専用で開きました。", [init.path]);
    }
    this.#docs.set(docId, { state, stale: false });
  }

  /** 通常の状態を作る（装飾・拡張の例外はそのまま投げる） */
  #createState(docId: DocId, path: VaultPath, text: string, readOnly: boolean): EditorState {
    return createEditorState({
      docId,
      path,
      text,
      readOnly,
      sourceMode: this.#sourceMode,
      hooks: this.#hooks,
      decorations: this.#decorations,
      onParseFailure: () => this.#parseFailed(docId),
    });
  }

  /** 構文解析に失敗した（そのノートは装飾なしの表示になった）。ノートごとに 1 回だけ知らせる */
  #parseFailed(docId: DocId): void {
    if (this.#parseFailureNotified.has(docId)) return;
    this.#parseFailureNotified.add(docId);
    // 状態の作成・transaction の途中で呼ばれるので、通知はその後に出す
    queueMicrotask(() => {
      const path = this.getPath(docId);
      if (path === null) return; // もう閉じた
      this.#notify(
        "warning",
        "ノートの書式が複雑すぎて解析できないため、装飾なしで表示しています。本文はそのまま編集・保存できます。",
        [path],
      );
    });
  }

  showDocument(docId: DocId): void {
    const entry = this.#docs.get(docId);
    if (!entry || this.#shown === docId) return;
    const ended = this.#detachShown();
    this.#shown = docId;
    const stale = entry.stale;
    entry.stale = false;
    if (this.#view) {
      this.#view.setState(entry.state);
      if (stale) this.#view.dispatch({ effects: refreshDecorations.of(null) });
    } else if (stale) {
      entry.state = entry.state.update({ effects: refreshDecorations.of(null) }).state;
    }
    // 裏に回したノートの変換の終了は、状態の保存と画面の切り替えが済んでから知らせる
    if (ended) this.#afterTransactions(ended.docId, [ended.tr]);
    if (this.#shown !== docId) return; // 通知の受け手が別のノートに切り替えた
    this.#emit({ type: "shown", docId });
    this.#emitCursor(docId);
  }

  closeDocument(docId: DocId): void {
    if (!this.#docs.has(docId)) return;
    const wasShown = this.#shown === docId;
    let ended: DetachedComposition | null = null;
    if (wasShown) {
      ended = this.#detachShown();
      this.#shown = null;
      this.#view?.setState(this.#blankState());
    }
    this.#docs.delete(docId);
    this.#parseFailureNotified.delete(docId);
    this.#outlineCarry.delete(docId);
    // 閉じた後で知らせる（受け手から見ると、もう開いていない）
    if (ended) this.#afterTransactions(ended.docId, [ended.tr]);
    if (wasShown && this.#shown === null) this.#emit({ type: "shown", docId: null });
  }

  /**
   * 前面のノートの状態を EditorView から取り出して保存する（裏に回す・閉じる・取り外す前）。
   * 変換中なら変換の印を外した状態を保存し、その transaction を返す。
   * 通知（composition の終了）は出さない。呼び出し側が、切り替えを済ませてから #afterTransactions で出す。
   */
  #detachShown(): DetachedComposition | null {
    const docId = this.#shown;
    const entry = this.#shownEntry();
    if (docId === null || !entry) return null;
    const state = this.#view ? this.#view.state : entry.state;
    if (!state.field(imeComposing, false)) {
      entry.state = state;
      return null;
    }
    const tr = state.update({ effects: setComposing.of(false) });
    entry.state = tr.state;
    return { docId, tr };
  }

  hasDocument(docId: DocId): boolean {
    return this.#docs.has(docId);
  }

  get shownDocId(): DocId | null {
    return this.#shown;
  }

  // ---- 本文 ----

  getText(docId: DocId): string | null {
    return this.#stateOf(docId)?.doc.toString() ?? null;
  }

  applyEdits(docId: DocId, edits: readonly TextEdit[], options: ApplyEditsOptions = {}): ApplyEditsResult {
    const state = this.#stateOf(docId);
    if (!state) return { ok: false, reason: "not-open" };
    if (state.readOnly) return { ok: false, reason: "read-only" };
    if (this.isComposing(docId)) return { ok: false, reason: "composing" };
    const sorted = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
    let prevTo = 0;
    for (const e of sorted) {
      if (e.from < prevTo || e.from > e.to || e.to > state.doc.length) return { ok: false, reason: "invalid-range" };
      prevTo = e.to;
    }
    for (const e of sorted) {
      if (e.expect !== undefined && state.doc.sliceString(e.from, e.to) !== e.expect) {
        return { ok: false, reason: "mismatch" };
      }
    }
    this.#dispatch(docId, {
      changes: sorted.map((e) => ({ from: e.from, to: e.to, insert: e.insert })),
      annotations: [
        changeOrigin.of("api"),
        Transaction.userEvent.of(options.userEvent ?? "input.api"),
        // 前後の利用者の入力・ほかの呼び出しと「元に戻す」をまとめない（呼び出し 1 回が元に戻す 1 回）
        isolateHistory.of("full"),
      ],
    });
    return { ok: true };
  }

  replaceDocument(docId: DocId, init: ReloadInit): void {
    const state = this.#stateOf(docId);
    if (!state) return;
    const view = this.#shown === docId ? this.#view : null;
    const wasComposingInView = view?.compositionStarted ?? false;
    // 2 つの transaction の間に受け手が編集しないよう、通知は両方を当てはめた後でまとめて出す
    this.#withDeferredEvents(() => {
      if (state.field(fallbackMark, false) === true) this.#reloadFallback(docId, state, init);
      else this.#reloadInPlace(docId, state, init.text, init.readOnly);
    });
    // 画面で変換中だった場合は、フォーカスを外して変換を終わらせる
    if (view && wasComposingInView) view.contentDOM.blur();
  }

  /** 読み込み直した内容を、今の状態に差分で当てはめる（読み取り専用の切り替え・履歴の取り外しを含む） */
  #reloadInPlace(docId: DocId, state: EditorState, text: string, readOnly: boolean): void {
    const before = state.doc.toString();
    const after = state.toText(text).toString();
    // 1 つ目：読み取り専用の切り替え・差分の当てはめ・履歴の取り外し・変換の打ち切り
    this.#dispatch(docId, {
      changes: diffChange(before, after),
      annotations: [changeOrigin.of("reload"), Transaction.addToHistory.of(false)],
      effects: [
        readOnlyCompartment.reconfigure(readOnlyExtension(readOnly)),
        historyCompartment.reconfigure([]),
        setComposing.of(false),
      ],
    });
    // 2 つ目：空の履歴を付け直す（元に戻すで読み込み前に戻らない）
    this.#dispatch(docId, { effects: historyCompartment.reconfigure(historyExtension()) });
  }

  /**
   * 代わりの状態で開いたノートの読み込み直し（F1。frontend 契約 3.2）。通常の状態を作り直せれば、それに
   * 差し替えて読み込み結果どおりの読み取り専用にする（装飾も戻る）。作れなければ代わりの状態のまま
   * （読み取り専用）で内容だけ差し替える。どちらも、変更（origin は reload）は代わりの状態の上の差分として知らせる。
   */
  #reloadFallback(docId: DocId, state: EditorState, init: ReloadInit): void {
    let fresh: EditorState | null;
    try {
      fresh = this.#createState(docId, state.field(documentMeta).path, init.text, init.readOnly);
    } catch (error) {
      console.error("読み込み直したノートの表示の準備に失敗した", error);
      fresh = null;
    }
    this.#reloadInPlace(docId, state, init.text, true);
    if (fresh === null) return;
    const entry = this.#docs.get(docId);
    const current = this.#stateOf(docId);
    if (!entry || !current) return;
    // 本文は同じ。カーソル位置を引き継ぐ（履歴は作り直した状態の空の履歴）
    const next = fresh.update({ selection: current.selection }).state;
    entry.state = next;
    if (this.#shown === docId && this.#view) this.#view.setState(next);
    this.#emit({ type: "outline", docId });
    this.#emitCursor(docId);
  }

  setDocumentPath(docId: DocId, path: VaultPath): void {
    if (!this.#docs.has(docId)) return;
    this.#dispatch(docId, { effects: [setDocumentMeta.of({ docId, path }), refreshDecorations.of(null)] });
  }

  /** ノートのパス（テスト・D レーン用）。開いていなければ null。 */
  getPath(docId: DocId): VaultPath | null {
    return this.#stateOf(docId)?.field(documentMeta).path ?? null;
  }

  /** 読み取り専用で開いているか（テスト用）。開いていなければ null。 */
  isReadOnly(docId: DocId): boolean | null {
    return this.#stateOf(docId)?.readOnly ?? null;
  }

  // ---- 移動・カーソル・アウトライン ----

  reveal(docId: DocId, target: RevealTarget): boolean {
    const state = this.#stateOf(docId);
    if (!state) return false;
    this.showDocument(docId);
    const doc = state.doc;
    let anchor: number;
    let head: number;
    if ("line" in target) {
      const n = Math.min(Math.max(1, target.line), doc.lines);
      anchor = head = doc.line(n).from;
    } else {
      const clamp = (p: number) => Math.min(Math.max(0, p), doc.length);
      anchor = clamp(target.from);
      head = clamp(target.to ?? target.from);
    }
    this.#dispatch(docId, {
      selection: { anchor, head },
      effects: EditorView.scrollIntoView(head, { y: "center" }),
      annotations: Transaction.userEvent.of("select.reveal"),
    });
    this.focus();
    return true;
  }

  getCursor(): CursorInfo | null {
    const state = this.#shown === null ? null : this.#stateOf(this.#shown);
    return state ? cursorOf(state) : null;
  }

  getOutline(docId: DocId): readonly OutlineItem[] | null {
    const state = this.#stateOf(docId);
    if (!state) return null;
    // 長いノートを速く扱うため（F1）：
    // - 画面のある文書の構文木は、入力のたびに表示範囲のあたりまでしか解析されない。文末まで解析し直す
    //   （ensureSyntaxTree）のは、そのノートで初めてアウトラインを作るときだけにし、その後は解析が済んでいる範囲の
    //   見出しを集め直し、届いていない範囲は前回の見出し（変更で位置をずらしたもの。#outlineCarry）を使う。
    // - 今の構文木が文末まで届いていれば、そのまま使う（ensureSyntaxTree は、表示範囲の外のコードブロックの中の
    //   言語の解析を飛ばした文書では毎回解析し直すが、見出しにはその解析は要らない）。
    const current = syntaxTree(state);
    const carry = this.#outlineCarry.get(docId);
    const tree =
      current.length >= state.doc.length || carry !== undefined
        ? current
        : (ensureSyntaxTree(state, state.doc.length, OUTLINE_PARSE_TIMEOUT) ?? current);
    const cached = outlineCache.get(tree);
    if (cached && cached.doc === state.doc && carry === cached.carry) return cached.items;
    const headings: CarriedHeading[] = [];
    // 見出しはブロックなので、ブロックを入れるもの（OUTLINE_CONTAINERS）の中だけをたどる。段落などの行の中には
    // 入らない（長いノートで、アウトラインの更新のたびに構文木の全体をたどらないため）
    tree.iterate({
      enter: (node) => {
        const level = HEADING_LEVEL[node.name];
        if (level === undefined) return OUTLINE_CONTAINERS.has(node.name);
        headings.push({ level, text: headingText(state, node.node), from: node.from, to: node.to });
        return false;
      },
    });
    const complete = tree.length >= state.doc.length;
    if (!complete && carry !== undefined) for (const h of carry) if (h.from >= tree.length) headings.push(h);
    // 文末までの見出しが揃ったときだけ覚える（揃わなければ、次も文末までの解析を試みる）
    const nextCarry = complete || carry !== undefined ? headings : undefined;
    if (nextCarry) this.#outlineCarry.set(docId, nextCarry);
    const items = headings.map((h): OutlineItem => {
      const line = state.doc.lineAt(h.from);
      return { level: h.level, text: h.text, line: line.number, from: line.from };
    });
    outlineCache.set(tree, { doc: state.doc, carry: nextCarry, items });
    return items;
  }

  isComposing(docId: DocId): boolean {
    // imeComposing は compositionstart で立ち、変換の終了の検出・replaceDocument・裏に回すときに下りる
    return this.#stateOf(docId)?.field(imeComposing, false) ?? false;
  }

  // ---- 表示の切り替え ----

  setSourceMode(on: boolean): void {
    if (this.#sourceMode === on) return;
    this.#sourceMode = on;
    for (const docId of this.#docs.keys()) this.#dispatch(docId, { effects: setSourceMode.of(on) });
  }

  get sourceMode(): boolean {
    return this.#sourceMode;
  }

  refreshDecorations(): void {
    for (const [docId, entry] of this.#docs) {
      if (docId === this.#shown) this.#dispatch(docId, { effects: refreshDecorations.of(null) });
      else entry.stale = true;
    }
  }

  focus(): void {
    if (this.#shown !== null) this.#view?.focus();
  }

  // ---- 通知 ----

  subscribe(listener: EditorListener): Unsubscribe {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // ---- 内部 ----

  #shownEntry(): Entry | undefined {
    return this.#shown === null ? undefined : this.#docs.get(this.#shown);
  }

  #stateOf(docId: DocId): EditorState | null {
    const entry = this.#docs.get(docId);
    if (!entry) return null;
    if (docId === this.#shown && this.#view) return this.#view.state;
    return entry.state;
  }

  /** ノートに transaction を当てはめる。前面のノートは EditorView を通す（通知は dispatchTransactions で出す）。 */
  #dispatch(docId: DocId, spec: TransactionSpec): void {
    if (docId === this.#shown && this.#view) {
      this.#view.dispatch(spec);
      return;
    }
    const entry = this.#docs.get(docId);
    if (!entry) return;
    const tr = entry.state.update(spec);
    entry.state = tr.state;
    this.#afterTransactions(docId, [tr]);
  }

  /** transaction の結果を通知する（3.3。変更・変換・アウトライン・カーソルの順）。 */
  #afterTransactions(docId: DocId, trs: readonly Transaction[]): void {
    let outline = false;
    let cursor = false;
    for (const tr of trs) {
      if (tr.docChanged) this.#mapOutlineCarry(docId, tr);
      const wasComposing = tr.startState.field(imeComposing, false) ?? false;
      const composing = tr.state.field(imeComposing, false) ?? false;
      if (wasComposing && !composing) this.#emit({ type: "composition", docId, composing: false });
      if (tr.docChanged) {
        this.#emit({ type: "change", docId, origin: tr.annotation(changeOrigin) ?? "user", changes: tr.changes });
      }
      if (!wasComposing && composing) this.#emit({ type: "composition", docId, composing: true });
      if (tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState)) outline = true;
      if (tr.docChanged || tr.selection !== undefined) cursor = true;
    }
    if (outline) this.#emit({ type: "outline", docId });
    if (cursor) this.#emitCursor(docId);
  }

  /**
   * 前回の見出しの位置を変更に合わせてずらす（変更が触れた見出しは外す。次の getOutline で集め直す）。
   * 変更の後ろで、解析が済んだ範囲の中に前と同じブロックの並びに戻る所が無ければ（例：``` を打って後ろが
   * コードブロックになった）、解析が届いていない範囲の見出しは当てにならないので捨てる（次は文末まで解析する）。
   */
  #mapOutlineCarry(docId: DocId, tr: Transaction): void {
    const carry = this.#outlineCarry.get(docId);
    if (!carry) return;
    const changes = tr.changes;
    if (!unaffectedBeyondParse(tr)) {
      this.#outlineCarry.delete(docId);
      return;
    }
    const mapped: CarriedHeading[] = [];
    // touchesRange・mapPos を見出しごとに呼ぶと、変更の数に比例する（UntouchedShift。F1）
    const shift = new UntouchedShift(changes);
    for (const h of carry) {
      const delta = shift.shift(h.from, h.to);
      if (delta === null) continue;
      mapped.push(delta === 0 ? h : { ...h, from: h.from + delta, to: h.to + delta });
    }
    this.#outlineCarry.set(docId, mapped);
  }

  #emitCursor(docId: DocId): void {
    if (this.#shown !== docId) return;
    const state = this.#stateOf(docId);
    if (state) this.#emit({ type: "cursor", docId, cursor: cursorOf(state) });
  }

  #emit(event: EditorEvent): void {
    if (this.#deferred) {
      this.#deferred.push(event);
      return;
    }
    for (const l of [...this.#listeners]) l(event);
  }

  /** fn の間の通知をためておき、fn が終わってから順に出す。 */
  #withDeferredEvents(fn: () => void): void {
    if (this.#deferred) {
      fn();
      return;
    }
    const queue: EditorEvent[] = [];
    this.#deferred = queue;
    try {
      fn();
    } finally {
      this.#deferred = null;
    }
    for (const event of queue) this.#emit(event);
  }
}

/** 本物のエディタを作る（E1 が起動時に 1 回呼び、setEditor に渡す）。 */
export function createCodeMirrorController(
  hooks: EditorHooks = noopEditorHooks,
  options: CodeMirrorControllerOptions = {},
): CodeMirrorEditorController {
  return new CodeMirrorEditorController(hooks, options);
}

/**
 * 状態を作れなかったノートの代わりの状態（F1）。本文・ノートの情報だけを持つ読み取り専用の状態で、
 * 構文解析・装飾・拡張は入れない（どれかが例外の原因でありうるため）。replaceDocument が付け替える
 * 区画（読み取り専用・履歴）は持たせる。
 */
function fallbackState(docId: DocId, init: OpenDocumentInit): EditorState {
  return EditorState.create({
    doc: init.text,
    extensions: [
      documentMeta.init(() => ({ docId, path: init.path })),
      fallbackMark,
      readOnlyCompartment.of(readOnlyExtension(true)),
      historyCompartment.of([]),
      EditorView.lineWrapping,
    ],
  });
}

function cursorOf(state: EditorState): CursorInfo {
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  return { line: line.number, column: head - line.from + 1 };
}

/** 見出しの文字列（記号と前後の空白を除いたもの。Setext の複数行は空白でつなぐ）。 */
function headingText(state: EditorState, node: SyntaxNode): string {
  const marks = node.getChildren("HeaderMark");
  let from = node.from;
  let to = node.to;
  if (node.name.startsWith("ATX")) {
    const open = marks[0];
    if (open && open.from === node.from) from = open.to;
    const close = marks.length > 1 ? marks[marks.length - 1] : undefined;
    if (close && close.to === node.to) to = close.from;
  } else {
    const underline = marks[marks.length - 1];
    if (underline) to = underline.from;
  }
  return state.doc
    .sliceString(from, Math.max(from, to))
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s !== "")
    .join(" ");
}

/**
 * before を after にする 1 つの置き換え（共通の先頭と末尾を除いた部分）。
 * カーソル・装飾が変わらない部分ではそのまま保たれる。サロゲートペアの途中では分けない。
 */
export function diffChange(before: string, after: string): { from: number; to: number; insert: string } {
  const max = Math.min(before.length, after.length);
  let start = 0;
  while (start < max && before.charCodeAt(start) === after.charCodeAt(start)) start++;
  if (start > 0 && isLowSurrogate(before.charCodeAt(start))) start--;
  let end = 0;
  while (
    end < max - start &&
    before.charCodeAt(before.length - 1 - end) === after.charCodeAt(after.length - 1 - end)
  ) {
    end++;
  }
  if (end > 0 && isLowSurrogate(before.charCodeAt(before.length - end))) end--;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}

function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}
