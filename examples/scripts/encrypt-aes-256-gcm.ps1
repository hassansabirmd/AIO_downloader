<#
AIO Downloader example script (command mode): AES-256-GCM encryption with PowerShell 7.

Command line for Plugins -> User scripts -> Add script (type "command"):

    pwsh -NoProfile -File "C:\path\to\encrypt-aes-256-gcm.ps1"

Requires PowerShell 7 (.NET System.Security.Cryptography.AesGcm); Windows PowerShell 5.1
does not have that class. Same result as encrypt-aes-256-gcm.js: one random 256-bit key and
96-bit IV per file, the output holds the ciphertext only, key / IV / auth tag are returned
as hex in "meta". Decrypt with decrypt-aes-256-gcm.js.

Limit: AesGcm has no streaming interface, so each file is encrypted in memory in one call.
Files of 1 GiB and more are rejected; use the JS or Python example for those.

Parameters (all optional): obfuscate, suffix, dir - see encrypt-aes-256-gcm.js.
#>

$ErrorActionPreference = 'Stop'

# The protocol is UTF-8 in both directions, whatever the console code page is.
$utf8 = [System.Text.UTF8Encoding]::new($false)
$stdin = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$stdout = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$stdout.AutoFlush = $true

function Send-Message([hashtable] $Message) {
  $stdout.WriteLine(($Message | ConvertTo-Json -Compress -Depth 10))
}

function Test-True($Value) {
  return "$Value".Trim() -match '^(1|true|yes|on)$'
}

function New-RandomBytes([int] $Count) {
  $bytes = [byte[]]::new($Count)
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return , $bytes
}

function ConvertTo-Hex([byte[]] $Bytes) {
  return [BitConverter]::ToString($Bytes).Replace('-', '').ToLowerInvariant()
}

function Get-Param($Params, [string] $Name, $Default) {
  if ($null -ne $Params -and $Params.PSObject.Properties.Name -contains $Name) { return $Params.$Name }
  return $Default
}

try {
  $request = $stdin.ReadToEnd() | ConvertFrom-Json

  if ($request.hook -ne 'transform') {
    Send-Message @{ type = 'result' }
    exit 0
  }

  $params = $request.params
  $obfuscate = Test-True (Get-Param $params 'obfuscate' '')
  $suffix = [string] (Get-Param $params 'suffix' '.enc')
  $dirTemplate = [string] (Get-Param $params 'dir' '')
  $now = Get-Date
  $hostName = ''
  try { $hostName = ([Uri] $request.task.url).Host } catch { }

  $maxSize = 1GB
  $files = @($request.files)
  $outputs = [System.Collections.Generic.List[object]]::new()
  $index = 0

  foreach ($file in $files) {
    if ($file.size -ge $maxSize) {
      throw "$($file.name) is too large for the PowerShell example (1 GiB limit); use the JS or Python example."
    }
    Send-Message @{ type = 'progress'; value = $index / [Math]::Max(1, $files.Count); message = "Encrypting $($file.name)" }

    if ($obfuscate) {
      $name = (ConvertTo-Hex (New-RandomBytes 16)) + '.bin'
    } else {
      $name = $file.name + $suffix
    }
    # One folder per input keeps equal names from different sub folders apart.
    $folder = Join-Path $request.workDir "$index"
    [System.IO.Directory]::CreateDirectory($folder) | Out-Null
    $output = Join-Path $folder $name

    [byte[]] $key = New-RandomBytes 32
    [byte[]] $iv = New-RandomBytes 12
    [byte[]] $tag = [byte[]]::new(16)
    [byte[]] $plain = [System.IO.File]::ReadAllBytes($file.path)
    [byte[]] $cipher = [byte[]]::new($plain.Length)
    $aes = [System.Security.Cryptography.AesGcm]::new($key)
    try {
      $aes.Encrypt($iv, $plain, $cipher, $tag, $null)
    } finally {
      $aes.Dispose()
    }
    [System.IO.File]::WriteAllBytes($output, $cipher)
    # Release the buffers before the next file is read.
    $plain = [byte[]]::new(0)
    $cipher = [byte[]]::new(0)

    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $shard = (ConvertTo-Hex ($sha.ComputeHash($utf8.GetBytes($name)))).Substring(0, 2) } finally { $sha.Dispose() }
    $values = @{
      yyyy  = $now.ToString('yyyy')
      mm    = $now.ToString('MM')
      dd    = $now.ToString('dd')
      host  = $hostName
      kind  = $request.task.kind
      task  = $request.task.name
      shard = $shard
    }
    $extraDir = $dirTemplate
    foreach ($entry in $values.GetEnumerator()) {
      $extraDir = $extraDir.Replace('{' + $entry.Key + '}', [string] $entry.Value)
    }
    $dirParts = @($extraDir)
    if (-not $obfuscate) { $dirParts += $file.dir }
    $dir = ($dirParts | Where-Object { $_ }) -join '/'

    $outputs.Add(@{
        path   = $output
        name   = $name
        dir    = $dir
        source = $file.path
        meta   = @{
          algorithm    = 'aes-256-gcm'
          key          = ConvertTo-Hex $key
          iv           = ConvertTo-Hex $iv
          tag          = ConvertTo-Hex $tag
          originalName = $file.name
          originalDir  = $file.dir
          originalSize = $file.size
        }
      })
    Send-Message @{ type = 'log'; level = 'info'; message = "encrypted $($file.name) -> $name" }
    $index++
  }

  Send-Message @{ type = 'progress'; value = 1; message = 'Encryption finished' }
  # The plain files are removed by the app once the result has been validated.
  Send-Message @{ type = 'result'; files = $outputs.ToArray(); deleteInputs = $true }
  exit 0
} catch {
  Send-Message @{ type = 'error'; message = "$($_.Exception.Message)" }
  exit 1
}
