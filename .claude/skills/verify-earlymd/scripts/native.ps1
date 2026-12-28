# control.ts が呼ぶ、Windows の API を使う部分。結果は JSON で出す。直接は実行しない。
# -Action processes          すべてのプロセスの PID・親・実行ファイル・作成日時・コマンドライン（読み取りだけ）
# -Action listeners          待ち受け中の TCP ポートと PID（読み取りだけ）
# -Action dialogs            -AppPid のプロセスが出している OS のダイアログの題とボタン（読み取りだけ）
# -Action dialog-accept      題が -Title のダイアログの入力欄に -Path を入れ、既定のボタンを押す
# -Action dialog-cancel      題が -Title のダイアログを取り消す
# -Action close-windows      -AppPid のアプリのウィンドウに WM_CLOSE を送る（× と同じ）
param(
  [Parameter(Mandatory)][string]$Action,
  [int]$AppPid = 0,
  [string]$Created = '',
  [string]$Title = '',
  [string]$Path = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Out-Json($Items) {
  if (@($Items).Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($Items) -Compress -Depth 4 }
}

if ($Action -eq 'processes') {
  Out-Json @(Get-CimInstance Win32_Process | ForEach-Object {
    [pscustomobject]@{
      pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; exe = [string]$_.ExecutablePath
      created = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }
      command = [string]$_.CommandLine
    } })
  exit 0
}
if ($Action -eq 'listeners') {
  Out-Json @(Get-NetTCPConnection -State Listen | ForEach-Object {
    [pscustomobject]@{ port = [int]$_.LocalPort; pid = [int]$_.OwningProcess } })
  exit 0
}
if ($AppPid -le 0 -or -not $Created) { throw '-AppPid と -Created が要る' }
$owner = Get-CimInstance Win32_Process -Filter "ProcessId=$AppPid"
if (-not $owner -or $owner.CreationDate.ToUniversalTime().ToString('o') -ne $Created) { throw "PID $AppPid は、起動したアプリではない" }

Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class VerifyWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, StringBuilder l, uint f, uint t, out IntPtr r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, string l, uint f, uint t, out IntPtr r);
  [DllImport("user32.dll")] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static List<IntPtr> Top(uint pid) {
    var r = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) r.Add(h); return true; }, IntPtr.Zero);
    return r;
  }
  public static List<IntPtr> Children(IntPtr w) {
    var r = new List<IntPtr>(); EnumChildWindows(w, (h, l) => { r.Add(h); return true; }, IntPtr.Zero); return r;
  }
  public static string Class(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static string Text(IntPtr h) { var s = new StringBuilder(2048); IntPtr r; SendMessageTimeout(h, 0x000D, (IntPtr)2048, s, 2, 2000, out r); return s.ToString(); }
  // 全体を選んで置き換える（EM_SETSEL・EM_REPLACESEL）。WM_SETTEXT では、保存ダイアログが変更に気付かず既定の名前で保存する
  public static void SetText(IntPtr h, string t) { IntPtr r; SendMessageTimeout(h, 0x00B1, IntPtr.Zero, (IntPtr)(-1), 2, 5000, out r); SendMessageTimeout(h, 0x00C2, (IntPtr)1, t, 2, 5000, out r); }
  public static int Id(IntPtr h) { return GetDlgCtrlID(h); }
  public static bool Visible(IntPtr h) { return IsWindowVisible(h); }
  public static void Click(IntPtr h) { PostMessage(h, 0x00F5, IntPtr.Zero, IntPtr.Zero); }
  public static void Close(IntPtr h) { PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); }
}
'@

$top = @([VerifyWin]::Top([uint32]$AppPid))
$dialogs = @($top | Where-Object { [VerifyWin]::Class($_) -eq '#32770' })

if ($Action -eq 'close-windows') {
  $windows = @($top | Where-Object { [VerifyWin]::Class($_) -eq 'Tauri Window' })
  $windows | ForEach-Object { [VerifyWin]::Close($_) }
  Out-Json @([pscustomobject]@{ closed = $windows.Count })
  exit 0
}
if ($Action -eq 'dialogs') {
  # 一覧の中身（ユーザーのフォルダーの名前が並ぶ）は出さず、題とボタンだけを出す
  Out-Json @($dialogs | ForEach-Object {
    $buttons = @([VerifyWin]::Children($_) | Where-Object { [VerifyWin]::Class($_) -eq 'Button' -and [VerifyWin]::Visible($_) } | ForEach-Object { [VerifyWin]::Text($_) } | Where-Object { $_ })
    [pscustomobject]@{ title = [VerifyWin]::Text($_); buttons = $buttons } })
  exit 0
}

$hits = @($dialogs | Where-Object { [VerifyWin]::Text($_) -eq $Title })
if ($hits.Count -ne 1) { throw "題が「$Title」のダイアログが $($hits.Count) 個ある（1 個のときだけ操作する）" }
$dialog = $hits[0]
$children = @([VerifyWin]::Children($dialog))
if ($Action -eq 'dialog-cancel') {
  $cancel = @($children | Where-Object { [VerifyWin]::Class($_) -eq 'Button' -and [VerifyWin]::Id($_) -eq 2 })
  if ($cancel.Count -ne 1) { throw '取り消しのボタンが見つからない' }
  [VerifyWin]::Click($cancel[0])
  Out-Json @([pscustomobject]@{ title = $Title; cancelled = $true })
  exit 0
}
if ($Action -eq 'dialog-accept') {
  if (-not $Path) { throw '-Path が要る' }
  # 1152：フォルダーの選択の「フォルダー:」、1148：ファイルを開くの「ファイル名:」、1001：保存の「ファイル名:」
  $edit = @($children | Where-Object { [VerifyWin]::Class($_) -eq 'Edit' -and [VerifyWin]::Visible($_) -and @(1152, 1148, 1001) -contains [VerifyWin]::Id($_) })
  $ok = @($children | Where-Object { [VerifyWin]::Class($_) -eq 'Button' -and [VerifyWin]::Id($_) -eq 1 })
  if ($edit.Count -ne 1 -or $ok.Count -ne 1) { throw "入力欄（$($edit.Count) 個）か既定のボタン（$($ok.Count) 個）を特定できない" }
  [VerifyWin]::SetText($edit[0], $Path)
  $seen = [VerifyWin]::Text($edit[0])
  if ($seen -ne $Path) { throw '入力欄にパスが入らなかった' }
  $label = [VerifyWin]::Text($ok[0])
  [VerifyWin]::Click($ok[0])
  Out-Json @([pscustomobject]@{ title = $Title; button = $label; accepted = $true })
  exit 0
}
throw "知らない -Action: $Action"
