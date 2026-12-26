import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CargoMetadata,
  collectNpmPackages,
  collectRustPackages,
  extraTextFilesFor,
  lockKeyFromModuleId,
  npmLicenseField,
  npmNameFromLockKey,
  type PackageLock,
  readLicenseTexts,
  resolveBundledPackages,
} from "./collect.ts";
import { APACHE_TEXT, BSD_NOTICE, makeTree, MIT_TEXT } from "./fixtures.ts";
import { checkPackages, LicenseCheckError, renderLicenses } from "./render.ts";
import { loadSpdxRegistry } from "./spdx.ts";

const roots: string[] = [];
function tree(files: Record<string, string>): string {
  const root = makeTree(files);
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("npm：バンドルに取り込まれたパッケージの実体の解決", () => {
  // 通常の依存 lib@1 と、開発時だけの依存 tool が抱える同名の別版 lib@2 が並ぶ構成
  const lock: PackageLock = {
    lockfileVersion: 3,
    packages: {
      "": {},
      "node_modules/lib": { version: "1.0.0", license: "MIT" },
      "node_modules/@scope/helper": { version: "2.0.0", license: "Apache-2.0" },
      "node_modules/lib/node_modules/nested": { version: "0.1.0", license: "ISC" },
      "node_modules/tool": { version: "1.0.0", dev: true, license: "MIT" },
      "node_modules/tool/node_modules/lib": { version: "2.0.0", dev: true, license: "MIT" },
      "node_modules/both-dev": { version: "1.0.0", devOptional: true, license: "MIT" },
      "node_modules/leftover": { version: "1.0.0", extraneous: true, license: "MIT" },
    },
  };
  const root = "C:\\app";
  const mod = (path: string) => `C:\\app\\${path.replace(/\//g, "\\")}`;

  it("モジュールのパスを lockfile のキーに解決する", () => {
    expect(lockKeyFromModuleId(root, mod("node_modules/lib/index.js"))).toBe("node_modules/lib");
    expect(lockKeyFromModuleId(root, "c:/APP/node_modules/@scope/helper/dist/a.js?v=1")).toBe("node_modules/@scope/helper");
    expect(lockKeyFromModuleId(root, mod("node_modules/tool/node_modules/lib/x.js"))).toBe("node_modules/tool/node_modules/lib");
    expect(lockKeyFromModuleId(root, mod("src/App.svelte"))).toBeNull();
    expect(lockKeyFromModuleId(root, "\0vite/preload-helper.js")).toBeNull();
    expect(lockKeyFromModuleId(root, "D:/other/node_modules/lib/index.js")).toBe("outside");
  });

  it("通常の依存の実体だけを集め、重複を除く", () => {
    const result = resolveBundledPackages(
      root,
      [
        mod("src/main.ts"),
        mod("node_modules/lib/index.js"),
        mod("node_modules/lib/util.js"),
        mod("node_modules/lib/node_modules/nested/index.js"),
        mod("node_modules/@scope/helper/index.js"),
      ],
      lock,
    );
    expect(result).toEqual({
      keys: ["node_modules/@scope/helper", "node_modules/lib", "node_modules/lib/node_modules/nested"],
      problems: [],
    });
  });

  it("同名の通常の依存（lib@1）があっても、開発時だけの別版（lib@2）を取り込めば失敗にする", () => {
    const result = resolveBundledPackages(root, [mod("node_modules/tool/node_modules/lib/index.js")], lock);
    expect(result.keys).toEqual([]);
    expect(result.problems).toEqual([
      "開発時だけの依存が取り込まれた：node_modules/tool/node_modules/lib（2.0.0）。画面に組み込むライブラリは package.json の dependencies に置くこと",
    ]);
  });

  it("開発時だけ・余分・lockfile に無い・リポジトリの外のパッケージは失敗にする", () => {
    const result = resolveBundledPackages(
      root,
      [
        mod("node_modules/both-dev/index.js"),
        mod("node_modules/leftover/index.js"),
        mod("node_modules/unknown/index.js"),
        "D:/other/node_modules/lib/index.js",
      ],
      lock,
    );
    expect(result.keys).toEqual([]);
    expect(result.problems).toHaveLength(4);
  });
});

describe("collectNpmPackages", () => {
  const lock: PackageLock = {
    lockfileVersion: 3,
    packages: {
      "node_modules/lib": { version: "1.0.0", license: "MIT" },
      "node_modules/@scope/helper": { version: "2.0.0", license: "Apache-2.0" },
      "node_modules/lib/node_modules/nested": { version: "0.1.0", license: "ISC" },
    },
  };

  function project(): string {
    return tree({
      "node_modules/lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", license: "MIT" }),
      "node_modules/lib/LICENSE": MIT_TEXT,
      "node_modules/lib/README.md": "読み飛ばす",
      "node_modules/@scope/helper/package.json": JSON.stringify({
        name: "@scope/helper",
        version: "2.0.0",
        licenses: [{ type: "Apache-2.0" }],
      }),
      "node_modules/@scope/helper/LICENSE-APACHE": APACHE_TEXT,
      "node_modules/lib/node_modules/nested/package.json": JSON.stringify({ name: "nested", version: "0.1.0", license: "ISC" }),
    });
  }

  it("指定したキーのパッケージについて、package.json のライセンス（古い licenses 配列を含む）と本文を読む", () => {
    const keys = ["node_modules/@scope/helper", "node_modules/lib", "node_modules/lib/node_modules/nested"];
    const byName = new Map(collectNpmPackages(project(), keys, lock).map((p) => [p.name, p]));
    expect([...byName.keys()]).toEqual(["@scope/helper", "lib", "nested"]);
    expect(byName.get("lib")).toMatchObject({
      ecosystem: "npm",
      version: "1.0.0",
      license: "MIT",
      texts: [{ file: "LICENSE", content: MIT_TEXT }],
    });
    expect(byName.get("@scope/helper")).toMatchObject({ license: "Apache-2.0", texts: [{ file: "LICENSE-APACHE" }] });
    expect(byName.get("nested")?.texts).toEqual([]);
  });

  it("パッケージが node_modules に無ければ失敗する", () => {
    expect(() => collectNpmPackages(tree({}), ["node_modules/lib"], lock)).toThrow(/npm install/);
  });

  it("package.json に宣言が無いときに限り、lockfile の license で補う", () => {
    const root = tree({ "node_modules/lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0" }) });
    const [p] = collectNpmPackages(root, ["node_modules/lib"], lock);
    expect(p.license).toBe("MIT");
    expect(p.licenseProblem).toBeUndefined();
  });

  // 回帰テスト：壊れた宣言を lockfile の MIT で補って検査を通してしまわない
  it.each([{}, 123, { type: 123 }, "", [], null])(
    "宣言が不正（license: %j）なら lockfile の MIT で補わず、検査で失敗する",
    (license) => {
      const root = tree({ "node_modules/lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", license }) });
      const packages = collectNpmPackages(root, ["node_modules/lib"], lock);
      expect(packages[0]).toMatchObject({ license: null, licenseProblem: expect.stringContaining("解析できない") });
      const policy = { registry: loadSpdxRegistry(), reviewed: { aliases: [], packages: [] } };
      expect(() => checkPackages(packages, policy)).toThrow(LicenseCheckError);
      expect(() => checkPackages(packages, policy)).toThrow(/npm lib 1\.0\.0：ライセンスの宣言が不正/);
    },
  );

  it("licenses 配列が不正でも lockfile で補わない", () => {
    const root = tree({
      "node_modules/lib/package.json": JSON.stringify({ name: "lib", version: "1.0.0", licenses: [{ type: "MIT" }, {}] }),
    });
    expect(collectNpmPackages(root, ["node_modules/lib"], lock)[0].licenseProblem).toContain("licenses");
  });
});

describe("npmLicenseField・npmNameFromLockKey", () => {
  it("license の各形式を式にする", () => {
    expect(npmLicenseField({ license: "MIT" })).toEqual({ kind: "ok", license: "MIT" });
    expect(npmLicenseField({ license: { type: "BSD-3-Clause" } })).toEqual({ kind: "ok", license: "BSD-3-Clause" });
    expect(npmLicenseField({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] })).toEqual({
      kind: "ok",
      license: "MIT OR Apache-2.0",
    });
  });

  it("宣言が無い場合と、解析できない場合を区別する", () => {
    expect(npmLicenseField({})).toEqual({ kind: "absent" });
    for (const license of [{}, 123, { type: 123 }, "", " ", [], [{ type: "MIT" }, 1], null]) {
      expect(npmLicenseField({ license }).kind, JSON.stringify(license)).toBe("invalid");
    }
    // license が壊れていれば、licenses が正しくても頼らない
    expect(npmLicenseField({ license: 123, licenses: [{ type: "MIT" }] }).kind).toBe("invalid");
  });

  it("入れ子・スコープ付きのキーから名前を取り出す", () => {
    expect(npmNameFromLockKey("node_modules/a")).toBe("a");
    expect(npmNameFromLockKey("node_modules/a/node_modules/@s/b")).toBe("@s/b");
  });
});

describe("collectRustPackages", () => {
  function metadata(root: string): CargoMetadata {
    const pkg = (name: string, license: string | null, licenseFile: string | null = null) => ({
      id: `${name}-id`,
      name,
      version: "1.0.0",
      license,
      license_file: licenseFile,
      manifest_path: join(root, name, "Cargo.toml"),
    });
    const dep = (name: string, kind: string | null) => ({ pkg: `${name}-id`, dep_kinds: [{ kind }] });
    return {
      packages: [
        pkg("app", null),
        pkg("runtime", "MIT OR Apache-2.0"),
        pkg("transitive", "MIT"),
        pkg("codegen", "Apache-2.0"),
        pkg("testonly", "MIT"),
        pkg("custom", null, "COPYING.txt"),
      ],
      resolve: {
        root: "app-id",
        nodes: [
          { id: "app-id", deps: [dep("runtime", null), dep("codegen", "build"), dep("testonly", "dev")] },
          { id: "runtime-id", deps: [dep("transitive", null), dep("custom", null)] },
          { id: "transitive-id", deps: [] },
          { id: "codegen-id", deps: [] },
          { id: "testonly-id", deps: [dep("transitive", null)] },
          { id: "custom-id", deps: [] },
        ],
      },
    };
  }

  function crates(): string {
    return tree({
      "runtime/LICENSE-MIT": MIT_TEXT,
      "runtime/LICENSE-APACHE": APACHE_TEXT,
      "transitive/LICENSE": MIT_TEXT,
      "codegen/Cargo.toml": "",
      "testonly/LICENSE": MIT_TEXT,
      "custom/COPYING.txt": "独自の許諾文",
    });
  }

  it("製品のクレート自身と dev-dependencies を除き、通常の依存と build-dependencies を辿る", () => {
    const names = collectRustPackages(metadata(crates()))
      .map((p) => p.name)
      .sort();
    expect(names).toEqual(["codegen", "custom", "runtime", "transitive"]);
  });

  it("LICENSE-* と license-file の本文を読む", () => {
    const byName = new Map(collectRustPackages(metadata(crates())).map((p) => [p.name, p]));
    expect(byName.get("runtime")?.texts.map((t) => t.file)).toEqual(["LICENSE-APACHE", "LICENSE-MIT"]);
    expect(byName.get("custom")).toMatchObject({ license: null, texts: [{ file: "COPYING.txt", content: "独自の許諾文" }] });
    expect(byName.get("codegen")?.texts).toEqual([]);
  });
});

// LN1：LICENSE の名前に当たらない、第三者の著作権の表示を持つファイル（THIRD_PARTY_NOTICES など）も拾う
describe("readLicenseTexts（第三者の表示のファイル。LN1）", () => {
  it("THIRD_PARTY_NOTICES・ThirdPartyNotices.txt・NOTICES・LICENSES.md と、直下の LICENSES フォルダの中を拾う", () => {
    const dir = tree({
      "LICENSE": MIT_TEXT,
      "THIRD_PARTY_NOTICES": BSD_NOTICE,
      "ThirdPartyNotices.txt": "表示 2",
      "third-party-licenses.md": "表示 3",
      "NOTICES": "表示 4",
      "LICENSES.md": "表示 5",
      "LICENSES/MIT.txt": MIT_TEXT,
      "LICENSES/Apache-2.0.txt": APACHE_TEXT,
    });
    expect(readLicenseTexts(dir).map((t) => t.file)).toEqual([
      "LICENSE",
      "LICENSES.md",
      "LICENSES/Apache-2.0.txt",
      "LICENSES/MIT.txt",
      "NOTICES",
      "THIRD_PARTY_NOTICES",
      "ThirdPartyNotices.txt",
      "third-party-licenses.md",
    ]);
  });

  it("関係のないファイル（README・AUTHORS・CHANGELOG・.license_template・入れ子の LICENSE）は拾わない", () => {
    const dir = tree({
      "LICENSE": MIT_TEXT,
      "README.md": "## License\nMIT",
      "AUTHORS": "名前の一覧",
      "CHANGELOG.md": "変更履歴",
      ".license_template": "// SPDX-License-Identifier: MIT",
      "notes.txt": "メモ",
      "src/vendored/LICENSE": MIT_TEXT,
      "dist/THIRD_PARTY_NOTICES": "入れ子",
    });
    expect(readLicenseTexts(dir).map((t) => t.file)).toEqual(["LICENSE"]);
  });

  it("審査済みの設定に載せた入れ子のファイル（取り込んだコードの本文）を足す。無ければ失敗する", () => {
    const dir = tree({ "LICENSE": MIT_TEXT, "src/spin/LICENSE": "The MIT License (MIT)\n\nCopyright (c) 2014 Someone\n" });
    expect(readLicenseTexts(dir, null, ["src/spin/LICENSE"]).map((t) => t.file)).toEqual(["LICENSE", "src/spin/LICENSE"]);
    expect(() => readLicenseTexts(dir, null, ["src/missing/LICENSE"])).toThrow(/src\/missing\/LICENSE/);
  });

  it("入れ子のファイルの実体が、ジャンクションを辿ってパッケージのフォルダの外にあれば失敗する", () => {
    const outside = tree({ "LICENSE": "パッケージの外の本文" });
    const dir = tree({ "LICENSE": MIT_TEXT });
    symlinkSync(outside, join(dir, "vendor"), "junction");
    mkdirSync(join(dir, "LICENSES"));
    symlinkSync(outside, join(dir, "LICENSES", "inner"), "junction");
    expect(() => readLicenseTexts(dir, null, ["vendor/LICENSE"])).toThrow(/パッケージのフォルダの外/);
    // LICENSES/ の中のジャンクション（フォルダ）は直下のファイルでないので読まない
    expect(readLicenseTexts(dir).map((t) => t.file)).toEqual(["LICENSE"]);
  });

  it("THIRD_PARTY_NOTICES を持つ npm パッケージは、LICENSE に続けてその本文を一覧に載せる", () => {
    const root = tree({
      "node_modules/@scope/diagram/package.json": JSON.stringify({ name: "@scope/diagram", version: "1.0.0", license: "MIT" }),
      "node_modules/@scope/diagram/LICENSE": MIT_TEXT,
      "node_modules/@scope/diagram/THIRD_PARTY_NOTICES": BSD_NOTICE,
    });
    const lock: PackageLock = { lockfileVersion: 3, packages: { "node_modules/@scope/diagram": { version: "1.0.0" } } };
    const packages = collectNpmPackages(root, ["node_modules/@scope/diagram"], lock);
    expect(packages[0].texts.map((t) => t.file)).toEqual(["LICENSE", "THIRD_PARTY_NOTICES"]);
    const policy = { registry: loadSpdxRegistry(), reviewed: { aliases: [], packages: [] } };
    const text = renderLicenses(checkPackages(packages, policy), { appName: "App", appVersion: "1.0.0", ownLicense: MIT_TEXT });
    expect(text).toContain("npm: @scope/diagram 1.0.0（THIRD_PARTY_NOTICES）");
    expect(text).toContain("Copyright 2015, Mike Bostock");
    expect(text).toMatch(/^ {2}@scope\/diagram 1\.0\.0 {2}MIT（第三者の表示：THIRD_PARTY_NOTICES）$/m);
    expect(text.indexOf("npm: @scope/diagram 1.0.0（LICENSE）")).toBeLessThan(
      text.indexOf("npm: @scope/diagram 1.0.0（THIRD_PARTY_NOTICES）"),
    );
  });

  it("審査済みの設定の入れ子のファイルを、Rust・npm のパッケージ名で当てる", () => {
    const rules = [
      { ecosystem: "rust" as const, name: "core", file: "src/spin/LICENSE", reason: "r" },
      { ecosystem: "npm" as const, name: "core", file: "vendor/LICENSE", reason: "r" },
    ];
    expect(extraTextFilesFor(rules, "rust", "core")).toEqual(["src/spin/LICENSE"]);
    expect(extraTextFilesFor(rules, "npm", "core")).toEqual(["vendor/LICENSE"]);
    expect(extraTextFilesFor(rules, "rust", "other")).toEqual([]);
  });
});
