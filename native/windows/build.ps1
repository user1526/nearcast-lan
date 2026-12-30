# Run with Windows PowerShell 5.1 or pwsh on 64-bit Windows.
[CmdletBinding()]
param(
    [string] $RuntimeZip,
    [string] $NodeDirectory,
    [string] $WebView2Sdk,
    [ValidatePattern('^[a-zA-Z0-9]{1,24}$')][string] $CheckId,
    [switch] $Publish,
    [switch] $Bundle
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
. "$PSScriptRoot\icon.ps1"

$root = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$current = (Get-Content -LiteralPath "$root\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
$version = if ($env:NEARCAST_NATIVE_VERSION) { $env:NEARCAST_NATIVE_VERSION } else { $current }
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $version -notin '0.4.0','0.5.0','0.6.0','0.7.0',$current) { throw 'Unsupported NEARCAST_NATIVE_VERSION.' }
if ($Publish -and $version -ne $current) { throw 'Only the package.json version can be published. Use -Bundle for a historical build under artifacts.' }
if ($CheckId -and $Publish) { throw 'A check build cannot be published.' }
$series = ([version]$version).ToString(2)
$preview = $version -ne '0.4.0'
$folder = if ($preview) { "windows-$version" } else { 'windows' }
$work = if ($CheckId) { "$root\artifacts\$folder-dev-$CheckId" } else { "$root\artifacts\$folder" }
$target = if ($Publish) { "$root\release\$folder" } else { $work }
$bin = "$target\Nearcast"
$fx = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319"
if (!$RuntimeZip -and $preview) {
    $RuntimeZip = "$root\artifacts\native-$series\Nearcast-native-$version.zip"
} elseif (!$RuntimeZip) {
    $archiveRoot = "$root\release-archive\$version"
    $source = if ($version -ne $current -and (Test-Path -LiteralPath $archiveRoot -PathType Container)) { $archiveRoot } else { "$root\release" }
    $RuntimeZip = "$source\Nearcast-mobile-$version.zip"
    if (!(Test-Path -LiteralPath $RuntimeZip)) { $RuntimeZip = "$source\Nearcast-$version.zip" }
}
if (!$NodeDirectory) {
    $NodeDirectory = "$root\artifacts\native-tools\windows-node"
    if (!(Test-Path -LiteralPath $NodeDirectory) -and (Test-Path -LiteralPath "$root\release\Nearcast\node.exe")) {
        $NodeDirectory = "$root\release\Nearcast"
    }
}
if (!$WebView2Sdk) {
    $packages = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { "$env:USERPROFILE\.nuget\packages" }
    $WebView2Sdk = "$packages\microsoft.web.webview2\1.0.4314.35"
}
$runtime = (Get-Item -LiteralPath $RuntimeZip).FullName
$node = Get-Item -LiteralPath "$NodeDirectory\node.exe"
if ($node.VersionInfo.FileMajorPart -lt 24) { throw 'Windows x64 Node 24 or newer is required.' }
$pe = [IO.BinaryReader]::new([IO.File]::OpenRead($node.FullName))
try {
    $pe.BaseStream.Position = 60
    $pe.BaseStream.Position = $pe.ReadInt32() + 4
    if ($pe.ReadUInt16() -ne 0x8664) { throw 'Use the x64 build of Node.' }
} finally { $pe.Dispose() }

$roslyn = @(dotnet --list-sdks | ForEach-Object {
    if ($_ -match '^([6-9]|\d{2,})\.\S+ \[(.+)\]$') { Join-Path $Matches[2] (($_ -split ' ')[0] + '\Roslyn\bincore\csc.dll') }
}) | Select-Object -Last 1
if (!$roslyn) { throw 'Install the .NET SDK 6+ for its compiler. No runtime is needed on user machines beyond .NET Framework 4.8.' }
foreach ($folder in @($work, $bin, "$work\data")) { [void][IO.Directory]::CreateDirectory($folder) }
Export-NearcastIcon "$root\public\mark.svg" "$work\Nearcast.ico"

# Stage only vetted runtime artifacts. Do not copy a previously used host directory.
$assets = @('app/host.mjs','dist/index.html','dist/app.js','dist/app.css','dist/mark.svg','dist/live-processor.js')
$zip = [IO.Compression.ZipFile]::OpenRead($runtime)
try {
    foreach ($optional in @('receiver-processor.js', 'nearcast-android.apk', 'nearcast-tv.apk')) {
        if ($zip.GetEntry("Nearcast/dist/$optional")) { $assets += "dist/$optional" }
    }
    if ($Publish -and $assets -notcontains 'dist/receiver-processor.js') { throw 'Missing receiver-processor.js' }
    if ($Publish -and $preview -and ($assets -notcontains 'dist/nearcast-android.apk' -or $assets -notcontains 'dist/nearcast-tv.apk')) {
        throw 'The preview must include both APKs. Run node scripts/native-build.mjs --embed-apks first.'
    }
    foreach ($path in ($assets + @('THIRD-PARTY-NOTICES.txt','package.json'))) {
        $entry = $zip.GetEntry("Nearcast/$path")
        if (!$entry) { throw "Missing runtime file: $path" }
        $name = [IO.Path]::GetFileName($path)
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,"$work\data\$name",$true)
    }
} finally { $zip.Dispose() }
$runtimeVersion = (Get-Content -LiteralPath "$work\data\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($Publish -and $runtimeVersion -ne $version) { throw "Release requires version $version of the standard host." }

$files = [ordered]@{
    'Nearcast.exe.config' = "$PSScriptRoot\Nearcast.exe.config"
    'Microsoft.Web.WebView2.Core.dll' = "$WebView2Sdk\lib\net462\Microsoft.Web.WebView2.Core.dll"
    'Microsoft.Web.WebView2.WinForms.dll' = "$WebView2Sdk\lib\net462\Microsoft.Web.WebView2.WinForms.dll"
    'WebView2Loader.dll' = "$WebView2Sdk\runtimes\win-x64\native\WebView2Loader.dll"
    'WEBVIEW2-LICENSE.txt' = "$WebView2Sdk\LICENSE.txt"
    'WEBVIEW2-NOTICE.txt' = "$WebView2Sdk\NOTICE.txt"
    'node.exe' = $node.FullName
    'NODE-LICENSE.txt' = "$NodeDirectory\NODE-LICENSE.txt"
    'THIRD-PARTY-NOTICES.txt' = "$work\data\THIRD-PARTY-NOTICES.txt"
    'README.txt' = if (!$preview) { "$root\docs\windows.md" } elseif ($version -eq '0.5.0') { "$root\docs\windows-native-preview.md" } else { "$root\docs\windows-native-$series.md" }
}
foreach ($file in $files.GetEnumerator()) {
    $to = "$bin\$($file.Key)"
    if (!(Test-Path -LiteralPath $to) -or (Get-FileHash -LiteralPath $file.Value).Hash -ne (Get-FileHash -LiteralPath $to).Hash) {
        [IO.File]::Copy($file.Value, $to, $true)
    }
}
foreach ($filename in @('AssemblyInfo.cs','Nearcast.manifest')) {
    $template = [IO.File]::ReadAllText("$PSScriptRoot\$filename")
    [IO.File]::WriteAllText("$work\$filename",$template.Replace('0.4.0.0',"$version.0"))
}
$argsCommon = @('/nologo','/noconfig','/nostdlib+','/langversion:10','/target:winexe','/platform:x64','/codepage:65001','/deterministic+','/optimize+',
    '/utf8output', '/warnaserror+', "/win32manifest:$work\Nearcast.manifest", "/win32icon:$work\Nearcast.ico")
foreach ($assembly in @('mscorlib','System','System.Core','System.Drawing','System.Windows.Forms','System.IO.Compression','System.IO.Compression.FileSystem')) {
    $argsCommon += "/reference:$fx\$assembly.dll"
}
$main = $argsCommon + @("/reference:$fx\System.Web.Extensions.dll","/reference:$fx\System.Security.dll",
    "/reference:$bin\Microsoft.Web.WebView2.Core.dll", "/reference:$bin\Microsoft.Web.WebView2.WinForms.dll",
    "/out:$bin\Nearcast.exe")
foreach ($path in $assets) {
    $name = [IO.Path]::GetFileName($path)
    $main += "/resource:$work\data\$name,$path"
}
foreach ($path in @('dashboard.html','dashboard.css','dashboard.mjs','lifetime.mjs')) { $main += "/resource:$PSScriptRoot\$path,$path" }
if ($preview) { $main += "/resource:$PSScriptRoot\gateway.mjs,gateway.mjs" }
$main += "$work\AssemblyInfo.cs"
$main += @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.cs' -File | Where-Object { $_.Name -notin 'Portable.cs','AssemblyInfo.cs' } | ForEach-Object { $_.FullName })
& dotnet $roslyn @main
if ($LASTEXITCODE) { throw 'Nearcast.exe failed to compile.' }
Write-Output "Built $bin\Nearcast.exe (runtime $runtimeVersion, Node $($node.VersionInfo.FileVersion))"
if (!$Bundle -and !$Publish) { return }

$archive = "$target\Nearcast-Windows-x64-$version.zip"
$portable = "$target\Nearcast-Windows-x64-$version.exe"
$stream = [IO.File]::Create($archive)
try {
    $payload = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in (@('Nearcast.exe') + @($files.Keys))) {
            $entry = $payload.CreateEntry("Nearcast/$name",[IO.Compression.CompressionLevel]::Optimal)
            $entry.LastWriteTime = [DateTimeOffset]::new(2026,1,1,0,0,0,[TimeSpan]::Zero)
            $source = [IO.File]::OpenRead("$bin\$name")
            $output = $entry.Open()
            try { $source.CopyTo($output) }
            finally { $output.Dispose(); $source.Dispose() }
        }
    } finally { $payload.Dispose() }
} finally { $stream.Dispose() }
$loader = $argsCommon + @("/out:$portable", "/resource:$archive,portable.zip", "$work\AssemblyInfo.cs", "$PSScriptRoot\Portable.cs")
& dotnet $roslyn @loader
if ($LASTEXITCODE) { throw 'Portable EXE failed to compile.' }
$checksums = foreach ($path in @($portable, $archive, "$bin\Nearcast.exe")) {
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
    $hash + '  ' + $path.Substring($target.Length + 1).Replace('\','/')
}
[IO.File]::WriteAllLines("$target\SHA256SUMS-Windows-$version.txt", [string[]]$checksums)
Write-Output $checksums
