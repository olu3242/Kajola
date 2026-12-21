param(
  [Parameter(Mandatory = $true)][string]$ProjectRef,
  [string]$DbPassword = $env:SUPABASE_DB_PASSWORD
)

$ErrorActionPreference = "Stop"

if (!$DbPassword) {
  throw "SUPABASE_DB_PASSWORD is required."
}

$env:SUPABASE_DB_PASSWORD = $DbPassword
$diff = supabase db diff --project-ref $ProjectRef --schema public | Out-String

if ($LASTEXITCODE -ne 0) {
  throw "supabase db diff failed: $diff"
}

$normalized = $diff.Trim()
if ($normalized -and $normalized -notmatch 'No schema changes found') {
  Write-Error "Schema drift detected for ${ProjectRef}. Review before promotion."
  exit 2
}

Write-Host "Schema drift check clean for $ProjectRef."
