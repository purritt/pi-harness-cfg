[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')]
    [string]$Distribution,
    [Parameter(ParameterSetName='Install')]
    [switch]$StartNow,
    [Parameter(ParameterSetName='Remove', Mandatory)]
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$startup = [Environment]::GetFolderPath('Startup')
$path = Join-Path $startup "Pi WSL - $Distribution.lnk"
$description = "Pi Harness - start WSL ($Distribution) at sign-in"
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($path)
if ((Test-Path -LiteralPath $path) -and $link.Description -cne $description) {
    throw "Unmanaged shortcut already exists at $path"
}
if ($Remove) {
    if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path }
    Write-Output "Startup shortcut removed. Running sessions were left alone."
    return
}

$system = [Environment]::SystemDirectory
$wsl = Join-Path $system 'wsl.exe'
& $wsl --distribution $Distribution --cd '~' --exec /bin/sh -c 'test -x /usr/bin/flock && test -x /usr/bin/sleep && mkdir -p .cache'
if ($LASTEXITCODE -ne 0) { throw 'Check the distribution, flock, sleep and the Linux home directory.' }

# Keep one Linux process alive per user. Manual WSL shutdown releases the lock.
$options = "--distribution $Distribution --cd ~ --exec /usr/bin/flock -n -F .cache/pi-wsl-autostart.lock /usr/bin/sleep infinity"
$command = "Start-Process -WindowStyle Hidden -FilePath 'wsl.exe' -ArgumentList '$options'"
$link.TargetPath = Join-Path $system 'WindowsPowerShell\v1.0\powershell.exe'
$link.WorkingDirectory = $system
$link.Arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $command + '"'
$link.Description = $description
$link.WindowStyle = 7
$link.Save()
Write-Output "Installed: $path"
if ($StartNow) { Start-Process -FilePath $path -WindowStyle Hidden }
