# Win32 window controller cho Chrome ẩn của Gemini Web (học theo mô hình win_dock.ps1 của ASA).
# Đọc lệnh từ stdin (TAB-separated), trả 1 dòng "OK ..." hoặc "ERR ...":
#   FIND <profileDir>               -> "OK <hwnd>"
#   SHOW <hwnd> <x> <y> <w> <h>     -> hiện cửa sổ, đưa lên trước (SetForegroundWindow)
#   HIDE <hwnd>                     -> ẩn hoàn toàn (SW_HIDE + đẩy ra -30000,-30000)
#   STATE <hwnd>                    -> "OK <visible:0|1> <L> <T> <W> <H>"
#   CLOSE <hwnd>                    -> gửi WM_CLOSE
#   QUIT
$ErrorActionPreference = "Stop"
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class AgyChromeWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern int GetClassName(IntPtr h, StringBuilder s, int n);

  public static IntPtr FindTopWindow(uint pid) {
    IntPtr best = IntPtr.Zero; long bestArea = 0;
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid) return true;
      StringBuilder sb = new StringBuilder(64); GetClassName(h, sb, 64);
      if (sb.ToString() != "Chrome_WidgetWin_1") return true;
      RECT r; GetWindowRect(h, out r);
      int w = r.R - r.L, hh = r.B - r.T;
      long a = (long)w * hh;
      if (w >= 200 && hh >= 200 && a > bestArea) { best = h; bestArea = a; }
      return true;
    }, IntPtr.Zero);
    return best;
  }
}
"@

function Reply([string]$text) { [Console]::Out.WriteLine($text); [Console]::Out.Flush() }
function Hwnd([string]$text) { return [IntPtr][int64]$text }

function Find-ChromeWindow([string]$profile) {
  $norm = $profile.Replace("/", "\").TrimEnd("\").ToLowerInvariant()
  for ($i = 0; $i -lt 120; $i++) {
    $procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='msedge.exe' OR Name='brave.exe' OR Name='chromium.exe' OR Name='vivaldi.exe' OR Name='opera.exe' OR Name='arc.exe'" -ErrorAction SilentlyContinue |
      Where-Object {
        $_.CommandLine -and
        $_.CommandLine.Replace("/", "\").ToLowerInvariant().Contains($norm) -and
        -not $_.CommandLine.Contains("--type=")
      }
    foreach ($p in $procs) {
      $h = [AgyChromeWin]::FindTopWindow([uint32]$p.ProcessId)
      if ($h -ne [IntPtr]::Zero) { return $h }
    }
    Start-Sleep -Milliseconds 100
  }
  throw "Không tìm thấy cửa sổ Chrome của profile này."
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  try {
    $f = $line.Split("`t")
    switch ($f[0]) {
      "FIND" {
        $h = Find-ChromeWindow $f[1]
        Reply ("OK " + [int64]$h)
      }
      "SHOW" {
        $h = Hwnd $f[1]
        if (-not [AgyChromeWin]::IsWindow($h)) { throw "HWND không còn tồn tại." }
        $x = [int]$f[2]; $y = [int]$f[3]; $w = [int]$f[4]; $hh = [int]$f[5]
        [AgyChromeWin]::ShowWindow($h, 9) | Out-Null
        [AgyChromeWin]::SetWindowPos($h, [IntPtr]::Zero, $x, $y, $w, $hh, 0x0040) | Out-Null
        [AgyChromeWin]::BringWindowToTop($h) | Out-Null
        [AgyChromeWin]::SetForegroundWindow($h) | Out-Null
        Reply "OK"
      }
      "HIDE" {
        $h = Hwnd $f[1]
        if (-not [AgyChromeWin]::IsWindow($h)) { Reply "OK"; break }
        [AgyChromeWin]::ShowWindow($h, 0) | Out-Null
        [AgyChromeWin]::SetWindowPos($h, [IntPtr]::Zero, -30000, -30000, 0, 0, 0x0015) | Out-Null
        Reply "OK"
      }
      "STATE" {
        $h = Hwnd $f[1]
        if (-not [AgyChromeWin]::IsWindow($h)) { throw "HWND không còn tồn tại." }
        $vis = if ([AgyChromeWin]::IsWindowVisible($h)) { 1 } else { 0 }
        $r = New-Object AgyChromeWin+RECT
        [AgyChromeWin]::GetWindowRect($h, [ref]$r) | Out-Null
        Reply ("OK " + $vis + " " + $r.L + " " + $r.T + " " + ($r.R - $r.L) + " " + ($r.B - $r.T))
      }
      "CLOSE" {
        $h = Hwnd $f[1]
        if ([AgyChromeWin]::IsWindow($h)) {
          [AgyChromeWin]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
        }
        Reply "OK"
      }
      "QUIT" { Reply "OK"; exit 0 }
      default { Reply ("ERR lệnh không hợp lệ: " + $f[0]) }
    }
  } catch {
    Reply ("ERR " + $_.Exception.Message)
  }
}
