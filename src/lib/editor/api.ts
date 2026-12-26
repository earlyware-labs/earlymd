/**
 * エディタ操作の API（契約は docs/contracts/frontend.md 3 章）。
 *
 * E レーン（画面・保存・リンク操作）は、CodeMirror に直接触らず、この API だけでエディタを操作する。
 * 本物の実装は D1 が作る（src/lib/editor/ の CodeMirror 部分）。それまでは stub.ts の仮実装を使う。
 *
 * 位置の約束：
 * - 「文書」とは、エディタが持つ本文（改行は LF 1 文字に揃えたもの）。getText が返す文字列。
 * - 文書上の位置（from・to・offset）は、getText の文字列の UTF-16 の位置（0 始まり）。
 * - 行番号・列番号は 1 始まり。列は UTF-16 の位置で数える。
 * - IPC では文字位置をやり取りしない（設計書 7 章）。IPC の「行番号と一致文字列」から文書上の位置を求めるのは呼び出し側（E3）。
 */
import type { ChangeSet, Extension } from "@codemirror/state";
import type { DocId } from "../stores/tabs.svelte";
import type { VaultPath } from "../ipc/generated/contract";

export type { DocId };

/** 文書を書き換える 1 つの編集。from〜to（文書上の位置）を insert に置き換える。 */
export interface TextEdit {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
  /**
   * 書き換える前に from〜to にあるはずの文字列。省略しなければ、1 つでも一致しない編集があると
   * どの編集も当てはめずに "mismatch" を返す（リンクの書き換えで、別の内容を壊さないため）。
   */
  readonly expect?: string;
}

export interface ApplyEditsOptions {
  /** 元に戻すの履歴に付ける操作名（CodeMirror の userEvent）。既定は "input.api"。 */
  readonly userEvent?: string;
}

/**
 * applyEdits の結果。
 * - ok：1 つの transaction として当てはめた（元に戻す 1 回で戻る）
 * - not-open：その docId のノートを開いていない
 * - read-only：読み取り専用で開いている
 * - composing：IME で変換中なので当てはめなかった（composition イベントの終了を待ってもう一度呼ぶ）
 * - mismatch：expect と一致しない編集があった（何も当てはめていない）
 * - invalid-range：範囲が文書の外、または編集の範囲が重なっている
 */
export type ApplyEditsResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "not-open" | "read-only" | "composing" | "mismatch" | "invalid-range" };

/** 移動先。reveal に渡す。 */
export type RevealTarget =
  /** 行の先頭へ移動する（行番号は 1 始まり。範囲の外なら最後の行）。 */
  | { readonly line: number }
  /** 範囲を選択して見える位置へスクロールする（to を省略するとカーソルを置くだけ）。 */
  | { readonly from: number; readonly to?: number };

/** アウトラインの 1 項目（エディタの構文木から作る。E5 のアウトライン、E7 の見出しへの移動に使う）。 */
export interface OutlineItem {
  /** 1〜6 */
  readonly level: number;
  /** 見出しの文字列（`#` と前後の空白を除いたもの） */
  readonly text: string;
  /** 見出しの行（1 始まり） */
  readonly line: number;
  /** 見出しの先頭の文書上の位置 */
  readonly from: number;
}

/** カーソルの位置（ステータスバーの「行 12, 列 4」に使う）。 */
export interface CursorInfo {
  readonly line: number;
  readonly column: number;
}

/**
 * 変更の出どころ。
 * - user：利用者の入力（貼り付け・チェックボックス・画像の挿入など、D レーンの操作を含む）
 * - api：applyEdits による変更（リンクの書き換えなど）
 * - reload：replaceDocument による差し替え（E6 が自分で呼ぶので、版番号を増やさない）
 */
export type ChangeOrigin = "user" | "api" | "reload";

/** エディタからの通知。 */
export type EditorEvent =
  /**
   * 文書が変わった。changes は変更前の文書に対する CodeMirror の ChangeSet（E6 が合成して保存に使う。設計書 8.1）。
   * 前面に出ていないノートの変更（applyEdits）でも通知する。
   */
  | { readonly type: "change"; readonly docId: DocId; readonly origin: ChangeOrigin; readonly changes: ChangeSet }
  /** IME の変換に入った・抜けた（E6 は変換中の保存を延期し、抜けたら待ち時間を数え直す。設計書 8.2）。 */
  | { readonly type: "composition"; readonly docId: DocId; readonly composing: boolean }
  /** 前面のノートのカーソルが動いた。 */
  | { readonly type: "cursor"; readonly docId: DocId; readonly cursor: CursorInfo }
  /** アウトラインが変わった（構文解析が進んだときを含む）。 */
  | { readonly type: "outline"; readonly docId: DocId }
  /** 前面に出ているノートが変わった（showDocument、closeDocument による）。 */
  | { readonly type: "shown"; readonly docId: DocId | null };

export type EditorListener = (event: EditorEvent) => void;
export type Unsubscribe = () => void;

/** ノートを開くときの内容。 */
export interface OpenDocumentInit {
  /** 本文。改行コードはそのままでよい（エディタが LF に揃えて持つ）。BOM は含めない。 */
  readonly text: string;
  readonly path: VaultPath;
  readonly readOnly: boolean;
}

/** 読み込み直した内容（replaceDocument に渡す）。 */
export interface ReloadInit {
  /** 本文。改行コードはそのままでよい。BOM は含めない。 */
  readonly text: string;
  /** 読み込み直した結果、読み取り専用で開くか（編集できる⇔読み取り専用の両方向に切り替わりうる）。 */
  readonly readOnly: boolean;
}

/** リンクの種類（設計書 11.2）。 */
export type LinkKind = "wiki" | "embed" | "markdown" | "external";

/** エディタ上のリンク（D2 が見つけ、E7 が解釈する）。 */
export interface EditorLink {
  readonly kind: LinkKind;
  /**
   * リンク先の文字列（`#見出し` と `|表示名` を除いたもの）。markdown・external は、Markdown のエスケープ（`\(`）と
   * 文字参照（`&amp;`・`&#35;`）を解いたもの（Rust の索引の dest_url と同じ）。`%XX` は解かない（URL デコードは E7）。
   * 参照形式（`[表示][id]`・`[表示][]`・`[表示]`）は定義のリンク先。
   */
  readonly target: string;
  /** `#` 以降の見出し（無ければ null）。 */
  readonly heading: string | null;
  /** リンク全体の文書上の範囲。 */
  readonly from: number;
  readonly to: number;
}

/** リンクの表示分け（L-04）。 */
export type LinkStatus = "exists" | "missing" | "unknown";

/**
 * E レーンが D レーンのエディタに渡すもの（エディタを作るときに 1 回だけ渡す）。
 * D レーンはこれを呼ぶだけで、中身（リンク解決・ファイル操作）には立ち入らない。
 */
export interface EditorHooks {
  /** 【E7】リンクがクリックされた（D2 がクリックを検出して呼ぶ）。 */
  readonly onLinkActivate: (docId: DocId, link: EditorLink, event: { readonly ctrlKey: boolean }) => void;
  /**
   * 【E7】リンクの表示分け（存在・未作成）。D2 が装飾を作るときに同期的に呼ぶので、キャッシュだけを見て即座に返す。
   * キャッシュが更新されたら E7 が refreshDecorations を呼ぶ。
   */
  readonly linkStatus: (docId: DocId, link: EditorLink) => LinkStatus;
  /** 【E7】`[[` の補完など、E レーンが足す CodeMirror の拡張（設定に 1 回だけ入れる）。 */
  readonly extensions: readonly Extension[];
  /**
   * 【E1】開いている Vault のフォルダの絶対パス（開いていなければ null）。D3 が画像の URL（asset プロトコル）を
   * 作るときに呼ぶ（契約 3.5）。呼んだ時点の値を返すこと（Vault の切り替えに追従する）。
   */
  readonly vaultRoot: () => string | null;
}

/**
 * エディタ操作の API。
 *
 * 1 つの画面（EditorView）で、開いているノートごとの状態（EditorState。本文・選択範囲・元に戻すの履歴）を
 * 切り替えて表示する。前面に出ていないノートも状態は保たれ、getText・applyEdits・getOutline が使える。
 */
export interface EditorController {
  /** 【E1】エディタを画面の要素に取り付ける。戻り値を呼ぶと外す。 */
  mount(parent: HTMLElement): Unsubscribe;

  /** 【E1】ノートを開く（状態を作る）。前面には出さない。既に開いていれば何もしない。 */
  openDocument(docId: DocId, init: OpenDocumentInit): void;
  /** 【E1】ノートを前面に出す（タブの切り替え）。開いていなければ何もしない。 */
  showDocument(docId: DocId): void;
  /** 【E1】ノートを閉じる（状態を捨てる）。未保存の確認は呼び出し側が先に済ませる。 */
  closeDocument(docId: DocId): void;
  hasDocument(docId: DocId): boolean;
  /** 前面に出ているノート。 */
  readonly shownDocId: DocId | null;

  /** 未保存の本文を取り出す（改行は LF）。開いていなければ null。 */
  getText(docId: DocId): string | null;
  /**
   * 【E7・E9・E6 など】編集を当てはめる。1 回の呼び出しは 1 つの transaction（元に戻す 1 回で戻る）。
   * 各編集の位置は、どれも呼び出す前の文書に対する位置で書く（互いに重ならないこと）。
   */
  applyEdits(docId: DocId, edits: readonly TextEdit[], options?: ApplyEditsOptions): ApplyEditsResult;
  /**
   * 【E6】本文と読み取り専用かどうかを差し替える（外部で変更された内容の読み込み）。カーソル位置はできるだけ保つ。
   * 元に戻すの履歴は消す。origin "reload" の change を通知する。読み取り専用は本文の差し替えより先に切り替える。
   * IME 変換中でも差し替える（変換は打ち切る）。
   */
  replaceDocument(docId: DocId, init: ReloadInit): void;
  /**
   * 【relocate.ts だけが呼ぶ】ノートのパスを付け替える（D レーンが相対パスの画像を表示し直すため）。
   * E6・E8 は beginMove・beginSaveAs（relocate.ts）を使う。
   */
  setDocumentPath(docId: DocId, path: VaultPath): void;

  /** 【E3・E5・E7】ノートの指定位置へ移動する（前面に出し、カーソルを置き、見える位置へスクロールしてフォーカスする）。 */
  reveal(docId: DocId, target: RevealTarget): boolean;
  /** 前面のノートのカーソル位置。前面のノートが無ければ null。 */
  getCursor(): CursorInfo | null;
  /** ノートのアウトライン（見出しの一覧）。開いていなければ null。 */
  getOutline(docId: DocId): readonly OutlineItem[] | null;
  /** ノートが IME で変換中か（変換中に入れるのは前面のノートだけ）。 */
  isComposing(docId: DocId): boolean;

  /** 【E1】ソース表示（装飾をすべて外す）を切り替える（Ctrl+E。E-02）。 */
  setSourceMode(on: boolean): void;
  readonly sourceMode: boolean;
  /** 【E7】リンクの表示分けなど、外の情報が変わったので装飾を作り直させる。 */
  refreshDecorations(): void;
  /** 【E1】前面のノートにフォーカスを移す。 */
  focus(): void;

  /** 通知を受け取る。 */
  subscribe(listener: EditorListener): Unsubscribe;
}
