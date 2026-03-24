#!/bin/bash

# Loom Worker Deployment Script
# Builds the binary locally, copies it + a setup script to the remote, runs setup in one SSH session

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

SSH_OPTS="-o StrictHostKeyChecking=no"

print_info()  { echo -e "${GREEN}[info]  $1${NC}"; }
print_warn()  { echo -e "${YELLOW}[warn]  $1${NC}"; }
print_error() { echo -e "${RED}[error] $1${NC}"; }

USE_DEB=false
if [ "${1:-}" = "--deb" ]; then
    USE_DEB=true
    shift
fi

if [ "$#" -lt 1 ]; then
    echo "Usage: $0 [--deb] <user@host> [remote_path]"
    echo ""
    echo "Options:"
    echo "  --deb  Build and install as a .deb package"
    echo ""
    echo "Example:"
    echo "  $0 user@example.com /opt/loom-worker"
    echo "  $0 --deb user@example.com"
    exit 1
fi

REMOTE_HOST="$1"
REMOTE_PATH="${2:-/opt/loom-worker}"

# Detect remote OS/arch
print_info "Detecting remote platform..."
REMOTE_INFO=$(ssh $SSH_OPTS "$REMOTE_HOST" "uname -s; uname -m")
REMOTE_UNAME=$(echo "$REMOTE_INFO" | head -1)
REMOTE_ARCH=$(echo "$REMOTE_INFO" | tail -1)

case "${REMOTE_UNAME}-${REMOTE_ARCH}" in
    Linux-x86_64)   BINARY="loom-worker-linux-x64"   ; TARGET="x86_64-unknown-linux-gnu"  ; DEB_ARCH="amd64" ;;
    Linux-aarch64)   BINARY="loom-worker-linux-arm64"  ; TARGET="aarch64-unknown-linux-gnu" ; DEB_ARCH="arm64" ;;
    Darwin-x86_64)   BINARY="loom-worker-macos-x64"   ; TARGET="x86_64-apple-darwin" ;;
    Darwin-arm64)    BINARY="loom-worker-macos-arm64"  ; TARGET="aarch64-apple-darwin" ;;
    *) print_error "Unsupported platform: ${REMOTE_UNAME}-${REMOTE_ARCH}"; exit 1 ;;
esac

print_info "Remote platform: ${REMOTE_UNAME}/${REMOTE_ARCH}"

if [ "$USE_DEB" = true ]; then
    # --- .deb package deploy ---
    if [ "$REMOTE_UNAME" != "Linux" ]; then
        print_error "--deb is only supported for Linux targets"
        exit 1
    fi

    SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

    print_info "Building .deb package for ${DEB_ARCH}..."
    bash "${SCRIPT_DIR}/packaging/debian/build-deb.sh" "${DEB_ARCH}"

    VERSION=$(grep -oP '"version"\s*:\s*"\K[^"]+' deno.json 2>/dev/null || echo "0.1.0")
    DEB_FILE="deploy/loom-worker_${VERSION}_${DEB_ARCH}.deb"

    if [ ! -f "$DEB_FILE" ]; then
        print_error "Expected .deb not found: ${DEB_FILE}"
        exit 1
    fi

    print_info "Copying .deb to remote..."
    scp $SSH_OPTS "$DEB_FILE" "$REMOTE_HOST:/tmp/loom-worker.deb"

    if [ -f ".env" ]; then
        read -p "Copy .env to remote? (y/N) " -n 1 -r; echo
        if [[ $REPLY =~ ^[Yy]$ ]]; then
            scp $SSH_OPTS .env "$REMOTE_HOST:/tmp/loom-worker.env"
            COPY_ENV=true
        fi
    fi

    print_info "Installing .deb on remote (may prompt for sudo password)..."
    ssh $SSH_OPTS -t "$REMOTE_HOST" bash -s -- "${COPY_ENV:-false}" << 'REMOTE_SCRIPT'
set -e
COPY_ENV="$1"

sudo dpkg -i /tmp/loom-worker.deb
rm -f /tmp/loom-worker.deb

if [ "$COPY_ENV" = "true" ] && [ -f /tmp/loom-worker.env ]; then
    sudo mv /tmp/loom-worker.env /etc/loom-worker/.env
    sudo chown loom-worker:loom-worker /etc/loom-worker/.env
    echo "[setup] .env installed to /etc/loom-worker/.env"
fi

echo "[setup] Logs: sudo journalctl -u loom-worker -f"
echo "[setup] Done!"
REMOTE_SCRIPT

else
    # --- Raw binary deploy ---

    # Build if needed
    if [ ! -f "build/${BINARY}" ]; then
        print_info "Building for ${TARGET}..."
        mkdir -p build
        deno compile --allow-all --no-check --include config.example.yml \
            --output "build/${BINARY}" \
            --target "${TARGET}" \
            main.ts
        print_info "Build complete"
    else
        print_info "Using existing build/${BINARY}"
    fi

    # Copy files to /tmp on remote
    print_info "Copying binary to remote..."
    scp $SSH_OPTS "build/${BINARY}" "$REMOTE_HOST:/tmp/loom-worker"

    if [ -f ".env" ]; then
        read -p "Copy .env to remote? (y/N) " -n 1 -r; echo
        if [[ $REPLY =~ ^[Yy]$ ]]; then
            scp $SSH_OPTS .env "$REMOTE_HOST:/tmp/loom-worker.env"
            COPY_ENV=true
        fi
    fi

    # Run setup remotely in a single session
    print_info "Running setup on remote (may prompt for sudo password once)..."
    ssh $SSH_OPTS -t "$REMOTE_HOST" bash -s -- "$REMOTE_PATH" "$REMOTE_UNAME" "${COPY_ENV:-false}" << 'REMOTE_SCRIPT'
set -e

INSTALL_PATH="$1"
OS="$2"
COPY_ENV="$3"
USER_NAME=$(whoami)

echo "[setup] Installing to $INSTALL_PATH"

# Create directories
sudo mkdir -p "$INSTALL_PATH/data"
sudo chown -R "$USER_NAME":"$(id -gn)" "$INSTALL_PATH"

# Move binary
mv /tmp/loom-worker "$INSTALL_PATH/loom-worker"
chmod +x "$INSTALL_PATH/loom-worker"

# Move .env if copied
if [ "$COPY_ENV" = "true" ] && [ -f /tmp/loom-worker.env ]; then
    mv /tmp/loom-worker.env "$INSTALL_PATH/.env"
    echo "[setup] .env installed"
fi

# systemd setup (Linux only)
if [ "$OS" = "Linux" ]; then
    cat > /tmp/loom-worker.service << EOF
[Unit]
Description=Loom Worker - Generic Compute Marketplace
After=network.target

[Service]
Type=simple
User=$USER_NAME
WorkingDirectory=$INSTALL_PATH
ExecStart=$INSTALL_PATH/loom-worker
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

NoNewPrivileges=true
ReadWritePaths=$INSTALL_PATH
ReadWritePaths=/tmp

[Install]
WantedBy=multi-user.target
EOF

    sudo mv /tmp/loom-worker.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable loom-worker

    if sudo systemctl is-active --quiet loom-worker; then
        sudo systemctl restart loom-worker
        echo "[setup] Service restarted"
    else
        sudo systemctl start loom-worker
        echo "[setup] Service started"
    fi

    echo "[setup] Logs: sudo journalctl -u loom-worker -f"
fi

echo "[setup] Done!"
echo "[setup] To run manually: cd $INSTALL_PATH && ./loom-worker"
REMOTE_SCRIPT

fi

echo ""
print_info "Deployment complete!"
