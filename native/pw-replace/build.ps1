# Builds the production pw-replace.exe into <repo>\dist\native with the portable w64devkit toolchain.
# Windows PowerShell 5.1 or 7. Needs no administrator rights, installs nothing, changes no PATH or registry
# (the toolchain folder is prefixed onto $env:Path for THIS process only). Fully offline.
# Writes: dist\native\pw-replace.exe, dist\native\pw-replace.exe.sha256, dist\native\pw-replace.build.json
# Exit codes: 0 ok; 1 error (missing toolchain, compile or host-test failure); 3 two builds differ; 4 network DLL imported.
# STATUS: derived from the spike build script that the owner ran successfully (commit cd170af); the source files are byte-identical
# to spikes\phase-2.0\native-helper\src. This wrapper's output paths are new and not yet run on Windows.
param(
  [string]$ToolDir = 'C:\pw-experiment\tools\w64devkit',
  [string]$OutDir = ''
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent (Split-Path -Parent $here)
if ([string]::IsNullOrEmpty($OutDir)) { $OutDir = Join-Path $repo 'dist\native' }
$gcc = Join-Path $ToolDir 'bin\gcc.exe'
$objdump = Join-Path $ToolDir 'bin\objdump.exe'
foreach ($f in $gcc, $objdump) { if (-not (Test-Path -LiteralPath $f)) { [Console]::Error.WriteLine("ERROR: $f not found. Pass -ToolDir <w64devkit folder>."); exit 1 } }
function Invoke-Native([string]$exePath, [string[]]$argList) {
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
$env:Path = (Join-Path $ToolDir 'bin') + ';' + $env:Path

$work = Join-Path ([System.IO.Path]::GetTempPath()) ('pw-helper-build-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
$report = [ordered]@{ started = (Get-Date).ToString('o') }
$report.gcc_version = (& $gcc --version | Select-Object -First 1)
$report.target = (& $gcc -dumpmachine)

$src = Join-Path $here 'src'
$cflags = @('-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', "-ffile-prefix-map=$here=.")

# 1) portable logic tests (86 checks)
$ht = Join-Path $work 'host_tests.exe'
Invoke-Native $gcc @('-std=gnu11', '-O1', '-Wall', '-Wextra', '-Werror', (Join-Path $here 'tests\host_tests.c'), (Join-Path $src 'pw_protocol.c'), (Join-Path $src 'pw_path.c'), '-o', $ht)
$report.host_tests = (& $ht) -join ' '
if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("ERROR: host tests failed: $($report.host_tests)"); exit 1 }

# 2) the helper, built twice with identical flags; the two results must be byte-identical
$hashes = @()
$exes = @()
foreach ($n in 1, 2) {
  $d = Join-Path $work "build$n"; New-Item -ItemType Directory -Path $d | Out-Null
  $exe = Join-Path $d 'pw-replace.exe'
  $gccArgs = @($cflags) + @(
    (Join-Path $src 'pw_replace_win.c'), (Join-Path $src 'pw_protocol.c'), (Join-Path $src 'pw_path.c'),
    '-o', $exe, '-static', '-s', '-Wl,--no-insert-timestamp', '-Wl,--build-id=none', '-ladvapi32'
  )
  Invoke-Native $gcc $gccArgs
  $hashes += (Get-FileHash -Algorithm SHA256 -LiteralPath $exe).Hash.ToLower()
  $exes += $exe
}
$report.build1_sha256 = $hashes[0]; $report.build2_sha256 = $hashes[1]
$report.reproducible_same_machine = ($hashes[0] -eq $hashes[1])
$report.size_bytes = (Get-Item -LiteralPath $exes[0]).Length
$report.imported_dlls = @(& $objdump -p $exes[0] | Select-String 'DLL Name:' | ForEach-Object { ($_ -replace '.*DLL Name:\s*', '').Trim() } | Sort-Object -Unique)
$forbidden = 'ws2_32', 'wsock32', 'wininet', 'winhttp', 'urlmon', 'iphlpapi', 'dnsapi', 'mswsock'
$report.network_dlls_imported = @($report.imported_dlls | Where-Object { $l = $_.ToLower(); $forbidden | Where-Object { $l -like "$_*" } })
if (-not $report.reproducible_same_machine) { [Console]::Error.WriteLine('ERROR: the two builds differ; not installing the helper'); exit 3 }
if ($report.network_dlls_imported.Count -gt 0) { [Console]::Error.WriteLine('ERROR: a network library is imported; not installing the helper'); exit 4 }

# 3) install into the output folder (the only place this script writes besides the temp work folder)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$target = Join-Path $OutDir 'pw-replace.exe'
Copy-Item -LiteralPath $exes[0] -Destination $target -Force
$installed = (Get-FileHash -Algorithm SHA256 -LiteralPath $target).Hash.ToLower()
if ($installed -ne $hashes[0]) { [Console]::Error.WriteLine('ERROR: copied helper does not match the built one'); exit 1 }
[System.IO.File]::WriteAllText((Join-Path $OutDir 'pw-replace.exe.sha256'), "$installed  pw-replace.exe`n", (New-Object System.Text.UTF8Encoding($false)))
$report.installed_to = $target
$report.finished = (Get-Date).ToString('o')
[System.IO.File]::WriteAllText((Join-Path $OutDir 'pw-replace.build.json'), ($report | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
$report | ConvertTo-Json -Depth 4
"Helper installed: $target"
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
exit 0
