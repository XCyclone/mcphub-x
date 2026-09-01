#!/usr/bin/env bash
# scripts/pack-source.sh — Linux / macOS / WSL equivalent of pack-source.ps1.
#
# Produces ./artifacts/mcphub-src-<version>.tar.gz, upload it to a docker host
# and run scripts/build-on-server.sh + scripts/deploy-from-tar.sh there.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" &>/dev/null && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${PROJECT_ROOT}"

OUT_DIR="${OUT_DIR:-./artifacts}"
VERSION="${1:-}"

if [[ -z "${VERSION}" ]]; then
  VERSION="$(node -e "console.log(require('./package.json').version)" 2>/dev/null \
    || echo "src-$(date +%Y%m%d-%H%M)")"
fi

mkdir -p "${OUT_DIR}"
OUT_DIR_ABS="$(cd "${OUT_DIR}" && pwd)"
TAR_FILE="${OUT_DIR_ABS}/mcphub-src-${VERSION}.tar.gz"
STAGE_NAME="mcphub-src-${VERSION}"

echo "▶ Project root: ${PROJECT_ROOT}"
echo "▶ Version     : ${VERSION}"
echo "▶ Output      : ${TAR_FILE}"

command -v tar >/dev/null 2>&1 || { echo "tar not installed on PATH"; exit 1; }

rm -f "${TAR_FILE}"
tar \
  --exclude-vcs \
  --exclude='node_modules' \
  --exclude='*/node_modules' \
  --exclude='dist' \
  --exclude='frontend/dist' \
  --exclude='coverage' \
  --exclude='.env' \
  --exclude='.env.*' \
  --exclude='*.log' \
  --exclude='pnpm-debug.log*' \
  --exclude='npm-debug.log*' \
  --exclude='.idea' \
  --exclude='.vscode' \
  --exclude='*.DS_Store' \
  --exclude='artifacts/*' \
  --transform "s,^\\./,${STAGE_NAME}/," \
  --transform "s,^,${STAGE_NAME}/," \
  -czf "${TAR_FILE}" \
  Dockerfile docker-compose*.yml .dockerignore entrypoint.sh \
  package.json pnpm-lock.yaml mcp_settings.json servers.json \
  tsconfig.json tsconfig.*.json eslint.config.mjs vite.config.ts \
  postcss.config.js tailwind.config.js index.html \
  bin src frontend locales \
  scripts/build-on-server.sh scripts/build-image.sh scripts/build-image.ps1 \
  scripts/deploy-from-tar.sh scripts/pack-source.sh scripts/pack-source.ps1 \
  scripts/dev-backend.js scripts/validate-release-notes.js scripts/verify-dist.js

SIZE_MB="$(du -m "${TAR_FILE}" | awk '{print $1}')"
echo "✔ Packed source archive: ${TAR_FILE} (≈ ${SIZE_MB} MB)"
echo ""
echo "▶ Next steps (on the docker host):"
echo "    tar xzf mcphub-src-${VERSION}.tar.gz && cd mcphub-src-${VERSION}"
echo "    bash ./scripts/build-on-server.sh --tag ${VERSION}"
echo "    bash ./scripts/deploy-from-tar.sh --tag ${VERSION} --tar ./artifacts/mcphub-${VERSION}.tar"
