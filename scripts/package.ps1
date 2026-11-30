param(
    [string] $Go = 'go'
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$release = Join-Path $project 'release'
New-Item -ItemType Directory -Force $release | Out-Null
$version = (Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json).version

Push-Location (Join-Path $project 'legacy')
try {
    $env:GOOS = 'windows'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    & $Go build -trimpath -ldflags '-s -w' -o (Join-Path $release 'Manitto.exe') .
    if ($LASTEXITCODE -ne 0) { throw 'Windows build failed.' }
} finally {
    Pop-Location
}

Add-Type -AssemblyName System.IO.Compression.FileSystem

function Write-ManittoArchive {
    param([string] $Destination, [hashtable] $Files)
    $stream = [System.IO.File]::Open($Destination, [System.IO.FileMode]::Create)
    try {
        $archive = [System.IO.Compression.ZipArchive]::new($stream, [System.IO.Compression.ZipArchiveMode]::Create, $true)
        try {
            foreach ($entry in ($Files.Keys | Sort-Object)) {
                [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                    $archive, $Files[$entry], $entry, [System.IO.Compression.CompressionLevel]::Optimal
                ) | Out-Null
            }
        } finally {
            $archive.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

Write-ManittoArchive -Destination (Join-Path $release "Manitto-v$version-Windows.zip") -Files @{
    'Manitto.exe' = Join-Path $release 'Manitto.exe'
    '읽어주세요.txt' = Join-Path $project 'legacy/README.txt'
    'THIRD-PARTY-LICENSES.txt' = Join-Path $project 'legacy/THIRD-PARTY-LICENSES.txt'
}

$source = @{}
foreach ($name in @(
    '.gitignore', '.github/workflows/pages.yml', 'package.json', 'package-lock.json', 'README.md', 'DEPLOY.md',
    'legacy/README.txt', 'legacy/THIRD-PARTY-LICENSES.txt', 'legacy/go.mod', 'legacy/go.sum', 'legacy/index.html', 'legacy/main.go', 'legacy/main_test.go',
    'scripts/build.mjs', 'scripts/package.ps1', 'scripts/serve.mjs',
    'supabase/migrations/20261130000000_manitto.sql', 'supabase/migrations/20261130000100_card_printing.sql',
    'supabase/migrations/20261130000200_roster_mission_period.sql',
    'tests/browser.mjs', 'tests/windows.mjs', 'tests/db-fixture.mjs', 'tests/model.test.mjs', 'tests/sql.test.mjs',
    'web/index.html', 'web/app.css', 'web/app.js', 'web/shared.js', 'web/student.js', 'web/teacher.js',
    'web/model.js', 'web/config.js', 'web/presets.json'
)) {
    $source[$name] = Join-Path $project $name
}
Write-ManittoArchive -Destination (Join-Path $release "Manitto-v$version-Source.zip") -Files $source
Get-ChildItem -LiteralPath $release -File | Select-Object Name, Length
