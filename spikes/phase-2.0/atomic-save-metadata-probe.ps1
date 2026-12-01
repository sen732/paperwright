# Phase 2 spike (Windows PowerShell 5.1 or PowerShell 7). Written and reviewed on Linux; it has NOT been run on Windows by the assistant.
#
# Question: when a save replaces an original file, which metadata does the replacement keep or lose?
#   method "node-rename" : Node fs.renameSync(temp, original)             (what the app can do with no native code)
#   method ".NET Replace": [System.IO.File]::Replace(temp, original, bak)  (ReplaceFile, with a backup of the original)
# Measured per method: content, creation time, last-write time, attributes, ACL entries + owner + SDDL,
# alternate data streams (including the Zone.Identifier "Mark of the Web" stream and its text).
# The result is OBSERVED BEHAVIOUR on this machine and volume, not a guarantee. Whether the security marker should be kept
# is a product policy decision, so this script reports it and judges nothing.
#
# Safety: needs no administrator rights. Creates ONE new folder inside -Dir and only the files named below inside it.
# It changes the permissions (ACL) of its own test files only (never of -Dir, never anything system-wide), touches no
# registry, execution policy or security setting. Cleanup deletes only the files it created, one by one, then removes the
# folder ONLY if it is empty (no -Recurse). Anything unexpected is left in place and reported.
# Exit codes: 0 = experiment ran to completion (differences are results, not errors); 1 = error or refusal; 2 = Node missing.
#
# Usage:  .\atomic-save-metadata-probe.ps1 -Dir "$env:USERPROFILE\pw-probe-sandbox"
param([Parameter(Mandatory = $true)][string]$Dir)
$ErrorActionPreference = 'Stop'
$created = New-Object System.Collections.ArrayList
$root = $null
$exit = 0

function Fail([string]$msg) { [Console]::Error.WriteLine("ERROR: $msg"); $script:exit = 1 }

try {
  if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { throw "-Dir '$Dir' does not exist or is not a folder. Create a disposable folder first." }
  $resolved = (Resolve-Path -LiteralPath $Dir).ProviderPath
  if ([System.IO.Path]::GetPathRoot($resolved) -eq $resolved) { throw "Refusing to use a drive root ($resolved). Use a dedicated disposable folder." }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'node was not found on PATH.'; $exit = 2; throw 'node missing' }

  $id = [guid]::NewGuid().ToString('N').Substring(0, 12)
  $root = Join-Path $resolved "pw-meta-probe-$id"
  if (Test-Path -LiteralPath $root) { throw "Test folder $root already exists; refusing to reuse it." }
  New-Item -ItemType Directory -Path $root | Out-Null
  $marker = Join-Path $root '.pw-owned'
  [System.IO.File]::WriteAllText($marker, $id); [void]$created.Add($marker)

  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $adsSupported = $true

  function New-File([string]$name, [string]$text) {
    $p = Join-Path $root $name
    [System.IO.File]::WriteAllText($p, $text, $utf8); [void]$created.Add($p)
    return $p
  }

  function Snapshot([string]$p) {
    $i = Get-Item -LiteralPath $p -Force
    $acl = Get-Acl -LiteralPath $p
    $rules = @($acl.Access | ForEach-Object { "$($_.IdentityReference)|$($_.FileSystemRights)|$($_.AccessControlType)|inherited=$($_.IsInherited)" } | Sort-Object) -join '; '
    $streams = @()
    try { $streams = @(Get-Item -LiteralPath $p -Stream * | ForEach-Object { $_.Stream }) } catch { $streams = @('(streams unreadable)') }
    $zone = ''
    if ($streams -contains 'Zone.Identifier') { try { $zone = (Get-Content -LiteralPath $p -Stream Zone.Identifier -Raw) -replace "\s+", ' ' } catch { $zone = '(unreadable)' } }
    [pscustomobject]@{
      Content = [System.IO.File]::ReadAllText($p); CreatedUtc = $i.CreationTimeUtc.ToString('o'); LastWriteUtc = $i.LastWriteTimeUtc.ToString('o')
      Attributes = $i.Attributes.ToString(); Owner = $acl.Owner; AclEntries = $rules; Sddl = $acl.Sddl
      Streams = ($streams -join ','); ZoneText = $zone
    }
  }

  function New-Original([string]$name) {
    $p = New-File $name 'ORIGINAL'
    (Get-Item -LiteralPath $p).CreationTimeUtc = [datetime]::SpecifyKind([datetime]'2020-01-02T03:04:05', 'Utc')
    (Get-Item -LiteralPath $p).LastWriteTimeUtc = [datetime]::SpecifyKind([datetime]'2020-01-03T04:05:06', 'Utc')
    # an extra explicit permission entry on THIS test file only (Everyone, read). SID used so it works on any Windows language.
    & icacls.exe $p /grant '*S-1-1-0:(R)' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed on the test file (exit $LASTEXITCODE)" }
    try { Set-Content -LiteralPath $p -Stream Zone.Identifier -Value "[ZoneTransfer]`r`nZoneId=3" } catch { $script:adsSupported = $false }
    return $p
  }

  $props = 'Content', 'CreatedUtc', 'LastWriteUtc', 'Attributes', 'Owner', 'AclEntries', 'Sddl', 'Streams', 'ZoneText'
  $summary = @()
  function Show-Diff([string]$label, $before, $after) {
    foreach ($k in $props) {
      $same = ([string]$before.$k -eq [string]$after.$k)
      $line = '{0,-13} {1,-12} {2}' -f $label, $k, $(if ($same) { 'KEPT' } else { 'CHANGED' })
      Write-Output $line
      if (-not $same) { Write-Output ("{0,-13} {1,-12}   before: {2}" -f '', '', $before.$k); Write-Output ("{0,-13} {1,-12}   after : {2}" -f '', '', $after.$k) }
      $script:summary += [pscustomobject]@{ Method = $label; Property = $k; Result = $(if ($same) { 'KEPT' } else { 'CHANGED' }) }
    }
  }

  Write-Output "Test folder: $root"
  Write-Output "Alternate data streams supported on this volume: checked while creating the first test file."

  # Method A: Node rename over the original
  $a = New-Original 'a.pdf'; $before = Snapshot $a
  $tmpA = New-File 'a.pdf.pw-tmp' 'NEW'
  & node -e "require('fs').renameSync(process.argv[1], process.argv[2])" $tmpA $a
  if ($LASTEXITCODE -ne 0) { throw "node rename failed (exit $LASTEXITCODE)" }
  [void]$created.Remove($tmpA)   # the temp file no longer exists: it became a.pdf
  Show-Diff 'node-rename' $before (Snapshot $a)

  # Method B: ReplaceFile with a backup of the original
  $b = New-Original 'b.pdf'; $beforeB = Snapshot $b
  $tmpB = New-File 'b.pdf.pw-tmp' 'NEW'
  $bak = Join-Path $root 'b.pdf.bak'; [void]$created.Add($bak)
  [System.IO.File]::Replace($tmpB, $b, $bak)
  [void]$created.Remove($tmpB)
  Show-Diff '.NET Replace' $beforeB (Snapshot $b)
  Write-Output ''
  Write-Output 'Backup file made by .NET Replace, compared with the original as it was before replacement:'
  Show-Diff 'bak-vs-orig' $beforeB (Snapshot $bak)

  Write-Output ''
  Write-Output "ADS supported here: $adsSupported  (if False, the Zone.Identifier rows are not meaningful on this volume)"
  Write-Output 'Reading the result: KEPT/CHANGED describes what happened on THIS machine and volume. LastWrite is EXPECTED to change after a save'
  Write-Output '(the content changed). Whether to keep or drop CreatedUtc, the ACL and the Zone.Identifier marker is a product/security policy still to be decided; no guarantee is implied.'
}
catch {
  if ($exit -eq 0) { Fail $_.Exception.Message } else { [Console]::Error.WriteLine($_.Exception.Message) }
}
finally {
  # Conservative cleanup: delete only files this script created, individually; remove the folder only if it is then empty.
  if ($root -and (Test-Path -LiteralPath $root)) {
    foreach ($f in @($created)) { if (Test-Path -LiteralPath $f) { try { Remove-Item -LiteralPath $f -Force } catch { [Console]::Error.WriteLine("Could not delete $f : $($_.Exception.Message)") } } }
    $left = @(Get-ChildItem -LiteralPath $root -Force -ErrorAction SilentlyContinue)
    if ($left.Count -eq 0) { try { Remove-Item -LiteralPath $root -Force } catch { [Console]::Error.WriteLine("Could not remove empty folder $root") } }
    else { [Console]::Error.WriteLine("Left in place (not created by this script or could not be deleted): $root  ->  " + (($left | ForEach-Object { $_.Name }) -join ', ')); if ($exit -eq 0) { $exit = 1 } }
  }
}
exit $exit
