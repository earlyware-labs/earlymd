// ファイル名のコピー（copyName.ts。設計書 12.8.1・12.8.4。CN1）のテスト。実装計画の CN1 の 1・3。
import { describe, expect, it, vi } from "vitest";
import { copyFailedMessage, nameForCopy, startNameCopy, type CopyNameDeps } from "./copyName";

describe("nameForCopy（設計書 12.8.1 の表）", () => {
  it.each([
    ["2026-12-11 会議.md", "file", "2026-12-11 会議"],
    ["仕事/2026-12-11 会議.md", "file", "2026-12-11 会議"],
    ["a.b.md", "file", "a.b"],
    ["メモ.MD", "file", "メモ"],
    [".md", "file", ".md"],
    ["添付/画像.png", "file", "画像"],
    ["資料.pdf", "file", "資料"],
    ["backup.tar.gz", "file", "backup.tar"],
    ["README", "file", "README"],
    [".gitignore", "file", ".gitignore"],
    ["日記/2026.12", "folder", "2026.12"],
    ["v1.2", "folder", "v1.2"],
    ["C:\\work\\docs\\README.md", "file", "README"],
    ["C:\\work/docs\\メモ.md", "file", "メモ"],
    ["\\\\?\\C:\\a\\b.c.md", "file", "b.c"],
  ] as const)("%s（%s）→ %s", (path, kind, expected) => {
    expect(nameForCopy(path, kind)).toBe(expected);
  });

  it("文字を正規化しない・見えない文字を置き換えない", () => {
    const nfd = "か\u3099き"; // 「が」の NFD
    expect(nameForCopy(`${nfd}.md`, "file")).toBe(nfd);
    expect(nameForCopy("全角\u3000空白.md", "file")).toBe("全角\u3000空白");
    expect(nameForCopy("見えない\u200b文字.md", "file")).toBe("見えない\u200b文字");
    expect(nameForCopy("フォルダ/\u200b隠れ", "folder")).toBe("\u200b隠れ");
  });
});

function deps(write: CopyNameDeps["write"]) {
  return { write, notify: vi.fn<CopyNameDeps["notify"]>() };
}

describe("startNameCopy（設計書 12.8.4）", () => {
  it("書き込みを同期の処理の中で始める（待たない）", () => {
    const d = deps(vi.fn(() => new Promise<void>(() => {})));
    void startNameCopy("会議", "file", d);
    expect(d.write).toHaveBeenCalledWith("会議");
  });

  it("成功は知らせない", async () => {
    const d = deps(() => Promise.resolve());
    await startNameCopy("会議", "file", d);
    expect(d.notify).not.toHaveBeenCalled();
  });

  it("reject なら警告の通知（ファイル・フォルダで文言が違う）", async () => {
    const d = deps(() => Promise.reject(new DOMException("x", "NotAllowedError")));
    await startNameCopy("会議", "file", d);
    expect(d.notify).toHaveBeenCalledWith("warning", copyFailedMessage("file"));
    const f = deps(() => Promise.reject(new Error("x")));
    await startNameCopy("2026", "folder", f);
    expect(f.notify).toHaveBeenCalledWith("warning", copyFailedMessage("folder"));
    expect(copyFailedMessage("file")).toContain("ファイル名をコピーできませんでした");
    expect(copyFailedMessage("folder")).toContain("フォルダ名をコピーできませんでした");
  });

  it("同期の例外も失敗として知らせる", async () => {
    const d = deps(() => {
      throw new Error("同期の失敗");
    });
    await startNameCopy("会議", "file", d);
    expect(d.notify).toHaveBeenCalledWith("warning", copyFailedMessage("file"));
  });
});
