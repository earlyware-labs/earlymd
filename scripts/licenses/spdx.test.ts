import { describe, expect, it } from "vitest";
import {
  chooseNonGpl,
  formatLicense,
  isGplFamily,
  LicenseParseError,
  loadSpdxRegistry,
  looksLikeGplText,
  parseLicense,
  validateLicense,
} from "./spdx.ts";

const registry = loadSpdxRegistry();

/** ID を検証した結果（正規化した式と問題の一覧） */
function validate(text: string, extra?: { licenses: string[]; exceptions: string[] }) {
  const result = validateLicense(
    parseLicense(text),
    registry,
    extra && { licenses: new Set(extra.licenses), exceptions: new Set(extra.exceptions) },
  );
  return { expr: formatLicense(result.expr), problems: result.problems };
}

/** GPL 系を避けて選んだ結果を文字列で返す。避けられないときは null */
function choose(text: string): string | null {
  const chosen = chooseNonGpl(parseLicense(text));
  return chosen === null ? null : formatLicense(chosen);
}

describe("isGplFamily", () => {
  it.each(["GPL-2.0", "GPL-3.0-only", "GPL-2.0-or-later", "GPL-2.0+", "LGPL-2.1", "LGPL-3.0-or-later", "AGPL-3.0", "gpl-3.0", "GPL"])(
    "%s は GPL 系",
    (id) => {
      expect(isGplFamily(id)).toBe(true);
    },
  );

  it.each(["MIT", "Apache-2.0", "MPL-2.0", "BSD-3-Clause", "Unicode-3.0", "GPLv"])("%s は GPL 系ではない", (id) => {
    expect(isGplFamily(id)).toBe(false);
  });
});

describe("chooseNonGpl", () => {
  it("GPL 系を含まない式はそのまま使える", () => {
    expect(choose("MIT")).toBe("MIT");
    expect(choose("MIT OR Apache-2.0")).toBe("MIT");
    expect(choose("(MIT OR Apache-2.0) AND Unicode-3.0")).toBe("MIT AND Unicode-3.0");
    expect(choose("Apache-2.0 WITH LLVM-exception")).toBe("Apache-2.0 WITH LLVM-exception");
  });

  it("古い書き方の「/」を OR として読む", () => {
    expect(choose("MIT/Apache-2.0")).toBe("MIT");
    expect(choose("Apache-2.0 / MIT")).toBe("Apache-2.0");
  });

  it("OR の選択肢に GPL 系があれば、GPL 系でない方を選ぶ", () => {
    expect(choose("GPL-3.0 OR MIT")).toBe("MIT");
    expect(choose("MIT OR Apache-2.0 OR LGPL-2.1-or-later")).toBe("MIT");
    expect(choose("(LGPL-2.1 OR MIT) AND BSD-3-Clause")).toBe("MIT AND BSD-3-Clause");
  });

  it("GPL 系を避けられない式は null を返す", () => {
    expect(choose("GPL-3.0")).toBeNull();
    expect(choose("LGPL-2.1-or-later")).toBeNull();
    expect(choose("AGPL-3.0-only")).toBeNull();
    expect(choose("MIT AND GPL-2.0")).toBeNull();
    expect(choose("(MIT OR Apache-2.0) AND LGPL-3.0")).toBeNull();
    expect(choose("GPL-2.0 WITH Classpath-exception-2.0")).toBeNull();
    expect(choose("GPL-2.0 OR LGPL-2.1")).toBeNull();
  });
});

describe("parseLicense", () => {
  it.each([
    "",
    "SEE LICENSE IN LICENSE.txt",
    "MIT OR",
    "(MIT",
    "MIT)",
    "MIT Apache-2.0",
    "MIT WITH",
    "MIT WITH OR",
    // WITH の左辺は単一のライセンスに限る
    "(MIT OR GPL-3.0-only) WITH LLVM-exception",
    "(Apache-2.0) WITH LLVM-exception",
  ])(
    "解釈できない式「%s」は LicenseParseError を投げる",
    (text) => {
      expect(() => parseLicense(text)).toThrow(LicenseParseError);
    },
  );
});

describe("looksLikeGplText", () => {
  it("GNU の各ライセンス文を見分ける", () => {
    expect(looksLikeGplText("                    GNU GENERAL PUBLIC LICENSE\n Version 3")).toBe(true);
    expect(looksLikeGplText("GNU LESSER GENERAL PUBLIC LICENSE\nVersion 2.1")).toBe(true);
    expect(looksLikeGplText("GNU AFFERO GENERAL PUBLIC LICENSE")).toBe(true);
    expect(looksLikeGplText("MIT License\n\nPermission is hereby granted")).toBe(false);
  });
});

describe("validateLicense（SPDX の一覧による検証）", () => {
  it("既知の ID・例外は通し、正式な表記にそろえる", () => {
    expect(validate("MIT OR Apache-2.0")).toEqual({ expr: "MIT OR Apache-2.0", problems: [] });
    expect(validate("mit/apache-2.0")).toEqual({ expr: "MIT OR Apache-2.0", problems: [] });
    expect(validate("Apache-2.0 WITH llvm-exception")).toEqual({ expr: "Apache-2.0 WITH LLVM-exception", problems: [] });
    expect(validate("(MIT OR Apache-2.0) AND Unicode-3.0").problems).toEqual([]);
    // 廃止された ID・末尾の + も ID としては有効
    expect(validate("GPL-2.0+").problems).toEqual([]);
    expect(validate("GPL-2.0-with-classpath-exception").problems).toEqual([]);
  });

  it.each(["UNKNOWN", "GPLv3", "Foo-1.0"])("一覧に無いライセンス ID「%s」は問題にする", (id) => {
    expect(validate(id).problems).toEqual([`SPDX の一覧にも審査済みの設定にも無いライセンス ID「${id}」`]);
  });

  it("OR の選択肢に一覧に無い ID があれば、他の選択肢が既知でも問題にする", () => {
    expect(validate("MIT OR UNKNOWN").problems).toHaveLength(1);
    expect(validate("(MIT OR Apache-2.0) AND GPLv3").problems).toHaveLength(1);
  });

  it("一覧に無い例外は問題にする", () => {
    expect(validate("MIT WITH Unknown-exception").problems).toEqual([
      "SPDX の一覧にも審査済みの設定にも無い例外 ID「Unknown-exception」",
    ]);
  });

  it("LicenseRef は審査済みとして渡されたときだけ通す", () => {
    expect(validate("LicenseRef-Custom").problems).toHaveLength(1);
    expect(validate("LicenseRef-Custom", { licenses: ["LicenseRef-Custom"], exceptions: [] }).problems).toEqual([]);
    expect(validate("MIT WITH Custom-exception", { licenses: [], exceptions: ["Custom-exception"] }).problems).toEqual([]);
  });
});
