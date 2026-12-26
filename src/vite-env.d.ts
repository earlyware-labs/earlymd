/// <reference types="svelte" />
/// <reference types="vite/client" />

// ライセンス一覧の本文（scripts/licenses/plugin.ts が製品ビルドで埋め込む）
declare module "virtual:earlymd-licenses" {
  const text: string;
  export default text;
}

// 表示用の版の目印（例：EARLYMD_DISPLAY_VERSION=1.0.0-rc2）。scripts/release/version.ts が package.json から作り、ビルド時に埋め込む
declare const __APP_DISPLAY_VERSION_MARKER__: string;
