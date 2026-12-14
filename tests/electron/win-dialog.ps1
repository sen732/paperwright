# Answers a native Windows dialog through Windows UI Automation (System.Windows.Automation, part of Windows; nothing installed).
# Used by the real-Electron Windows tests for message boxes that Playwright cannot reach.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File win-dialog.ps1 -ProcessId <pid> -Title <window title> [-Button <name>]
#   powershell ... -File win-dialog.ps1 -ProcessId <pid> -Title <file dialog title> -FileName <full path>
#
# Waits for a top-level window of that process tree with that title, prints JSON with the texts and buttons it shows, and if
# -Button is given presses the button whose name starts with it. With -FileName (a Windows file dialog) it types the path into
# the dialog's file name box and presses its default button (Save / Open), found by their control ids, which do not change
# with the display language. Exit code 0 when found (and pressed), 2 when not found in time.
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Title,
  [string]$Button = '',
  [string]$FileName = '',
  [int]$TimeoutMs = 20000
)
$ErrorActionPreference = 'Stop'
# The JSON report may hold non-ASCII text (file names): write it as UTF-8, which the test decodes.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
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

# Win32 messages used below. Task-dialog buttons and the file dialog's name box and Save button are real child windows, but UI
# Automation does not expose all of them (on this Windows 10 the file dialog's lower pane is missing from the automation tree),
# so they are found by window class and control id and sent the same messages a click or a keystroke would cause.
Add-Type -Namespace PwTest -Name User32 -MemberDefinition @'
public delegate bool EnumProc(System.IntPtr h, System.IntPtr l);
[DllImport("user32.dll")] public static extern bool EnumChildWindows(System.IntPtr p, EnumProc f, System.IntPtr l);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern int GetDlgCtrlID(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
[DllImport("user32.dll")] public static extern System.IntPtr GetParent(System.IntPtr h);
[DllImport("user32.dll")] public static extern System.IntPtr SendMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessage(System.IntPtr h, uint m, System.IntPtr w, string l);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessage(System.IntPtr h, uint m, System.IntPtr w, System.Text.StringBuilder l);
[DllImport("user32.dll", EntryPoint = "SendMessageW")] public static extern System.IntPtr SendMessageW(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n);
'@
function Find-Child([IntPtr]$parent, [string]$class, [int]$id) {
  $found = New-Object System.Collections.ArrayList
  $cb = [PwTest.User32+EnumProc] { param($h, $l) [void]$found.Add($h); $true }
  [void][PwTest.User32]::EnumChildWindows($parent, $cb, [IntPtr]::Zero)
  foreach ($h in $found) {
    $cn = New-Object System.Text.StringBuilder 256
    [void][PwTest.User32]::GetClassName($h, $cn, 256)
    if ($cn.ToString() -eq $class -and [PwTest.User32]::GetDlgCtrlID($h) -eq $id -and [PwTest.User32]::IsWindowVisible($h)) { return $h }
  }
  return [IntPtr]::Zero
}

if ($FileName) {
  $dlg = [IntPtr]$dialog.Current.NativeWindowHandle
  # The dialog window exists before its controls do: wait for the file name box (Edit, id 1001) and the Save/Open button (id 1).
  $edit = [IntPtr]::Zero
  $ok = [IntPtr]::Zero
  while (($edit -eq [IntPtr]::Zero -or $ok -eq [IntPtr]::Zero) -and (Get-Date) -lt $deadline) {
    # The name box is an Edit with id 1001 in a Save dialog, 1148 (inside the "File name" combo box) in an Open dialog and
    # 1152 ("Folder:") in a folder dialog.
    foreach ($id in 1001, 1148, 1152) { if ($edit -eq [IntPtr]::Zero) { $edit = Find-Child $dlg 'Edit' $id } }
    $ok = Find-Child $dlg 'Button' 1
    if ($edit -eq [IntPtr]::Zero -or $ok -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 200 }
  }
  if ($edit -eq [IntPtr]::Zero -or $ok -eq [IntPtr]::Zero) {
    $seen = New-Object System.Collections.ArrayList
    $cb2 = [PwTest.User32+EnumProc] { param($h, $l) [void]$seen.Add($h); $true }
    [void][PwTest.User32]::EnumChildWindows($dlg, $cb2, [IntPtr]::Zero)
    $list = foreach ($h in $seen) { $cn = New-Object System.Text.StringBuilder 256; [void][PwTest.User32]::GetClassName($h, $cn, 256); "$($cn):$([PwTest.User32]::GetDlgCtrlID($h)):$([int][PwTest.User32]::IsWindowVisible($h))" }
    Write-Output (@{ found = $true; error = 'no file name box or default button'; texts = @($list) } | ConvertTo-Json -Compress); exit 3
  }
  # Typed, one character at a time (WM_CHAR), over the selected default name: the dialog takes the name from what is typed;
  # text set with WM_SETTEXT shows in the box but is ignored when Save is pressed.
  [void][PwTest.User32]::SendMessage($edit, 0x00B1, [IntPtr]0, [IntPtr](-1))      # EM_SETSEL: all
  # SendMessageW: the plain declaration binds to SendMessageA, which turns a character above 0x7F into the ANSI code page's.
  foreach ($ch in $FileName.ToCharArray()) { [void][PwTest.User32]::SendMessageW($edit, 0x0102, [IntPtr][int]$ch, [IntPtr]1) }
  $typed = New-Object System.Text.StringBuilder 1024
  [void][PwTest.User32]::SendMessage($edit, 0x000D, [IntPtr]1024, $typed)          # WM_GETTEXT
  if ($typed.ToString() -ne $FileName) { Write-Output (@{ found = $true; error = "the name box holds '$typed'" } | ConvertTo-Json -Compress); exit 3 }
  $okText = New-Object System.Text.StringBuilder 64
  [void][PwTest.User32]::GetWindowText($ok, $okText, 64)
  [void][PwTest.User32]::SendMessage($ok, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)  # BM_CLICK on Save
  Write-Output (@{ found = $true; fileName = $FileName; pressed = $okText.ToString().Replace('&', '') } | ConvertTo-Json -Compress)
  exit 0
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
    $id = [PwTest.User32]::GetDlgCtrlID($hwnd)
    $parent = [PwTest.User32]::GetParent($hwnd)
    [void][PwTest.User32]::SendMessage($parent, 0x0111, [IntPtr]($id -band 0xFFFF), $hwnd)
  }
}
Write-Output (@{ found = $true; texts = $texts; buttons = $buttonNames; pressed = $pressed } | ConvertTo-Json -Compress)
exit 0
