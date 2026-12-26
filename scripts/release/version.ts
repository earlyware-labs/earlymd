// 画面に出す版（表示用の版）を作り、製品ビルドに埋め込む（R1d、設計書 14 章）。
//
// 版の番号（package.json の version。tauri.conf.json・Cargo.toml と同じ値）は配布物の候補を作り直しても変えない。
// 配布物の候補の名前（rc1・rc2 など。正式版では空）は package.json の独自の項目 releaseCandidate に置き、
// 「版の番号-候補の名前」（例：1.0.0-rc2。候補の名前が空なら 1.0.0）を表示用の版とする。
// ビルド時の環境変数には頼らない（付け忘れると違う表示の exe ができるため）。Git で管理する 1 か所だけが元になる。
//
// 表示用の版は「目印」の形 EARLYMD_DISPLAY_VERSION=<表示用の版> で埋め込む。画面はこの目印から表示用の版を取り出して
// 「このアプリについて」に出す（目印を使う画面のコードが無くなれば、目印も出力から消える）。exe にも Rust 側（build.rs）が
// 同じ規則で作った目印を平文で残す（src-tauri/src/release_version.rs）。製品ビルドと梱包（scripts/release/package.ps1）は
// この目印だけを調べる（ライセンス一覧や依存の中の「1.0.0」などの文字列とは取り違えない）。
// 規則の境界値は scripts/release/release-version-cases.json に置き、TS・Rust・PowerShell が同じ表で確かめる。

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Plugin } from "vite";

/** 画面のコードで目印の文字列に置き換わる名前（src/vite-env.d.ts で宣言する） */
export const DISPLAY_VERSION_MARKER_DEFINE = "__APP_DISPLAY_VERSION_MARKER__";

/** 目印の前置き。画面の出力・exe の中でこの後に表示用の版が続く */
export const DISPLAY_VERSION_MARKER_PREFIX = "EARLYMD_DISPLAY_VERSION=";

/** 版の番号の形（x.y.z。0 以外は先頭に 0 を付けない） */
const VERSION_PATTERN = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;

/**
 * 候補の名前の識別子の形：数字だけ（0 以外は先頭に 0 を付けない）か、英字で始まり英数字とハイフンが続くもの。
 * SemVer のプレリリースの部分より狭い（1a・1-2・ハイフンで始まるものは認めない）。JS の $ は末尾の改行の前に一致しない。
 */
const CANDIDATE_IDENTIFIER = /^(?:0|[1-9][0-9]*|[A-Za-z][0-9A-Za-z-]*)$/;

export class ReleaseVersionError extends Error {}

/** 版の番号が規則に合うか */
export function isValidVersion(version: string): boolean {
  return VERSION_PATTERN.test(version);
}

/** 候補の名前が規則に合うか（空は正式版として合う） */
export function isValidCandidate(candidate: string): boolean {
  return candidate === "" || candidate.split(".").every((id) => CANDIDATE_IDENTIFIER.test(id));
}

/** 表示用の版を作る。候補の名前が空なら版の番号だけ。どちらかの形が違えば ReleaseVersionError */
export function displayVersion(version: string, candidate: string): string {
  if (!isValidVersion(version)) {
    throw new ReleaseVersionError(`版の番号の形が違う（x.y.z にする）：${JSON.stringify(version)}`);
  }
  if (!isValidCandidate(candidate)) {
    throw new ReleaseVersionError(
      `候補の名前（package.json の releaseCandidate）の形が違う（例：rc2。正式版は空）：${JSON.stringify(candidate)}`,
    );
  }
  return candidate === "" ? version : `${version}-${candidate}`;
}

/** 表示用の版の目印 */
export function displayVersionMarker(display: string): string {
  return DISPLAY_VERSION_MARKER_PREFIX + display;
}

export interface ReleaseVersion {
  /** 版の番号（package.json の version） */
  version: string;
  /** 候補の名前（package.json の releaseCandidate。正式版は空） */
  candidate: string;
  /** 表示用の版 */
  display: string;
}

/**
 * package.json の中身から表示用の版を作る。releaseCandidate が無い・文字列でない場合も失敗にする（付け忘れを防ぐ）。
 * キーの名前は大文字・小文字を区別する（ReleaseCandidate は別の項目）。
 */
export function parseReleaseVersion(packageJson: unknown): ReleaseVersion {
  if (typeof packageJson !== "object" || packageJson === null || Array.isArray(packageJson)) {
    throw new ReleaseVersionError("package.json がオブジェクトでない");
  }
  const object = packageJson as Record<string, unknown>;
  const version = Object.hasOwn(object, "version") ? object.version : undefined;
  const releaseCandidate = Object.hasOwn(object, "releaseCandidate") ? object.releaseCandidate : undefined;
  if (typeof version !== "string") {
    throw new ReleaseVersionError("package.json の version が文字列でない");
  }
  if (typeof releaseCandidate !== "string") {
    throw new ReleaseVersionError(
      'package.json の releaseCandidate が無い、または文字列でない（正式版でも "" を書く）',
    );
  }
  return { version, candidate: releaseCandidate, display: displayVersion(version, releaseCandidate) };
}

/** リポジトリ直下の package.json を読んで表示用の版を作る */
export function readReleaseVersion(projectRoot: string): ReleaseVersion {
  const text = readFileSync(join(projectRoot, "package.json"), "utf8");
  return parseReleaseVersion(JSON.parse(text));
}

export interface MarkerScan {
  /** 正しい形の目印の値（表示用の版） */
  values: string[];
  /** 形の違う目印の箇所（前置きの前後の抜き出し） */
  malformed: string[];
}

const MARKER_VALUE = /^[0-9A-Za-z.-]+$/;
const QUOTES = new Set(['"', "'", "`"]);

/**
 * 出力されたコードの中の目印を調べる。前置き EARLYMD_DISPLAY_VERSION= が現れる箇所はすべて、
 * 「引用符 + 前置き + 値 + 同じ引用符」の文字列リテラル全体で、値が英数字・ドット・ハイフンだけでなければならない。
 * そうでない箇所（前に別の文字が付く・値の後ろに許されない文字が続く・引用符が閉じない）は形の違う目印として返す。
 * 規則は src-tauri/src/release_version.rs・scripts/release/release-version.ps1 と同じ（共通の表 jsMarkerCases）。
 */
export function scanDisplayVersionMarkers(code: string): MarkerScan {
  const scan: MarkerScan = { values: [], malformed: [] };
  let at = code.indexOf(DISPLAY_VERSION_MARKER_PREFIX);
  while (at >= 0) {
    const quote = at > 0 ? code.charAt(at - 1) : "";
    const valueStart = at + DISPLAY_VERSION_MARKER_PREFIX.length;
    const end = QUOTES.has(quote) ? code.indexOf(quote, valueStart) : -1;
    const value = end >= 0 ? code.slice(valueStart, end) : "";
    if (end >= 0 && MARKER_VALUE.test(value)) {
      scan.values.push(value);
    } else {
      scan.malformed.push(code.slice(Math.max(0, at - 1), valueStart + 24));
    }
    at = code.indexOf(DISPLAY_VERSION_MARKER_PREFIX, valueStart);
  }
  return scan;
}

/**
 * 出力されたチャンクの目印を調べ、問題を返す（空なら問題なし）。
 * 目印がちょうど 1 つあり、形が正しく、その値が表示用の版と完全に同じであること。ほかの文字列（ライセンス一覧の「1.0.0」、
 * 依存の「1.0.0-beta.1」など）は見ない。
 */
export function findDisplayVersionProblems(codes: readonly string[], release: ReleaseVersion): string[] {
  const scans = codes.map((code) => scanDisplayVersionMarkers(code));
  const malformed = scans.flatMap((s) => s.malformed);
  if (malformed.length > 0) {
    return [`画面の出力に形の違う表示用の版の目印がある：${malformed.map((m) => JSON.stringify(m)).join(", ")}`];
  }
  const markers = scans.flatMap((s) => s.values);
  if (markers.length === 0) {
    return [
      `画面の出力に表示用の版の目印（${DISPLAY_VERSION_MARKER_PREFIX}…）が無い（「このアプリについて」の版の表示が消えたか、最適化で目印が畳まれた）`,
    ];
  }
  if (markers.length > 1) {
    return [`画面の出力に表示用の版の目印が ${markers.length} 個ある（1 個にする）：${markers.join(", ")}`];
  }
  if (markers[0] !== release.display) {
    return [`画面の出力の表示用の版（${markers[0]}）が ${release.display} と違う`];
  }
  return [];
}

/** 開発サーバーの最小限の形（テストで差し替える） */
export interface RestartableServer {
  watcher: {
    add(path: string): unknown;
    on(event: "add" | "change" | "unlink", listener: (path: string) => void): unknown;
  };
  restart(): Promise<void>;
}

/**
 * package.json が変わったら開発サーバーを作り直す（候補の名前を変えたときに古い表示用の版を配り続けない）。
 * 上書き（change）だけでなく、消して作り直す保存（unlink・add）でも作り直す。消えている間の作り直しは
 * package.json を読めずに失敗するが、作り直された（add）ときにもう一度作り直す。
 */
export function restartOnPackageJsonChange(server: RestartableServer, packageJsonPath: string): void {
  const target = resolve(packageJsonPath).toLowerCase();
  server.watcher.add(packageJsonPath);
  const listener = (path: string) => {
    if (resolve(path).toLowerCase() === target) {
      server.restart().catch((e: unknown) => {
        console.error(`package.json の変更で開発サーバーを作り直せなかった：${String(e)}`);
      });
    }
  };
  for (const event of ["add", "change", "unlink"] as const) {
    server.watcher.on(event, listener);
  }
}

/**
 * 表示用の版の目印を画面のコードに埋め込む Vite プラグイン。
 * 製品ビルドでは、出力したチャンクに目印がちょうど 1 つあり表示用の版と同じことを確かめ、違えばビルドを失敗させる。
 */
export function releaseVersionPlugin(options: { projectRoot: string }): Plugin {
  // 設定を読む時点で package.json を読む。形が違えば開発用の起動・テスト・ビルドのどれも始まらない
  const release = readReleaseVersion(options.projectRoot);
  return {
    name: "earlymd-release-version",
    config() {
      return { define: { [DISPLAY_VERSION_MARKER_DEFINE]: JSON.stringify(displayVersionMarker(release.display)) } };
    },
    configureServer(server) {
      restartOnPackageJsonChange(server, join(options.projectRoot, "package.json"));
    },
    generateBundle(_outputOptions, bundle) {
      const codes = Object.values(bundle).flatMap((item) => (item.type === "chunk" ? [item.code] : []));
      const problems = findDisplayVersionProblems(codes, release);
      if (problems.length > 0) {
        this.error(problems.join("\n"));
      }
    },
  };
}
