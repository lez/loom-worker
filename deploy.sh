#!/bin/bash

# Loom Worker Deployment Script
# Deploys the worker source code to a remote machine and runs it with Deno

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# SSH options to handle password prompts
SSH_OPTS="-o StrictHostKeyChecking=no"

# Function to print colored output
print_info() {
    echo -e "${GREEN}ℹ️  $1${NC}"
}

print_warn() {
    echo -e "${YELLOW}⚠️  $1${NC}"
}

print_error() {
    echo -e "${RED}❌ $1${NC}"
}

# Check arguments
if [ "$#" -lt 1 ]; then
    echo "Usage: $0 <user@host> [remote_path]"
    echo ""
    echo "Example:"
    echo "  $0 user@example.com /opt/loom-worker"
    echo "  $0 user@example.com ~/loom-worker"
    exit 1
fi

REMOTE_HOST="$1"
REMOTE_PATH="${2:-/opt/loom-worker}"

print_info "Deploying Loom Worker to $REMOTE_HOST"
print_info "Remote path: $REMOTE_PATH"
echo ""

# Create remote directory
print_info "Creating remote directory..."
if [[ "$REMOTE_PATH" == /opt/* ]] || [[ "$REMOTE_PATH" == /usr/* ]]; then
    print_warn "Path requires sudo permissions (you may be prompted for password)"
    ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo mkdir -p $REMOTE_PATH && sudo chown \$USER:\$USER $REMOTE_PATH"
else
    ssh $SSH_OPTS "$REMOTE_HOST" "mkdir -p $REMOTE_PATH"
fi

# Copy source files
print_info "Copying source files (you may be prompted for password)..."
rsync -avz -e "ssh $SSH_OPTS" --exclude='node_modules' --exclude='data' --exclude='build' --exclude='.git' --exclude='.env' \
    ./ "$REMOTE_HOST:$REMOTE_PATH/"

print_info "Source files copied successfully"

# Check if .env exists locally
if [ -f ".env" ]; then
    print_warn "Found local .env file"
    read -p "Do you want to copy it to the remote machine? (y/N) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
        print_info "Copying .env file (you may be prompted for password)..."
        scp $SSH_OPTS .env "$REMOTE_HOST:$REMOTE_PATH/.env"
    else
        print_warn "Skipping .env copy - you'll need to create it manually on the remote machine"
    fi
else
    print_warn "No .env file found locally"
    print_info "You'll need to create a .env file on the remote machine"
fi

# Check if Deno is installed on remote machine
print_info "Checking for Deno on remote machine (you may be prompted for password)..."
if ssh $SSH_OPTS "$REMOTE_HOST" "command -v deno &> /dev/null"; then
    DENO_VERSION=$(ssh $SSH_OPTS "$REMOTE_HOST" "deno --version | head -n1")
    print_info "Deno found: $DENO_VERSION"
    DENO_CMD="deno"
else
    print_warn "Deno not found in PATH, checking ~/.deno/bin..."
    if ssh $SSH_OPTS "$REMOTE_HOST" "test -f ~/.deno/bin/deno"; then
        print_info "Deno found in ~/.deno/bin"
        DENO_VERSION=$(ssh $SSH_OPTS "$REMOTE_HOST" "~/.deno/bin/deno --version | head -n1")
        print_info "Deno version: $DENO_VERSION"
        DENO_CMD="~/.deno/bin/deno"
    else
        print_warn "Deno not found on remote machine"
        print_info "Installing Deno (you may be prompted for password)..."
        ssh $SSH_OPTS "$REMOTE_HOST" "curl -fsSL https://deno.land/install.sh | sh"
        print_info "Adding Deno to PATH for current session..."
        ssh $SSH_OPTS "$REMOTE_HOST" "echo 'export PATH=\"\$HOME/.deno/bin:\$PATH\"' >> ~/.bashrc"
        DENO_CMD="~/.deno/bin/deno"
    fi
fi

# Install dependencies on remote machine
print_info "Installing dependencies on remote machine (you may be prompted for password)..."
ssh $SSH_OPTS "$REMOTE_HOST" "cd $REMOTE_PATH && $DENO_CMD install --allow-scripts=npm:sqlite3"
print_info "Dependencies installed successfully"

# Get the remote username
REMOTE_USER=$(echo "$REMOTE_HOST" | cut -d'@' -f1)

# Create systemd service file
print_info "Creating systemd service file..."
cat > /tmp/loom-worker.service << EOF
[Unit]
Description=Loom Worker - Generic Compute Marketplace
After=network.target

[Service]
Type=simple
User=$REMOTE_USER
WorkingDirectory=$REMOTE_PATH
Environment="PATH=/home/$REMOTE_USER/.cargo/bin:/home/$REMOTE_USER/.deno/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart=/home/$REMOTE_USER/.deno/bin/deno run --allow-all --allow-scripts=npm:sqlite3 main.ts
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

# Security settings
NoNewPrivileges=true
ReadWritePaths=$REMOTE_PATH
ReadWritePaths=/tmp

[Install]
WantedBy=multi-user.target
EOF

# Copy systemd service file
print_info "Copying systemd service file (you may be prompted for password)..."
scp $SSH_OPTS /tmp/loom-worker.service "$REMOTE_HOST:/tmp/loom-worker.service"
rm /tmp/loom-worker.service

# Check if service is already installed
if ssh $SSH_OPTS "$REMOTE_HOST" "test -f /etc/systemd/system/loom-worker.service"; then
    print_info "Systemd service already exists"
    read -p "Do you want to update the service file? (y/N) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
        print_info "Updating systemd service file (you may be prompted for sudo password)..."
        ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo mv /tmp/loom-worker.service /etc/systemd/system/"
        ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo systemctl daemon-reload"
    else
        print_info "Skipping service file update"
        ssh $SSH_OPTS "$REMOTE_HOST" "rm /tmp/loom-worker.service"
    fi
    
    # Always restart the service after deployment
    print_info "Restarting service (you may be prompted for sudo password)..."
    ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo systemctl restart loom-worker"
    print_info "✅ Service restarted"
    echo ""
    print_info "Check logs with:"
    echo "  ssh $REMOTE_HOST 'sudo journalctl -u loom-worker -f'"
else
    print_warn "Systemd service not installed yet"
    read -p "Do you want to install and start the service now? (y/N) " -n 1 -r
    echo
    if [[ $REPLY =~ ^[Yy]$ ]]; then
        print_info "Installing systemd service (you may be prompted for sudo password)..."
        ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo mv /tmp/loom-worker.service /etc/systemd/system/"
        ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo systemctl daemon-reload"
        ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo systemctl enable loom-worker"
        ssh $SSH_OPTS -t "$REMOTE_HOST" "sudo systemctl start loom-worker"
        print_info "✅ Service installed and started"
        echo ""
        print_info "Check logs with:"
        echo "  ssh $REMOTE_HOST 'sudo journalctl -u loom-worker -f'"
    else
        print_info "Service file copied to /tmp/loom-worker.service"
        echo ""
        print_info "To install manually, run on remote machine:"
        echo "  sudo mv /tmp/loom-worker.service /etc/systemd/system/"
        echo "  sudo systemctl daemon-reload"
        echo "  sudo systemctl enable loom-worker"
        echo "  sudo systemctl start loom-worker"
    fi
fi

echo ""
print_info "✅ Deployment complete!"
echo ""
print_info "To run manually instead of using systemd:"
echo "  cd $REMOTE_PATH && deno run --allow-all main.ts"