import { describe, expect, it } from "vitest";
import { commandForKey, type KeyLike } from "./keymap";

function key(k: string, code: string, mods: Partial<KeyLike> = {}): KeyLike {
  return { key: k, code, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...mods };
}

describe("commandForKey（設計書 12.2）", () => {
  it("12.2 の各キーを操作に対応させる", () => {
    expect(commandForKey(key("s", "KeyS"))).toBe("note.save");
    expect(commandForKey(key("n", "KeyN"))).toBe("note.new");
    expect(commandForKey(key("w", "KeyW"))).toBe("tab.close");
    expect(commandForKey(key("Tab", "Tab"))).toBe("tab.next");
    expect(commandForKey(key("Tab", "Tab", { shiftKey: true }))).toBe("tab.previous");
    expect(commandForKey(key("F", "KeyF", { shiftKey: true }))).toBe("search.vault");
    expect(commandForKey(key("e", "KeyE"))).toBe("editor.toggleSource");
    expect(commandForKey(key("\\", "Backslash"))).toBe("pane.toggleLeft");
    expect(commandForKey(key("|", "Backslash", { shiftKey: true }))).toBe("pane.toggleRight");
  });

  it("保存済みのタブをすべて閉じる（設計書 12.4）にはキーを割り当てない（ブラウザの Ctrl+Shift+W・VS Code の Ctrl+K など）", () => {
    expect(commandForKey(key("W", "KeyW", { shiftKey: true }))).toBeNull();
    expect(commandForKey(key("k", "KeyK"))).toBeNull();
    expect(commandForKey(key("u", "KeyU"))).toBeNull();
  });

  it("Caps Lock などで大文字になっても同じ操作になる", () => {
    expect(commandForKey(key("S", "KeyS"))).toBe("note.save");
  });

  it("日本語配列の ¥ キー・ろキーでもペインを開閉できる（Shift で key が変わっても code で判定する）", () => {
    expect(commandForKey(key("\\", "IntlYen"))).toBe("pane.toggleLeft");
    expect(commandForKey(key("|", "IntlYen", { shiftKey: true }))).toBe("pane.toggleRight");
    expect(commandForKey(key("\\", "IntlRo"))).toBe("pane.toggleLeft");
    expect(commandForKey(key("_", "IntlRo", { shiftKey: true }))).toBe("pane.toggleRight");
  });

  it("ノート内の検索・置換（Ctrl+F・Ctrl+H）はエディタに任せる", () => {
    expect(commandForKey(key("f", "KeyF"))).toBeNull();
    expect(commandForKey(key("h", "KeyH"))).toBeNull();
  });

  it("Ctrl の無いキー、Alt・Win 付き、IME の変換中は扱わない", () => {
    expect(commandForKey(key("s", "KeyS", { ctrlKey: false }))).toBeNull();
    expect(commandForKey(key("s", "KeyS", { altKey: true }))).toBeNull();
    expect(commandForKey(key("s", "KeyS", { metaKey: true }))).toBeNull();
    expect(commandForKey(key("s", "KeyS", { isComposing: true }))).toBeNull();
    expect(commandForKey(key("s", "KeyS", { shiftKey: true }))).toBeNull();
  });
});
