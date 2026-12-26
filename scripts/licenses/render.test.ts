import { describe, expect, it } from "vitest";
import type { PackageLicense } from "./collect.ts";
import { APACHE_TEXT, GPL_TEXT, MIT_TEXT } from "./fixtures.ts";
import { checkPackages, LicenseCheckError, type LicensePolicy, renderLicenses } from "./render.ts";
import type { ReviewedConfig } from "./reviewed.ts";
import { loadSpdxRegistry } from "./spdx.ts";

const reviewed: ReviewedConfig = {
  aliases: [{ from: "Apache 2.0", to: "Apache-2.0", reason: "古い表記" }],
  packages: [
    { ecosystem: "npm", name: "custom", licenses: ["LicenseRef-Custom"], exceptions: [], reason: "本文を読み、許諾型と確認した" },
  ],
};
const policy: LicensePolicy = { registry: loadSpdxRegistry(), reviewed };

function pkg(
  name: string,
  license: string | null,
  texts: Record<string, string> = {},
  ecosystem: "rust" | "npm" = "rust",
): PackageLicense {
  return {
    ecosystem,
    name,
    version: "1.0.0",
    license,
    texts: Object.entries(texts).map(([file, content]) => ({ file, content })),
  };
}

function problemsOf(packages: PackageLicense[]): string[] {
  try {
    checkPackages(packages, policy);
  } catch (e) {
    if (e instanceof LicenseCheckError) {
      return e.problems;
    }
    throw e;
  }
  return [];
}

describe("checkPackages（GPL 系の検査）", () => {
  it("GPL 系を避けられない依存があれば失敗し、該当するものをすべて挙げる", () => {
    const problems = problemsOf([
      pkg("ok", "MIT"),
      pkg("gpl", "GPL-3.0-only"),
      pkg("lgpl", "LGPL-2.1-or-later", {}, "npm"),
      pkg("agpl", "MIT AND AGPL-3.0"),
    ]);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("Rust gpl 1.0.0");
    expect(problems[1]).toContain("npm lgpl 1.0.0");
    expect(problems[2]).toContain("Rust agpl 1.0.0");
  });

  it("ライセンスの宣言が無い・解釈できない依存は失敗にする", () => {
    const problems = problemsOf([pkg("none", null), pkg("odd", "SEE LICENSE IN LICENSE")]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("宣言が無い");
    expect(problems[1]).toContain("解釈できない");
  });

  it("宣言に無い GPL 系の本文を同梱している依存は失敗にする", () => {
    expect(problemsOf([pkg("sneaky", "MIT", { LICENSE: MIT_TEXT, COPYING: GPL_TEXT })])[0]).toContain("COPYING");
  });

  it("OR の選択肢の GPL 系は通し、その本文は載せない", () => {
    const [checked] = checkPackages(
      [pkg("dual", "MIT OR LGPL-2.1", { "LICENSE-MIT": MIT_TEXT, "LICENSE-LGPL": GPL_TEXT })],
      policy,
    );
    expect(checked.chosenOverGpl).toBe("MIT");
    expect(checked.texts.map((t) => t.file)).toEqual(["LICENSE-MIT"]);
  });
});

describe("checkPackages（未知の ID の検査）", () => {
  it.each([
    ["UNKNOWN", "ライセンス ID「UNKNOWN」"],
    ["GPLv3", "ライセンス ID「GPLv3」"],
    ["MIT WITH Unknown-exception", "例外 ID「Unknown-exception」"],
    ["(MIT OR GPL-3.0-only) WITH LLVM-exception", "WITH の左辺は単一のライセンスでなければならない"],
    ["MIT OR UNKNOWN", "ライセンス ID「UNKNOWN」"],
    ["Apache-2.0 OR Foo-License", "ライセンス ID「Foo-License」"],
  ])("「%s」は失敗にする", (license, message) => {
    const problems = problemsOf([pkg("target", license, {}, "npm")]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("npm target 1.0.0");
    expect(problems[0]).toContain(message);
  });

  it("LicenseRef は、審査済みの設定に載っているパッケージだけで認める", () => {
    expect(problemsOf([pkg("custom", "LicenseRef-Custom", {}, "npm")])).toEqual([]);
    expect(problemsOf([pkg("custom", "LicenseRef-Custom", {}, "rust")])).toHaveLength(1);
    expect(problemsOf([pkg("other", "LicenseRef-Custom", {}, "npm")])).toHaveLength(1);
  });

  it("古い表記は審査済みの対応で正規化してから判定し、一覧には宣言を添える", () => {
    const [checked] = checkPackages([pkg("legacy", "apache 2.0")], policy);
    expect(checked.display).toBe("Apache-2.0（宣言：apache 2.0）");
    expect(problemsOf([pkg("legacy", "Apache 2")])[0]).toContain("解釈できない");
  });
});

/** アプリ自身のライセンスの本文の代わり（第三者の MIT_TEXT と区別できる文） */
const OWN_LICENSE = "MIT License\n\nCopyright (c) 2026 Earlyware Labs\n\nPermission is hereby granted (own)...\n";

describe("renderLicenses", () => {
  const checked = checkPackages(
    [
      pkg("zeta", "MIT OR Apache-2.0", { "LICENSE-MIT": MIT_TEXT, "LICENSE-APACHE": APACHE_TEXT }),
      pkg("alpha", "Apache-2.0", { LICENSE: APACHE_TEXT.replace(/\n/g, "\n  ") }),
      pkg("dual", "MIT OR GPL-2.0", { LICENSE: MIT_TEXT }),
      pkg("svelte", "MIT", { LICENSE: MIT_TEXT }, "npm"),
      pkg("bare", "MIT", {}, "npm"),
    ],
    policy,
  );
  const text = renderLicenses(checked, { appName: "EarlyMD", appVersion: "9.9.9", ownLicense: OWN_LICENSE });

  it("アプリ名と版、エコシステムごとの件数と一覧を名前順に載せる", () => {
    expect(text.startsWith("EarlyMD 9.9.9 が利用しているライブラリとライセンスの一覧")).toBe(true);
    expect(text).toContain("■ Rust のクレート（ネイティブ側）：3 件");
    expect(text).toContain("■ npm パッケージ（画面側）：2 件");
    expect(text.indexOf("  alpha 1.0.0  Apache-2.0")).toBeLessThan(text.indexOf("  zeta 1.0.0  MIT OR Apache-2.0"));
    expect(text).toContain("  zeta 1.0.0  MIT OR Apache-2.0\n");
    expect(text).toContain("  dual 1.0.0  MIT OR GPL-2.0（GPL 系でない MIT を選択）");
    expect(text).toContain("  bare 1.0.0  MIT（本文ファイルの同梱なし）");
  });

  it("空白だけが違う同じ本文は 1 回だけ載せ、使っているパッケージを並べる", () => {
    expect(text.split("Apache License").length - 1).toBe(1);
    // アプリ自身の節の 1 回と、第三者の本文の 1 回
    expect(text.split("MIT License").length - 1).toBe(2);
    expect(text.slice(text.indexOf("■ ライセンス本文")).split("MIT License").length - 1).toBe(1);
    expect(text).toContain("  Rust: alpha 1.0.0（LICENSE）\n  Rust: zeta 1.0.0（LICENSE-APACHE）");
    expect(text).toContain("  npm: svelte 1.0.0（LICENSE）");
  });

  it("アプリ自身の著作権とライセンスの節を、先頭の行の後・第三者の一覧の前に載せる（LC1）", () => {
    const lines = text.split("\n");
    expect(lines[0]).toBe("EarlyMD 9.9.9 が利用しているライブラリとライセンスの一覧");
    const own = text.indexOf("■ EarlyMD 自身の著作権とライセンス");
    expect(own).toBeGreaterThan(0);
    expect(text.indexOf(OWN_LICENSE.trim())).toBeGreaterThan(own);
    expect(text.indexOf(OWN_LICENSE.trim())).toBeLessThan(text.indexOf("■ Rust のクレート"));
    expect(text).toContain("EarlyMD は MIT ライセンスで提供する。");
    // 第三者の本文のまとめ（同じ本文を 1 回だけ載せる）には入れない
    expect(text.slice(text.indexOf("■ ライセンス本文"))).not.toContain("(own)");
  });

  it("同じ入力からは同じ結果になる（ビルドのたびに差分が出ない）", () => {
    expect(renderLicenses([...checked].reverse(), { appName: "EarlyMD", appVersion: "9.9.9", ownLicense: OWN_LICENSE })).toBe(text);
  });
});
