// 試験から Windows PowerShell 5.1（powershell.exe）を起こすときの環境変数。
// PowerShell 7（pwsh）は、自分のモジュールの場所を先頭に足した PSModulePath を環境変数に置く。pwsh から Node.js などを
// 挟んで powershell.exe を起こすと、その値が引き継がれ、Windows PowerShell は pwsh 用の標準のモジュール
// （Microsoft.PowerShell.Utility など）を読もうとして読めず、Get-FileHash などのコマンドが見つからなくなる
// （pwsh から powershell.exe を直接起こしたときは、pwsh が値を直すので起きない）。
// そこで PSModulePath を外す。外すと、Windows PowerShell は自分の既定の場所（利用者・全体・$PSHOME の Modules）を使う。
// 引き継いだ値のままでも動くことを確かめる試験（package.ps1 など）は、pwshInheritedEnv() で値をわざと作って渡す。
import { spawnSync } from "node:child_process";
import { join } from "node:path";

/** env から PSModulePath を外した写し（Windows の環境変数の名前は大文字・小文字を区別しないので、どの表記でも外す） */
export function windowsPowerShellEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== "PSMODULEPATH"));
}

/**
 * PowerShell 7 から Node.js などを挟んだときに Windows PowerShell が受け取る形の環境変数
 * （pwsh の $PSHOME\Modules が Windows PowerShell の Modules より前にある PSModulePath）。
 * pwsh が入っていなければ null（引き継がれる値の形を作れない）。入っているのに問い合わせが失敗したときは例外を投げる。
 */
export function pwshInheritedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | null {
  const q = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "$PSHOME"], { encoding: "utf8", timeout: 60_000 });
  if ((q.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
  if (q.error !== undefined) throw q.error;
  if (q.status !== 0) throw new Error(`pwsh の $PSHOME を読めない（終了コード ${String(q.status)}）：${q.stdout}${q.stderr}`);
  const pwshHome = q.stdout.trim();
  if (pwshHome === "") throw new Error("pwsh の $PSHOME が空");
  const winPs = join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules");
  return { ...windowsPowerShellEnv(env), PSModulePath: [join(pwshHome, "Modules"), winPs].join(";") };
}
