// release ビルドの置き換えの設定（build.ps1 -PrintFlags）と、exe の手元のパスの確かめ（exe-local-paths.ts）の試験（MV3b）。
// 製品の exe は使わない。模擬のバイト列を一時フォルダに書く。build.ps1 の試験は Windows の PowerShell 5.1 が要る。
// 利用者のフォルダの形は、このソースに続けて書かない（公開用の中身の確かめに当たらないように、断片をつなぐ）。
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localPathFindings, localRoots, parseArgs } from "./exe-local-paths.ts";

const here = import.meta.dirname;
const cli = join(here, "exe-local-paths.ts");
const buildScript = join(here, "build.ps1");
const isWindows = process.platform === "win32";

const usersDir = (name: string, ...rest: string[]): string => ["C:", "Users", name, ...rest].join("\\");
const junk = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0xff]);
const wrap = (b: Buffer): Buffer => Buffer.concat([junk, b, junk]);
const rules = (bytes: Buffer, roots: string[] = []): string[] => localPathFindings(bytes, roots).map((f) => `${f.rule}（${f.view}）`);

describe("exe-local-paths.ts", () => {
  const cargoSrc = usersDir("dev1", ".cargo", "registry", "src", "index.crates.io-0", "tauri-2.0.0", "src", "lib.rs");

  it("置き換えた後の形（/cargo・~・/earlymd）と std の /rustc/ は当たらない", () => {
    const text = ["/cargo\\registry\\src\\index.crates.io-0\\tauri-2.0.0\\src\\lib.rs", "~\\x", "/earlymd\\src-tauri\\src\\main.rs", "/rustc/0123/library/std\\src\\env.rs"].join("\0");
    expect(localPathFindings(wrap(Buffer.from(text, "latin1")), ["D:\\work\\earlymd", "D:\\tools\\cargo"])).toEqual([]);
  });

  it("利用者のフォルダの形は、Latin-1・UTF-16LE・UTF-16BE とそのずれのどれでも、区切りと大文字・小文字を問わず当たる", () => {
    const le = Buffer.from(`\0${cargoSrc}\0`, "utf16le");
    expect(rules(wrap(Buffer.from(`\0${cargoSrc}\0`, "latin1")))).toEqual(["利用者のフォルダ（UTF-8）"]);
    expect(rules(wrap(le))).toEqual(["利用者のフォルダ（UTF-16LE）"]);
    expect(rules(Buffer.concat([Buffer.from([0x41]), le]))).toEqual(["利用者のフォルダ（UTF-16LE・1 バイトずらす）"]);
    // ASCII の UTF-16BE は UTF-16LE を 1 バイトずらした形と同じに読めるので、先に見た読み方の 1 件になる
    expect(rules(Buffer.from(le).swap16())).toHaveLength(1);
    const odd = ["c$", "USERS", "dev1", "x"].join("/");
    const bash = ["", "c", "users", "dev1", "x"].join("/");
    expect(rules(wrap(Buffer.from(` ${odd} `, "latin1")))).toEqual(["利用者のフォルダ（UTF-8）"]);
    expect(rules(wrap(Buffer.from(` ${bash} `, "latin1")))).toEqual(["利用者のフォルダ（UTF-8）"]);
  });

  it("渡した手元の場所は、区切りの向きと ASCII の大文字・小文字を問わず当たり、短すぎる場所は使わない", () => {
    const root = "D:\\Work\\EarlyMD";
    expect(rules(wrap(Buffer.from(" d:/work/earlymd/src-tauri/build.rs ", "latin1")), [root])).toEqual(["手元の場所（d:/work/earlymd）（UTF-8）"]);
    expect(rules(wrap(Buffer.from(" D:\\Work\\EarlyMD\\x ", "utf16le")), [`${root}\\`])).toHaveLength(1);
    expect(rules(wrap(Buffer.from(" D:\\Work\\Early ", "latin1")), [root])).toEqual([]);
    expect(localPathFindings(wrap(Buffer.from(" C:\\x ", "latin1")), ["C:\\"])).toEqual([]);
  });

  it("日本語などの名前の場所も UTF-8 で当たる", () => {
    const root = ["D:", "開発者甲", "cargo"].join("\\");
    expect(rules(wrap(Buffer.from(`\0${root}\\registry\\src\\x.rs\0`, "utf8")), [root])).toEqual([`手元の場所（${root.replace(/\\/g, "/").toLowerCase()}）（UTF-8）`]);
    expect(rules(wrap(Buffer.from(`\0${usersDir("開発者", ".cargo")}\0`, "utf8")))).toContain("利用者のフォルダ（UTF-8）");
  });

  it("手元の場所は、後ろが区切り・終わり・名前に使わない文字のときだけ当たる（名前の続く別の場所では当たらない）", () => {
    const root = "D:\\tools\\cargo";
    expect(rules(wrap(Buffer.from(" D:\\tools\\cargo-example\\x D:\\tools\\cargo2 D:\\tools\\cargo.old D:\\tools\\cargo+x\\y D:\\tools\\cargo@x D:\\tools\\cargo(1) ", "latin1")), [root])).toEqual([]);
    expect(rules(wrap(Buffer.from(' "D:\\tools\\cargo" D:\\tools\\cargo:1 ', "latin1")), [root])).toHaveLength(1);
    expect(rules(wrap(Buffer.from(" D:\\tools\\cargo\\x ", "latin1")), [root])).toHaveLength(1);
    expect(rules(wrap(Buffer.from("\0D:\\tools\\cargo\0", "latin1")), [root])).toHaveLength(1);
    expect(rules(Buffer.from("D:\\tools\\cargo", "latin1"), [root])).toHaveLength(1);
  });

  it("手元の場所は USERPROFILE・CARGO_HOME（無ければ .cargo）・RUSTUP_HOME（無ければ .rustup）・CARGO_TARGET_DIR・--repo から作る", () => {
    expect(localRoots({ USERPROFILE: "P:\\u" }, "D:\\r")).toEqual(["P:\\u", join("P:\\u", ".cargo"), join("P:\\u", ".rustup"), "D:\\r"]);
    expect(localRoots({ USERPROFILE: "P:\\u", CARGO_HOME: "E:\\c", RUSTUP_HOME: "E:\\r", CARGO_TARGET_DIR: "E:\\t" }, undefined)).toEqual(["P:\\u", "E:\\c", "E:\\r", "E:\\t"]);
    expect(localRoots({}, undefined)).toEqual([]);
  });

  it("引数：--repo の後に場所が要り、exe が 1 つ以上要る", () => {
    expect(parseArgs(["--repo", "D:\\r", "a.exe", "b.exe"])).toEqual({ repo: "D:\\r", files: ["a.exe", "b.exe"] });
    expect(() => parseArgs(["--repo"])).toThrow();
    expect(() => parseArgs([])).toThrow();
  });

  describe("コマンドとして流す", () => {
    let dir: string;
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "earlymd-mv3b-paths-"));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const runCli = (args: string[], env: NodeJS.ProcessEnv = process.env) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 60_000, env });

    it("当たりが無ければ 0、当たれば 1、--repo の場所が残っていても 1、読めなければ 2", () => {
      const repo = join(dir, "repo");
      const clean = join(dir, "clean.exe");
      writeFileSync(clean, wrap(Buffer.from("/cargo\\registry\\x", "latin1")));
      const r0 = runCli(["--repo", repo, clean]);
      expect(r0.status, r0.stdout + r0.stderr).toBe(0);
      expect(r0.stdout).toContain("clean.exe：手元のフォルダのパスの当たり 0 件");
      const leak = join(dir, "leak.exe");
      writeFileSync(leak, wrap(Buffer.from(`\0${cargoSrc}\0`, "utf16le")));
      const r1 = runCli([leak]);
      expect(r1.status).toBe(1);
      expect(r1.stdout).toContain("NG leak.exe [利用者のフォルダ");
      // リポジトリの場所（利用者のフォルダの外の模擬の場所）が残っている
      const repoLeak = join(dir, "repo-leak.exe");
      writeFileSync(repoLeak, wrap(Buffer.from("\0Q:\\builds\\earlymd\\src-tauri\\src\\main.rs\0", "latin1")));
      expect(runCli(["--repo", "Q:\\builds\\earlymd", repoLeak]).status).toBe(1);
      expect(runCli([join(dir, "missing.exe")]).status).toBe(2);
      expect(runCli([]).status).toBe(2);
    });
  });
});

describe.runIf(isWindows)("build.ps1", () => {
  const psEnv = (env: Record<string, string | undefined>): NodeJS.ProcessEnv => {
    // Windows の環境変数の名前は大文字・小文字を区別しないので、名前をそろえて外してから足す
    const names = new Set(Object.keys(env).map((k) => k.toUpperCase()));
    const merged: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !names.has(k.toUpperCase())));
    for (const [k, v] of Object.entries(env)) if (v !== undefined) merged[k] = v;
    return merged;
  };
  const ps = (command: string, env: Record<string, string | undefined>) => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], {
      encoding: "utf8",
      timeout: 60_000,
      env: psEnv(env),
    });
    return { status: r.status, lines: r.stdout.split(/\r?\n/).filter((l) => l !== ""), out: `${r.stdout}${r.stderr}` };
  };
  const printFlags = (env: Record<string, string | undefined>, repoRoot: string) => ps(`& '${buildScript}' -RepoRoot '${repoRoot}' -PrintFlags; exit $LASTEXITCODE`, env);
  /** Windows で同じ場所を指す表記（区切りの \\ と /、ドライブの文字の大文字と小文字）。build.ps1 と同じ順 */
  const spellings = (path: string): string[] => {
    const out: string[] = [];
    for (const f of [path, path.replace(/\\/g, "/")]) {
      const forms = /^[A-Za-z]:/.test(f) ? [f[0].toUpperCase() + f.slice(1), f[0].toLowerCase() + f.slice(1)] : [f];
      for (const x of forms) if (!out.includes(x)) out.push(x);
    }
    return out;
  };
  const remaps = (pairs: [string, string][]): string[] => pairs.flatMap(([from, to]) => spellings(from).map((f) => `--remap-path-prefix=${f}=${to}`));
  const none = { RUSTUP_HOME: undefined, CARGO_HOME: undefined, CARGO_TARGET_DIR: undefined, CARGO_ENCODED_RUSTFLAGS: undefined, RUSTFLAGS: undefined };
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "earlymd-mv3b-build-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("短い場所（親）から順に、表記の違いもそれぞれ渡し、前からある RUSTFLAGS は前に残す", { timeout: 60_000 }, () => {
    const profile = join(dir, "profile");
    const r = printFlags({ ...none, USERPROFILE: profile, CARGO_HOME: "D:\\tools\\cargo", RUSTFLAGS: " -C  debuginfo=0 " }, dir);
    expect(r.status, r.out).toBe(0);
    expect(r.lines).toEqual([
      "-C",
      "debuginfo=0",
      ...remaps([
        ["D:\\tools\\cargo", "/cargo"],
        [dir, "/earlymd"],
        [profile, "~"],
        [join(profile, ".rustup"), "/rustup"],
      ]),
    ]);
  });

  it("CARGO_TARGET_DIR が Cargo の置き場所の親なら、Cargo の置き場所を後に渡す（Cargo の下のパスが /cargo になる）", { timeout: 60_000 }, () => {
    const profile = join(dir, "profile");
    const r = printFlags({ ...none, USERPROFILE: profile, CARGO_HOME: "E:\\b\\dev1\\cargo", RUSTUP_HOME: "E:\\b\\dev1\\rustup", CARGO_TARGET_DIR: "E:\\b" }, dir);
    expect(r.status, r.out).toBe(0);
    const flags = r.lines.filter((l) => l.startsWith("--remap-path-prefix=E:\\"));
    expect(flags).toEqual(["--remap-path-prefix=E:\\b=/target", "--remap-path-prefix=E:\\b\\dev1\\cargo=/cargo", "--remap-path-prefix=E:\\b\\dev1\\rustup=/rustup"]);
  });

  it("CARGO_HOME が無ければ利用者のフォルダの .cargo、CARGO_ENCODED_RUSTFLAGS を RUSTFLAGS より優先する", { timeout: 60_000 }, () => {
    const profile = join(dir, "profile");
    const r = printFlags({ ...none, USERPROFILE: profile, RUSTUP_HOME: "E:\\rustup", CARGO_ENCODED_RUSTFLAGS: "-Ca=1\u001f-Cb=2 3", RUSTFLAGS: "-Cignored" }, dir);
    expect(r.status, r.out).toBe(0);
    expect(r.lines.slice(0, 2)).toEqual(["-Ca=1", "-Cb=2 3"]);
    expect(r.lines).not.toContain("-Cignored");
    expect(r.lines).toContain(`--remap-path-prefix=${join(profile, ".cargo")}=/cargo`);
    expect(r.lines).toContain("--remap-path-prefix=e:/rustup=/rustup");
  });

  it("ビルドに置き換えを渡し、終わったら（失敗しても）同じ PowerShell の環境変数を元に戻す", { timeout: 60_000 }, () => {
    // npm run tauri build の代わりに、受け取った CARGO_ENCODED_RUSTFLAGS・RUSTFLAGS をファイルに書いて失敗する模擬のリポジトリ
    const repo = join(dir, "fake-repo");
    const seen = join(dir, "seen.json");
    mkdirSync(repo, { recursive: true });
    // 書く場所は環境変数で渡す（一時フォルダのパスに空白があっても、シェルの引数の分け方に左右されないように）
    const script = `node -e "require('fs').writeFileSync(process.env.EARLYMD_MV3B_SEEN, JSON.stringify([process.env.CARGO_ENCODED_RUSTFLAGS ?? null, process.env.RUSTFLAGS ?? null])); process.exit(3)"`;
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fake", private: true, scripts: { tauri: script } }));
    const r = ps(
      `$env:RUSTFLAGS = '-Cbefore'; & '${buildScript}' -RepoRoot '${repo}'; $c = $LASTEXITCODE; Write-Output "exit=$c"; Write-Output "RUSTFLAGS=[$env:RUSTFLAGS]"; Write-Output "ENCODED=[$env:CARGO_ENCODED_RUSTFLAGS]"; Write-Output "CWD=[$((Get-Location).Path)]"`,
      { ...none, USERPROFILE: join(dir, "profile"), EARLYMD_MV3B_SEEN: seen },
    );
    expect(r.out).toContain("NG npm run tauri build が失敗した（終了コード 3）");
    expect(r.lines).toContain("exit=3");
    expect(r.lines).toContain("RUSTFLAGS=[-Cbefore]");
    expect(r.lines).toContain("ENCODED=[]");
    expect(r.lines.find((l) => l.startsWith("CWD="))).not.toContain("fake-repo");
    const [encoded, rustflags] = JSON.parse(readFileSync(seen, "utf8")) as [string | null, string | null];
    expect(rustflags).toBeNull();
    expect(encoded?.split("\u001f")[0]).toBe("-Cbefore");
    expect(encoded).toContain(`--remap-path-prefix=${repo}=/earlymd`);
  });
});
