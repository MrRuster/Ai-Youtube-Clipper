param(
    [string]$Thumbprint,
    [switch]$Preview
)

$ErrorActionPreference = 'Stop'
if (-not $Preview -and -not $Thumbprint) {
    throw 'Supply a trusted code-signing certificate thumbprint, or use -Preview for a local build.'
}
if ($Preview -and $Thumbprint) { throw 'Choose either -Preview or -Thumbprint.' }

$tauri = Split-Path $PSScriptRoot
$config = Get-Content (Join-Path $tauri 'tauri.conf.json') -Raw | ConvertFrom-Json
$sdk = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Directory |
    Where-Object { Test-Path (Join-Path $_.FullName 'x64\makeappx.exe') } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (-not $sdk) { throw 'Install Windows SDK with MakeAppx and SignTool.' }
$tools = Join-Path $sdk.FullName 'x64'
$output = Join-Path $tauri 'target\identity'
# Keep the installed preview intact until the user launches the new one.
$payloadDir = Join-Path $output 'payload'
if ($Preview) { $payloadDir = Join-Path $output 'preview' }
$assets = Join-Path $payloadDir 'Assets'
New-Item -ItemType Directory -Path $assets -Force | Out-Null
[xml]$manifest = Get-Content (Join-Path $PSScriptRoot 'AppxManifest.xml') -Raw
$manifest.Package.Identity.Version = "$($config.version).0"
if ($Preview) {
    $manifest.Package.Identity.Version = "$($config.version).3"
}
if ($Thumbprint) {
    $cert = Get-Item "Cert:\CurrentUser\My\$Thumbprint"
    if (-not $cert.HasPrivateKey) { throw 'The signing certificate needs a private key.' }
    $manifest.Package.Identity.Publisher = $cert.Subject
}
$manifest.Save((Join-Path $payloadDir 'AppxManifest.xml'))
Add-Type -AssemblyName System.Drawing
function Save-ClipperLogo([System.Drawing.Image]$Source, [string]$Name, [int]$Size) {
    $bitmap = [System.Drawing.Bitmap]::new($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    try {
        $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
        try {
            $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $graphics.DrawImage($Source, 0, 0, $Size, $Size)
        } finally {
            $graphics.Dispose()
        }
        $bitmap.Save((Join-Path $assets $Name), [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $bitmap.Dispose()
    }
}

$icon = [System.Drawing.Image]::FromFile((Join-Path $tauri 'icons\icon.png'))
try {
    Save-ClipperLogo $icon 'StoreLogo.png' 50
    Save-ClipperLogo $icon 'Square44x44Logo.png' 44
    Save-ClipperLogo $icon 'Square150x150Logo.png' 150
    foreach ($scale in 100, 125, 150, 200, 400) {
        Save-ClipperLogo $icon "StoreLogo.scale-$scale.png" ([int][math]::Round(50 * $scale / 100))
        Save-ClipperLogo $icon "Square44x44Logo.scale-$scale.png" ([int][math]::Round(44 * $scale / 100))
        Save-ClipperLogo $icon "Square150x150Logo.scale-$scale.png" ([int][math]::Round(150 * $scale / 100))
    }
    foreach ($size in 16, 20, 24, 30, 32, 36, 40, 44, 48, 60, 64, 72, 80, 96, 256) {
        Save-ClipperLogo $icon "Square44x44Logo.targetsize-$size.png" $size
        Save-ClipperLogo $icon "Square44x44Logo.targetsize-${size}_altform-unplated.png" $size
    }
} finally {
    $icon.Dispose()
}
$priConfig = Join-Path $output 'priconfig.xml'
$priOut = Join-Path $payloadDir 'resources.pri'
if (Test-Path $priConfig) { Remove-Item -Force $priConfig }
if (Test-Path $priOut) { Remove-Item -Force $priOut }
$makepri = Join-Path $tools 'makepri.exe'
if (-not (Test-Path $makepri)) { throw 'Install the Windows SDK MakePri tool to index the package icons.' }
& $makepri createconfig /cf $priConfig /dq en-US /o
if ($LASTEXITCODE) { throw 'MakePri createconfig failed.' }
# A single sparse package must carry every scale in its main resource map.
[xml]$pri = Get-Content $priConfig -Raw
[void]$pri.resources.RemoveChild($pri.resources.packaging)
$pri.Save($priConfig)
& $makepri new /pr $payloadDir /cf $priConfig /of $priOut /mn (Join-Path $payloadDir 'AppxManifest.xml') /o
if ($LASTEXITCODE) { throw 'MakePri new failed.' }
$package = Join-Path $output 'identity.msix'
# The executable lives outside the sparse package, in the installer directory.
& (Join-Path $tools 'makeappx.exe') pack /o /nv /d $payloadDir /p $package
if ($LASTEXITCODE) { throw 'MakeAppx failed.' }

$options = @('--', '--offline')
$override = @{ bundle = @{ windows = @{ nsis = @{ installerHooks = 'packaging/identity.nsh' } } } }
if ($Thumbprint) {
    # Tauri tracks the files in this map for both installation and removal.
    # Preserve the existing relative paths for workers, fonts and notices.
    $resources = @{}
    foreach ($pattern in $config.bundle.resources) {
        foreach ($file in Get-ChildItem -Path (Join-Path $tauri $pattern) -File) {
            $relative = [IO.Path]::GetRelativePath($tauri, $file.FullName).Replace('\', '/')
            $resources[$relative] = $relative.Replace('../', '_up_/')
        }
    }
    $resources['target/identity/payload/Assets'] = 'Assets'
    $resources['target/identity/payload/resources.pri'] = 'resources.pri'
    $override.bundle.resources = $resources
    $sign = Join-Path $tools 'signtool.exe'
    & $sign sign /sha1 $Thumbprint /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $package
    if ($LASTEXITCODE) { throw 'Package signing failed.' }
    & $sign verify /pa $package
    if ($LASTEXITCODE) { throw 'Package trust verification failed.' }
    $override.bundle.windows.certificateThumbprint = $Thumbprint
    $override.bundle.windows.digestAlgorithm = 'sha256'
    $override.bundle.windows.timestampUrl = 'http://timestamp.digicert.com'
    $override.bundle.windows.tsp = $true
} else {
    $options = @('--no-bundle', '--', '--offline')
}
$settings = Join-Path $output 'build.json'
$override | ConvertTo-Json -Depth 8 | Set-Content $settings -Encoding utf8
$previous = $env:CLIPPER_MSIX_PUBLISHER
Push-Location (Split-Path $tauri)
try {
    $env:CLIPPER_MSIX_PUBLISHER = $manifest.Package.Identity.Publisher
    & npm.cmd run tauri -- build --config $settings @options
    if ($LASTEXITCODE) { throw 'Tauri build failed.' }
    if ($Preview) {
        # Windows resolves sparse-package icons relative to the executable.
        $release = Join-Path $tauri 'target\release'
        $externalAssets = Join-Path $release 'Assets'
        New-Item -ItemType Directory -Path $externalAssets -Force | Out-Null
        Copy-Item -Path (Join-Path $assets '*.png') -Destination $externalAssets -Force
        Copy-Item -LiteralPath $priOut -Destination $release -Force
    }
} finally {
    $env:CLIPPER_MSIX_PUBLISHER = $previous
    Pop-Location
}
