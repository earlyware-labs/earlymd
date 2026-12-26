// @vitest-environment jsdom
//
// タブのドラッグでの並べ替え（U-02、設計書 12.1。TB1：Q5 8-1）。タブバーだけを組み立て、落とす所ごとの並びを確かめる。
// jsdom には大きさが無いので、タブの位置と幅（getBoundingClientRect）を差し替える。
// WebView2（Chromium）では、dragenter を取り消さない要素の上に入った直後に離すと、drop が来ずにドラッグが取り消された（TB1 の作業で観察）。
// jsdom はそれをまねない（drop は手で送る）ので、ここでは「dragenter も取り消す」ことと、dragover を挟まずに dragenter の直後の drop で並ぶことを確かめる。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { tabs, tabTitle } from "../stores/tabs.svelte";
import TabBar from "./TabBar.svelte";

const TAB_W = 120;

let app: ReturnType<typeof mount> | null = null;
let target: HTMLElement;

function tabEls(): HTMLElement[] {
  return [...target.querySelectorAll<HTMLElement>(".tabbar .tab")];
}
function titles(): string[] {
  return tabs.tabs.map((t) => tabTitle(t.path));
}
function bar(): HTMLElement {
  const el = target.querySelector<HTMLElement>(".tabbar");
  if (!el) throw new Error("タブバーがありません");
  return el;
}
function lastTab(): HTMLElement {
  const el = tabEls().at(-1);
  if (!el) throw new Error("タブがありません");
  return el;
}
function closeOf(tab: HTMLElement): HTMLElement {
  const el = tab.querySelector<HTMLElement>(".close");
  if (!el) throw new Error("× がありません");
  return el;
}
function titleOf(tab: HTMLElement): HTMLElement {
  const el = tab.querySelector<HTMLElement>(".title");
  if (!el) throw new Error("題名がありません");
  return el;
}

/** タブを左から TAB_W ずつ並べた位置にする（× はタブの右端から 4〜24 px） */
function layoutTabs(): void {
  tabEls().forEach((el, i) => {
    const left = i * TAB_W;
    el.getBoundingClientRect = () => new DOMRect(left, 0, TAB_W, 32);
  });
}

function fire(el: Element, type: string, clientX = 0): MouseEvent {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX });
  el.dispatchEvent(e);
  flushSync();
  return e;
}

function startDrag(index: number): void {
  const el = tabEls()[index];
  if (!el) throw new Error("タブがありません");
  fire(el, "dragstart");
}

/** 最後のタブの右端から dx の点（画面の x） */
function rightEdge(dx: number): number {
  return tabEls().length * TAB_W - dx;
}

function dropLines(): number {
  return target.querySelectorAll(".tabbar .drop-before, .tabbar .drop-after").length;
}

beforeEach(() => {
  tabs.clear();
  for (const p of ["a.md", "b.md", "c.md"]) tabs.open(p);
  target = document.createElement("div");
  document.body.appendChild(target);
  app = mount(TabBar, { target });
  flushSync();
  layoutTabs();
});

afterEach(() => {
  if (app) void unmount(app);
  app = null;
  target.remove();
  tabs.clear();
});

describe("タブのドラッグでの並べ替え（TB1）", () => {
  it("最後のタブの × の上で離すと、並びの最後へ移る（× に入った直後で dragover が無くても）", () => {
    startDrag(0);
    const close = closeOf(lastTab());
    // 題名から × へ境を越えた所（dragenter の直後）で離す
    fire(titleOf(lastTab()), "dragover", rightEdge(40));
    const enter = fire(close, "dragenter", rightEdge(6));
    expect(enter.defaultPrevented).toBe(true);
    expect(dropLines()).toBe(1);
    const drop = fire(close, "drop", rightEdge(6));
    expect(drop.defaultPrevented).toBe(true);
    expect(titles()).toEqual(["b", "c", "a"]);
  });

  it("× からタブの端へ出た直後（タブの dragenter）に離しても、並びの最後へ移る", () => {
    startDrag(0);
    fire(closeOf(lastTab()), "dragover", rightEdge(6));
    const enter = fire(lastTab(), "dragenter", rightEdge(2));
    expect(enter.defaultPrevented).toBe(true);
    fire(lastTab(), "drop", rightEdge(2));
    expect(titles()).toEqual(["b", "c", "a"]);
  });

  it("タブの題名・× に入るときの dragenter はすべて取り消す（Chromium が落とせると見る）", () => {
    startDrag(1);
    for (const el of [titleOf(lastTab()), closeOf(lastTab()), lastTab(), titleOf(tabEls()[0] as HTMLElement)]) {
      expect(fire(el, "dragenter", rightEdge(6)).defaultPrevented).toBe(true);
    }
  });

  it("最後のタブの右半分で離すと最後へ、真ん中のタブの左半分で離すとその前へ入る", () => {
    startDrag(0);
    fire(titleOf(lastTab()), "dragover", rightEdge(TAB_W / 2 - 10));
    fire(titleOf(lastTab()), "drop", rightEdge(TAB_W / 2 - 10));
    expect(titles()).toEqual(["b", "c", "a"]);
    layoutTabs();
    startDrag(2);
    fire(titleOf(tabEls()[1] as HTMLElement), "dragover", 1 * TAB_W + 10);
    fire(titleOf(tabEls()[1] as HTMLElement), "drop", 1 * TAB_W + 10);
    expect(titles()).toEqual(["b", "a", "c"]);
  });

  it("タブバーの空いた所（最後のタブより右）で dragover の後に離すと、並びの最後へ移る", () => {
    startDrag(0);
    const enter = fire(bar(), "dragenter", rightEdge(-40));
    expect(enter.defaultPrevented).toBe(true);
    const over = fire(bar(), "dragover", rightEdge(-40));
    expect(over.defaultPrevented).toBe(true);
    expect(lastTab().classList.contains("drop-after")).toBe(true);
    fire(bar(), "drop", rightEdge(-40));
    expect(titles()).toEqual(["b", "c", "a"]);
    expect(dropLines()).toBe(0);
  });

  it("真ん中のタブの左半分から、dragover を挟まずに最後のタブの × へ入って離すと、最後へ移る（境を越えた直後）", () => {
    startDrag(0);
    const mid = tabEls()[1] as HTMLElement;
    fire(titleOf(mid), "dragover", 1 * TAB_W + 10);
    expect(mid.classList.contains("drop-before")).toBe(true);
    const close = closeOf(lastTab());
    expect(fire(close, "dragenter", rightEdge(6)).defaultPrevented).toBe(true);
    // 前の要素への dragleave（行き先はタブバーの中）は挿入線を消さない
    titleOf(mid).dispatchEvent(new MouseEvent("dragleave", { bubbles: true, cancelable: true, relatedTarget: close }));
    flushSync();
    expect(lastTab().classList.contains("drop-after")).toBe(true);
    expect(mid.classList.contains("drop-before")).toBe(false);
    fire(close, "drop", rightEdge(6));
    expect(titles()).toEqual(["b", "c", "a"]);
  });

  it("タブバーの空いた所に入ってすぐ（dragover 無し）離しても、最後へ移る", () => {
    startDrag(0);
    fire(titleOf(tabEls()[1] as HTMLElement), "dragover", 1 * TAB_W + 10);
    expect(fire(bar(), "dragenter", rightEdge(-40)).defaultPrevented).toBe(true);
    expect(lastTab().classList.contains("drop-after")).toBe(true);
    fire(bar(), "drop", rightEdge(-40));
    expect(titles()).toEqual(["b", "c", "a"]);
  });

  it("空いた所から真ん中のタブの左半分へ dragenter だけで戻って離すと、その前へ入る", () => {
    startDrag(2);
    fire(bar(), "dragover", rightEdge(-40));
    const mid = tabEls()[1] as HTMLElement;
    expect(fire(titleOf(mid), "dragenter", 1 * TAB_W + 10).defaultPrevented).toBe(true);
    fire(titleOf(mid), "drop", 1 * TAB_W + 10);
    expect(titles()).toEqual(["a", "c", "b"]);
  });

  it("タブバーそのものでも、最後のタブの右端より左（タブの下の枠など）では受け付けず、並びを変えない", () => {
    startDrag(1);
    fire(titleOf(lastTab()), "dragover", rightEdge(6));
    expect(dropLines()).toBe(1);
    // 先頭のタブの真下の枠（タブバーそのものが対象になる）
    expect(fire(bar(), "dragenter", 10).defaultPrevented).toBe(false);
    expect(fire(bar(), "dragover", 10).defaultPrevented).toBe(false);
    expect(dropLines()).toBe(0);
    expect(fire(bar(), "drop", 10).defaultPrevented).toBe(false);
    expect(titles()).toEqual(["a", "b", "c"]);
  });

  it("タブのドラッグでなければ（ファイル・ツリーの行など）、タブ・タブバーの上でも取り消さず、並びも変えない", () => {
    for (const el of [closeOf(lastTab()), lastTab(), bar()]) {
      expect(fire(el, "dragenter", rightEdge(6)).defaultPrevented).toBe(false);
      expect(fire(el, "dragover", rightEdge(6)).defaultPrevented).toBe(false);
      expect(fire(el, "drop", rightEdge(6)).defaultPrevented).toBe(false);
    }
    expect(titles()).toEqual(["a", "b", "c"]);
    expect(dropLines()).toBe(0);
  });

  it("タブバーの外へ出ると挿入線を消し、ドラッグの終わりで状態を戻す", () => {
    startDrag(0);
    fire(lastTab(), "dragenter", rightEdge(6));
    expect(dropLines()).toBe(1);
    const leave = new MouseEvent("dragleave", { bubbles: true, cancelable: true, relatedTarget: document.body });
    lastTab().dispatchEvent(leave);
    flushSync();
    expect(dropLines()).toBe(0);
    fire(tabEls()[0] as HTMLElement, "dragend");
    // 終わった後の dragenter は取り消さない
    expect(fire(lastTab(), "dragenter", rightEdge(6)).defaultPrevented).toBe(false);
    expect(titles()).toEqual(["a", "b", "c"]);
  });
});
