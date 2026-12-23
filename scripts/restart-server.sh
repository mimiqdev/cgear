#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "[mmq-studio] Building release mmq-server (offline)..."
cargo build --release --offline --bin mmq-server

if command -v nsh >/dev/null 2>&1; then
  echo "[mmq-studio] Packaging NSH Web UI..."
  nsh package . --target web -o .nsh/out/web
fi

if systemctl --user list-unit-files mmq-server.service >/dev/null 2>&1; then
  echo "[mmq-studio] Restarting mmq-server.service via systemd --user (detached)..."
  # Use --no-block so even an agent running inside mmq-server triggers a clean restart.
  systemctl --user restart --no-block mmq-server.service
else
  echo "[mmq-studio] mmq-server.service not installed; skipping systemd restart."
fi
