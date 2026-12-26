import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  displayVersion,
  displayVersionMarker,
  findDisplayVersionProblems,
  isValidCandidate,
  isValidVersion,
  parseReleaseVersion,
  readReleaseVersion,
  ReleaseVersionError,
  restartOnPackageJsonChange,
  scanDisplayVersionMarkers,
  type RestartableServer,
} from "./version.ts";

const projectRoot = join(import.meta.dirname, "..", "..");

interface Cases {
  validCandidates: string[];
  invalidCandidates: string[];
  validVersions: string[];
  invalidVersions: string[];
  displays: { version: string; candidate: string; display: string }[];
  jsMarkerCases: { code: string; values: string[]; malformed: number }[];
}
const cases = JSON.parse(readFileSync(join(import.meta.dirname, "release-version-cases.json"), "utf8")) as Cases;

describe("共通の境界値の表（release-version-cases.json。Rust・PowerShell と同じ）", () => {
  it.each(cases.validCandidates)("候補の名前として受け付ける：%j", (c) => {
    expect(isValidCandidate(c)).toBe(true);
  });

  it.each(cases.invalidCandidates)("候補の名前として拒む：%j", (c) => {
    expect(isValidCandidate(c)).toBe(false);
    expect(() => displayVersion("1.0.0", c)).toThrow(ReleaseVersionError);
  });

  it.each(cases.validVersions)("版の番号として受け付ける：%j", (v) => {
    expect(isValidVersion(v)).toBe(true);
  });

  it.each(cases.invalidVersions)("版の番号として拒む：%j", (v) => {
    expect(isValidVersion(v)).toBe(false);
    expect(() => displayVersion(v, "rc2")).toThrow(ReleaseVersionError);
  });

  it.each(cases.displays)("表示用の版：$version と $candidate → $display", ({ version, candidate, display }) => {
    expect(displayVersion(version, candidate)).toBe(display);
  });
});

describe("parseReleaseVersion", () => {
  it("version と releaseCandidate から表示用の版を作る", () => {
    expect(parseReleaseVersion({ version: "1.0.0", releaseCandidate: "rc2" })).toEqual({
      version: "1.0.0",
      candidate: "rc2",
      display: "1.0.0-rc2",
    });
    expect(parseReleaseVersion({ version: "1.0.0", releaseCandidate: "" }).display).toBe("1.0.0");
  });

  it("releaseCandidate が無い・文字列でない・キーの大文字小文字が違えば失敗（付け忘れを正式版として扱わない）", () => {
    expect(() => parseReleaseVersion({ version: "1.0.0" })).toThrow(/releaseCandidate/);
    expect(() => parseReleaseVersion({ version: "1.0.0", ReleaseCandidate: "rc2" })).toThrow(/releaseCandidate/);
    expect(() => parseReleaseVersion({ version: "1.0.0", releaseCandidate: 2 })).toThrow(/releaseCandidate/);
    expect(() => parseReleaseVersion({ version: "1.0.0", releaseCandidate: null })).toThrow(/releaseCandidate/);
    expect(() => parseReleaseVersion({ releaseCandidate: "rc2" })).toThrow(/version/);
    expect(() => parseReleaseVersion(null)).toThrow(ReleaseVersionError);
    expect(() => parseReleaseVersion(["1.0.0"])).toThrow(ReleaseVersionError);
  });

  it("ファイルから読む", () => {
    const dir = mkdtempSync(join(tmpdir(), "earlymd-r1d-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "2.1.0", releaseCandidate: "rc3" }));
      expect(readReleaseVersion(dir).display).toBe("2.1.0-rc3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("リポジトリの package.json の候補の名前は規則に合う", () => {
    const release = readReleaseVersion(projectRoot);
    expect(release.display).toBe(
      release.candidate === "" ? release.version : `${release.version}-${release.candidate}`,
    );
  });
});

describe("目印", () => {
  it("目印の形は EARLYMD_DISPLAY_VERSION=<表示用の版>", () => {
    expect(displayVersionMarker("1.0.0-rc2")).toBe("EARLYMD_DISPLAY_VERSION=1.0.0-rc2");
  });

  it.each(cases.jsMarkerCases)("目印の境界（共通の表 jsMarkerCases。Rust・PowerShell と同じ）：$code", ({ code, values, malformed }) => {
    const scan = scanDisplayVersionMarkers(code);
    expect(scan.values).toEqual(values);
    expect(scan.malformed).toHaveLength(malformed);
  });
});

describe("findDisplayVersionProblems", () => {
  const rc2 = { version: "1.0.0", candidate: "rc2", display: "1.0.0-rc2" };
  const release = { version: "1.0.0", candidate: "", display: "1.0.0" };
  // C5 のライセンス一覧のチャンクに似たもの（アプリの版・依存の版の文字列を含む）
  const licenseChunk = 'var t="EarlyMD 1.0.0 が利用しているライブラリとライセンスの一覧\\n  dep 1.0.0-beta.1  MIT\\n  old 1.0.0-rc1";';

  it("目印がちょうど 1 つで表示用の版と同じなら問題なし（ライセンス一覧の版の文字列は見ない）", () => {
    expect(findDisplayVersionProblems([licenseChunk, 'x="EARLYMD_DISPLAY_VERSION=1.0.0-rc2"'], rc2)).toEqual([]);
    expect(findDisplayVersionProblems([licenseChunk, 'x="EARLYMD_DISPLAY_VERSION=1.0.0"'], release)).toEqual([]);
  });

  it("版の表示を消した正式版（目印なし）は、ライセンス一覧に 1.0.0 があっても問題", () => {
    const problems = findDisplayVersionProblems([licenseChunk, 'x="版 1.0.0"'], release);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("目印");
  });

  it("目印の値が違えば問題（候補→別の候補・候補→正式版）", () => {
    expect(findDisplayVersionProblems(['x="EARLYMD_DISPLAY_VERSION=1.0.0-rc1"'], rc2)).toEqual([
      "画面の出力の表示用の版（1.0.0-rc1）が 1.0.0-rc2 と違う",
    ]);
    expect(findDisplayVersionProblems(['x="EARLYMD_DISPLAY_VERSION=1.0.0-rc2"'], release)).toEqual([
      "画面の出力の表示用の版（1.0.0-rc2）が 1.0.0 と違う",
    ]);
  });

  it("形の違う目印（接頭辞が付く・値の後ろに余分な文字が続く）があれば問題", () => {
    for (const code of ['x="EARLYMD_DISPLAY_VERSION=1.0.0-rc2+local"', 'x="XEARLYMD_DISPLAY_VERSION=1.0.0-rc2"']) {
      const problems = findDisplayVersionProblems([code], rc2);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("形の違う");
    }
    // 正しい目印と並んでいても問題
    expect(
      findDisplayVersionProblems(['x="EARLYMD_DISPLAY_VERSION=1.0.0-rc2"', 'y="EARLYMD_DISPLAY_VERSION=1.0.0-rc2+x"'], rc2),
    ).toHaveLength(1);
  });

  it("目印が 2 つ以上あれば問題", () => {
    const problems = findDisplayVersionProblems(
      ['x="EARLYMD_DISPLAY_VERSION=1.0.0-rc2"', 'y="EARLYMD_DISPLAY_VERSION=1.0.0-rc2"'],
      rc2,
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("2 個");
  });
});

describe("restartOnPackageJsonChange", () => {
  function fakeServer() {
    const watched: string[] = [];
    const listeners: { event: string; listener: (path: string) => void }[] = [];
    let restarts = 0;
    const server: RestartableServer = {
      watcher: {
        add: (path) => watched.push(path),
        on: (event, listener) => listeners.push({ event, listener }),
      },
      restart: () => {
        restarts += 1;
        return Promise.resolve();
      },
    };
    const emit = (event: string, p: string) => listeners.filter((l) => l.event === event).forEach((l) => l.listener(p));
    return { server, watched, emit, restarts: () => restarts };
  }

  it("package.json を監視に加え、変わったら開発サーバーを作り直す（ほかのファイルでは作り直さない）", () => {
    const f = fakeServer();
    const pkg = join(projectRoot, "package.json");
    restartOnPackageJsonChange(f.server, pkg);
    expect(f.watched).toEqual([pkg]);
    f.emit("change", join(projectRoot, "src", "App.svelte"));
    expect(f.restarts()).toBe(0);
    f.emit("change", pkg.replaceAll("\\", "/"));
    expect(f.restarts()).toBe(1);
  });

  it("消して作り直す保存（unlink・add）でも作り直す", () => {
    const f = fakeServer();
    const pkg = join(projectRoot, "package.json");
    restartOnPackageJsonChange(f.server, pkg);
    f.emit("unlink", pkg);
    expect(f.restarts()).toBe(1);
    f.emit("add", pkg);
    expect(f.restarts()).toBe(2);
    f.emit("add", join(projectRoot, "other.json"));
    expect(f.restarts()).toBe(2);
  });
});
