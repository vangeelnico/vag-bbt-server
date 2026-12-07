# VAG Inventaris - starten / controleren en de link + pincode tonen.
# De inventaris-app draait IN de bestaande BBT-server (zelfde ngrok-tunnel, adres /inventaris/).
# Uitvoeren ALS ADMINISTRATOR (de .env is enkel leesbaar voor administrators):
#   dubbelklik windows\start-inventaris.cmd  (of rechtermuisklik > Als administrator uitvoeren)

$ErrorActionPreference = "Stop"
$Root     = "C:\vag-bbt"
$EnvFile  = Join-Path $Root ".env"
$TaskName = "VAG BBT-server"

function Step($t) { Write-Host "`n== $t" -ForegroundColor Cyan }
function Fail($t) { Write-Host "FOUT: $t" -ForegroundColor Red; Read-Host "Druk Enter om te sluiten"; exit 1 }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Fail "Start dit script als administrator (rechtermuisklik > Als administrator uitvoeren)." }
if (-not (Test-Path $EnvFile)) { Fail "$EnvFile niet gevonden. Is de BBT-server geinstalleerd?" }

function Read-Env { $m = @{}; Get-Content $EnvFile | Where-Object { $_ -match "^\s*([A-Z_]+)\s*=\s*(.*)$" } | ForEach-Object { $m[$Matches[1]] = $Matches[2].Trim() }; return $m }
$envMap = Read-Env
$Port = if ($envMap["PORT"]) { $envMap["PORT"] } else { "8787" }
$Pub  = [string]$envMap["PUBLIC_URL"]

# --- 1. Node-versie (SQLite zit in Node vanaf 22.13)
Step "Node controleren"
$ErrorActionPreference = "Continue"
& node -e "require('node:sqlite')" 2>&1 | Out-Null
$sqliteOk = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = "Stop"
if (-not $sqliteOk) { Fail "Node $(node -v) is te oud voor de inventaris-app. Voer uit: winget upgrade OpenJS.NodeJS.LTS  en start dit script opnieuw." }
Write-Host "Node $(node -v) - ok"

# --- 2. Pincodes in .env
Step "Pincodes"
$herstart = $false
if (-not $envMap["INVENTARIS_PIN"] -or -not $envMap["INVENTARIS_ADMIN_PIN"]) {
  Write-Host "Nog geen pincodes ingesteld voor de inventaris." -ForegroundColor Yellow
  do { $pin = Read-Host "Pincode voor de TELLERS (minstens 4 cijfers, liefst 6)" } while ($pin.Length -lt 4)
  do { $apin = Read-Host "Pincode voor BEHEER (minstens 6 cijfers, iets anders dan de tellers)" } while ($apin.Length -lt 6 -or $apin -eq $pin)
  Add-Content -Path $EnvFile -Value "`r`n# Inventaris-app (/inventaris/)`r`nINVENTARIS_PIN=$pin`r`nINVENTARIS_ADMIN_PIN=$apin"
  $envMap = Read-Env
  $herstart = $true
}
Write-Host "Pincodes staan in $EnvFile"

# --- 3. Server (her)starten indien nodig
Step "Server controleren"
function Test-Inv { try { $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/inventaris/api/info" -TimeoutSec 5; return ($r.Content -match '"actief":true') } catch { return $false } }
if ($herstart -or -not (Test-Inv)) {
  Write-Host "Server herstarten (de Stockviewer is een paar seconden onbereikbaar)..."
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like "*server\http.js*" } | ForEach-Object { Invoke-CimMethod -InputObject $_ -MethodName Terminate | Out-Null }
  Start-Sleep -Seconds 1
  Start-ScheduledTask -TaskName $TaskName
  $ok = $false; for ($i = 0; $i -lt 15; $i++) { Start-Sleep -Seconds 2; if (Test-Inv) { $ok = $true; break } }
  if (-not $ok) { Fail "De inventaris-app start niet. Kijk in $Root\logs\server.log (zoek naar INVENTARIS)." }
}
Write-Host "Inventaris-app draait lokaal op poort $Port" -ForegroundColor Green

# --- 4. ngrok (dezelfde tunnel als de Stockviewer; geen tweede tunnel nodig)
Step "Bereikbaarheid via internet"
try { $r = Invoke-WebRequest -UseBasicParsing "$Pub/inventaris/api/info" -TimeoutSec 15 -Headers @{ "ngrok-skip-browser-warning" = "1" }; Write-Host "OK via $Pub" -ForegroundColor Green }
catch { Write-Host "Niet bereikbaar via $Pub. Probeer: ngrok service restart" -ForegroundColor Yellow }

# --- 5. Samenvatting
$Excel = if ($envMap["INVENTARIS_EXPORT_DIR"]) { $envMap["INVENTARIS_EXPORT_DIR"] } elseif ($envMap["BBT_EXPORT_DIR"]) { Join-Path $envMap["BBT_EXPORT_DIR"] "inventaris" } else { "$Root\export\inventaris" }
Write-Host ""
Write-Host "================ INVENTARIS ================" -ForegroundColor Green
Write-Host " Link voor de tellers : $Pub/inventaris/"
Write-Host " Pincode tellers      : $($envMap['INVENTARIS_PIN'])"
Write-Host " Pincode beheer       : $($envMap['INVENTARIS_ADMIN_PIN'])"
Write-Host " Excel-lijst          : $Excel"
Write-Host "============================================" -ForegroundColor Green
Read-Host "`nDruk Enter om te sluiten"
