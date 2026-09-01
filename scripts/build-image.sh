#!/usr/bin/env bash
# ----------------------------------------------------------------------------
# scripts/build-image.sh
#
# Build (and optionally push) the MCPHub Docker image. Linux / macOS script.
# For Windows, use the equivalent scripts\build-image.ps1 (PowerShell).
#
# Usage:
#   ./scripts/build-image.sh                              # build mcphub:local
#   ./scripts/build-image.sh --push --repo myuser/mcphub  # push myuser/mcphub:<version>
#   ./scripts/build-image.sh --smoke                      # build + /health smoke test
#   ./scripts/build-image.sh --platform linux/amd64,linux/arm64 --push
#
# Environment overrides:
#   IMAGE_REPO, IMAGE_TAG, INSTALL_EXT, DOCKER_BUILDKIT=1 (default)
# ----------------------------------------------------------------------------

set -euo pipefail

usage() {
  cat <<EOF
Usage: $0 [OPTIONS]

Options:
  --repo NAME         Image repository (default: \${IMAGE_REPO:-mcphub})
  --tag NAME          Image tag          (default: \${IMAGE_TAG:-<package.json version>})
  --push              Push the tagged image after building
  --push-latest       Additionally tag :latest and push it (implies --push)
  --install-ext       Include Playwright browsers, Rust, Docker Engine (big)
  --no-cache          Build with --no-cache
  --smoke             Start the built image briefly, hit /health, remove it
  --builder NAME      Use a specific docker buildx builder (e.g. for multi-arch)
  --platform LIST     Pass --platform to buildx; requires --push (multi-arch)
  -h, --help          Show this help
EOF
}

# --- Arg parsing -------------------------------------------------------------

REPO="${IMAGE_REPO:-mcphub}"
TAG=""
PUSH=0
PUSH_LATEST=0
INSTALL_EXT="${INSTALL_EXT:-false}"
NO_CACHE=0
SMOKE=0
BUILDER=""
PLATFORM=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)         REPO="$2"; shift 2 ;;
    --tag)          TAG="$2";  shift 2 ;;
    --push)         PUSH=1; shift ;;
    --push-latest)  PUSH_LATEST=1; PUSH=1; shift ;;
    --install-ext)  INSTALL_EXT="true"; shift ;;
    --no-cache)     NO_CACHE=1; shift ;;
    --smoke)        SMOKE=1; shift ;;
    --builder)      BUILDER="$2"; shift 2 ;;
    --platform)     PLATFORM="$2"; shift 2 ;;
    -h|--help)      usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# --- Preconditions -----------------------------------------------------------

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: 'docker' not found on PATH. Install Docker first." >&2
  exit 1
fi

if ! docker version >/dev/null 2>&1; then
  echo "ERROR: Docker daemon not reachable. Start Docker Desktop / dockerd." >&2
  exit 1
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

[[ -f Dockerfile   ]] || { echo "ERROR: Dockerfile not in $(pwd)";   exit 1; }
[[ -f package.json ]] || { echo "ERROR: package.json not in $(pwd)"; exit 1; }

# --- Derive metadata ---------------------------------------------------------

VERSION="$(node -e "console.log(require('./package.json').version)")"
TAG="${TAG:-${IMAGE_TAG:-${VERSION}}}"
NOW="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
GIT_REV="$(git rev-parse --short HEAD 2>/dev/null || echo nogit)"
FULL_TAG="${REPO}:${TAG}"

export DOCKER_BUILDKIT="${DOCKER_BUILDKIT:-1}"

cat <<EOF
▶ Repo    : ${REPO}
▶ Tag     : ${TAG} -> ${FULL_TAG}
▶ Version : ${VERSION} (git ${GIT_REV})
▶ Created : ${NOW}
▶ Push?   : ${PUSH}   (latest=${PUSH_LATEST})
▶ Platform: ${PLATFORM:-<native>}
EOF

BUILD_ARGS=(
  --build-arg "IMAGE_VERSION=${VERSION}"
  --build-arg "IMAGE_CREATED=${NOW}"
  --build-arg "IMAGE_REVISION=${GIT_REV}"
  --build-arg "INSTALL_EXT=${INSTALL_EXT}"
  --target runtime
  -t "${FULL_TAG}"
  -f Dockerfile
  .
)

if [[ ${NO_CACHE} -eq 1 ]]; then
  BUILD_ARGS=(--no-cache "${BUILD_ARGS[@]}")
fi

# --- Dispatch build ----------------------------------------------------------

if [[ ${PUSH} -eq 1 && -n "${PLATFORM}" ]]; then
  echo "▶ buildx multi-arch build & push (platform=${PLATFORM})"
  if [[ -n "${BUILDER}" ]]; then
    docker buildx use "${BUILDER}"
  fi
  docker buildx build --platform "${PLATFORM}" --push "${BUILD_ARGS[@]}"
  if [[ ${PUSH_LATEST} -eq 1 ]]; then
    LATEST="${REPO}:latest"
    echo "◀ Also publishing ${LATEST} via imagetools create"
    docker buildx imagetools create -t "${LATEST}" "${FULL_TAG}"
  fi
else
  echo "▶ Starting image build..."
  docker build "${BUILD_ARGS[@]}"
  echo "✔ Built: ${FULL_TAG}"

  if [[ ${PUSH} -eq 1 ]]; then
    echo "▶ Pushing: ${FULL_TAG}"
    docker push "${FULL_TAG}"
  fi

  if [[ ${PUSH_LATEST} -eq 1 ]]; then
    LATEST="${REPO}:latest"
    docker tag "${FULL_TAG}" "${LATEST}"
    echo "▶ Pushing: ${LATEST}"
    docker push "${LATEST}"
  fi
fi

# --- Optional smoke test -----------------------------------------------------

if [[ ${SMOKE} -eq 1 && -z "${PLATFORM}" ]]; then
  echo "▶ Smoke-testing ${FULL_TAG}..."
  NAME="mcphub-smoke-$$"
  # shellcheck disable=SC2064
  trap "docker rm -f '${NAME}' >/dev/null 2>&1 || true" EXIT INT TERM
  docker run -d --name "${NAME}" -p 13000:3000 \
    -e USE_DB=false -e ADMIN_PASSWORD=smoketest "${FULL_TAG}" >/dev/null

  HEALTHY=0
  for i in $(seq 1 30); do
    sleep 1
    if curl -fsS -m 3 http://127.0.0.1:13000/health >/dev/null 2>&1; then
      HEALTHY=1
      break
    fi
  done

  if [[ ${HEALTHY} -ne 1 ]]; then
    echo "ERROR: Smoke test failed — /health never returned 200" >&2
    exit 1
  fi
  echo "✔ Smoke test passed: /health returned 200"
fi

echo
echo "★ Done. Image: ${FULL_TAG}"
