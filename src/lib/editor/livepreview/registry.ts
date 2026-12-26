// 装飾の登録口（設計書 9.1）。D2・D3 は装飾をここに登録するだけで動く。
//
// - インライン装飾：1 行の中で完結するもの。ViewPlugin が画面に見えている範囲だけ計算する。
// - ブロック装飾：行をまたいで置き換えるもの。StateField が文書全体について計算する。
//
// どちらも「どの構文ノードを対象にするか」と「そのノードに付ける装飾」を返すだけでよい。
// IME 変換中の更新停止・カーソル位置による記法表示の判定・ソース表示の切り替えは
// 共通部分（inlinePlugin.ts / blockField.ts / ime.ts）が受け持つ。
import { Facet, StateEffect, StateField } from "@codemirror/state";
import type { EditorState, Range } from "@codemirror/state";
import type { Decoration } from "@codemirror/view";
import type { SyntaxNodeRef } from "@lezer/common";

/** 装飾関数に渡す文脈 */
export interface DecorateContext {
  readonly state: EditorState;
  /**
   * 記法を表示すべきか（カーソルや選択範囲が触れているか）。
   * - インライン装飾：ノードがある「行」に選択範囲が触れていれば true
   * - ブロック装飾：ブロックの範囲に選択範囲が触れていれば true
   */
  readonly revealed: boolean;
  /**
   * インライン装飾だけ：いま計算している表示範囲（画面に見えている範囲の 1 つ）。
   * 長い段落・長い行のようにノードが表示範囲より大きいとき、装飾関数はこの範囲（と、範囲の境界をまたぐ要素）
   * だけを計算すればよい。ブロック装飾には渡さない（undefined）。
   */
  readonly visible?: { readonly from: number; readonly to: number };
}

export interface InlineDecorator {
  /** 識別名（デバッグ用） */
  readonly name: string;
  /** 対象の構文ノード名（@lezer/markdown のノード名） */
  readonly nodes: readonly string[];
  /**
   * 装飾を返す。行をまたぐ置き換え（replace）やブロック部品は返してはいけない
   * （CodeMirror の制約。ブロック装飾として登録すること）。
   */
  decorate(node: SyntaxNodeRef, ctx: DecorateContext): readonly Range<Decoration>[];
}

export interface BlockDecorator {
  readonly name: string;
  readonly nodes: readonly string[];
  /**
   * ブロックの範囲を返す（記法表示の判定に使う）。省略時はノードを含む行全体。
   */
  blockRange?(node: SyntaxNodeRef, state: EditorState): { from: number; to: number };
  decorate(
    node: SyntaxNodeRef,
    ctx: DecorateContext & { readonly from: number; readonly to: number },
  ): readonly Range<Decoration>[];
  /**
   * 省略できる。ブロックそのものは変わっていないのに、前に返した装飾（values）が今の状態では古くなったか
   * （例：表のセルの中の参照形式のリンクが、表の外の定義の変化で別の先を指すようになった。設計書 9.3.1 の 6）。
   * 文書か構文木が変わった transaction と IME の変換の終了で、使い回そうとしたブロックについて呼ばれ、
   * true なら decorate を呼び直す。軽く答えること（文書の変更のたびに、そのブロックの数だけ呼ばれる）。
   */
  isStale?(values: readonly Decoration[], state: EditorState): boolean;
}

/** インライン装飾の登録先。`inlineDecorators.of(decorator)` で登録する */
export const inlineDecorators = Facet.define<InlineDecorator>();

/** ブロック装飾の登録先。`blockDecorators.of(decorator)` で登録する */
export const blockDecorators = Facet.define<BlockDecorator>();

/**
 * ブロックを記法表示にしない口（TE1、設計書 9.3.2 の 2）。登録した関数のどれかが true を返すと、そのブロックは
 * 選択範囲が触れていても記法表示にしない（例：表のセルの中を編集している間の表）。答えが変わるときは、その
 * transaction に選択範囲を入れること（ブロック装飾は選択範囲が変わった transaction で記法表示かどうかを確かめ直す）。
 * 軽く答えること（ブロックの記法表示を確かめるたびに呼ばれる）。
 */
export const blockRevealGuards = Facet.define<(state: EditorState, from: number, to: number) => boolean>();

/** ソース表示（装飾をすべて外す）への切り替え（E-02） */
export const setSourceMode = StateEffect.define<boolean>();

export const sourceMode = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSourceMode)) value = e.value;
    return value;
  },
});

/** 装飾を強制的に作り直す（例：リンク先の存在情報が変わったとき） */
export const refreshDecorations = StateEffect.define<null>();
