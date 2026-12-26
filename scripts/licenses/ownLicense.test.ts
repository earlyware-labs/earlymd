// EarlyMD 自身の著作権の表示とライセンス（MIT・Earlyware Labs。LC1、設計書 14 章）の確かめ。
// LICENSE の本文が SPDX の MIT と同じ文であること、メタデータ（package.json・package-lock.json・Cargo.toml・
// tauri.conf.json）の値、開発用の起動の文（plugin.ts）を確かめる。画面の定数（appInfo.ts）は src/lib/appInfo.test.ts。
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROJECT_ROOT, readOwnLicense } from "./generate.ts";
import { devLicensesText } from "./plugin.ts";
import { LicenseCheckError } from "./render.ts";
import { makeTree } from "./fixtures.ts";

const read = (path: string): string => readFileSync(join(PROJECT_ROOT, path), "utf8");

const COPYRIGHT_NOTICE = "Copyright (c) 2026 Earlyware Labs";
const APP_LICENSE = "MIT";

/**
 * MIT の本文。語句と句読点は SPDX の MIT（https://spdx.org/licenses/MIT.html）と同じで、行の折り返しと空行は
 * GitHub・choosealicense.com の MIT のひな形と同じ。著作権の行は <year> <copyright holders> を埋めたもの
 */
const SPDX_MIT = `MIT License

Copyright (c) 2026 Earlyware Labs

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

describe("EarlyMD 自身のライセンス（LC1）", () => {
  it("LICENSE は SPDX の MIT の本文で、著作権の行は「Copyright (c) 2026 Earlyware Labs」", () => {
    const license = read("LICENSE");
    expect(license).toBe(SPDX_MIT);
    expect(license.split("\n")[2]).toBe(COPYRIGHT_NOTICE);
    // 改行は LF（.gitattributes）。著作権者は Earlyware Labs だけ（個人の名前・メールアドレスを書かない）
    expect(license).not.toContain("\r");
    expect(license).not.toMatch(/@|<[^>]*>/);
  });

  it("package.json・package-lock.json：license が MIT、private は true のまま、author は書かない", () => {
    const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
    expect(pkg.license).toBe(APP_LICENSE);
    expect(pkg.private).toBe(true);
    for (const key of ["author", "contributors", "maintainers"]) {
      expect(pkg, key).not.toHaveProperty(key);
    }
    const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, Record<string, unknown>> };
    expect(lock.packages[""]?.license).toBe(APP_LICENSE);
  });

  it("Cargo.toml：[package] の license が MIT、authors は書かない", () => {
    const cargo = read("src-tauri/Cargo.toml");
    const pkgSection = /^\[package\]\r?\n([\s\S]*?)(?=^\[)/m.exec(cargo)?.[1] ?? "";
    expect(pkgSection).toMatch(/^license = "MIT"$/m);
    expect(cargo).not.toMatch(/^authors\s*=/m);
  });

  it("tauri.conf.json：bundle.copyright（exe の「著作権」）と bundle.publisher（exe の「会社名」）", () => {
    const conf = JSON.parse(read("src-tauri/tauri.conf.json")) as { bundle: Record<string, unknown> };
    expect(conf.bundle.copyright).toBe(COPYRIGHT_NOTICE);
    expect(conf.bundle.publisher).toBe("Earlyware Labs");
  });

  it("開発用の起動の文（画面の一覧の欄）にも、製品ビルドと同じ節で LICENSE の本文を載せる", () => {
    const text = devLicensesText(PROJECT_ROOT);
    expect(text.startsWith("■ EarlyMD 自身の著作権とライセンス\n")).toBe(true);
    expect(text).toContain(SPDX_MIT.trim());
    expect(text).toContain("開発用の起動ではライセンス一覧を作らない。");
  });

  it("LICENSE が無ければ一覧を作らない（ビルドを失敗させる）", () => {
    const root = makeTree({ "package.json": "{}" });
    try {
      expect(() => readOwnLicense(root)).toThrow(LicenseCheckError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
