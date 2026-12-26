import { describe, expect, it } from "vitest";
import {
  clampPaneWidth,
  DEFAULT_LAYOUT,
  LayoutStore,
  MAX_PANE_WIDTH,
  MIN_CENTER_WIDTH,
  MIN_PANE_WIDTH,
  sanitizeLayout,
} from "./layout.svelte";

describe("ペインの配置（U-04）", () => {
  it("幅は最小・最大の間に収め、窓の幅に対して中央の最小幅を残す", () => {
    expect(clampPaneWidth(10, 0, 2000)).toBe(MIN_PANE_WIDTH);
    expect(clampPaneWidth(5000, 0, 5000)).toBe(MAX_PANE_WIDTH);
    expect(clampPaneWidth(500, 300, 1000)).toBe(1000 - 300 - MIN_CENTER_WIDTH);
    // 窓が狭すぎても最小幅より小さくしない
    expect(clampPaneWidth(500, 300, 400)).toBe(MIN_PANE_WIDTH);
    expect(clampPaneWidth(Number.NaN, 0, 1000)).toBe(MIN_PANE_WIDTH);
  });

  it("保存されていた値が壊れていれば既定値にする", () => {
    expect(sanitizeLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(sanitizeLayout({ leftWidth: 9999, rightWidth: Number.NaN, leftOpen: false })).toEqual({
      leftWidth: MAX_PANE_WIDTH,
      rightWidth: DEFAULT_LAYOUT.rightWidth,
      leftOpen: false,
      rightOpen: true,
    });
  });

  it("開閉・幅の変更・タブの切り替え", () => {
    const l = new LayoutStore();
    l.toggle("left");
    expect(l.leftOpen).toBe(false);
    l.toggle("right");
    expect(l.layout).toMatchObject({ leftOpen: false, rightOpen: false });
    l.setWidth("left", 300, 1200);
    expect(l.leftWidth).toBe(300);
    // 右ペインは閉じているので、左ペインの幅は右ペインの幅を引かずに決める
    l.setWidth("left", 590, 700);
    expect(l.leftWidth).toBe(700 - MIN_CENTER_WIDTH);
    l.showRightTab("outline");
    expect(l.rightTab).toBe("outline");
    expect(l.rightOpen).toBe(true);
  });

  it("Ctrl+Shift+F：左ペインを開いて検索を前面にし、検索ペインにフォーカスを求める", () => {
    const l = new LayoutStore();
    l.setOpen("left", false);
    l.requestVaultSearch();
    expect(l.leftOpen).toBe(true);
    expect(l.leftTab).toBe("search");
    expect(l.searchFocusRequest).toBe(1);
  });
});
