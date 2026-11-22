# 启动独立的 OpenClaw 2026.11.6 网关（端口 28816），与 Genspark Claw 完全隔离
$R = 'D:\claw-runtime'
$env:PATH = "$R\node;$R\gsk\node_modules\.bin;$env:PATH"
$env:OPENCLAW_STATE_DIR = "$R\state"
$env:OPENCLAW_CONFIG_PATH = "$R\state\openclaw.json"
$env:npm_config_cache = "$R\.npm-cache"
$env:GSK_NO_AUTO_UPDATE = '1'
foreach ($l in Get-Content "$R\state\.env") { if ($l -match '^([^=]+)=(.*)$') { Set-Item "env:$($Matches[1])" $Matches[2] } }
$oc = "$R\openclaw\node_modules\openclaw\openclaw.mjs"
if ($args[0] -eq 'cli') { & "$R\node\node.exe" $oc @($args | Select-Object -Skip 1); exit $LASTEXITCODE }
& "$R\node\node.exe" $oc gateway run --port 28816 *>> "$R\gateway.log"
