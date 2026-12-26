// クリップボードを読み書きする場所を 1 つにする ESLint の規則（eslint.config.js。設計書 12.7.5・12.8.4。CM1・CN1）のテスト。実装計画の CM1 の 12・CN1 の 7。
// 実際の設定ファイルで、clipboard.ts の外の navigator.clipboard を誤りにし、clipboard.ts では誤りにしないことを確かめる。
import { describe, expect, it } from "vitest";
import { ESLint } from "eslint";

const RULE = "no-restricted-properties";

async function ruleMessages(filePath: string, code: string): Promise<string[]> {
  const eslint = new ESLint();
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.ruleId === RULE).map((m) => m.message);
}

const READ = `export async function f(): Promise<string> {\n  const items = await navigator.clipboard.read();\n  return String(items.length) + (await navigator.clipboard.readText());\n}\n`;

describe("ESLint：クリップボードを読み書きするのは clipboard.ts だけ", () => {
  it("src のほかのファイルで navigator.clipboard.read・readText を使うと誤り", async () => {
    const messages = await ruleMessages("src/lib/editor/someFeature.ts", READ);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("src/lib/contextMenu/clipboard.ts");
  }, 60_000);

  it("Svelte のファイルでも誤り", async () => {
    const code = `<script lang="ts">\n  void navigator.clipboard.readText();\n</script>\n`;
    // Svelte のファイルは型の情報（projectService）を使うので、実在するファイルの名前で中身だけ差し替えて調べる
    expect(await ruleMessages("src/App.svelte", code)).toHaveLength(1);
  }, 60_000);

  it("ほかのファイルで navigator.clipboard.writeText を使うと誤り（書き込みも 1 か所。設計書 12.8.4。CN1）", async () => {
    const code = `export function f(): Promise<void> {\n  return navigator.clipboard.writeText("x");\n}\n`;
    const messages = await ruleMessages("src/lib/shell/someFeature.ts", code);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("読み書き");
    expect(await ruleMessages("src/lib/contextMenu/clipboard.ts", code)).toEqual([]);
  }, 60_000);

  it("src/lib/contextMenu/clipboard.ts では誤りにしない", async () => {
    expect(await ruleMessages("src/lib/contextMenu/clipboard.ts", READ)).toEqual([]);
  }, 60_000);
});
