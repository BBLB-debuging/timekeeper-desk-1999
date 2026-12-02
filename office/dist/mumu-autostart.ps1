[CmdletBinding()]
param(
    [ValidateSet('Start','Discover','Status','Install','Remove','Run')][string] $Mode = 'Start',
    [string] $M9A,
    [string] $Adb,
    [string] $Node,
    [string] $Address,
    [switch] $Interactive,
    [switch] $Open,
    [switch] $Json
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
$origin = 'http://127.0.0.1:4799/'
$configPath = Join-Path $env:LOCALAPPDATA 'TimekeeperOffice\runtime-v1.json'

function Reply($data) {
    if ($Json) { [Console]::WriteLine(($data | ConvertTo-Json -Compress -Depth 3)) }
    else { [Console]::WriteLine($data.message) }
}

function Known-Roots {
    $dir = Get-Item -LiteralPath $PSScriptRoot
    for ($i=0; $i -lt 4 -and $dir; $i++) {
        $dir.FullName
        Join-Path $dir.FullName 'work'
        $dir = $dir.Parent
    }
    Join-Path $env:LOCALAPPDATA 'TimekeeperOffice'
    Join-Path $env:USERPROFILE 'Downloads'
}

function Candidates([string]$kind) {
    if ($kind -eq 'Node') {
        Join-Path $PSScriptRoot 'node.exe'
        Join-Path $env:LOCALAPPDATA 'TimekeeperOffice\app\node.exe'
        foreach ($base in $searchRoots) {
            Join-Path $base 'timekeeper-runtime\node.exe'
            Join-Path $base 'node\node.exe'
        }
        if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'nodejs\node.exe' }
        Get-Command node.exe -CommandType Application -All -ErrorAction SilentlyContinue | ForEach-Object Source
    } elseif ($kind -eq 'M9A') {
        foreach ($base in $searchRoots) {
            $base
            if (Test-Path -LiteralPath $base -PathType Container) {
                Get-ChildItem -LiteralPath $base -Directory -Filter 'm9a*' -ErrorAction SilentlyContinue |
                    Sort-Object LastWriteTime -Descending | ForEach-Object FullName
            }
        }
    } else {
        foreach ($processName in 'MuMuPlayer','MuMuManager','MuMuVMMHeadless') {
            Get-Process -Name $processName -ErrorAction SilentlyContinue | ForEach-Object {
                if ($_.Path) { Join-Path (Split-Path -Parent $_.Path) 'adb.exe' }
            }
        }
        $uninstalls = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
                        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
                        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall')
        Get-ChildItem -Path $uninstalls -ErrorAction SilentlyContinue |
            Get-ItemProperty -ErrorAction SilentlyContinue | Where-Object DisplayName -Match 'MuMu' | ForEach-Object {
                $homeDir = $_.InstallLocation
                if (!$homeDir -and $_.UninstallString -match '^\s*"([^"]+\.exe)"') { $homeDir = Split-Path -Parent $Matches[1] }
                if ($homeDir) { Join-Path $homeDir 'shell\adb.exe' }
            }
        foreach ($base in $searchRoots) { Join-Path $base 'shell\adb.exe' }
        if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'Netease\MuMuPlayer-12.0\shell\adb.exe' }
    }
}

function Valid([string]$kind, [string]$candidate) {
    if ([string]::IsNullOrWhiteSpace($candidate)) { return $false }
    if ($kind -eq 'M9A') {
        foreach ($file in 'python\python.exe','interface.json','agent\main.py','tasks\Combat.json','resource\base\pipeline\combat.json') {
            if (!(Test-Path -LiteralPath (Join-Path $candidate $file) -PathType Leaf)) { return $false }
        }
        return $true
    }
    $fileName = if ($kind -eq 'Node') { 'node.exe' } else { 'adb.exe' }
    if ([IO.Path]::GetFileName($candidate) -ine $fileName -or !(Test-Path -LiteralPath $candidate -PathType Leaf)) { return $false }
    if ($kind -eq 'Adb') { return $true }
    if ($candidate -match '\\WindowsApps\\OpenAI\.Codex|\\\.codex\\') { return $false }
    try {
        $version = & $candidate --version 2>$null
        return ($LASTEXITCODE -eq 0 -and "$version" -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20)
    } catch { return $false }
}

function Resolve-Tool([string]$kind, [string]$explicit, [string]$help) {
    if ($explicit) { $options = @($explicit) }
    else {
        $options = @($saved.$kind, [Environment]::GetEnvironmentVariable("TIMEKEEPER_$kind")) + @(Candidates $kind)
    }
    foreach ($path in ($options | Where-Object { $_ } | Select-Object -Unique)) {
        if (Valid $kind $path) { return (Get-Item -LiteralPath $path).FullName }
    }
    if ($Interactive) {
        Add-Type -AssemblyName System.Windows.Forms
        if ($kind -eq 'M9A') {
            $picker = New-Object Windows.Forms.FolderBrowserDialog
            $picker.Description = $help
            $picker.ShowNewFolderButton = $false
        } else {
            $picker = New-Object Windows.Forms.OpenFileDialog
            $picker.Title = $help
            $fileName = if ($kind -eq 'Node') { 'node.exe' } else { 'adb.exe' }
            $picker.Filter = "$fileName|$fileName"
        }
        try {
            if ($picker.ShowDialog() -eq [Windows.Forms.DialogResult]::OK) {
                $path = if ($kind -eq 'M9A') { $picker.SelectedPath } else { $picker.FileName }
                if (Valid $kind $path) { return (Get-Item -LiteralPath $path).FullName }
            }
        } finally { $picker.Dispose() }
    }
    throw $help
}

function Read-Tools {
    $saved = if (Test-Path -LiteralPath $configPath) {
        try { Get-Content -Raw -Encoding UTF8 -LiteralPath $configPath | ConvertFrom-Json } catch { @{} }
    } else { @{} }
    $searchRoots = @(Known-Roots | Select-Object -Unique)
    $endpoint = if ($Address) { $Address } elseif ($saved.Address) { $saved.Address } else { '127.0.0.1:16384' }
    if ($endpoint -notmatch '^127\.0\.0\.1:(\d{1,5})$' -or [int]$Matches[1] -lt 1 -or [int]$Matches[1] -gt 65535) { throw 'ADB 地址须为 127.0.0.1 加有效端口。' }
    return [ordered]@{
        Node = Resolve-Tool Node $Node '请安装 Node.js 20 或以上版本，或选择独立发行版的 node.exe。'
        M9A = Resolve-Tool M9A $M9A '请选择 M9A v4.15.1 Windows CLI 完整解压目录，其中须有 interface.json、python 和 resource。'
        Adb = Resolve-Tool Adb $Adb '请选择 MuMu 12 安装目录 shell 文件夹里的 adb.exe。'
        Address = $endpoint
    }
}

function Save-Tools($paths) {
    $folder = Split-Path -Parent $configPath
    [void][IO.Directory]::CreateDirectory($folder)
    $temp = Join-Path $folder ('runtime-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [IO.File]::WriteAllText($temp, ($paths | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
        if ([IO.File]::Exists($configPath)) { [IO.File]::Replace($temp, $configPath, $temp + '.bak') }
        else { [IO.File]::Move($temp, $configPath) }
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
        if ([IO.File]::Exists($temp + '.bak')) { [IO.File]::Delete($temp + '.bak') }
    }
}

function Native-Arg([string]$value) {
    if ($value.Contains('"')) { throw '文件路径包含无效引号。' }
    return '"' + ($value -replace '(\\+)$', '$1$1') + '"'
}

function Runner-Args($paths) {
    $runner = (Get-Item -LiteralPath (Join-Path $PSScriptRoot 'mumu-runner.cjs')).FullName
    return (@($runner,$paths.M9A,$paths.Adb,$paths.Address) | ForEach-Object { Native-Arg $_ }) -join ' '
}

function Local-Ready {
    $request = [Net.HttpWebRequest]::Create($origin + 'api/status')
    $request.Proxy = $null
    $request.Timeout = 1000
    $request.ReadWriteTimeout = 1000
    $request.AllowAutoRedirect = $false
    $response = $null
    try {
        $response = $request.GetResponse()
        $reader = New-Object IO.StreamReader($response.GetResponseStream())
        try { $row = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
        return ($row.token -match '^[0-9a-f]{48}$' -and [bool]$row.state)
    } catch { return $false } finally { if ($response) { $response.Dispose() } }
}

try {
    if ($Mode -in 'Status','Install','Remove') {
        $owner = [Security.Principal.WindowsIdentity]::GetCurrent()
        $name = 'TimekeeperOffice-MuMu-' + $owner.User.Value
        $scheduler = New-Object -ComObject Schedule.Service
        $scheduler.Connect()
        $folder = $scheduler.GetFolder('\')
        try { $existing = $folder.GetTask($name) }
        catch { if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }; $existing = $null }
        if ($Mode -eq 'Status') {
            $enabled = $null -ne $existing -and $existing.Enabled
            $message = if ($enabled) { '已启用登录 Windows 后自动启动。' } else { '登录 Windows 后自动启动已关闭。' }
        } elseif ($Mode -eq 'Remove') {
            if ($existing) { $folder.DeleteTask($name, 0) }
            $enabled = $false; $message = '已关闭当前用户的登录自启。'
        } else {
            $paths = Read-Tools
            $task = $scheduler.NewTask(0)
            $task.RegistrationInfo.Description = '司辰事务所本机执行器'
            $task.Principal.UserId = $owner.User.Value
            $task.Principal.LogonType = 3
            $task.Principal.RunLevel = 0
            $trigger = $task.Triggers.Create(9)
            $trigger.UserId = $owner.User.Value
            $action = $task.Actions.Create(0)
            $action.Path = $paths.Node
            $action.Arguments = Runner-Args $paths
            $action.WorkingDirectory = $PSScriptRoot
            $task.Settings.StartWhenAvailable = $true
            $task.Settings.DisallowStartIfOnBatteries = $false
            $task.Settings.StopIfGoingOnBatteries = $false
            $task.Settings.ExecutionTimeLimit = 'PT0S'
            $task.Settings.MultipleInstances = 2
            $task.Settings.RestartCount = 3
            $task.Settings.RestartInterval = 'PT1M'
            Save-Tools $paths
            [void]$folder.RegisterTaskDefinition($name, $task, 6, $owner.User.Value, $null, 3, $null)
            $enabled = $true; $message = '已为当前用户启用登录 Windows 后自动启动。'
        }
        Reply @{ok=$true;enabled=[bool]$enabled;message=$message}
    } elseif ($Mode -eq 'Discover') {
        $paths = Read-Tools
        Reply @{ok=$true;paths=$paths;message='已找到独立 Node.js、M9A 和 MuMu ADB。'}
    } else {
        if (!(Local-Ready)) {
            $paths = Read-Tools
            $argsLine = Runner-Args $paths
            $proc = Start-Process -FilePath $paths.Node -ArgumentList $argsLine -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
            for ($i=0; $i -lt 24 -and !(Local-Ready) -and !$proc.HasExited; $i++) { Start-Sleep -Milliseconds 250 }
            if (!(Local-Ready)) { throw '执行器未能监听 127.0.0.1:4799。请检查端口占用和解压包的完整性。' }
            Save-Tools $paths
        }
        if ($Open) { Start-Process -FilePath $origin -WindowStyle Normal }
        Reply @{ok=$true;message='司辰事务所已在本机运行：http://127.0.0.1:4799/'}
        if ($Mode -eq 'Run' -and $proc) { $proc.WaitForExit(); exit $proc.ExitCode }
    }
    exit 0
} catch {
    Reply @{ok=$false;enabled=$null;message=$_.Exception.Message}
    exit 1
}
