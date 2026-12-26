# 表示用の版（R1d、設計書 14 章）の規則と、目印の読み取り。scripts/release/package.ps1 が読み込む（. で取り込む）。
#
# 規則は scripts/release/version.ts（画面）・src-tauri/src/release_version.rs（exe）と同じ。境界値は
# scripts/release/release-version-cases.json の共通の表で確かめる（scripts/release/release-version.test.ts）。
#   - 版の番号：x.y.z（各数は数字だけ。0 以外は先頭に 0 を付けない）
#   - 候補の名前：空（正式版）か、識別子をドットでつないだもの。各識別子は「数字だけ（0 以外は先頭に 0 を付けない）」か
#     「英字で始まり、英数字とハイフンが続く」もの（SemVer のプレリリースより狭い）
#   - 表示用の版：候補の名前が空なら版の番号、そうでなければ「版の番号-候補の名前」
#   - 目印：EARLYMD_DISPLAY_VERSION=<表示用の版>。画面の出力（JS）と exe（Rust の静的な文字列。末尾に NUL）に 1 つずつある
# 正規表現は \A・\z で文字列の全体に一致させる（$ は末尾の改行の前にも一致するため使わない）。大文字・小文字は区別する。

$script:EarlyMdVersionPattern = '\A(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\z'
$script:EarlyMdCandidateIdPattern = '\A(?:0|[1-9][0-9]*|[A-Za-z][0-9A-Za-z-]*)\z'

function Test-EarlyMdVersion([string]$Version) {
  return [regex]::IsMatch($Version, $script:EarlyMdVersionPattern)
}

function Test-EarlyMdCandidate([string]$Candidate) {
  if ($Candidate.Length -eq 0) { return $true }
  foreach ($id in $Candidate.Split('.')) {
    if (-not [regex]::IsMatch($id, $script:EarlyMdCandidateIdPattern)) { return $false }
  }
  return $true
}

# 表示用の版を作る。形が違えば例外
function Get-EarlyMdDisplayVersion([string]$Version, [string]$Candidate) {
  if (-not (Test-EarlyMdVersion $Version)) { throw "版の番号の形が違う（x.y.z にする）：'$Version'" }
  if (-not (Test-EarlyMdCandidate $Candidate)) { throw "候補の名前（package.json の releaseCandidate）の形が違う（例：rc2。正式版は空）：'$Candidate'" }
  if ($Candidate.Length -eq 0) { return $Version }
  return "$Version-$Candidate"
}

# package.json から版の番号・候補の名前・表示用の版を読む。キーの名前は大文字・小文字を区別する（ReleaseCandidate は別の項目）
function Get-EarlyMdReleaseVersion([string]$PackageJsonPath) {
  $text = [IO.File]::ReadAllText($PackageJsonPath, (New-Object Text.UTF8Encoding $false))
  $obj = $text | ConvertFrom-Json
  if ($null -eq $obj -or $obj -is [array] -or $obj -isnot [pscustomobject]) { throw 'package.json がオブジェクトでない' }
  $props = @($obj.PSObject.Properties)
  $verProp = @($props | Where-Object { $_.Name -ceq 'version' })
  $candProp = @($props | Where-Object { $_.Name -ceq 'releaseCandidate' })
  if ($verProp.Count -ne 1 -or -not ($verProp[0].Value -is [string])) { throw 'package.json の version が文字列でない' }
  if ($candProp.Count -ne 1 -or -not ($candProp[0].Value -is [string])) { throw 'package.json の releaseCandidate が無い、または文字列でない（正式版でも "" を書く）' }
  $version = [string]$verProp[0].Value
  $candidate = [string]$candProp[0].Value
  return [pscustomobject]@{ Version = $version; Candidate = $candidate; Display = (Get-EarlyMdDisplayVersion $version $candidate) }
}

# 文字列の中の目印を調べ、正しい形の目印の値（Values）と、形の違う箇所の数（Malformed）を返す。
# 前置き EARLYMD_DISPLAY_VERSION= が現れる箇所はすべて、両端を区切りで囲まれ、値が英数字・ドット・ハイフンだけでなければならない。
#   -Mode Js ：引用符（" ' `）+ 前置き + 値 + 同じ引用符（文字列リテラル全体。version.ts・release_version.rs と同じ）
#   -Mode Exe：NUL + 前置き + 値 + NUL（main.rs の DISPLAY_VERSION_MARKER）
function Get-EarlyMdMarkerScan([string]$Text, [string]$Mode) {
  $prefix = 'EARLYMD_DISPLAY_VERSION='
  $quotes = '"' + "'" + '`'
  $values = New-Object 'System.Collections.Generic.List[string]'
  $malformed = 0
  $at = $Text.IndexOf($prefix, [StringComparison]::Ordinal)
  while ($at -ge 0) {
    $start = $at + $prefix.Length
    $value = $null
    if ($at -gt 0) {
      $before = $Text[$at - 1]
      $delim = $null
      if ($Mode -ceq 'Js') { if ($quotes.IndexOf($before) -ge 0) { $delim = $before } }
      elseif ($Mode -ceq 'Exe') { if ($before -eq [char]0) { $delim = [char]0 } }
      else { throw "Mode が違う：$Mode" }
      if ($null -ne $delim) {
        $end = $Text.IndexOf([char]$delim, $start)
        if ($end -ge 0) { $value = $Text.Substring($start, $end - $start) }
      }
    }
    if ($null -ne $value -and [regex]::IsMatch($value, '\A[0-9A-Za-z.-]+\z')) { $values.Add($value) } else { $malformed++ }
    $at = $Text.IndexOf($prefix, $start, [StringComparison]::Ordinal)
  }
  return [pscustomobject]@{ Values = @($values); Malformed = $malformed }
}

# exe を起動せずに、バイト列の中の目印を調べる。1 バイトを 1 文字にする符号化（ISO-8859-1）で読む
function Get-EarlyMdExeMarkerScan([string]$Path) {
  $bytes = [IO.File]::ReadAllBytes($Path)
  $text = [Text.Encoding]::GetEncoding(28591).GetString($bytes)
  return (Get-EarlyMdMarkerScan $text 'Exe')
}

# exe の目印がちょうど 1 つで、形が正しく、表示用の版と完全に同じか。問題があれば理由を、無ければ空文字列を返す
function Get-EarlyMdExeMarkerProblem([string]$Path, [string]$Expected) {
  $scan = Get-EarlyMdExeMarkerScan $Path
  $markers = @($scan.Values)
  if ($scan.Malformed -gt 0) { return "exe に形の違う表示用の版の目印が $($scan.Malformed) 個ある：$Path" }
  if ($markers.Count -eq 0) { return "exe に表示用の版の目印が無い（R1d より前のビルド、または別の exe）：$Path" }
  if ($markers.Count -gt 1) { return "exe に表示用の版の目印が $($markers.Count) 個ある：$($markers -join ', ')（$Path）" }
  if ($markers[0] -cne $Expected) { return "exe の表示用の版（$($markers[0])）が $Expected と違う：$Path" }
  return ''
}
