// チェックボックス（D5。設計書 9.3、要求 X-01）。
//
// GFM のタスクリストの項目（`- [ ]` / `- [x]`。`*`・`+`・番号付き、引用やネストの中を含む）を、
// ライブプレビューでチェックボックスとして表示する。どこがタスクかは @lezer/markdown の TaskList 拡張の
// 構文木（ListItem > Task > TaskMarker）だけで決めるので、コードブロックの中などの `[ ]` は対象にならない。
//
// クリックすると、`[ ]` と `[x]` の中の 1 文字だけを書き換える（` ` → `x`、`x`・`X` → ` `）。
// - 1 回の transaction で、元に戻すの履歴でも独立した 1 回（Ctrl+Z 1 回で戻る）
// - 読み取り専用のノート（EditorState.readOnly）では書き換えない
// - IME 変換中は何もしない（設計書 9.2）。変換を確定させた押下（Microsoft IME はボタンを押した時点で確定し、
//   compositionend が mousedown より先に届く）でも切り替えない（composingAtPress。IM1）
// - 変更の出どころは user（契約 3.3：D レーンのチェックボックスは利用者の入力）
//
// 表示は 9.1 の規則に従う：カーソルのある行（記法表示中）は原文のまま、それ以外の行で部品に置き換える。
import { syntaxTree } from "@codemirror/language";
import { isolateHistory } from "@codemirror/commands";
import { Transaction } from "@codemirror/state";
import type { EditorState, Extension, Range, TransactionSpec } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { composingAtPress, imeComposing, inlineDecorators } from "../livepreview";
import type { InlineDecorator } from "../livepreview";

/** 部品の class（テスト・見た目の確認で使う）。 */
export const TASK_CLASS = "cm-lp-task";

/** チェックボックスの書き換えに付ける userEvent。 */
export const TOGGLE_USER_EVENT = "input.toggle.task";

/** TaskMarker（`[ ]` の 3 文字）の中の文字が「完了」か。`x` と `X` を完了とみなす。 */
function isChecked(mark: string): boolean {
  return mark === "x" || mark === "X";
}

/** 位置 from から始まる TaskMarker（構文木の上で本当にタスクリストの項目であるもの）。 */
function markerAt(state: EditorState, from: number): SyntaxNode | null {
  let found: SyntaxNode | null = null;
  syntaxTree(state).iterate({
    from,
    to: from + 1,
    enter(node) {
      if (found) return false;
      if (node.name === "TaskMarker" && node.from === from && node.to - node.from === 3) {
        if (node.node.parent?.name === "Task") found = node.node;
      }
      return undefined;
    },
  });
  return found;
}

/**
 * 位置 from から始まるタスクの記号を切り替える変更。切り替えられないとき（タスクでない・読み取り専用・
 * IME 変換中・中の文字が想定外）は null。中の 1 文字だけを書き換え、ほかは変えない。
 */
export function toggleTaskSpec(state: EditorState, markerFrom: number): TransactionSpec | null {
  if (state.readOnly) return null;
  if (state.field(imeComposing, false)) return null;
  const marker = markerAt(state, markerFrom);
  if (!marker) return null;
  const text = state.doc.sliceString(marker.from, marker.to);
  if (text[0] !== "[" || text[2] !== "]") return null;
  const mark = text[1];
  if (mark !== " " && !isChecked(mark)) return null;
  const pos = marker.from + 1;
  return {
    changes: { from: pos, to: pos + 1, insert: isChecked(mark) ? " " : "x" },
    annotations: [Transaction.userEvent.of(TOGGLE_USER_EVENT), isolateHistory.of("full")],
  };
}

/** 画面のタスクを切り替える。書き換えたら true。 */
export function toggleTask(view: EditorView, markerFrom: number): boolean {
  if (view.compositionStarted) return false;
  const spec = toggleTaskSpec(view.state, markerFrom);
  if (!spec) return false;
  view.dispatch(spec);
  return true;
}

class CheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    /** 部品の先頭から TaskMarker の先頭までの文字数（`- ` を一緒に隠すときは 2 など） */
    readonly markerOffset: number,
    /** 読み取り専用のノートか（見た目だけ。書き換えの可否は toggleTaskSpec が決める） */
    readonly readOnly: boolean,
  ) {
    super();
  }

  eq(other: CheckboxWidget): boolean {
    return other.checked === this.checked && other.markerOffset === this.markerOffset && other.readOnly === this.readOnly;
  }

  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("span");
    box.className = this.checked ? `${TASK_CLASS} ${TASK_CLASS}-checked` : TASK_CLASS;
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(this.checked));
    if (this.readOnly) box.setAttribute("aria-disabled", "true");
    // 押した時点でカーソルを動かさず（行が記法表示に変わらないように）、その場で書き換える
    box.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      // 変換中の文字があった状態での押下は、確定だけにして切り替えない（設計書 9.2）
      if (composingAtPress(view, event)) return;
      const start = view.posAtDOM(box, 0);
      toggleTask(view, start + this.markerOffset);
    });
    return box;
  }

  /** 部品の中のイベントはエディタに渡さない（クリックで選択範囲を動かさない）。 */
  ignoreEvent(): boolean {
    return true;
  }
}

const markerSource = Decoration.mark({ class: "cm-lp-mark" });
const doneLine = Decoration.line({ class: "cm-lp-task-done" });

/**
 * タスクリストの記号をチェックボックスに置き換える。`-`・`*`・`+` のリストでは記号と後ろの空白も一緒に
 * 隠し（D2 の listMarkDecorator はタスクの記号を `•` にせず、ここに任せている）、番号付きは番号を残す。
 */
export const taskCheckboxDecorator: InlineDecorator = {
  name: "taskCheckbox",
  nodes: ["TaskMarker"],
  decorate(node, { state, revealed }) {
    const marker = node.node;
    if (marker.parent?.name !== "Task" || marker.to - marker.from !== 3) return [];
    const doc = state.doc;
    const text = doc.sliceString(marker.from, marker.to);
    const mark = text[1];
    if (text[0] !== "[" || text[2] !== "]" || (mark !== " " && !isChecked(mark))) return [];
    const checked = isChecked(mark);
    const line = doc.lineAt(marker.from);
    const out: Range<Decoration>[] = [];
    if (checked) out.push(doneLine.range(line.from));
    if (revealed) {
      out.push(markerSource.range(marker.from, marker.to));
      return out;
    }
    let from = marker.from;
    const listMark = marker.parent.parent?.getChild("ListMark");
    if (listMark && listMark.from >= line.from && listMark.to <= marker.from) {
      const bulletText = doc.sliceString(listMark.from, listMark.to);
      const between = doc.sliceString(listMark.to, marker.from);
      if ((bulletText === "-" || bulletText === "*" || bulletText === "+") && /^[ \t]+$/.test(between)) {
        from = listMark.from;
      }
    }
    const widget = new CheckboxWidget(checked, marker.from - from, state.readOnly);
    out.push(Decoration.replace({ widget }).range(from, marker.to));
    return out;
  },
};

// 選択は留紺の面に胡粉の印（ダークは胡粉の面に留紺の印。DS1）
const primary = "var(--primary, #1b2a4a)";
const onPrimary = "var(--on-primary, #fffffc)";
const muted = "var(--muted, #727171)";
const disabled = "var(--disabled-fg, #91989f)";

/** チェックボックスの見た目（画像・フォントは読み込まない。設計書 6.1）。 */
const checkboxTheme = EditorView.theme({
  [`.${TASK_CLASS}`]: {
    display: "inline-block",
    boxSizing: "border-box",
    // チェックボックス：18px（本文 16px の 1.125 倍）・枠 1.5px・角丸 4px。文字との間は 8px（アイコンと文字の間。DS3）
    width: "1.125em",
    height: "1.125em",
    marginRight: "0.5em",
    verticalAlign: "-0.2em",
    border: `1.5px solid ${muted}`,
    borderRadius: "4px",
    cursor: "pointer",
    position: "relative",
  },
  [`.${TASK_CLASS}-checked`]: { backgroundColor: primary, borderColor: primary },
  // チェックの印（枠線で描く）
  [`.${TASK_CLASS}-checked::after`]: {
    content: '""',
    position: "absolute",
    left: "28%",
    top: "8%",
    width: "30%",
    height: "58%",
    border: `solid ${onPrimary}`, // 塗りつぶし（primary）の上で見える色（FX1）
    borderWidth: "0 2px 2px 0",
    transform: "rotate(45deg)",
  },
  // 無効（読み取り専用）は透過でなく無効の色で出す（DS1）
  [`.${TASK_CLASS}[aria-disabled="true"]`]: { cursor: "default", borderColor: disabled },
  [`.${TASK_CLASS}-checked[aria-disabled="true"]`]: { backgroundColor: disabled },
  ".cm-lp-task-done": { color: muted },
});

/** チェックボックスの拡張（decorations.ts が入れる）。 */
export function taskCheckboxes(): Extension {
  return [inlineDecorators.of(taskCheckboxDecorator), checkboxTheme];
}
