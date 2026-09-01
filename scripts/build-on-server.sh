#!/usr/bin/env bash
# ----------------------------------------------------------------------------
# scripts/build-on-server.sh
#
# Run this on the machine that HAS docker installed.
#
# Purpose: take either
#   (a) the project source code (run from inside an extracted source tar), OR
#   (b) a git repository URL + optional branch,
# build the MCPHub Docker image, optionally tag/push it, and ALWAYS export
# a self-contained OCI tar archive (mcphub-<tag>.tar) you can scp to
# air-gapped / disconnected hosts and `docker load -i` directly.
#
# Usage examples:
#
#  1) Build from a source tarball you uploaded:
#       tar xf mcphub-src.tar.gz && cd mcphub
#       ./scripts/build-on-server.sh --tag v1.0.0
#     => produces ./artifacts/mcphub-v1.0.0.tar
#
#  2) Build straight from GitHub inside a temp dir:
#       ./scripts/build-on-server.sh \
#           --git https://github.com/samanhappy/mcphub.git \
#           --branch main --tag v1.0.0
#
#  3) Build AND push to a registry, in addition to the local tar:
#       ./scripts/build-on-server.sh --repo registry.example.com/myteam/mcphub \
#           --tag v1.0.0 --push --push-latest
# ----------------------------------------------------------------------------

set -euo pipefail

usage() {
  cat <<EOF
Usage: $0 [OPTIONS]

Options:
  --git URL             Build from a git clone (URL). Otherwise runs in CWD.
  --branch NAME         Git branch / tag / commit to check out (default: main)
  --repo NAME           Image repository (default: mcphub)
  --tag NAME            Image tag        (default: <package.json version>)
  --push                Push <repo>:<tag> after building
  --push-latest         Also tag :latest and push (implies --push)
  --install-ext         Pass INSTALL_EXT=true (Playwright + Rust + Docker)
  --no-cache            Build with --no-cache
  --out DIR             Directory where the image tar is written (default: ./artifacts)
  --keep-image          Do not remove the locally built image after tar export
  --platform LIST       Buildx multi-arch platform list (requires --push)
  --builder NAME        Use a specific docker buildx builder
  -h, --help            Show this help
EOF
}

# --- Arg parsing -------------------------------------------------------------

GIT_URL=""
GIT_BRANCH="main"
REPO="mcphub"
TAG=""
PUSH=0
PUSH_LATEST=0
INSTALL_EXT="false"
NO_CACHE=0
OUT_DIR="./artifacts"
KEEP_IMAGE=0
PLATFORM=""
BUILDER=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --git)           GIT_URL="$2"; shift 2 ;;
    --branch)        GIT_BRANCH="$2"; shift 2 ;;
    --repo)          REPO="$2"; shift 2 ;;
    --tag)           TAG="$2";  shift 2 ;;
    --push)          PUSH=1; shift ;;
    --push-latest)   PUSH_LATEST=1; PUSH=1; shift ;;
    --install-ext)   INSTALL_EXT="true"; shift ;;
    --no-cache)      NO_CACHE=1; shift ;;
    --out)           OUT_DIR="$2"; shift 2 ;;
    --keep-image)    KEEP_IMAGE=1; shift ;;
    --platform)      PLATFORM="$2"; shift 2 ;;
    --builder)       BUILDER="$2"; shift 2 ;;
    -h|--help)       usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# --- Preconditions -----------------------------------------------------------

if ! command -v docker >/dev/null 2>&1; then
  echo "ERROR: 'docker' not found. Install Docker Engine / Docker Desktop first." >&2
  exit 1
fi

if ! docker version >/dev/null 2>&1; then
  echo "ERROR: Docker daemon not reachable. Start dockerd / Docker Desktop." >&2
  exit 1
fi

export DOCKER_BUILDKIT=1

# --- Choose working tree -----------------------------------------------------

WORK_DIR=""
cleanup_workdir() { [[ -n "${WORK_DIR:-}" && -d "${WORK_DIR:-}" ]] && rm -rf "${WORK_DIR}"; }
trap cleanup_workdir EXIT INT TERM

if [[ -n "${GIT_URL}" ]]; then
  WORK_DIR="$(mktemp -d -t mcphub-build.XXXXXX)"
  echo "▶ Cloning ${GIT_URL} (${GIT_BRANCH}) into ${WORK_DIR}"
  git clone --depth 1 --branch "${GIT_BRANCH}" "${GIT_URL}" "${WORK_DIR}/mcphub"
  cd "${WORK_DIR}/mcphub"
else
  # Running from an extracted source tar / project checkout.
  SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
  cd "${SCRIPT_DIR}/.."
fi

[[ -f Dockerfile   ]] || { echo "ERROR: Dockerfile not in $(pwd).";   exit 1; }
[[ -f package.json ]] || { echo "ERROR: package.json not in $(pwd)."; exit 1; }

# --- Derive metadata ---------------------------------------------------------

VERSION="$(node -e "console.log(require('./package.json').version)")"
TAG="${TAG:-${VERSION}}"
FULL_TAG="${REPO}:${TAG}"
NOW="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
GIT_REV="$(git rev-parse --short HEAD 2>/dev/null || echo nogit)"

mkdir -p "${OUT_DIR}"
OUT_DIR_ABS="$(cd "${OUT_DIR}" && pwd)"
TAR_FILE="${OUT_DIR_ABS}/mcphub-${TAG}.tar"

cat <<EOF
▶ Working dir : $(pwd)
▶ Repo/Tag    : ${FULL_TAG}
▶ Version     : ${VERSION} (git ${GIT_REV})
▶ Created     : ${NOW}
▶ Output tar  : ${TAR_FILE}
▶ Push?       : ${PUSH}  (:latest=${PUSH_LATEST})
▶ Platform    : ${PLATFORM:-<native>}
EOF

# --- Build -------------------------------------------------------------------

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

if [[ ${PUSH} -eq 1 && -n "${PLATFORM}" ]]; then
  echo "▶ buildx multi-arch build + push (${PLATFORM})"
  if [[ -n "${BUILDER}" ]]; then docker buildx use "${BUILDER}"; fi

  # buildx --push only writes to registries, not to the local docker image
  # store, so the `docker save` step below wouldn't have anything to grab.
  # As a compromise we build *both*: publish multi-arch via buildx AND
  # re-run a native local build for docker save (the native build is cheap
  # because deps are cached from the first pass).
  docker buildx build --platform "${PLATFORM}" --push "${BUILD_ARGS[@]}"

  if [[ ${PUSH_LATEST} -eq 1 ]]; then
    LATEST="${REPO}:latest"
    docker buildx imagetools create -t "${LATEST}" "${FULL_TAG}"
  fi

  echo "▶ Re-building natively so docker save has an image to export..."
  docker build "${BUILD_ARGS[@]}"
else
  echo "▶ Starting docker build..."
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

# --- Export OCI tar ---------------------------------------------------------

echo "▶ Exporting OCI image tar: ${TAR_FILE}"
docker save -o "${TAR_FILE}" "${FULL_TAG}"

# Optionally also include :latest tar for convenience when --push-latest.
if [[ ${PUSH_LATEST} -eq 1 ]]; then
  LATEST_TAR="${OUT_DIR_ABS}/mcphub-latest.tar"
  echo "▶ Also exporting ${LATEST_TAR}"
  docker tag "${FULL_TAG}" "${REPO}:latest"
  docker save -o "${LATEST_TAR}" "${REPO}:latest"
fi

TAR_SIZE_MB="$(du -m "${TAR_FILE}" | awk '{print $1}')"
echo "✔ Tar saved (size ≈ ${TAR_SIZE_MB} MB): ${TAR_FILE}"

if [[ ${KEEP_IMAGE} -ne 1 ]]; then
  echo "▶ Pruning local image ${FULL_TAG} (pass --keep-image to skip)"
  docker rmi "${FULL_TAG}" >/dev/null 2>&1 || true
  if [[ ${PUSH_LATEST} -eq 1 ]]; then
    docker rmi "${REPO}:latest" >/dev/null 2>&1 || true
  fi
fi

echo
echo "★ Build on server done."
echo "  Upload to another machine:"
echo "    scp ${TAR_FILE} user@target-host:/tmp/"
echo "  On target host, import the tar and start:"
echo "    docker load -i /tmp/mcphub-${TAG}.tar"
echo "    docker compose -f docker-compose.prod.yml up -d"
