// 梱包の側（PowerShell。scripts/release/release-version.ps1・package.ps1）の表示用の版の確かめ（R1d）。
// 製品の exe は使わない。目印を入れた模擬の exe と模擬のリポジトリを一時フォルダに作って package.ps1 を流す。
// Windows の PowerShell 5.1（powershell.exe）が要る。

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { windowsPowerShellEnv } from "./windows-powershell.ts";

const here = import.meta.dirname;
const helper = join(here, "release-version.ps1");
const packageScript = join(here, "package.ps1");
const casesPath = join(here, "release-version-cases.json");
const isWindows = process.platform === "win32";

interface PsResult {
  status: number | null;
  stdout: string;
}

function powershell(args: string[]): PsResult {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", ...args], {
    encoding: "utf8",
    timeout: 120_000,
    // PowerShell 7 から試験を流しても、Windows PowerShell が自分の標準のモジュールを読めるように（windows-powershell.ts）
    env: windowsPowerShellEnv(),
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

function runPackage(repo: string, outRoot?: string): PsResult {
  // 出力の日本語を UTF-8 で受け取るため、-Command で出力の符号化を変えてから流す
  const out = outRoot === undefined ? "" : ` -OutRoot '${outRoot}'`;
  return powershell([
    "-Command",
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8; & '${packageScript}' -RepoRoot '${repo}'${out}; exit $LASTEXITCODE`,
  ]);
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
});
