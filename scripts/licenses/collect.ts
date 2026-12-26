// 製品に含まれる依存ライブラリと、そのライセンス本文を集める。
// 外部通信はしない。Rust は `cargo metadata --offline`、npm は画面のバンドルに実際に取り込まれたパッケージを
// package-lock.json と node_modules で照合して読む。

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export type Ecosystem = "rust" | "npm";

export interface LicenseText {
  /** パッケージ内のファイル名 */
  file: string;
  content: string;
  /**
   * パッケージが取り込んだ別のコード（移植の元など）の著作権の表示か（LN1）。
   * THIRD_PARTY_NOTICES などの名前のファイルと、審査済みの設定の入れ子のファイル。一覧ではパッケージの行に添える
   */
  thirdParty?: true;
}

export interface PackageLicense {
  ecosystem: Ecosystem;
  name: string;
  version: string;
  /** 宣言されているライセンス式。宣言が無いときは null */
  license: string | null;
  /** 宣言はあるが解析できなかったときの理由。検査（checkPackages）でエラーにする */
  licenseProblem?: string;
  texts: LicenseText[];
}

/**
 * ライセンス本文とみなすファイル名（パッケージのフォルダ直下。大文字・小文字を区別しない。設計書 14 章）。
 * - LICENSE・LICENCE・LICENSES、COPYING、COPYRIGHT、UNLICENSE と、その後に - . _ で続くもの（LICENSE-MIT、COPYING.txt など）
 * - NOTICE・NOTICES（Apache-2.0 の NOTICE など）
 * - 第三者の表示：THIRD_PARTY_NOTICES、ThirdPartyNotices.txt、third-party-licenses.md など（LN1。移植の元の著作権の表示）
 * README・AUTHORS・CHANGELOG などは拾わない（ライセンスの本文ではない）。
 */
const LICENSE_FILE_PATTERN =
  /^(licen[cs]es?|copying|notices?|copyright|unlicense|third[-_.]?party[-_.]?(notices?|licen[cs]es?))([-._].*)?$/i;

/** 第三者の表示のファイル名（LICENSE_FILE_PATTERN のうち THIRD_PARTY_NOTICES など） */
const THIRD_PARTY_FILE_PATTERN = /^third[-_.]?party[-_.]?(notices?|licen[cs]es?)([-._].*)?$/i;

/** 直下にあれば、中のファイル（直下だけ）をすべて本文として読むフォルダ（REUSE の LICENSES/ など。LN1） */
const LICENSE_DIR_PATTERN = /^licen[cs]es$/i;

/**
 * 審査済みの設定（reviewed.json の extraTexts）に載せる、パッケージの中の入れ子のファイル。
 * パッケージが取り込んだ別のコードのライセンス本文（tracing-core の src/spin/LICENSE など）を、名前の決まりで拾えないので個別に足す。
 */
export interface ExtraTextRule {
  ecosystem: Ecosystem;
  name: string;
  /** パッケージのフォルダからの相対パス（/ 区切り） */
  file: string;
  /** 載せる理由（何のコードの本文か、製品に入ることをどう確かめたか） */
  reason: string;
}

/** そのパッケージに足す入れ子のファイル */
export function extraTextFilesFor(rules: readonly ExtraTextRule[], ecosystem: Ecosystem, name: string): string[] {
  return rules.filter((r) => r.ecosystem === ecosystem && r.name === name).map((r) => r.file);
}

/**
 * パッケージのフォルダ直下からライセンス本文を読む。
 * extraFile は Cargo.toml の license-file、nestedFiles は審査済みの設定の入れ子のファイル（無ければ失敗する）。
 */
export function readLicenseTexts(dir: string, extraFile?: string | null, nestedFiles: readonly string[] = []): LicenseText[] {
  const names = new Set<string>();
  for (const entry of readdirSync(dir)) {
    const stat = statSync(join(dir, entry));
    if (stat.isFile() && LICENSE_FILE_PATTERN.test(entry)) {
      names.add(entry);
    } else if (stat.isDirectory() && LICENSE_DIR_PATTERN.test(entry)) {
      for (const inner of readdirSync(join(dir, entry))) {
        if (statSync(join(dir, entry, inner)).isFile()) {
          names.add(`${entry}/${inner}`);
        }
      }
    }
  }
  if (extraFile) {
    names.add(extraFile.replace(/\\/g, "/"));
  }
  for (const file of nestedFiles) {
    const path = join(dir, file);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new Error(
        `審査済みの設定（reviewed.json の extraTexts）の ${file} が ${dir} に無い。依存の版が変わったなら設定を見直すこと`,
      );
    }
    names.add(file);
  }
  // 入れ子のファイル（LICENSES/ の中・extraTexts）は、リンク・ジャンクションを辿った実体がパッケージのフォルダの中にあるものに限る
  const realRoot = realpathSync(dir);
  for (const file of names) {
    if (file.includes("/")) {
      const rel = relative(realRoot, realpathSync(join(dir, file)));
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        throw new Error(`${dir} の ${file} の実体がパッケージのフォルダの外にある（リンク・ジャンクション）`);
      }
    }
  }
  const nested = new Set(nestedFiles);
  return [...names].sort().map((file) => ({
    file,
    content: readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n"),
    ...(nested.has(file) || THIRD_PARTY_FILE_PATTERN.test(file) ? { thirdParty: true as const } : {}),
  }));
}

// ---- Rust ----

/** `cargo metadata --format-version 1` の出力のうち、ここで使う部分 */
export interface CargoMetadata {
  packages: {
    id: string;
    name: string;
    version: string;
    license: string | null;
    license_file: string | null;
    manifest_path: string;
  }[];
  resolve: {
    root: string | null;
    nodes: {
      id: string;
      deps: { pkg: string; dep_kinds: { kind: string | null }[] }[];
    }[];
  };
}

/** 製品の対象（Windows 11 の 64 ビット版）。他の環境だけで使う依存は除く */
export const RUST_TARGET = "x86_64-pc-windows-msvc";

/** cargo metadata をネットワークに触れずに実行する（--offline と --locked） */
export function readCargoMetadata(manifestPath: string): CargoMetadata {
  const output = execFileSync(
    "cargo",
    [
      "metadata",
      "--format-version",
      "1",
      "--offline",
      "--locked",
      "--filter-platform",
      RUST_TARGET,
      "--manifest-path",
      manifestPath,
    ],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  return JSON.parse(output) as CargoMetadata;
}

/**
 * 製品のクレートから辿れる依存を集める。開発時だけの依存（dev-dependencies）は辿らない。
 * build-dependencies と手続きマクロは製品の生成に使われるので含める。製品のクレート自身は除く。
 */
export function collectRustPackages(metadata: CargoMetadata, extraTexts: readonly ExtraTextRule[] = []): PackageLicense[] {
  const root = metadata.resolve.root;
  if (root === null) {
    throw new Error("cargo metadata に製品のクレート（resolve.root）が無い");
  }
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
  const packages = new Map(metadata.packages.map((p) => [p.id, p]));

  const reached = new Set<string>();
  const stack = [root];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (reached.has(id)) {
      continue;
    }
    reached.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      if (dep.dep_kinds.some((k) => k.kind !== "dev")) {
        stack.push(dep.pkg);
      }
    }
  }
  reached.delete(root);

  return [...reached].map((id) => {
    const pkg = packages.get(id);
    if (pkg === undefined) {
      throw new Error(`cargo metadata にパッケージ ${id} の情報が無い`);
    }
    const dir = pkg.manifest_path.replace(/[\\/]Cargo\.toml$/, "");
    return {
      ecosystem: "rust" as const,
      name: pkg.name,
      version: pkg.version,
      license: pkg.license,
      texts: readLicenseTexts(dir, pkg.license_file, extraTextFilesFor(extraTexts, "rust", pkg.name)),
    };
  });
}

// ---- npm ----

export interface LockPackage {
  version?: string;
  license?: string;
  dev?: boolean;
  devOptional?: boolean;
  optional?: boolean;
  extraneous?: boolean;
  link?: boolean;
}

export interface PackageLock {
  lockfileVersion: number;
  packages: Record<string, LockPackage>;
}

interface ManifestJson {
  name?: string;
  version?: string;
  license?: unknown;
  licenses?: unknown;
}

/** package.json のライセンスの宣言を読んだ結果 */
export type NpmLicenseDeclaration =
  /** license も licenses も無い */
  | { kind: "absent" }
  | { kind: "ok"; license: string }
  /** 宣言はあるが、形式が正しくない（{}、123、{"type":123}、空文字列、空の配列など） */
  | { kind: "invalid"; reason: string };

/**
 * package.json の license（古い形式の license オブジェクト・licenses 配列も含む）を 1 つの式にする。
 * license があればそれだけを見る（壊れていても licenses には頼らない）。無ければ licenses を見る。
 */
export function npmLicenseField(manifest: ManifestJson): NpmLicenseDeclaration {
  const key = manifest.license !== undefined ? "license" : manifest.licenses !== undefined ? "licenses" : null;
  if (key === null) {
    return { kind: "absent" };
  }
  const field = manifest[key];
  const invalid = (): NpmLicenseDeclaration => ({
    kind: "invalid",
    reason: `package.json の ${key}（${JSON.stringify(field)}）を解析できない`,
  });
  const typeOf = (v: unknown): string | null =>
    typeof v === "object" && v !== null && "type" in v && typeof v.type === "string" && v.type.trim() !== ""
      ? v.type
      : null;
  if (typeof field === "string") {
    return field.trim() === "" ? invalid() : { kind: "ok", license: field };
  }
  if (Array.isArray(field)) {
    const types = field.map(typeOf);
    return types.length > 0 && types.every((t) => t !== null) ? { kind: "ok", license: types.join(" OR ") } : invalid();
  }
  const single = typeOf(field);
  return single === null ? invalid() : { kind: "ok", license: single };
}

/** package-lock.json のキー（node_modules/a/node_modules/@s/b）からパッケージ名を取り出す */
export function npmNameFromLockKey(key: string): string {
  const idx = key.lastIndexOf("node_modules/");
  return key.slice(idx + "node_modules/".length);
}

export function readPackageLock(projectRoot: string): PackageLock {
  const lock = JSON.parse(readFileSync(join(projectRoot, "package-lock.json"), "utf8")) as PackageLock;
  if (lock.lockfileVersion < 2) {
    throw new Error("package-lock.json の形式が古い（lockfileVersion 2 以上が必要）");
  }
  return lock;
}

/** 開発時だけの依存か（devDependencies からしか辿れない・余分に残っている・リンク） */
function isDevOnly(entry: LockPackage): boolean {
  return entry.dev === true || entry.devOptional === true || entry.extraneous === true || entry.link === true;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * バンドルのモジュール ID（ファイルパス）を、パッケージの実体を表す lockfile のキーに解決する。
 * 例：C:/app/node_modules/a/node_modules/@s/b/dist/x.js → node_modules/a/node_modules/@s/b
 * node_modules を通らないモジュール（自前のコード・仮想モジュール）は null、
 * リポジトリの node_modules の外にあるモジュールは "outside" を返す。
 */
export function lockKeyFromModuleId(projectRoot: string, id: string): string | null | "outside" {
  const path = normalizePath(id.replace(/^\0/, "").split("?")[0]);
  if (!path.includes("/node_modules/")) {
    return null;
  }
  const root = normalizePath(projectRoot) + "/";
  // Windows のパスは大文字・小文字を区別しない
  if (!path.toLowerCase().startsWith(root.toLowerCase())) {
    return "outside";
  }
  const rel = path.slice(root.length);
  const marker = "node_modules/";
  const idx = rel.lastIndexOf(marker);
  if (idx < 0 || (idx !== 0 && rel[idx - 1] !== "/")) {
    return "outside";
  }
  const parts = rel.slice(idx + marker.length).split("/");
  const nameParts = parts[0].startsWith("@") ? 2 : 1;
  if (parts.length <= nameParts) {
    return "outside";
  }
  return rel.slice(0, idx + marker.length) + parts.slice(0, nameParts).join("/");
}

export interface BundledPackages {
  /** 取り込まれたパッケージの lockfile のキー（重複なし・並べ替え済み） */
  keys: string[];
  /** 一覧に載せられない取り込み（開発時だけの依存・lockfile に無い・リポジトリの外） */
  problems: string[];
}

/**
 * バンドルに取り込まれたモジュールを、パッケージの実体（lockfile のキー）に解決して照合する。
 * 名前ではなく実体で照合するので、同じ名前の別の版（開発時だけの入れ子など）も区別できる。
 */
export function resolveBundledPackages(projectRoot: string, moduleIds: Iterable<string>, lock: PackageLock): BundledPackages {
  const keys = new Set<string>();
  const problems = new Set<string>();
  for (const id of moduleIds) {
    const key = lockKeyFromModuleId(projectRoot, id);
    if (key === null) {
      continue;
    }
    if (key === "outside") {
      problems.add(`リポジトリの node_modules の外にあるモジュールが取り込まれた：${id}`);
      continue;
    }
    const entry = lock.packages[key];
    if (entry === undefined) {
      problems.add(`package-lock.json に無いパッケージが取り込まれた：${key}`);
    } else if (isDevOnly(entry)) {
      problems.add(
        `開発時だけの依存が取り込まれた：${key}（${entry.version ?? "版不明"}）。` +
          "画面に組み込むライブラリは package.json の dependencies に置くこと",
      );
    } else {
      keys.add(key);
    }
  }
  return { keys: [...keys].sort(), problems: [...problems].sort() };
}

/**
 * 指定した lockfile のキーの npm パッケージについて、ライセンスと本文を集める。
 * ライセンスは node_modules の package.json の宣言を使う。
 * - 宣言が無い（license も licenses も無い）ときに限り、package-lock.json の license で補う。
 * - 宣言はあるが解析できないときは補わず、licenseProblem に理由を入れて検査でエラーにする。
 */
export function collectNpmPackages(
  projectRoot: string,
  keys: string[],
  lock: PackageLock,
  extraTexts: readonly ExtraTextRule[] = [],
): PackageLicense[] {
  return keys.map((key) => {
    const dir = join(projectRoot, key);
    if (!existsSync(join(dir, "package.json"))) {
      throw new Error(`${key} が見つからない。リポジトリ直下で npm install を実行すること`);
    }
    const entry: LockPackage = lock.packages[key] ?? {};
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as ManifestJson;
    const declared = npmLicenseField(manifest);
    const name = npmNameFromLockKey(key);
    const base = {
      ecosystem: "npm" as const,
      name,
      version: manifest.version ?? entry.version ?? "",
      texts: readLicenseTexts(dir, null, extraTextFilesFor(extraTexts, "npm", name)),
    };
    switch (declared.kind) {
      case "ok":
        return { ...base, license: declared.license };
      case "absent":
        return { ...base, license: typeof entry.license === "string" ? entry.license : null };
      case "invalid":
        return { ...base, license: null, licenseProblem: declared.reason };
    }
  });
}
