# R1：配布物（単体 exe・LICENSES.txt・利用者向けの説明）を dist-release\ にまとめて zip にし、SHA-256 を記録する。
# 先に scripts\release\build.ps1（手元のパスを置き換えて npm run tauri build を流す）を実行しておく（exe と build\LICENSES.txt を同じビルドで作る）。外部通信はしない。
#
# 使い方（リポジトリ直下）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release\package.ps1
#
# 確かめること（どれかが成り立たなければ失敗の終了コード）：
#   - 版の番号が package.json・package-lock.json・src-tauri\tauri.conf.json・src-tauri\Cargo.toml・src-tauri\Cargo.lock で揃う
#   - build\LICENSES.txt の先頭の版が同じで、画面の出力（dist\）と同じビルドで作られ、exe より古い（exe はその後に作られる）
#   - zip を展開した中身が、梱包する前のファイルとバイト単位で同じ（SHA-256）
#   以下は R1d で追加。表示用の版（版の番号-候補の名前。例：1.0.0-rc2。候補の名前は package.json の releaseCandidate、
#   正式版は空）の規則と目印（EARLYMD_DISPLAY_VERSION=<表示用の版>）の読み取りは scripts/release/release-version.ps1：
#   - 画面の出力（dist\assets\*.js）の目印（文字列リテラル全体）がちょうど 1 つで、表示用の版と同じ（ライセンス一覧などの
#     ほかの版の文字列は見ない。前置きが形の違う形で現れれば失敗）
#   - ビルドの exe と梱包した exe の中の目印（build.rs が package.json から作り、NUL で区切って exe に平文で残す。
#     build.rs は exe に取り込む画面の出力の目印も同じか確かめる）がちょうど 1 つで、表示用の版と同じ。exe は起動しない
#   - -OutRoot を指定したときは、そのフォルダの名前が表示用の版と同じ
#   以下は MV3b で追加：
#   - ビルドの exe に手元のフォルダのパス（利用者のフォルダの形、%USERPROFILE%・Cargo・rustup の置き場所、リポジトリの場所）が
#     無い（scripts/release/exe-local-paths.ts。Node.js が要る）。手元のパスを置き換えた exe は scripts\release\build.ps1 で作る
#   - 置き場所に前の出力（earlymd-<版>\・zip）があるときは、展開したフォルダの exe と zip の中の exe のそれぞれの目印が
#     表示用の版と同じ場合だけ置き換える。確かめられなければ何も変えずに止める（-OutRoot を省いた dist-release\ でも同じ）
#   以下は PK1 で追加：
#   - SHA-256 は .NET で計算し、zip は動いている PowerShell に付いてくる Microsoft.PowerShell.Archive で作る。PowerShell 7 から
#     cmd や Node.js を挟んで起こし、PowerShell 7 の PSModulePath を引き継いでも、同じ形の配布物を作る
#   - 新しい出力は置き場所の中の作業のフォルダ（.earlymd-package-<id>\）で作り、確かめ終えてから前の出力と入れ替える。
#     入れ替える前に止まれば、前の出力（展開したフォルダ・zip・SHA256SUMS.txt）は変えない。入れ替えの途中で止まれば
#     前の出力を元に戻す。戻せなければ、作業のフォルダ（前の出力を含む）を残して場所を案内する
#   - 同じ置き場所に向けて package.ps1 を並べて流さない。前の出力の版を確かめてから入れ替えるまでの間に、ほかの梱包が
#     置き場所を変えると、確かめていない出力を置き換えうる（置き場所の鍵は取らない）
# 出力：dist-release\earlymd-<版>\（exe・LICENSES.txt・README.txt）、dist-release\earlymd-<版>-win-x64.zip、
#       dist-release\SHA256SUMS.txt。dist-release\ は Git の対象外。zip・フォルダの名前は版の番号だけ（候補の名前を付けない）。
#       README.txt の見出しには表示用の版を差し込む。
#   -OutRoot <フォルダ>：置き場所を変える（例：...\1.0.0-rc2。名前は表示用の版にする）
#   -RepoRoot <フォルダ>：リポジトリの場所（自動テストが模擬のリポジトリで流すため。省くとこのスクリプトの 2 つ上）
param(
  [string]$OutRoot = '',
  [string]$RepoRoot = ''
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'release-version.ps1')
if ($RepoRoot -eq '') { $RepoRoot = Join-Path $PSScriptRoot '..\..' }
$repo = (Resolve-Path $RepoRoot).Path
$OutRootGiven = ($OutRoot -ne '')
if (-not $OutRootGiven) { $OutRoot = Join-Path $repo 'dist-release' }
$utf8 = New-Object Text.UTF8Encoding $false
function Read-Text([string]$path) { return [IO.File]::ReadAllText($path, $utf8) }
function Fail([string]$msg) { Write-Host "NG $msg"; exit 1 }
# SHA-256（小文字の 16 進）。Get-FileHash は使わない。Windows PowerShell 5.1 の Get-FileHash は
# Microsoft.PowerShell.Utility のスクリプトの中の関数で、PowerShell 7 の PSModulePath を引き継ぐと見つからなくなる（PK1）
function Sha([string]$path) {
  $stream = [IO.File]::OpenRead($path)
  try {
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $bytes = $hasher.ComputeHash($stream) } finally { $hasher.Dispose() }
  } finally { $stream.Dispose() }
  return (-join ($bytes | ForEach-Object { $_.ToString('x2') }))
}
# 名前の付け替えで移す（フォルダもファイルも。付け替えられなければ例外で、何も動かさない）。PK1
function Move-PathByRename([string]$from, [string]$to) {
  if ([IO.Directory]::Exists($from)) { [IO.Directory]::Move($from, $to) } else { [IO.File]::Move($from, $to) }
}
# zip の作成と展開（Compress-Archive・Expand-Archive）は、動いている PowerShell に付いてくる Microsoft.PowerShell.Archive で
# 行う。PSModulePath から探すと、PowerShell 7 の値を引き継いだ Windows PowerShell 5.1 は PowerShell 7 の版を読む。
# その版の Expand-Archive は 5.1 で動かず、Compress-Archive は zip の中の区切りを \ でなく / にする（PK1）
$archiveModule = Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Archive'
try { Import-Module -Name $archiveModule -Force } catch { Fail "Microsoft.PowerShell.Archive を読めない（$archiveModule）：$($_.Exception.Message)" }

# 1. 版の番号
$versions = [ordered]@{}
$versions['package.json'] = (Read-Text (Join-Path $repo 'package.json') | ConvertFrom-Json).version
# PowerShell 5.1 の ConvertFrom-Json は空のキー（packages[""]）を読めないので、先頭の 2 か所を式で読む
$lock = Read-Text (Join-Path $repo 'package-lock.json')
if ($lock -match '^\{\s*"name":\s*"earlymd",\s*"version":\s*"([^"]+)"') { $versions['package-lock.json'] = $Matches[1] } else { Fail 'package-lock.json の version が読めない' }
if ($lock -match '"packages":\s*\{\s*"":\s*\{\s*"name":\s*"earlymd",\s*"version":\s*"([^"]+)"') { $versions['package-lock.json（packages[""]）'] = $Matches[1] } else { Fail 'package-lock.json の packages[""] の version が読めない' }
$versions['tauri.conf.json'] = (Read-Text (Join-Path $repo 'src-tauri\tauri.conf.json') | ConvertFrom-Json).version
$cargo = Read-Text (Join-Path $repo 'src-tauri\Cargo.toml')
if ($cargo -match '(?ms)^\[package\][^\[]*?^version\s*=\s*"([^"]+)"') { $versions['Cargo.toml'] = $Matches[1] } else { Fail 'Cargo.toml の [package] の version が読めない' }
$cargoLock = Read-Text (Join-Path $repo 'src-tauri\Cargo.lock')
if ($cargoLock -match '(?m)^name = "earlymd"\r?\nversion = "([^"]+)"') { $versions['Cargo.lock'] = $Matches[1] } else { Fail 'Cargo.lock の earlymd の version が読めない' }
$versions.GetEnumerator() | ForEach-Object { Write-Host "版 $($_.Key)：$($_.Value)" }
$ver = $versions['package.json']
$distinct = @($versions.Values | Sort-Object -Unique)
if ($distinct.Count -ne 1) { Fail "版の番号が揃っていない：$($distinct -join ', ')" }
Write-Host "OK 版の番号が揃っている：$ver"

# 1b. 候補の名前と表示用の版（R1d。規則は scripts/release/release-version.ps1）
try { $release = Get-EarlyMdReleaseVersion (Join-Path $repo 'package.json') } catch { Fail $_.Exception.Message }
if ($release.Version -cne $ver) { Fail "package.json の version の読み取りが食い違う：$($release.Version)・$ver" }
$candidate = $release.Candidate
$display = $release.Display
if ($candidate -ceq '') { Write-Host "候補の名前：（なし。正式版）" } else { Write-Host "候補の名前：$candidate" }
Write-Host "表示用の版（「このアプリについて」・README.txt）：$display"
if ($OutRootGiven) {
  $outLeaf = Split-Path -Leaf ([IO.Path]::GetFullPath($OutRoot).TrimEnd('\', '/'))
  if ($outLeaf -cne $display) { Fail "-OutRoot のフォルダの名前（$outLeaf）が表示用の版（$display）と違う。候補の名前（package.json の releaseCandidate）か置き場所を確かめる" }
  Write-Host "OK -OutRoot のフォルダの名前が表示用の版と同じ：$outLeaf"
}

# 2. ビルドの出力
$exe = Join-Path $repo 'src-tauri\target\release\earlymd.exe'
$lic = Join-Path $repo 'build\LICENSES.txt'
$distIndex = Join-Path $repo 'dist\index.html'
foreach ($p in $exe, $lic, $distIndex) { if (-not (Test-Path -LiteralPath $p)) { Fail "無い：$p（npm run tauri build を先に）" } }
$licFirst = (Get-Content -LiteralPath $lic -TotalCount 1 -Encoding UTF8)
if ($licFirst -notmatch "^EarlyMD $([regex]::Escape($ver)) が利用している") { Fail "LICENSES.txt の先頭の版が $ver でない：$licFirst" }
$tExe = (Get-Item -LiteralPath $exe).LastWriteTimeUtc
$tLic = (Get-Item -LiteralPath $lic).LastWriteTimeUtc
$tDist = (Get-Item -LiteralPath $distIndex).LastWriteTimeUtc
if ([Math]::Abs(($tLic - $tDist).TotalMinutes) -gt 5) { Fail "LICENSES.txt（$tLic）と dist\index.html（$tDist）が同じビルドの出力に見えない" }
if ($tLic -gt $tExe -or $tDist -gt $tExe) { Fail "exe（$tExe）が LICENSES.txt・dist より古い。npm run tauri build をやり直す" }
Write-Host "OK LICENSES.txt の版と作成時刻（LICENSES $tLic・dist $tDist・exe $tExe。UTC）"
# 画面の出力の目印（EARLYMD_DISPLAY_VERSION=<表示用の版>）がちょうど 1 つで、表示用の版と同じ（R1d）
$jsFiles = @(Get-ChildItem -LiteralPath (Join-Path $repo 'dist\assets') -Filter '*.js' -File)
if ($jsFiles.Count -eq 0) { Fail 'dist\assets に .js が無い' }
$jsMarkers = @()
$jsMalformed = 0
$hits = @()
foreach ($js in $jsFiles) {
  $scan = Get-EarlyMdMarkerScan (Read-Text $js.FullName) 'Js'
  $found = @($scan.Values)
  $jsMarkers += $found
  $jsMalformed += $scan.Malformed
  if ($found.Count -gt 0 -or $scan.Malformed -gt 0) { $hits += $js.Name }
}
if ($jsMalformed -gt 0) { Fail "画面の出力に形の違う表示用の版の目印が $jsMalformed 個ある（$($hits -join ', ')）。目印は文字列リテラル全体にする" }
if ($jsMarkers.Count -eq 0) { Fail "画面の出力（dist\assets）に表示用の版の目印が無い。npm run tauri build をやり直す" }
if ($jsMarkers.Count -gt 1) { Fail "画面の出力に表示用の版の目印が $($jsMarkers.Count) 個ある：$($jsMarkers -join ', ')" }
if ($jsMarkers[0] -cne $display) { Fail "画面の出力の表示用の版（$($jsMarkers[0])）が $display と違う。npm run tauri build をやり直す" }
Write-Host "OK 画面の出力の表示用の版の目印が $display（$($hits -join ', ')）"
# ビルドの exe の目印（build.rs が package.json から作る）がちょうど 1 つで、表示用の版と同じ（R1d。exe は起動しない）
$exeProblem = Get-EarlyMdExeMarkerProblem $exe $display
if ($exeProblem -ne '') { Fail "$exeProblem。npm run tauri build をやり直す" }
Write-Host "OK ビルドの exe の表示用の版の目印が $display"
# exe に手元のフォルダのパスが残っていない（MV3b。Latin-1・UTF-16LE・UTF-16BE とそのずれで読む）。
# 残っていれば scripts\release\build.ps1 でビルドし直す
$pathScript = Join-Path $PSScriptRoot 'exe-local-paths.ts'
if ($null -eq (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'node が見つからない（exe に手元のパスが無いことを確かめられない）' }
& node $pathScript --repo $repo $exe
if ($LASTEXITCODE -ne 0) { Fail "exe に手元のパスが残っている（exe-local-paths.ts の終了コード $LASTEXITCODE）。scripts\release\build.ps1 でビルドし直す" }
Write-Host 'OK ビルドの exe に手元のパスが無い'

# 3. まとめる
$name = "earlymd-$ver"
$stage = Join-Path $OutRoot $name
$zip = Join-Path $OutRoot "$name-win-x64.zip"
$sums = Join-Path $OutRoot 'SHA256SUMS.txt'
# 置き場所に前の出力（展開したフォルダ・zip）があれば、それぞれの中の exe の表示用の版が同じ場合だけ置き換える
# （別の候補の出力を黙って消さない。R1d）。どちらかを確かめられなければ、何も変えずに止める
if (Test-Path -LiteralPath $stage) {
  $oldExe = Join-Path $stage 'earlymd.exe'
  if (-not (Test-Path -LiteralPath $oldExe)) { Fail "前の出力 $stage に earlymd.exe が無く、版を確かめられない。要らなければ消してからやり直す" }
  $oldProblem = Get-EarlyMdExeMarkerProblem $oldExe $display
  if ($oldProblem -ne '') { Fail "前の出力を置き換えない（$oldProblem）。別の候補の配布物なら移し、要らなければ消してからやり直す" }
  Write-Host "OK 前の出力の表示用の版が同じ $display なので置き換える：$stage"
}
if (Test-Path -LiteralPath $zip) {
  $oldCheck = Join-Path ([IO.Path]::GetTempPath()) "earlymd-r1-oldzip-$([guid]::NewGuid().ToString('N'))"
  $zipProblem = ''
  try {
    try { Expand-Archive -LiteralPath $zip -DestinationPath $oldCheck } catch { $zipProblem = "展開できない：$($_.Exception.Message)" }
    if ($zipProblem -eq '') {
      $zipExe = Join-Path (Join-Path $oldCheck $name) 'earlymd.exe'
      if (-not (Test-Path -LiteralPath $zipExe)) { $zipProblem = "中に $name\earlymd.exe が無い" }
      else { $zipProblem = Get-EarlyMdExeMarkerProblem $zipExe $display }
    }
  } finally {
    if (Test-Path -LiteralPath $oldCheck) { Remove-Item -LiteralPath $oldCheck -Recurse -Force }
  }
  if ($zipProblem -ne '') { Fail "前の zip $zip を置き換えない（$zipProblem）。別の候補の配布物なら移し、要らなければ消してからやり直す" }
  Write-Host "OK 前の zip の表示用の版が同じ $display なので置き換える：$zip"
}
# 入れ替えでは置き場所の SHA256SUMS.txt も名前ごと移して消すので、同じ名前のフォルダがあれば何も変えずに止める
# （展開したフォルダは中の exe を、zip は展開して、上で確かめている）（PK1）
if ([IO.Directory]::Exists($sums)) { Fail "$sums がフォルダで、前の SHA256SUMS.txt として置き換えられない。中身を確かめ、要らなければ消してからやり直す" }
New-Item -ItemType Directory -Force $OutRoot | Out-Null
# 新しい出力は置き場所の中の作業のフォルダで作り、確かめ終えてから前の出力と入れ替える（PK1）。
# 入れ替える前に止まれば、前の出力（展開したフォルダ・zip・SHA256SUMS.txt）は変えず、作業のフォルダを消す
$work = Join-Path $OutRoot ".earlymd-package-$([guid]::NewGuid().ToString('N'))"
$check = Join-Path ([IO.Path]::GetTempPath()) "earlymd-r1-zipcheck-$([guid]::NewGuid().ToString('N'))"
$keepWork = $false
try {
  $newStage = Join-Path $work $name
  $newZip = Join-Path $work "$name-win-x64.zip"
  $newSums = Join-Path $work 'SHA256SUMS.txt'
  try {
    New-Item -ItemType Directory $newStage | Out-Null
    Copy-Item -LiteralPath $exe -Destination (Join-Path $newStage 'earlymd.exe')
    Copy-Item -LiteralPath $lic -Destination (Join-Path $newStage 'LICENSES.txt')
    # 利用者向けの説明：表示用の版を差し込み、メモ帳で確実に読めるよう CRLF・UTF-8（BOM 付き）にする
    $readme = (Read-Text (Join-Path $repo 'docs\release\README.txt')).Replace('{{VERSION}}', $display) -replace "`r?`n", "`r`n"
    [IO.File]::WriteAllText((Join-Path $newStage 'README.txt'), $readme, (New-Object Text.UTF8Encoding $true))
    if ((Sha (Join-Path $newStage 'earlymd.exe')) -ne (Sha $exe)) { Fail '写した exe がビルドの exe と違う' }
    $stagedProblem = Get-EarlyMdExeMarkerProblem (Join-Path $newStage 'earlymd.exe') $display
    if ($stagedProblem -ne '') { Fail "梱包した $stagedProblem" }
    Write-Host "OK 梱包した exe の表示用の版の目印が $display"
    Compress-Archive -Path $newStage -DestinationPath $newZip -CompressionLevel Optimal

    # 4. zip を展開して中身を比べる
    Expand-Archive -LiteralPath $newZip -DestinationPath $check
    $files = @('earlymd.exe', 'LICENSES.txt', 'README.txt')
    $inZip = @(Get-ChildItem -LiteralPath (Join-Path $check $name) -Recurse -File | ForEach-Object Name | Sort-Object)
    if (($inZip -join ',') -ne (($files | Sort-Object) -join ',')) { Fail "zip の中身が想定と違う：$($inZip -join ', ')" }
    foreach ($f in $files) {
      if ((Sha (Join-Path (Join-Path $check $name) $f)) -ne (Sha (Join-Path $newStage $f))) { Fail "zip の中の $f が梱包前と違う" }
    }
    Write-Host 'OK zip を展開した中身が梱包前と同じ（3 ファイル）'

    # 5. SHA-256 の記録（sha256sum と同じ形）
    $lines = @(
      "$(Sha (Join-Path $newStage 'earlymd.exe'))  $name/earlymd.exe",
      "$(Sha (Join-Path $newStage 'LICENSES.txt'))  $name/LICENSES.txt",
      "$(Sha (Join-Path $newStage 'README.txt'))  $name/README.txt",
      "$(Sha $newZip)  $name-win-x64.zip"
    )
    [IO.File]::WriteAllText($newSums, (($lines -join "`n") + "`n"), $utf8)
  } catch { Fail "梱包の途中で止まった（前の出力は変えていない）：$($_.Exception.Message)" }

  # 6. 前の出力と入れ替える。前の出力は作業のフォルダの previous\ に移してから消す。
  # 先に SHA256SUMS.txt を移し、新しい出力と前の SHA256SUMS.txt が並ばないようにする。
  # 移すのは名前の付け替え（.NET の Move）で行う。Move-Item はフォルダの付け替えに失敗すると中のファイルを 1 つずつ移すので、
  # 中のファイルが開かれていると、前の展開したフォルダが 2 か所に分かれる。
  # 前の出力を移し始めてから、入れ替えか元に戻すのを終えるまでは、作業のフォルダを消さない（Ctrl+C などで止まっても残す）。
  # 元に戻すときは、ある・無いを調べ直さず、移し終えたものの控え（$movedOld・$placedNew）に従う
  $previous = Join-Path $work 'previous'
  New-Item -ItemType Directory $previous | Out-Null
  $movedOld = New-Object 'System.Collections.Generic.List[string[]]'
  $placedNew = New-Object 'System.Collections.Generic.List[string[]]'
  $keepWork = $true
  try {
    foreach ($old in $sums, $stage, $zip) {
      if ([IO.Directory]::Exists($old) -or [IO.File]::Exists($old)) {
        $to = Join-Path $previous (Split-Path -Leaf $old)
        Move-PathByRename $old $to
        $movedOld.Add([string[]]@($old, $to))
      }
    }
    foreach ($pair in @(@($newStage, $stage), @($newZip, $zip), @($newSums, $sums))) {
      Move-PathByRename $pair[0] $pair[1]
      $placedNew.Add([string[]]$pair)
    }
    $keepWork = $false
  } catch {
    $swapError = $_.Exception.Message
    # 戻す：置き場所に入れた新しい出力を、入れたのと逆の順に作業のフォルダに戻す。次に、前の展開したフォルダと zip を戻す。
    # 前の SHA256SUMS.txt は、ほかがすべて戻ったときだけ戻す（新旧が混ざった置き場所に前の SHA256SUMS.txt を並べない）。
    # 1 つ戻せなくても残りは続け、戻せなかったものを案内する
    $notRestored = @()
    for ($i = $placedNew.Count - 1; $i -ge 0; $i--) {
      $p = $placedNew[$i]
      try { Move-PathByRename $p[1] $p[0] } catch { $notRestored += "新しい $(Split-Path -Leaf $p[1]) を置き場所から外せない（$($_.Exception.Message)）" }
    }
    $oldSums = $null
    foreach ($m in $movedOld) {
      if ($m[0] -ceq $sums) { $oldSums = $m; continue }
      try { Move-PathByRename $m[1] $m[0] } catch { $notRestored += "前の $(Split-Path -Leaf $m[0]) を戻せない（$($_.Exception.Message)）" }
    }
    if ($null -ne $oldSums) {
      if ($notRestored.Count -gt 0) { $notRestored += "前の SHA256SUMS.txt は戻していない" }
      else {
        try { Move-PathByRename $oldSums[1] $oldSums[0] } catch { $notRestored += "前の SHA256SUMS.txt を戻せない（$($_.Exception.Message)）" }
      }
    }
    if ($notRestored.Count -gt 0) {
      Fail "前の出力と入れ替える途中で止まり（$swapError）、元に戻せなかった：$($notRestored -join '／')。作業のフォルダ $work を残した（前の出力は previous\ にある）。戻すか消してからやり直す"
    }
    $keepWork = $false
    Fail "前の出力と入れ替える途中で止まった（$swapError）。前の出力は元に戻した"
  }
} finally {
  # 後始末はそれぞれ別に行う。一時の展開を消せなくても、作業のフォルダの後始末は続ける
  try { if (Test-Path -LiteralPath $check) { Remove-Item -LiteralPath $check -Recurse -Force } } catch { Write-Host "注意 一時のフォルダを消せなかった：$check（$($_.Exception.Message)）" }
  if ($keepWork) {
    if (Test-Path -LiteralPath $work) { Write-Host "注意 作業のフォルダを残した：$work" }
  } elseif (Test-Path -LiteralPath $work) {
    # 入れ替えの後なら、消せなくても配布物はできている。残った作業のフォルダ（前の出力を含む）は手で消す
    try { Remove-Item -LiteralPath $work -Recurse -Force } catch { Write-Host "注意 作業のフォルダを消せなかった：$work（$($_.Exception.Message)）" }
  }
}
$lines | ForEach-Object { Write-Host $_ }
Write-Host "exe：$((Get-Item -LiteralPath $exe).Length) バイト／zip：$((Get-Item -LiteralPath $zip).Length) バイト"
Write-Host "ALL OK 配布物（表示用の版 $display）：$zip"
