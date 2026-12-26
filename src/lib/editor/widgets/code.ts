// コードブロックの部品（D3、設計書 9.3・X-02）：開きの囲み（```言語名）の代わりに出す言語名のラベル。
// 色分けそのものは D1 の構成（setup.ts の codeLanguages と syntaxHighlighting）が行う。
import { WidgetType } from "@codemirror/view";

export class CodeLangWidget extends WidgetType {
  constructor(readonly lang: string) {
    super();
  }

  eq(other: CodeLangWidget): boolean {
    return other.lang === this.lang;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-lp-codelang";
    // 文字列は textContent で入れる（設計書 6.3）
    span.textContent = this.lang;
    return span;
  }

  ignoreEvent(): boolean {
    // クリックはエディタに渡し、囲みの行にカーソルを置けるようにする（記法表示に切り替わる）
    return false;
  }
}
