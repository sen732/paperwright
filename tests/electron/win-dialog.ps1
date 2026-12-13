# Answers a native Windows dialog through Windows UI Automation (System.Windows.Automation, part of Windows; nothing installed).
# Used by the real-Electron Windows tests for message boxes that Playwright cannot reach.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File win-dialog.ps1 -ProcessId <pid> -Title <window title> [-Button <name>]
#
# Waits for a top-level window of that process tree with that title, prints JSON with the texts and buttons it shows, and if
# -Button is given presses the button whose name starts with it. Exit code 0 when found (and pressed), 2 when not found in time.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Title,
  [string]$Button = '',
  [int]$TimeoutMs = 20000
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$Tree = [System.Windows.Automation.TreeScope]

# The Electron main process and its children (the dialog belongs to the main process, but accept any of them).
$ids = @($ProcessId)
$kids = Get-CimInstance Win32_Process -Filter "ParentProcessId=$ProcessId" -ErrorAction SilentlyContinue
foreach ($k in $kids) { $ids += [int]$k.ProcessId }

$deadline = (Get-Date).AddMilliseconds($TimeoutMs)
$dialog = $null
while ((Get-Date) -lt $deadline -and -not $dialog) {
  # A message box owned by the application window appears in the automation tree as a child of that window; an unowned one
  # appears at the top level. Look in both places.
  $named = New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, $Title)
  foreach ($w in $A::RootElement.FindAll($Tree::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
    if (-not ($ids -contains $w.Current.ProcessId)) { continue }
    if ($w.Current.Name -eq $Title -and $w.Current.ControlType.ProgrammaticName -eq 'ControlType.Window' -and $w.Current.ClassName -eq '#32770') { $dialog = $w; break }
    $owned = $w.FindFirst($Tree::Children, $named)
    if ($owned) { $dialog = $owned; break }
  }
  if (-not $dialog) { Start-Sleep -Milliseconds 200 }
}
if (-not $dialog) {
  Write-Output (@{ found = $false } | ConvertTo-Json -Compress)
  exit 2
}

$all = $dialog.FindAll($Tree::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
$texts = @()
$buttons = @()
foreach ($e in $all) {
  $type = $e.Current.ControlType.ProgrammaticName
  # Task dialogs (Electron uses them for message boxes) show their buttons as panes of class CCPushButton / CCCommandLink.
  $isButton = $type -eq 'ControlType.Button' -or @('CCPushButton', 'CCCommandLink', 'Button') -contains $e.Current.ClassName
  if ($isButton) { $buttons += $e } elseif ($e.Current.Name) { $texts += $e.Current.Name }
}
# Names read now: once a button is pressed the dialog and its elements are gone.
$buttonNames = @($buttons | ForEach-Object { $_.Current.Name })
$pressed = $null
if ($Button) {
  $target = $buttons | Where-Object { $_.Current.Name.StartsWith($Button) } | Select-Object -First 1
  if (-not $target) {
    Write-Output (@{ found = $true; texts = $texts; buttons = $buttonNames; pressed = $null } | ConvertTo-Json -Compress)
    exit 3
  }
  $pressed = $target.Current.Name
  $invoke = $null
  if ($target.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
    $invoke.Invoke()
  } else {
    # No Invoke pattern: tell the dialog its button was clicked, exactly as the button does on a mouse click (WM_COMMAND with the
    # button's control id and BN_CLICKED). BM_CLICK is not used: Windows ignores it while the dialog is not the active window.
    $hwnd = [IntPtr]$target.Current.NativeWindowHandle
    if ($hwnd -eq [IntPtr]::Zero) { throw "the button $($target.Current.Name) has no window handle" }
    Add-Type -Namespace PwTest -Name User32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern System.IntPtr SendMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll")] public static extern int GetDlgCtrlID(System.IntPtr h);
[DllImport("user32.dll")] public static extern System.IntPtr GetParent(System.IntPtr h);
'@
    $id = [PwTest.User32]::GetDlgCtrlID($hwnd)
    $parent = [PwTest.User32]::GetParent($hwnd)
    [void][PwTest.User32]::SendMessage($parent, 0x0111, [IntPtr]($id -band 0xFFFF), $hwnd)
  }
}
Write-Output (@{ found = $true; texts = $texts; buttons = $buttonNames; pressed = $pressed } | ConvertTo-Json -Compress)
exit 0
