#!/usr/bin/env bash
set -euo pipefail

# 2-way plugin sync & PreInvocation hook installer for Linux / CachyOS / macOS
# Usage:
#   ./scripts/sync-plugin-unix.sh [to-local|to-repo] [--skip-hook]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_DIR="$REPO_ROOT/plugins/tailscale-bridge"
DST_DIR="${HOME}/.gemini/config/plugins/tailscale-bridge"
HOOKS_JSON="${HOME}/.gemini/config/hooks.json"

DIRECTION="to-local"
SKIP_HOOK=0

for arg in "$@"; do
  case "$arg" in
    to-local|ToLocal) DIRECTION="to-local" ;;
    to-repo|ToRepo)   DIRECTION="to-repo" ;;
    --skip-hook|-SkipHook) SKIP_HOOK=1 ;;
    -h|--help)
      echo "Usage: $0 [to-local|to-repo] [--skip-hook]"
      exit 0
      ;;
    *)
      echo "[sync-plugin] Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

copy_clean_files() {
  local from="$1"
  local to="$2"
  mkdir -p "$to/bin" "$to/assets"
  for f in plugin.json mcp_config.json hooks.json policy.json; do
    if [ -f "$from/$f" ]; then
      cp -f "$from/$f" "$to/$f"
    fi
  done
  for f in "$from"/bin/*.mjs "$from"/bin/*.ps1; do
    [ -f "$f" ] && cp -f "$f" "$to/bin/$(basename "$f")"
  done
  for f in "$from"/assets/*; do
    [ -f "$f" ] && cp -f "$f" "$to/assets/$(basename "$f")"
  done
}

if [ "$DIRECTION" = "to-local" ]; then
  echo "[sync-plugin] Copying clean plugin files: $SRC_DIR -> $DST_DIR"
  copy_clean_files "$SRC_DIR" "$DST_DIR"
  chmod +x "$DST_DIR/bin/"*.mjs 2>/dev/null || true

  if [ "$SKIP_HOOK" -eq 0 ]; then
    if ! command -v node >/dev/null 2>&1; then
      echo "[sync-plugin] Warning: 'node' not found; skipped registering PreInvocation hook." >&2
    else
      HOOK_SCRIPT="$DST_DIR/bin/sync_context_hook.mjs"
      HOOKS_JSON="$HOOKS_JSON" HOOK_SCRIPT="$HOOK_SCRIPT" node - <<'EOF'
const fs = require("node:fs");
const path = require("node:path");
const hooksPath = process.env.HOOKS_JSON;
const hookScript = process.env.HOOK_SCRIPT;
fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
let hooks = [];
try {
  const parsed = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  if (Array.isArray(parsed)) hooks = parsed;
} catch {}
const entry = {
  id: "gemini-web-context-sync",
  event: "PreInvocation",
  command: "node",
  args: [hookScript],
};
const idx = hooks.findIndex((h) => h && h.id === entry.id);
if (idx >= 0) hooks[idx] = entry;
else hooks.push(entry);
fs.writeFileSync(hooksPath, JSON.stringify(hooks, null, 2) + "\n", "utf8");
console.log("[sync-plugin] Registered PreInvocation hook in", hooksPath);
EOF
    fi
  fi
  echo "[sync-plugin] Done (to-local)."
else
  echo "[sync-plugin] Syncing clean plugin sources back to repo: $DST_DIR -> $SRC_DIR"
  copy_clean_files "$DST_DIR" "$SRC_DIR"
  echo "[sync-plugin] Done (to-repo)."
fi
