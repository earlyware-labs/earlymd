// @vitest-environment jsdom
// IM1：IME の変換中のカーソル移動のキー（imeCaretGuard）と、押下が変換を確定させたかの判定（composingAtPress）。
// 事件の順は、本物の Microsoft IME で記録したものを再現する。
// - 15-5：変換した後の → は、keyCode 39・isComposing true の keydown として届き、compositionend は来ない
//   （変換は開いたまま）。既定の動作（ブラウザのカーソル移動）を止める
// - 2-4：ボタンの押下で確定する。compositionend → pointerdown → mousedown の順に届き、押下の timeStamp は
//   compositionend より前（OS の入力の時刻）。1 回の確定は 1 回の押下にだけ使う
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { COMMIT_PRESS_MS, composingAtPress, imeComposing } from ".";
import { imeExtension } from "./ime";
import { patchLayoutApis, tick } from "../testing/jsdom";

beforeAll(patchLayoutApis);

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  document.body.replaceChildren();
});

/** IME の拡張だけを入れた画面（キーの既定の動作を止めるのが imeCaretGuard だけになるように、キーの割り当てを入れない） */
function open(doc = "本文"): EditorView {
  view = new EditorView({ state: EditorState.create({ doc, extensions: [imeExtension] }), parent: document.body });
  return view;
}

/** timeStamp を決めた事件（jsdom の timeStamp は作った時刻なので、上書きする） */
function at<T extends Event>(ev: T, timeStamp: number): T {
  Object.defineProperty(ev, "timeStamp", { value: timeStamp });
  return ev;
}

function key(v: EditorView, init: KeyboardEventInit & { keyCode: number }, timeStamp?: number): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (timeStamp !== undefined) at(ev, timeStamp);
  // jsdom の KeyboardEvent は keyCode を初期化しないことがあるので、上書きする
  Object.defineProperty(ev, "keyCode", { value: init.keyCode });
  v.contentDOM.dispatchEvent(ev);
  return ev;
}

const compose = (v: EditorView, type: string, timeStamp = performance.now()): void => {
  v.contentDOM.dispatchEvent(at(new CompositionEvent(type, { bubbles: true, data: "会議" }), timeStamp));
};

/**
 * 本物の変換では、最初の変換中の入力の後 CodeMirror の InputState.composing が 1 以上になり、CodeMirror は
 * キーの事件を拡張の handler に渡さなくなる（ignoreDuringComposition）。jsdom では変換中の入力が起きないので、
 * 内部の値を直接その状態にする（rc9 の実機の記録では composing は 6）
 */
function composedOnce(v: EditorView): void {
  (v as unknown as { inputState: { composing: number } }).inputState.composing = 6;
}

describe("変換中に IME が通したカーソル移動のキー（15-5）", () => {
  it("変換中の → ← ↑ ↓ Home End PageUp PageDown（keyCode が 229 でない）は既定の動作を止める（CodeMirror がキーを拡張に渡さない状態でも）", () => {
    const v = open();
    compose(v, "compositionstart");
    composedOnce(v);
    expect(v.compositionStarted).toBe(true);
    for (const [k, code] of [["ArrowRight", 39], ["ArrowLeft", 37], ["ArrowUp", 38], ["ArrowDown", 40], ["Home", 36], ["End", 35], ["PageUp", 33], ["PageDown", 34]] as const) {
      expect(key(v, { key: k, keyCode: code, isComposing: true }).defaultPrevented, k).toBe(true);
    }
    // 変換は終わっていない（compositionend が来ていない）ので、変換中のまま
    expect(v.compositionStarted).toBe(true);
  });

  it("IME が処理するキー（keyCode 229 の Process）と、カーソル移動でないキーには触れない", () => {
    const v = open();
    compose(v, "compositionstart");
    composedOnce(v);
    expect(key(v, { key: "Process", keyCode: 229, isComposing: true }).defaultPrevented).toBe(false);
    expect(key(v, { key: "ArrowRight", keyCode: 229, isComposing: true }).defaultPrevented).toBe(false);
    expect(key(v, { key: "a", keyCode: 65, isComposing: true }).defaultPrevented).toBe(false);
  });

  it("isComposing が false でも、CodeMirror が変換中（compositionStarted）なら止める", () => {
    const v = open();
    compose(v, "compositionstart");
    composedOnce(v);
    expect(key(v, { key: "ArrowRight", keyCode: 39, isComposing: false }).defaultPrevented).toBe(true);
  });

  it("変換していないときのカーソル移動のキーには触れない（compositionend の後も）", async () => {
    const v = open();
    expect(key(v, { key: "ArrowRight", keyCode: 39 }).defaultPrevented).toBe(false);
    compose(v, "compositionstart");
    compose(v, "compositionend");
    await tick();
    expect(v.compositionStarted).toBe(false);
    expect(v.state.field(imeComposing)).toBe(false);
    expect(key(v, { key: "ArrowRight", keyCode: 39, isComposing: false }).defaultPrevented).toBe(false);
  });
});

describe("押下が変換を確定させたか（2-4）", () => {
  it("変換中の押下（compositionend がまだ来ていない）は true", () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    expect(composingAtPress(v, { timeStamp: 1500 })).toBe(true);
  });

  it("compositionend → mousedown の順で、押下の timeStamp が compositionend より前：変換の終了の検出の前でも後でも true", async () => {
    for (const detectedFirst of [false, true]) {
      const v = open();
      compose(v, "compositionstart", 1000);
      compose(v, "compositionend", 2000.5);
      if (detectedFirst) {
        // 変換の終了の検出（setTimeout(0)）が先に走った後（rc9 で切り替わっていた時機）
        await tick();
        expect(v.compositionStarted).toBe(false);
        expect(v.state.field(imeComposing)).toBe(false);
      }
      expect(composingAtPress(v, { timeStamp: 2000 }), String(detectedFirst)).toBe(true);
      view?.destroy();
    }
  });

  it("確定の直前にキー（Space など）を押していても、押下による確定を見分ける", async () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    key(v, { key: "Process", keyCode: 229, isComposing: true }, 1980);
    compose(v, "compositionend", 2000.5);
    await tick();
    expect(composingAtPress(v, { timeStamp: 2000 })).toBe(true);
  });

  it("1 回の確定は 1 回の押下にだけ使う：確定を起こした押下の後の、別の押下は false", async () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    compose(v, "compositionend", 2000.5);
    await tick();
    expect(composingAtPress(v, { timeStamp: 2000 })).toBe(true);
    // 同じ押下（同じ timeStamp）をもう一度問われても同じ答え
    expect(composingAtPress(v, { timeStamp: 2000 })).toBe(true);
    // 確定の幅の中でも、別の押下には使わない
    expect(composingAtPress(v, { timeStamp: 2010 })).toBe(false);
    expect(composingAtPress(v, { timeStamp: 2080 })).toBe(false);
  });

  it("確定を起こした押下が変換の終了の検出より前（imeComposing が true）でも、その確定を別の押下には使わない", async () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    compose(v, "compositionend", 2000.5);
    expect(v.state.field(imeComposing)).toBe(true);
    expect(composingAtPress(v, { timeStamp: 2000 })).toBe(true);
    await tick();
    expect(composingAtPress(v, { timeStamp: 2010 })).toBe(false);
  });

  it("compositionend が遅れて届いても、確定を起こした押下の後の別の押下は false", async () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    compose(v, "compositionend", 2150);
    expect(composingAtPress(v, { timeStamp: 2000 })).toBe(true);
    await tick();
    expect(composingAtPress(v, { timeStamp: 2080 })).toBe(false);
  });

  it("押下の後に compositionend が来る IME：その押下と確定を結び付け、次の押下は false", async () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    composedOnce(v);
    expect(composingAtPress(v, { timeStamp: 2000 })).toBe(true);
    compose(v, "compositionend", 2001);
    await tick();
    expect(composingAtPress(v, { timeStamp: 2010 })).toBe(false);
  });

  it("キー（Enter）で確定した後の押下は、すぐ（COMMIT_PRESS_MS より後）でも false", async () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    key(v, { key: "Process", keyCode: 229, isComposing: true }, 1996);
    compose(v, "compositionend", 2000);
    await tick();
    expect(composingAtPress(v, { timeStamp: 2000 + COMMIT_PRESS_MS + 1 })).toBe(false);
    expect(composingAtPress(v, { timeStamp: 2050 })).toBe(false);
  });

  it("compositionend の timeStamp が押下より遅れて届いても（画面が忙しいとき）、その押下は確定を起こしたとみなす", async () => {
    const v = open();
    compose(v, "compositionstart", 1000);
    compose(v, "compositionend", 2150);
    await tick();
    expect(composingAtPress(v, { timeStamp: 2000 })).toBe(true);
  });

  it("変換したことがなければ false", () => {
    const v = open();
    expect(composingAtPress(v, { timeStamp: 10 })).toBe(false);
  });
});
