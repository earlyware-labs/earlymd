// @vitest-environment jsdom
//
// 「このアプリについて」（N-10、設計書 14 章）に、EarlyMD 自身の著作権の表示とライセンス（MIT）が出ること（LC1）。
// テストでは仮想モジュール virtual:earlymd-licenses が開発用の起動の文（scripts/licenses/plugin.ts の devLicensesText）になる。
// その文は製品ビルドの一覧と同じ節（renderOwnLicense）で LICENSE の本文を載せるので、本文が画面で読めることもここで確かめる。
import { afterEach, describe, expect, it } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import AboutDialog from "./AboutDialog.svelte";
import { COPYRIGHT_DISPLAY } from "../appInfo";
import LICENSE from "../../../LICENSE?raw";

// jsdom には <dialog> の showModal・close が無いので補う
const dialogProto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
dialogProto.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open");
  this.dispatchEvent(new Event("close"));
};

let app: ReturnType<typeof mount> | null = null;

afterEach(() => {
  if (app) unmount(app);
  app = null;
  document.body.innerHTML = "";
});

async function openAbout(): Promise<HTMLDialogElement> {
  app = mount(AboutDialog, { target: document.body, props: { open: true } });
  flushSync();
  const dialog = document.querySelector<HTMLDialogElement>("dialog[aria-labelledby=about-title]");
  if (!dialog) throw new Error("このアプリについてのダイアログが無い");
  for (let i = 0; i < 50 && dialog.querySelector("pre")?.textContent === "読み込み中…"; i++) {
    await new Promise((r) => setTimeout(r, 20));
    flushSync();
  }
  return dialog;
}

describe("このアプリについて：EarlyMD 自身の著作権とライセンス（LC1）", () => {
  it("見出しの下に著作権の表示「© 2026 Earlyware Labs」と MIT ライセンスが出る", async () => {
    const dialog = await openAbout();
    expect(dialog.hasAttribute("open")).toBe(true);
    const header = [...dialog.querySelectorAll("header p")].map((p) => p.textContent.trim());
    expect(COPYRIGHT_DISPLAY).toBe("© 2026 Earlyware Labs");
    expect(header).toContain("© 2026 Earlyware Labs");
    expect(header.some((t) => t.startsWith("MIT ライセンスで提供しています"))).toBe(true);
    expect(dialog.querySelector("h3")?.textContent).toBe("ライセンス（EarlyMD 自身と、利用しているライブラリ）");
  });

  it("MIT の本文（LICENSE と同じ文）が一覧の欄で読める", async () => {
    const dialog = await openAbout();
    const shown = dialog.querySelector("pre")?.textContent ?? "";
    expect(shown).toContain("■ EarlyMD 自身の著作権とライセンス");
    expect(shown).toContain(LICENSE.trim());
    expect(shown).toContain("Copyright (c) 2026 Earlyware Labs");
  });
});
