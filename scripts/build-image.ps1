<#
.SYNOPSIS
  Build (and optionally push) the MCPHub Docker image.
.DESCRIPTION
  Builds the multi-stage Dockerfile at the repo root with BuildKit cache
  mounts for pnpm, default tags it `mcphub:local`, and optionally pushes it
  to a registry or performs a quick `docker run` smoke test.

  Always run from the repo root, e.g.:
    cd d:\project\mcphub
    .\scripts\build-image.ps1

.PARAMETER ImageRepo
  Image repository name (default: "mcphub").
  For Docker Hub:     -ImageRepo myuser/mcphub
  For a private repo:  -ImageRepo registry.example.com/myteam/mcphub

.PARAMETER ImageTag
  Tag applied to the built image (default: "local").

.PARAMETER Push
  After a successful build, run `docker push <repo>:<tag>`.

.PARAMETER PushLatest
  After a successful build, also tag the image as `<repo>:latest` and push it.
  Implies -Push.

.PARAMETER InstallExt
  Pass --build-arg INSTALL_EXT=true to bake in Playwright browsers + Rust
  toolchain + Docker Engine inside the image. Warning: this significantly
  increases image size and build time.

.PARAMETER NoCache
  Pass --no-cache to `docker build` for a completely clean build.

.PARAMETER SmokeTest
  After building, briefly start the image and hit its /health endpoint.

.PARAMETER BuildxBuilder
  Optional BuildKit builder name to use for cross-platform builds
  (e.g. "mcbuilder"). If omitted, the default builder is used.

.PARAMETER Platform
  Optional --platform flag (e.g. "linux/amd64,linux/arm64").
  Only supported when -Push is specified (buildx --push pattern).
#>

[CmdletBinding()]
param(
  [string]$ImageRepo = "mcphub",
  [string]$ImageTag  = "local",
  [switch]$Push,
  [switch]$PushLatest,
  [switch]$InstallExt,
  [switch]$NoCache,
  [switch]$SmokeTest,
  [string]$BuildxBuilder,
  [string]$Platform
)

$ErrorActionPreference = "Stop"

# ----- Preconditions --------------------------------------------------------

function ThrowMissing([string]$Cmd) {
  throw "Required command '$Cmd' was not found on PATH. Install it first."
}

$dockerCmd = Get-Command docker -ErrorAction SilentlyContinue
if (-not $dockerCmd) { ThrowMissing "docker" }

try {
  $null = & docker version 2>&1
} catch {
  throw "Docker CLI is installed but unresponsive — is Docker Desktop running?"
}

Push-Location (Join-Path $PSScriptRoot "..")
try {
  if (-not (Test-Path "Dockerfile")) { throw "Dockerfile missing at repo root." }
  if (-not (Test-Path "package.json")) { throw "package.json missing at repo root." }

  # ----- Derive metadata ---------------------------------------------------

  $Version = (Get-Content package.json | ConvertFrom-Json).version
  $Now     = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  $GitRev  = try { git rev-parse --short HEAD 2>$null } catch { "nogit" }
  if ([string]::IsNullOrWhiteSpace($GitRev)) { $GitRev = "nogit" }

  $FullTag = "${ImageRepo}:${ImageTag}"
  Write-Host "▶ Repo    : $ImageRepo" -ForegroundColor Cyan
  Write-Host "▶ Tag     : $ImageTag -> $FullTag" -ForegroundColor Cyan
  Write-Host "▶ Version : $Version (git $GitRev)" -ForegroundColor Cyan
  Write-Host "▶ Created : $Now" -ForegroundColor Cyan

  $InstallExtArg = if ($InstallExt) { "true" } else { "false" }

  # ----- Build arguments ---------------------------------------------------

  $BuildArgs = @(
    "--build-arg", "IMAGE_VERSION=$Version",
    "--build-arg", "IMAGE_CREATED=$Now",
    "--build-arg", "IMAGE_REVISION=$GitRev",
    "--build-arg", "INSTALL_EXT=$InstallExtArg",
    "--target", "runtime",
    "-t", $FullTag,
    "-f", "Dockerfile",
    "."
  )

  if ($PushLatest) { $Push = $true }

  if ($NoCache) { $BuildArgs = @("--no-cache") + $BuildArgs }

  # BuildKit cache mounts are always enabled on Docker Desktop Windows, but
  # explicitly request it to be safe on older installs.
  $env:DOCKER_BUILDKIT = "1"

  # ----- Dispatch: cross-platform push via buildx vs local build -----------

  if ($Push -and $PSBoundParameters.ContainsKey("Platform")) {
    Write-Host "`n▶ buildx multi-arch build: platform=$Platform, push=$Push" -ForegroundColor Cyan

    if ($BuildxBuilder) {
      & docker buildx use $BuildxBuilder
      if ($LASTEXITCODE -ne 0) { throw "buildx builder '$BuildxBuilder' unusable." }
    }

    $bxArgs = @("buildx", "build")
    if ($Platform) { $bxArgs += @("--platform", $Platform) }
    $bxArgs += @("--push")
    $bxArgs += $BuildArgs

    & docker @bxArgs
    if ($LASTEXITCODE -ne 0) { throw "docker buildx build failed." }

    if ($PushLatest) {
      $Latest = "${ImageRepo}:latest"
      Write-Host "▶ Multi-arch latest tag is already produced with --push — reusing." -ForegroundColor DarkGray
      # buildx --platform + --push emits one manifest per tag, so to push
      # `latest` too we repeat the build once more. That's wasteful; instead
      # copy the manifest via `docker buildx imagetools create` if available.
      $hasTools = Get-Command docker -ErrorAction SilentlyContinue
      if ($hasTools) {
        try {
          & docker buildx imagetools create -t $Latest $FullTag 2>&1 | Out-Null
          Write-Host "◀ Also pushed manifest $Latest from $FullTag" -ForegroundColor Green
        } catch {
          Write-Warning "Couldn't create latest manifest (imagetools unavailable?): $_"
        }
      }
    }
  } else {
    Write-Host "`n▶ Starting image build..." -ForegroundColor Cyan
    & docker build @BuildArgs
    if ($LASTEXITCODE -ne 0) { throw "docker build failed." }

    Write-Host "✔ Built: $FullTag" -ForegroundColor Green

    if ($Push) {
      Write-Host "▶ Pushing: $FullTag" -ForegroundColor Cyan
      & docker push $FullTag
      if ($LASTEXITCODE -ne 0) { throw "docker push $FullTag failed." }
    }

    if ($PushLatest) {
      $Latest = "${ImageRepo}:latest"
      & docker tag $FullTag $Latest
      if ($LASTEXITCODE -ne 0) { throw "docker tag $FullTag $Latest failed." }
      Write-Host "▶ Pushing: $Latest" -ForegroundColor Cyan
      & docker push $Latest
      if ($LASTEXITCODE -ne 0) { throw "docker push $Latest failed." }
    }
  }

  # ----- Optional smoke test (only for local, single-platform builds) ------
  if ($SmokeTest -and -not $PSBoundParameters.ContainsKey("Platform")) {
    Write-Host "`n▶ Smoke-testing $FullTag..." -ForegroundColor Cyan
    $ContainerName = "mcphub-smoke-${PID}"
    try {
      & docker run -d --name $ContainerName -p 13000:3000 -e USE_DB=false `
        -e ADMIN_PASSWORD=smoketest $FullTag | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "smoke container failed to start." }

      # Give Node + entrypoint up to 30s.
      $Healthy = $false
      foreach ($i in 1..30) {
        Start-Sleep -Seconds 1
        try {
          $r = Invoke-WebRequest -UseBasicParsing http://127.0.0.1:13000/health -TimeoutSec 2
          if ($r.StatusCode -eq 200) { $Healthy = $true; break }
        } catch { /* not ready yet */ }
      }

      if (-not $Healthy) {
        throw "Smoke test failed: /health never returned 200 in 30s."
      }
      Write-Host "✔ Smoke test passed: /health returned 200" -ForegroundColor Green
    } finally {
      & docker rm -f $ContainerName 2>&1 | Out-Null
    }
  }

  Write-Host "`n★ Done. Image: $FullTag" -ForegroundColor Green
} finally {
  Pop-Location
}
