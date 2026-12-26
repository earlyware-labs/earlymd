// 利用者の目に入る文字の候補を、ソースから集める（VN1。画面と README では「Vault」と書かず「ノート保管フォルダ」と書く）。
// 集めるのは文字列の定数・テンプレートの字・Svelte のマークアップの字（属性の値を含む）だけ。識別子・コメントは集めない。
// Rust では、開発者向けのログ（eprintln! など）・panic の文（expect など）・試験だけのコード（#[cfg(test)] の項目）の文字列も集めない。

import { parse } from "svelte/compiler";
import ts from "typescript";

/** 集めた 1 つの文字列（line は 1 から） */
export interface FoundText {
  readonly line: number;
  readonly text: string;
}

/** 「Vault」という語（識別子の一部（VaultPath・lastVault など）は除く） */
export const VAULT_WORD = /(?<![A-Za-z0-9_$])Vault(?![A-Za-z0-9_])/;

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function isPlus(node: ts.Node | undefined): node is ts.BinaryExpression {
  return node !== undefined && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
}

/** 文字列の定数だけを + でつないだ式の値（括弧も見る）。ほかの式を含めば null */
function tsStatic(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return tsStatic(node.expression);
  if (isPlus(node)) {
    const left = tsStatic(node.left);
    const right = tsStatic(node.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

/** TypeScript のソースの文字列の定数とテンプレートの字 */
export function tsTexts(source: string, fileName = "file.ts"): FoundText[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: FoundText[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      found.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, text: node.text });
    }
    // 文字列どうしの + の連結（"Va" + "ult" など）は、つないだ全体も集める（いちばん外の + だけ）
    if (isPlus(node) && !isPlus(node.parent)) {
      const joined = tsStatic(node);
      if (joined !== null) found.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, text: joined });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** estree の、文字列の定数だけを + でつないだ式の値。ほかの式を含めば null */
function estreeStatic(value: unknown): string | null {
  if (value === null || typeof value !== "object") return null;
  const node = value as Record<string, unknown>;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "BinaryExpression" && node.operator === "+") {
    const left = estreeStatic(node.left);
    const right = estreeStatic(node.right);
    return left === null || right === null ? null : left + right;
  }
  return null;
}

/** Svelte の部品の字：マークアップの字・属性の値・式とスクリプトの文字列（HTML のコメントと <style> は除く） */
export function svelteTexts(source: string): FoundText[] {
  const ast: unknown = parse(source, { modern: true });
  const found: FoundText[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown, key: string): void => {
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const v of value) visit(v, key);
      return;
    }
    // CSS と、コメント（HTML の Comment、スクリプトの Line・Block）は見ない
    if (key === "css" || key === "leadingComments" || key === "trailingComments" || key === "comments") return;
    const node = value as Record<string, unknown>;
    const start = typeof node.start === "number" ? node.start : 0;
    if (node.type === "Comment" || node.type === "Line" || node.type === "Block") return;
    if (node.type === "Text" && typeof node.data === "string") found.push({ line: lineAt(source, start), text: node.data });
    if (node.type === "Literal" && typeof node.value === "string") found.push({ line: lineAt(source, start), text: node.value });
    if (node.type === "BinaryExpression" && node.operator === "+") {
      const joined = estreeStatic(node);
      if (joined !== null) found.push({ line: lineAt(source, start), text: joined });
    }
    if (node.type === "TemplateElement") {
      const cooked = (node.value as { cooked?: unknown } | undefined)?.cooked;
      if (typeof cooked === "string") found.push({ line: lineAt(source, start), text: cooked });
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === "parent") continue;
      visit(v, k);
    }
  };
  visit(ast, "");
  return found;
}

/** 開発者にだけ出る文の入れ物（この呼び出しの引数の文字列は集めない） */
const DEV_CALLS = new Set([
  "eprintln!",
  "eprint!",
  "println!",
  "print!",
  "dbg!",
  "panic!",
  "unreachable!",
  "todo!",
  "unimplemented!",
  "assert!",
  "assert_eq!",
  "assert_ne!",
  "debug_assert!",
  "debug_assert_eq!",
  "debug_assert_ne!",
  "expect",
]);

/**
 * Rust のソースの文字列（"…"・r#"…"#・b"…"。\u{…}・\x…を戻す。concat! はつないだ全体も）。コメント・文字の定数・ライフタイムを読み飛ばし、
 * 開発者向けの呼び出し（DEV_CALLS）の中と、#[cfg(test)] の付いた項目の中は集めない。
 */
export function rustTexts(source: string): FoundText[] {
  const found: FoundText[] = [];
  const s = source;
  /** 開いている括弧ごとに、その直前の名前（呼び出しなら関数・マクロの名前） */
  const stack: string[] = [];
  let lastWord = "";
  let i = 0;
  /** #[cfg(test)] の後の項目を読み飛ばす深さ（-1 なら読み飛ばしていない） */
  let skipUntilDepth = -1;
  let pendingTestItem = false;
  /** 開いている concat! ごとに、中の文字列（閉じたときにつないだ全体も集める） */
  const concats: { depth: number; start: number; parts: string[] }[] = [];
  const inDev = (): boolean => stack.some((name) => DEV_CALLS.has(name));
  const push = (start: number, text: string): void => {
    for (const c of concats) c.parts.push(text);
    if (skipUntilDepth >= 0 || pendingTestItem || inDev()) return;
    found.push({ line: lineAt(s, start), text });
  };
  while (i < s.length) {
    const c = s[i];
    const next = s[i + 1];
    if (c === "/" && next === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        if (s[i] === "/" && s[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (s[i] === "*" && s[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      continue;
    }
    // 生の文字列 r"…"・r#"…"#（b・c が前に付くものも）
    const raw = c === "r" || c === "b" || c === "c" ? /^(?:b|c)?r(#*)"/.exec(s.slice(i, i + 40)) : null;
    if (raw && !/[A-Za-z0-9_]/.test(s[i - 1] ?? "")) {
      const hashes = raw[1] ?? "";
      const begin = i + raw[0].length;
      const end = s.indexOf(`"${hashes}`, begin);
      const stop = end < 0 ? s.length : end;
      push(i, s.slice(begin, stop));
      i = stop + 1 + hashes.length;
      lastWord = "";
      continue;
    }
    if (c === '"' || ((c === "b" || c === "c") && next === '"' && !/[A-Za-z0-9_]/.test(s[i - 1] ?? ""))) {
      const start = i;
      i += c === '"' ? 1 : 2;
      let text = "";
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\") {
          const e = s[i + 1];
          if (e === "\n") {
            // 行末の \：次の行の頭の空白ごと続ける
            i += 2;
            while (i < s.length && /\s/.test(s[i] ?? "")) i++;
            continue;
          }
          // \u{…}（Unicode の番号）
          const uni = e === "u" ? /^\\u\{([0-9A-Fa-f_]{1,8})\}/.exec(s.slice(i, i + 14)) : null;
          if (uni) {
            text += String.fromCodePoint(parseInt((uni[1] ?? "0").replaceAll("_", ""), 16));
            i += uni[0].length;
            continue;
          }
          // \x41（7 ビットの番号）
          const hex = e === "x" ? /^\\x([0-7][0-9A-Fa-f])/.exec(s.slice(i, i + 4)) : null;
          if (hex) {
            text += String.fromCharCode(parseInt(hex[1] ?? "0", 16));
            i += hex[0].length;
            continue;
          }
          text += e === "n" ? "\n" : e === "t" ? "\t" : (e ?? "");
          i += 2;
          continue;
        }
        text += s[i];
        i++;
      }
      i++;
      push(start, text);
      lastWord = "";
      continue;
    }
    if (c === "'") {
      // 文字の定数（'a'・'\n'・'"'）とライフタイム（'a）
      if (next === "\\") {
        const end = s.indexOf("'", i + 3);
        i = end < 0 ? s.length : end + 1;
        continue;
      }
      const cp = s.codePointAt(i + 1);
      const width = cp !== undefined && cp > 0xffff ? 2 : 1;
      if (s[i + 1 + width] === "'") {
        i += 2 + width;
        continue;
      }
      i++;
      while (i < s.length && /[A-Za-z0-9_]/.test(s[i] ?? "")) i++;
      continue;
    }
    // #[cfg(test)]（空白・改行を挟んだ書き方も）
    const cfgTest = c === "#" ? /^#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/.exec(s.slice(i, i + 80)) : null;
    if (cfgTest) {
      pendingTestItem = true;
      i += cfgTest[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(c ?? "")) {
      let j = i;
      while (j < s.length && /[A-Za-z0-9_]/.test(s[j] ?? "")) j++;
      lastWord = s.slice(i, j) + (s[j] === "!" ? "!" : "");
      i = s[j] === "!" ? j + 1 : j;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      if (lastWord === "concat!") concats.push({ depth: stack.length, start: i, parts: [] });
      stack.push(lastWord);
      if (pendingTestItem && c === "{") {
        pendingTestItem = false;
        skipUntilDepth = stack.length - 1;
      }
      lastWord = "";
      i++;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      stack.pop();
      const top = concats.at(-1);
      if (top && top.depth === stack.length) {
        concats.pop();
        push(top.start, top.parts.join(""));
      }
      if (skipUntilDepth >= 0 && stack.length === skipUntilDepth) skipUntilDepth = -1;
      lastWord = "";
      i++;
      continue;
    }
    if (c === ";") {
      // `#[cfg(test)] mod tests;` や、波括弧の無い項目の終わり
      if (pendingTestItem && skipUntilDepth < 0) pendingTestItem = false;
      lastWord = "";
      i++;
      continue;
    }
    if (!/\s/.test(c ?? "") && c !== ".") lastWord = "";
    i++;
  }
  return found;
}

/** 集めた文字列のうち「Vault」という語を含むもの */
export function withVaultWord(texts: readonly FoundText[]): FoundText[] {
  return texts.filter((t) => VAULT_WORD.test(t.text));
}
