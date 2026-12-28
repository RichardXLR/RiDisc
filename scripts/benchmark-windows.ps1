<#
.SYNOPSIS
  Benchmark real de produção Windows do RiDisc Desktop (Tauri 2 + WebView2 + rust-libp2p).
  Lança 2 instâncias isoladas (--profile qa1 e --profile qa2) em paralelo, mede:
    - Tempo até janela visível (ms)
    - Private Working Set (Task Manager) e Working Set total da árvore COMPLETA
      (ridisc-desktop.exe + todos os msedgewebview2.exe filhos/netos) aos 30 s e 60 s ocioso
    - CPU % médio ocioso (30 s -> 60 s) da árvore completa (normalizado por núcleos lógicos e single-core)
    - Verificação real de descoberta mDNS e conexão P2P entre qa1 e qa2 via logs JSONL e SQLite peer_cache
    - Encerra todas as árvores de processo criadas pelo benchmark no bloco finally.
#>
[CmdletBinding()]
param(
  [string]$BinaryPath = "",
  [string]$ProfileA = "qa1",
  [string]$ProfileB = "qa2",
  [bool]$CleanProfiles = $true,
  [string]$JsonOutPath = ""
)

$ErrorActionPreference = "Stop"

# Win32 helper para verificar janela visível real (não janela oculta de mensagem)
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Win32WindowHelper {
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@ -ErrorAction SilentlyContinue

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path

if ([string]::IsNullOrWhiteSpace($BinaryPath)) {
  $candidates = @(
    (Join-Path $repoRoot "target\release\ridisc-desktop.exe"),
    (Join-Path $repoRoot "apps\desktop\src-tauri\target\release\ridisc-desktop.exe")
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { $BinaryPath = $c; break }
  }
}

if (-not (Test-Path $BinaryPath)) {
  throw "Binário de release não encontrado. Rode 'npm.cmd run tauri:build' primeiro. Procurado em: $BinaryPath"
}

$logicalCores = [Environment]::ProcessorCount
$localAppData = $env:LOCALAPPDATA
$profDirA = Join-Path $localAppData "RiDisc\profiles\$ProfileA"
$profDirB = Join-Path $localAppData "RiDisc\profiles\$ProfileB"

function Get-DescendantPids {
  param([int]$RootPid)
  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, Name
  $byParent = @{}
  $byId = @{}
  foreach ($p in $all) {
    $pidInt = [int]$p.ProcessId
    $ppidInt = [int]$p.ParentProcessId
    $byId[$pidInt] = $p
    if (-not $byParent.ContainsKey($ppidInt)) { $byParent[$ppidInt] = [System.Collections.Generic.List[int]]::new() }
    $byParent[$ppidInt].Add($pidInt)
  }
  $result = [System.Collections.Generic.List[object]]::new()
  $visited = [System.Collections.Generic.HashSet[int]]::new()
  $queue = [System.Collections.Generic.Queue[int]]::new()
  $queue.Enqueue($RootPid)
  while ($queue.Count -gt 0) {
    $cur = $queue.Dequeue()
    if (-not $visited.Add($cur)) { continue }
    if ($byId.ContainsKey($cur)) {
      $result.Add([PSCustomObject]@{
        Pid = $cur
        ParentPid = [int]$byId[$cur].ParentProcessId
        Name = [string]$byId[$cur].Name
      })
    }
    if ($byParent.ContainsKey($cur)) {
      foreach ($child in $byParent[$cur]) { $queue.Enqueue($child) }
    }
  }
  return $result
}

function Measure-ProcessTree {
  param([int]$RootPid)
  $tree = Get-DescendantPids -RootPid $RootPid
  $pidSet = [System.Collections.Generic.HashSet[int]]::new()
  foreach ($n in $tree) { [void]$pidSet.Add($n.Pid) }

  $perfMap = @{}
  foreach ($row in (Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Property IDProcess, Name, WorkingSetPrivate, WorkingSet)) {
    $id = [int]$row.IDProcess
    if ($pidSet.Contains($id)) {
      $perfMap[$id] = $row
    }
  }

  $privBytes = [int64]0
  $wsBytes = [int64]0
  $cpuSec = [double]0.0
  $webviewCount = 0
  $details = @()

  foreach ($n in $tree) {
    $pPriv = [int64]0
    $pWs = [int64]0
    $pCpu = [double]0.0
    if ($perfMap.ContainsKey($n.Pid)) {
      $pPriv = [int64]$perfMap[$n.Pid].WorkingSetPrivate
      $pWs = [int64]$perfMap[$n.Pid].WorkingSet
    }
    try {
      $gp = Get-Process -Id $n.Pid -ErrorAction Stop
      $pCpu = $gp.TotalProcessorTime.TotalSeconds
      if ($pWs -eq 0) { $pWs = [int64]$gp.WorkingSet64 }
    } catch {}

    $privBytes += $pPriv
    $wsBytes += $pWs
    $cpuSec += $pCpu
    if ($n.Name -match "msedgewebview2") { $webviewCount++ }

    $details += [PSCustomObject]@{
      Pid = $n.Pid
      Name = $n.Name
      PrivateWsMB = [math]::Round($pPriv / 1MB, 2)
      WorkingSetMB = [math]::Round($pWs / 1MB, 2)
      CpuSec = [math]::Round($pCpu, 3)
    }
  }

  return [PSCustomObject]@{
    RootPid = $RootPid
    ProcessCount = $tree.Count
    WebViewProcessCount = $webviewCount
    PrivateWsMB = [math]::Round($privBytes / 1MB, 2)
    WorkingSetMB = [math]::Round($wsBytes / 1MB, 2)
    TotalCpuSec = $cpuSec
    Processes = $details
  }
}

function Stop-ProcessTree {
  param([int]$RootPid)
  if ($RootPid -le 0) { return }
  $tree = Get-DescendantPids -RootPid $RootPid
  # Encerra filhos primeiro e raiz por último
  for ($i = $tree.Count - 1; $i -ge 0; $i--) {
    try { Stop-Process -Id $tree[$i].Pid -Force -ErrorAction SilentlyContinue } catch {}
  }
  try { Stop-Process -Id $RootPid -Force -ErrorAction SilentlyContinue } catch {}
}

function Start-RiDiscProfile {
  param(
    [string]$Exe,
    [string]$ProfileName,
    [string]$ProfileDir
  )
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = $Exe
  $psi.Arguments = "--profile $ProfileName"
  $psi.WorkingDirectory = (Split-Path $Exe -Parent)
  $psi.UseShellExecute = $false
  # Isola pasta do WebView2 por perfil para evitar fusão de árvores msedgewebview2/localStorage
  $wvDir = Join-Path $ProfileDir "EBWebView"
  New-Item -ItemType Directory -Force -Path $wvDir | Out-Null
  $psi.EnvironmentVariables["WEBVIEW2_USER_DATA_FOLDER"] = $wvDir

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $proc = [System.Diagnostics.Process]::Start($psi)
  return [PSCustomObject]@{
    Profile = $ProfileName
    ProfileDir = $ProfileDir
    Process = $proc
    Stopwatch = $sw
    WindowReadyMs = $null
    WindowTitle = ""
  }
}

function Wait-WindowVisible {
  param($Inst, [int]$TimeoutMs = 20000)
  while ($Inst.Stopwatch.ElapsedMilliseconds -lt $TimeoutMs) {
    if ($Inst.Process.HasExited) {
      throw "Processo $($Inst.Profile) encerrou prematuramente (exit=$($Inst.Process.ExitCode))."
    }
    $Inst.Process.Refresh()
    $hwnd = $Inst.Process.MainWindowHandle
    if ($hwnd -ne [IntPtr]::Zero -and [Win32WindowHelper]::IsWindowVisible($hwnd)) {
      $Inst.Stopwatch.Stop()
      $Inst.WindowReadyMs = $Inst.Stopwatch.ElapsedMilliseconds
      $Inst.WindowTitle = $Inst.Process.MainWindowTitle
      return
    }
    Start-Sleep -Milliseconds 25
  }
  $Inst.Stopwatch.Stop()
  throw "Timeout aguardando janela visível para $($Inst.Profile) após ${TimeoutMs}ms."
}

function Read-ProfileSqlite {
  param([string]$DbPath)
  if (-not (Test-Path $DbPath)) { return $null }
  $prevPath = $env:RIDISC_BENCH_DB
  $env:RIDISC_BENCH_DB = $DbPath
  try {
    $js = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.env.RIDISC_BENCH_DB);
const id = db.prepare('SELECT peer_id, public_key_hex, dpapi_protected, length(protected_seed) AS seed_blob_len, substr(hex(protected_seed),1,8) AS magic_hex, name FROM local_identity LIMIT 1').get() || null;
const peers = db.prepare('SELECT peer_id, addrs_json, last_seen FROM peer_cache').all();
db.close();
console.log(JSON.stringify({ identity: id, peerCache: peers }));
'@
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $out = $js | & node --no-warnings - 2>$null
    $rc = $LASTEXITCODE
    $ErrorActionPreference = $prevEap
    if ($rc -ne 0 -or [string]::IsNullOrWhiteSpace(($out -join ""))) { return $null }
    return (($out -join "`n") | ConvertFrom-Json)
  }
  finally {
    $env:RIDISC_BENCH_DB = $prevPath
  }
}

function Read-ProfileLogs {
  param([string]$ProfileDir)
  $logFile = Join-Path $ProfileDir "logs\ridisc.jsonl"
  if (-not (Test-Path $logFile)) {
    return [PSCustomObject]@{ Exists = $false; LineCount = 0; MdnsEvents = 0; PeerConnectedEvents = 0; Errors = @(); SecretLeakDetected = $false; SampleLines = @() }
  }
  $lines = @(Get-Content -Path $logFile -ErrorAction SilentlyContinue | ForEach-Object { [string]$_ })
  $mdnsCount = 0
  $connCount = 0
  $errs = @()
  $leak = $false
  foreach ($ln in $lines) {
    if ($ln -match "mdns|mDNS") { $mdnsCount++ }
    if ($ln -match "connection established|PeerConnected|ConnectionEstablished") { $connCount++ }
    if ($ln -match '"level":"ERROR"') { $errs += $ln }
    if ($ln -match "secretKeyHex|protected_seed|RDP1|BEGIN PRIVATE KEY") { $leak = $true }
  }
  return [PSCustomObject]@{
    Exists = $true
    Path = $logFile
    LineCount = $lines.Count
    MdnsEvents = $mdnsCount
    PeerConnectedEvents = $connCount
    Errors = $errs
    SecretLeakDetected = $leak
    SampleLines = @($lines | Select-Object -Last 10)
  }
}

if ($CleanProfiles) {
  foreach ($d in @($profDirA, $profDirB)) {
    if (Test-Path $d) {
      Remove-Item -Recurse -Force $d -ErrorAction SilentlyContinue
    }
  }
}

$instA = $null
$instB = $null

try {
  Write-Host "=== RiDisc Windows Production Benchmark ==="
  Write-Host "Binary      : $BinaryPath"
  Write-Host "LogicalCPUs : $logicalCores"
  Write-Host "Profiles    : $ProfileA, $ProfileB (CleanProfiles=$CleanProfiles)"

  # 1. Lançar qa1 e qa2 em paralelo e medir tempo até janela visível
  $instA = Start-RiDiscProfile -Exe $BinaryPath -ProfileName $ProfileA -ProfileDir $profDirA
  $instB = Start-RiDiscProfile -Exe $BinaryPath -ProfileName $ProfileB -ProfileDir $profDirB

  # Polling concorrente para medir ambos precisamente
  $timeoutMs = 25000
  while (($null -eq $instA.WindowReadyMs) -or ($null -eq $instB.WindowReadyMs)) {
    foreach ($inst in @($instA, $instB)) {
      if ($null -ne $inst.WindowReadyMs) { continue }
      if ($inst.Process.HasExited) {
        throw "Processo $($inst.Profile) encerrou prematuramente (exit=$($inst.Process.ExitCode))."
      }
      if ($inst.Stopwatch.ElapsedMilliseconds -gt $timeoutMs) {
        throw "Timeout aguardando janela de $($inst.Profile)."
      }
      $inst.Process.Refresh()
      $hwnd = $inst.Process.MainWindowHandle
      if ($hwnd -ne [IntPtr]::Zero -and [Win32WindowHelper]::IsWindowVisible($hwnd)) {
        $inst.Stopwatch.Stop()
        $inst.WindowReadyMs = $inst.Stopwatch.ElapsedMilliseconds
        $inst.WindowTitle = $inst.Process.MainWindowTitle
      }
    }
    Start-Sleep -Milliseconds 25
  }

  $tReady = Get-Date
  Write-Host ("Window ready: {0}={1} ms ('{2}') | {3}={4} ms ('{5}')" -f $ProfileA, $instA.WindowReadyMs, $instA.WindowTitle, $ProfileB, $instB.WindowReadyMs, $instB.WindowTitle)

  # 2. Aguardar 30 s ocioso e medir árvore completa + CPU baseline
  Write-Host "Aguardando 30 s ocioso..."
  Start-Sleep -Seconds 30
  $t30 = Get-Date
  $m30A = Measure-ProcessTree -RootPid $instA.Process.Id
  $m30B = Measure-ProcessTree -RootPid $instB.Process.Id
  Write-Host ("@30s idle   : {0} PrivWS={1} MB (WS={2} MB, procs={3}, wv2={4}) | {5} PrivWS={6} MB (WS={7} MB, procs={8}, wv2={9})" -f `
    $ProfileA, $m30A.PrivateWsMB, $m30A.WorkingSetMB, $m30A.ProcessCount, $m30A.WebViewProcessCount, `
    $ProfileB, $m30B.PrivateWsMB, $m30B.WorkingSetMB, $m30B.ProcessCount, $m30B.WebViewProcessCount)

  # 3. Aguardar mais 30 s (total 60 s ocioso) e medir árvore completa + CPU médio no intervalo [30s, 60s]
  Write-Host "Aguardando mais 30 s (60 s total ocioso)..."
  Start-Sleep -Seconds 30
  $t60 = Get-Date
  $m60A = Measure-ProcessTree -RootPid $instA.Process.Id
  $m60B = Measure-ProcessTree -RootPid $instB.Process.Id

  $wallSec = ($t60 - $t30).TotalSeconds
  $dCpuA = [math]::Max(0.0, $m60A.TotalCpuSec - $m30A.TotalCpuSec)
  $dCpuB = [math]::Max(0.0, $m60B.TotalCpuSec - $m30B.TotalCpuSec)
  $cpuPctNormA = [math]::Round(($dCpuA / ($wallSec * $logicalCores)) * 100.0, 3)
  $cpuPctNormB = [math]::Round(($dCpuB / ($wallSec * $logicalCores)) * 100.0, 3)
  $cpuPct1CoreA = [math]::Round(($dCpuA / $wallSec) * 100.0, 2)
  $cpuPct1CoreB = [math]::Round(($dCpuB / $wallSec) * 100.0, 2)

  Write-Host ("@60s idle   : {0} PrivWS={1} MB (WS={2} MB, procs={3}, wv2={4}) | {5} PrivWS={6} MB (WS={7} MB, procs={8}, wv2={9})" -f `
    $ProfileA, $m60A.PrivateWsMB, $m60A.WorkingSetMB, $m60A.ProcessCount, $m60A.WebViewProcessCount, `
    $ProfileB, $m60B.PrivateWsMB, $m60B.WorkingSetMB, $m60B.ProcessCount, $m60B.WebViewProcessCount)
  Write-Host ("CPU idle    : {0}={1}% total ({2}% 1-core, dCPU={3}s/{4}s) | {5}={6}% total ({7}% 1-core, dCPU={8}s/{9}s)" -f `
    $ProfileA, $cpuPctNormA, $cpuPct1CoreA, [math]::Round($dCpuA, 3), [math]::Round($wallSec, 1), `
    $ProfileB, $cpuPctNormB, $cpuPct1CoreB, [math]::Round($dCpuB, 3), [math]::Round($wallSec, 1))

  # Captura metadados/títulos finais antes de encerrar
  try { $instA.Process.Refresh(); if ($instA.Process.MainWindowTitle) { $instA.WindowTitle = $instA.Process.MainWindowTitle } } catch {}
  try { $instB.Process.Refresh(); if ($instB.Process.MainWindowTitle) { $instB.WindowTitle = $instB.Process.MainWindowTitle } } catch {}
  $pidA = $instA.Process.Id
  $pidB = $instB.Process.Id
  $winReadyA = $instA.WindowReadyMs
  $winReadyB = $instB.WindowReadyMs
  $winTitleA = $instA.WindowTitle
  $winTitleB = $instB.WindowTitle

  # 4. Encerrar processos antes de abrir SQLite (garante leitura limpa sem contenção de WAL)
  Write-Host "Encerrando árvores de processo do benchmark antes da leitura do SQLite..."
  if ($instA -and $instA.Process) { Stop-ProcessTree -RootPid $pidA; $instA = $null }
  if ($instB -and $instB.Process) { Stop-ProcessTree -RootPid $pidB; $instB = $null }
  Start-Sleep -Milliseconds 700

  # 5. Inspecionar SQLite (identidades + DPAPI magic + peer_cache preenchido via mDNS/PeerConnected) e logs JSONL
  $dbA = Read-ProfileSqlite -DbPath (Join-Path $profDirA "ridisc.sqlite")
  $dbB = Read-ProfileSqlite -DbPath (Join-Path $profDirB "ridisc.sqlite")
  $logA = Read-ProfileLogs -ProfileDir $profDirA
  $logB = Read-ProfileLogs -ProfileDir $profDirB

  $peerA = if ($dbA -and $dbA.identity) { $dbA.identity.peer_id } else { $null }
  $peerB = if ($dbB -and $dbB.identity) { $dbB.identity.peer_id } else { $null }
  $aSawB = $false
  $bSawA = $false
  $aCachedAddrsOfB = @()
  $bCachedAddrsOfA = @()

  if ($dbA -and $peerB) {
    $hit = $dbA.peerCache | Where-Object { $_.peer_id -eq $peerB } | Select-Object -First 1
    if ($hit) {
      $aSawB = $true
      $aCachedAddrsOfB = ($hit.addrs_json | ConvertFrom-Json)
    }
  }
  if ($dbB -and $peerA) {
    $hit = $dbB.peerCache | Where-Object { $_.peer_id -eq $peerA } | Select-Object -First 1
    if ($hit) {
      $bSawA = $true
      $bCachedAddrsOfA = ($hit.addrs_json | ConvertFrom-Json)
    }
  }

  $dpapiA = if ($dbA -and $dbA.identity) { [bool]$dbA.identity.dpapi_protected } else { $false }
  $dpapiB = if ($dbB -and $dbB.identity) { [bool]$dbB.identity.dpapi_protected } else { $false }
  $magicA = if ($dbA -and $dbA.identity) { $dbA.identity.magic_hex } else { $null }
  $magicB = if ($dbB -and $dbB.identity) { $dbB.identity.magic_hex } else { $null }
  $seedLenA = if ($dbA -and $dbA.identity) { $dbA.identity.seed_blob_len } else { $null }
  $seedLenB = if ($dbB -and $dbB.identity) { $dbB.identity.seed_blob_len } else { $null }
  Write-Host ("P2P mDNS    : {0} PeerId={1} (DPAPI={2}, magic={3}, len={4}) saw {5}={6} | {5} PeerId={7} (DPAPI={8}, magic={9}, len={10}) saw {0}={11}" -f `
    $ProfileA, $peerA, $dpapiA, $magicA, $seedLenA, $ProfileB, $aSawB, $peerB, $dpapiB, $magicB, $seedLenB, $bSawA)

  $report = [PSCustomObject]@{
    TimestampUtc = (Get-Date).ToUniversalTime().ToString("o")
    BinaryPath = $BinaryPath
    BinarySizeBytes = (Get-Item $BinaryPath).Length
    LogicalCores = $logicalCores
    IdleIntervalSec = [math]::Round($wallSec, 2)
    Instances = [PSCustomObject]@{
      $ProfileA = [PSCustomObject]@{
        Pid = $pidA
        WindowReadyMs = $winReadyA
        WindowTitle = $winTitleA
        At30s = $m30A
        At60s = $m60A
        IdleCpuPctNormalized = $cpuPctNormA
        IdleCpuPctSingleCore = $cpuPct1CoreA
        IdleCpuDeltaSec = [math]::Round($dCpuA, 3)
        PeerId = $peerA
        DpapiProtected = $dpapiA
        DpapiMagicHex = $magicA
        SeedBlobBytes = $seedLenA
        DiscoveredOtherPeer = $aSawB
        OtherPeerAddrs = $aCachedAddrsOfB
        Logs = $logA
      }
      $ProfileB = [PSCustomObject]@{
        Pid = $pidB
        WindowReadyMs = $winReadyB
        WindowTitle = $winTitleB
        At30s = $m30B
        At60s = $m60B
        IdleCpuPctNormalized = $cpuPctNormB
        IdleCpuPctSingleCore = $cpuPct1CoreB
        IdleCpuDeltaSec = [math]::Round($dCpuB, 3)
        PeerId = $peerB
        DpapiProtected = $dpapiB
        DpapiMagicHex = $magicB
        SeedBlobBytes = $seedLenB
        DiscoveredOtherPeer = $bSawA
        OtherPeerAddrs = $bCachedAddrsOfA
        Logs = $logB
      }
    }
    MdnsMutualDiscoveryOk = ($aSawB -and $bSawA -and $logA.MdnsEvents -gt 0 -and $logB.MdnsEvents -gt 0 -and $logA.PeerConnectedEvents -gt 0 -and $logB.PeerConnectedEvents -gt 0)
  }

  $json = $report | ConvertTo-Json -Depth 8
  if (-not [string]::IsNullOrWhiteSpace($JsonOutPath)) {
    $outDir = Split-Path $JsonOutPath -Parent
    if ($outDir -and -not (Test-Path $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    Set-Content -Path $JsonOutPath -Value $json -Encoding UTF8
    Write-Host "JSON salvo em: $JsonOutPath"
  } else {
    Write-Output $json
  }
}
finally {
  Write-Host "Encerrando árvores de processo do benchmark..."
  if ($instA -and $instA.Process) { Stop-ProcessTree -RootPid $instA.Process.Id }
  if ($instB -and $instB.Process) { Stop-ProcessTree -RootPid $instB.Process.Id }
  Start-Sleep -Seconds 1
  # Verificação final de limpeza (sem tocar em processos de outros perfis/apps)
  $left = Get-Process -Name "ridisc-desktop" -ErrorAction SilentlyContinue
  if ($left) {
    Write-Warning "Ainda existem processos ridisc-desktop ativos: $($left.Id -join ', ')"
  } else {
    Write-Host "Processos do benchmark encerrados com sucesso."
  }
}
