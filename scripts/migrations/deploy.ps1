param(
  [Parameter(Mandatory = $true)][ValidateSet("staging","production")][string]$Environment,
  [Parameter(Mandatory = $true)][string]$ProjectRef,
  [string]$DbPassword = $env:SUPABASE_DB_PASSWORD,
  [string]$CommitSha = $env:GITHUB_SHA
)

$ErrorActionPreference = "Stop"

if (!$DbPassword) {
  throw "SUPABASE_DB_PASSWORD is required."
}

if ($Environment -ne 'staging') { throw 'This pilot release has no production deployment path.' }
if ($ProjectRef -cnotmatch '^[a-z0-9]{20}$' -or $env:KAJOLA_APPROVED_STAGE_REF -cne $ProjectRef) {
  throw 'Confirm the authorized Kajola staging target before deploying.'
}
if ([string]::IsNullOrWhiteSpace($env:BACKUP_REFERENCE)) {
  throw 'A verified restore point is required before migration.'
}
./scripts/migrations/validate.ps1

$timestamp = Get-Date -Format "yyyyMMddHHmmss"
$backupRef = "$Environment-$ProjectRef-$timestamp"
New-Item -ItemType Directory -Force -Path "artifacts/migration-backups" | Out-Null
@{
  environment = $Environment
  project_ref = $ProjectRef
  backup_reference = $env:BACKUP_REFERENCE
  commit_sha = $CommitSha
  created_at = (Get-Date).ToUniversalTime().ToString("o")
  note = "This record references an existing backup. It does not create a snapshot."
} | ConvertTo-Json | Set-Content -Path "artifacts/migration-backups/$backupRef.json"

$env:SUPABASE_DB_PASSWORD = $DbPassword
supabase migration list --project-ref $ProjectRef
if ($LASTEXITCODE -ne 0) { throw "Unable to list migrations for $Environment." }

supabase db push --project-ref $ProjectRef --dry-run
if ($LASTEXITCODE -ne 0) { throw 'Migration dry run failed.' }
supabase db push --project-ref $ProjectRef
if ($LASTEXITCODE -ne 0) { throw "Migration deploy failed for $Environment." }

./scripts/migrations/check-drift.ps1 -ProjectRef $ProjectRef -DbPassword $DbPassword

$latest = Get-ChildItem supabase/migrations -Filter "*.sql" | Sort-Object Name | Select-Object -Last 1
Write-Host "Deployed through $($latest.Name) to $Environment. Backup marker: $backupRef"
