[CmdletBinding()]
param(
  [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$')] [string] $Name,
  [ValidateSet('private','public')] [string] $Visibility,
  [switch] $CheckOnly
)
$ErrorActionPreference = 'Stop'
$releaseRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\')
$manifestName = 'RELEASE-MANIFEST.sha256'
$manifestFile = Join-Path $releaseRoot $manifestName
$stageDir = $null

function File-Digest([string] $path) {
  $sha = [Security.Cryptography.SHA256]::Create()
  $file = [IO.File]::OpenRead($path)
  try { return [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-','') }
  finally { $file.Dispose(); $sha.Dispose() }
}

function Audit-Files {
  $approved = @{}
  $extension = '\.(?:md|txt|py|cjs|mjs|js|css|html|sql|toml|json|ps1|cmd)$'
  foreach ($line in [IO.File]::ReadAllLines($manifestFile, [Text.Encoding]::UTF8)) {
    if ($line -notmatch '^([0-9a-f]{64})  ([^\\:]+)$') { throw 'Malformed release manifest.' }
    $digest,$relative = $Matches[1],$Matches[2]
    if ($relative -match '(^|/)(?:\.{1,2}|\.git|\.env[^/]*|\.openai|node_modules|mumu-resources|fixtures|work|runtime-v1\.json)(/|$)' -or
        $relative.StartsWith('/') -or $relative.Contains('//') -or $relative -match '[\x00-\x1f]' -or
        ($relative -ne '.gitignore' -and $relative -notmatch $extension) -or $approved.ContainsKey($relative)) {
      throw 'Non-source or duplicate path in release manifest.'
    }
    $approved[$relative] = $digest
  }
  if ($approved.Count -lt 1) { throw 'Release manifest has no entries.' }
  $found = @{}
  $dirs = New-Object 'System.Collections.Generic.Queue[string]'
  $dirs.Enqueue($releaseRoot)
  while ($dirs.Count) {
    $dir = $dirs.Dequeue()
    foreach ($entry in (Get-ChildItem -LiteralPath $dir -Force)) {
      $relative = $entry.FullName.Substring($releaseRoot.Length + 1).Replace('\','/')
      if ($relative -eq '.git') { continue }
      if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Links and junctions cannot be published.' }
      if ($entry.PSIsContainer) {
        if ($relative -match '(^|/)(\.git|\.openai|\.wrangler|node_modules|mumu-resources|fixtures|__pycache__)(/|$)') {
          throw "Local data directory present: $relative"
        }
        $dirs.Enqueue($entry.FullName)
        continue
      }
      if ($relative -ceq $manifestName) { continue }
      if (!$approved.ContainsKey($relative)) { throw "Unlisted file: $relative" }
      $actual = File-Digest $entry.FullName
      if ($actual -ine $approved[$relative]) { throw "File differs from reviewed source: $relative" }
      $content = [IO.File]::ReadAllText($entry.FullName,[Text.Encoding]::UTF8)
      if ($content -match '-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?<![A-Za-z0-9_])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})|(?<!\d)1[3-9]\d{9}(?!\d)|[A-Za-z]:[\\/]Users[\\/][^%\s]+') {
        throw "Sensitive value detected in $relative"
      }
      $found[$relative] = $true
    }
  }
  if ($found.Count -ne $approved.Count) { throw 'A reviewed source file is missing.' }
  return $approved
}

try {
  $reviewed = Audit-Files
  $files = @($reviewed.Keys)
  Write-Host ("Reviewed source files: " + $files.Count)
  if ($CheckOnly) { exit 0 }
  Get-Command git -CommandType Application | Out-Null
  Get-Command gh -CommandType Application | Out-Null
  $env:GH_HOST = 'github.com'
  & gh auth status --hostname github.com
  if ($LASTEXITCODE -ne 0) { throw 'Sign in with gh auth login --hostname github.com, then run this launcher again.' }
  $owner = (& gh api --hostname github.com user --jq .login)
  if ($LASTEXITCODE -ne 0 -or $owner -notmatch '^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$') { throw 'Cannot verify the signed-in GitHub account.' }
  $ownerId = (& gh api --hostname github.com user --jq .id)
  if ($LASTEXITCODE -ne 0 -or $ownerId -notmatch '^[0-9]+$') { throw 'Cannot verify the GitHub account id.' }
  if (!$Name) {
    $Name = Read-Host 'New repository name [timekeeper-office]'
    if (!$Name) { $Name = 'timekeeper-office' }
  }
  if ($Name -notmatch '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$' -or $Name.EndsWith('.git')) { throw 'Invalid new repository name.' }
  if (!$Visibility) {
    $Visibility = Read-Host 'Visibility (private/public) [private]'
    if (!$Visibility) { $Visibility = 'private' }
  }
  if ($Visibility -notin @('private','public')) { throw 'Visibility must be private or public.' }
  $fullName = "$owner/$Name"
  $previousErrors = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $null = & gh repo view $fullName --json name 2>$null
  $alreadyExists = $LASTEXITCODE -eq 0
  $ErrorActionPreference = $previousErrors
  if ($alreadyExists) { throw "$fullName already exists." }
  if ((Read-Host "Create new $Visibility repository $fullName and upload the reviewed source? Type YES") -cne 'YES') {
    Write-Host 'Cancelled.'; exit 0
  }
  $tempPath = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
  $stageDir = Join-Path $tempPath ('timekeeper-github-' + [Guid]::NewGuid().ToString('N'))
  [IO.Directory]::CreateDirectory($stageDir) | Out-Null
  foreach ($relative in ($files + @($manifestName))) {
    $to = Join-Path $stageDir $relative
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to)) | Out-Null
    [IO.File]::Copy((Join-Path $releaseRoot $relative),$to,$false)
    if ($relative -ne $manifestName -and (File-Digest $to) -ine $reviewed[$relative]) {
      throw 'Source changed while preparing the upload.'
    }
  }
  & git -C $stageDir init -q -b main
  if ($LASTEXITCODE -ne 0) { throw 'Cannot initialize temporary source repository.' }
  & git -C $stageDir config credential.https://github.com.helper '!gh auth git-credential'
  if ($LASTEXITCODE -ne 0) { throw 'Cannot configure Git credentials for the temporary repository.' }
  & git -C $stageDir -c core.autocrlf=false add --force --all
  if ($LASTEXITCODE -ne 0) { throw 'Cannot stage the verified source files.' }
  & git -C $stageDir -c "user.name=$owner" -c "user.email=$ownerId+$owner@users.noreply.github.com" -c commit.gpgSign=false commit -qm 'Publish reviewed Timekeeper Office sources'
  if ($LASTEXITCODE -ne 0) { throw 'Cannot commit the reviewed source files.' }
  # gh creates a new repository first and returns an error if the name already exists.
  # There is no fallback to an existing remote, and no force-push command.
  & gh repo create $fullName "--$Visibility" "--source=$stageDir" --remote origin --push
  if ($LASTEXITCODE -ne 0) { throw 'GitHub creation or initial push did not complete. Check repository status before retrying.' }
  Write-Host "Published https://github.com/$fullName"
} catch {
  Write-Error -ErrorAction Continue $_.Exception.Message
  exit 1
} finally {
  if ($stageDir -and (Test-Path -LiteralPath $stageDir)) {
    $actualStage = (Get-Item -LiteralPath $stageDir).FullName
    if ([IO.Path]::GetDirectoryName($actualStage) -eq $tempPath -and [IO.Path]::GetFileName($actualStage) -match '^timekeeper-github-[a-f0-9]{32}$') {
      Remove-Item -LiteralPath $actualStage -Recurse -Force
    }
  }
}
