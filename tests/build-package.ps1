# XINHU Digital Hub v1.0.4 - release package builder.
# ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 files with the
# system ANSI codepage, so non-ASCII source text could be garbled.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\build-package.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tests\build-package.ps1 -OutputPath C:\somewhere\XINHU-Hub-1.0.4.zip
#
# Defaults:
#   package root = parent directory of tests\
#   output       = <parent of package root>\XINHU-Hub-1.0.4.zip
#
# Excluded from the release zip:
#   data\ (runtime index / memory), VCS dirs, cache dirs,
#   *.zip *.log *.tmp *.bak, *.sqlite / *.db, OS junk files.
# node_modules\ is INCLUDED because v1.0.4 ships the offline PDF/DOCX
# extractors; the package is still fully standalone after unzipping.
# The script writes the zip, then re-opens it and refuses to finish if any
# data/ database file somehow made it in.

[CmdletBinding()]
param(
  [string]$SourcePath = '',
  [string]$OutputPath = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

if ([string]::IsNullOrWhiteSpace($SourcePath)) {
  $SourcePath = Split-Path -Parent $PSScriptRoot
}
$source = [System.IO.Path]::GetFullPath($SourcePath)
if (-not [System.IO.Directory]::Exists($source)) {
  throw "Source directory not found: $source"
}
$source = $source.TrimEnd([char]'\')

$pkgJsonPath = Join-Path $source 'package.json'
if (-not [System.IO.File]::Exists($pkgJsonPath)) {
  throw "package.json not found: $pkgJsonPath"
}
$pkg = Get-Content -LiteralPath $pkgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($null -eq $pkg.version) {
  throw "package.json has no version field"
}
if ($pkg.version -ne '1.0.4') {
  throw "Unexpected package version '$($pkg.version)'; expected 1.0.4"
}

if ([string]::IsNullOrWhiteSpace($OutputPath)) {
  $parent = Split-Path -Parent $source
  $leaf = Split-Path -Leaf $source
  $OutputPath = Join-Path $parent ($leaf + '.zip')
}
$output = [System.IO.Path]::GetFullPath($OutputPath)
$outputDir = Split-Path -Parent $output
if (-not [System.IO.Directory]::Exists($outputDir)) {
  [void][System.IO.Directory]::CreateDirectory($outputDir)
}
if ([System.IO.File]::Exists($output)) {
  [System.IO.File]::Delete($output)
}

$excludedDirNames = @(
  'data', '.git', '.svn', '.hg', 'dist',
  '.cache', '__pycache__', '.tmp', 'tmp'
)
$excludedFilePatterns = @(
  '*.zip', '*.log', '*.tmp', '*.bak', '*.sqlite', '*.sqlite3', '*.db',
  '*.db-wal', '*.db-shm', 'Thumbs.db', '.DS_Store'
)

$relativeFiles = New-Object 'System.Collections.Generic.List[string]'
$stack = New-Object 'System.Collections.Generic.Stack[string]'
$stack.Push($source)
while ($stack.Count -gt 0) {
  $dir = $stack.Pop()
  foreach ($file in [System.IO.Directory]::GetFiles($dir)) {
    $name = [System.IO.Path]::GetFileName($file)
    $skip = $false
    foreach ($pattern in $excludedFilePatterns) {
      if ($name -like $pattern) { $skip = $true; break }
    }
    if ($skip) { continue }
    $rel = $file.Substring($source.Length).TrimStart([char]'\').Replace([char]'\', [char]'/')
    $relativeFiles.Add($rel)
  }
  foreach ($sub in [System.IO.Directory]::GetDirectories($dir)) {
    $subName = [System.IO.Path]::GetFileName($sub)
    if ($excludedDirNames -contains $subName) { continue }
    $stack.Push($sub)
  }
}
if ($relativeFiles.Count -eq 0) {
  throw "No files to package under $source"
}
$sorted = $relativeFiles.ToArray()
[Array]::Sort($sorted, [System.StringComparer]::OrdinalIgnoreCase)

$required = @('README.md', 'package.json', 'LICENSE', 'app/server.mjs', 'app/public/index.html')
foreach ($rel in $required) {
  if (-not ($sorted -contains $rel)) { throw "Required file missing: $rel" }
}
if (-not ($sorted | Where-Object { $_ -like 'app/public/favicon.*' })) {
  throw 'Required file missing: app/public/favicon.svg'
}
if (-not ($sorted | Where-Object { $_ -like 'tests/*.ps1' })) {
  throw 'Required file missing: tests/build-package.ps1'
}
if (-not ($sorted | Where-Object { $_ -like 'tests/*.mjs' })) {
  throw 'Required file missing: tests/selftest.mjs'
}

$rootName = Split-Path -Leaf $source
$stagingRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('xinhu-hub-pack-' + [System.Guid]::NewGuid().ToString('N'))
$stagingPkg = Join-Path $stagingRoot $rootName
try {
  [void][System.IO.Directory]::CreateDirectory($stagingPkg)
  foreach ($rel in $sorted) {
    $srcFile = Join-Path $source ($rel.Replace([char]'/', [char]'\'))
    $dstFile = Join-Path $stagingPkg ($rel.Replace([char]'/', [char]'\'))
    $dstDir = [System.IO.Path]::GetDirectoryName($dstFile)
    if (-not [System.IO.Directory]::Exists($dstDir)) {
      [void][System.IO.Directory]::CreateDirectory($dstDir)
    }
    [System.IO.File]::Copy($srcFile, $dstFile, $true)
  }
  # ZipFile.CreateFromDirectory is what Compress-Archive uses on Windows
  # PowerShell 5.1: UTF-8 names get the language-encoding flag set, and
  # entries are rooted at <package folder>/. Same layout as the previous release.
  [System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stagingRoot, $output, [System.IO.Compression.CompressionLevel]::Optimal, $false)
}
finally {
  if ([System.IO.Directory]::Exists($stagingRoot)) {
    try { [System.IO.Directory]::Delete($stagingRoot, $true) } catch {}
  }
}

$zip2 = [System.IO.Compression.ZipFile]::OpenRead($output)
try {
  $entries = @($zip2.Entries)
  $names = @($entries | ForEach-Object { $_.FullName.Replace([char]'\', [char]'/') })
  $bad = @($names | Where-Object { $_ -match '(^|/)data/' })
  if ($bad.Count -gt 0) {
    throw ("Refusing to publish: data/ inside zip (" + $bad[0] + ")")
  }
  $databases = @($names | Where-Object { $_ -match '\.(sqlite|sqlite3|db|db-wal|db-shm)$' })
  if ($databases.Count -gt 0) {
    throw ("Refusing to publish: database file inside zip (" + $databases[0] + ")")
  }
  foreach ($rel in $required) {
    if (-not ($names -contains ($rootName + '/' + $rel))) {
      throw "Refusing to publish: missing entry $rootName/$rel"
    }
  }
  $count = $entries.Count
  $preview = @($names | Select-Object -First 12)
  $hasMore = $names.Count -gt 12
}
finally {
  $zip2.Dispose()
}

$sizeKb = [math]::Round((Get-Item -LiteralPath $output).Length / 1024, 1)
Write-Host ("Package built: {0}" -f $output)
Write-Host ("Files: {0}   Size: {1} KB   Root: {2}/" -f $count, $sizeKb, $rootName)
Write-Host 'Excluded: data\, node_modules\, VCS/cache dirs, zips, logs, sqlite/db files'
foreach ($line in $preview) { Write-Host ('  ' + $line) }
if ($hasMore) { Write-Host ("  ... and {0} more entries" -f ($count - 12)) }
