// コードブロックのブロック装飾（D3、設計書 9.1・9.3、X-02）。
//
// - 行に背景の class を付ける（記法表示中も付けたまま。カーソルの出入りで行の高さが変わらないように）。
// - カーソルがブロックの外なら、開きの囲み（```言語名）を言語名のラベルに置き換え、閉じの囲みを隠す。
//   カーソルがブロックの中（囲みの行を含む）に入ったら、ブロック全体を記法表示にする。
// - 色分けは D1 の構成（言語名に応じた言語定義。未対応の言語は色分けなし）がそのまま行う。
// - Mermaid（```mermaid。MM1、設計書 9.3.3）：カーソルがブロックの外なら、ブロック全体（囲みの行を含む）を図の部品
//   （MermaidWidget）に置き換える。中に入ると、ほかのコードブロックと同じ記法表示にする。閉じていないブロックと、
//   引用（`>`）の中のブロックは描かず、普通のコードブロックとして表示する。
// - 数式は描画しない（X-04 は次版。実装計画 D4）。`$$…$$` は記法のまま（ここでは装飾しない）。
// - インデントのコードブロック（4 字下げ）は背景だけ付ける（隠す囲みが無い）。
import { Decoration, EditorView } from "@codemirror/view";
import type { EditorState, Range } from "@codemirror/state";
import type { SyntaxNodeRef } from "@lezer/common";
import type { BlockDecorator } from "../../livepreview";
import { CodeLangWidget } from "../../widgets/code";
import { MermaidWidget } from "../../widgets/mermaid";

const lineDecos = new Map<string, Decoration>();
function lineDeco(cls: string): Decoration {
  let d = lineDecos.get(cls);
  if (!d) {
    d = Decoration.line({ class: cls });
    lineDecos.set(cls, d);
  }
  return d;
}

const hide = Decoration.replace({});

function codeLines(state: EditorState, from: number, to: number): Range<Decoration>[] {
  const first = state.doc.lineAt(from).number;
  const last = state.doc.lineAt(to).number;
  const out: Range<Decoration>[] = [];
  for (let n = first; n <= last; n++) {
    const cls = ["cm-lp-codeblock"];
    if (n === first) cls.push("cm-lp-codeblock-begin");
    if (n === last) cls.push("cm-lp-codeblock-end");
    out.push(lineDeco(cls.join(" ")).range(state.doc.line(n).from));
  }
  return out;
}

/** 囲みの記号（CodeMark）を、開き・閉じの順に取り出す */
function codeMarks(node: SyntaxNodeRef): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (let c = node.node.firstChild; c; c = c.nextSibling) if (c.name === "CodeMark") out.push({ from: c.from, to: c.to });
  return out;
}

/** 図として描く言語名（Obsidian と同じく `mermaid` だけ。大文字・小文字は区別しない） */
export function isMermaidLang(lang: string): boolean {
  return lang.toLowerCase() === "mermaid";
}

/**
 * Mermaid のブロックなら、ブロック全体を図の部品に置き換える装飾を返す。描かないもの（言語が違う・閉じていない・
 * 引用の中）は null。
 */
function mermaidBlock(
  state: EditorState,
  lang: string,
  firstLine: { from: number; to: number; number: number },
  marks: readonly { from: number; to: number }[],
): Range<Decoration> | null {
  if (!isMermaidLang(lang) || marks.length < 2) return null;
  const open = marks[0];
  const close = marks[marks.length - 1];
  if (open === undefined || close === undefined) return null;
  const lastLine = state.doc.lineAt(close.from);
  if (lastLine.number <= firstLine.number) return null;
  // 囲みの前に字下げ以外の字（引用の `>`）があれば描かない（内容の行の `>` を外さないと図の文にならない）
  if (state.doc.sliceString(firstLine.from, open.from).trim() !== "") return null;
  const source = firstLine.number + 1 <= lastLine.number - 1
    ? state.doc.sliceString(state.doc.line(firstLine.number + 1).from, state.doc.line(lastLine.number - 1).to)
    : "";
  const widget = new MermaidWidget(source, state.facet(EditorView.darkTheme));
  return Decoration.replace({ widget, block: true }).range(firstLine.from, lastLine.to);
}

export const fencedCodeDecorator: BlockDecorator = {
  name: "fencedCode",
  nodes: ["FencedCode"],
  decorate(node, { state, revealed, from, to }) {
    const out = codeLines(state, from, to);
    if (revealed) return out;
    const marks = codeMarks(node);
    const open = marks[0];
    if (open === undefined) return out;
    const firstLine = state.doc.lineAt(open.from);
    const info = node.node.getChild("CodeInfo");
    const lang = info ? state.doc.sliceString(info.from, info.to).trim() : "";
    const mermaid = mermaidBlock(state, lang, firstLine, marks);
    if (mermaid !== null) return [mermaid];
    // 開きの囲み（行頭の字下げ・引用の `>` は残し、``` から行末まで）を言語名のラベルにする
    out.push(Decoration.replace({ widget: new CodeLangWidget(lang) }).range(open.from, firstLine.to));
    // 閉じの囲み。閉じていない（文書末まで続く）コードブロックには無いので、最後の行を隠さない
    const close = marks.length > 1 ? marks[marks.length - 1] : undefined;
    if (close !== undefined && state.doc.lineAt(close.from).number > firstLine.number) {
      const lastLine = state.doc.lineAt(close.from);
      out.push(hide.range(close.from, Math.max(close.to, lastLine.to)));
    }
    return out;
  },
};

export const indentedCodeDecorator: BlockDecorator = {
  name: "indentedCode",
  nodes: ["CodeBlock"],
  decorate(_node, { state, from, to }) {
    return codeLines(state, from, to);
  },
};
