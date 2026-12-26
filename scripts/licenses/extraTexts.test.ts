// 審査済みの設定の入れ子のファイル（extraTexts）が、製品の依存から外れたら見直しを促す（LN1）
import { describe, expect, it } from "vitest";
import type { PackageLicense } from "./collect.ts";
import { unusedExtraTexts } from "./generate.ts";

describe("unusedExtraTexts", () => {
  const pkg = (ecosystem: "rust" | "npm", name: string): PackageLicense => ({
    ecosystem,
    name,
    version: "1.0.0",
    license: "MIT",
    texts: [],
  });

  it("製品の依存に同じ種類・名前のパッケージが無い設定だけを挙げる", () => {
    const rules = [
      { ecosystem: "rust" as const, name: "core", file: "src/spin/LICENSE", reason: "r" },
      { ecosystem: "npm" as const, name: "core", file: "vendor/LICENSE", reason: "r" },
      { ecosystem: "rust" as const, name: "gone", file: "LICENSE-X", reason: "r" },
    ];
    expect(unusedExtraTexts(rules, [pkg("rust", "core"), pkg("rust", "other")])).toEqual([
      "審査済みの設定（reviewed.json の extraTexts）の npm core（vendor/LICENSE）が製品の依存に無い。設定を見直すこと",
      "審査済みの設定（reviewed.json の extraTexts）の rust gone（LICENSE-X）が製品の依存に無い。設定を見直すこと",
    ]);
    expect(unusedExtraTexts([], [pkg("npm", "a")])).toEqual([]);
  });
});
