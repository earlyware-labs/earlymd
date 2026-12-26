// userText.ts（利用者の目に入る文字の候補を集める部品）の確かめ。識別子とコメントを集めず、文字列と画面の字だけを集めること。

import { describe, expect, it } from "vitest";
import { rustTexts, svelteTexts, tsTexts, VAULT_WORD, withVaultWord } from "./userText.ts";

const texts = (found: { text: string }[]): string[] => found.map((f) => f.text);

describe("VAULT_WORD", () => {
  it("語としての Vault だけに当たり、識別子の一部には当たらない", () => {
    for (const hit of ["Vault を開く", "フォルダ（Vault）", "前に開いていた Vault", "Vault"]) expect(VAULT_WORD.test(hit), hit).toBe(true);
    for (const miss of ["VaultPath", "lastVault", "openedInVault", "noVault", "vault を開く", "$Vault", "Vault_1"]) {
      expect(VAULT_WORD.test(miss), miss).toBe(false);
    }
  });
});

describe("tsTexts", () => {
  it("文字列とテンプレートの字を集め、コメントと識別子は集めない", () => {
    const source = [
      "// Vault のコメント",
      "/** Vault の説明 */",
      'import type { VaultPath } from "./contract";',
      "const lastVault: VaultPath = 'a';",
      'notify("info", "Vault を開いていません");',
      "notify(`Vault として開けませんでした：${e}（Vault）`);",
    ].join("\n");
    const found = withVaultWord(tsTexts(source));
    expect(found).toEqual([
      { line: 5, text: "Vault を開いていません" },
      { line: 6, text: "Vault として開けませんでした：" },
      { line: 6, text: "（Vault）" },
    ]);
  });
});

describe("つないだ文字列", () => {
  it("TS：文字列の定数どうしの + は、つないだ全体も集める（ほかの式を含む連結は対象外）", () => {
    const found = withVaultWord(tsTexts(['notify("Va" + "ult を開く");', 'const a = ("Va" + "u") + "lt";', 'const b = "Va" + x + "ult";'].join("\n")));
    expect(found).toEqual([
      { line: 1, text: "Vault を開く" },
      { line: 2, text: "Vault" },
    ]);
  });

  it("Svelte：式の中の + も同じ", () => {
    expect(texts(withVaultWord(svelteTexts('<p>{"Va" + "ult を開く"}</p>')))).toEqual(["Vault を開く"]);
  });

  it("Rust：concat! はつないだ全体を集め、\\u{…}・\\x… の番号を字に戻す", () => {
    const source = ['const A: &str = concat!("Va", "ult を開く");', 'const B: &str = "\\u{56}ault の文";', 'const C: &str = "\\x56ault の文";'].join("\n");
    expect(texts(withVaultWord(rustTexts(source)))).toEqual(["Vault を開く", "Vault の文", "Vault の文"]);
  });
});

describe("rustTexts の #[cfg(test)]", () => {
  it("空白・改行を挟んだ書き方でも、試験の項目の中は集めない", () => {
    const source = ["#[cfg( test )]", 'mod tests { const X: &str = "Vault の試験"; }', "# [ cfg ( test ) ]", "fn t() {", '    let y = "Vault の試験 2";', "}", 'const Z: &str = "Vault の後";'].join("\n");
    expect(withVaultWord(rustTexts(source))).toEqual([{ line: 7, text: "Vault の後" }]);
  });
});

describe("svelteTexts", () => {
  it("マークアップの字・属性の値・式とスクリプトの文字列を集め、コメントと CSS は集めない", () => {
    const source = [
      "<!-- Vault の画面（コメント） -->",
      '<script lang="ts">',
      "  // Vault のコメント",
      '  const label: string = "Vault を開く";',
      "  let lastVault = $state(0);",
      "</script>",
      '<input placeholder="Vault 全体を検索" aria-label={"Vault 全体"} />',
      "<p>Vault を開いていません</p>",
      '<span>{lastVault ? "x" : `Vault の名前`}</span>',
      "<style>.vault::before { content: 'Vault'; }</style>",
    ].join("\n");
    expect(texts(withVaultWord(svelteTexts(source)))).toEqual(
      expect.arrayContaining(["Vault を開く", "Vault 全体を検索", "Vault 全体", "Vault を開いていません", "Vault の名前"]),
    );
    expect(withVaultWord(svelteTexts(source))).toHaveLength(5);
  });
});

describe("rustTexts", () => {
  it("文字列を集め、コメント・ログ・panic の文・試験の項目・識別子は集めない", () => {
    const source = [
      "//! Vault のモジュール",
      "/* Vault の /* 入れ子の */ コメント */",
      "use crate::vault::{CurrentVault, Vault};",
      "fn f(vault: &Vault) -> Result<(), IpcError> {",
      "    let q = '\"'; let r: &'static str = \"x\";",
      '    eprintln!("Vault の監視を始められなかった: {err}");',
      '    let v = x.expect("Vault がある");',
      '    Err(IpcError::Io { path: None, message: "Vault のフォルダは絶対パスで指定する".into() })',
      "}",
      '.SetTitle(&HSTRING::from(r#"Vault を選ぶ"#));',
      "#[cfg(test)]",
      "mod tests;",
      'const A: &str = "Vault の後";',
      "#[cfg(test)]",
      "mod inline {",
      '    const B: &str = "Vault の試験";',
      "}",
      'const C: &str = "Vault \\',
      '    続き";',
    ].join("\n");
    expect(withVaultWord(rustTexts(source))).toEqual([
      { line: 8, text: "Vault のフォルダは絶対パスで指定する" },
      { line: 10, text: "Vault を選ぶ" },
      { line: 13, text: "Vault の後" },
      { line: 18, text: "Vault 続き" },
    ]);
  });
});
