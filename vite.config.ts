import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";
import { licensesPlugin } from "./scripts/licenses/plugin.ts";
import { OUTPUT_PATH } from "./scripts/licenses/generate.ts";
import { releaseVersionPlugin } from "./scripts/release/version.ts";

const projectRoot = fileURLToPath(new URL(".", import.meta.url));

// Tauri の開発サーバー用の設定（固定ポート、src-tauri は監視しない）
export default defineConfig({
  // licensesPlugin：製品ビルドの出力に取り込まれた依存からライセンス一覧を作り、画面に埋め込む（C5）
  // releaseVersionPlugin：package.json の版の番号と候補の名前から画面に出す版（例：1.0.0-rc2）を作って埋め込む（R1d）
  plugins: [
    svelte(),
    licensesPlugin({ projectRoot, outputPath: OUTPUT_PATH }),
    releaseVersionPlugin({ projectRoot }),
  ],
  clearScreen: false,
  // テストだけ：jsdom の環境（ファイル先頭の `// @vitest-environment jsdom`）で画面用の svelte を読ませる（E1）。
  // node の環境のテストは ssr 側の解決を使うので影響しない
  resolve: process.env.VITEST ? { conditions: ["browser"] } : undefined,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    target: "es2022",
  },
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    // 部品の見た目の CSS（DS2）と色以外のトークン（DS3）は、試験が ?raw で中身を読む（既定では vitest は CSS を空にする）
    css: { include: [/src\/lib\/shell\/(?:controls|tokens)\.css/] },
  },
});
