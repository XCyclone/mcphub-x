<#
.SYNOPSIS
  Package the project source into a tarball you can upload to a docker host,
  then build the image there with scripts/build-on-server.sh.
.DESCRIPTION
  Produces ./artifacts/mcphub-src-<version>.tar.gz containing only the files
  needed for a docker build: source files, manifests, build scripts, and
  deployment assets. node_modules / dist / .env are excluded automatically.
#>
[CmdletBinding()]
param(
  [string]$OutputDir = "./artifacts",
  [string]$Version
)

$ErrorActionPreference = "Stop"

$SCRIPT_DIR = Split-Path -Parent $MyInvocation.MyCommand.Path
$PROJECT_ROOT = Resolve-Path (Join-Path $SCRIPT_DIR "..")

Set-Location $PROJECT_ROOT

if (-not (Test-Path package.json)) { throw "package.json missing in $PROJECT_ROOT" }

# Resolve version: CLI arg > package.json.version > timestamp fallback
if ([string]::IsNullOrWhiteSpace($Version)) {
  try {
    $Version = (Get-Content package.json -Raw | ConvertFrom-Json).version
  } catch {
    $Version = "src-" + (Get-Date -Format "yyyyMMdd-HHmm")
  }
}

$null = New-Item -ItemType Directory -Force -Path $OutputDir
$OutDirAbs = (Resolve-Path $OutputDir).Path
$TarFile = Join-Path $OutDirAbs "mcphub-src-${Version}.tar.gz"
$StageName  = "mcphub-src-${Version}"

Write-Host "▶ Project root : $PROJECT_ROOT" -ForegroundColor Cyan
Write-Host "▶ Version      : $Version" -ForegroundColor Cyan
Write-Host "▶ Output       : $TarFile" -ForegroundColor Cyan

# Use Compress-Archive with an inclusion list so we don't accidentally ship
# node_modules, secrets, or build artifacts.
$include = @(
  "Dockerfile",
  "docker-compose.local.yml",
  "docker-compose.prod.yml",
  "docker-compose.db.yml",
  ".dockerignore",
  "entrypoint.sh",
  "package.json",
  "pnpm-lock.yaml",
  "mcp_settings.json",
  "servers.json",
  "tsconfig.json",
  "tsconfig.*.json",
  "eslint.config.mjs",
  "vite.config.ts",
  "postcss.config.js",
  "tailwind.config.js",
  "index.html",
  "bin/**",
  "src/**",
  "frontend/**",
  "locales/**",
  "scripts/build-on-server.sh",
  "scripts/build-image.sh",
  "scripts/build-image.ps1",
  "scripts/deploy-from-tar.sh",
  "scripts/pack-source.sh",
  "scripts/pack-source.ps1",
  "scripts/dev-backend.js",
  "scripts/validate-release-notes.js",
  "scripts/verify-dist.js"
)

# Build the list of files for Compress-Archive.
$excludePathTokens = @(
  '\node_modules\',
  '\dist\',
  '\coverage\',
  '\.git\',
  '\.github\',
  '\.vscode\',
  '\.idea\',
  '\frontend\dist\',
  '\artifacts\'
)

function IsExcluded([string]$Full) {
  foreach ($tok in $excludePathTokens) {
    if ($Full.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  if ($Full -match '\\\.env(\..+)?$') { return $true }
  if ($Full -match '\.log$') { return $true }
  if ($Full -match '(?:^|[\\/])\.DS_Store$') { return $true }
  return $false
}

$files = @()
foreach ($pat in $include) {
  if ($pat -match '\*') {
    $files += Get-ChildItem -Path $pat -Recurse -File -ErrorAction SilentlyContinue |
      Where-Object { -not (IsExcluded $_.FullName) } |
      Select-Object -ExpandProperty FullName
  } else {
    if ((Test-Path $pat) -and -not (IsExcluded (Resolve-Path $pat).Path)) {
      $files += (Resolve-Path $pat).Path
    }
  }
}

if ($files.Count -eq 0) {
  throw "No files found to pack — include list produced empty set."
}

# Stage under a single folder named mcphub-src-<version> so extracting the
# archive does not pollute the target directory (matches convention for
# source tarballs).
$stage = Join-Path $env:TEMP ("mcphub-pack-source-" + [guid]::NewGuid().ToString("N"))
$stageSub = Join-Path $stage $StageName
New-Item -ItemType Directory -Force -Path $stageSub | Out-Null

Write-Host "▶ Staging $($files.Count) files under $stageSub" -ForegroundColor DarkGray
foreach ($f in $files) {
  $rel = $f.Substring($PROJECT_ROOT.Path.TrimEnd('\').Length + 1)
  $dest = Join-Path $stageSub $rel
  $destDir = Split-Path -Parent $dest
  if (-not (Test-Path $destDir)) {
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
  }
  Copy-Item -LiteralPath $f -Destination $dest -Force
}

# PowerShell ships with tar.exe since Windows 10 1803+ / Server 2019.
$tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue
if (-not $tarCmd) {
  throw "tar.exe not found on PATH. Install the Windows Tar feature (or enable WSL)."
}

if (Test-Path $TarFile) { Remove-Item $TarFile -Force }

# Write a .tar with the staged folder, then gzip it. tar -czf should work on
# modern Windows; fall back to separate gzip pass if not.
try {
  & tar.exe -czf $TarFile -C $stage $StageName
  if ($LASTEXITCODE -ne 0) { throw "tar exited code $LASTEXITCODE" }
} catch {
  Write-Warning "tar -czf failed: $($_.Exception.Message); falling back to .tar + gzip via Compress-Archive"
  $tmpTar = Join-Path $stage "mcphub-src.tar"
  & tar.exe -cf $tmpTar -C $stage $StageName
  if ($LASTEXITCODE -ne 0) { throw "tar -cf also failed with code $LASTEXITCODE" }
  Compress-Archive -Path $tmpTar -DestinationPath ($TarFile -replace '\.gz$','.zip')
  $TarFile = ($TarFile -replace '\.gz$','.zip')
  Write-Warning "Wrote .zip instead: $TarFile"
}

# Cleanup staging
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue

$Size = [math]::Round((Get-Item $TarFile).Length / 1MB, 2)
Write-Host "✔ Packed source archive: $TarFile (${Size} MB)" -ForegroundColor Green
Write-Host "▶ Next steps (on the docker host):"
Write-Host "    tar xzf mcphub-src-${Version}.tar.gz && cd mcphub-src-${Version}"
Write-Host "    bash ./scripts/build-on-server.sh --tag ${Version}"
Write-Host "    bash ./scripts/deploy-from-tar.sh --tag ${Version} --tar ./artifacts/mcphub-${Version}.tar" -ForegroundColor Cyan
