// @vitest-environment jsdom
//
// ファイルモードのウィンドウのタイトルの設定（設計書 12.6.1・12.10。TT1）
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ tauri: false, titles: [] as string[], fail: false }));

vi.mock("../ipc/ipc", () => ({ isTauri: () => state.tauri }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    setTitle: (title: string) => {
      state.titles.push(title);
      return state.fail ? Promise.reject(new Error("失敗")) : Promise.resolve();
    },
  }),
}));

import { setWindowTitle } from "./nativeTitle";

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

afterEach(() => {
  state.tauri = false;
  state.titles = [];
  state.fail = false;
});

describe("setWindowTitle（設計書 12.6.1・12.10）", () => {
  it("Tauri の中では document.title とネイティブのタイトルに同じ文字列を入れる", async () => {
    state.tauri = true;
    setWindowTitle("メモ - EarlyMD");
    expect(document.title).toBe("メモ - EarlyMD");
    await settle();
    expect(state.titles).toEqual(["メモ - EarlyMD"]);
  });

  it("Tauri の外では document.title だけ", async () => {
    setWindowTitle("EarlyMD");
    expect(document.title).toBe("EarlyMD");
    await settle();
    expect(state.titles).toEqual([]);
  });

  it("ネイティブの設定に失敗しても例外を出さない", async () => {
    state.tauri = true;
    state.fail = true;
    expect(() => setWindowTitle("README - EarlyMD")).not.toThrow();
    await settle();
    expect(state.titles).toEqual(["README - EarlyMD"]);
    expect(document.title).toBe("README - EarlyMD");
  });
});
