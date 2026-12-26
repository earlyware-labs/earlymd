// @vitest-environment jsdom
// ファイル名の見えない文字・向きを変える文字の表示（F1。Q2 で見つかった不具合：`‮gpj.exe` が「exe.jpg」に見えた）。
import { afterEach, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { invisibleMark, revealInvisible, revealInvisibleText } from "./visibleText";
import NotificationList from "./NotificationList.svelte";
import TabBar from "./TabBar.svelte";
import { notifications } from "./notifications.svelte";
import { tabs } from "../stores/tabs.svelte";

const RLO = String.fromCharCode(0x202e);

describe("revealInvisible", () => {
  it("RLO などの双方向の制御文字を印に置き換える（名前そのものの文字は変えない）", () => {
    const name = `${RLO}gpj.exe`;
    expect(revealInvisible(name)).toBe("⟨U+202E⟩gpj.exe");
    expect(name.length).toBe(8);
    for (const code of [0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x2066, 0x2067, 0x2068, 0x2069]) {
      expect(revealInvisible(`a${String.fromCharCode(code)}b`)).toBe(`a${invisibleMark(code)}b`);
    }
  });

  it("制御文字・ゼロ幅の文字・BOM も印にする", () => {
    for (const code of [0x00, 0x07, 0x09, 0x0a, 0x1b, 0x7f, 0x85, 0x9f, 0xad, 0x200b, 0x2028, 0x2029, 0x2060, 0xfeff]) {
      expect(revealInvisible(String.fromCharCode(code))).toBe(invisibleMark(code));
    }
    expect(invisibleMark(0x7)).toBe("⟨U+0007⟩");
  });

  it("ふつうの名前・日本語・絵文字（ZWJ の結合・異体字セレクタ）・右から左の文字そのものは変えない", () => {
    for (const s of ["ようこそ.md", "会議/議事録 (1).md", "👨‍👩‍👧 家族.md", "☺️.md", "שלום.md", "مرحبا.md", "a‌b"]) {
      expect(revealInvisible(s)).toBe(s);
    }
  });

  it("文言用は改行と TAB を残し、ほかは印にする", () => {
    expect(revealInvisibleText(`1 行目\n「${RLO}gpj.exe」\t終わり`)).toBe("1 行目\n「⟨U+202E⟩gpj.exe」\t終わり");
  });
});

describe("画面の表示", () => {
  const mounted: ReturnType<typeof mount>[] = [];
  afterEach(() => {
    for (const m of mounted.splice(0)) unmount(m);
    notifications.clear();
    for (const t of [...tabs.tabs]) tabs.close(t.docId);
    document.body.replaceChildren();
  });

  it("通知の文言と補足の行で、ファイル名の RLO を印にして表示する", () => {
    const target = document.createElement("div");
    document.body.appendChild(target);
    mounted.push(mount(NotificationList, { target }));
    notifications.notify("warning", `「${RLO}gpj.exe.md」を保存できませんでした`, { details: [`フォルダ/${RLO}gpj.exe.md`] });
    flushSync();
    const text = target.textContent ?? "";
    expect(text).toContain("「⟨U+202E⟩gpj.exe.md」を保存できませんでした");
    expect(text).toContain("フォルダ/⟨U+202E⟩gpj.exe.md");
    expect(text).not.toContain(RLO);
  });

  it("タブの名前・ツールチップ・閉じるボタンの名前で、RLO を印にして表示する", () => {
    const target = document.createElement("div");
    document.body.appendChild(target);
    mounted.push(mount(TabBar, { target }));
    tabs.open(`${RLO}gpj.exe.md`);
    flushSync();
    const tab = target.querySelector<HTMLElement>("[role='tab']");
    expect(tab?.querySelector(".title")?.textContent).toBe("⟨U+202E⟩gpj.exe");
    expect(tab?.getAttribute("title")).toContain("⟨U+202E⟩gpj.exe.md");
    expect(tab?.querySelector("button.close")?.getAttribute("aria-label")).toBe("⟨U+202E⟩gpj.exe を閉じる");
    expect(target.innerHTML).not.toContain(RLO);
  });
});
