$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($PSScriptRoot)
$outputRoot = [IO.Path]::GetFullPath((Join-Path $root 'outputs'))
$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$packageName = "SAMELCO-II-Reports-Portable-$timestamp"
$zip = Join-Path $outputRoot "$packageName.zip"
$stage = Join-Path ([IO.Path]::GetTempPath()) "$packageName-$([guid]::NewGuid().ToString('N'))"

New-Item -ItemType Directory -Path $outputRoot, $stage -Force | Out-Null
$excludedDirectories = @(
  (Join-Path $root '.aws'),
  (Join-Path $root '.agents'),
  (Join-Path $root '.codex'),
  (Join-Path $root '.codex_tmp'),
  (Join-Path $root '.codex_tmp_workbook'),
  (Join-Path $root '.lo-profile'),
  (Join-Path $outputRoot 'SAMELCO-II-Reports-Portable')
)
$robocopyArgs = @($root, $stage, '/E', '/COPY:DAT', '/DCOPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XD') + $excludedDirectories + @('/XF', 'SAMELCO-II-Reports-Portable*.zip', 'SAMELCO-II-Reports-Portable*.sha256.txt')

try {
  & robocopy.exe @robocopyArgs | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Project files could not be staged (robocopy exit code $LASTEXITCODE)." }

  $node = (Get-Command node.exe -ErrorAction Stop).Source
  $mysql = (Get-Command mysql.exe -ErrorAction Stop).Source
  $nodeVersion = & $node --version
  if ([version]($nodeVersion.TrimStart('v')) -lt [version]'22.0.0') { throw "Node.js 22+ is required; found $nodeVersion." }
  if (-not (Test-Path -LiteralPath (Join-Path $stage 'node_modules\mssql'))) { throw 'node_modules\mssql is missing. Install the project dependencies before building the portable package.' }

  $runtime = Join-Path $stage 'runtime'
  New-Item -ItemType Directory -Path $runtime -Force | Out-Null
  Copy-Item -LiteralPath $node -Destination (Join-Path $runtime 'node.exe') -Force
  Copy-Item -LiteralPath $mysql -Destination (Join-Path $runtime 'mysql.exe') -Force
  $mysqlBin = Split-Path -Parent $mysql
  Get-ChildItem -LiteralPath $mysqlBin -Filter '*.dll' -File -ErrorAction SilentlyContinue |
    Copy-Item -Destination $runtime -Force
  $mysqlHome = Split-Path -Parent $mysqlBin
  foreach ($relative in @('share', 'lib\plugin')) {
    $source = Join-Path $mysqlHome $relative
    if (Test-Path -LiteralPath $source) {
      $destination = Join-Path $runtime $relative
      New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
      Copy-Item -LiteralPath $source -Destination $destination -Recurse -Force
    }
  }

  # Rewrite client executable paths in the copied configuration and saved snapshots
  # so they resolve to the bundled MySQL client after the folder is moved.
  foreach ($relative in @('connection.settings.json', 'connection.history.json')) {
    $file = Join-Path $stage $relative
    if (Test-Path -LiteralPath $file) {
      $document = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
      function Set-PortableExecutables($value) {
        if ($null -eq $value) { return }
        if ($value -is [string] -or $value -is [ValueType]) { return }
        if ($value -is [System.Collections.IDictionary]) {
          foreach ($key in @($value.Keys)) {
            if ($key -eq 'executable' -and $value[$key]) { $value[$key] = 'mysql' }
            else { Set-PortableExecutables $value[$key] }
          }
        } elseif ($value -is [System.Collections.IEnumerable] -and $value -isnot [string]) {
          foreach ($item in $value) { Set-PortableExecutables $item }
        } else {
          foreach ($property in @($value.PSObject.Properties)) {
            if ($property.Name -eq 'executable' -and $property.Value) { $property.Value = 'mysql' }
            else { Set-PortableExecutables $property.Value }
          }
        }
      }
      Set-PortableExecutables $document
      $json = $document | ConvertTo-Json -Depth 100
      [IO.File]::WriteAllText($file, $json, (New-Object Text.UTF8Encoding($false)))
    }
  }

  $serverSettings = Join-Path $stage 'server_settings.bat'
  if (Test-Path -LiteralPath $serverSettings) {
    $contents = Get-Content -LiteralPath $serverSettings -Raw
    $contents = [regex]::Replace($contents, '(?im)^\s*set\s+"NODE_EXE=.*"\s*$', 'set "NODE_EXE=%~dp0runtime\node.exe"')
    $contents = [regex]::Replace($contents, '(?im)^\s*set\s+"MYSQL_EXE=.*"\s*$', 'set "MYSQL_EXE=%~dp0runtime\mysql.exe"')
    [IO.File]::WriteAllText($serverSettings, $contents, [Text.Encoding]::ASCII)
  }

  $manifest = [ordered]@{
    application = 'SAMELCO II Reports'
    createdAt = (Get-Date).ToString('o')
    nodeVersion = $nodeVersion.Trim()
    includesPrivateConnectionSettings = (Test-Path -LiteralPath (Join-Path $stage 'connection.settings.json'))
    includesLocalApplicationData = @('portable_data', '.report_cache', 'outputs', 'generated')
    externalDataNote = 'Live MySQL and SQL Server databases remain on their configured servers; this package includes the repository files and local on-disk data.'
  }
  $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $stage 'PORTABLE-MANIFEST.json') -Encoding UTF8

  # Keep launch scripts relocatable, including legacy machine-specific fallbacks.
  $launcher = Join-Path $stage 'start_all_servers.bat'
  if (Test-Path -LiteralPath $launcher) {
    $contents = Get-Content -LiteralPath $launcher -Raw
    $contents = [regex]::Replace($contents, '(?im)^if not defined NODE_EXE set "NODE_EXE=.*"\s*$', 'if not defined NODE_EXE set "NODE_EXE=node.exe"')
    [IO.File]::WriteAllText($launcher, $contents, [Text.Encoding]::ASCII)
  }

  foreach ($relative in @('api_server.mjs', 'sales_replication.mjs', 'pen_brain.mjs', 'APPLY_SERVER_SETTINGS.mjs', 'database\run_sales_replication.mjs', 'database\setup_queryviews_billhistory_tables.mjs')) {
    $script = Join-Path $stage $relative
    if (Test-Path -LiteralPath $script) {
      & (Join-Path $runtime 'node.exe') --check $script
      if ($LASTEXITCODE -ne 0) { throw "Packaged script syntax validation failed: $relative" }
    }
  }
  & (Join-Path $runtime 'mysql.exe') --version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Packaged MySQL client validation failed.' }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [IO.Compression.CompressionLevel]::Optimal, $false)
  $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToUpperInvariant()
  Set-Content -LiteralPath "$zip.sha256.txt" -Value "$hash  $(Split-Path $zip -Leaf)" -Encoding ASCII

  Write-Host "Package: $zip"
  Write-Host "Size: $([math]::Round((Get-Item -LiteralPath $zip).Length / 1GB, 2)) GB"
  Write-Host "SHA256: $hash"
} finally {
  if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}
