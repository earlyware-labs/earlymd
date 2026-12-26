import js from "@eslint/js";
import ts from "typescript-eslint";
import svelte from "eslint-plugin-svelte";
import globals from "globals";
import svelteConfig from "./svelte.config.js";

export default ts.config(
  {
    ignores: ["node_modules/", "dist/", "src-tauri/target/", "src-tauri/gen/"],
  },
  js.configs.recommended,
  ...ts.configs.strict,
  ...svelte.configs.recommended,
  {
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      // 開発の決まり：any を使わない
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
  {
    // CM1（設計書 12.7.5）・CN1（12.8.4）：クリップボードを読み書きするのは src/lib/contextMenu/clipboard.ts だけ（利用者が
    // メニューの「貼り付け」を選んだときだけ読み、「ファイル名のコピー」などを選んだときだけ書く）。ほかの場所で
    // navigator.clipboard を使わない（テストの差し替えは除く）
    files: ["src/**/*.ts", "src/**/*.svelte", "scripts/**/*.ts"],
    ignores: ["src/lib/contextMenu/clipboard.ts", "**/*.test.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        {
          object: "navigator",
          property: "clipboard",
          message: "クリップボードは src/lib/contextMenu/clipboard.ts からだけ読み書きする（設計書 12.7.5・12.8.4）",
        },
      ],
    },
  },
  {
    files: ["**/*.svelte", "**/*.svelte.ts"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        extraFileExtensions: [".svelte"],
        parser: ts.parser,
        svelteConfig,
      },
    },
  },
);
