# Window helpers for the background test. Only touches windows of the process id it is given.
param([Parameter(Mandatory)][ValidateSet('list', 'close', 'exit-menu', 'tray', 'end-session', 'press')][string]$Action, [Parameter(Mandatory)][int]$ProcessId, [string]$Name)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Win {
  public delegate bool Cb(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(Cb cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, Cb cb, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr r);
  public static List<string[]> For(uint pid, bool visibleOnly) {
    var r = new List<string[]>();
    EnumWindows((h, p) => { uint q; GetWindowThreadProcessId(h, out q); if (q == pid && (!visibleOnly || IsWindowVisible(h))) {
      var c = new StringBuilder(256); GetClassName(h, c, 256); var t = new StringBuilder(256); GetWindowText(h, t, 256);
      r.Add(new [] { h.ToInt64().ToString(), c.ToString(), t.ToString() }); } return true; }, IntPtr.Zero);
    return r;
  }
}
'@
function Browser-Windows { [Win]::For($ProcessId, $true) | Where-Object { $_[1] -eq 'Chrome_WidgetWin_1' -and $_[2] } }
# Waits for a menu with the item Exit and chooses it.
function Press-Exit {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]; $p = $null
  $exit = $null; $names = @()
  for ($i = 0; $i -lt 20 -and -not $exit; $i++) {
    Start-Sleep -Milliseconds 150
    foreach ($q in [Win]::For($ProcessId, $true)) {
      $items = $A::FromHandle([IntPtr][int64]$q[0]).FindAll($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)))
      $names = @($items | ForEach-Object { $_.Current.Name })
      $exit = $items | Where-Object { $_.Current.Name -match '^Exit' } | Select-Object -First 1
      if ($exit) { break }
    }
  }
  if (-not $exit) { throw "no Exit item among: $($names -join ', ')" }
  "found '$($exit.Current.Name)'"
  if ($exit.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke() } else { throw 'Exit cannot be pressed' }
  'pressed Exit'
}
switch ($Action) {
  'list' { Browser-Windows | ForEach-Object { "$($_[0])`t$($_[2])" } }
  # The same message Windows sends when the user clicks the X.
  'close' { Browser-Windows | ForEach-Object { [void][Win]::PostMessage([IntPtr][int64]$_[0], 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); "closed $($_[2])" } }
  # Menu > Exit, through the accessibility interface, so that it needs neither focus nor the mouse.
  'exit-menu' {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]
    $w = Browser-Windows | Select-Object -First 1
    if (-not $w) { throw 'no browser window' }
    $root = $A::FromHandle([IntPtr][int64]$w[0])
    $buttons = $root.FindAll($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)))
    $menu = $buttons | Where-Object { $_.Current.ClassName -match 'AppMenuButton' } | Select-Object -First 1
    if (-not $menu) { throw "no menu button among: $(($buttons | ForEach-Object { $_.Current.ClassName + '/' + $_.Current.Name }) -join ', ')" }
    $p = $null
    if ($menu.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { $p.Expand() }
    elseif ($menu.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke() } else { throw 'menu button cannot be pressed' }
    Press-Exit
  }
  # A button with this name, in the page or in a dialog of Chrome.
  'press' {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $A = [System.Windows.Automation.AutomationElement]; $T = [System.Windows.Automation.TreeScope]
    $button = $null
    for ($i = 0; $i -lt 40 -and -not $button; $i++) {
      foreach ($q in [Win]::For($ProcessId, $true)) {
        $button = $A::FromHandle([IntPtr][int64]$q[0]).FindFirst($T::Descendants, (New-Object System.Windows.Automation.AndCondition(
          (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)),
          (New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, $Name)))))
        if ($button) { break }
      }
      if (-not $button) { Start-Sleep -Milliseconds 250 }
    }
    if (-not $button) { throw "no button '$Name'" }
    $button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
    "pressed $Name"
  }
  # Chrome's hidden window for its icon next to the clock.
  'tray' { [Win]::For($ProcessId, $false) | Where-Object { $_[1] -match 'StatusTray' } | ForEach-Object { "$($_[0])`t$($_[1])" } }
  # What Windows sends to every program when the user signs out or shuts down.
  'end-session' {
    foreach ($q in [Win]::For($ProcessId, $false)) {
      $r = [IntPtr]::Zero
      [void][Win]::SendMessageTimeout([IntPtr][int64]$q[0], 0x0011, [IntPtr]::Zero, [IntPtr]::Zero, 2, 2000, [ref]$r)
    }
    foreach ($q in [Win]::For($ProcessId, $false)) { [void][Win]::PostMessage([IntPtr][int64]$q[0], 0x0016, [IntPtr]1, [IntPtr]::Zero) }
    'sent'
  }
}
