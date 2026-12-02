# Phase 2 spike: INDEPENDENT scenario harness for pw-replace.exe (ReplaceFileW helper).
# Windows PowerShell 5.1 or 7. ASCII-only source. NOT yet run by the author (no Windows/PowerShell available when written):
# expect first-run harness defects; a failure must be triaged as HELPER finding vs HARNESS defect before any conclusion.
#
# Independence: the harness never trusts the helper's claim. After every run it re-reads the disk (SHA-256 of target, replacement,
# backup, plus creation time, SDDL and Zone.Identifier where relevant) and checks that the claimed state matches what is on disk.
# Safety: every file lives in a fresh disposable run folder under -Root. The harness never deletes anything and never recurses.
# It runs the helper only through System.Diagnostics.Process with UseShellExecute=false (no shell, no arguments).
# Privilege: needs no administrator rights. Symbolic-link cases are skipped if the account may not create them.
param(
  [Parameter(Mandatory = $true)][string]$Helper,
  [string]$Root = 'C:\pw-experiment\work\scenarios',
  [switch]$Stress,
  [int]$StressIterations = 200,
  [switch]$FailOnSkip      # treat any SKIPPED (not tested) scenario as a failure exit code (3)
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Helper)) { [Console]::Error.WriteLine("ERROR: helper not found: $Helper"); exit 2 }
$Helper = (Resolve-Path -LiteralPath $Helper).Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$Run = Join-Path $Root "run-$stamp"
New-Item -ItemType Directory -Path $Run | Out-Null
[System.IO.File]::WriteAllText((Join-Path $Run '.pw-owned-by-run-scenarios'), "disposable; created by run-scenarios.ps1`r`n")
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$Results = New-Object System.Collections.ArrayList
$script:counter = 0
$script:rng = New-Object System.Random 12345

function Ext([string]$p) { if ($p.StartsWith('\\?\')) { return $p } else { return '\\?\' + $p } }
function Hex16 { $script:counter++; return ('{0:x16}' -f [long]($script:counter * 7919 + 0x1000)) }
function Add-Result([string]$id, [string]$name, [string]$outcome, [string]$detail) {
  # outcome: PASS | FAIL | SKIPPED (= NOT TESTED, never a pass) | INFO
  [void]$Results.Add([ordered]@{ id = $id; name = $name; outcome = $outcome; detail = $detail })
  Write-Host ("{0,-5} {1,-5} {2} -- {3}" -f $outcome, $id, $name, $detail)
}
function Sha([string]$p) {
  $b = [System.IO.File]::ReadAllBytes((Ext $p))
  $h = [System.Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($h.ComputeHash($b))).Replace('-', '') } finally { $h.Dispose() }
}
function Exists([string]$p) { return [System.IO.File]::Exists((Ext $p)) }
function Rand-Bytes([string]$tag, [int]$n) {
  $b = New-Object byte[] $n; $script:rng.NextBytes($b)
  $t = $Utf8.GetBytes("%PDF-1.7 $tag ")
  [Array]::Copy($t, $b, [Math]::Min($t.Length, $n)); return $b
}
function New-Fixture([string]$dir, [string]$leaf, [switch]$NoBackup) {
  # old target, new replacement (same directory, helper naming rule), optional backup path (must not exist)
  [System.IO.Directory]::CreateDirectory((Ext $dir)) | Out-Null
  $t = Join-Path $dir ($leaf + '.pdf')
  $r = Join-Path $dir ($leaf + '.pdf.pw-' + (Hex16) + '.tmp')
  $b = $null; if (-not $NoBackup) { $b = Join-Path $dir ($leaf + '.pdf.bak') }
  [System.IO.File]::WriteAllBytes((Ext $t), (Rand-Bytes "OLD-$leaf" 3000))
  [System.IO.File]::WriteAllBytes((Ext $r), (Rand-Bytes "NEW-$leaf" 4100))
  return [pscustomobject]@{ Dir = $dir; Target = $t; Temp = $r; Backup = $b; OldHash = (Sha $t); NewHash = (Sha $r) }
}

function New-RawRequest([string]$magic, [int]$ver, [int]$op, [object[]]$fields) {
  $ms = New-Object System.IO.MemoryStream
  $m = [System.Text.Encoding]::ASCII.GetBytes($magic); $ms.Write($m, 0, $m.Length)
  $ms.Write([BitConverter]::GetBytes([uint16]$ver), 0, 2)
  $ms.Write([BitConverter]::GetBytes([uint16]$op), 0, 2)
  foreach ($f in $fields) {
    $fb = $null
    if ($f -is [byte[]]) { $fb = $f } else { $fb = $Utf8.GetBytes([string]$f) }
    $ms.Write([BitConverter]::GetBytes([uint32]$fb.Length), 0, 4)
    if ($fb.Length -gt 0) { $ms.Write($fb, 0, $fb.Length) }
  }
  return ,$ms.ToArray()
}
function New-Req([string]$t, [string]$r, [string]$b) {
  if ($null -eq $b) { $b = '' }
  return ,(New-RawRequest 'PWRQ' 1 1 @($t, $r, $b))
}
function Invoke-Helper([byte[]]$bytes, [int]$timeoutMs = 20000, [bool]$closeStdin = $true) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Helper; $psi.Arguments = ''
  $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync()
  $werr = ''
  try { if ($bytes.Length -gt 0) { $p.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length); $p.StandardInput.BaseStream.Flush() } } catch { $werr = $_.Exception.Message }
  if ($closeStdin) { try { $p.StandardInput.Close() } catch { } }
  $timed = $false
  if (-not $p.WaitForExit($timeoutMs)) { $timed = $true; try { $p.Kill() } catch { }; [void]$p.WaitForExit(5000) }
  $out = ''; try { $out = $o.Result } catch { }
  $err = ''; try { $err = $e.Result } catch { }
  return [pscustomobject]@{ Exit = $(if ($timed) { -1 } else { $p.ExitCode }); Out = $out; Err = $err; TimedOut = $timed; WriteError = $werr }
}
function Parse-Claim([string]$out) {
  $h = @{}; $line = ($out -split "`r?`n")[0]
  if ($line -notmatch '^PW1 ') { $h.state = 'UNPARSEABLE'; return $h }
  foreach ($tok in ($line.Substring(4) -split ' ')) { $i = $tok.IndexOf('='); if ($i -gt 0) { $h[$tok.Substring(0, $i)] = $tok.Substring($i + 1) } }
  return $h
}
$ExitFor = @{ 'replaced' = 0; 'replaced-metadata-partial' = 10; 'not-replaced-original-intact' = 20; 'original-at-backup-new-at-temp' = 30; 'unknown-reread-required' = 40; 'rejected' = 50 }

function Get-FsClass($fx) {
  # what is REALLY on disk, from the harness's own reads
  $t = $null; if (Exists $fx.Target) { $t = Sha $fx.Target }
  $r = $null; if (Exists $fx.Temp) { $r = Sha $fx.Temp }
  $b = $null; $bx = $false; if ($fx.Backup -and (Exists $fx.Backup)) { $b = Sha $fx.Backup; $bx = $true }
  $cls = 'other'
  if ($t -eq $fx.NewHash -and $null -eq $r -and ((-not $fx.Backup) -or ($b -eq $fx.OldHash))) { $cls = 'replaced-shape' }
  elseif ($t -eq $fx.OldHash -and $r -eq $fx.NewHash -and -not $bx) { $cls = 'untouched' }
  elseif ($null -eq $t -and $b -eq $fx.OldHash -and $r -eq $fx.NewHash) { $cls = 'at-backup-shape' }
  return $cls
}
$ClassFor = @{ 'replaced' = 'replaced-shape'; 'replaced-metadata-partial' = 'replaced-shape'; 'not-replaced-original-intact' = 'untouched'; 'rejected' = 'untouched'; 'original-at-backup-new-at-temp' = 'at-backup-shape' }
function Check-Claim($fx, $res, [string[]]$allowedStates) {
  # returns array of problems (empty = consistent). Independent of how the helper words things.
  $p = @()
  if ($res.TimedOut) { return @('helper timed out') }
  $c = Parse-Claim $res.Out; $s = [string]$c.state
  if (-not $ExitFor.ContainsKey($s)) { return @("unparseable or unknown claim: '$($res.Out.Trim())'") }
  if ($res.Exit -ne $ExitFor[$s]) { $p += "exit code $($res.Exit) does not match state $s" }
  if ($allowedStates -and ($allowedStates -notcontains $s)) { $p += "state '$s' not in allowed set [$($allowedStates -join ',')]" }
  $cls = Get-FsClass $fx
  if ($s -eq 'unknown-reread-required') { if ($cls -eq 'other') { $p += 'unknown claim and disk matches no consistent shape (possible data loss)' } }
  elseif ($cls -ne $ClassFor[$s]) { $p += "claim '$s' but disk shape is '$cls'" }
  if ($res.Out -match '[A-Za-z]:\\') { $p += 'response echoes a path' }
  return $p
}
function Finish-Case($id, $name, $fx, $res, [string[]]$allowed, [string[]]$extra) {
  $probs = @(); if ($extra) { $probs += $extra }
  $probs += @(Check-Claim $fx $res $allowed)
  $c = Parse-Claim $res.Out
  $d = "exit=$($res.Exit) state=$($c.state) win32=$($c.win32) stage=$($c.stage) reason=$($c.reason)"
  if ($probs.Count -eq 0) { Add-Result $id $name 'PASS' $d } else { Add-Result $id $name 'FAIL' ($d + ' :: ' + ($probs -join '; ')) }
}
function New-Case([string]$sub) { return (Join-Path $Run $sub) }

# ---------------- provenance: recorded into results.json so a result can be tied to exact source, machine and volume ----------------
function Invoke-Capture([string]$exeName, [string]$argLine) {
  # Runs a program without a shell and returns trimmed stdout, or $null if unavailable or failing. Read-only uses only.
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $exeName; $psi.Arguments = $argLine; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $o = $p.StandardOutput.ReadToEndAsync(); [void]$p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(15000)) { try { $p.Kill() } catch { }; return $null }
    if ($p.ExitCode -ne 0) { return $null }
    return $o.Result.Trim()
  } catch { return $null }
}
function Get-Provenance {
  $e = [ordered]@{}
  $self = $MyInvocation.MyCommand.Path
  if (-not $self) { $self = $PSCommandPath }
  $e.harness_script_sha256 = $null; if ($self) { try { $e.harness_script_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $self).Hash } catch { } }
  $top = Invoke-Capture 'git' ('-C "' + $PSScriptRoot + '" rev-parse --show-toplevel')
  $e.git_toplevel = $top
  $e.git_commit = Invoke-Capture 'git' ('-C "' + $PSScriptRoot + '" rev-parse HEAD')
  $dirty = Invoke-Capture 'git' ('-C "' + $PSScriptRoot + '" status --porcelain -- .')
  if ($null -eq $e.git_commit) { $e.git_note = 'git unavailable or not a repository; rely on harness_script_sha256' }
  else { $e.native_helper_tree_dirty = [bool]$dirty; if ($dirty) { $e.native_helper_dirty_files = @($dirty -split "`n" | ForEach-Object { $_.Trim() }) } }
  $e.is_elevated = $false
  try { $e.is_elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch { }
  $e.os = [System.Environment]::OSVersion.VersionString
  $e.is_64bit_os = [System.Environment]::Is64BitOperatingSystem
  $e.powershell = $PSVersionTable.PSVersion.ToString()
  $e.test_root = $Run
  $vol = [ordered]@{}
  try {
    $di = New-Object System.IO.DriveInfo([System.IO.Path]::GetPathRoot($Run))
    $vol.name = $di.Name; $vol.drive_format = $di.DriveFormat; $vol.drive_type = [string]$di.DriveType
    $vol.volume_label = $di.VolumeLabel; $vol.total_bytes = $di.TotalSize; $vol.free_bytes = $di.AvailableFreeSpace
  } catch { $vol.error = $_.Exception.Message }
  try {
    $letter = ([System.IO.Path]::GetPathRoot($Run)).Substring(0, 1)
    $gv = Get-Volume -DriveLetter $letter -ErrorAction Stop
    $vol.get_volume_filesystem = [string]$gv.FileSystem; $vol.get_volume_health = [string]$gv.HealthStatus
  } catch { $vol.get_volume = 'unavailable' }
  $e.volume = $vol
  $lp = 'unreadable'
  try { $lp = [string](Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\FileSystem' -Name 'LongPathsEnabled' -ErrorAction Stop).LongPathsEnabled } catch { $lp = 'value absent or unreadable' }
  $e.long_paths_enabled_registry = $lp
  return $e
}


# ---------------- S01 happy path with full metadata preservation ----------------
try {
  $fx = New-Fixture (New-Case 's01') 'doc'
  $created = [datetime]::SpecifyKind([datetime]'2001-02-03 04:05:06', 'Utc')
  [System.IO.File]::SetCreationTimeUtc((Ext $fx.Target), $created)
  $acl = Get-Acl -LiteralPath $fx.Target
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule('BUILTIN\Users', 'ReadAndExecute', 'Allow')
  $acl.AddAccessRule($rule); Set-Acl -LiteralPath $fx.Target -AclObject $acl
  $zone = "[ZoneTransfer]`r`nZoneId=3`r`n"
  Set-Content -LiteralPath $fx.Target -Stream 'Zone.Identifier' -Value $zone -NoNewline
  $before = [pscustomobject]@{ Sddl = (Get-Acl -LiteralPath $fx.Target).Sddl; Zone = (Get-Content -LiteralPath $fx.Target -Stream 'Zone.Identifier' -Raw) }
  $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
  $extra = @()
  $after = [pscustomobject]@{ Sddl = (Get-Acl -LiteralPath $fx.Target).Sddl; Zone = $null }
  try { $after.Zone = Get-Content -LiteralPath $fx.Target -Stream 'Zone.Identifier' -Raw -ErrorAction Stop } catch { }
  if ([System.IO.File]::GetCreationTimeUtc((Ext $fx.Target)) -ne $created) { $extra += 'creation time NOT preserved' }
  if ($after.Sddl -ne $before.Sddl) { $extra += 'SDDL changed (ACL not preserved)' }
  if ($after.Zone -ne $before.Zone) { $extra += 'Zone.Identifier not preserved' }
  Finish-Case 'S01' 'happy path + backup + creation time + explicit ACE + Zone.Identifier' $fx $res @('replaced') $extra
} catch { Add-Result 'S01' 'happy path' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S02 no backup requested ----------------
try {
  $fx = New-Fixture (New-Case 's02') 'doc' -NoBackup
  $res = Invoke-Helper (New-Req $fx.Target $fx.Temp '')
  Finish-Case 'S02' 'happy path without backup' $fx $res @('replaced') @()
} catch { Add-Result 'S02' 'no backup' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S03 backup already exists -> refuse, nothing changes ----------------
try {
  $fx = New-Fixture (New-Case 's03') 'doc'
  [System.IO.File]::WriteAllBytes((Ext $fx.Backup), (Rand-Bytes 'EARLIER-BACKUP' 500))
  $bh = Sha $fx.Backup
  $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
  $extra = @(); if ((Sha $fx.Backup) -ne $bh) { $extra += 'pre-existing backup was modified' }
  $probs = @($extra); $c = Parse-Claim $res.Out
  if ($c.state -ne 'rejected') { $probs += "expected rejected, got $($c.state)" }
  if ((Sha $fx.Target) -ne $fx.OldHash) { $probs += 'target changed' }
  if ((Sha $fx.Temp) -ne $fx.NewHash) { $probs += 'replacement changed' }
  if ($probs.Count -eq 0) { Add-Result 'S03' 'existing backup is never overwritten' 'PASS' "exit=$($res.Exit) reason=$($c.reason)" } else { Add-Result 'S03' 'existing backup is never overwritten' 'FAIL' ($probs -join '; ') }
} catch { Add-Result 'S03' 'backup exists' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S04 read-only target ----------------
try {
  $fx = New-Fixture (New-Case 's04') 'doc'
  [System.IO.File]::SetAttributes((Ext $fx.Target), [System.IO.FileAttributes]::ReadOnly)
  $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
  Finish-Case 'S04' 'read-only target (must not be silently replaced)' $fx $res @('not-replaced-original-intact', 'rejected') @()
  [System.IO.File]::SetAttributes((Ext $fx.Target), [System.IO.FileAttributes]::Normal)
} catch { Add-Result 'S04' 'read-only' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S05 locked files ----------------
function Lock-Case([string]$id, [string]$name, [string]$which, $share, [bool]$mustNotReplace) {
  $fs = $null
  try {
    $fx = New-Fixture (New-Case $id.ToLower()) 'doc'
    $path = $fx.Target; if ($which -eq 'temp') { $path = $fx.Temp }
    $fs = New-Object System.IO.FileStream((Ext $path), [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, $share)
    $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
    $fs.Dispose(); $fs = $null
    $extra = @()
    $c = Parse-Claim $res.Out
    if ($mustNotReplace -and ($c.state -like 'replaced*')) { $extra += 'replacement succeeded although the file was exclusively locked' }
    Finish-Case $id $name $fx $res $null $extra
  } catch { Add-Result $id $name 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
  finally { if ($fs) { $fs.Dispose() } }
}
Lock-Case 'S05a' 'target open with FileShare.None' 'target' ([System.IO.FileShare]::None) $true
Lock-Case 'S05b' 'target open with FileShare.Read' 'target' ([System.IO.FileShare]::Read) $true
Lock-Case 'S05c' 'target open with FileShare.ReadWrite|Delete (viewer-like)' 'target' ([System.IO.FileShare]'ReadWrite,Delete') $false
Lock-Case 'S05d' 'replacement open with FileShare.None' 'temp' ([System.IO.FileShare]::None) $true

# ---------------- S06 access denied by deny ACE ----------------
try {
  $fx = New-Fixture (New-Case 's06') 'doc'
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $acl = Get-Acl -LiteralPath $fx.Target
  $deny = New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'WriteData,AppendData,Delete', 'Deny')
  $acl.AddAccessRule($deny); Set-Acl -LiteralPath $fx.Target -AclObject $acl
  try {
    $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
    $c = Parse-Claim $res.Out
    $extra = @(); if ($c.state -like 'replaced*') { $extra += 'replacement succeeded despite explicit deny ACE (informational: owner may bypass via implicit rights)' }
    Finish-Case 'S06' 'target with explicit deny ACE for current user' $fx $res $null $extra
  } finally { $acl = Get-Acl -LiteralPath $fx.Target; [void]$acl.RemoveAccessRule($deny); Set-Acl -LiteralPath $fx.Target -AclObject $acl }
} catch { Add-Result 'S06' 'deny ACE' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S07 long path (>260) ----------------
try {
  $d = New-Case 's07'; $seg = ('L' * 60)
  for ($i = 0; $i -lt 5; $i++) { $d = Join-Path $d $seg }
  $fx = New-Fixture $d 'doc'
  if ($fx.Target.Length -le 260) { throw 'fixture path not long enough' }
  $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
  Finish-Case 'S07' ("long path ($($fx.Target.Length) chars)") $fx $res @('replaced') @()
} catch { Add-Result 'S07' 'long path' 'SKIPPED' ("NOT TESTED (setup or run problem): " + $_.Exception.Message) }

# ---------------- S08 Unicode names (code points only; source stays ASCII) ----------------
try {
  $names = @{
    'accent' = ('caf' + [char]0x00E9 + '-' + [char]0x00FC + 'ber')
    'cjk'    = ([string][char]0x6587 + [char]0x4EF6 + '-' + [char]0x65E5 + [char]0x672C + [char]0x8A9E)
    'emoji'  = ('smile-' + [char]::ConvertFromUtf32(0x1F600))
    'space'  = 'name with  spaces'
  }
  foreach ($k in $names.Keys) {
    try {
      $fx = New-Fixture (New-Case ('s08-' + $k)) $names[$k]
      $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
      Finish-Case "S08$k" "Unicode/space name ($k)" $fx $res @('replaced') @()
    } catch { Add-Result "S08$k" "Unicode name ($k)" 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
  }
} catch { Add-Result 'S08' 'unicode' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- rejection helper: asserts the exact reason token and field, not merely "not replaced" ----------------
function Expect-Reject([string]$id, [string]$name, [byte[]]$req, [string[]]$reasons, [string]$field, [hashtable]$guards, [string[]]$mustNotExist) {
  # PASS only if: state=rejected, exit 50, reason is one of $reasons, field matches, guarded files unchanged, forbidden files not created
  $res = Invoke-Helper $req; $c = Parse-Claim $res.Out; $probs = @()
  if ($res.TimedOut) { $probs += 'helper timed out' }
  if ($c.state -ne 'rejected' -or $res.Exit -ne 50) { $probs += "expected rejected/50, got $($c.state)/$($res.Exit) out='$($res.Out.Trim())'" }
  elseif ($reasons -notcontains [string]$c.reason) { $probs += "WRONG REASON '$($c.reason)' (expected: $($reasons -join ' | '))" }
  elseif ($field -and ([string]$c.field -ne $field)) { $probs += "WRONG FIELD '$($c.field)' (expected: $field)" }
  if ($guards) { foreach ($k in $guards.Keys) { if (-not (Exists $k)) { $probs += "guarded file missing: $(Split-Path -Leaf $k)" } elseif ((Sha $k) -ne $guards[$k]) { $probs += "guarded file changed: $(Split-Path -Leaf $k)" } } }
  if ($mustNotExist) { foreach ($k in $mustNotExist) { if (Exists $k) { $probs += "file must not exist but does: $(Split-Path -Leaf $k)" } } }
  if ($res.Out -match '[A-Za-z]:\\') { $probs += 'response echoes a path' }
  if ($probs.Count -eq 0) { Add-Result $id $name 'PASS' "rejected reason=$($c.reason) field=$($c.field) win32=$($c.win32)" } else { Add-Result $id $name 'FAIL' ($probs -join '; ') }
}

# ---------------- S09 path rejection table: each must be rejected for the EXPECTED reason and leave canaries untouched ----------------
try {
  $fx = New-Fixture (New-Case 's09') 'canary'
  $dir = $fx.Dir
  $guard = @{}; $guard[$fx.Target] = $fx.OldHash; $guard[$fx.Temp] = $fx.NewHash
  # name = @(target path, expected reason)
  $cases = [ordered]@{
    'relative'         = @('canary.pdf', 'not-drive-absolute')
    'forward-slash'    = @((($dir -replace '\\', '/') + '/canary.pdf'), 'not-drive-absolute')
    'dotdot'           = @(($dir + '\..\canary.pdf'), 'dot-segment')
    'dot-segment'      = @(($dir + '\.\canary.pdf'), 'dot-segment')
    'unc'              = @('\\server\share\canary.pdf', 'not-drive-absolute')
    'extended-prefix'  = @(('\\?\' + $fx.Target), 'not-drive-absolute')
    'device-prefix'    = @(('\\.\' + $fx.Target), 'not-drive-absolute')
    'trailing-dot'     = @(($dir + '\canary.pdf.'), 'trailing-dot-or-space')
    'trailing-space'   = @(($dir + '\canary.pdf '), 'trailing-dot-or-space')
    'ads-colon'        = @(($fx.Target + ':stream'), 'stream-syntax')
    'wildcard-star'    = @(($dir + '\can*ry.pdf'), 'illegal-char')
    'wildcard-q'       = @(($dir + '\can?ry.pdf'), 'illegal-char')
    'reserved-CON'     = @(($dir + '\CON.pdf'), 'reserved-name')
    'reserved-nul'     = @(($dir + '\nul.pdf'), 'reserved-name')
    'reserved-COM1'    = @(($dir + '\com1.pdf'), 'reserved-name')
    'segment-256'      = @(($dir + '\' + ('a' * 252) + '.pdf'), 'segment-too-long')
    'empty-segment'    = @(($dir + '\\canary.pdf'), 'empty-segment')
    'drive-root'       = @('C:\', 'is-root')
    'not-pdf'          = @(($dir + '\canary.txt'), 'not-pdf-target')
    'pipe-char'        = @(($dir + '\ca|nary.pdf'), 'illegal-char')
    'drive-only'       = @('C:canary.pdf', 'not-drive-absolute')
  }
  foreach ($k in $cases.Keys) {
    Expect-Reject "S09-$k" "reject target '$k'" (New-Req $cases[$k][0] $fx.Temp '') @($cases[$k][1]) 'target' $guard $null
  }
  $other = New-Case 's09-other'; [System.IO.Directory]::CreateDirectory((Ext $other)) | Out-Null
  # name = @(target, replacement, backup, expected reason, expected field)
  $pol = [ordered]@{
    'replacement-not-tmp-pattern' = @($fx.Target, ($dir + '\canary.pdf.new'), '', 'bad-replacement-name', 'replacement')
    'replacement-wrong-hex-case'  = @($fx.Target, ($dir + '\canary.pdf.pw-ABCDEF0123456789.tmp'), '', 'bad-replacement-name', 'replacement')
    'replacement-other-directory' = @($fx.Target, ($other + '\canary.pdf.pw-0123456789abcdef.tmp'), '', 'different-directory', 'replacement')
    'backup-same-as-target'       = @($fx.Target, $fx.Temp, $fx.Target, 'same-name', 'backup')
    'backup-same-as-replacement'  = @($fx.Target, $fx.Temp, $fx.Temp, 'same-name', 'backup')
    'backup-other-directory'      = @($fx.Target, $fx.Temp, ($other + '\canary.pdf.bak'), 'different-directory', 'backup')
    'backup-bad-extension'        = @($fx.Target, $fx.Temp, ($dir + '\canary.exe'), 'bad-backup-name', 'backup')
    'target-equals-replacement'   = @($fx.Target, $fx.Target, '', 'bad-replacement-name', 'replacement')
  }
  foreach ($k in $pol.Keys) {
    $v = $pol[$k]
    Expect-Reject "S09-$k" "policy '$k'" (New-Req $v[0] $v[1] $v[2]) @($v[3]) $v[4] $guard $null
  }
} catch { Add-Result 'S09' 'path table' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S10 links, reparse points and filesystem-level rejections (each asserts the exact reason) ----------------
try {   # target is hard-linked (link count 2)
  $fx = New-Fixture (New-Case 's10a') 'doc'
  $lnk = Join-Path $fx.Dir 'other-name-for-same-data.pdf'
  New-Item -ItemType HardLink -Path $lnk -Target $fx.Target | Out-Null
  $g = @{}; $g[$fx.Target] = $fx.OldHash; $g[$lnk] = $fx.OldHash; $g[$fx.Temp] = $fx.NewHash
  Expect-Reject 'S10a' 'hard-linked target refused' (New-Req $fx.Target $fx.Temp $fx.Backup) @('hardlinked') 'target' $g @($fx.Backup)
} catch { Add-Result 'S10a' 'hard-linked target' 'SKIPPED' ("NOT TESTED (setup failed): " + $_.Exception.Message) }
try {   # replacement is hard-linked
  $fx = New-Fixture (New-Case 's10a2') 'doc' -NoBackup
  $other = Join-Path $fx.Dir 'unrelated.bin'; [System.IO.File]::WriteAllBytes((Ext $other), (Rand-Bytes 'UNRELATED' 800))
  $tmp2 = Join-Path $fx.Dir ('doc.pdf.pw-' + (Hex16) + '.tmp')
  New-Item -ItemType HardLink -Path $tmp2 -Target $other | Out-Null
  $g = @{}; $g[$fx.Target] = $fx.OldHash; $g[$other] = (Sha $other); $g[$tmp2] = (Sha $tmp2)
  Expect-Reject 'S10a2' 'hard-linked replacement refused' (New-Req $fx.Target $tmp2 '') @('hardlinked') 'replacement' $g $null
} catch { Add-Result 'S10a2' 'hard-linked replacement' 'SKIPPED' ("NOT TESTED (setup failed): " + $_.Exception.Message) }
try {   # S10b: the PARENT directory is itself a junction; target, replacement AND backup all go through the junction (fixes the earlier harness defect)
  $fx = New-Fixture (New-Case 's10b-real') 'doc'
  $jn = New-Case 's10b-junction'
  New-Item -ItemType Junction -Path $jn -Target $fx.Dir | Out-Null
  $jt = Join-Path $jn 'doc.pdf'; $jr = Join-Path $jn (Split-Path -Leaf $fx.Temp); $jb = Join-Path $jn 'doc.pdf.bak'
  $g = @{}; $g[$fx.Target] = $fx.OldHash; $g[$fx.Temp] = $fx.NewHash
  Expect-Reject 'S10b' 'target, replacement and backup all via a junction parent: refused' (New-Req $jt $jr $jb) @('directory-is-reparse') 'target' $g @($fx.Backup)
} catch { Add-Result 'S10b' 'junction as parent directory' 'SKIPPED' ("NOT TESTED (setup failed): " + $_.Exception.Message) }
try {   # S10b2: a junction is an ANCESTOR of the (real) parent directory -> final path differs from the lexical path
  $realRoot = New-Case 's10b2-real'
  $fx = New-Fixture (Join-Path $realRoot 'sub') 'doc'
  $jn = New-Case 's10b2-junction'
  New-Item -ItemType Junction -Path $jn -Target $realRoot | Out-Null
  $jd = Join-Path $jn 'sub'
  $jt = Join-Path $jd 'doc.pdf'; $jr = Join-Path $jd (Split-Path -Leaf $fx.Temp); $jb = Join-Path $jd 'doc.pdf.bak'
  $g = @{}; $g[$fx.Target] = $fx.OldHash; $g[$fx.Temp] = $fx.NewHash
  Expect-Reject 'S10b2' 'junction as ANCESTOR of the directory: refused (final path differs)' (New-Req $jt $jr $jb) @('path-resolves-elsewhere') 'target' $g @($fx.Backup)
} catch { Add-Result 'S10b2' 'junction as ancestor' 'SKIPPED' ("NOT TESTED (setup failed): " + $_.Exception.Message) }
try {   # S10c: file symbolic link; needs a privilege this harness does not request. Outcome is SKIPPED (not tested) unless creation works.
  $fx = New-Fixture (New-Case 's10c') 'doc'
  $sl = Join-Path $fx.Dir 'symlink.pdf'
  $made = $false
  try { New-Item -ItemType SymbolicLink -Path $sl -Target $fx.Target | Out-Null; $made = $true } catch { }
  if (-not $made) { Add-Result 'S10c' 'symbolic-link target refused' 'SKIPPED' 'NOT TESTED: this account cannot create symbolic links (privilege). The helper branch reason=reparse-point for a file has NO Windows evidence.' }
  else {
    $g = @{}; $g[$fx.Target] = $fx.OldHash; $g[$fx.Temp] = $fx.NewHash
    Expect-Reject 'S10c' 'symbolic-link target refused' (New-Req $sl $fx.Temp $fx.Backup) @('reparse-point') 'target' $g @($fx.Backup)
  }
} catch { Add-Result 'S10c' 'symlink' 'SKIPPED' ("NOT TESTED (setup failed): " + $_.Exception.Message) }
try {   # S10d: target does not exist
  $fx = New-Fixture (New-Case 's10d') 'doc'
  $g = @{}; $g[$fx.Temp] = $fx.NewHash
  Expect-Reject 'S10d' 'missing target refused' (New-Req (Join-Path $fx.Dir 'does-not-exist.pdf') $fx.Temp $fx.Backup) @('target-open-failed') 'target' $g @($fx.Backup)
} catch { Add-Result 'S10d' 'missing target' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S16 further filesystem-level rejections ----------------
try {   # target path is a DIRECTORY named like a pdf. Accepted reasons: the helper opens without backup-semantics, so Windows may refuse the open first.
  $fx = New-Fixture (New-Case 's16a') 'doc' -NoBackup
  $dp = Join-Path $fx.Dir 'isdir.pdf'; [System.IO.Directory]::CreateDirectory((Ext $dp)) | Out-Null
  $g = @{}; $g[$fx.Temp] = $fx.NewHash
  Expect-Reject 'S16a' 'target is a directory' (New-Req $dp $fx.Temp '') @('not-regular-file', 'target-open-failed') 'target' $g $null
} catch { Add-Result 'S16a' 'target is directory' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
try {   # replacement does not exist
  $fx = New-Fixture (New-Case 's16b') 'doc' -NoBackup
  $missing = Join-Path $fx.Dir ('doc.pdf.pw-' + (Hex16) + '.tmp')
  $g = @{}; $g[$fx.Target] = $fx.OldHash
  Expect-Reject 'S16b' 'replacement missing' (New-Req $fx.Target $missing '') @('replacement-open-failed') 'replacement' $g $null
} catch { Add-Result 'S16b' 'replacement missing' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
try {   # replacement path is a directory
  $fx = New-Fixture (New-Case 's16c') 'doc' -NoBackup
  $dtmp = Join-Path $fx.Dir ('doc.pdf.pw-' + (Hex16) + '.tmp'); [System.IO.Directory]::CreateDirectory((Ext $dtmp)) | Out-Null
  $g = @{}; $g[$fx.Target] = $fx.OldHash
  Expect-Reject 'S16c' 'replacement is a directory' (New-Req $fx.Target $dtmp '') @('not-regular-file', 'replacement-open-failed') 'replacement' $g $null
} catch { Add-Result 'S16c' 'replacement is directory' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
try {   # backup path already exists as a DIRECTORY
  $fx = New-Fixture (New-Case 's16d') 'doc'
  [System.IO.Directory]::CreateDirectory((Ext $fx.Backup)) | Out-Null
  $g = @{}; $g[$fx.Target] = $fx.OldHash; $g[$fx.Temp] = $fx.NewHash
  Expect-Reject 'S16d' 'backup path exists as a directory' (New-Req $fx.Target $fx.Temp $fx.Backup) @('backup-exists') 'backup' $g $null
} catch { Add-Result 'S16d' 'backup is directory' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
try {   # parent directory does not exist
  $nodir = New-Case 's16e-never-created'
  $fx = New-Fixture (New-Case 's16e') 'doc' -NoBackup
  $probe = Join-Path $nodir 'x.pdf'; $probeT = Join-Path $nodir ('x.pdf.pw-' + (Hex16) + '.tmp')
  $g = @{}; $g[$fx.Target] = $fx.OldHash
  Expect-Reject 'S16e' 'parent directory missing' (New-Req $probe $probeT '') @('directory-open-failed') 'target' $g $null
  if ([System.IO.Directory]::Exists((Ext $nodir))) { Add-Result 'S16e2' 'helper must not create directories' 'FAIL' 'directory was created' } else { Add-Result 'S16e2' 'helper must not create directories' 'PASS' 'directory still absent' }
} catch { Add-Result 'S16e' 'parent missing' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
# Branches that cannot be reached from this harness; recorded so nobody reads their absence as a pass.
Add-Result 'S16f' 'reason=same-file branch' 'SKIPPED' 'NOT TESTABLE: a second name for the same file needs a hard link, which is refused earlier (hardlinked); the branch is defensive and has no Windows evidence.'
Add-Result 'S16g' 'reason=volume-mismatch branch' 'SKIPPED' 'NOT TESTABLE: all three paths must share one directory, so one volume; the branch is defensive and has no Windows evidence.'

# ---------------- S11 malformed and oversized protocol input (exact reason asserted; field is always "request") ----------------
try {
  $fx = New-Fixture (New-Case 's11') 'canary'
  $guard = @{}; $guard[$fx.Target] = $fx.OldHash; $guard[$fx.Temp] = $fx.NewHash
  $good = New-Req $fx.Target $fx.Temp ''
  $mal = [ordered]@{}   # name = @(bytes, expected reason)
  $mal['empty-input'] = @([byte[]]@(), 'too-short')
  $mal['one-byte'] = @([byte[]]@(0x50), 'too-short')
  $mal['bad-magic'] = @((New-RawRequest 'XXXX' 1 1 @($fx.Target, $fx.Temp, '')), 'bad-magic')
  $mal['version-2'] = @((New-RawRequest 'PWRQ' 2 1 @($fx.Target, $fx.Temp, '')), 'bad-version')
  $mal['op-9'] = @((New-RawRequest 'PWRQ' 1 9 @($fx.Target, $fx.Temp, '')), 'bad-op')
  $mal['newline-text'] = @($Utf8.GetBytes($fx.Target + "`n" + $fx.Temp + "`n`n"), 'bad-magic')
  $mal['truncated-field'] = @($good[0..($good.Length - 6)], 'truncated-field')
  $mal['trailing-bytes'] = @(($good + [byte[]]@(1, 2, 3)), 'trailing-bytes')
  $mal['field-len-100001'] = @((New-RawRequest 'PWRQ' 1 1 @($fx.Target, $fx.Temp, (New-Object byte[] 100001))), 'field-too-large')
  $hdr = New-RawRequest 'PWRQ' 1 1 @()
  $mal['field-len-0xFFFFFFFF'] = @(($hdr + [BitConverter]::GetBytes([uint32]4294967295)), 'field-too-large')
  $mal['empty-target'] = @((New-RawRequest 'PWRQ' 1 1 @('', $fx.Temp, '')), 'empty-field')
  $mal['overlong-utf8'] = @((New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0xC0, 0x80), $fx.Temp, '')), 'bad-utf8')
  $mal['lone-surrogate'] = @((New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0xED, 0xA0, 0x80, 0x2E, 0x70, 0x64, 0x66), $fx.Temp, '')), 'bad-utf8')
  $mal['nul-in-path'] = @((New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0x61, 0x00, 0x62, 0x2E, 0x70, 0x64, 0x66), $fx.Temp, '')), 'bad-utf8')
  $mal['control-char'] = @((New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0x61, 0x07, 0x62, 0x2E, 0x70, 0x64, 0x66), $fx.Temp, '')), 'bad-utf8')
  $mal['oversized-400000-bytes'] = @((New-Object byte[] 400000), 'oversized')
  $mal['random-garbage-5000'] = @((Rand-Bytes 'GARBAGE' 5000), 'bad-magic')
  foreach ($k in $mal.Keys) {
    Expect-Reject "S11-$k" "malformed input '$k'" ([byte[]]$mal[$k][0]) @($mal[$k][1]) 'request' $guard $null
  }
} catch { Add-Result 'S11' 'malformed' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S12 helper blocked on stdin that never closes (caller must enforce timeouts) ----------------
try {
  $fx = New-Fixture (New-Case 's12') 'doc'
  $partial = (New-Req $fx.Target $fx.Temp $fx.Backup); $partial = $partial[0..9]
  $res = Invoke-Helper $partial 3000 $false
  $probs = @(); if ((Sha $fx.Target) -ne $fx.OldHash -or (Sha $fx.Temp) -ne $fx.NewHash -or (Exists $fx.Backup)) { $probs += 'files changed by a never-completed request' }
  if ($probs.Count -eq 0) { Add-Result 'S12' 'incomplete request with open stdin' 'INFO' ("timedOut=$($res.TimedOut) (true = helper waits for stdin; the Electron caller MUST impose its own timeout and kill); filesystem untouched") } else { Add-Result 'S12' 'incomplete request with open stdin' 'FAIL' ($probs -join '; ') }
} catch { Add-Result 'S12' 'stdin open' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S13 kill the helper during/after launch, many times; disk must always be in a consistent shape ----------------
try {
  $bad = 0; $shapes = @{}
  for ($i = 0; $i -lt 40; $i++) {
    $fx = New-Fixture (New-Case ("s13-$i")) 'doc'
    $psi = New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName = $Helper; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $rq = New-Req $fx.Target $fx.Temp $fx.Backup
    try { $p.StandardInput.BaseStream.Write($rq, 0, $rq.Length); $p.StandardInput.Close() } catch { }
    if ($i % 4 -ne 0) { Start-Sleep -Milliseconds ($i % 4) }
    try { $p.Kill() } catch { }
    [void]$p.WaitForExit(5000)
    $cls = Get-FsClass $fx; $shapes[$cls] = 1 + [int]$shapes[$cls]
    if ($cls -eq 'other') { $bad++ }
  }
  $sd = ($shapes.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' '
  if ($bad -eq 0) { Add-Result 'S13' 'helper killed at random moments (40 runs)' 'PASS' "all shapes consistent: $sd. NOTE: a millisecond-long process is rarely killed INSIDE ReplaceFileW; this does not demonstrate mid-replace safety" } else { Add-Result 'S13' 'helper killed at random moments (40 runs)' 'FAIL' "$bad inconsistent disk shapes: $sd" }
} catch { Add-Result 'S13' 'kill' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S14 recovery: a HARNESS REFERENCE implementation (not application code) performed on disposable fixtures ----------------
function Invoke-Recovery($fx) {
  # Conservative reference rules: act only on the one recognised interrupted shape; never overwrite; never delete; refuse everything else.
  $cls = Get-FsClass $fx
  if ($cls -eq 'replaced-shape') { return 'no-action-replaced' }
  if ($cls -eq 'untouched') { return 'no-action-untouched' }
  if ($cls -eq 'at-backup-shape') {
    if (Exists $fx.Target) { return 'refused' }
    [System.IO.File]::Move((Ext $fx.Backup), (Ext $fx.Target))     # File.Move fails if the destination exists: no overwrite possible
    return 'restored-backup-to-target'
  }
  return 'refused'
}
function Snap-Files($fx) {
  $h = [ordered]@{}
  foreach ($p in @($fx.Target, $fx.Temp, $fx.Backup)) { if ($p) { if (Exists $p) { $h[$p] = Sha $p } else { $h[$p] = '<absent>' } } }
  return $h
}
function Same-Snap($a, $b) { foreach ($k in $a.Keys) { if ($a[$k] -ne $b[$k]) { return $false } }; return $true }
try {   # S14a: interrupted shape (target absent, old at backup, new at temp) -> recovery restores the old file and keeps the new one
  $fx = New-Fixture (New-Case 's14a') 'doc'
  $created = [datetime]::SpecifyKind([datetime]'2002-03-04 05:06:07', 'Utc')
  [System.IO.File]::SetCreationTimeUtc((Ext $fx.Target), $created)
  $sddl0 = (Get-Acl -LiteralPath $fx.Target).Sddl
  [System.IO.File]::Move((Ext $fx.Target), (Ext $fx.Backup))
  $probs = @()
  if ((Get-FsClass $fx) -ne 'at-backup-shape') { $probs += 'simulated shape not recognised' }
  $act = Invoke-Recovery $fx
  if ($act -ne 'restored-backup-to-target') { $probs += "unexpected action $act" }
  if ((Get-FsClass $fx) -ne 'untouched') { $probs += 'disk not in original shape after recovery' }
  if ((Sha $fx.Target) -ne $fx.OldHash) { $probs += 'restored target content differs from the original' }
  if ((Sha $fx.Temp) -ne $fx.NewHash) { $probs += 'replacement not preserved' }
  if (Exists $fx.Backup) { $probs += 'backup path still exists (move should have consumed it)' }
  if ([System.IO.File]::GetCreationTimeUtc((Ext $fx.Target)) -ne $created) { $probs += 'creation time changed by recovery' }
  if ((Get-Acl -LiteralPath $fx.Target).Sddl -ne $sddl0) { $probs += 'SDDL changed by recovery' }
  if ($probs.Count -eq 0) { Add-Result 'S14a' 'recovery of interrupted shape on a disposable fixture' 'PASS' "action=$act; content, replacement, creation time and ACL independently verified" } else { Add-Result 'S14a' 'recovery of interrupted shape' 'FAIL' ($probs -join '; ') }
} catch { Add-Result 'S14a' 'recovery' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
try {   # S14b: after a REAL successful helper run, recovery must do nothing
  $fx = New-Fixture (New-Case 's14b') 'doc'
  $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup)
  $before = Snap-Files $fx; $act = Invoke-Recovery $fx; $after = Snap-Files $fx
  $c = Parse-Claim $res.Out; $probs = @()
  if ($c.state -ne 'replaced') { $probs += "precondition: helper state was '$($c.state)'" }
  if ($act -ne 'no-action-replaced') { $probs += "unexpected action $act" }
  if (-not (Same-Snap $before $after)) { $probs += 'recovery changed files after a completed replace' }
  if ($probs.Count -eq 0) { Add-Result 'S14b' 'recovery after a completed replace is a no-op' 'PASS' "action=$act" } else { Add-Result 'S14b' 'recovery no-op' 'FAIL' ($probs -join '; ') }
} catch { Add-Result 'S14b' 'recovery no-op' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
try {   # S14c: target, backup absent; only the temp remains -> ambiguous, must refuse and touch nothing
  $fx = New-Fixture (New-Case 's14c') 'doc'
  [System.IO.File]::Move((Ext $fx.Target), (Ext (Join-Path $fx.Dir 'moved-away-by-test.bin')))
  $before = Snap-Files $fx; $act = Invoke-Recovery $fx; $after = Snap-Files $fx; $probs = @()
  if ($act -ne 'refused') { $probs += "expected refused, got $act" }
  if (-not (Same-Snap $before $after)) { $probs += 'files changed by a refused recovery' }
  if ($probs.Count -eq 0) { Add-Result 'S14c' 'ambiguous shape (target and backup absent): recovery refuses' 'PASS' "action=$act; nothing touched" } else { Add-Result 'S14c' 'ambiguous refuse' 'FAIL' ($probs -join '; ') }
} catch { Add-Result 'S14c' 'ambiguous refuse' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
try {   # S14d: target holds unrelated content AND a backup exists -> ambiguous, must refuse and overwrite nothing
  $fx = New-Fixture (New-Case 's14d') 'doc'
  [System.IO.File]::WriteAllBytes((Ext $fx.Backup), (Rand-Bytes 'BACKUP-OLD-COPY' 900))
  $fx2 = [pscustomobject]@{ Dir = $fx.Dir; Target = $fx.Target; Temp = $fx.Temp; Backup = $fx.Backup; OldHash = (Sha $fx.Backup); NewHash = $fx.NewHash }
  [System.IO.File]::WriteAllBytes((Ext $fx.Target), (Rand-Bytes 'THIRD-CONTENT' 700))
  $before = Snap-Files $fx2; $act = Invoke-Recovery $fx2; $after = Snap-Files $fx2; $probs = @()
  if ($act -ne 'refused') { $probs += "expected refused, got $act" }
  if (-not (Same-Snap $before $after)) { $probs += 'files changed by a refused recovery' }
  if ($probs.Count -eq 0) { Add-Result 'S14d' 'ambiguous shape (target has unknown content, backup exists): recovery refuses' 'PASS' "action=$act; nothing overwritten" } else { Add-Result 'S14d' 'ambiguous refuse 2' 'FAIL' ($probs -join '; ') }
} catch { Add-Result 'S14d' 'ambiguous refuse 2' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S15 optional stress: race the replacement file while the helper runs ----------------
if ($Stress) {
  try {
    $tally = @{}; $badn = 0
    for ($i = 0; $i -lt $StressIterations; $i++) {
      $fx = New-Fixture (New-Case ("s15-$i")) 'doc'
      $alt = $fx.Temp + '.x'
      $stop = $false
      $rs = [runspacefactory]::CreateRunspace(); $rs.Open()
      $ps = [powershell]::Create(); $ps.Runspace = $rs
      [void]$ps.AddScript({ param($a, $b) for ($k = 0; $k -lt 400; $k++) { try { [System.IO.File]::Move($a, $b) } catch { }; try { [System.IO.File]::Move($b, $a) } catch { } } }).AddArgument((Ext $fx.Temp)).AddArgument((Ext $alt))
      $h = $ps.BeginInvoke()
      $res = Invoke-Helper (New-Req $fx.Target $fx.Temp $fx.Backup) 20000
      [void]$ps.EndInvoke($h); $ps.Dispose(); $rs.Dispose()
      if (Exists $alt) { if (-not (Exists $fx.Temp)) { [System.IO.File]::Move((Ext $alt), (Ext $fx.Temp)) } }
      $c = Parse-Claim $res.Out; $s = [string]$c.state; $tally[$s] = 1 + [int]$tally[$s]
      $t = $null; if (Exists $fx.Target) { $t = Sha $fx.Target }
      if ($res.TimedOut -or ($t -ne $fx.OldHash -and $t -ne $fx.NewHash)) { $badn++ }
    }
    $td = ($tally.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' '
    if ($badn -eq 0) { Add-Result 'S15' "replacement-file race x$StressIterations (target always old or new)" 'PASS' $td } else { Add-Result 'S15' 'replacement-file race' 'FAIL' "$badn runs left target missing/other/hung; $td" }
  } catch { Add-Result 'S15' 'stress' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }
} else { Add-Result 'S15' 'race stress' 'SKIPPED' 'NOT RUN: -Stress was not supplied' }

# ---------------- summary ----------------
$counts = [ordered]@{ PASS = 0; FAIL = 0; SKIPPED = 0; INFO = 0 }
foreach ($r in $Results) { $counts[$r.outcome]++ }
$notTested = @($Results | Where-Object { $_.outcome -eq 'SKIPPED' } | ForEach-Object { [ordered]@{ id = $_.id; name = $_.name; reason = $_.detail } })
$summary = [ordered]@{ run = $Run; helper = $Helper; helper_size = (Get-Item -LiteralPath $Helper).Length; helper_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $Helper).Hash
  provenance = (Get-Provenance); counts = $counts; not_tested = $notTested; results = $Results }
[System.IO.File]::WriteAllText((Join-Path $Run 'results.json'), ($summary | ConvertTo-Json -Depth 6), $Utf8)
Write-Host ''
Write-Host ("PASS={0} FAIL={1} SKIPPED(NOT TESTED)={2} INFO={3}" -f $counts.PASS, $counts.FAIL, $counts.SKIPPED, $counts.INFO)
if ($notTested.Count -gt 0) { Write-Host 'NOT TESTED (a skip is NOT a pass):'; foreach ($n in $notTested) { Write-Host ("  {0}: {1}" -f $n.id, $n.reason) } }
Write-Host "Results: $(Join-Path $Run 'results.json')"
Write-Host 'Run folder left in place (nothing deleted). Remove it yourself when finished.'
if ($counts.FAIL -gt 0) { exit 1 }
if ($FailOnSkip -and $counts.SKIPPED -gt 0) { exit 3 }
exit 0
