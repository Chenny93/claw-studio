#!/usr/bin/env bash
# Claw Studio - start the web UI server via supervise.js on Linux (28900).
set -euo pipefail
R="${CS_RUNTIME:-/opt/claw-runtime}"
DATA="${CLAW_STUDIO_DATA_DIR:-/var/lib/claw-studio}"
STATE="${OPENCLAW_STATE_DIR:-$R/state}"
ENV_FILE="${CLAW_ENV_FILE:-$STATE/.env}"

if [ -f "$ENV_FILE" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue;; esac
    case "$line" in *=*) ;; *) continue;; esac
    key="${line%%=*}"; val="${line#*=}"
    case "$key" in [A-Za-z_][A-Za-z0-9_]*) export "$key=$val";; esac
  done < "$ENV_FILE"
fi

export CS_RUNTIME="$R"
export CLAW_STATE_DIR="$STATE"
export CLAW_STUDIO_DATA_DIR="$DATA"
export CLAW_STUDIO_PORT="${CLAW_STUDIO_PORT:-28900}"
export CS_PORT="$CLAW_STUDIO_PORT"
export CS_OPENCLAW_PORT="${CS_OPENCLAW_PORT:-28816}"
if [ -z "${DSH_BIN:-}" ] && [ -f "$R/dsh-pkg/node_modules/@deepseek-ai/dsh/lib/bin.js" ]; then export DSH_BIN="$R/dsh-pkg/node_modules/@deepseek-ai/dsh/lib/bin.js"; fi
unset CLAW_GW_PORT || true
export PATH="$R/node/bin:$R/node:$PATH"

NODE="$R/node/bin/node"
[ -x "$NODE" ] || NODE="$R/node/node"
[ -x "$NODE" ] || NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node binary not found under $R/node" >&2; exit 1; }
APP="${CLAW_STUDIO_HOME:-/opt/claw-studio}/src"
[ -f "$APP/supervise.js" ] || { echo "supervise.js not found: $APP" >&2; exit 1; }
mkdir -p "$DATA"
cd "$APP"
exec "$NODE" supervise.js
