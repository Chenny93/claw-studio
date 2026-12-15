#!/usr/bin/env bash
# Claw Studio Linux installer (Alibaba Cloud Linux 4 LTS / systemd user services under dedicated user 'claw').
# Run as root from the unpacked Claw Studio repo, after /opt/claw-runtime is populated.
set -euo pipefail

CLAW_USER="${CLAW_USER:-claw}"
RUNTIME="${CS_RUNTIME:-/opt/claw-runtime}"
STUDIO="${CLAW_STUDIO_HOME:-/opt/claw-studio}"
DATA="${CLAW_STUDIO_DATA_DIR:-/var/lib/claw-studio}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC_DIR="${REPO_DIR}/src"

log() { printf '[claw-install] %s\n' "$*"; }
die() { printf '[claw-install] ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "must run as root (ssh root@... or sudo -i)"
command -v systemctl >/dev/null 2>&1 || die "systemd is required"
[ -f "$SRC_DIR/server.js" ] || die "server.js not found at $SRC_DIR (run install.sh from the repo)"
if [ ! -x "$RUNTIME/node/bin/node" ] && [ ! -x "$RUNTIME/node/node" ]; then
  die "Node runtime not found under $RUNTIME/node (copy runtime first; see docs/linux-migration.md)"
fi

if ! id "$CLAW_USER" >/dev/null 2>&1; then
  log "creating user $CLAW_USER"
  useradd --create-home --shell /bin/bash "$CLAW_USER"
fi

log "creating directories"
mkdir -p "$STUDIO" "$RUNTIME/bin" "$RUNTIME/state" "$DATA" "$RUNTIME/logs"

if [ "$REPO_DIR" != "$STUDIO" ]; then
  log "copying Claw Studio source -> $STUDIO"
  for item in src docs deploy skills README.md LICENSE; do
    if [ -e "$REPO_DIR/$item" ]; then cp -a "$REPO_DIR/$item" "$STUDIO/"; fi
  done
fi
install -m 0755 "$STUDIO/deploy/linux/bin/run-gateway.sh" "$RUNTIME/bin/run-gateway.sh"
install -m 0755 "$STUDIO/deploy/linux/bin/run-studio.sh" "$RUNTIME/bin/run-studio.sh"

log "setting ownership and permissions"
chown -R "$CLAW_USER:$CLAW_USER" "$STUDIO" "$RUNTIME" "$DATA"
[ -f "$RUNTIME/state/.env" ] && chmod 600 "$RUNTIME/state/.env"
chmod 750 "$RUNTIME/state" "$DATA"
chmod -R go-w "$STUDIO" "$RUNTIME/state" "$DATA"
for d in "$RUNTIME/state/credentials" "$RUNTIME/state/client" "$RUNTIME/state/control"; do [ -d "$d" ] && chmod 700 "$d"; done

UNIT_DIR="/home/$CLAW_USER/.config/systemd/user"
mkdir -p "$UNIT_DIR"
install -m 0644 "$STUDIO/deploy/linux/systemd/claw-gateway.service" "$UNIT_DIR/claw-gateway.service"
install -m 0644 "$STUDIO/deploy/linux/systemd/claw-studio.service" "$UNIT_DIR/claw-studio.service"
chown -R "$CLAW_USER:$CLAW_USER" "/home/$CLAW_USER/.config"

log "enabling linger"
loginctl enable-linger "$CLAW_USER" >/dev/null 2>&1 || log "warning: loginctl enable-linger failed; run it manually"
UID_NUM="$(id -u "$CLAW_USER")"
export XDG_RUNTIME_DIR="/run/user/$UID_NUM"
export DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$UID_NUM/bus"
if ! runuser -u "$CLAW_USER" -- env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" systemctl --user daemon-reload; then
  log "starting user manager for $CLAW_USER"
  systemctl start "user@${UID_NUM}.service" || true
  sleep 2
  runuser -u "$CLAW_USER" -- env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" systemctl --user daemon-reload
fi
runuser -u "$CLAW_USER" -- env XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" DBUS_SESSION_BUS_ADDRESS="$DBUS_SESSION_BUS_ADDRESS" systemctl --user enable --now claw-gateway.service claw-studio.service

log "done"
log "status:  runuser -u $CLAW_USER -- env XDG_RUNTIME_DIR=/run/user/$UID_NUM systemctl --user status claw-gateway.service claw-studio.service"
log "logs:    runuser -u $CLAW_USER -- env XDG_RUNTIME_DIR=/run/user/$UID_NUM journalctl --user -u claw-gateway.service -u claw-studio.service -f"
log "UI:      http://127.0.0.1:28900 (use SSH tunnel, Tailscale or Cloudflare Tunnel; do not expose publicly)"
