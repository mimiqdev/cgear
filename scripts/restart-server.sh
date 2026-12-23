#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "[C-Gear] Building release cgear (offline)..."
cargo build --release --offline --bin cgear

if command -v nsh >/dev/null 2>&1; then
  echo "[c-gear] Packaging NSH Web UI..."
  nsh package . --target web -o .nsh/out/web
fi

if systemctl --user list-unit-files cgear.service >/dev/null 2>&1; then
  echo "[c-gear] Restarting cgear.service via systemd --user (detached)..."
  # Use --no-block so even an agent running inside cgear triggers a clean restart.
  systemctl --user restart --no-block cgear.service
else
  echo "[c-gear] cgear.service not installed; skipping systemd restart."
fi
