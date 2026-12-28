// 梱包の側（PowerShell。scripts/release/release-version.ps1・package.ps1）の表示用の版の確かめ（R1d）。
// 製品の exe は使わない。目印を入れた模擬の exe と模擬のリポジトリを一時フォルダに作って package.ps1 を流す。
// Windows の PowerShell 5.1（powershell.exe）が要る。

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pwshInheritedEnv, windowsPowerShellEnv } from "./windows-powershell.ts";

const here = import.meta.dirname;
const helper = join(here, "release-version.ps1");
const packageScript = join(here, "package.ps1");
const casesPath = join(here, "release-version-cases.json");
const isWindows = process.platform === "win32";

interface PsResult {
  status: number | null;
  stdout: string;
}

/**
 * Windows PowerShell を起こす。env の既定は PSModulePath を外した値（PowerShell 7 から試験を流しても、Windows PowerShell が
 * 自分の標準のモジュールを読めるように。windows-powershell.ts）。引き継いだ値のままでも動くことを確かめる試験だけが env を渡す
 */
function powershell(args: string[], env: NodeJS.ProcessEnv = windowsPowerShellEnv()): PsResult {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], {
    encoding: "utf8",
    timeout: 120_000,
    env,
  });
  return { status: r.status, stdout: `${r.stdout}${r.stderr}` };
}

/** ヘルパーを読み込んでコマンドを流し、最後の行の JSON を返す */
function psJson(command: string): unknown {
  const r = powershell(["-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; . '${helper}'; ${command}`]);
  expect(r.status, r.stdout).toBe(0);
  const lines = r.stdout.trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1] ?? "null");
}

const exeMarker = (display: string) => Buffer.from(`\0EARLYMD_DISPLAY_VERSION=${display}\0`, "latin1");

describe.runIf(isWindows)("release-version.ps1（規則・目印の読み取り）", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "earlymd-r1d-ps-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("共通の境界値の表（release-version-cases.json）で TS・Rust と同じ判定をする", () => {
    const got = psJson(
      `$c = [IO.File]::ReadAllText('${casesPath}', [Text.Encoding]::UTF8) | ConvertFrom-Json;` +
        `$r = [ordered]@{` +
        ` validCandidates = @($c.validCandidates | ForEach-Object { Test-EarlyMdCandidate $_ });` +
        ` invalidCandidates = @($c.invalidCandidates | ForEach-Object { Test-EarlyMdCandidate $_ });` +
        ` validVersions = @($c.validVersions | ForEach-Object { Test-EarlyMdVersion $_ });` +
        ` invalidVersions = @($c.invalidVersions | ForEach-Object { Test-EarlyMdVersion $_ });` +
        ` displays = @($c.displays | ForEach-Object { Get-EarlyMdDisplayVersion $_.version $_.candidate }) };` +
        `$r | ConvertTo-Json -Compress -Depth 3`,
    ) as Record<string, unknown[]>;
    const cases = JSON.parse(readFileSync(casesPath, "utf8")) as {
      validCandidates: string[];
      invalidCandidates: string[];
      validVersions: string[];
      invalidVersions: string[];
      displays: { display: string }[];
    };
    expect(got.validCandidates).toEqual(cases.validCandidates.map(() => true));
    expect(got.invalidCandidates).toEqual(cases.invalidCandidates.map(() => false));
    expect(got.validVersions).toEqual(cases.validVersions.map(() => true));
    expect(got.invalidVersions).toEqual(cases.invalidVersions.map(() => false));
    expect(got.displays).toEqual(cases.displays.map((d) => d.display));
  });

  it("package.json のキーは大文字・小文字を区別し、releaseCandidate が無い・文字列でなければ失敗", () => {
    const variants: Record<string, string> = {
      ok: '{"version":"1.0.0","releaseCandidate":"rc2"}',
      release: '{"version":"1.0.0","releaseCandidate":""}',
      upper: '{"version":"1.0.0","ReleaseCandidate":"rc2"}',
      missing: '{"version":"1.0.0"}',
      number: '{"version":"1.0.0","releaseCandidate":2}',
      nul: '{"version":"1.0.0","releaseCandidate":null}',
      newline: '{"version":"1.0.0","releaseCandidate":"rc2\\n"}',
      badVersion: '{"version":"1.0","releaseCandidate":"rc2"}',
    };
    for (const [name, text] of Object.entries(variants)) {
      writeFileSync(join(dir, `${name}.json`), text);
    }
    const got = psJson(
      `$r = [ordered]@{}; foreach ($n in @(${Object.keys(variants)
        .map((n) => `'${n}'`)
        .join(",")})) { try { $r[$n] = (Get-EarlyMdReleaseVersion (Join-Path '${dir}' "$n.json")).Display } catch { $r[$n] = 'ERR' } };` +
        `$r | ConvertTo-Json -Compress`,
    );
    expect(got).toEqual({
      ok: "1.0.0-rc2",
      release: "1.0.0",
      upper: "ERR",
      missing: "ERR",
      number: "ERR",
      nul: "ERR",
      newline: "ERR",
      badVersion: "ERR",
    });
  });

  it("目印の境界：共通の表（jsMarkerCases・exeMarkerCases）で、接頭辞・後ろの余分な文字を形の違う目印として数える", () => {
    const got = psJson(
      `$c = [IO.File]::ReadAllText('${casesPath}', [Text.Encoding]::UTF8) | ConvertFrom-Json;` +
        `$r = [ordered]@{` +
        ` js = @($c.jsMarkerCases | ForEach-Object { $s = Get-EarlyMdMarkerScan $_.code 'Js'; @{ values = @($s.Values); malformed = $s.Malformed } });` +
        ` exe = @($c.exeMarkerCases | ForEach-Object { $s = Get-EarlyMdMarkerScan $_.text 'Exe'; @{ values = @($s.Values); malformed = $s.Malformed } }) };` +
        `$r | ConvertTo-Json -Compress -Depth 4`,
    ) as { js: { values: string[]; malformed: number }[]; exe: { values: string[]; malformed: number }[] };
    const cases = JSON.parse(readFileSync(casesPath, "utf8")) as {
      jsMarkerCases: { values: string[]; malformed: number }[];
      exeMarkerCases: { values: string[]; malformed: number }[];
    };
    expect(got.js).toEqual(cases.jsMarkerCases.map((c) => ({ values: c.values, malformed: c.malformed })));
    expect(got.exe).toEqual(cases.exeMarkerCases.map((c) => ({ values: c.values, malformed: c.malformed })));
  });

  it("exe の目印（NUL で区切ったレコード）がちょうど 1 つで、表示用の版と完全に一致しなければ問題とする", () => {
    const junk = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0xff, 0x10]);
    const files: Record<string, Buffer> = {
      rc2: Buffer.concat([junk, exeMarker("1.0.0-rc2"), junk]),
      rc1: Buffer.concat([junk, exeMarker("1.0.0-rc1"), junk]),
      release: Buffer.concat([junk, exeMarker("1.0.0"), junk]),
      none: Buffer.concat([junk, Buffer.from("EarlyMD 1.0.0-rc2 1.0.0", "latin1"), junk]),
      two: Buffer.concat([exeMarker("1.0.0-rc2"), junk, exeMarker("1.0.0-rc2")]),
      suffix: Buffer.concat([junk, exeMarker("1.0.0-rc2+local"), junk]),
      prefix: Buffer.concat([junk, Buffer.from("X", "latin1"), exeMarker("1.0.0-rc2").subarray(1), junk]),
      // 画面の JS の目印（引用符で囲まれ、NUL で区切られていない）は exe の正しい目印として数えない
      jsOnly: Buffer.concat([junk, Buffer.from('"EARLYMD_DISPLAY_VERSION=1.0.0-rc2"', "latin1"), junk]),
    };
    for (const [name, bytes] of Object.entries(files)) {
      writeFileSync(join(dir, `${name}.bin`), bytes);
    }
    const got = psJson(
      `$r = [ordered]@{}; foreach ($n in @(${Object.keys(files)
        .map((n) => `'${n}'`)
        .join(",")})) {` +
        ` $p = Join-Path '${dir}' "$n.bin"; $s = Get-EarlyMdExeMarkerScan $p; $r[$n] = @{ markers = @($s.Values); malformed = $s.Malformed; ok = ((Get-EarlyMdExeMarkerProblem $p '1.0.0-rc2') -eq '') } };` +
        `$r | ConvertTo-Json -Compress -Depth 3`,
    );
    expect(got).toEqual({
      rc2: { markers: ["1.0.0-rc2"], malformed: 0, ok: true },
      rc1: { markers: ["1.0.0-rc1"], malformed: 0, ok: false },
      release: { markers: ["1.0.0"], malformed: 0, ok: false },
      none: { markers: [], malformed: 0, ok: false },
      two: { markers: ["1.0.0-rc2", "1.0.0-rc2"], malformed: 0, ok: false },
      suffix: { markers: [], malformed: 1, ok: false },
      prefix: { markers: [], malformed: 1, ok: false },
      jsOnly: { markers: [], malformed: 1, ok: false },
    });
  });
});

// ---- package.ps1 を模擬のリポジトリで流す ----

interface FakeRepoOptions {
  candidate: string;
  /** 画面の出力の目印の表示用の版（null なら目印なし） */
  jsDisplay: string | null;
  /** exe の目印の表示用の版（null なら目印なし） */
  exeDisplay: string | null;
  /** exe の目印の後ろに足すバイト（手元のパスが残った exe を模す。MV3b） */
  exeExtra?: Buffer;
}

function writeFile(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function makeFakeRepo(root: string, o: FakeRepoOptions): void {
  rmSync(root, { recursive: true, force: true });
  writeFile(join(root, "package.json"), JSON.stringify({ name: "earlymd", version: "1.0.0", releaseCandidate: o.candidate }));
  writeFile(
    join(root, "package-lock.json"),
    '{\n  "name": "earlymd",\n  "version": "1.0.0",\n  "packages": {\n    "": {\n      "name": "earlymd",\n      "version": "1.0.0"\n    }\n  }\n}\n',
  );
  writeFile(join(root, "src-tauri", "tauri.conf.json"), '{"version":"1.0.0"}');
  writeFile(join(root, "src-tauri", "Cargo.toml"), '[package]\nname = "earlymd"\nversion = "1.0.0"\n');
  writeFile(join(root, "src-tauri", "Cargo.lock"), '[[package]]\nname = "earlymd"\nversion = "1.0.0"\n');
  writeFile(join(root, "docs", "release", "README.txt"), "EarlyMD {{VERSION}}\n");
  writeFile(join(root, "build", "LICENSES.txt"), "EarlyMD 1.0.0 が利用しているライブラリとライセンスの一覧\n");
  writeFile(join(root, "dist", "index.html"), "<!doctype html>");
  // ライセンス一覧・依存に似た版の文字列があっても、目印だけを見る
  const licenseChunk = 'var t="EarlyMD 1.0.0 が利用している… dep 1.0.0-beta.1 other 1.0.0-rc1";';
  const appChunk = o.jsDisplay === null ? 'var v="1.0.0-rc2";' : `var m="EARLYMD_DISPLAY_VERSION=${o.jsDisplay}";`;
  writeFile(join(root, "dist", "assets", "licenses.js"), licenseChunk);
  writeFile(join(root, "dist", "assets", "index.js"), appChunk);
  const junk = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]);
  const exe = Buffer.concat([junk, ...(o.exeDisplay === null ? [] : [exeMarker(o.exeDisplay), junk]), o.exeExtra ?? Buffer.alloc(0)]);
  writeFile(join(root, "src-tauri", "target", "release", "earlymd.exe"), exe);
  // exe は画面の出力・LICENSES.txt の後に作られる（npm run tauri build の順）
  const t = new Date(Date.now() - 120_000);
  utimesSync(join(root, "build", "LICENSES.txt"), t, t);
  utimesSync(join(root, "dist", "index.html"), t, t);
}

function runPackage(repo: string, outRoot?: string, env?: NodeJS.ProcessEnv, script: string = packageScript): PsResult {
  // 出力の日本語を UTF-8 で受け取るため、-Command で出力の符号化を変えてから流す
  const out = outRoot === undefined ? "" : ` -OutRoot '${outRoot}'`;
  return powershell(
    ["-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; & '${script}' -RepoRoot '${repo}'${out}; exit $LASTEXITCODE`],
    env,
  );
}

/** 置き場所の中のファイル（作業のフォルダも含む）の相対パスと SHA-256 */
function snapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const full = join(e.parentPath, e.name);
    result[full.slice(dir.length + 1)] = createHash("sha256").update(readFileSync(full)).digest("hex");
  }
  return result;
}

/** zip の中の名前（PSModulePath を外した Windows PowerShell の .NET で読む） */
function zipEntries(zip: string): string[] {
  const r = powershell([
    "-Command",
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [IO.Compression.ZipFile]::OpenRead('${zip}'); try { $z.Entries | ForEach-Object { $_.FullName } } finally { $z.Dispose() }`,
  ]);
  expect(r.status, r.stdout).toBe(0);
  return r.stdout.trim().split(/\r?\n/);
}

describe.runIf(isWindows)("package.ps1（模擬のリポジトリ）", () => {
  let base: string;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "earlymd-r1d-pkg-"));
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("画面の出力と exe の目印が rc2 なら、-OutRoot …\\1.0.0-rc2 に置ける", { timeout: 120_000 }, () => {
    const repo = join(base, "ok");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    const out = join(base, "ok-out", "1.0.0-rc2");
    const r = runPackage(repo, out);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain("OK ビルドの exe の表示用の版の目印が 1.0.0-rc2");
    expect(r.stdout).toContain("OK 梱包した exe の表示用の版の目印が 1.0.0-rc2");
    expect(r.stdout).toContain("OK ビルドの exe に手元のパスが無い");
    expect(existsSync(join(out, "earlymd-1.0.0-win-x64.zip"))).toBe(true);
    expect(readFileSync(join(out, "earlymd-1.0.0", "README.txt"), "utf8")).toContain("EarlyMD 1.0.0-rc2");
  });

  it("別の候補（rc1）の exe を rc2 として梱包しない", { timeout: 120_000 }, () => {
    const repo = join(base, "swap-candidate");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc1" });
    const out = join(base, "swap-candidate-out", "1.0.0-rc2");
    const r = runPackage(repo, out);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("exe の表示用の版（1.0.0-rc1）が 1.0.0-rc2 と違う");
    expect(existsSync(out)).toBe(false);
  });

  it("候補（rc2）の exe を正式版として梱包しない", { timeout: 120_000 }, () => {
    const repo = join(base, "swap-release");
    makeFakeRepo(repo, { candidate: "", jsDisplay: "1.0.0", exeDisplay: "1.0.0-rc2" });
    const out = join(base, "swap-release-out", "1.0.0");
    const r = runPackage(repo, out);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("exe の表示用の版（1.0.0-rc2）が 1.0.0 と違う");
    expect(existsSync(out)).toBe(false);
  });

  it("目印の無い exe（R1d より前のビルド）は梱包しない", { timeout: 120_000 }, () => {
    const repo = join(base, "no-exe-marker");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: null });
    const r = runPackage(repo, join(base, "no-exe-marker-out", "1.0.0-rc2"));
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("exe に表示用の版の目印が無い");
  });

  it("画面の出力に目印が無ければ（版の表示を消した正式版）、ライセンス一覧に 1.0.0 があっても梱包しない", { timeout: 120_000 }, () => {
    const repo = join(base, "no-js-marker");
    makeFakeRepo(repo, { candidate: "", jsDisplay: null, exeDisplay: "1.0.0" });
    const r = runPackage(repo, join(base, "no-js-marker-out", "1.0.0"));
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("画面の出力（dist\\assets）に表示用の版の目印が無い");
  });

  it("-OutRoot のフォルダの名前が表示用の版と違えば失敗", { timeout: 120_000 }, () => {
    const repo = join(base, "name");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    const r = runPackage(repo, join(base, "name-out", "1.0.0-rc1"));
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("-OutRoot のフォルダの名前（1.0.0-rc1）が表示用の版（1.0.0-rc2）と違う");
  });

  it("-OutRoot を省いた dist-release\\ に別の候補の出力があれば、上書きせずに止める（同じ候補なら置き換える）", { timeout: 120_000 }, () => {
    const repo = join(base, "default");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    const first = runPackage(repo);
    expect(first.status, first.stdout).toBe(0);
    const stagedExe = join(repo, "dist-release", "earlymd-1.0.0", "earlymd.exe");
    const before = readFileSync(stagedExe);

    // 同じ候補でもう一度：置き換える
    const again = runPackage(repo);
    expect(again.status, again.stdout).toBe(0);
    expect(again.stdout).toContain("OK 前の出力の表示用の版が同じ 1.0.0-rc2 なので置き換える");

    // 候補を rc3 に変えたビルド：前の rc2 の出力を消さずに止める
    writeFile(join(repo, "package.json"), JSON.stringify({ name: "earlymd", version: "1.0.0", releaseCandidate: "rc3" }));
    writeFile(join(repo, "dist", "assets", "index.js"), 'var m="EARLYMD_DISPLAY_VERSION=1.0.0-rc3";');
    writeFile(
      join(repo, "src-tauri", "target", "release", "earlymd.exe"),
      Buffer.concat([Buffer.from([0x4d, 0x5a]), exeMarker("1.0.0-rc3")]),
    );
    const t = new Date(Date.now() - 120_000);
    utimesSync(join(repo, "build", "LICENSES.txt"), t, t);
    utimesSync(join(repo, "dist", "index.html"), t, t);
    const switched = runPackage(repo);
    expect(switched.status, switched.stdout).toBe(1);
    expect(switched.stdout).toContain("前の出力を置き換えない（exe の表示用の版（1.0.0-rc2）が 1.0.0-rc3 と違う");
    expect(readFileSync(stagedExe).equals(before)).toBe(true);
  });

  it("前の zip の中の exe が別の候補なら、展開したフォルダの有無にかかわらず何も変えずに止める", { timeout: 180_000 }, () => {
    // X：rc1 の出力（展開したフォルダと zip）を dist-release\ に作る
    const repoX = join(base, "zip-x");
    makeFakeRepo(repoX, { candidate: "rc1", jsDisplay: "1.0.0-rc1", exeDisplay: "1.0.0-rc1" });
    expect(runPackage(repoX).status).toBe(0);
    const outX = join(repoX, "dist-release");
    const zipX = join(outX, "earlymd-1.0.0-win-x64.zip");
    const rc1Zip = readFileSync(zipX);
    // Y：rc2 の展開したフォルダを作る
    const repoY = join(base, "zip-y");
    makeFakeRepo(repoY, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    expect(runPackage(repoY).status).toBe(0);

    // X を rc2 のビルドにする
    writeFile(join(repoX, "package.json"), JSON.stringify({ name: "earlymd", version: "1.0.0", releaseCandidate: "rc2" }));
    writeFile(join(repoX, "dist", "assets", "index.js"), 'var m="EARLYMD_DISPLAY_VERSION=1.0.0-rc2";');
    writeFile(join(repoX, "src-tauri", "target", "release", "earlymd.exe"), Buffer.concat([Buffer.from([0x4d]), exeMarker("1.0.0-rc2")]));
    const t = new Date(Date.now() - 120_000);
    utimesSync(join(repoX, "build", "LICENSES.txt"), t, t);
    utimesSync(join(repoX, "dist", "index.html"), t, t);

    // 展開したフォルダが無く、rc1 の zip だけがある
    rmSync(join(outX, "earlymd-1.0.0"), { recursive: true, force: true });
    const zipOnly = runPackage(repoX);
    expect(zipOnly.status, zipOnly.stdout).toBe(1);
    expect(zipOnly.stdout).toContain("前の zip");
    expect(zipOnly.stdout).toContain("exe の表示用の版（1.0.0-rc1）が 1.0.0-rc2 と違う");
    expect(readFileSync(zipX).equals(rc1Zip)).toBe(true);
    expect(existsSync(join(outX, "earlymd-1.0.0"))).toBe(false);

    // rc2 の展開したフォルダと rc1 の zip が並んでいる
    cpSync(join(repoY, "dist-release", "earlymd-1.0.0"), join(outX, "earlymd-1.0.0"), { recursive: true });
    const stagedBefore = readFileSync(join(outX, "earlymd-1.0.0", "earlymd.exe"));
    const mixed = runPackage(repoX);
    expect(mixed.status, mixed.stdout).toBe(1);
    expect(mixed.stdout).toContain("前の zip");
    expect(readFileSync(zipX).equals(rc1Zip)).toBe(true);
    expect(readFileSync(join(outX, "earlymd-1.0.0", "earlymd.exe")).equals(stagedBefore)).toBe(true);

    // 壊れた zip も確かめられないので止める
    writeFileSync(zipX, "not a zip");
    const broken = runPackage(repoX);
    expect(broken.status, broken.stdout).toBe(1);
    expect(broken.stdout).toContain("前の zip");
    expect(readFileSync(zipX, "utf8")).toBe("not a zip");
  });

  it("画面の出力の目印の後ろに余分な文字が続けば（形の違う目印）梱包しない", { timeout: 120_000 }, () => {
    const repo = join(base, "js-suffix");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2+local", exeDisplay: "1.0.0-rc2" });
    const r = runPackage(repo, join(base, "js-suffix-out", "1.0.0-rc2"));
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("形の違う表示用の版の目印");
  });

  it("exe に手元の利用者のフォルダのパスが残っていれば梱包しない（MV3b）", { timeout: 120_000 }, () => {
    // 調べる形をこの試験のソースに続けて書かない（公開用の中身の確かめに当たらないように）
    const leaked = ["C:", "Users", "dev1", ".cargo", "registry", "src", "index.crates.io-0", "tauri-2.0.0", "src", "lib.rs"].join("\\");
    for (const [name, bytes] of [
      ["leak-utf8", Buffer.from(`\0${leaked}\0`, "latin1")],
      ["leak-utf16", Buffer.from(`\0${leaked}\0`, "utf16le")],
    ] as const) {
      const repo = join(base, name);
      makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2", exeExtra: bytes });
      const out = join(base, `${name}-out`, "1.0.0-rc2");
      const r = runPackage(repo, out);
      expect(r.status, r.stdout).toBe(1);
      expect(r.stdout).toContain("[利用者のフォルダ（");
      expect(r.stdout).toContain("exe に手元のパスが残っている");
      expect(existsSync(out)).toBe(false);
    }
  });

  // ---- PK1：PowerShell 7 の PSModulePath を引き継いだとき・途中で止まったとき ----

  const distFiles = ["earlymd-1.0.0/earlymd.exe", "earlymd-1.0.0/LICENSES.txt", "earlymd-1.0.0/README.txt", "earlymd-1.0.0-win-x64.zip"];
  const outEntries = ["SHA256SUMS.txt", "earlymd-1.0.0", "earlymd-1.0.0-win-x64.zip"];
  const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

  it("PowerShell 7 の PSModulePath を引き継いだまま起こしても梱包が終わり、SHA256SUMS.txt が Node.js の crypto・Get-FileHash と同じ", { timeout: 300_000 }, (ctx) => {
    // この試験だけは PSModulePath を外さずに、PowerShell 7 から Node.js を挟んだときの値で起こす
    const inherited = pwshInheritedEnv();
    if (inherited === null) return ctx.skip();
    // 前提：この値では Windows PowerShell の Get-FileHash が見つからない（CI1 で落ちたときと同じ）
    const pre = powershell(["-Command", "if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }"], inherited);
    expect(pre.stdout.trim(), pre.stdout).toBe("no");

    const repo = join(base, "inherited");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    const out = join(base, "inherited-out", "1.0.0-rc2");
    const first = runPackage(repo, out, inherited);
    expect(first.status, first.stdout).toBe(0);
    // 前の出力がある置き場所でも終わる（前の zip を Expand-Archive で展開して確かめる）
    const again = runPackage(repo, out, inherited);
    expect(again.status, again.stdout).toBe(0);
    expect(again.stdout).toContain("OK 前の zip の表示用の版が同じ 1.0.0-rc2 なので置き換える");
    expect(readdirSync(out).sort()).toEqual(outEntries);

    const sums = readFileSync(join(out, "SHA256SUMS.txt"), "utf8");
    expect(sums).toBe(distFiles.map((f) => `${sha256(join(out, f))}  ${f}\n`).join(""));
    // Get-FileHash は、PSModulePath を外した Windows PowerShell で計算する
    const gfh = powershell(["-Command", distFiles.map((f) => `(Get-FileHash -Algorithm SHA256 -LiteralPath '${join(out, f)}').Hash.ToLowerInvariant()`).join("; ")]);
    expect(gfh.status, gfh.stdout).toBe(0);
    expect(gfh.stdout.trim().split(/\r?\n/)).toEqual(sums.trim().split("\n").map((line) => line.split("  ")[0]));

    // zip の中の名前は、PSModulePath を外して作ったときと同じ（Windows PowerShell 5.1 の Microsoft.PowerShell.Archive の形で、区切りは \）
    const cleanOut = join(base, "inherited-clean-out", "1.0.0-rc2");
    const clean = runPackage(repo, cleanOut);
    expect(clean.status, clean.stdout).toBe(0);
    const entries = zipEntries(join(out, "earlymd-1.0.0-win-x64.zip")).sort();
    expect(entries).toEqual(["earlymd-1.0.0\\LICENSES.txt", "earlymd-1.0.0\\README.txt", "earlymd-1.0.0\\earlymd.exe"]);
    expect(entries).toEqual(zipEntries(join(cleanOut, "earlymd-1.0.0-win-x64.zip")).sort());
  });

  it("梱包の途中で止まっても、前の出力（展開したフォルダ・zip・SHA256SUMS.txt）を変えず、作業のフォルダを残さない", { timeout: 180_000 }, () => {
    const repo = join(base, "fail-midway");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    const out = join(base, "fail-midway-out", "1.0.0-rc2");
    const first = runPackage(repo, out);
    expect(first.status, first.stdout).toBe(0);
    const before = snapshot(out);

    // 利用者向けの説明の元をフォルダにして、梱包の途中（exe と LICENSES.txt を写した後）で読めなくする
    const readmeSrc = join(repo, "docs", "release", "README.txt");
    rmSync(readmeSrc);
    mkdirSync(readmeSrc);
    const r = runPackage(repo, out);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("NG 梱包の途中で止まった（前の出力は変えていない）");
    expect(readdirSync(out).sort()).toEqual(outEntries);
    expect(snapshot(out)).toEqual(before);
  });

  /**
   * 別の Windows PowerShell でファイルを開いたままにする。share は他の開き方に許す共有（None なら読むことも許さない）。
   * 開けたら "ready" の行を出す。返す関数を呼ぶと閉じ、子が終わるのを待つ。期限を過ぎれば強制的に終わらせ、
   * それでも終わらなければ試験を落とす（子を残したまま一時フォルダの後始末に進まない）
   */
  async function holdOpen(path: string, share: "None" | "Read"): Promise<() => Promise<void>> {
    const holder = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `$ErrorActionPreference = 'Stop'; $f = [IO.File]::Open('${path}', 'Open', 'Read', '${share}'); try { [Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::In.ReadLine() } finally { $f.Dispose() }`,
      ],
      { env: windowsPowerShellEnv(), stdio: ["pipe", "pipe", "pipe"] },
    );
    let spawned = false;
    let closed = false;
    holder.once("spawn", () => (spawned = true));
    const exited = new Promise<void>((resolve) => holder.once("close", () => ((closed = true), resolve())));
    const waitClose = (ms: number) => Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, ms))]);
    const release = async () => {
      // 起こせなかった子（spawn の前の error）は、待つものが無い
      if (!spawned) return;
      holder.stdin.end();
      await waitClose(30_000);
      if (!closed) {
        holder.kill();
        await waitClose(10_000);
      }
      if (!closed) throw new Error("ファイルを開いておく PowerShell が終わらない");
    };
    let output = "";
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`ファイルを開いておく PowerShell が ready を出さない：${output}`)), 60_000);
        const done = (err?: Error) => {
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };
        holder.stdout.on("data", (d: Buffer) => {
          output += d.toString();
          if (output.split(/\r?\n/).includes("ready")) done();
        });
        holder.stderr.on("data", (d: Buffer) => (output += d.toString()));
        holder.once("error", (err) => done(err));
        holder.once("exit", (code) => done(new Error(`ファイルを開いておく PowerShell が先に終わった（${String(code)}）：${output}`)));
      });
    } catch (err) {
      await release();
      throw err;
    }
    return release;
  }

  // 入れ替えで止まる場所を 2 つ試す。どちらも、2 回目は README.txt の中身を変えて、新しい出力と前の出力を違うものにする
  for (const [label, lockedName, share] of [
    // 前の展開したフォルダの中のファイルを共有を許さずに開く。SHA256SUMS.txt を移した後、展開したフォルダを移すところで止まる
    ["展開したフォルダを移すところ", join("earlymd-1.0.0", "README.txt"), "None"],
    // 前の zip を読むことだけ許して開く（前の zip の確かめは通る）。展開したフォルダも移した後、zip を移すところで止まる
    ["zip を移すところ", "earlymd-1.0.0-win-x64.zip", "Read"],
  ] as const) {
    it(`前の出力と入れ替える途中（${label}）で止まれば、前の出力を元に戻し、作業のフォルダを残さない`, { timeout: 180_000 }, async () => {
      const repo = join(base, `fail-swap-${share}`);
      makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
      const out = join(base, `fail-swap-${share}-out`, "1.0.0-rc2");
      const first = runPackage(repo, out);
      expect(first.status, first.stdout).toBe(0);
      const before = snapshot(out);
      writeFile(join(repo, "docs", "release", "README.txt"), "EarlyMD {{VERSION}} changed\n");

      const release = await holdOpen(join(out, lockedName), share);
      let r: PsResult;
      try {
        r = runPackage(repo, out);
      } finally {
        await release();
      }
      expect(r.status, r.stdout).toBe(1);
      expect(r.stdout).toContain("NG 前の出力と入れ替える途中で止まった");
      expect(r.stdout).toContain("前の出力は元に戻した");
      expect(readdirSync(out).sort()).toEqual(outEntries);
      expect(snapshot(out)).toEqual(before);
    });
  }

  /**
   * package.ps1 の写しを一時フォルダに作り、新しい出力を置き場所に入れた直後（leaf の名前の物を入れた後）に止める行を足す。
   * 入れ替えの後半で止まる道は、ふだんは起こせないので、写しで起こす。本物の package.ps1 は変えない
   */
  function patchedPackageScript(dir: string, hook: string): string {
    mkdirSync(dir, { recursive: true });
    for (const f of ["release-version.ps1", "exe-local-paths.ts"]) cpSync(join(here, f), join(dir, f));
    const src = readFileSync(packageScript, "utf8");
    const target = "      $placedNew.Add([string[]]$pair)\n";
    // 書き換える行がちょうど 1 つあることを確かめる（package.ps1 が変わって、写しが何も止めなくなるのを防ぐ）
    expect(src.split(target).length).toBe(2);
    const script = join(dir, "package.ps1");
    writeFileSync(script, src.replace(target, `${target}      ${hook}\n`));
    return script;
  }

  for (const [label, leaf] of [
    ["新しい展開したフォルダを入れた後", "earlymd-1.0.0"],
    ["新しい zip を入れた後", "earlymd-1.0.0-win-x64.zip"],
  ] as const) {
    it(`入れ替えの後半（${label}）で止まっても、新しい出力を外して前の出力を元に戻す`, { timeout: 180_000 }, () => {
      const repo = join(base, `fail-late-${leaf}`);
      makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
      const out = join(base, `fail-late-${leaf}-out`, "1.0.0-rc2");
      const first = runPackage(repo, out);
      expect(first.status, first.stdout).toBe(0);
      const before = snapshot(out);
      writeFile(join(repo, "docs", "release", "README.txt"), "EarlyMD {{VERSION}} changed\n");

      const script = patchedPackageScript(join(base, `fail-late-${leaf}-script`), `if ((Split-Path -Leaf $pair[1]) -ceq '${leaf}') { throw '試験で止める' }`);
      const r = runPackage(repo, out, undefined, script);
      expect(r.status, r.stdout).toBe(1);
      expect(r.stdout).toContain("NG 前の出力と入れ替える途中で止まった（");
      expect(r.stdout).toContain("試験で止める");
      expect(r.stdout).toContain("前の出力は元に戻した");
      expect(readdirSync(out).sort()).toEqual(outEntries);
      expect(snapshot(out)).toEqual(before);
    });
  }

  it("元に戻せないものがあれば、前の SHA256SUMS.txt を戻さず、前の出力を含む作業のフォルダを残す", { timeout: 180_000 }, () => {
    const repo = join(base, "fail-restore");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    const out = join(base, "fail-restore-out", "1.0.0-rc2");
    const first = runPackage(repo, out);
    expect(first.status, first.stdout).toBe(0);
    const before = snapshot(out);
    writeFile(join(repo, "docs", "release", "README.txt"), "EarlyMD {{VERSION}} changed\n");

    // 新しい展開したフォルダを入れた直後に、その中のファイルを（梱包の PowerShell 自身が）開いたままにして止める。
    // 新しい展開したフォルダを外せず、前の展開したフォルダも戻せない。前の zip だけが戻る
    const script = patchedPackageScript(
      join(base, "fail-restore-script"),
      `if ((Split-Path -Leaf $pair[1]) -ceq 'earlymd-1.0.0') { $global:pk1Hold = [IO.File]::Open((Join-Path $pair[1] 'README.txt'), 'Open', 'Read', 'None'); throw '試験で止める' }`,
    );
    const r = runPackage(repo, out, undefined, script);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("元に戻せなかった");
    expect(r.stdout).toContain("前の SHA256SUMS.txt は戻していない");
    expect(r.stdout).not.toContain("前の出力は元に戻した");

    const entries = readdirSync(out);
    const work = entries.filter((e) => e.startsWith(".earlymd-package-"));
    expect(work).toHaveLength(1);
    // 置き場所：新しい展開したフォルダ（外せなかった）と前の zip。SHA256SUMS.txt は無い（新旧が混ざった所に並べない）
    expect(entries.filter((e) => !e.startsWith(".earlymd-package-")).sort()).toEqual(["earlymd-1.0.0", "earlymd-1.0.0-win-x64.zip"]);
    expect(sha256(join(out, "earlymd-1.0.0-win-x64.zip"))).toBe(before["earlymd-1.0.0-win-x64.zip"]);
    expect(readFileSync(join(out, "earlymd-1.0.0", "README.txt"), "utf8")).toContain("changed");
    // 前の展開したフォルダと前の SHA256SUMS.txt は、作業のフォルダの previous\ にそのまま残る
    const previous = join(out, work[0] ?? "", "previous");
    expect(readdirSync(previous).sort()).toEqual(["SHA256SUMS.txt", "earlymd-1.0.0"]);
    for (const f of ["SHA256SUMS.txt", join("earlymd-1.0.0", "earlymd.exe"), join("earlymd-1.0.0", "LICENSES.txt"), join("earlymd-1.0.0", "README.txt")]) {
      expect(sha256(join(previous, f)), f).toBe(before[f]);
    }
  });

  it("置き場所に SHA256SUMS.txt という名前のフォルダがあれば、何も変えずに止める", { timeout: 120_000 }, () => {
    const repo = join(base, "sums-dir");
    makeFakeRepo(repo, { candidate: "rc2", jsDisplay: "1.0.0-rc2", exeDisplay: "1.0.0-rc2" });
    const out = join(base, "sums-dir-out", "1.0.0-rc2");
    writeFile(join(out, "SHA256SUMS.txt", "keep.txt"), "keep");
    const r = runPackage(repo, out);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain("SHA256SUMS.txt がフォルダで");
    expect(readdirSync(out)).toEqual(["SHA256SUMS.txt"]);
    expect(readFileSync(join(out, "SHA256SUMS.txt", "keep.txt"), "utf8")).toBe("keep");
  });
});
