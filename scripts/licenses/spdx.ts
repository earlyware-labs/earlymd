// SPDX のライセンス式を解釈し、ID を SPDX の一覧で検証して、GPL 系（GPL・AGPL・LGPL）を避けられるかを判定する。
// 例："MIT OR Apache-2.0"、"(MIT OR Apache-2.0) AND Unicode-3.0"、"MIT/Apache-2.0"（古いクレートの書き方）
// ID の一覧は開発時の依存 spdx-license-ids・spdx-exceptions（node_modules）から読む。外部通信はしない。

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

export type LicenseExpr =
  | { kind: "id"; id: string }
  /** SPDX の規則どおり、WITH の左辺は単一のライセンスに限る */
  | { kind: "with"; id: string; exception: string }
  | { kind: "and"; items: LicenseExpr[] }
  | { kind: "or"; items: LicenseExpr[] };

export class LicenseParseError extends Error {}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/;

function tokenize(text: string): string[] {
  // 括弧と「/」（OR の古い書き方）を区切りとして扱う
  return text
    .replace(/([()/])/g, " $1 ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/** ライセンス式を構文木にする（ID の検証はしない）。解釈できないときは LicenseParseError を投げる。 */
export function parseLicense(text: string): LicenseExpr {
  const tokens = tokenize(text);
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const isOp = (t: string | undefined, op: string): boolean => t !== undefined && t.toUpperCase() === op;
  const isName = (t: string | undefined): t is string =>
    t !== undefined && ID_PATTERN.test(t) && !isOp(t, "AND") && !isOp(t, "OR") && !isOp(t, "WITH");
  const fail = (message: string): never => {
    throw new LicenseParseError(`ライセンス式「${text}」を解釈できない：${message}`);
  };

  const parseOr = (): LicenseExpr => {
    const items = [parseAnd()];
    while (isOp(peek(), "OR") || peek() === "/") {
      pos++;
      items.push(parseAnd());
    }
    return items.length === 1 ? items[0] : { kind: "or", items };
  };
  const parseAnd = (): LicenseExpr => {
    const items = [parseWith()];
    while (isOp(peek(), "AND")) {
      pos++;
      items.push(parseWith());
    }
    return items.length === 1 ? items[0] : { kind: "and", items };
  };
  const parseWith = (): LicenseExpr => {
    const startsWithParen = peek() === "(";
    const base = parseAtom();
    if (isOp(peek(), "WITH")) {
      pos++;
      if (startsWithParen || base.kind !== "id") {
        fail("WITH の左辺は単一のライセンスでなければならない");
      }
      const exception = tokens[pos++];
      if (!isName(exception)) {
        return fail("WITH の後に例外の名前が無い");
      }
      return { kind: "with", id: (base as { id: string }).id, exception };
    }
    return base;
  };
  const parseAtom = (): LicenseExpr => {
    const t = tokens[pos++];
    if (t === undefined) {
      return fail("式が途中で終わっている");
    }
    if (t === "(") {
      const inner = parseOr();
      if (tokens[pos++] !== ")") {
        fail("閉じ括弧が無い");
      }
      return inner;
    }
    if (!isName(t)) {
      return fail(`「${t}」はライセンス名ではない`);
    }
    return { kind: "id", id: t };
  };

  if (tokens.length === 0) {
    fail("空である");
  }
  const expr = parseOr();
  if (pos !== tokens.length) {
    fail(`余分な「${tokens[pos]}」がある`);
  }
  return expr;
}

// ---- ID の検証 ----

/** 既知の ID の一覧。キーは小文字（SPDX の ID は大文字・小文字を区別しない）、値は正式な表記 */
export interface SpdxRegistry {
  licenses: ReadonlyMap<string, string>;
  exceptions: ReadonlyMap<string, string>;
}

function readIdList(require: NodeJS.Require, specifier: string): string[] {
  const data: unknown = JSON.parse(readFileSync(require.resolve(specifier), "utf8"));
  if (!Array.isArray(data) || !data.every((v) => typeof v === "string")) {
    throw new Error(`${specifier} の形式が想定と違う（文字列の配列ではない）`);
  }
  return data;
}

function toRegistryMap(ids: string[]): Map<string, string> {
  return new Map(ids.map((id) => [id.toLowerCase(), id]));
}

/** spdx-license-ids・spdx-exceptions から ID の一覧を読む（廃止された ID も、ID としては有効なので含める） */
export function loadSpdxRegistry(): SpdxRegistry {
  const require = createRequire(import.meta.url);
  return {
    licenses: toRegistryMap([
      ...readIdList(require, "spdx-license-ids"),
      ...readIdList(require, "spdx-license-ids/deprecated.json"),
    ]),
    exceptions: toRegistryMap([
      ...readIdList(require, "spdx-exceptions"),
      ...readIdList(require, "spdx-exceptions/deprecated.json"),
    ]),
  };
}

/** SPDX の一覧に無いが、審査済みとして認める ID（LicenseRef-* など）。完全一致で照合する */
export interface ExtraIds {
  licenses: ReadonlySet<string>;
  exceptions: ReadonlySet<string>;
}

export const NO_EXTRA_IDS: ExtraIds = { licenses: new Set(), exceptions: new Set() };

/**
 * 式の ID を検証し、正式な表記にそろえた式を返す。一覧に無い ID・例外（審査済みの extra を除く）は problems に挙げる。
 * 「GPL-2.0+」のような末尾の + は、+ を除いた ID で検証する。
 */
export function validateLicense(
  expr: LicenseExpr,
  registry: SpdxRegistry,
  extra: ExtraIds = NO_EXTRA_IDS,
): { expr: LicenseExpr; problems: string[] } {
  const problems: string[] = [];
  const license = (id: string): string => {
    if (extra.licenses.has(id)) {
      return id;
    }
    const plus = id.endsWith("+") ? "+" : "";
    const known = registry.licenses.get(id.slice(0, id.length - plus.length).toLowerCase());
    if (known === undefined) {
      problems.push(`SPDX の一覧にも審査済みの設定にも無いライセンス ID「${id}」`);
      return id;
    }
    return known + plus;
  };
  const exception = (id: string): string => {
    if (extra.exceptions.has(id)) {
      return id;
    }
    const known = registry.exceptions.get(id.toLowerCase());
    if (known === undefined) {
      problems.push(`SPDX の一覧にも審査済みの設定にも無い例外 ID「${id}」`);
      return id;
    }
    return known;
  };
  const walk = (e: LicenseExpr): LicenseExpr => {
    switch (e.kind) {
      case "id":
        return { kind: "id", id: license(e.id) };
      case "with":
        return { kind: "with", id: license(e.id), exception: exception(e.exception) };
      case "and":
      case "or":
        return { kind: e.kind, items: e.items.map(walk) };
    }
  };
  const normalized = walk(expr);
  return { expr: normalized, problems };
}

// ---- GPL 系の判定 ----

/** GPL 系（GPL・AGPL・LGPL の各版、-only・-or-later・+、廃止された -with-*-exception を含む）のライセンス ID か */
export function isGplFamily(id: string): boolean {
  return /^(A|L)?GPL($|[-+])/i.test(id);
}

/** 構文木を文字列に戻す（括弧は必要なところだけ付ける） */
export function formatLicense(expr: LicenseExpr): string {
  switch (expr.kind) {
    case "id":
      return expr.id;
    case "with":
      return `${expr.id} WITH ${expr.exception}`;
    case "and":
      return expr.items.map((e) => (e.kind === "or" ? `(${formatLicense(e)})` : formatLicense(e))).join(" AND ");
    case "or":
      return expr.items.map(formatLicense).join(" OR ");
  }
}

/**
 * GPL 系を使わずに済む選び方を返す。OR は GPL 系でない最初の選択肢を採る。
 * どう選んでも GPL 系が残るときは null を返す。
 */
export function chooseNonGpl(expr: LicenseExpr): LicenseExpr | null {
  switch (expr.kind) {
    case "id":
    case "with":
      return isGplFamily(expr.id) ? null : expr;
    case "and": {
      const items: LicenseExpr[] = [];
      for (const item of expr.items) {
        const chosen = chooseNonGpl(item);
        if (chosen === null) {
          return null;
        }
        items.push(chosen);
      }
      return { kind: "and", items };
    }
    case "or": {
      for (const item of expr.items) {
        const chosen = chooseNonGpl(item);
        if (chosen !== null) {
          return chosen;
        }
      }
      return null;
    }
  }
}

/** 式に GPL 系のライセンス ID が 1 つでも現れるか（選択肢として現れる場合も含む） */
export function mentionsGpl(expr: LicenseExpr): boolean {
  switch (expr.kind) {
    case "id":
    case "with":
      return isGplFamily(expr.id);
    case "and":
    case "or":
      return expr.items.some(mentionsGpl);
  }
}

/** 本文が GPL 系のライセンス文か（OR の選択肢として同梱されている本文を除くために使う） */
export function looksLikeGplText(text: string): boolean {
  return /GNU (LESSER |LIBRARY |AFFERO )?GENERAL PUBLIC LICENSE/i.test(text.slice(0, 2000));
}
