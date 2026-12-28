# MV3b：製品の release ビルド（npm run tauri build）を、exe に手元のパスを残さない設定で流す。外部通信はしない。
# Rust のコンパイラは、依存のクレートのソースの絶対パス（Cargo の置き場所の下）を panic の場所の情報として exe に残す。
# このスクリプトは --remap-path-prefix で、手元の場所を利用者の名前を含まない短い名前に置き換えてからビルドする。
#
# 使い方（リポジトリ直下）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\release\build.ps1
# 続けて scripts\release\package.ps1 で梱包する（package.ps1 は exe に手元のパスが無いことを確かめる）。
#
# 置き換える場所（rustc は、当てはまるもののうち最後に渡したものを使う。短い場所（親）から順に渡す）：
#   %USERPROFILE% → ~、Cargo の置き場所（CARGO_HOME。無ければ %USERPROFILE%\.cargo）→ /cargo、
#   rustup の置き場所（RUSTUP_HOME。無ければ %USERPROFILE%\.rustup）→ /rustup、リポジトリの場所 → /earlymd、
#   CARGO_TARGET_DIR（指定されているとき）→ /target
# 区切りの \ と /、ドライブの文字の大文字と小文字の表記も、それぞれ渡す（rustc の照合は文字列の前方一致のため）。
# 8.3 形式の短い名前（例：LONGNA~1）を含む場所は、渡された表記と、長い名前に直した表記の両方を渡す
# （一時フォルダが短い名前の場所にあると、コマンドの側は短い表記を、パスを正規化する道具の側は長い表記を使うため）。
# 渡された表記を短い名前のまま残すのは、ドライブから始まる絶対の表記だけ。相対の表記などは、長い名前に直した表記だけになる。
# 置き換えの設定は CARGO_ENCODED_RUSTFLAGS で、このスクリプトの中の npm の実行にだけ渡し、終わったら元に戻す
# （全体の設定・利用者の環境変数は変えない）。
# 前から RUSTFLAGS・CARGO_ENCODED_RUSTFLAGS があれば、その後ろに足す。
# 開発用のビルド（npm run tauri dev・cargo test・npm run verify）は debug のプロファイル（src-tauri\target\debug）を使い、
# この release のビルド（src-tauri\target\release）と置き場所が分かれるので、作り直しにならない。
# ただし、このスクリプトを通さずに npm run tauri build を流すと、release のプロファイルは置き換え無しで作り直される
# （その exe は package.ps1 が止める）。
#   -RepoRoot <フォルダ>：リポジトリの場所（省くとこのスクリプトの 2 つ上）
#   -PrintFlags：ビルドせず、渡す設定を 1 行に 1 つずつ出して終わる（確かめ用）
param(
  [string]$RepoRoot = '',
  [switch]$PrintFlags
)
$ErrorActionPreference = 'Stop'
if ($RepoRoot -eq '') { $RepoRoot = Join-Path $PSScriptRoot '..\..' }
# Resolve-Path は 8.3 形式の短い名前をそのまま残す（Push-Location の後の npm と cargo は、この表記の場所で動く）
$repoGiven = (Resolve-Path $RepoRoot).Path
$repo = $repoGiven.TrimEnd('\')

# 場所の表記（末尾の \ は残す。ドライブの根 C:\ を C: にすると、GetFullPath がカレントのフォルダと読むため）：
# ドライブから始まる絶対の表記は、区切りを \ にそろえ、空の名前・. ・.. を整える（8.3 形式の短い名前はそのまま残す）。
# ほかの表記（相対の表記・UNC など）は [IO.Path]::GetFullPath で絶対にする。GetFullPath は、あるフォルダの短い名前を
# 長い名前に直すので、ドライブから始まる絶対の表記には使わない
function Get-GivenDir([string]$path) {
  $p = $path.Replace('/', '\')
  if ($p -notmatch '^[A-Za-z]:\\') { return [IO.Path]::GetFullPath($p) }
  $parts = New-Object System.Collections.Generic.List[string]
  foreach ($seg in $p.Substring(3).Split('\')) {
    if ($seg -eq '' -or $seg -eq '.') { continue }
    if ($seg -eq '..') { if ($parts.Count -gt 0) { $parts.RemoveAt($parts.Count - 1) }; continue }
    $parts.Add($seg)
  }
  return $p.Substring(0, 3) + ($parts -join '\')
}
# 渡す形：末尾の \ を外す（ドライブの根は C: になる。直す前と同じ）
function Get-TrimmedDir([string]$path) { return $path.TrimEnd('\') }
# 長い名前に直した表記（末尾の \ を残した絶対の表記から作る）
function Get-LongDir([string]$path) { return (Get-TrimmedDir ([IO.Path]::GetFullPath($path))) }
function Get-DirOrDefault([string]$value, [string]$fallback) {
  if ($value -ne '') { return Get-GivenDir $value }
  return $fallback
}
if ($env:USERPROFILE -eq $null -or $env:USERPROFILE -eq '') { Write-Host 'NG USERPROFILE が無い'; exit 1 }
$userProfile = Get-GivenDir $env:USERPROFILE
$cargoHome = Get-DirOrDefault "$env:CARGO_HOME" (Join-Path $userProfile '.cargo')
$rustupHome = Get-DirOrDefault "$env:RUSTUP_HOME" (Join-Path $userProfile '.rustup')

# 置き換える場所と、置き換えた後の名前（同じ場所が 2 つの役割を持てば、後に書いたものを使う）
$maps = @(
  @($userProfile, '~'),
  @($cargoHome, '/cargo'),
  @($rustupHome, '/rustup'),
  @((Get-GivenDir $repoGiven), '/earlymd')
)
if ("$env:CARGO_TARGET_DIR" -ne '') { $maps += , @((Get-DirOrDefault "$env:CARGO_TARGET_DIR" ''), '/target') }
# rustc は、当てはまるもののうち最後に渡したものを使う。そこで、短い場所（親）を先に、長い場所（子）を後に渡す
# （例：CARGO_TARGET_DIR が Cargo の置き場所の親でも、Cargo の下のパスは /cargo になる）。長さは長い名前に直した表記で比べ
# （渡された表記の短い名前の有無で親と子の順が入れ替わらないように）、長さが同じものは上の順のまま
$i = 0
$maps = @($maps | ForEach-Object { [pscustomobject]@{ From = (Get-TrimmedDir $_[0]); Long = (Get-LongDir $_[0]); To = $_[1]; Order = $i }; $i++ } | Sort-Object -Property @{ Expression = { $_.Long.Length } }, Order)
# rustc の照合は文字列の前方一致で、区切りの向きと大文字・小文字をならさない。Windows で同じ場所を指す表記として、
# 区切りの \ と /、ドライブの文字の大文字と小文字を、それぞれ渡す。フォルダの名前の大文字・小文字が違う表記と、区切りの混ざった
# 表記は渡さない。そのような表記のパスは、置き換えられずに元の場所のまま残れば exe-local-paths.ts が止める。ただし、利用者の
# フォルダの外にある親の場所（例：CARGO_TARGET_DIR）が子の場所（例：CARGO_HOME）を含み、子の表記だけが違うときは、親の
# 置き換えの後ろに子の残りの名前が残り、exe-local-paths.ts は止めない（利用者のフォルダの下の場所は ~ になるので、名前は残らない）
# 渡された表記と長い名前に直した表記を、この順でそれぞれ展開する（同じ表記は 1 つにまとめる）
function Get-PathSpellings([string[]]$paths) {
  $forms = @()
  foreach ($path in $paths) { $forms += $path; $forms += $path.Replace('\', '/') }
  $out = @()
  foreach ($f in $forms) {
    if ($f -match '^[A-Za-z]:') { $out += ($f.Substring(0, 1).ToUpperInvariant() + $f.Substring(1)); $out += ($f.Substring(0, 1).ToLowerInvariant() + $f.Substring(1)) }
    else { $out += $f }
  }
  return @($out | Select-Object -Unique)
}

$flags = @()
if ("$env:CARGO_ENCODED_RUSTFLAGS" -ne '') {
  $flags += @($env:CARGO_ENCODED_RUSTFLAGS -split [char]0x1f)
} elseif ("$env:RUSTFLAGS" -ne '') {
  $flags += @($env:RUSTFLAGS.Trim() -split '\s+')
}
foreach ($m in $maps) {
  foreach ($p in $m.From, $m.Long) { if ($p.Contains('=')) { Write-Host "NG 置き換える場所に = が入っている：$p"; exit 1 } }
  foreach ($from in (Get-PathSpellings @($m.From, $m.Long))) { $flags += "--remap-path-prefix=$from=$($m.To)" }
}

if ($PrintFlags) {
  $flags | ForEach-Object { Write-Host $_ }
  exit 0
}

# 設定はこのビルドの間だけ変え、終わったら（失敗しても）元に戻す。同じ PowerShell から直接流したときに、
# 後の開発用のビルドへ置き換えが残らないように
$saved = @{}
foreach ($name in 'CARGO_ENCODED_RUSTFLAGS', 'RUSTFLAGS') { $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
Write-Host "置き換え：$($maps.Count) か所（-PrintFlags で中身を出す）"
Push-Location $repo
try {
  [Environment]::SetEnvironmentVariable('CARGO_ENCODED_RUSTFLAGS', ($flags -join [char]0x1f), 'Process')
  [Environment]::SetEnvironmentVariable('RUSTFLAGS', $null, 'Process')
  & npm run tauri build
  $code = $LASTEXITCODE
} finally {
  foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process') }
  Pop-Location
}
if ($code -ne 0) { Write-Host "NG npm run tauri build が失敗した（終了コード $code）"; exit $code }
Write-Host 'OK release ビルド（手元のパスを置き換えた）'
