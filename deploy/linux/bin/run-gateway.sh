#!/usr/bin/env bash
# Claw Studio - start the independent OpenClaw gateway on Linux (28816).
set -euo pipefail
R="${CS_RUNTIME:-/opt/claw-runtime}"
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

export OPENCLAW_STATE_DIR="$STATE"
export OPENCLAW_CONFIG_PATH="${OPENCLAW_CONFIG_PATH:-$STATE/openclaw.json}"
export npm_config_cache="${npm_config_cache:-$R/.npm-cache}"
export GSK_NO_AUTO_UPDATE=1
export PATH="$R/node/bin:$R/node:$PATH"

NODE="$R/node/bin/node"
[ -x "$NODE" ] || NODE="$R/node/node"
[ -x "$NODE" ] || NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "node binary not found under $R/node" >&2; exit 1; }
OC="$R/openclaw/node_modules/openclaw/openclaw.mjs"
[ -f "$OC" ] || { echo "openclaw gateway entry not found: $OC" >&2; exit 1; }
PORT="${CS_OPENCLAW_PORT:-28816}"
exec "$NODE" "$OC" gateway run --port "$PORT"
