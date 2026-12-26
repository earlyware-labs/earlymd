/**
 * 画像の貼り付けとファイルのドラッグ＆ドロップ（D6。設計書 10 章、要求 A-02・A-03）。
 *
 * - 貼り付け：クリップボードに画像があり、文字列（text/plain）が無いときだけ扱う。`Pasted image 日時.png` の名前で
 *   `save_attachment` に渡す。文字列がある（Excel のセルのコピーなど）・画像が無いときは、CodeMirror の既定の貼り付けに任せる。
 * - ドロップ：ファイルを落としたときは、すべて元の名前で `save_attachment` に渡す（設計書 10 章：画像なら `![[...]]`、
 *   それ以外は `[[...]]`）。CodeMirror の既定（ファイルを文字列として読んで挿入する）は使わない。
 *   文字列のドラッグ（エディタ内の移動など）は既定の動作に任せる。
 * - ファイルのバイト列は File から読み、IPC で Rust に渡す。画面側でファイルシステムには触れない（設計書 6.2）。
 *
 * **保存に成功してからリンクを挿入する**（A-02）。名前は Rust が決めた最終的なパス（連番付き）を使う。
 * 保存を待つ間に起きうることの扱い：
 *
 * | 待つ間に起きたこと | 扱い |
 * |---|---|
 * | 文書が編集された（利用者の入力・applyEdits・読み込み直し） | 挿入位置を変更に合わせて動かす（その位置で入力された文字の前に入れる） |
 * | 選択範囲を置き換える貼り付けで、選択していた文字が変わった | 置き換えずに、選択範囲の先頭に挿入する（変わった内容を消さない） |
 * | タブが閉じられた（同じノートを開き直した場合も、DocId が変わるので別のノート） | 挿入しない。保存したファイルを通知する。残りのファイルは保存しない |
 * | Vault が切り替わった・切り替え中（未保存の確認の段階を含む） | 同上（切り替えを取りやめた場合も挿入しない） |
 * | 読み取り専用になった（読み込み直し） | 挿入しない。保存したファイルを通知する |
 * | IME で変換中 | 変換の終了を待ってから挿入する |
 * | 保存に失敗した | そのファイルのリンクは挿入しない（成功したものだけ挿入）。失敗を通知する |
 *
 * 複数のファイルは 1 つずつ順に保存し、成功したものを改行でつないで 1 回の編集（元に戻す 1 回）で挿入する。
 * 同じノートに続けて貼り付けて同じ位置で待っている場合は、先に貼り付けたものが前に来る。
 *
 * リンクの形（設計書 10 章・11.3）：Vault の最上位からのパスの Wiki 形式（`![[attachments/Pasted image 20261115123456.png]]`）。
 * `/` を含む Wiki リンクは Vault の最上位からのパスとして解決されるので、別のフォルダに同じ名前のファイルがあっても
 * 取り違えない。パスに Wiki リンクで書けない文字（`[` `]` `|` `#` `^`）や、前後の本文の記号と組になってリンクを
 * 壊すコード・数式の記号（`` ` `` `$`）があるときは、Markdown 形式（`![名前](ノートからの相対パス)`）にする。
 * リンク先は URL エンコードだけで元のパスに戻る形にし（`&` も `%26`。文字参照として読ませない）、同じフォルダは
 * `./` を付ける（`/` の無い Markdown リンクは名前による Vault 全体の検索になるため）。名前の部分は ASCII の記号を
 * エスケープする（`` ` `` は `&#96;`）。リンクは挿入する直前のノートのパスで作る（IME の変換を待つ間の移動に追従）。
 * `a.png.md` のようなノートがあると `![[attachments/a.png]]` がノートを指すので、`save_attachment` がその名前を
 * 避けて次の番号を使う（C4 の attach.rs）。
 *
 * 契約 frontend.md 1 章の 5 により、D6 は `save_attachment` を直接呼ぶ。挿入は契約 3 章のエディタ API（applyEdits）で行う。
 */
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import type { DocId, EditorController, EditorEvent } from "./api";
import { getEditor } from "./controller";
import { documentMeta } from "./setup";
import { ipc } from "../ipc/ipc";
import { vaultPathKey } from "../ipc/path";
import type { VaultPath } from "../ipc/generated/contract";
import { tabs } from "../stores/tabs.svelte";
import { notify, type NotificationLevel } from "../shell/notifications.svelte";
import { describeError } from "../shell/labels";
import { vaultSwitching } from "../shell/switching.svelte";
import { isFileMode } from "../shell/mode";

// ---- 依存（テストで差し替える） ----

export interface AttachmentDeps {
  /** リンクを挿入するエディタ（アプリでは getEditor()。Vault の切り替え中は applyEdits を断る包みが掛かっている）。 */
  readonly editor: () => EditorController;
  /** `save_attachment`。保存したパス（Rust が決めた最終的な名前）を返す。 */
  readonly save: (fileName: string, bytes: Uint8Array) => Promise<VaultPath>;
  readonly notify: (level: NotificationLevel, message: string, details?: readonly string[]) => void;
  /** Vault の世代（tabs.vaultGeneration）。待つ間に変われば挿入しない。 */
  readonly vaultGeneration: () => number;
  /** Vault の切り替え中か（未保存の確認の段階から。古い Vault のノートは変えない。switching.svelte.ts）。 */
  readonly switching: () => boolean;
  /** ノートの今のパス（Markdown 形式の相対パスを作るときに使う。待つ間の移動に追従する）。 */
  readonly pathOf: (docId: DocId) => VaultPath | null;
  readonly describeError: (error: unknown) => string;
  /**
   * 【ファイルモード】貼り付け・ドロップ先のノートを渡して保存する（save_file_attachment。保存先はそのノートのフォルダ）。
   * あれば save の代わりに使う（設計書 12.6.4。FM-05）
   */
  readonly saveFor?: (docId: DocId, fileName: string, bytes: Uint8Array) => Promise<string>;
  /** 【ファイルモード】保存したファイルへのリンク（標準の Markdown の形。あれば attachmentLink の代わりに使う） */
  readonly linkFor?: (saved: string, note: string) => string;
  /** 【ファイルモード】保存しないファイルなら理由（画像以外。FM-07）。読む前に断る */
  readonly reject?: (name: string) => string | null;
}

/** パスの親フォルダ（大文字・小文字を区別しない比較用） */
function folderKey(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"))).toLowerCase();
}

/** ファイルモードの貼り付け・ドロップのリンク：`![](<URL エンコードした名前>)`（設計書 10 章・12.6） */
export function fileAttachmentLink(saved: string): string {
  return `![](${encodeDestination(saved)})`;
}

/** アプリで使う依存（呼んだ時点のエディタ・ストアを使う）。 */
export function appAttachmentDeps(): AttachmentDeps {
  const fileMode = isFileMode();
  return {
    ...(fileMode
      ? {
          saveFor: (docId: DocId, fileName: string, bytes: Uint8Array) => {
            const note = tabs.get(docId)?.path;
            if (note === undefined) return Promise.reject(new Error("貼り付け先のタブが閉じられました"));
            return ipc.saveFileAttachment(note, fileName, bytes);
          },
          linkFor: (saved: string) => fileAttachmentLink(saved),
          reject: (name: string) =>
            isImageFile(name) ? null : "ファイルモードで貼り付け・ドロップできるのは画像だけです",
        }
      : {}),
    editor: () => getEditor(),
    save: (fileName, bytes) => ipc.saveAttachment(fileName, bytes),
    notify: (level, message, details) => {
      notify(level, message, details === undefined ? undefined : { details });
    },
    vaultGeneration: () => tabs.vaultGeneration,
    switching: () => vaultSwitching.active,
    pathOf: (docId) => tabs.get(docId)?.path ?? null,
    describeError,
  };
}

// ---- 名前とリンクの形 ----

/** 表示できる画像の形式（設計書 10 章）。拡張子は小文字。 */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"]);

/** 貼り付けで受け付ける画像の MIME 型と、付ける拡張子。 */
const PASTE_IMAGE_TYPES: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
};

/** 貼り付けた画像に付ける拡張子（受け付けない形式なら null）。 */
export function pastedImageExtension(mimeType: string): string | null {
  return PASTE_IMAGE_TYPES[mimeType.toLowerCase()] ?? null;
}

/** 貼り付けた画像の名前（A-02：`Pasted image 20261115123456.png`。時刻は端末の現地時刻）。 */
export function pastedImageName(date: Date, extension: string): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const stamp =
    p(date.getFullYear(), 4) +
    p(date.getMonth() + 1) +
    p(date.getDate()) +
    p(date.getHours()) +
    p(date.getMinutes()) +
    p(date.getSeconds());
  return `Pasted image ${stamp}.${extension}`;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function extensionOf(name: string): string {
  const base = baseName(name);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** 画像として埋め込む（`!` を付ける）ファイルか。拡張子で判定する。 */
export function isImageFile(name: string): boolean {
  return IMAGE_EXTENSIONS.has(extensionOf(name));
}

/**
 * Wiki リンクの中に書けない文字（リンクの区切り・見出し・表示名・ブロック参照・改行）と、リンクより強く結び付く
 * インラインの記法の記号（コードの `` ` ``・数式の `$`。前後の本文の記号と組になってリンクを壊す）。
 */
const WIKI_UNSAFE = /[[\]|#^`$\r\n]/;

/**
 * Markdown のリンク先で URL エンコードする記号（このほか、空白と制御文字もエンコードする）。
 * `&` は文字参照（`&copy;`・`&#35;`）として読まれないように、`` ` ``・`$` はコード・数式の記法と組にならないように、
 * `\` はエスケープとして読まれないようにエンコードする。リンク先は URL の復号（%XX）だけで元のパスに戻る。
 */
const URL_UNSAFE_SYMBOLS = "%()<>#?[]|^\\`&$";

/**
 * Markdown の表示の文字（ラベル）でエスケープする文字（ASCII の記号すべて。CommonMark は `\` でエスケープできる）。
 * `` ` `` だけは文字参照 `&#96;` にする（コードの中では `\` が効かないので、前の本文の組になっていない `` ` `` が
 * `` \` `` の `` ` `` で閉じてしまう）。
 */
const LABEL_ESCAPE = /[!-/:-@[-`{-~]/g;

function encodeDestination(path: string): string {
  let out = "";
  for (const c of path) {
    const code = c.charCodeAt(0);
    const unsafe = code <= 0x20 || code === 0x7f || URL_UNSAFE_SYMBOLS.includes(c);
    out += unsafe ? `%${code.toString(16).toUpperCase().padStart(2, "0")}` : c;
  }
  return out;
}

/** note から target への相対パス（どちらも Vault からのパス。フォルダの比較は大文字・小文字を区別しない）。 */
export function relativeVaultPath(note: VaultPath, target: VaultPath): string {
  const from = note.split("/").slice(0, -1);
  const to = target.split("/");
  let common = 0;
  while (common < from.length && common < to.length - 1 && vaultPathKey(from[common]) === vaultPathKey(to[common])) {
    common++;
  }
  const rel = [...Array<string>(from.length - common).fill(".."), ...to.slice(common)].join("/");
  // `/` を含まない Markdown のリンクは名前による Vault 全体の検索になる（11.3 の 4）ので、同じフォルダは `./` を付ける
  return rel.includes("/") ? rel : `./${rel}`;
}

/** 保存したファイルへのリンク（画像なら埋め込み）。note は挿入先のノートのパス。 */
export function attachmentLink(saved: VaultPath, note: VaultPath): string {
  const embed = isImageFile(saved) ? "!" : "";
  if (!WIKI_UNSAFE.test(saved) && saved.trim() === saved) return `${embed}[[${saved}]]`;
  const base = baseName(saved);
  const dot = base.lastIndexOf(".");
  const label = (embed && dot > 0 ? base.slice(0, dot) : base).replace(LABEL_ESCAPE, (c) => (c === "`" ? "&#96;" : `\\${c}`));
  return `${embed}[${label}](${encodeDestination(relativeVaultPath(note, saved))})`;
}

// ---- 挿入位置の追従 ----

/** 待っている挿入の通し番号（同じ位置で待つもの同士の順番を決める）。 */
let nextSeq = 1;

/** 今 applyEdits で挿入している最中のもの（その変更では、後から来た待ちを挿入の後ろへ動かす）。 */
let inserting: { readonly docId: DocId; readonly seq: number } | null = null;

/** 保存を待つ間、挿入位置（と置き換える選択範囲）を文書の変更に合わせて動かす。 */
class InsertionPoint {
  readonly seq = nextSeq++;
  from: number;
  to: number;
  readonly #unsubscribe: () => void;

  constructor(editor: EditorController, docId: DocId, from: number, to: number) {
    this.from = from;
    this.to = to;
    this.#unsubscribe = editor.subscribe((event: EditorEvent) => {
      if (event.type !== "change" || event.docId !== docId) return;
      // 先に貼り付けたものの挿入なら、その後ろへ。それ以外（利用者の入力など）はその前に残る
      const after = inserting !== null && inserting.docId === docId && inserting.seq < this.seq;
      if (this.from === this.to) {
        this.from = this.to = event.changes.mapPos(this.from, after ? 1 : -1);
      } else {
        // 選択範囲は内側だけを追う（境目での入力は範囲に含めない）
        this.from = event.changes.mapPos(this.from, 1);
        this.to = Math.max(this.from, event.changes.mapPos(this.to, -1));
      }
    });
  }

  dispose(): void {
    this.#unsubscribe();
  }
}

// ---- 本体 ----

/** 貼り付け・ドロップされたファイル（DOM の File を包む。テストでは偽物を渡す）。 */
export interface IncomingFile {
  /** 保存するときの名前 */
  readonly name: string;
  readonly read: () => Promise<Uint8Array>;
}

export function incomingFromFile(file: File, name: string = file.name): IncomingFile {
  return { name, read: async () => new Uint8Array(await file.arrayBuffer()) };
}

export interface AttachmentRequest {
  readonly docId: DocId;
  /** 挿入する位置。from < to なら選択範囲を置き換える（貼り付け）。 */
  readonly from: number;
  readonly to: number;
  readonly files: readonly IncomingFile[];
  /** 挿入時のノートのパス（pathOf が null を返したときに使う）。 */
  readonly notePath: VaultPath;
  /** 操作名（元に戻すの履歴。input.paste・input.drop） */
  readonly userEvent: string;
  /** 操作が起きた画面（挿入後に、挿入位置にあるカーソルをリンクの後ろへ動かす）。 */
  readonly view?: EditorView;
}

/** リンクを挿入しなかった理由。 */
/** folder-changed：【ファイルモード】貼り付けを始めた後に、別名で保存でノートが別のフォルダへ移った（画像のリンクが合わなくなる） */
export type NotInsertedReason = "closed" | "vault-changed" | "read-only" | "invalid-range" | "folder-changed";

export interface AttachmentOutcome {
  /** 保存したパス（挿入したかどうかによらない） */
  readonly saved: readonly VaultPath[];
  /** 保存（読み込み）に失敗したファイル */
  readonly failed: readonly { readonly name: string; readonly message: string }[];
  /** 待つ間にノートが閉じられた・Vault が切り替わったので保存しなかったファイル */
  readonly skipped: readonly string[];
  /** 挿入したリンク（改行でつないだもの。挿入しなければ null） */
  readonly inserted: string | null;
  readonly notInserted: NotInsertedReason | null;
}

/**
 * ファイルを順に保存し、成功したものだけリンクを挿入する。保存を待つ間の文書の変更・タブを閉じる・
 * Vault の切り替え・読み取り専用への切り替えを扱う（このファイルの冒頭の表）。
 */
export async function insertAttachments(deps: AttachmentDeps, request: AttachmentRequest): Promise<AttachmentOutcome> {
  const editor = deps.editor();
  const { docId } = request;
  const generation = deps.vaultGeneration();
  const doc = editor.getText(docId);
  const original = doc?.slice(request.from, request.to) ?? "";
  const point = new InsertionPoint(editor, docId, request.from, request.to);
  // 【ファイルモード】画像はノートと同じフォルダに保存し、リンクはファイル名だけにする。始めた後に別名で保存で別の
  // フォルダへ移ったら、保存した場所とリンクが合わないので、残りを保存せず挿入もしない
  const folderAtStart = deps.saveFor ? folderKey(deps.pathOf(docId) ?? request.notePath) : null;
  const stale = (): NotInsertedReason | null => {
    if (deps.vaultGeneration() !== generation || deps.switching()) return "vault-changed";
    if (!editor.hasDocument(docId)) return "closed";
    if (folderAtStart !== null && folderKey(deps.pathOf(docId) ?? request.notePath) !== folderAtStart) return "folder-changed";
    return null;
  };

  const saved: VaultPath[] = [];
  const failed: { name: string; message: string }[] = [];
  const skipped: string[] = [];
  let notInserted: NotInsertedReason | null = null;
  let inserted: string | null = null;
  try {
    for (const [i, file] of request.files.entries()) {
      notInserted = stale();
      if (notInserted !== null) {
        skipped.push(...request.files.slice(i).map((f) => f.name));
        break;
      }
      const rejected = deps.reject?.(file.name) ?? null;
      if (rejected !== null) {
        failed.push({ name: file.name, message: rejected });
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = await file.read();
      } catch (error) {
        failed.push({ name: file.name, message: `読み込めませんでした（${deps.describeError(error)}）` });
        continue;
      }
      // 読む間に閉じられていたら保存しない（残りも保存しない）
      notInserted = stale();
      if (notInserted !== null) {
        skipped.push(...request.files.slice(i).map((f) => f.name));
        break;
      }
      try {
        saved.push(deps.saveFor ? await deps.saveFor(docId, file.name, bytes) : await deps.save(file.name, bytes));
      } catch (error) {
        failed.push({ name: file.name, message: deps.describeError(error) });
      }
    }

    if (notInserted === null && saved.length > 0) {
      // リンクは挿入する直前に、そのときのノートのパスから作る（IME の変換を待つ間の移動・別名で保存に追従する）
      const link = deps.linkFor ?? attachmentLink;
      const makeLinks = () => saved.map((p) => link(p, deps.pathOf(docId) ?? request.notePath)).join("\n");
      const result = await insertLinks(editor, docId, point, original, makeLinks, request, stale);
      if (typeof result === "string") notInserted = result;
      else inserted = result.links;
    }
  } finally {
    point.dispose();
  }

  report(deps, { saved, failed, skipped, inserted, notInserted });
  return { saved, failed, skipped, inserted, notInserted };
}

/**
 * リンクを挿入する。IME の変換中なら終わるまで待つ。挿入した文字列（当てはめる直前に makeLinks で作ったもの）を
 * 返す。挿入できなければ理由（NotInsertedReason）を返す。
 */
async function insertLinks(
  editor: EditorController,
  docId: DocId,
  point: InsertionPoint,
  original: string,
  makeLinks: () => string,
  request: AttachmentRequest,
  stale: () => NotInsertedReason | null,
): Promise<{ readonly links: string } | NotInsertedReason> {
  for (let mismatches = 0; ; ) {
    const reason = stale();
    if (reason !== null) return reason;
    const links = makeLinks();
    const current = editor.getText(docId) ?? "";
    // 選択していた文字がそのまま残っていれば置き換える。変わっていれば消さずに先頭に挿入する
    const replace = point.from < point.to && current.slice(point.from, point.to) === original;
    const from = point.from;
    const to = replace ? point.to : point.from;
    inserting = { docId, seq: point.seq };
    let result;
    try {
      result = editor.applyEdits(docId, [{ from, to, insert: links, expect: current.slice(from, to) }], {
        userEvent: request.userEvent,
      });
    } finally {
      inserting = null;
    }
    if (result.ok) {
      moveCursorAfter(request.view, docId, editor, from, links.length);
      return { links };
    }
    switch (result.reason) {
      case "composing":
        await composingEnded(editor, docId);
        continue;
      case "not-open":
        return "closed";
      case "read-only":
        // Vault の切り替え中は包み（GuardedEditor）が read-only で断る
        return stale() ?? "read-only";
      case "mismatch":
        // 取り出した直後に当てはめるので通常は起きない。起きたら一度だけ位置を取り直す
        if (++mismatches > 1) return "invalid-range";
        continue;
      case "invalid-range":
        return "invalid-range";
    }
  }
}

/** IME の変換が終わる（ノートが閉じられた場合も composition の終了が届く）まで待つ。 */
function composingEnded(editor: EditorController, docId: DocId): Promise<void> {
  if (!editor.isComposing(docId)) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = editor.subscribe((event) => {
      const ended =
        (event.type === "composition" && event.docId === docId && !event.composing) ||
        (event.type === "shown" && !editor.hasDocument(docId));
      if (ended) {
        unsubscribe();
        resolve();
      }
    });
  });
}

/**
 * 挿入の位置にカーソルがあれば、リンクの後ろへ動かす（貼り付けた後に続けて入力できるように）。
 * 画面にそのノートが出ているときだけ。カーソルが別の場所にあれば動かさない。
 */
function moveCursorAfter(
  view: EditorView | undefined,
  docId: DocId,
  editor: EditorController,
  from: number,
  length: number,
): void {
  if (!view || editor.shownDocId !== docId) return;
  if (view.state.field(documentMeta, false)?.docId !== docId) return;
  const sel = view.state.selection.main;
  if (view.state.selection.ranges.length !== 1 || !sel.empty || sel.head !== from) return;
  view.dispatch({ selection: { anchor: from + length }, userEvent: "select" });
}

/** 結果を通知する。 */
function report(deps: AttachmentDeps, outcome: AttachmentOutcome): void {
  if (outcome.failed.length > 0) {
    deps.notify(
      "error",
      outcome.failed.length === 1
        ? `ファイルを保存できなかったため、リンクを挿入しませんでした：${outcome.failed[0].name}`
        : `${outcome.failed.length} 件のファイルを保存できなかったため、そのリンクを挿入しませんでした`,
      outcome.failed.map((f) => `${f.name}：${f.message}`),
    );
  }
  if (outcome.notInserted !== null && (outcome.saved.length > 0 || outcome.skipped.length > 0)) {
    const why: Record<NotInsertedReason, string> = {
      closed: "ノートが閉じられたため",
      "vault-changed": "ノート保管フォルダが切り替わったため",
      "read-only": "ノートが読み取り専用になったため",
      "invalid-range": "挿入する位置が見つからないため",
      "folder-changed": "ノートが別のフォルダへ保存されたため（画像は元のフォルダに保存しました）",
    };
    deps.notify("warning", `${why[outcome.notInserted]}、リンクを挿入しませんでした`, [
      ...outcome.saved.map((p) => `保存したファイル：${p}`),
      ...outcome.skipped.map((n) => `保存しなかったファイル：${n}`),
    ]);
  }
}

// ---- CodeMirror の拡張 ----

/**
 * 貼り付けとドロップを受け取る拡張（decorations.ts の一覧に入れる）。
 * deps は操作のたびに呼ぶ（既定はアプリのエディタ・IPC・通知）。
 */
export function attachmentInput(deps: () => AttachmentDeps = appAttachmentDeps): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const data = event.clipboardData;
      if (!data || view.state.readOnly) return false;
      // 文字列があれば既定の貼り付け（Excel のセルなど、画像と文字列の両方が入っている場合も文字列を優先する）
      if (data.getData("text/plain") !== "") return false;
      const meta = view.state.field(documentMeta, false);
      if (!meta) return false;
      const now = new Date();
      const files: IncomingFile[] = [];
      for (const file of Array.from(data.files)) {
        const ext = pastedImageExtension(file.type);
        if (ext !== null) files.push(incomingFromFile(file, pastedImageName(now, ext)));
      }
      if (files.length === 0) return false;
      event.preventDefault();
      const sel = view.state.selection.main;
      void insertAttachments(deps(), {
        docId: meta.docId,
        from: sel.from,
        to: sel.to,
        files,
        notePath: meta.path,
        userEvent: "input.paste",
        view,
      });
      return true;
    },
    drop(event, view) {
      const data = event.dataTransfer;
      if (!data || data.files.length === 0) return false; // 文字列のドラッグは既定の動作
      // ファイルは中身を文字列として挿入しない（CodeMirror の既定）。WebView にファイルを開かせない
      event.preventDefault();
      const meta = view.state.field(documentMeta, false);
      if (view.state.readOnly || !meta) return true;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
      const files = Array.from(data.files).map((f) => incomingFromFile(f));
      void insertAttachments(deps(), {
        docId: meta.docId,
        from: pos,
        to: pos,
        files,
        notePath: meta.path,
        userEvent: "input.drop",
        view,
      });
      return true;
    },
  });
}
