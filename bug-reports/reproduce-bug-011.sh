#!/bin/bash

# Reproduction script for BUG-011: Race Condition in CodNode.stop()
# This script automates the steps to reproduce the dangling process bug.

set -e

REPO_URL="https://github.com/Pinchloaf/compute-on-demand-mainnet.git"
COMMIT="53cdae4"
WORKDIR="/tmp/compute-on-demand-bug-repro"

# Clean up any previous run
rm -rf "$WORKDIR"
mkdir -p "$WORKDIR"
cd "$WORKDIR"

echo "[1/5] Cloning repository..."
git clone "$REPO_URL" .
git checkout "$COMMIT"

echo "[2/5] Installing dependencies..."
npm install

echo "[3/5] Starting local Hardhat node..."
npx hardhat node &
HARDHAT_PID=$!
sleep 5

echo "[4/5] Starting Compute on Demand node..."
node src/index.js --network localhost &
COD_PID=$!

echo "[5/5] Stopping node immediately to trigger race condition..."
sleep 1
kill -INT $COD_PID 2>/dev/null || true
sleep 2

echo "Checking for dangling processes..."
DANGLING=$(ps aux | grep "node src/index" | grep -v grep | awk '{print $2}')
if [ -n "$DANGLING" ]; then
    echo "BUG CONFIRMED: Dangling process(es) found: $DANGLING"
    echo "Killing dangling processes..."
    kill -9 $DANGLING 2>/dev/null || true
    exit 1
else
    echo "No dangling processes found. Bug may not be present or environment differs."
fi

# Cleanup
kill $HARDHAT_PID 2>/dev/null || true
echo "Done."