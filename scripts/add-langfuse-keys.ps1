# Adds your Langfuse keys to .env.local (Module 5). The secret key is typed
# into a hidden prompt, so it never shows on screen or in a chat.
# Run from the repo folder:  powershell -ExecutionPolicy Bypass -File scripts/add-langfuse-keys.ps1
$envFile = Join-Path (Split-Path $PSScriptRoot -Parent) ".env.local"

$public = (Read-Host "Langfuse Public Key (starts with pk-lf-)").Trim()
$secure = Read-Host "Langfuse Secret Key (starts with sk-lf-, hidden)" -AsSecureString
$secret = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
  [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()
$region = (Read-Host "Region: type US or EU (the address bar shows us.cloud.langfuse.com or cloud.langfuse.com)").Trim().ToUpper()
$base = if ($region -eq "EU") { "https://cloud.langfuse.com" } else { "https://us.cloud.langfuse.com" }

$lines = @()
if (Test-Path $envFile) {
  $lines = Get-Content $envFile | Where-Object { $_ -notmatch '^LANGFUSE_(PUBLIC_KEY|SECRET_KEY|BASE_URL)=' }
}
$lines += "LANGFUSE_PUBLIC_KEY=$public"
$lines += "LANGFUSE_SECRET_KEY=$secret"
$lines += "LANGFUSE_BASE_URL=$base"
Set-Content -Path $envFile -Value $lines -Encoding utf8
Write-Host "Saved the Langfuse keys to .env.local ($base)."
