// 構文解析の失敗を閉じ込める包み（F1）。
//
// @lezer/markdown は、強調の記号が深く入れ子になる行（`*` を数万個並べた行など）で、構文木を書き出す
// 再帰が深くなりすぎてスタックあふれ（RangeError）を起こす。構文解析は EditorState の作成・各
// transaction・裏の解析（ParseWorker）・ensureSyntaxTree のどこでも走り、どれも例外を受け止めない。
// そのため、例外がノートを開く処理（openDocument）や入力の transaction を壊していた（Q2）。
//
// ここでは解析器を包み、解析が例外を投げたら、その解析を打ち切って「子の無い文書のノード 1 つ」の
// 構文木を返す。構文木が空なので、強調・見出し・ブロックなどの装飾は付かず、本文はそのまま表示される
// （装飾なしの表示）。本文・保存は構文木と関係しない（保存は ChangeSet で行う。設計書 8.1）ので、
// 編集してもデータは変わらない。次の解析（編集の後）はもう一度ふつうに試す（原因の記号を消せば戻る）。
import { NodeType, Parser, Tree } from "@lezer/common";
import type { Input, PartialParse, TreeFragment } from "@lezer/common";

/** 解析に失敗したときに呼ぶ関数（同じ文書で何度も呼ばれうる）。 */
export type ParseFailureHandler = (error: unknown) => void;

/** 解析に失敗したときに返した、子の無い代わりの構文木（F1） */
const fallbackTrees = new WeakSet<Tree>();

/**
 * 解析の失敗の代わりの構文木か。この木は前の解析結果として使えるブロックを持たないので、構文木の差分で
 * 更新するもの（ブロック装飾・参照の定義・アウトライン）は、この木へ移るとき・この木から戻るときに文書全体を
 * 作り直す（treeDiff.ts）。
 */
export function isFallbackTree(tree: Tree): boolean {
  return fallbackTrees.has(tree);
}

class SafeParse implements PartialParse {
  #failed = false;
  #stoppedAt: number | null = null;

  constructor(
    private readonly inner: PartialParse,
    private readonly top: NodeType,
    private readonly length: number,
    private readonly onFailure: ParseFailureHandler,
  ) {}

  advance(): Tree | null {
    if (this.#failed) return this.#flat();
    try {
      return this.inner.advance();
    } catch (error) {
      this.#failed = true;
      this.onFailure(error);
      return this.#flat();
    }
  }

  #flat(): Tree {
    const tree = new Tree(this.top, [], [], this.length);
    fallbackTrees.add(tree);
    return tree;
  }

  get parsedPos(): number {
    return this.#failed ? this.length : this.inner.parsedPos;
  }

  stopAt(pos: number): void {
    this.#stoppedAt = pos;
    if (!this.#failed) this.inner.stopAt(pos);
  }

  get stoppedAt(): number | null {
    return this.#failed ? null : (this.inner.stoppedAt ?? this.#stoppedAt);
  }
}

class SafeParser extends Parser {
  constructor(
    private readonly inner: Parser,
    private readonly top: NodeType,
    private readonly onFailure: ParseFailureHandler,
  ) {
    super();
  }

  createParse(
    input: Input,
    fragments: readonly TreeFragment[],
    ranges: readonly { from: number; to: number }[],
  ): PartialParse {
    const first = ranges[0];
    const last = ranges[ranges.length - 1];
    const length = first && last ? last.to - first.from : input.length;
    // 解析の準備（createParse）が投げた場合も、空の構文木を返す解析にする
    let inner: PartialParse;
    try {
      inner = this.inner.createParse(input, fragments, ranges);
    } catch (error) {
      inner = failing(error);
    }
    return new SafeParse(inner, this.top, length, this.onFailure);
  }
}

/** advance で必ず error を投げる解析（createParse の失敗を SafeParse で同じように扱うため）。 */
function failing(error: unknown): PartialParse {
  return {
    advance(): Tree | null {
      throw error;
    },
    parsedPos: 0,
    stopAt(): void {},
    stoppedAt: null,
  };
}

/**
 * 解析器 `inner` を包み、解析の例外を受け止める解析器を返す。`top` は失敗したときに返す構文木の
 * ノードの種類（inner の最上位のノード。言語のデータ・折りたたみなどの性質をそのまま持つ）。
 */
export function safeParser(inner: Parser, top: NodeType, onFailure: ParseFailureHandler): Parser {
  return new SafeParser(inner, top, onFailure);
}
