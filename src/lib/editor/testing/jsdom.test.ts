// @vitest-environment jsdom
// 試験の部品（testing/jsdom.ts）の確かめ（TF1）。
// - tick()：呼ぶ前に予約された setTimeout(0) が、遅延の値の違う古い時計があっても、すべて動いた後に終わる
// - parseToEnd()：開いた直後の解析が実時間の上限で途中までだったときも、構文木と装飾を文末まで揃える
import { syntaxTree } from "@codemirror/language";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createCodeMirrorController } from "../codemirror";
import { noopEditorHooks } from "../hooks";
import { parseToEnd, patchLayoutApis, tick } from "./jsdom";

beforeAll(patchLayoutApis);
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) c();
  document.body.replaceChildren();
});

describe("tick()", () => {
  it("先に予約された setTimeout(0) の後に終わる（古い 10 ms の時計があり、その後に同期の処理が続いても）", async () => {
    // 同期の処理を真似る（実時間を進める）
    const busy = (ms: number): void => {
      const t = performance.now();
      while (performance.now() - t < ms) {
        /* 重い処理 */
      }
    };
    for (let i = 0; i < 10; i++) {
      setTimeout(() => {}, 10); // CodeMirror の updateForFocusChange と同じ遅延の、古い時計
      busy(12);
      let ran = false;
      setTimeout(() => {
        ran = true;
      }, 0);
      const done = tick();
      busy(12); // CPU をもらえない間（両方の時計の期限を過ぎさせる）
      await done;
      expect(ran, `${i} 回目`).toBe(true);
    }
  });
});

describe("parseToEnd()", () => {
  // 開いたときに解析する範囲（CodeMirror の Work.InitViewport、3,000 文字）より短くする（時間の上限が切れなければ文末まで解析される長さ）
  const doc = Array.from({ length: 30 }, (_, i) => `- [ ] task ${i}`).join("\n") + "\n\n最後のタスク：\n\n- [ ] last\n";

  it("開いたときの解析が時間の上限で途中までだったときも、文末まで揃える", () => {
    const ed = createCodeMirrorController(noopEditorHooks);
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    cleanups.push(ed.mount(parent));
    // 解析の時間の上限（Work.Apply、20 ms）がすぐ切れるように、Date.now を呼ぶたびに 25 ms 進める（重い PC を真似る）
    let t = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => (t += 25));
    ed.openDocument("d1", { path: "a.md", text: doc, readOnly: false });
    ed.showDocument("d1");
    const view = ed.view;
    if (!view) throw new Error("画面が無い");
    // 重いと、開いた直後の構文木は文末まで届かない（TF1 の原因 2）。最後のタスクは解析されておらず、部品にならない
    const lastTask = view.state.doc.length - "- [ ] last\n".length;
    expect(view.state.doc.length).toBeLessThan(3000);
    expect(syntaxTree(view.state).length).toBeLessThan(lastTask);
    // 最後のタスクの行（本文が last の行。表示範囲の外なら描かれないので、行があることも確かめる）
    const lastLine = (): HTMLElement => {
      const line = [...view.contentDOM.querySelectorAll<HTMLElement>(".cm-line")].find((l) => /\blast$/.test(l.textContent ?? ""));
      if (!line) throw new Error("最後のタスクの行が描かれていない");
      return line;
    };
    const lastBox = () => lastLine().querySelector("[role=checkbox], input[type=checkbox]");
    expect(lastLine().textContent).toBe("- [ ] last");
    expect(lastBox()).toBeNull();
    now.mockRestore();
    parseToEnd(view);
    expect(syntaxTree(view.state).length).toBe(view.state.doc.length);
    // 最後のタスク（解析されていなかった所）の部品が描かれる
    expect(lastBox()).not.toBeNull();
  });
});
