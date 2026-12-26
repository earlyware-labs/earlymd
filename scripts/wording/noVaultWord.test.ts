// VN1：利用者の目に入る文（画面の文字・Rust から画面に出る文・配布物の README.txt）に「Vault」が残っていないことの確かめ。
// 画面と README では「ノート保管フォルダ」（狭い所は「保管フォルダ」）と書く（2026-12-19 に決めた。設計書 12 章）。
// 識別子・コメント・開発者向けのログは対象外（userText.ts が集めない）。

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { rustTexts, svelteTexts, tsTexts, VAULT_WORD, withVaultWord } from "./userText.ts";

const ROOT = join(import.meta.dirname, "..", "..");

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? walk(path) : [path];
  });
}

const rel = (path: string): string => relative(ROOT, path).split(sep).join("/");

/**
 * 画面のコードのうち、製品の画面に出ないもの：
 * 試験（*.test.ts と testing/ の部品）と、モックの IPC（src/lib/ipc/mock/。開発時にブラウザだけで動かすための見本。製品では使わない）
 */
function isProductFrontend(path: string): boolean {
  const p = rel(path);
  if (!/\.(ts|svelte)$/.test(p)) return false;
  if (/\.test\.ts$/.test(p) || p.includes("/testing/")) return false;
  if (p.startsWith("src/lib/ipc/mock/")) return false;
  return true;
}

/** Rust の製品のコード（試験のファイル：tests.rs・*_tests.rs・tests/ の下は除く） */
function isProductRust(path: string): boolean {
  const p = rel(path);
  if (!p.endsWith(".rs")) return false;
  return !/(^|\/)tests\.rs$/.test(p) && !/_tests\.rs$/.test(p) && !p.includes("/tests/");
}

/**
 * 開発者向けのログにだけ出る Rust の文字列（呼び出しの形からは分からないもの）。
 * watcher.rs の rescan_failed(now, why) の why は、同じ関数の eprintln! にだけ渡る（画面・IPC には出ない）
 */
const DEV_ONLY_RUST: ReadonlyArray<{ readonly file: string; readonly text: string }> = [
  { file: "src-tauri/src/watcher.rs", text: "Vault の最上位を読みきれなかった" },
];

describe("利用者に出る文に「Vault」が残っていない（VN1）", () => {
  it("画面のコード（Svelte・TS の文字列とマークアップの字）", () => {
    const files = walk(join(ROOT, "src")).filter(isProductFrontend);
    expect(files.length).toBeGreaterThan(50);
    const left = files.flatMap((path) => {
      const source = readFileSync(path, "utf8");
      const texts = path.endsWith(".svelte") ? svelteTexts(source) : tsTexts(source, path);
      return withVaultWord(texts).map((t) => `${rel(path)}:${t.line}: ${t.text}`);
    });
    expect(left).toEqual([]);
  });

  it("index.html", () => {
    const html = readFileSync(join(ROOT, "index.html"), "utf8").replace(/<!--[\s\S]*?-->/g, "");
    expect(VAULT_WORD.test(html)).toBe(false);
  });

  it("Rust の製品のコードの文字列（開発者向けのログ・試験を除く）", () => {
    const files = walk(join(ROOT, "src-tauri", "src")).filter(isProductRust);
    expect(files.length).toBeGreaterThan(30);
    const left = files.flatMap((path) =>
      withVaultWord(rustTexts(readFileSync(path, "utf8")))
        .filter((t) => !DEV_ONLY_RUST.some((d) => rel(path) === d.file && t.text === d.text))
        .map((t) => `${rel(path)}:${t.line}: ${t.text}`),
    );
    expect(left).toEqual([]);
  });

  it("開発者向けとして残した Rust の文字列が、今もそのソースにある（消えたら一覧から外す）", () => {
    for (const d of DEV_ONLY_RUST) {
      const texts = rustTexts(readFileSync(join(ROOT, d.file), "utf8")).map((t) => t.text);
      expect(texts, d.file).toContain(d.text);
    }
  });

  it("配布物の README.txt（他の製品の言葉「Obsidian の Vault」だけは残す）", () => {
    const lines = readFileSync(join(ROOT, "docs", "release", "README.txt"), "utf8").split(/\r?\n/);
    const left = lines
      .map((line, i) => ({ line: i + 1, text: line.replaceAll("Obsidian の Vault", "") }))
      .filter((l) => VAULT_WORD.test(l.text))
      .map((l) => `${l.line}: ${lines[l.line - 1] ?? ""}`);
    expect(left).toEqual([]);
    // 新しい言葉が使われていること（置き換えを取り消したら気づく）
    expect(lines.some((l) => l.includes("ノート保管フォルダ"))).toBe(true);
  });
});
