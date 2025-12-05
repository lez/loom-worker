# Loom Worker Deployment Guide

This guide explains how to easily pack and ship the loom-worker to a remote machine using Deno's compilation feature.

## Overview

The loom-worker can be compiled into a **single standalone executable** that includes all dependencies. This makes deployment extremely simple - just copy one file to your remote machine and run it.

## Quick Start

### 1. Build the Executable

```bash
cd loom-worker
./build.sh
```

This creates executables for multiple platforms in the `build/` directory:
- `loom-worker-linux-x64` - Linux x86_64
- `loom-worker-linux-arm64` - Linux ARM64  
- `loom-worker-macos-x64` - macOS Intel
- `loom-worker-macos-arm64` - macOS Apple Silicon
- `loom-worker-windows-x64.exe` - Windows

### 2. Deploy to Remote Machine

```bash
./deploy.sh user@remote-host linux-x64 /opt/loom-worker
```

This script will:
- Copy the binary to the remote machine
- Make it executable
- Optionally copy your `.env` file
- Create a systemd service file

### 3. Configure on Remote Machine

SSH into your remote machine and create/edit the `.env` file:

```bash
ssh user@remote-host
cd /opt/loom-worker
nano .env
```

Required configuration:
```bash
# Nostr Configuration
NOSTR_PRIVATE_KEY=nsec1...
NOSTR_RELAYS=wss://relay.damus.io,wss://relay.nostr.band

# Cashu Configuration  
CASHU_MINT_URL=https://mint.example.com

# Blossom Configuration
BLOSSOM_SERVER_URL=https://blossom.example.com
BLOSSOM_AUTH_KEY=your_auth_key

# Worker Configuration
MAX_CONCURRENT_JOBS=3
PRICE_PER_SECOND=10
```

### 4. Run the Worker

**Option A: Run Directly**
```bash
./loom-worker
```

**Option B: Run as Systemd Service** (recommended for production)
```bash
sudo mv /tmp/loom-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable loom-worker
sudo systemctl start loom-worker
```

Check logs:
```bash
sudo journalctl -u loom-worker -f
```

## Manual Deployment

If you prefer manual deployment:

### 1. Build for your target platform

```bash
deno compile \
  --allow-all \
  --no-check \
  --output loom-worker \
  --target x86_64-unknown-linux-gnu \
  main.ts
```

### 2. Copy to remote machine

```bash
scp loom-worker user@remote-host:/opt/loom-worker/
```

### 3. Make executable and run

```bash
ssh user@remote-host
chmod +x /opt/loom-worker/loom-worker
cd /opt/loom-worker
./loom-worker
```

## Docker Deployment

Alternatively, you can use Docker:

### Build Docker Image

```bash
docker build -t loom-worker .
```

### Run with Docker

```bash
docker run -d \
  --name loom-worker \
  --env-file .env \
  -v $(pwd)/data:/app/data \
  loom-worker
```

### Run with Docker Compose

Create `docker-compose.yml`:

```yaml
version: '3.8'
services:
  loom-worker:
    build: .
    env_file: .env
    volumes:
      - ./data:/app/data
    restart: unless-stopped
```

Run:
```bash
docker-compose up -d
```

## Advantages of Compiled Executable

✅ **Single file** - No need to install Deno on remote machine  
✅ **All dependencies included** - No npm/deno install needed  
✅ **Fast startup** - No compilation at runtime  
✅ **Easy updates** - Just replace the binary  
✅ **Cross-platform** - Build for any platform from any platform

## Troubleshooting

### Binary won't run
- Ensure it's executable: `chmod +x loom-worker`
- Check architecture matches: `uname -m`
- Verify no missing system libraries: `ldd loom-worker`

### Worker won't start
- Check `.env` file exists and is properly formatted
- Verify `NOSTR_PRIVATE_KEY` is in nsec format
- Ensure `CASHU_MINT_URL` is accessible
- Check logs for specific errors

### Permission denied
- Run with appropriate user permissions
- For systemd, adjust `User=` in service file
- Ensure data directory is writable

## Security Notes

- Keep your `.env` file secure (contains private keys)
- Use a dedicated user account for the worker
- Consider using systemd's security features (see deploy.sh)
- Regularly update the worker binary

## Support

For issues and questions, refer to the main README.md or contact via Nostr.