// 試験から Windows PowerShell 5.1（powershell.exe）を起こすときの環境変数。
// PowerShell 7（pwsh）は、自分のモジュールの場所を先頭に足した PSModulePath を環境変数に置く。pwsh から Node.js などを
// 挟んで powershell.exe を起こすと、その値が引き継がれ、Windows PowerShell は pwsh 用の標準のモジュール
// （Microsoft.PowerShell.Utility など）を読もうとして読めず、Get-FileHash などのコマンドが見つからなくなる
// （pwsh から powershell.exe を直接起こしたときは、pwsh が値を直すので起きない）。
// そこで PSModulePath を外す。外すと、Windows PowerShell は自分の既定の場所（利用者・全体・$PSHOME の Modules）を使う。

/** env から PSModulePath を外した写し（Windows の環境変数の名前は大文字・小文字を区別しないので、どの表記でも外す） */
export function windowsPowerShellEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== "PSMODULEPATH"));
}
