# Claw Studio 启动器（独立模式优先：DeepSeek Harness + 独立官方 OpenClaw，无需打开 Genspark Claw）
# 1) 独立 OpenClaw 网关（28816）没开 → 无窗口后台拉起（conhost --headless）
# 2) 仅当 settings.json 显式配置 startGenspark=true 且 backend=genspark 时，才后台尝试启动 Genspark Claw（且超时不阻塞）
# 3) Claw Studio 服务（28900）没开 → 用独立 Node + supervise.js 守护启动
# 4) 用 Edge / Chrome 的 --app 模式打开独立窗口（CS_NO_WINDOW=1 时跳过开窗，供自动化自检）
$ErrorActionPreference = 'SilentlyContinue'
$Root   = Split-Path -Parent $PSScriptRoot
$UiPort = if ($env:CLAW_STUDIO_PORT) { [int]$env:CLAW_STUDIO_PORT } else { 28900 }
$Url    = "http://127.0.0.1:$UiPort/"
$DataDir = Join-Path $env:LOCALAPPDATA 'ClawStudio'
$Log = Join-Path $DataDir 'launch.log'
New-Item -ItemType Directory -Force $DataDir | Out-Null
function L($m) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m" | Add-Content -Encoding UTF8 $Log }
function PortUp($p) { [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue) }

$Settings = $null
try { $Settings = Get-Content (Join-Path $DataDir 'settings.json') -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
$PrefBe = if ($env:CS_BACKEND) { $env:CS_BACKEND } elseif ($Settings -and $Settings.backend) { [string]$Settings.backend } else { 'new' }
$WantGenspark = [bool]($Settings -and $Settings.startGenspark -eq $true -and $PrefBe -eq 'genspark')

$ClawRoot = Join-Path $env:APPDATA 'Genspark Claw'
if ($WantGenspark) {
$StateDir = $env:CLAW_STATE_DIR
if (-not $StateDir) {
  $StateDir = Get-ChildItem (Join-Path $ClawRoot 'users') -Directory -ErrorAction SilentlyContinue |
    Where-Object { Test-Path (Join-Path $_.FullName 'openclaw.json') } |
    Sort-Object { (Get-Item (Join-Path $_.FullName 'openclaw.json')).LastWriteTime } -Descending | Select-Object -First 1 -ExpandProperty FullName
}
$GwPort = if ($env:CLAW_GW_PORT) { [int]$env:CLAW_GW_PORT } else { 28815 }
$ClawExe = $env:CLAW_EXE
if ($StateDir) {
  try { $g = Get-Content (Join-Path $StateDir 'genclaw.json') -Raw | ConvertFrom-Json; if (-not $env:CLAW_GW_PORT -and $g.port) { $GwPort = $g.port }; if (-not $ClawExe -and $g.cli.nodeBinary) { $ClawExe = $g.cli.nodeBinary } } catch {}
}
if (-not $ClawExe -or -not (Test-Path $ClawExe)) {
  $c = Get-ChildItem "$env:LOCALAPPDATA\Programs", "$env:ProgramFiles", "${env:ProgramFiles(x86)}", 'D:\software' -Filter 'Genspark Claw.exe' -Recurse -Depth 3 -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($c) { $ClawExe = $c.FullName }
}
} else { $ClawExe = $null }
$RuntimeDir = if ($env:CS_RUNTIME) { $env:CS_RUNTIME } else { 'D:\claw-runtime' }
$IndepNode = (@($env:CLAW_STUDIO_NODE, (Join-Path $RuntimeDir 'node\node.exe')) + @((Get-Command node.exe -ErrorAction SilentlyContinue).Source)) |
  Where-Object { $_ -and (Test-Path $_) -and ($_ -notlike '*Genspark Claw*') } | Select-Object -First 1

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$splash = $null
function Show-Splash($text) {
  if ($env:CS_NO_WINDOW -eq '1') { return }
  if (-not $script:splash) {
    $f = New-Object Windows.Forms.Form
    $f.FormBorderStyle = 'None'; $f.StartPosition = 'CenterScreen'; $f.Size = New-Object Drawing.Size(380, 128)
    $f.BackColor = [Drawing.Color]::FromArgb(23, 23, 28); $f.TopMost = $true; $f.ShowInTaskbar = $false
    $ico = Join-Path $PSScriptRoot 'icon.ico'; if (Test-Path $ico) { $f.Icon = New-Object Drawing.Icon($ico) }
    $pb = New-Object Windows.Forms.PictureBox; $pb.Size = New-Object Drawing.Size(56, 56); $pb.Location = New-Object Drawing.Point(22, 34)
    $pb.SizeMode = 'Zoom'; $png = Join-Path $PSScriptRoot 'icon_192.png'; if (Test-Path $png) { $pb.Image = [Drawing.Image]::FromFile($png) }
    $t1 = New-Object Windows.Forms.Label; $t1.Text = 'Claw Studio'; $t1.ForeColor = 'White'; $t1.Font = New-Object Drawing.Font('Segoe UI Semibold', 13)
    $t1.Location = New-Object Drawing.Point(92, 28); $t1.AutoSize = $true
    $t2 = New-Object Windows.Forms.Label; $t2.ForeColor = [Drawing.Color]::FromArgb(160, 160, 175); $t2.Font = New-Object Drawing.Font('Microsoft YaHei UI', 9.5)
    $t2.Location = New-Object Drawing.Point(94, 60); $t2.Size = New-Object Drawing.Size(270, 50)
    $f.Controls.AddRange(@($pb, $t1, $t2)); $f.Tag = $t2; $f.Show(); $script:splash = $f
  }
  $script:splash.Tag.Text = $text; [Windows.Forms.Application]::DoEvents()
}
function Close-Splash { if ($script:splash) { $script:splash.Close(); $script:splash = $null } }
function Fail($msg) { Close-Splash; if ($env:CS_NO_WINDOW -ne '1') { [Windows.Forms.MessageBox]::Show($msg, 'Claw Studio', 'OK', 'Warning') | Out-Null }; L "FAIL $msg"; exit 1 }

L "launch start backend=$PrefBe wantGenspark=$WantGenspark node=$IndepNode runtime=$RuntimeDir"
if (-not $IndepNode -and (-not $ClawExe -or -not (Test-Path $ClawExe))) {
  Fail "未找到独立 Node.js（$RuntimeDir\node\node.exe），也未找到 Genspark Claw.exe。"
}

# ---------- 1. 独立 OpenClaw 网关（端口 28816，无窗口后台启动） ----------
$IndepGw = if ($env:CLAW_INDEP_GW_SCRIPT) { $env:CLAW_INDEP_GW_SCRIPT } else { Join-Path $RuntimeDir 'run-gateway.ps1' }
$IndepPort = if ($env:CS_OPENCLAW_PORT) { [int]$env:CS_OPENCLAW_PORT } else { 28816 }
if ((Test-Path $IndepGw) -and -not (PortUp $IndepPort)) {
  Show-Splash '正在启动独立 OpenClaw 网关…'
  Start-Process -FilePath "$env:SystemRoot\System32\conhost.exe" -ArgumentList '--headless',"$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe",'-NoProfile','-ExecutionPolicy','Bypass','-File',"`"$IndepGw`"" -WindowStyle Hidden
  L "started independent gateway: $IndepGw"
  if ($PrefBe -eq 'new') {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while (-not (PortUp $IndepPort) -and $sw.Elapsed.TotalSeconds -lt 35) {
      Start-Sleep -Milliseconds 350
      Show-Splash ("正在启动独立 OpenClaw 网关… {0} 秒" -f [int]$sw.Elapsed.TotalSeconds)
    }
    L ("independent gateway port 28816 up=" + (PortUp $IndepPort) + " after " + [int]$sw.Elapsed.TotalSeconds + "s")
  }
}

# ---------- 1b. 可选启动 Genspark Claw（默认关闭；超时也不阻塞独立模式） ----------
if ($WantGenspark -and $ClawExe -and (Test-Path $ClawExe) -and -not (PortUp $GwPort)) {
  Show-Splash '正在后台启动 Genspark Claw…'
  if (-not (Get-Process 'Genspark Claw' -ErrorAction SilentlyContinue)) { Start-Process -FilePath $ClawExe -WindowStyle Minimized; L 'started genspark claw (opt-in)' }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while (-not (PortUp $GwPort) -and $sw.Elapsed.TotalSeconds -lt 45) {
    Start-Sleep -Milliseconds 400
    Show-Splash ("正在后台启动 Genspark Claw… {0} 秒" -f [int]$sw.Elapsed.TotalSeconds)
  }
  L ("genspark port $GwPort up=" + (PortUp $GwPort))
}

# ---------- 2. Claw Studio 服务（28900） ----------
if (-not (PortUp $UiPort)) {
  Show-Splash '正在启动 Claw Studio 服务…'
  if ($ClawExe -and (Test-Path $ClawExe)) { $env:GENCLAW_ELECTRON_BIN = $ClawExe }
  $env:CLAW_STUDIO_PORT = [string]$UiPort
  $env:CS_PORT = [string]$UiPort
  if ($IndepNode) {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    Start-Process -FilePath $IndepNode -ArgumentList 'supervise.js' -WorkingDirectory $Root -WindowStyle Hidden
    L "started ui server via supervisor: $IndepNode (cwd=$Root)"
  } else {
    $env:ELECTRON_RUN_AS_NODE = '1'
    $compat = Join-Path $ClawRoot 'bin\electron-compat.js'
    $nodeArgs = @(); if (Test-Path $compat) { $nodeArgs += '--require', ('"' + $compat + '"') }; $nodeArgs += 'server.js'
    Start-Process -FilePath $ClawExe -ArgumentList $nodeArgs -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardError (Join-Path $DataDir 'server.err.log') -RedirectStandardOutput (Join-Path $DataDir 'server.out.log')
    L "started ui server via $ClawExe"
  }
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while (-not (PortUp $UiPort) -and $sw.Elapsed.TotalSeconds -lt 30) { Start-Sleep -Milliseconds 250 }
  if (-not (PortUp $UiPort)) { Fail ("Claw Studio 服务启动失败。`n日志：" + (Join-Path $DataDir 'server.err.log')) }
  L "ui up on $UiPort"
}

# ---------- 3. 独立应用窗口 ----------
if ($env:CS_NO_WINDOW -eq '1') { Close-Splash; L 'done (headless check)'; exit 0 }
Show-Splash '正在打开窗口…'
$edge   = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
$chrome = @("$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
$pref = 'auto'; if ($Settings -and $Settings.browser) { $pref = $Settings.browser }
if (-not $pref -or $pref -eq 'auto') { $prog = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice' -ErrorAction SilentlyContinue).ProgId; $pref = if ($prog -match 'Chrome') { 'chrome' } else { 'edge' } }
$browser = if ($pref -eq 'chrome' -and $chrome) { $chrome } elseif ($edge) { $edge } else { $chrome }
$ProfileDir = Join-Path $DataDir ('browser-' + $(if ($browser -eq $chrome) { 'chrome' } else { 'edge' }))
L "window browser: $browser (pref=$pref)"
if ($browser) {
  Start-Process -FilePath $browser -ArgumentList "--app=$Url", "--user-data-dir=`"$ProfileDir`"", '--window-size=1400,900', '--no-first-run', '--no-default-browser-check', '--disable-features=Translate', '--disable-sync'
} else { Start-Process $Url }
Start-Sleep -Milliseconds 1200
Close-Splash
L 'done'
