// @vitest-environment jsdom
// 画面全体の右クリックの取り消し（guard.ts。設計書 12.7.2 の B。CM1）のテスト。実装計画の CM1 の 9 の一部
// （画面の実際の場所での確かめは CM1c の Shell のテストと CDP で行う）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installContextMenuGuard } from "./guard";

let remove: () => void = () => {};

beforeEach(() => {
  remove = installContextMenuGuard(window);
});

afterEach(() => {
  remove();
  document.body.innerHTML = "";
});

function rightClick(target: Element): MouseEvent {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

describe("guard（泡立ちの段階の取り消し）", () => {
  it("どこを右クリックしても取り消す（ボタン・チェックボックス・文・リンク）", () => {
    document.body.innerHTML = `<footer class="statusbar"><button>b</button><input type="checkbox"><p>文</p><a href="#">リンク</a></footer>`;
    for (const el of document.body.querySelectorAll("footer, button, input, p, a")) {
      expect(rightClick(el).defaultPrevented, el.tagName).toBe(true);
    }
  });

  it("各部品の受け手は先に呼ばれ、そのときはまだ取り消されていない（CodeMirror がエディタのイベントとして扱える）", () => {
    document.body.innerHTML = `<div class="cm-editor"><div class="cm-content"></div></div>`;
    const content = document.querySelector(".cm-content");
    const seen: boolean[] = [];
    content?.addEventListener("contextmenu", (e) => seen.push(e.defaultPrevented));
    document.querySelector(".cm-editor")?.addEventListener("contextmenu", (e) => seen.push(e.defaultPrevented));
    if (content) expect(rightClick(content).defaultPrevented).toBe(true);
    expect(seen).toEqual([false, false]);
  });

  it("伝播を止めない（部品の受け手が止めた場合も、自分で取り消していればよい）", () => {
    document.body.innerHTML = `<div id="a"><span id="b"></span></div>`;
    let reachedBody = false;
    document.body.addEventListener("contextmenu", () => (reachedBody = true));
    const span = document.querySelector("#b");
    if (span) rightClick(span);
    expect(reachedBody).toBe(true);
  });

  it("取り外すと取り消さない", () => {
    remove();
    remove = () => {};
    document.body.innerHTML = `<p>文</p>`;
    const p = document.querySelector("p");
    if (p) expect(rightClick(p).defaultPrevented).toBe(false);
  });
});
