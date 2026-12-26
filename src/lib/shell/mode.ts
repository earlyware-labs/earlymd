/**
 * このウィンドウのモード（設計書 12.6.1。FM1）。
 *
 * - `vault`：Vault のウィンドウ（ラベル `main`）
 * - `file`：ファイルモードのウィンドウ（ラベル `file`）
 *
 * Tauri の中ではウィンドウのラベルで決める。ブラウザでのモックの開発（`npm run dev`）だけは URL の `?mode=file` で
 * ファイルモードにできる（Tauri の中では URL を見ない）。どちらのモードかで権限を分けるのは Rust 側（capability と
 * コマンドの中のラベルの確かめ）で、ここは画面の出し分けだけに使う。
 */
export type AppMode = "vault" | "file";

/** ファイルモードのウィンドウのラベル（Rust の FILE_WINDOW_LABEL と同じ） */
export const FILE_WINDOW_LABEL = "file";

let current: AppMode | null = null;

interface TauriMetadata {
  currentWebview?: { label?: string };
  currentWindow?: { label?: string };
}

/** ラベル・URL からモードを決める（テストでは引数で渡す） */
export function detectMode(
  env: { tauriLabel?: string | null; search?: string } = readEnvironment(),
): AppMode {
  if (env.tauriLabel !== undefined && env.tauriLabel !== null) {
    return env.tauriLabel === FILE_WINDOW_LABEL ? "file" : "vault";
  }
  const params = new URLSearchParams(env.search ?? "");
  return params.get("mode") === "file" ? "file" : "vault";
}

function readEnvironment(): { tauriLabel?: string | null; search?: string } {
  if (typeof window === "undefined") return {};
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { metadata?: TauriMetadata } }).__TAURI_INTERNALS__;
  if (internals !== undefined) {
    const meta = internals.metadata;
    return { tauriLabel: meta?.currentWebview?.label ?? meta?.currentWindow?.label ?? null };
  }
  return { search: window.location.search };
}

/** 今のモード（最初に呼んだときに決める） */
export function appMode(): AppMode {
  current ??= detectMode();
  return current;
}

/** モードを決め直す（テスト用） */
export function setAppModeForTest(mode: AppMode | null): void {
  current = mode;
}

export function isFileMode(): boolean {
  return appMode() === "file";
}
