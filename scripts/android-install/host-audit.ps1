# T913 — purely read-only ADB access indicators on the CURRENT Windows identity.
# Does NOT call adb, connect to a device, launch a server, or modify anything.
# This script is for the unprivileged AGENT account, NOT founder installation approval.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'

if (-not $IsWindows -and $PSVersionTable.PSEdition -eq 'Core') {
  Write-Output 'T913_AUDIT=NOT_APPLICABLE_NON_WINDOWS'
  exit 2
}
# Not $home: PowerShell's $HOME is read-only, and assigning it stopped the script here.
$userProfile = [Environment]::GetFolderPath('UserProfile')
$keyFile = Join-Path $userProfile '.android\adbkey'
$keyReadable = $false
$keyExists = $false
try {
  $keyExists = [System.IO.File]::Exists($keyFile)
  if ($keyExists) {
    $handle = [System.IO.File]::Open($keyFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try { $keyReadable = $true } finally { $handle.Dispose() }
  }
} catch {
  # Access denied is expected for the unprivileged agent account.
}

$vendorOverride = -not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable('ADB_VENDOR_KEYS'))
$adbServerOverride = -not [string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable('ADB_SERVER_SOCKET'))
$adbCmdAvailable = $false
$defaultSdkAdbExists = $false
$adbRunning = $false
$portState = 'UNKNOWN'
try { $adbCmdAvailable = @((Get-Command adb.exe -All -ErrorAction SilentlyContinue)).Count -gt 0 } catch {}
try {
  $sdkAdb = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Android\Sdk\platform-tools\adb.exe'
  $defaultSdkAdbExists = [System.IO.File]::Exists($sdkAdb)
} catch {}
try { $adbRunning = @((Get-Process -Name adb -ErrorAction SilentlyContinue)).Count -gt 0 } catch {}
try {
  $listeners = @(Get-NetTCPConnection -LocalPort 5037 -State Listen -ErrorAction Stop)
  $portState = if ($listeners.Count -gt 0) { 'LISTENING' } else { 'NOT_LISTENING' }
} catch { $portState = 'UNKNOWN' }

Write-Output "T913_AGENT_CONTEXT_KEY_EXISTS=$keyExists"
Write-Output "T913_AGENT_CONTEXT_KEY_READABLE=$keyReadable"
Write-Output "T913_AGENT_CONTEXT_VENDOR_KEYS_OVERRIDE=$vendorOverride"
Write-Output "T913_AGENT_CONTEXT_ADB_SERVER_SOCKET_OVERRIDE=$adbServerOverride"
Write-Output "T913_AGENT_CONTEXT_ADB_ON_PATH=$adbCmdAvailable"
Write-Output "T913_AGENT_CONTEXT_DEFAULT_SDK_ADB_PRESENT=$defaultSdkAdbExists"
Write-Output "T913_AGENT_CONTEXT_ADB_PROCESS_PRESENT=$adbRunning"
Write-Output "T913_AGENT_CONTEXT_LOCAL_ADB_PORT=$portState"

if ($keyReadable -or $vendorOverride -or $adbServerOverride -or $adbRunning -or $portState -eq 'LISTENING') {
  Write-Output 'T913_HOST_BOUNDARY=NO_GO_REVIEW_POTENTIAL_AGENT_ADB_ACCESS'
  exit 2
}
Write-Output 'T913_HOST_BOUNDARY=NOT_ESTABLISHED_MANUAL_ISOLATION_PROOF_REQUIRED'
exit 2
