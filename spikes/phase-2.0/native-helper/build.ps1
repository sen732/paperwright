# Phase 2 spike: builds the native helper with the portable w64devkit toolchain, twice, and records size, imports and hashes.
# Windows PowerShell 5.1 or 7. NOT yet run by the author. Needs no administrator rights, installs nothing, changes no PATH or registry:
# the toolchain folder is prefixed onto $env:Path for THIS PowerShell process only.
# STATUS: Windows compilation of this script and of the C source is still UNVERIFIED until the owner runs it.
# Writes ONLY inside a new timestamped folder under -OutRoot. Deletes nothing.
# Usage: .\build.ps1                      (defaults: tool dir C:\pw-experiment\tools\w64devkit, out root C:\pw-experiment\work\build)
param(
  [string]$ToolDir = 'C:\pw-experiment\tools\w64devkit',
  [string]$OutRoot = 'C:\pw-experiment\work\build'
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$gcc = Join-Path $ToolDir 'bin\gcc.exe'
$objdump = Join-Path $ToolDir 'bin\objdump.exe'
foreach ($f in $gcc, $objdump) { if (-not (Test-Path -LiteralPath $f)) { [Console]::Error.WriteLine("ERROR: $f not found"); exit 1 } }
function Invoke-Native([string]$exePath, [string[]]$argList) {
  # Calls a native program with an explicit argument array. Stderr is passed through; a native warning must not become a PowerShell
  # terminating error, so ErrorActionPreference is relaxed ONLY for the call and restored in finally (also when the call throws).
  # The native exit code is checked HERE: any non-zero code stops the whole script with exit 1, so a compiler failure is never success.
  $saved = $ErrorActionPreference
  $code = -1
  try {
    $ErrorActionPreference = 'Continue'
    & $exePath @argList
    $code = $LASTEXITCODE
  } finally { $ErrorActionPreference = $saved }
  if ($code -ne 0) {
    [Console]::Error.WriteLine("ERROR: native command failed with exit code $code : $exePath")
    exit 1
  }
}
$env:Path = (Join-Path $ToolDir 'bin') + ';' + $env:Path     # this process only

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $OutRoot $stamp
New-Item -ItemType Directory -Path $out | Out-Null
$report = [ordered]@{ started = (Get-Date).ToString('o') }

$report.gcc_version = (& $gcc --version | Select-Object -First 1)
$report.target = (& $gcc -dumpmachine)

$src = Join-Path $here 'src'
$cflags = @('-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', "-ffile-prefix-map=$here=.")

# 1) portable unit tests built with the same compiler and run here (pure logic only)
$ht = Join-Path $out 'host_tests.exe'
$hostArgs = @(
  '-std=gnu11', '-O1', '-Wall', '-Wextra', '-Werror',
  (Join-Path $here 'tests\host_tests.c'), (Join-Path $src 'pw_protocol.c'), (Join-Path $src 'pw_path.c'),
  '-o', $ht
)
Invoke-Native $gcc $hostArgs
if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('ERROR: host tests failed to compile'); exit 1 }
$report.host_tests = (& $ht) -join ' '
if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("ERROR: host tests failed: $($report.host_tests)"); exit 1 }

# 2) the helper, built twice into separate folders with identical flags
$hashes = @()
foreach ($n in 1, 2) {
  $d = Join-Path $out "build$n"; New-Item -ItemType Directory -Path $d | Out-Null
  $exe = Join-Path $d 'pw-replace.exe'
  # Every argument is a quoted string element: in PowerShell argument mode an UNQUOTED -Wl,--x is parsed with the comma
  # as the array operator, which was the exact cause of the first Windows failure ("Missing argument in parameter list").
  $gccArgs = @($cflags) + @(
    (Join-Path $src 'pw_replace_win.c'), (Join-Path $src 'pw_protocol.c'), (Join-Path $src 'pw_path.c'),
    '-o', $exe,
    '-static', '-s',
    '-Wl,--no-insert-timestamp', '-Wl,--build-id=none',
    '-ladvapi32'
  )
  Invoke-Native $gcc $gccArgs
  if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("ERROR: build $n failed"); exit 1 }
  $hashes += (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash
}
$report.build1_sha256 = $hashes[0]; $report.build2_sha256 = $hashes[1]
$report.reproducible_same_dir_two_builds = ($hashes[0] -eq $hashes[1])
$exe1 = Join-Path $out 'build1\pw-replace.exe'
$report.size_bytes = (Get-Item -LiteralPath $exe1).Length
$report.imported_dlls = @(& $objdump -p $exe1 | Select-String 'DLL Name:' | ForEach-Object { ($_ -replace '.*DLL Name:\s*', '').Trim() } | Sort-Object -Unique)
$forbidden = 'ws2_32', 'wsock32', 'wininet', 'winhttp', 'urlmon', 'iphlpapi', 'dnsapi', 'mswsock'
$report.network_dlls_imported = @($report.imported_dlls | Where-Object { $l = $_.ToLower(); $forbidden | Where-Object { $l -like "$_*" } })
$report.finished = (Get-Date).ToString('o')
$json = $report | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText((Join-Path $out 'build-report.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
$json
"Helper: $exe1"
"Report: $(Join-Path $out 'build-report.json')"
if (-not $report.reproducible_same_dir_two_builds) { [Console]::Error.WriteLine('WARNING: two builds differ; do not claim reproducible builds'); exit 3 }
if ($report.network_dlls_imported.Count -gt 0) { [Console]::Error.WriteLine('WARNING: network libraries imported'); exit 4 }
exit 0
