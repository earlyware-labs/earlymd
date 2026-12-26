// IME 変換中の判定（設計書 9.2）。
//
// 方式：
// 1. 「変換中」を状態（StateField）として持つ。ViewPlugin（インライン装飾）と
//    StateField（ブロック装飾）の両方が同じ状態を見て、更新を止める。
// 2. 変換中に入る：
//    (a) compositionstart で setComposing(true) を発行する（最初の compose の変更より前の
//        選択範囲の移動・更新も止めるため）。CodeMirror 自身の compositionstart の処理
//        （observer）はプラグインの handler より先に走るので、この時点で
//        view.compositionStarted は true になっている。effect だけの transaction で、
//        文書・選択範囲・装飾は変わらないので、IME の DOM は乱れない。
//    (b) 念のため、CodeMirror が IME 入力の変更に付ける userEvent
//        "input.type.compose"（"input.type.compose.start" を含む）でも true にする。
// 3. 変換中を抜ける：compositionend・blur の後、CodeMirror の composition が終わっている
//    （view.compositionStarted が false）ことを確かめてから、setComposing(false) を
//    次のタスクで発行する。確定の最後の変更にも ".compose" が付くことがあるので、
//    「状態は true なのに view は変換中でない」更新を見たら、そのつど終了を予約する
//    （compositionend を取りこぼしても自己回復する）。
// 4. 装飾側は、変換中は前回の装飾を changes で写像（map）するだけにし、計算し直さない。
//    setComposing(false) の transaction で、まとめて計算し直す。
// 5. 変換中に IME が処理せずに通したカーソル移動のキー（keyCode が 229 でないもの）は、既定の動作を止める
//    （imeCaretGuard。IM1）。CodeMirror は変換中のキーを拡張に渡さないので、DOM に直接付ける。Microsoft IME は、変換した後の → を、変換を開いたまま通す。ブラウザが
//    カーソルを変換の外へ動かすと、CodeMirror は変換が終わったとみなして変換の範囲の DOM を装飾どおりに
//    描き直し、変換中の文字の DOM が変わった Chromium は変換の範囲を失う（compositionend が来ず、次のキーで
//    同じ文字がもう一度入る。Q5 の 15-5）。
// 6. 押下が変換を確定させたか（composingAtPress。IM1）。Microsoft IME はマウスのボタンを押した時点で確定し、
//    compositionend → pointerdown → mousedown の順に届く（押下の timeStamp は OS の入力の時刻で、
//    compositionend より前）。compositionend が押下の時刻より後か、押下の時刻の COMMIT_PRESS_MS 前より後なら、
//    変換中の文字があった状態での押下とみなす。1 回の確定は 1 回の押下にだけ使う（次の押下は切り替わる）。チェックボックスは、その押下では切り替えない（Q5 の 2-4）。
import { StateEffect, StateField } from "@codemirror/state";
import type { Transaction } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import type { EditorView, ViewUpdate } from "@codemirror/view";

export const setComposing = StateEffect.define<boolean>();

/** IME 変換中なら true（compositionstart から変換終了の検出まで） */
export const imeComposing = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    if (tr.isUserEvent("input.type.compose")) value = true;
    for (const e of tr.effects) if (e.is(setComposing)) value = e.value;
    return value;
  },
});

/** この transaction で変換が終わった（装飾をまとめて作り直す契機）か */
export function compositionEnded(tr: Transaction): boolean {
  return tr.startState.field(imeComposing, false) === true && tr.state.field(imeComposing, false) === false;
}

/**
 * 押下が確定を起こしたとみなす幅（ミリ秒）：compositionend が押下の時刻より後か、押下の時刻のこの幅より前でなければ、
 * その押下が確定を起こしたとみなす。実機では、押下（OS の入力の時刻）が、それが起こした compositionend より 0.5 ms
 * ほど前。Enter などで確定した後の人の別の押下は、確定からこの幅より後になる。
 */
export const COMMIT_PRESS_MS = 20;

/** 変換の開始・終了を検出して setComposing を発行する */
export const imeWatcher = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | null = null;
    /** 最後の compositionend の timeStamp（無ければ null。方式の 6） */
    private lastEnd: number | null = null;
    /** lastEnd の確定を起こしたとみなした押下の timeStamp（まだ無ければ null） */
    private endPress: number | null = null;
    /** 変換中（compositionend の前）にあった押下の timeStamp。次の compositionend と結び付ける */
    private pendingPress: number | null = null;

    constructor(private readonly view: EditorView) {}

    /** compositionend を覚える（まだどの押下にも使っていない確定として） */
    ended(time: number): void {
      this.lastEnd = time;
      // 変換中に押下があれば、この確定はその押下のもの（押下の後に compositionend が来る IME）
      this.endPress = this.pendingPress;
      this.pendingPress = null;
    }

    /**
     * 変換中とみなした押下を、確定と結び付ける（別の押下に同じ確定を使わないため）。compositionend が既に来ていて
     * まだ使っていなければそれと、まだ来ていなければ次の compositionend と結び付ける。
     */
    pressWhileComposing(pressTime: number): void {
      if (this.view.compositionStarted) {
        this.pendingPress = pressTime;
        return;
      }
      if (this.lastEnd !== null && this.endPress === null && this.lastEnd >= pressTime - COMMIT_PRESS_MS) this.endPress = pressTime;
    }

    /** この押下が、最後の確定を起こしたか（方式の 6）。1 回の確定は 1 回の押下（同じ timeStamp）にだけ使う */
    pressCommitted(pressTime: number): boolean {
      if (this.lastEnd === null) return false;
      if (this.endPress !== null) return this.endPress === pressTime;
      if (this.lastEnd < pressTime - COMMIT_PRESS_MS) return false;
      this.endPress = pressTime;
      return true;
    }

    update(update: ViewUpdate): void {
      if (update.state.field(imeComposing) && !update.view.compositionStarted) this.scheduleEnd();
    }

    start(): void {
      if (this.timer !== null) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (!this.view.state.field(imeComposing)) this.view.dispatch({ effects: setComposing.of(true) });
    }

    scheduleEnd(): void {
      if (this.timer !== null) return;
      // update の中では dispatch できないので、次のタスクで行う。
      // compositionend 直後の確定の変更（マイクロタスクで反映される）より後になる。
      this.timer = setTimeout(() => {
        this.timer = null;
        const view = this.view;
        if (view.state.field(imeComposing) && !view.compositionStarted) {
          view.dispatch({ effects: setComposing.of(false) });
        }
      }, 0);
    }

    destroy(): void {
      if (this.timer !== null) clearTimeout(this.timer);
    }
  },
  {
    eventHandlers: {
      compositionstart() {
        this.start();
        return false;
      },
      compositionend(event) {
        this.ended(event.timeStamp);
        this.scheduleEnd();
        return false;
      },
      blur() {
        this.scheduleEnd();
        return false;
      },
    },
  },
);


/**
 * この押下（mousedown。1 回の押下に 1 回呼ぶ）の時点で、変換中の文字があったか。変換中か、この押下が最後の
 * 確定を起こした（compositionend が押下の時刻の COMMIT_PRESS_MS 前より後で、その確定をまだほかの押下に使っていない）
 * なら true。
 */
export function composingAtPress(view: EditorView, event: { readonly timeStamp: number }): boolean {
  const watcher = view.plugin(imeWatcher);
  if (view.compositionStarted || view.state.field(imeComposing, false)) {
    watcher?.pressWhileComposing(event.timeStamp);
    return true;
  }
  return watcher?.pressCommitted(event.timeStamp) ?? false;
}

/** 変換中に止めるカーソル移動のキー */
const CARET_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]);

/**
 * 変換中に IME が処理せずに通したカーソル移動のキーの既定の動作を止める（方式の 5）。IME が処理するキーは
 * keyCode 229（Process）で届き、ここでは触れない。変換していないときのキーにも触れない。
 * CodeMirror は変換中のキーの事件を拡張の handler に渡さない（InputState.ignoreDuringComposition）ので、
 * EditorView.domEventHandlers ではなく、編集領域の DOM に直接（捕捉の段階で）付ける。
 */
export const imeCaretGuard = ViewPlugin.fromClass(
  class {
    private readonly onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.isComposing || this.view.compositionStarted)) return;
      if (event.keyCode === 229 || !CARET_KEYS.has(event.key)) return;
      event.preventDefault();
    };

    constructor(private readonly view: EditorView) {
      view.contentDOM.addEventListener("keydown", this.onKeyDown, true);
    }

    destroy(): void {
      this.view.contentDOM.removeEventListener("keydown", this.onKeyDown, true);
    }
  },
);

export const imeExtension = [imeComposing, imeWatcher, imeCaretGuard];
