#!/bin/bash

# Loom Worker Build Script
# Compiles the worker into standalone executables for multiple platforms

set -e

echo "Building Loom Worker executables..."
echo ""

mkdir -p build

COMPILE_ARGS="--allow-all --no-check --include config.example.yml"

echo "Building for Linux x86_64..."
deno compile $COMPILE_ARGS \
  --output build/loom-worker-linux-x64 \
  --target x86_64-unknown-linux-gnu \
  main.ts

echo "Building for Linux ARM64..."
deno compile $COMPILE_ARGS \
  --output build/loom-worker-linux-arm64 \
  --target aarch64-unknown-linux-gnu \
  main.ts

echo "Building for macOS x86_64..."
deno compile $COMPILE_ARGS \
  --output build/loom-worker-macos-x64 \
  --target x86_64-apple-darwin \
  main.ts

echo "Building for macOS ARM64..."
deno compile $COMPILE_ARGS \
  --output build/loom-worker-macos-arm64 \
  --target aarch64-apple-darwin \
  main.ts

echo ""
echo "Build complete!"
ls -lh build/
