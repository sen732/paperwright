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
  [int]$StressIterations = 200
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
  # outcome: PASS | FAIL | SKIP | INFO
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
} catch { Add-Result 'S07' 'long path' 'SKIP' ("setup or run problem: " + $_.Exception.Message) }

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

# ---------------- S09 path rejection table: each must be rejected and leave a canary untouched ----------------
try {
  $fx = New-Fixture (New-Case 's09') 'canary'
  $dir = $fx.Dir
  $cases = [ordered]@{
    'relative'         = 'canary.pdf'
    'forward-slash'    = ($dir -replace '\\', '/') + '/canary.pdf'
    'dotdot'           = $dir + '\..\canary.pdf'
    'dot-segment'      = $dir + '\.\canary.pdf'
    'unc'              = '\\server\share\canary.pdf'
    'extended-prefix'  = '\\?\' + $fx.Target
    'device-prefix'    = '\\.\' + $fx.Target
    'trailing-dot'     = $dir + '\canary.pdf.'
    'trailing-space'   = $dir + '\canary.pdf '
    'ads-colon'        = $fx.Target + ':stream'
    'wildcard-star'    = $dir + '\can*ry.pdf'
    'wildcard-q'       = $dir + '\can?ry.pdf'
    'reserved-CON'     = $dir + '\CON.pdf'
    'reserved-nul'     = $dir + '\nul.pdf'
    'reserved-COM1'    = $dir + '\com1.pdf'
    'segment-256'      = $dir + '\' + ('a' * 252) + '.pdf'
    'empty-segment'    = $dir + '\\canary.pdf'
    'drive-root'       = 'C:\'
    'not-pdf'          = $dir + '\canary.txt'
    'pipe-char'        = $dir + '\ca|nary.pdf'
    'drive-only'       = 'C:canary.pdf'
  }
  foreach ($k in $cases.Keys) {
    $res = Invoke-Helper (New-Req $cases[$k] $fx.Temp '')
    $c = Parse-Claim $res.Out
    $probs = @()
    if ($res.TimedOut) { $probs += 'timeout' }
    if ($c.state -ne 'rejected' -or $res.Exit -ne 50) { $probs += "expected rejected/50, got $($c.state)/$($res.Exit)" }
    if ((Sha $fx.Target) -ne $fx.OldHash -or (Sha $fx.Temp) -ne $fx.NewHash) { $probs += 'canary files changed' }
    if ($probs.Count -eq 0) { Add-Result "S09-$k" "reject target '$k'" 'PASS' "reason=$($c.reason)" } else { Add-Result "S09-$k" "reject target '$k'" 'FAIL' ($probs -join '; ') }
  }
  # replacement/backup policy violations
  $other = New-Case 's09-other'; [System.IO.Directory]::CreateDirectory((Ext $other)) | Out-Null
  $pol = [ordered]@{
    'replacement-not-tmp-pattern' = @($fx.Target, ($dir + '\canary.pdf.new'), '')
    'replacement-wrong-hex-case'  = @($fx.Target, ($dir + '\canary.pdf.pw-ABCDEF0123456789.tmp'), '')
    'replacement-other-directory' = @($fx.Target, ($other + '\canary.pdf.pw-0123456789abcdef.tmp'), '')
    'backup-same-as-target'       = @($fx.Target, $fx.Temp, $fx.Target)
    'backup-same-as-replacement'  = @($fx.Target, $fx.Temp, $fx.Temp)
    'backup-other-directory'      = @($fx.Target, $fx.Temp, ($other + '\canary.pdf.bak'))
    'backup-bad-extension'        = @($fx.Target, $fx.Temp, ($dir + '\canary.exe'))
    'target-equals-replacement'   = @($fx.Target, $fx.Target, '')
  }
  foreach ($k in $pol.Keys) {
    $v = $pol[$k]; $res = Invoke-Helper (New-Req $v[0] $v[1] $v[2]); $c = Parse-Claim $res.Out
    $probs = @(); if ($c.state -ne 'rejected' -or $res.Exit -ne 50) { $probs += "expected rejected/50, got $($c.state)/$($res.Exit)" }
    if ((Sha $fx.Target) -ne $fx.OldHash -or (Sha $fx.Temp) -ne $fx.NewHash) { $probs += 'canary files changed' }
    if ($probs.Count -eq 0) { Add-Result "S09-$k" "policy '$k'" 'PASS' "reason=$($c.reason)" } else { Add-Result "S09-$k" "policy '$k'" 'FAIL' ($probs -join '; ') }
  }
} catch { Add-Result 'S09' 'path table' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S10 links and reparse points ----------------
function Reject-Case([string]$id, [string]$name, $fx, $target, $temp, [string]$reasonLike) {
  $res = Invoke-Helper (New-Req $target $temp $fx.Backup); $c = Parse-Claim $res.Out
  $probs = @()
  if ($c.state -ne 'rejected') { $probs += "expected rejected, got $($c.state) ($($res.Out.Trim()))" }
  if ($reasonLike -and ($c.reason -notlike $reasonLike)) { $probs += "reason '$($c.reason)' not like '$reasonLike' (informational)" }
  if ((Sha $fx.Temp) -ne $fx.NewHash) { $probs += 'replacement changed' }
  if ($probs.Count -eq 0) { Add-Result $id $name 'PASS' "reason=$($c.reason)" } else { Add-Result $id $name 'FAIL' ($probs -join '; ') }
}
try {   # hard link: target has link count 2
  $fx = New-Fixture (New-Case 's10a') 'doc'
  $lnk = Join-Path $fx.Dir 'other-name-for-same-data.pdf'
  New-Item -ItemType HardLink -Path $lnk -Target $fx.Target | Out-Null
  Reject-Case 'S10a' 'hard-linked target refused' $fx $fx.Target $fx.Temp 'hardlinked'
  if ((Sha $fx.Target) -ne $fx.OldHash -or (Sha $lnk) -ne $fx.OldHash) { Add-Result 'S10a-data' 'hard-link data untouched' 'FAIL' 'content changed' }
} catch { Add-Result 'S10a' 'hardlink' 'SKIP' ("setup: " + $_.Exception.Message) }
try {   # junction as an ancestor directory
  $fx = New-Fixture (New-Case 's10b-real') 'doc'
  $jn = New-Case 's10b-junction'
  New-Item -ItemType Junction -Path $jn -Target $fx.Dir | Out-Null
  Reject-Case 'S10b' 'target reached through a junction refused' $fx (Join-Path $jn 'doc.pdf') (Join-Path $jn (Split-Path -Leaf $fx.Temp)) $null
} catch { Add-Result 'S10b' 'junction' 'SKIP' ("setup: " + $_.Exception.Message) }
try {   # file symbolic link (may need privilege or developer mode)
  $fx = New-Fixture (New-Case 's10c') 'doc'
  $sl = Join-Path $fx.Dir 'symlink.pdf'
  New-Item -ItemType SymbolicLink -Path $sl -Target $fx.Target | Out-Null
  Reject-Case 'S10c' 'symbolic-link target refused' $fx $sl $fx.Temp 'reparse*'
} catch { Add-Result 'S10c' 'symlink' 'SKIP' ("no privilege or unsupported: " + $_.Exception.Message) }
try {   # replacement is a directory / target missing
  $fx = New-Fixture (New-Case 's10d') 'doc'
  Reject-Case 'S10d' 'missing target refused' $fx (Join-Path $fx.Dir 'does-not-exist.pdf') $fx.Temp $null
} catch { Add-Result 'S10d' 'missing target' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S11 malformed and oversized protocol input ----------------
try {
  $fx = New-Fixture (New-Case 's11') 'canary'
  $good = New-Req $fx.Target $fx.Temp ''
  $mal = [ordered]@{}
  $mal['empty-input'] = [byte[]]@()
  $mal['one-byte'] = [byte[]]@(0x50)
  $mal['bad-magic'] = (New-RawRequest 'XXXX' 1 1 @($fx.Target, $fx.Temp, ''))
  $mal['version-2'] = (New-RawRequest 'PWRQ' 2 1 @($fx.Target, $fx.Temp, ''))
  $mal['op-9'] = (New-RawRequest 'PWRQ' 1 9 @($fx.Target, $fx.Temp, ''))
  $mal['newline-text'] = $Utf8.GetBytes($fx.Target + "`n" + $fx.Temp + "`n`n")
  $mal['truncated-field'] = $good[0..($good.Length - 6)]
  $mal['trailing-bytes'] = ($good + [byte[]]@(1, 2, 3))
  $mal['field-len-100001'] = (New-RawRequest 'PWRQ' 1 1 @($fx.Target, $fx.Temp, (New-Object byte[] 100001)))
  $hdr = New-RawRequest 'PWRQ' 1 1 @(); $huge = $hdr + [BitConverter]::GetBytes([uint32]4294967295)
  $mal['field-len-0xFFFFFFFF'] = $huge
  $mal['empty-target'] = (New-RawRequest 'PWRQ' 1 1 @('', $fx.Temp, ''))
  $mal['overlong-utf8'] = (New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0xC0, 0x80), $fx.Temp, ''))
  $mal['lone-surrogate'] = (New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0xED, 0xA0, 0x80, 0x2E, 0x70, 0x64, 0x66), $fx.Temp, ''))
  $mal['nul-in-path'] = (New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0x61, 0x00, 0x62, 0x2E, 0x70, 0x64, 0x66), $fx.Temp, ''))
  $mal['control-char'] = (New-RawRequest 'PWRQ' 1 1 @([byte[]]@(0x43, 0x3A, 0x5C, 0x61, 0x07, 0x62, 0x2E, 0x70, 0x64, 0x66), $fx.Temp, ''))
  $mal['oversized-400000-bytes'] = (New-Object byte[] 400000)
  $mal['random-garbage-5000'] = (Rand-Bytes 'GARBAGE' 5000)
  foreach ($k in $mal.Keys) {
    $res = Invoke-Helper ([byte[]]$mal[$k] ) 20000 $true
    $c = Parse-Claim $res.Out; $probs = @()
    if ($res.TimedOut) { $probs += 'helper hung' }
    if ($c.state -ne 'rejected' -or $res.Exit -ne 50) { $probs += "expected rejected/50, got $($c.state)/$($res.Exit) out='$($res.Out.Trim())'" }
    if ((Sha $fx.Target) -ne $fx.OldHash -or (Sha $fx.Temp) -ne $fx.NewHash) { $probs += 'canary files changed' }
    if ($probs.Count -eq 0) { Add-Result "S11-$k" "malformed input '$k'" 'PASS' "reason=$($c.reason)" } else { Add-Result "S11-$k" "malformed input '$k'" 'FAIL' ($probs -join '; ') }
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
  if ($bad -eq 0) { Add-Result 'S13' 'helper killed at random moments (40 runs)' 'PASS' "all shapes consistent: $sd" } else { Add-Result 'S13' 'helper killed at random moments (40 runs)' 'FAIL' "$bad inconsistent disk shapes: $sd" }
} catch { Add-Result 'S13' 'kill' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

# ---------------- S14 recovery classifier self-test (tests the HARNESS logic and the documented recovery rules only) ----------------
try {
  $fx = New-Fixture (New-Case 's14') 'doc'
  [System.IO.File]::Move((Ext $fx.Target), (Ext $fx.Backup))          # simulate "original at backup, new at temp, target absent"
  $cls = Get-FsClass $fx
  if ($cls -eq 'at-backup-shape') { Add-Result 'S14' 'recovery shape detection (simulated interrupted replace)' 'PASS' 'shape recognized; documented recovery = move backup back to target, keep temp' } else { Add-Result 'S14' 'recovery shape detection' 'FAIL' "shape=$cls" }
} catch { Add-Result 'S14' 'recovery' 'FAIL' ("HARNESS ERROR: " + $_.Exception.Message) }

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
} else { Add-Result 'S15' 'race stress' 'SKIP' 'run with -Stress to enable' }

# ---------------- summary ----------------
$counts = @{ PASS = 0; FAIL = 0; SKIP = 0; INFO = 0 }
foreach ($r in $Results) { $counts[$r.outcome]++ }
$summary = [ordered]@{ run = $Run; helper = $Helper; helper_size = (Get-Item -LiteralPath $Helper).Length; helper_sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $Helper).Hash
  os = [System.Environment]::OSVersion.VersionString; ps = $PSVersionTable.PSVersion.ToString(); counts = $counts; results = $Results }
[System.IO.File]::WriteAllText((Join-Path $Run 'results.json'), ($summary | ConvertTo-Json -Depth 5), $Utf8)
Write-Host ''
Write-Host ("PASS={0} FAIL={1} SKIP={2} INFO={3}" -f $counts.PASS, $counts.FAIL, $counts.SKIP, $counts.INFO)
Write-Host "Results: $(Join-Path $Run 'results.json')"
Write-Host 'Run folder left in place (nothing deleted). Remove it yourself when finished.'
if ($counts.FAIL -gt 0) { exit 1 } else { exit 0 }
