#!/usr/bin/env bash
# Build a .deb package for loom-worker.
#
# Usage: ./build-deb.sh [arch]
#
# arch: amd64 (default) or arm64
# Output: deploy/loom-worker_<version>_<arch>.deb

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="${SCRIPT_DIR}/../.."

cd "${PROJECT_ROOT}"

ARCH="${1:-amd64}"
case "${ARCH}" in
    amd64)  TARGET="x86_64-unknown-linux-gnu"  ; BINARY="loom-worker-linux-x64"   ; SQLITE3_PLATFORM="linux-x64"   ;;
    arm64)  TARGET="aarch64-unknown-linux-gnu"  ; BINARY="loom-worker-linux-arm64" ; SQLITE3_PLATFORM="linux-arm64" ;;
    *) echo "Unsupported arch: ${ARCH}. Use amd64 or arm64." >&2; exit 1 ;;
esac

# Get version from deno.json
VERSION=$(grep -oP '"version"\s*:\s*"\K[^"]+' deno.json 2>/dev/null || echo "0.1.0")

echo "Building loom-worker ${VERSION} for ${ARCH} (${TARGET})..."

# Swap sqlite3 native binary for target arch
SQLITE3_VERSION="5.1.7"
SQLITE3_NAPI="v6"
SQLITE3_NODE=$(find node_modules -name node_sqlite3.node -print -quit 2>/dev/null)

if [ -n "${SQLITE3_NODE}" ]; then
    CURRENT_ARCH=$(file "${SQLITE3_NODE}")
    echo "Swapping sqlite3 native binary for ${SQLITE3_PLATFORM}..."
    echo "  Before: ${CURRENT_ARCH}"

    EXTRACT_DIR=$(dirname "$(dirname "$(dirname "${SQLITE3_NODE}")")")
    curl -sL "https://github.com/TryGhost/node-sqlite3/releases/download/v${SQLITE3_VERSION}/sqlite3-v${SQLITE3_VERSION}-napi-${SQLITE3_NAPI}-${SQLITE3_PLATFORM}.tar.gz" \
        | tar xz -C "${EXTRACT_DIR}"

    echo "  After:  $(file "${SQLITE3_NODE}")"
else
    echo "Warning: node_sqlite3.node not found, skipping native binary swap"
fi

# Build the binary
mkdir -p build
deno compile --allow-all --no-check --include config.example.yml \
    --output "build/${BINARY}" \
    --target "${TARGET}" \
    main.ts

# Create .deb package structure
PKG_DIR="$(mktemp -d)"
trap 'rm -rf "${PKG_DIR}"' EXIT

mkdir -p "${PKG_DIR}/DEBIAN"
mkdir -p "${PKG_DIR}/usr/bin"
mkdir -p "${PKG_DIR}/etc/loom-worker"
mkdir -p "${PKG_DIR}/usr/lib/systemd/system"
mkdir -p "${PKG_DIR}/usr/lib/tmpfiles.d"
mkdir -p "${PKG_DIR}/var/lib/loom-worker"

# Binary
cp "build/${BINARY}" "${PKG_DIR}/usr/bin/loom-worker"
chmod 755 "${PKG_DIR}/usr/bin/loom-worker"

# Config
cp config.example.yml "${PKG_DIR}/etc/loom-worker/config.yml"

# Systemd service
cp "${SCRIPT_DIR}/loom-worker.service" "${PKG_DIR}/usr/lib/systemd/system/"

# tmpfiles
cp "${SCRIPT_DIR}/loom-worker.tmpfiles" "${PKG_DIR}/usr/lib/tmpfiles.d/loom-worker.conf"

# Maintainer scripts
for script in postinst postrm prerm; do
    cp "${SCRIPT_DIR}/${script}" "${PKG_DIR}/DEBIAN/"
    chmod 755 "${PKG_DIR}/DEBIAN/${script}"
done

# Control file
INSTALLED_SIZE=$(du -sk "${PKG_DIR}/usr" | cut -f1)
cat > "${PKG_DIR}/DEBIAN/control" << EOF
Package: loom-worker
Version: ${VERSION}
Architecture: ${ARCH}
Maintainer: Loom <loom@example.com>
Description: Loom Worker - Generic Compute Marketplace
 A worker node for the Loom distributed compute marketplace,
 communicating over the Nostr protocol.
Section: net
Priority: optional
Installed-Size: ${INSTALLED_SIZE}
EOF

# conffiles — mark config so dpkg preserves user edits
cat > "${PKG_DIR}/DEBIAN/conffiles" << EOF
/etc/loom-worker/config.yml
EOF

# Build the .deb
mkdir -p deploy
DEB_FILE="deploy/loom-worker_${VERSION}_${ARCH}.deb"
dpkg-deb --build "${PKG_DIR}" "${DEB_FILE}"

echo "Package built: ${DEB_FILE}"
echo ""
echo "Install with: sudo dpkg -i ${DEB_FILE}"
echo "Remove with:  sudo dpkg -r loom-worker"
echo "Purge with:   sudo dpkg -P loom-worker  (removes config and data)"
