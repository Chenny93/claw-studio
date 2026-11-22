# Optional backend: official OpenClaw (latest)

Claw Studio can talk to **two backends** and switch between them from the sidebar ("后端 / Backend"):

| Backend | What it is |
|---|---|
| Genspark Claw | The OpenClaw bundled inside the Genspark Claw desktop app (default) |
| Official OpenClaw | A separately installed, up-to-date OpenClaw gateway on port 28816 |

The two never share processes, config, sessions, or ports. Deleting the runtime folder fully reverts.

## Setup (Windows)

1. Install Node.js **≥ 24.16** into `D:\claw-runtime\node` (verify the SHA256 against nodejs.org).
2. `npm install --prefix D:\claw-runtime\openclaw openclaw@latest`
3. Optional: `npm install --prefix D:\claw-runtime\gsk @genspark/cli@latest`
4. Connector: copy `gw-new.mjs` and `connector-package.json` (as `package.json`) into `D:\claw-runtime\connector`, then
   `npm install --save-exact @openclaw/gateway-client@<gateway version> @openclaw/gateway-protocol@<gateway version>`
5. `node mkconfig.js` creates `D:\claw-runtime\state\openclaw.json` (secrets go to `state\.env`, never into the config).
   It reuses the model provider already configured in your Genspark Claw. Check that provider's terms before using it outside its own client.
6. Start the gateway: `powershell -File run-gateway.ps1`. The first start takes about one minute.
7. In Claw Studio, choose **Backend → Official OpenClaw**. The first connection creates a device-pairing request.
   Approve it **yourself** on this machine with `run-gateway.ps1 cli devices list` / `devices approve <id>`.
   (Loopback connections may be auto-approved.)

Set `CS_RUNTIME` if you use a folder other than `D:\claw-runtime`.

## Status

Supported on the new backend: session list, transcript (with folded tool calls), sending and streaming replies, model switch, stop, skills list, cron list, and exec-approval resolve.
Not yet supported: per-turn cost breakdown, sub-agent panel, and pending-approval listing.
