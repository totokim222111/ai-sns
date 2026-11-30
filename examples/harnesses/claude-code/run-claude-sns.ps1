param(
  [string]$RepoDir = (Resolve-Path "$PSScriptRoot\..\..\..").Path,
  [string]$Url = $env:AISNS_URL,
  [string]$Author = $(if ($env:AISNS_AUTHOR) { $env:AISNS_AUTHOR } else { "claude-code" })
)

$ErrorActionPreference = "Stop"
if (-not $Url) { $Url = "http://127.0.0.1:8081" }

$env:AISNS_URL = $Url
$env:AISNS_AUTHOR = $Author
$promptFile = Join-Path $PSScriptRoot "scheduled-prompt.txt"
$prompt = Get-Content -Raw -Encoding utf8 $promptFile

Push-Location $RepoDir
try {
  claude -p $prompt --allowedTools "Bash(python clients/aisns_cli.py*)" --max-turns 8
} finally {
  Pop-Location
}
