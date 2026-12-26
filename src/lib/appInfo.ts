import { version } from "../../package.json";

/** アプリの表示名（設計書 16 章 D-4） */
export const APP_NAME = "EarlyMD";

/**
 * アプリ自身の著作権の表示（LC1）。MIT の本文の書き方どおりの形で、リポジトリ直下の LICENSE の著作権の行・
 * tauri.conf.json の bundle.copyright（exe のプロパティの「著作権」）・README.txt と同じ文にする（試験で確かめる）
 */
export const COPYRIGHT_NOTICE = "Copyright (c) 2026 Earlyware Labs";

/** 画面に出す著作権の表示（LC1）。COPYRIGHT_NOTICE と同じ年と著作権者 */
export const COPYRIGHT_DISPLAY = "© 2026 Earlyware Labs";

/** アプリ自身のライセンス（SPDX の ID。LC1）。package.json・Cargo.toml の license と同じ */
export const APP_LICENSE = "MIT";

/** アプリの版の番号。package.json の version をビルド時に埋め込む（tauri.conf.json・Cargo.toml と同じ値にする） */
export const APP_VERSION: string = version;

/**
 * 表示用の版の目印（EARLYMD_DISPLAY_VERSION=<表示用の版>）。製品ビルドのときに scripts/release/version.ts が
 * package.json の version と releaseCandidate から作って埋め込む。ビルドと梱包はこの目印で表示用の版を確かめる。
 */
const DISPLAY_VERSION_MARKER: string = __APP_DISPLAY_VERSION_MARKER__;

/**
 * 画面に出す版。版の番号に配布物の候補の名前（例：rc2）を付けたもの（例：1.0.0-rc2。正式版は 1.0.0）。
 * 目印から取り出す（目印をそのまま使うので、この値を表示する限り目印は出力に残る）。
 */
export const APP_DISPLAY_VERSION: string = DISPLAY_VERSION_MARKER.slice(DISPLAY_VERSION_MARKER.indexOf("=") + 1);

/** ウィンドウのタイトルを作る。ノート名が無いときはアプリ名だけを返す。 */
export function windowTitle(noteName?: string): string {
  return noteName ? `${noteName} - ${APP_NAME}` : APP_NAME;
}
