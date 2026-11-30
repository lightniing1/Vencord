param(
    [ValidateSet("auto", "stable", "ptb", "canary")]
    [string]$Branch = "auto",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$Repo = "lightniing1/Vencord"
$InstallDir = Join-Path $env:APPDATA "VencordP2P"
$DistDir = Join-Path $InstallDir "dist"
$InstallerExe = Join-Path $InstallDir "VencordInstallerCli.exe"
$InstallerUrl = "https://github.com/Vencord/Installer/releases/latest/download/VencordInstallerCli.exe"
$Headers = @{ "User-Agent" = "VencordP2P-Installer" }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

Write-Host "[P2PStream] Downloading official VencordInstallerCli.exe..." -ForegroundColor Cyan
Invoke-WebRequest -Uri $InstallerUrl -OutFile $InstallerExe -Headers $Headers -UseBasicParsing

$prevUserDataDir = $env:VENCORD_USER_DATA_DIR
$prevDevInstall = $env:VENCORD_DEV_INSTALL

try {
    $env:VENCORD_USER_DATA_DIR = $InstallDir
    $env:VENCORD_DEV_INSTALL = "1"

    if ($Uninstall) {
        Write-Host "[P2PStream] Uninstalling Vencord P2P from Discord ($Branch)..." -ForegroundColor Yellow
        & $InstallerExe -uninstall -branch $Branch
        if ($LASTEXITCODE -ne 0) {
            throw "VencordInstallerCli uninstall failed with exit code $LASTEXITCODE"
        }
        Write-Host "[P2PStream] Uninstalled cleanly. Restart Discord." -ForegroundColor Green
        exit 0
    }

    Write-Host "[P2PStream] Fetching latest standalone release from github.com/$Repo..." -ForegroundColor Cyan
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $Headers
    if (-not $release -or -not $release.assets) {
        throw "Could not find any release assets at https://api.github.com/repos/$Repo/releases/latest"
    }

    New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

    $coreFiles = @(
        "patcher.js",
        "preload.js",
        "renderer.js",
        "renderer.css",
        "vencordDesktopMain.js",
        "vencordDesktopPreload.js",
        "vencordDesktopRenderer.js"
    )

    foreach ($asset in $release.assets) {
        $isCore = $coreFiles -contains $asset.name
        $isLegal = ($coreFiles | Where-Object { $asset.name -eq "$_.LEGAL.txt" }).Count -gt 0
        if ($isCore -or $isLegal) {
            $outPath = Join-Path $DistDir $asset.name
            Write-Host "  -> Downloading $($asset.name)"
            Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $outPath -Headers $Headers -UseBasicParsing
        }
    }

    foreach ($required in @("patcher.js", "preload.js", "renderer.js", "renderer.css")) {
        $reqPath = Join-Path $DistDir $required
        if (-not (Test-Path $reqPath) -or (Get-Item $reqPath).Length -le 0) {
            throw "Required standalone asset missing or empty: $reqPath"
        }
    }

    Write-Host "[P2PStream] Injecting standalone Vencord ($($release.name)) into Discord ($Branch)..." -ForegroundColor Cyan
    & $InstallerExe -install -branch $Branch
    if ($LASTEXITCODE -ne 0) {
        throw "VencordInstallerCli install failed with exit code $LASTEXITCODE"
    }

    Write-Host ""
    Write-Host "[P2PStream] Installed $($release.name) into $DistDir" -ForegroundColor Green
    Write-Host "[P2PStream] Fully quit Discord from the system tray and reopen it." -ForegroundColor Green
    Write-Host "[P2PStream] Future Vencord + P2PStream updates arrive automatically via Settings -> Vencord -> Updater." -ForegroundColor Cyan
} finally {
    if ($null -eq $prevUserDataDir) {
        Remove-Item Env:VENCORD_USER_DATA_DIR -ErrorAction SilentlyContinue
    } else {
        $env:VENCORD_USER_DATA_DIR = $prevUserDataDir
    }
    if ($null -eq $prevDevInstall) {
        Remove-Item Env:VENCORD_DEV_INSTALL -ErrorAction SilentlyContinue
    } else {
        $env:VENCORD_DEV_INSTALL = $prevDevInstall
    }
}
