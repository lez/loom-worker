#!/bin/bash

# Loom Worker Build Script
# Compiles the worker into standalone executables for multiple platforms

set -e

echo "🔨 Building Loom Worker executables..."
echo ""

# Create build directory
mkdir -p build

# Build for Linux x86_64
echo "📦 Building for Linux x86_64..."
deno compile \
  --allow-all \
  --no-check \
  --output build/loom-worker-linux-x64 \
  --target x86_64-unknown-linux-gnu \
  main.ts

# Build for Linux ARM64
echo "📦 Building for Linux ARM64..."
deno compile \
  --allow-all \
  --no-check \
  --output build/loom-worker-linux-arm64 \
  --target aarch64-unknown-linux-gnu \
  main.ts

# Build for macOS x86_64
echo "📦 Building for macOS x86_64..."
deno compile \
  --allow-all \
  --no-check \
  --output build/loom-worker-macos-x64 \
  --target x86_64-apple-darwin \
  main.ts

# Build for macOS ARM64 (Apple Silicon)
echo "📦 Building for macOS ARM64..."
deno compile \
  --allow-all \
  --no-check \
  --output build/loom-worker-macos-arm64 \
  --target aarch64-apple-darwin \
  main.ts

# Build for Windows x86_64
echo "📦 Building for Windows x86_64..."
deno compile \
  --allow-all \
  --no-check \
  --output build/loom-worker-windows-x64.exe \
  --target x86_64-pc-windows-msvc \
  main.ts

echo ""
echo "✅ Build complete! Executables are in the build/ directory:"
ls -lh build/

echo ""
echo "📋 Next steps:"
echo "1. Copy the appropriate executable to your remote machine"
echo "2. Create a .env file with your configuration"
echo "3. Run the executable: ./loom-worker-linux-x64"