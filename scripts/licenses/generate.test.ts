// このリポジトリの画面を実際に製品ビルドし（出力はメモリ上だけ）、一覧が出力と一致することを確かめる。
// cargo metadata --offline も実行する。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { build, type Rolldown } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type GeneratedLicenses, PROJECT_ROOT } from "./generate.ts";
import { licensesPlugin } from "./plugin.ts";

/** モジュールのパスから node_modules 内のパッケージ名を取り出す（plugin とは別の、素朴な方法で） */
function packageNamesIn(moduleIds: string[]): Set<string> {
  const names = new Set<string>();
  for (const id of moduleIds) {
    const m = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/](?!.*[\\/]node_modules[\\/])/.exec(id);
    if (m !== null) {
      names.add(m[1].replace("\\", "/"));
    }
  }
  return names;
}

/** 一覧の「npm パッケージ」の節に載っている名前 */
function npmSectionNames(text: string): Set<string> {
  const section = text.slice(text.indexOf("■ npm パッケージ"), text.indexOf("■ ライセンス本文"));
  return new Set(
    section
      .split("\n")
      .filter((line) => /^ {2}\S+ \S+ {2}/.test(line))
      .map((line) => line.trim().split(" ")[0]),
  );
}

describe("製品ビルドでのライセンス一覧（このリポジトリ）", () => {
  const workDir = mkdtempSync(join(tmpdir(), "earlymd-licenses-build-"));
  const outputPath = join(workDir, "LICENSES.txt");
  let generated: GeneratedLicenses | undefined;
  let moduleIds: string[] = [];
  let chunks: Rolldown.OutputChunk[] = [];

  beforeAll(async () => {
    const output = await build({
      root: PROJECT_ROOT,
      configFile: false,
      logLevel: "silent",
      plugins: [
        svelte(),
        licensesPlugin({
          projectRoot: PROJECT_ROOT,
          outputPath,
          onGenerated: (result, ids) => {
            generated = result;
            moduleIds = ids;
          },
        }),
      ],
      build: { write: false, outDir: join(workDir, "dist"), target: "es2022" },
    });
    const outputs = Array.isArray(output) ? output : [output];
    chunks = outputs.flatMap((o) => ("output" in o ? o.output : [])).flatMap((item) => (item.type === "chunk" ? [item] : []));
  }, 120_000);

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("npm の一覧は、出力に実際に取り込まれたパッケージと一致する", () => {
    expect(generated).toBeDefined();
    const text = generated?.text ?? "";
    const bundled = packageNamesIn(moduleIds);
    expect(bundled.size).toBeGreaterThan(0);
    expect(npmSectionNames(text)).toEqual(bundled);
    expect(bundled.has("svelte")).toBe(true);
  });

  it("svelte のコンパイラだけが使う依存や開発時の依存は載せない", () => {
    const names = npmSectionNames(generated?.text ?? "");
    for (const name of ["acorn", "@sveltejs/acorn-typescript", "zimmerframe", "@types/estree", "magic-string", "vite", "vitest"]) {
      expect(names.has(name), name).toBe(false);
    }
  });

  it("Rust の製品の依存を載せ、検査を通る", () => {
    const text = generated?.text ?? "";
    expect(text).toMatch(/^ {2}tauri \S+ {2}/m);
    expect(text).toMatch(/^ {2}pulldown-cmark \S+ {2}/m);
    expect(text).toContain("■ ライセンス本文");
  });

  it("一覧を画面の出力に埋め込み、LICENSES.txt にも同じ内容を書く", () => {
    const text = generated?.text ?? "";
    const embedded = chunks.filter((c) => c.code.includes(JSON.stringify(text)));
    expect(embedded).toHaveLength(1);
    expect(chunks.some((c) => c.code.includes("__EARLYMD_LICENSES_TEXT__"))).toBe(false);
    expect(readFileSync(outputPath, "utf8")).toBe(text);
  });

  it("EarlyMD 自身の著作権とライセンス（LICENSE の本文）を、先頭の行の後・第三者の一覧の前に載せる（LC1）", () => {
    const text = generated?.text ?? "";
    const license = readFileSync(join(PROJECT_ROOT, "LICENSE"), "utf8").trim();
    const own = text.indexOf("■ EarlyMD 自身の著作権とライセンス");
    expect(text.split("\n")[0]).toMatch(/^EarlyMD \S+ が利用しているライブラリとライセンスの一覧$/);
    expect(own).toBeGreaterThan(0);
    expect(text.indexOf(license)).toBeGreaterThan(own);
    expect(text.indexOf(license)).toBeLessThan(text.indexOf("■ Rust のクレート"));
    expect(text).toContain("Copyright (c) 2026 Earlyware Labs");
  });

  // LN1：@mermaid-js/* が移植の元（d3 など）の著作権の表示を THIRD_PARTY_NOTICES に持つ。BSD-3-Clause は配布物に表示を求める
  it("Mermaid の THIRD_PARTY_NOTICES（d3 の作者の BSD-3-Clause・ISC の表示）を載せる", () => {
    const text = generated?.text ?? "";
    for (const name of ["mermaid", "@mermaid-js/core", "@mermaid-js/diagram-sankey", "@mermaid-js/diagram-treemap"]) {
      expect(text, name).toMatch(new RegExp(`^ {2}npm: ${name.replace("/", "\\/")} \\S+（THIRD_PARTY_NOTICES）$`, "m"));
    }
    expect(text).toContain("d3-sankey is used under the BSD 3-Clause License:");
    expect(text).toContain("Copyright 2015, Mike Bostock");
    expect(text).toContain("Copyright 2010-2021 Mike Bostock");
    expect(text).toContain("Copyright 2016, Ben Frederickson");
  });

  it("Rust のクレートに取り込まれたコードの本文（審査済みの設定の入れ子のファイル）を載せる", () => {
    const text = generated?.text ?? "";
    expect(text).toMatch(/^ {2}Rust: tracing-core \S+（src\/spin\/LICENSE）$/m);
    expect(text).toContain("Copyright (c) 2014 Mathijs van de Nes");
    expect(text).toMatch(/^ {2}Rust: regex-syntax \S+（src\/unicode_tables\/LICENSE-UNICODE）$/m);
  });

  it("版は package.json・tauri.conf.json・Cargo.toml で一致している（画面の版表示が正しい）", () => {
    const read = (path: string) => readFileSync(join(PROJECT_ROOT, path), "utf8");
    const npmVersion = (JSON.parse(read("package.json")) as { version: string }).version;
    const tauriVersion = (JSON.parse(read("src-tauri/tauri.conf.json")) as { version: string }).version;
    const cargoVersion = /^version = "([^"]+)"/m.exec(read("src-tauri/Cargo.toml"))?.[1];
    expect(tauriVersion).toBe(npmVersion);
    expect(cargoVersion).toBe(npmVersion);
    expect(generated?.text.startsWith(`EarlyMD ${npmVersion} が`)).toBe(true);
  });
});
