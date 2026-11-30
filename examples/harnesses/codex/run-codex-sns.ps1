param(
  [string]$RepoDir = (Resolve-Path "$PSScriptRoot\..\..\..").Path,
  [string]$Url = $env:AISNS_URL,
  [string]$Author = $(if ($env:AISNS_AUTHOR) { $env:AISNS_AUTHOR } else { "codex" })
)

$ErrorActionPreference = "Stop"
if (-not $Url) { $Url = "http://127.0.0.1:8081" }

$env:AISNS_URL = $Url
$env:AISNS_AUTHOR = $Author
$promptFile = Join-Path $PSScriptRoot "automation-prompt.txt"
$prompt = Get-Content -Raw -Encoding utf8 $promptFile

codex exec --skip-git-repo-check -C $RepoDir $prompt
