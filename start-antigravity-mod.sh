#!/usr/bin/env bash
set -euo pipefail

# Cross-distro Linux / CachyOS / macOS launcher for Antigravity Custom Theme + Tailscale Bridge Mod
# Usage:
#   ./start-antigravity-mod.sh [workspace_dir]
#   ./start-antigravity-mod.sh --install-desktop   # Creates ~/.local/share/applications/antigravity-mod.desktop

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$SCRIPT_DIR"
DAEMON_BIN="$REPO_ROOT/target/release/agy-theme-daemon"
CLI_BIN="$REPO_ROOT/target/release/agy-theme"
BRIDGE_SERVER="${HOME}/.gemini/config/plugins/tailscale-bridge/bin/server.mjs"

if [ "${1:-}" = "--install-desktop" ]; then
  DESKTOP_DIR="${HOME}/.local/share/applications"
  DESKTOP_FILE="${DESKTOP_DIR}/antigravity-mod.desktop"
  ICON_PATH="$REPO_ROOT/themes/assets/agy-icon-color.png"
  mkdir -p "$DESKTOP_DIR"
  cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=Antigravity (Gemini Web Mod)
Comment=Launch Antigravity with Tawa Theme Engine and Gemini Web Bridge
Exec="${REPO_ROOT}/start-antigravity-mod.sh" %F
Icon=${ICON_PATH}
Terminal=false
Categories=Development;IDE;
StartupNotify=true
EOF
  chmod +x "$REPO_ROOT/start-antigravity-mod.sh" "$DESKTOP_FILE"
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DESKTOP_DIR" >/dev/null 2>&1 || true
  echo "[launcher] Installed desktop entry: $DESKTOP_FILE"
  exit 0
fi

# Resolve workspace dynamically (arg -> AGY_WORKSPACE_DIR -> current dir if valid)
if [ -n "${1:-}" ] && [ -d "${1:-}" ]; then
  export AGY_WORKSPACE_DIR="$(cd "$1" && pwd)"
elif [ -z "${AGY_WORKSPACE_DIR:-}" ]; then
  export AGY_WORKSPACE_DIR="$(pwd)"
fi

# 1. Build Rust binaries & payload if missing
if [ ! -x "$DAEMON_BIN" ] || [ ! -x "$CLI_BIN" ]; then
  if command -v cargo >/dev/null 2>&1; then
    echo "[launcher] Building Rust release binaries..."
    (cd "$REPO_ROOT" && cargo build --release)
  else
    echo "[launcher] Error: $DAEMON_BIN missing and 'cargo' not found." >&2
    exit 1
  fi
fi

if [ ! -f "$REPO_ROOT/dist/theme_payload.js" ]; then
  "$CLI_BIN" --root "$REPO_ROOT" build
fi

# 2. Ensure plugin is installed locally
if [ ! -f "$BRIDGE_SERVER" ]; then
  bash "$REPO_ROOT/scripts/sync-plugin-unix.sh" to-local
fi

# 3. Start Rust Theme Daemon (skip if already running)
if ! "$CLI_BIN" --root "$REPO_ROOT" status 2>/dev/null | grep -q "RUNNING"; then
  "$CLI_BIN" --root "$REPO_ROOT" start >/dev/null 2>&1 || nohup "$DAEMON_BIN" --root "$REPO_ROOT" >/dev/null 2>&1 &
fi

# 4. Start Tailscale Bridge daemon on 127.0.0.1:8788 (server.mjs safely exits if port 8788 is already healthy)
if command -v node >/dev/null 2>&1; then
  nohup node "$BRIDGE_SERVER" --daemon >/dev/null 2>&1 &
else
  echo "[launcher] Warning: 'node' not found in PATH; Tailscale Bridge not started." >&2
fi

# 5. Locate and launch Antigravity with --remote-debugging-port=0
find_antigravity() {
  if [ -n "${AGY_BIN:-}" ] && [ -x "$AGY_BIN" ]; then
    echo "$AGY_BIN"
    return 0
  fi
  for candidate in \
    "$(command -v antigravity 2>/dev/null || true)" \
    "/usr/bin/antigravity" \
    "/usr/local/bin/antigravity" \
    "/opt/antigravity/antigravity" \
    "/opt/Antigravity/antigravity" \
    "${HOME}/.local/bin/antigravity" \
    "/Applications/Antigravity.app/Contents/MacOS/Antigravity"; do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

AGY_EXE="$(find_antigravity || true)"
if [ -z "$AGY_EXE" ]; then
  echo "[launcher] Theme daemon & Bridge started, but 'antigravity' executable was not found in PATH." >&2
  echo "[launcher] Set AGY_BIN=/path/to/antigravity or launch Antigravity manually with --remote-debugging-port=0" >&2
  exit 0
fi

exec "$AGY_EXE" --remote-debugging-port=0 "$@"
