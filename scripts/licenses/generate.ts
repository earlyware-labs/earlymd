// ライセンス一覧（LICENSES.txt）の本文を作る。画面の製品ビルド（vite build）の中で plugin.ts から呼ばれる。
// 外部通信はしない（cargo metadata --offline、package-lock.json・node_modules・SPDX の ID 一覧の読み込みだけ）。

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectNpmPackages,
  collectRustPackages,
  type ExtraTextRule,
  type PackageLicense,
  readCargoMetadata,
  readPackageLock,
  resolveBundledPackages,
} from "./collect.ts";
import { checkPackages, LicenseCheckError, type LicensePolicy, renderLicenses } from "./render.ts";
import { loadReviewedConfig } from "./reviewed.ts";
import { loadSpdxRegistry } from "./spdx.ts";

/** リポジトリ直下 */
export const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 生成先。配布物（R1）で exe と一緒に同梱する */
export const OUTPUT_PATH = join(PROJECT_ROOT, "build", "LICENSES.txt");

export function loadPolicy(): LicensePolicy {
  return { registry: loadSpdxRegistry(), reviewed: loadReviewedConfig() };
}

/** アプリ自身のライセンスの本文（リポジトリ直下の LICENSE。LC1）を読む。無ければ LicenseCheckError */
export function readOwnLicense(projectRoot: string = PROJECT_ROOT): string {
  const path = join(projectRoot, "LICENSE");
  if (!existsSync(path)) {
    throw new LicenseCheckError([`アプリ自身のライセンスの本文（${path}）が無い`]);
  }
  return readFileSync(path, "utf8");
}

/**
 * 審査済みの設定の入れ子のファイル（extraTexts）のうち、製品の依存のどれにも当たらないもの（LN1）。
 * 依存が外れたのに設定が残れば、見直しを促すために生成を失敗させる
 */
export function unusedExtraTexts(rules: readonly ExtraTextRule[], packages: readonly PackageLicense[]): string[] {
  return rules
    .filter((r) => !packages.some((p) => p.ecosystem === r.ecosystem && p.name === r.name))
    .map((r) => `審査済みの設定（reviewed.json の extraTexts）の ${r.ecosystem} ${r.name}（${r.file}）が製品の依存に無い。設定を見直すこと`);
}

export interface GeneratedLicenses {
  text: string;
  /** 一覧に載せた npm パッケージの lockfile のキー */
  npmKeys: string[];
}

/**
 * Rust の製品の依存と、画面のバンドルに取り込まれた npm パッケージ（moduleIds から実体を解決したもの）の
 * ライセンス一覧を作る。検査に通らなければ LicenseCheckError を投げる。
 */
export function generateLicenses(
  moduleIds: Iterable<string>,
  projectRoot: string = PROJECT_ROOT,
  policy: LicensePolicy = loadPolicy(),
): GeneratedLicenses {
  const pkg = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as { version: string };
  const lock = readPackageLock(projectRoot);
  const bundled = resolveBundledPackages(projectRoot, moduleIds, lock);
  if (bundled.problems.length > 0) {
    throw new LicenseCheckError(bundled.problems);
  }
  const extraTexts = policy.reviewed.extraTexts ?? [];
  const rust = collectRustPackages(readCargoMetadata(join(projectRoot, "src-tauri", "Cargo.toml")), extraTexts);
  const npm = collectNpmPackages(projectRoot, bundled.keys, lock, extraTexts);
  const unused = unusedExtraTexts(extraTexts, [...rust, ...npm]);
  if (unused.length > 0) {
    throw new LicenseCheckError(unused);
  }
  const checked = checkPackages([...rust, ...npm], policy);
  return {
    text: renderLicenses(checked, { appName: "EarlyMD", appVersion: pkg.version, ownLicense: readOwnLicense(projectRoot) }),
    npmKeys: bundled.keys,
  };
}
