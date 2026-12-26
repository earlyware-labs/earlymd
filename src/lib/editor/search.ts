// ノート内の検索・置換（設計書 9.5、E-05）。CodeMirror 標準の検索パネルを日本語化して使う。
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import type { Extension } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import type { EditorView } from "@codemirror/view";

/**
 * 画面に出る英語の文言の日本語訳（EditorState.phrases）。
 * 検索パネルのほか、@codemirror/view・commands・language が出す文言も含める。
 */
export const japanesePhrases: Readonly<Record<string, string>> = {
  // @codemirror/search
  Find: "検索",
  Replace: "置換",
  next: "次へ",
  previous: "前へ",
  all: "すべて選択",
  "match case": "大文字・小文字を区別",
  regexp: "正規表現",
  "by word": "単語単位",
  replace: "置換",
  "replace all": "すべて置換",
  close: "閉じる",
  "current match": "現在の一致",
  "replaced $ matches": "$ 件を置換しました",
  "replaced match on line $": "$ 行目の一致を置換しました",
  "on line": "行目",
  "Go to line": "移動先の行",
  go: "移動",
  // @codemirror/view・commands・language
  "Control character": "制御文字",
  "Selection deleted": "選択範囲を削除しました",
  "folded code": "折りたたんだ部分",
  unfold: "展開",
  to: "～",
};

/**
 * 置換のためにパネルを開く（Ctrl+H。設計書 12.2）。検索パネルを開き、置換の欄にフォーカスする。
 * 読み取り専用のノートではパネルに置換の欄が無いので、検索の欄のまま（CodeMirror の既定）。
 */
export function openReplacePanel(view: EditorView): boolean {
  openSearchPanel(view);
  const field = view.dom.querySelector<HTMLInputElement>(".cm-search input[name=replace]");
  if (field) {
    field.focus();
    field.select();
  }
  return true;
}

/** 検索・置換（Ctrl+F でパネルを開く。Ctrl+H は置換の欄から。置換もパネルの中で行う）と日本語の文言。 */
export function noteSearch(): Extension {
  return [
    EditorState.phrases.of(japanesePhrases),
    search({ top: true }),
    highlightSelectionMatches(),
    keymap.of([{ key: "Mod-h", run: openReplacePanel, scope: "editor search-panel", preventDefault: true }, ...searchKeymap]),
  ];
}
