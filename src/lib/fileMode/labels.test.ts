// ファイルモードのタブの名前（設計書 12.6.6）と、モードの判定・キー（設計書 12.6.1・12.6.6）

import { describe, expect, it } from "vitest";
import { commandForKey } from "../shell/keymap";
import { detectMode } from "../shell/mode";
import { fileTabBase, fileTabLabels } from "./labels";

describe("ファイルモードのタブの名前", () => {
  it("ファイル名から .md を除く", () => {
    expect(fileTabBase("C:\\メモ\\議事録.md")).toBe("議事録");
    expect(fileTabBase("C:\\メモ\\README.MD")).toBe("README");
  });

  it("同じ名前のタブには、見分けられるまで親のフォルダの名前を後ろから足す", () => {
    const labels = fileTabLabels([
      "C:\\work\\docs\\README.md",
      "C:\\work\\app\\README.md",
      "C:\\memo\\a.md",
    ]);
    expect(labels.get("C:\\work\\docs\\README.md")).toBe("README — docs");
    expect(labels.get("C:\\work\\app\\README.md")).toBe("README — app");
    expect(labels.get("C:\\memo\\a.md")).toBe("a");
  });

  it("2 段・3 段まで足し、ドライブまで同じなら絶対パスにする", () => {
    const two = fileTabLabels(["C:\\x\\app\\docs\\README.md", "C:\\y\\app\\docs\\README.md"]);
    expect(two.get("C:\\x\\app\\docs\\README.md")).toBe("README — x\\app\\docs");
    expect(two.get("C:\\y\\app\\docs\\README.md")).toBe("README — y\\app\\docs");
    const drives = fileTabLabels(["C:\\a\\README.md", "D:\\a\\README.md"]);
    expect(drives.get("C:\\a\\README.md")).toBe("README — C:\\a\\README.md");
  });

  it("大文字・小文字だけが違う名前も同じ名前として見分ける", () => {
    const labels = fileTabLabels(["C:\\a\\Note.md", "C:\\b\\note.md"]);
    expect(labels.get("C:\\a\\Note.md")).toBe("Note — a");
    expect(labels.get("C:\\b\\note.md")).toBe("note — b");
  });

  it("閉じて 1 つになれば、フォルダ名は付かない", () => {
    expect(fileTabLabels(["C:\\a\\README.md"]).get("C:\\a\\README.md")).toBe("README");
  });
});

describe("モードの判定", () => {
  it("Tauri の中ではウィンドウのラベルで決める（URL は見ない）", () => {
    expect(detectMode({ tauriLabel: "file", search: "" })).toBe("file");
    expect(detectMode({ tauriLabel: "main", search: "?mode=file" })).toBe("vault");
  });

  it("ブラウザでは ?mode=file でファイルモード", () => {
    expect(detectMode({ search: "?mode=file" })).toBe("file");
    expect(detectMode({ search: "" })).toBe("vault");
  });
});

describe("ファイルモードのキー（設計書 12.6.6）", () => {
  const key = (k: string, extra: Partial<{ shiftKey: boolean; code: string }> = {}) => ({
    key: k,
    code: extra.code ?? `Key${k.toUpperCase()}`,
    ctrlKey: true,
    shiftKey: extra.shiftKey ?? false,
    altKey: false,
    metaKey: false,
  });

  it("Ctrl+O はファイルモードだけ「ファイルを開く」、Vault モードは何もしない", () => {
    expect(commandForKey(key("o"), "file")).toBe("file.open");
    expect(commandForKey(key("o"), "vault")).toBeNull();
    expect(commandForKey(key("o"))).toBeNull();
  });

  it("Ctrl+N はどちらのモードでも note.new（ファイルモードでは新規作成として登録する）", () => {
    expect(commandForKey(key("n"), "file")).toBe("note.new");
    expect(commandForKey(key("n"), "vault")).toBe("note.new");
  });
});
