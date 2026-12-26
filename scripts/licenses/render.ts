// 集めたライセンス情報を検査し、LICENSES.txt の本文を組み立てる。

import type { PackageLicense } from "./collect.ts";
import { applyAlias, extraIdsFor, type ReviewedConfig } from "./reviewed.ts";
import {
  chooseNonGpl,
  formatLicense,
  LicenseParseError,
  looksLikeGplText,
  mentionsGpl,
  parseLicense,
  type SpdxRegistry,
  validateLicense,
} from "./spdx.ts";

export interface CheckedPackage extends PackageLicense {
  /** 一覧に載せる式（ID を正式な表記にそろえたもの。古い表記を置き換えたときは宣言を添える） */
  display: string;
  /** 宣言に GPL 系の選択肢があり、GPL 系でない方を選んだときの選択結果。それ以外は null */
  chosenOverGpl: string | null;
}

/** 検査に使う ID の一覧と審査済みの設定 */
export interface LicensePolicy {
  registry: SpdxRegistry;
  reviewed: ReviewedConfig;
}

export class LicenseCheckError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`ライセンスの検査に失敗した（${problems.length} 件）：\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.problems = problems;
  }
}

const ECOSYSTEM_LABEL = { rust: "Rust", npm: "npm" } as const;

function label(p: PackageLicense): string {
  return `${ECOSYSTEM_LABEL[p.ecosystem]} ${p.name} ${p.version}`;
}

/**
 * 次のどれかに当たるパッケージがあれば LicenseCheckError を投げる。
 * - ライセンスの宣言が無い・式として解釈できない
 * - SPDX の一覧に無い ID・例外を使っている（審査済みの設定に載っているものを除く）
 * - GPL 系（GPL・AGPL・LGPL）を避けられない、または宣言に無い GPL 系の本文を同梱している
 * OR の選択肢として GPL 系が並ぶだけなら、GPL 系でない方を採り、その本文は載せない。
 */
export function checkPackages(packages: PackageLicense[], policy: LicensePolicy): CheckedPackage[] {
  const problems: string[] = [];
  const checked: CheckedPackage[] = [];
  for (const p of packages) {
    if (p.licenseProblem !== undefined) {
      problems.push(`${label(p)}：ライセンスの宣言が不正：${p.licenseProblem}`);
      continue;
    }
    if (p.license === null || p.license.trim() === "") {
      problems.push(`${label(p)}：ライセンスの宣言が無い`);
      continue;
    }
    const declared = applyAlias(policy.reviewed, p.license);
    let parsed;
    try {
      parsed = parseLicense(declared);
    } catch (e) {
      if (e instanceof LicenseParseError) {
        problems.push(`${label(p)}：${e.message}`);
        continue;
      }
      throw e;
    }
    const validated = validateLicense(parsed, policy.registry, extraIdsFor(policy.reviewed, p.ecosystem, p.name));
    if (validated.problems.length > 0) {
      problems.push(...validated.problems.map((m) => `${label(p)}：${m}（宣言：${p.license}）`));
      continue;
    }
    const expr = validated.expr;
    const chosen = chooseNonGpl(expr);
    if (chosen === null) {
      problems.push(`${label(p)}：GPL 系のライセンス（${p.license}）を避けられない`);
      continue;
    }
    const gplTexts = p.texts.filter((t) => looksLikeGplText(t.content));
    if (gplTexts.length > 0 && !mentionsGpl(expr)) {
      problems.push(
        `${label(p)}：宣言（${p.license}）に無い GPL 系の本文（${gplTexts.map((t) => t.file).join("、")}）が含まれている`,
      );
      continue;
    }
    const formatted = formatLicense(expr);
    checked.push({
      ...p,
      display: declared !== p.license ? `${formatted}（宣言：${p.license}）` : formatted,
      chosenOverGpl: mentionsGpl(expr) ? formatLicense(chosen) : null,
      // 採らなかった GPL 系の選択肢の本文は載せない
      texts: p.texts.filter((t) => !looksLikeGplText(t.content)),
    });
  }
  if (problems.length > 0) {
    throw new LicenseCheckError(problems);
  }
  return checked;
}

function comparePackages(a: PackageLicense, b: PackageLicense): number {
  return a.ecosystem.localeCompare(b.ecosystem) || a.name.localeCompare(b.name) || a.version.localeCompare(b.version);
}

/** 本文の同一判定用：空白の違いを無視する */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export interface RenderOptions {
  appName: string;
  appVersion: string;
  /** アプリ自身のライセンスの本文（リポジトリ直下の LICENSE。LC1） */
  ownLicense: string;
}

/**
 * アプリ自身の著作権とライセンスの節（LC1）。LICENSES.txt では第三者の一覧の前に置く。
 * 開発用の起動で画面に見せる文（plugin.ts）でも使う。
 */
export function renderOwnLicense(appName: string, licenseText: string): string[] {
  return [
    `■ ${appName} 自身の著作権とライセンス`,
    "",
    `  ${appName} は MIT ライセンスで提供する。著作権の表示とライセンスの本文は次のとおり（リポジトリ直下の LICENSE と同じ）。`,
    "",
    "-".repeat(78),
    licenseText.trim(),
    "-".repeat(78),
    "",
  ];
}

/** LICENSES.txt の本文を作る。同じ本文は 1 回だけ載せ、使っているパッケージを並べる */
export function renderLicenses(packages: CheckedPackage[], options: RenderOptions): string {
  const sorted = [...packages].sort(comparePackages);
  const lines: string[] = [];
  lines.push(`${options.appName} ${options.appVersion} が利用しているライブラリとライセンスの一覧`);
  lines.push("");
  lines.push("このファイルはビルドのたびに自動で生成される（scripts/licenses/plugin.ts）。手で編集しないこと。");
  lines.push("");
  // 先頭の行（アプリ名と版）は梱包（package.ps1）と Q5 の 20-1 が読むので変えず、その後に置く
  lines.push(...renderOwnLicense(options.appName, options.ownLicense));

  for (const eco of ["rust", "npm"] as const) {
    const group = sorted.filter((p) => p.ecosystem === eco);
    const title = eco === "rust" ? "Rust のクレート（ネイティブ側）" : "npm パッケージ（画面側）";
    lines.push(`■ ${title}：${group.length} 件`);
    lines.push("");
    for (const p of group) {
      const chosenNote = p.chosenOverGpl !== null ? `（GPL 系でない ${p.chosenOverGpl} を選択）` : "";
      const noText = p.texts.length === 0 ? "（本文ファイルの同梱なし）" : "";
      // 取り込んだ別のコードの著作権の表示（THIRD_PARTY_NOTICES など。LN1）。本文は下の「ライセンス本文」に載せる
      const thirdParty = p.texts.filter((t) => t.thirdParty === true).map((t) => t.file);
      const thirdPartyNote = thirdParty.length > 0 ? `（第三者の表示：${thirdParty.join("、")}）` : "";
      lines.push(`  ${p.name} ${p.version}  ${p.display}${chosenNote}${noText}${thirdPartyNote}`);
    }
    lines.push("");
  }

  // 本文ごとにまとめる（Apache-2.0 などの同じ本文を繰り返さない）
  const byText = new Map<string, { content: string; users: string[] }>();
  for (const p of sorted) {
    for (const t of p.texts) {
      const key = normalizeText(t.content);
      const group = byText.get(key) ?? { content: t.content.trim(), users: [] };
      const user = `${ECOSYSTEM_LABEL[p.ecosystem]}: ${p.name} ${p.version}（${t.file}）`;
      if (!group.users.includes(user)) {
        group.users.push(user);
      }
      byText.set(key, group);
    }
  }

  lines.push("■ ライセンス本文");
  lines.push("");
  let n = 0;
  for (const group of byText.values()) {
    n++;
    lines.push("=".repeat(78));
    lines.push(`本文 ${n}（対象）：`);
    for (const user of group.users) {
      lines.push(`  ${user}`);
    }
    lines.push("-".repeat(78));
    lines.push(group.content);
    lines.push("");
  }
  return lines.join("\n");
}
