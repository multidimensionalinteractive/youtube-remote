# Allowlisted helper for the remote's Fullscreen button. Run by the server via
# powershell -File in the logged-in desktop session.
#
#   -Mode find     find the window that contains the marked tab title
#   -Mode minimize minimize every other visible top-level window (not the taskbar or desktop)
#   -Mode restore  restore the windows a previous minimize call minimized
#   -Mode list     read-only: list visible top-level windows (for tests)
#
# It only passes window handles around. Handles are written to -StateFile
# (next to the server) so "restore" still works after a server restart.
param(
  [ValidateSet('find','minimize','restore','list')][string]$Mode = 'list',
  [string]$Marker = '',
  [string]$Target = '0',
  [string]$StateFile = ''
)
$ErrorActionPreference = 'Stop'

Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class YtrWindows {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint cmd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hWnd, int attr, out int value, int size);

  public static List<IntPtr> All() {
    var list = new List<IntPtr>();
    EnumWindows(delegate(IntPtr h, IntPtr l) { list.Add(h); return true; }, IntPtr.Zero);
    return list;
  }
  public static string Title(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, sb.Capacity); return sb.ToString(); }
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, sb.Capacity); return sb.ToString(); }
  public static bool Cloaked(IntPtr h) { int v = 0; try { DwmGetWindowAttribute(h, 14, out v, 4); } catch { } return v != 0; }
  public static string ProcName(IntPtr h) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { return ""; }
  }
}
"@

$SW_MINIMIZE = 6
$SW_RESTORE = 9
$SW_SHOWNOACTIVATE = 4
$GWL_EXSTYLE = -20
$WS_EX_TOOLWINDOW = 0x80
$GW_OWNER = 4

# Windows that are part of the desktop itself, never minimized.
$skipClasses = @('Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd', 'DV2ControlHost',
  'Windows.UI.Core.CoreWindow', 'XamlExplorerHostIslandWindow', 'ForegroundStaging', 'MultitaskingViewFrame',
  'EdgeUiInputTopWndClass', 'Shell_InputSwitchTopLevelWindow', 'NotifyIconOverflowWindow')

function Test-Candidate([IntPtr]$h) {
  if (-not [YtrWindows]::IsWindowVisible($h)) { return $false }
  if ([YtrWindows]::Cloaked($h)) { return $false }
  if ([YtrWindows]::GetWindow($h, $GW_OWNER) -ne [IntPtr]::Zero) { return $false }
  $ex = [YtrWindows]::GetWindowLong($h, $GWL_EXSTYLE)
  if (($ex -band $WS_EX_TOOLWINDOW) -ne 0) { return $false }
  $cls = [YtrWindows]::Cls($h)
  if ($skipClasses -contains $cls) { return $false }
  if ([string]::IsNullOrWhiteSpace([YtrWindows]::Title($h))) { return $false }
  return $true
}

function Out-Json($obj) { $obj | ConvertTo-Json -Compress -Depth 4 }

$targetHwnd = [IntPtr]::Zero
if ($Target -match '^\d{1,20}$') { $targetHwnd = [IntPtr][int64]$Target }

switch ($Mode) {
  'find' {
    if (-not $Marker -or $Marker -notmatch '^[A-Za-z0-9]{6,40}$') { Out-Json @{ ok = $false; error = 'bad marker' }; exit 0 }
    $found = [IntPtr]::Zero
    foreach ($h in [YtrWindows]::All()) {
      if (-not [YtrWindows]::IsWindowVisible($h)) { continue }
      if ([YtrWindows]::Title($h).Contains($Marker)) { $found = $h; break }
    }
    if ($found -eq [IntPtr]::Zero) { Out-Json @{ ok = $false; error = 'window not found' }; exit 0 }
    Out-Json @{ ok = $true; target = $found.ToInt64().ToString(); process = [YtrWindows]::ProcName($found); minimized = [YtrWindows]::IsIconic($found); maximized = [YtrWindows]::IsZoomed($found) }
  }
  'list' {
    $items = @()
    foreach ($h in [YtrWindows]::All()) {
      if (-not (Test-Candidate $h)) { continue }
      $items += @{ hwnd = $h.ToInt64().ToString(); process = [YtrWindows]::ProcName($h); class = [YtrWindows]::Cls($h); minimized = [YtrWindows]::IsIconic($h); title = [YtrWindows]::Title($h) }
    }
    Out-Json @{ ok = $true; foreground = [YtrWindows]::GetForegroundWindow().ToInt64().ToString(); windows = $items }
  }
  'minimize' {
    if ($targetHwnd -eq [IntPtr]::Zero -or -not [YtrWindows]::IsWindow($targetHwnd)) { Out-Json @{ ok = $false; error = 'target window missing' }; exit 0 }
    $done = @()
    foreach ($h in [YtrWindows]::All()) {
      if ($h -eq $targetHwnd) { continue }
      if (-not (Test-Candidate $h)) { continue }
      if ([YtrWindows]::IsIconic($h)) { continue }
      if ([YtrWindows]::ShowWindow($h, $SW_MINIMIZE)) { $done += $h.ToInt64().ToString() }
    }
    if ($StateFile) {
      @{ target = $targetHwnd.ToInt64().ToString(); minimized = $done; at = (Get-Date).ToString('o') } | ConvertTo-Json -Compress | Set-Content -LiteralPath $StateFile -Encoding UTF8
    }
    Out-Json @{ ok = $true; target = $targetHwnd.ToInt64().ToString(); minimized = $done; count = $done.Count }
  }
  'restore' {
    $list = @()
    if ($StateFile -and (Test-Path -LiteralPath $StateFile)) {
      try { $saved = Get-Content -LiteralPath $StateFile -Raw | ConvertFrom-Json; $list = @($saved.minimized) } catch { $list = @() }
    }
    $restored = 0
    foreach ($s in $list) {
      if (-not $s -or "$s" -notmatch '^\d{1,20}$') { continue }
      $h = [IntPtr][int64]"$s"
      if (-not [YtrWindows]::IsWindow($h)) { continue }
      if (-not [YtrWindows]::IsIconic($h)) { continue }
      # SW_RESTORE brings back the size it had before it was minimized, without activating it.
      [void][YtrWindows]::ShowWindow($h, $SW_RESTORE)
      $restored++
    }
    if ($StateFile -and (Test-Path -LiteralPath $StateFile)) { Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue }
    Out-Json @{ ok = $true; restored = $restored }
  }
}
