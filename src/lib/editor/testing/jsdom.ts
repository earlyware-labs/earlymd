// jsdom で EditorView を動かすための準備（`// @vitest-environment jsdom` のテストからだけ使う）。
// jsdom に無い配置計算の API を、大きさ 0 を返すものとして補う。
import { ensureSyntaxTree } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";

/** jsdom に無い配置計算の API を補う。何度呼んでもよい。 */
export function patchLayoutApis(): void {
  const empty = (): DOMRect =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;
  const rects = (): DOMRectList => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = empty;
  Range.prototype.getClientRects = rects;
  Element.prototype.getClientRects = rects;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 10 ms 待ち、さらに、呼ぶ前に予約された setTimeout(0)（imeWatcher の変換終了の検出など）がすべて動いた後まで待つ。
 *
 * 10 ms 待つだけでは、先に予約した setTimeout(0) が動いた後になるとは限らない（TF1）。
 * Node は時計を遅延の値ごとの一覧に入れ、一覧どうしを「一覧の先頭の時計の期限」で並べ、1 つの一覧の中の期限の来た
 * 時計をまとめて動かす。CodeMirror のフォーカスの確かめ（updateForFocusChange。10 ms）のような古い 10 ms の時計が
 * 残っていて、その後に重い処理（部品の作り直し）があり、さらに CPU をもらえない間に両方の期限が過ぎると、後から
 * 予約したこの 10 ms の時計が、先に予約した setTimeout(0) より先に動く。
 * 同じ遅延の値の時計は同じ一覧に入り、予約した順に動くので、最後に setTimeout(0) を 1 回待てば、それより前に
 * 予約された setTimeout(0) はすべて動いている（実時間の長さには頼らない）。
 */
export async function tick(): Promise<void> {
  await wait(10);
  await wait(0);
}

/**
 * 構文解析を文末まで進め、空の transaction で装飾をその構文木で作り直す（TF1）。
 *
 * CodeMirror は、ノートを開いたとき・文書を変えたときの解析を実時間の上限（@codemirror/language の Work.Apply、20 ms）
 * までしか進めず、続きは裏で行う。重い PC では、開いた・変えた直後の構文木が文書の後ろ（表・タスクなど）まで届かない
 * ことがあるので、その後ろの装飾や構文木を確かめる前に呼ぶ。空の transaction は文書も履歴も変えない。
 */
export function parseToEnd(view: EditorView): void {
  if (!ensureSyntaxTree(view.state, view.state.doc.length, 5000)) throw new Error("構文解析が終わらない");
  view.dispatch({});
}
