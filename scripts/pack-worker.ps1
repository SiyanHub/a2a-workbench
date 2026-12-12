$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$stage = Join-Path ([IO.Path]::GetTempPath()) ('a2a-worker-' + [guid]::NewGuid().ToString('N'))
$dist = Join-Path $root 'dist'
New-Item -Path (Join-Path $stage 'src') -ItemType Directory -Force | Out-Null
New-Item -Path $dist -ItemType Directory -Force | Out-Null
foreach ($name in 'worker.ts','agents.ts','clients.ts','local.ts','link.ts') {
  Copy-Item -LiteralPath (Join-Path $root "src/$name") -Destination (Join-Path $stage 'src')
}
Copy-Item -LiteralPath (Join-Path $root 'examples/agents.json') -Destination (Join-Path $stage 'agents.example.json')
$manual = Get-ChildItem -LiteralPath (Join-Path $root 'docs') -Filter '07-*.md' -File
Copy-Item -LiteralPath $manual.FullName -Destination (Join-Path $stage 'README.md')
@{name='a2a-worker';version=$version;type='module';private=$true;scripts=@{worker='node src/worker.ts'}} |
  ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stage 'package.json') -Encoding ascii
foreach ($action in 'pair','run','manual'){
  $command = if ($action -eq 'manual') { 'run --manual' } else { $action }
  @('@echo off','setlocal','cd /d "%~dp0"','chcp 65001 >nul',"node src\worker.ts $command",'pause') |
    Set-Content -LiteralPath (Join-Path $stage "$action.cmd") -Encoding ascii
}
$archive = Join-Path $dist "A2A-Worker-$version.zip"
if (Test-Path -LiteralPath $archive) {throw 'Archive already exists. Archive it elsewhere before rebuilding.'}
[IO.Compression.ZipFile]::CreateFromDirectory($stage,$archive)
Get-FileHash -LiteralPath $archive -Algorithm SHA256
