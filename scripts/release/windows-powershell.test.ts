// 試験から Windows PowerShell を起こすときの環境変数（windows-powershell.ts）の試験。
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { windowsPowerShellEnv } from "./windows-powershell.ts";

const isWindows = process.platform === "win32";

describe("windowsPowerShellEnv", () => {
  it("PSModulePath を名前の大文字・小文字を問わず外し、ほかの変数は残す", () => {
    const env = windowsPowerShellEnv({ PSModulePath: "a", PSMODULEPATH: "b", psmodulepath: "c", PATH: "p", Foo: "f" });
    expect(env).toEqual({ PATH: "p", Foo: "f" });
  });

  it("渡した env を変えない", () => {
    const env = { PSModulePath: "a", PATH: "p" };
    windowsPowerShellEnv(env);
    expect(env).toEqual({ PSModulePath: "a", PATH: "p" });
  });
});

describe.runIf(isWindows)("windowsPowerShellEnv（Windows PowerShell を起こす）", () => {
  /** Get-FileHash が見つかるか（Microsoft.PowerShell.Utility を読めるか）を Windows PowerShell で調べる */
  const hasGetFileHash = (env: NodeJS.ProcessEnv): string =>
    spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }"], {
      encoding: "utf8",
      timeout: 60_000,
      env,
    }).stdout.trim();

  it("PowerShell 7 の形の PSModulePath を受け取っても、外せば Get-FileHash が見つかる", { timeout: 120_000 }, (ctx) => {
    // PowerShell 7 が置く値の形（pwsh の $PSHOME\Modules が Windows PowerShell の場所より前にある）を作る
    const q = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "$PSHOME"], { encoding: "utf8", timeout: 60_000 });
    // PowerShell 7 が入っていなければ、引き継がれる値の形を作れない。入っているのに問い合わせが失敗したときは落とす
    if ((q.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return ctx.skip();
    expect(q.error, String(q.error)).toBeUndefined();
    expect(q.status, `${q.stdout}${q.stderr}`).toBe(0);
    const pwshHome = q.stdout.trim();
    expect(pwshHome).not.toBe("");
    const winPs = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules");
    const inherited = { ...windowsPowerShellEnv(), PSModulePath: [join(pwshHome, "Modules"), winPs].join(";") };
    // 前提：外さなければ、CI で落ちたときと同じく見つからない
    expect(hasGetFileHash(inherited)).toBe("no");
    expect(hasGetFileHash(windowsPowerShellEnv(inherited))).toBe("yes");
  });
});
