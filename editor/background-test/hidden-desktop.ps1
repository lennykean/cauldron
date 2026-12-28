# Runs a program on a Windows desktop of its own, so that its windows do not get in the user's way.
#   powershell -ExecutionPolicy Bypass -File hidden-desktop.ps1 node background-test\run.mjs --quit tray
# Chrome behaves the same there, except that its icon next to the clock is not shown.
param([Parameter(Mandatory, ValueFromRemainingArguments)][string[]]$Command)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Desk {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct SI { public int cb; public string r, desktop, title; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, i, o, e; }
  [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr p, t; public int pid, tid; }
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern IntPtr CreateDesktop(string n, IntPtr d, IntPtr m, int f, uint a, IntPtr s);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr d);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string a, StringBuilder c, IntPtr pa, IntPtr ta, bool i, uint f, IntPtr e, string d, ref SI s, out PI p);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint c);
  public static uint Run(string command, string folder) {
    var name = "background-test-" + System.Diagnostics.Process.GetCurrentProcess().Id;
    var d = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x01FF, IntPtr.Zero);
    if (d == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    var s = new SI(); s.cb = Marshal.SizeOf(typeof(SI)); s.desktop = "WinSta0\\" + name; PI p;
    if (!CreateProcess(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, folder, ref s, out p)) throw new System.ComponentModel.Win32Exception();
    WaitForSingleObject(p.p, 0xFFFFFFFF); uint code; GetExitCodeProcess(p.p, out code); CloseDesktop(d); return code;
  }
}
'@
$log = [IO.Path]::GetTempFileName()
$code = [Desk]::Run("cmd.exe /d /c `"$($Command -join ' ') > `"$log`" 2>&1`"", (Get-Location).Path)
Get-Content $log
Remove-Item $log
exit $code
