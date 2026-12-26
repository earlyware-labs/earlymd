// 審査済みの設定（reviewed.json）を読み、検証する。形式が違えば生成を失敗させる。

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Ecosystem, ExtraTextRule } from "./collect.ts";
import type { ExtraIds } from "./spdx.ts";

export interface LicenseAlias {
  /** 宣言の全体（大文字・小文字は区別しない） */
  from: string;
  /** 置き換え後の SPDX の式 */
  to: string;
  reason: string;
}

export interface ReviewedPackage {
  ecosystem: Ecosystem;
  name: string;
  /** そのパッケージに限って認める、SPDX の一覧に無いライセンス ID（LicenseRef-* など） */
  licenses: string[];
  /** そのパッケージに限って認める、SPDX の一覧に無い例外 ID */
  exceptions: string[];
  /** 本文を読んで GPL 系でないと判断した理由 */
  reason: string;
}

export interface ReviewedConfig {
  aliases: LicenseAlias[];
  packages: ReviewedPackage[];
  /** パッケージの中の入れ子のファイルで、一覧に足す本文（LN1。reviewed.json では省いてよい） */
  extraTexts?: ExtraTextRule[];
}

export const REVIEWED_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "reviewed.json");

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim() !== "";
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isNonEmptyString);
}

/** 読み込んだ JSON を検証する。不正なら理由を添えて例外を投げる */
export function parseReviewedConfig(data: unknown, source = "reviewed.json"): ReviewedConfig {
  const fail = (message: string): never => {
    throw new Error(`${source} の形式が正しくない：${message}`);
  };
  if (typeof data !== "object" || data === null) {
    return fail("オブジェクトではない");
  }
  const { aliases, packages, extraTexts = [] } = data as Record<string, unknown>;
  if (!Array.isArray(aliases) || !Array.isArray(packages)) {
    return fail("aliases と packages は配列でなければならない");
  }
  aliases.forEach((a: unknown, i) => {
    const r = a as Record<string, unknown>;
    if (typeof a !== "object" || a === null || !isNonEmptyString(r.from) || !isNonEmptyString(r.to) || !isNonEmptyString(r.reason)) {
      fail(`aliases[${i}] には from・to・reason（空でない文字列）が要る`);
    }
  });
  packages.forEach((p: unknown, i) => {
    const r = p as Record<string, unknown>;
    if (
      typeof p !== "object" ||
      p === null ||
      (r.ecosystem !== "rust" && r.ecosystem !== "npm") ||
      !isNonEmptyString(r.name) ||
      !isStringArray(r.licenses) ||
      !isStringArray(r.exceptions) ||
      !isNonEmptyString(r.reason)
    ) {
      fail(`packages[${i}] には ecosystem（rust か npm）・name・licenses・exceptions（文字列の配列）・reason が要る`);
    }
  });
  if (!Array.isArray(extraTexts)) {
    return fail("extraTexts は配列でなければならない");
  }
  extraTexts.forEach((t: unknown, i) => {
    const r = t as Record<string, unknown>;
    if (
      typeof t !== "object" ||
      t === null ||
      (r.ecosystem !== "rust" && r.ecosystem !== "npm") ||
      !isNonEmptyString(r.name) ||
      !isNonEmptyString(r.file) ||
      !isNonEmptyString(r.reason)
    ) {
      fail(`extraTexts[${i}] には ecosystem（rust か npm）・name・file・reason（空でない文字列）が要る`);
    }
    // パッケージのフォルダの中の相対パス（/ 区切り）に限る。外に出るパスや絶対パスは認めない
    const file = r.file as string;
    if (file.includes("\\") || file.startsWith("/") || /^[A-Za-z]:/.test(file) || file.split("/").some((s) => s === ".." || s === "." || s === "")) {
      fail(`extraTexts[${i}] の file（${file}）はパッケージのフォルダからの / 区切りの相対パスでなければならない`);
    }
  });
  return {
    aliases: aliases as LicenseAlias[],
    packages: packages as ReviewedPackage[],
    extraTexts: extraTexts as ExtraTextRule[],
  };
}

export function loadReviewedConfig(path: string = REVIEWED_CONFIG_PATH): ReviewedConfig {
  return parseReviewedConfig(JSON.parse(readFileSync(path, "utf8")), path);
}

/** 宣言が古い表記に当たれば、SPDX の式に置き換える */
export function applyAlias(config: ReviewedConfig, declared: string): string {
  const key = declared.trim().toLowerCase();
  return config.aliases.find((a) => a.from.trim().toLowerCase() === key)?.to ?? declared;
}

/** そのパッケージに限って認める ID */
export function extraIdsFor(config: ReviewedConfig, ecosystem: Ecosystem, name: string): ExtraIds {
  const entries = config.packages.filter((p) => p.ecosystem === ecosystem && p.name === name);
  return {
    licenses: new Set(entries.flatMap((p) => p.licenses)),
    exceptions: new Set(entries.flatMap((p) => p.exceptions)),
  };
}
