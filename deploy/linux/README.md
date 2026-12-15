# Claw Studio - Linux deployment (Alibaba Cloud Linux 4 LTS)

Quick start (run as root on the ECS; full runbook in `docs/linux-migration.md`):

1. Ensure `/opt/claw-runtime/node/bin/node` exists (Node.js 24 Linux x64).
2. Upload runtime data/source to `/opt/claw-runtime` and repo to `/opt/claw-studio`.
3. Reinstall Linux dependencies in `openclaw/`, `connector/`, `dsh/` (do not copy Windows node_modules).
4. Set `"backend":"new"` in `/var/lib/claw-studio/settings.json`.
5. `bash /opt/claw-studio/deploy/linux/install.sh`
6. Verify:
   - `curl -s http://127.0.0.1:28816/health`
   - `curl -s http://127.0.0.1:28900/api/ping`
   - `curl -s 'http://127.0.0.1:28900/api/backends?backend=new'`

Services (systemd --user under user `claw`, lingering enabled):
- `claw-gateway.service` -> `/opt/claw-runtime/bin/run-gateway.sh` (127.0.0.1:28816)
- `claw-studio.service` -> `/opt/claw-runtime/bin/run-studio.sh` -> `src/supervise.js` (127.0.0.1:28900)
