import { describe, expect, it } from "vitest";
import { applyAlias, extraIdsFor, loadReviewedConfig, parseReviewedConfig } from "./reviewed.ts";

describe("審査済みの設定", () => {
  it("リポジトリの reviewed.json は形式に合っている", () => {
    expect(() => loadReviewedConfig()).not.toThrow();
  });

  it.each([
    [null, "オブジェクトではない"],
    [{ aliases: [] }, "配列"],
    [{ aliases: [{ from: "A", to: "B" }], packages: [] }, "aliases[0]"],
    [{ aliases: [], packages: [{ ecosystem: "npm", name: "x", licenses: ["LicenseRef-x"], exceptions: [] }] }, "packages[0]"],
    [{ aliases: [], packages: [{ ecosystem: "pip", name: "x", licenses: [], exceptions: [], reason: "r" }] }, "packages[0]"],
    // LN1：入れ子のファイル（extraTexts）
    [{ aliases: [], packages: [], extraTexts: {} }, "extraTexts は配列"],
    [{ aliases: [], packages: [], extraTexts: [{ ecosystem: "rust", name: "x", file: "a/LICENSE" }] }, "extraTexts[0]"],
    [{ aliases: [], packages: [], extraTexts: [{ ecosystem: "rust", name: "x", file: "../LICENSE", reason: "r" }] }, "相対パス"],
    [{ aliases: [], packages: [], extraTexts: [{ ecosystem: "npm", name: "x", file: "C:/LICENSE", reason: "r" }] }, "相対パス"],
    [{ aliases: [], packages: [], extraTexts: [{ ecosystem: "npm", name: "x", file: "a\\LICENSE", reason: "r" }] }, "相対パス"],
  ])("形式が違えば失敗する（%j）", (data, message) => {
    expect(() => parseReviewedConfig(data)).toThrow(message);
  });

  it("extraTexts は省いてよく、省けば空として読む", () => {
    expect(parseReviewedConfig({ aliases: [], packages: [] }).extraTexts).toEqual([]);
    const rule = { ecosystem: "rust", name: "x", file: "src/vendor/LICENSE", reason: "r" };
    expect(parseReviewedConfig({ aliases: [], packages: [], extraTexts: [rule] }).extraTexts).toEqual([rule]);
  });

  it("古い表記の置き換えは、宣言の全体が一致したときだけ行う", () => {
    const config = parseReviewedConfig({ aliases: [{ from: "Apache 2.0", to: "Apache-2.0", reason: "r" }], packages: [] });
    expect(applyAlias(config, " APACHE 2.0 ")).toBe("Apache-2.0");
    expect(applyAlias(config, "MIT OR Apache 2.0")).toBe("MIT OR Apache 2.0");
  });

  it("審査済みの ID は、そのパッケージに限って返す", () => {
    const config = parseReviewedConfig({
      aliases: [],
      packages: [{ ecosystem: "npm", name: "x", licenses: ["LicenseRef-x"], exceptions: ["X-exception"], reason: "r" }],
    });
    expect([...extraIdsFor(config, "npm", "x").licenses]).toEqual(["LicenseRef-x"]);
    expect([...extraIdsFor(config, "npm", "x").exceptions]).toEqual(["X-exception"]);
    expect(extraIdsFor(config, "rust", "x").licenses.size).toBe(0);
    expect(extraIdsFor(config, "npm", "y").licenses.size).toBe(0);
  });
});
