# Isolated smoke test, no LAN listeners, hardware playback or global installs.
[CmdletBinding()]
param([switch] $Published, [switch] $Bundle, [string] $RuntimeZip,
    [ValidatePattern('^[a-zA-Z0-9]{1,24}$')][string] $CheckId)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$current = (Get-Content -LiteralPath "$root\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
$version = if ($env:NEARCAST_NATIVE_VERSION) { $env:NEARCAST_NATIVE_VERSION } else { $current }
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $version -notin '0.4.0','0.5.0','0.6.0','0.7.0',$current) { throw 'Unsupported NEARCAST_NATIVE_VERSION.' }
if ($CheckId -and $Published) { throw 'Check builds live outside the release folder.' }
$series = ([version]$version).ToString(2)
$historical = $Published -and $version -ne $current
$archiveRoot = "$root\release-archive\$version"
$source = if ($historical -and (Test-Path -LiteralPath $archiveRoot -PathType Container)) { $archiveRoot } else { "$root\release" }
$preview = $version -ne '0.4.0'
$folder = if ($preview) { "windows-$version" } else { 'windows' }
$target = if ($Published) { "$source\$folder" } elseif ($CheckId) { "$root\artifacts\$folder-dev-$CheckId" } else { "$root\artifacts\$folder" }
$programs = @("$target\Nearcast\Nearcast.exe")
if ($Published -or $Bundle) {
    $programs += "$target\Nearcast-Windows-x64-$version.exe"
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $expected = @('Nearcast.exe', 'Nearcast.exe.config', 'node.exe', 'NODE-LICENSE.txt', 'THIRD-PARTY-NOTICES.txt',
        'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll',
        'WEBVIEW2-LICENSE.txt', 'WEBVIEW2-NOTICE.txt', 'README.txt')
    $bundleFile = "$target\Nearcast-Windows-x64-$version.zip"
    $archive = [IO.Compression.ZipFile]::OpenRead($bundleFile)
    try {
        if ($archive.Entries.Count -ne $expected.Count) { throw 'Unexpected ZIP contents' }
        foreach ($name in $expected) {
            $entry = $archive.GetEntry("Nearcast/$name")
            if (!$entry) { throw "Missing ZIP entry: $name" }
            $stream = $entry.Open()
            try {
                if ((Get-FileHash -InputStream $stream).Hash -ne (Get-FileHash -LiteralPath "$target\Nearcast\$name").Hash) {
                    throw "Different file in ZIP: $name"
                }
            } finally { $stream.Dispose() }
        }
    } finally { $archive.Dispose() }
    # Compare the bytes actually shipped by both executables with the current
    # release inputs. A successful launch alone cannot detect a stale payload.
    $outer = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($programs[1]))
    $packed = $outer.GetManifestResourceStream('portable.zip')
    if (!$packed) { throw 'Missing embedded portable.zip' }
    try {
        if ((Get-FileHash -InputStream $packed).Hash -ne (Get-FileHash -LiteralPath $bundleFile).Hash) {
            throw 'Portable EXE contains a different ZIP'
        }
    } finally { $packed.Dispose() }
    if (!$RuntimeZip -and $Published) {
        $RuntimeZip = if ($preview) { "$root\artifacts\native-$series\Nearcast-native-$version.zip" } else { "$source\Nearcast-mobile-$version.zip" }
        if (!$preview -and !(Test-Path -LiteralPath $RuntimeZip)) { $RuntimeZip = "$source\Nearcast-$version.zip" }
    }
    if ($RuntimeZip) {
        $inner = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($programs[0]))
        $code = $inner.GetManifestResourceStream('gateway.mjs')
        if ($preview) {
            if (!$code) { throw 'Missing HTTPS guest gateway' }
            try {
                # An older EXE is verified against its release checksums, not today's desktop sources.
                if (!$historical -and (Get-FileHash -InputStream $code).Hash -ne (Get-FileHash -LiteralPath "$PSScriptRoot\gateway.mjs").Hash) {
                    throw 'Stale HTTPS guest gateway'
                }
            } finally { $code.Dispose() }
        } elseif ($code) { $code.Dispose(); throw 'Unexpected preview gateway' }
        $runtime = [IO.Compression.ZipFile]::OpenRead((Get-Item -LiteralPath $RuntimeZip).FullName)
        try {
            $paths = @('app/host.mjs','dist/index.html','dist/app.js','dist/app.css','dist/mark.svg',
                'dist/live-processor.js','dist/receiver-processor.js','dist/nearcast-android.apk','dist/nearcast-tv.apk')
            if ($Published -and [version]$version -ge [version]'0.6.0') {
                foreach ($program in $programs) {
                    $pe = [IO.BinaryReader]::new([IO.File]::OpenRead($program))
                    try {
                        $pe.BaseStream.Position = 0x3c
                        $pe.BaseStream.Position = $pe.ReadInt32()
                        if ($pe.ReadUInt32() -ne 0x4550 -or $pe.ReadUInt16() -ne 0x8664) {
                            throw "Expected an AMD64 executable: $program"
                        }
                    } finally { $pe.Dispose() }
                }
                if ($outer.GetManifestResourceNames().Length -ne 1) { throw 'Expected only portable.zip in wrapper' }
                $desktop = @('dashboard.html','dashboard.css','dashboard.mjs','lifetime.mjs')
                $resources = $paths + $desktop + 'gateway.mjs'
                if (Compare-Object $resources $inner.GetManifestResourceNames() -CaseSensitive) {
                    throw 'Unexpected Nearcast.exe resource list'
                }
                foreach ($name in $desktop) {
                    if ($historical) { continue }
                    $stream = $inner.GetManifestResourceStream($name)
                    try {
                        if ((Get-FileHash -InputStream $stream).Hash -ne (Get-FileHash -LiteralPath "$PSScriptRoot\$name").Hash) {
                            throw "Stale desktop resource: $name"
                        }
                    } finally { $stream.Dispose() }
                }
            }
            foreach ($path in $paths) {
                $expectedEntry = $runtime.GetEntry("Nearcast/$path")
                $actualStream = $inner.GetManifestResourceStream($path)
                if (!$actualStream -and !$expectedEntry -and $path.EndsWith('.apk')) { continue }
                if (!$actualStream -or !$expectedEntry) { throw "Mismatched resource list: $path" }
                $expectedStream = $expectedEntry.Open()
                try {
                    if ((Get-FileHash -InputStream $actualStream).Hash -ne (Get-FileHash -InputStream $expectedStream).Hash) {
                        throw "EXE contains stale runtime data: $path"
                    }
                } finally { $actualStream.Dispose(); $expectedStream.Dispose() }
            }
        } finally { $runtime.Dispose() }
        Write-Output 'PASS: embedded host, web client, audio processors and included APKs match the runtime ZIP'
    }
    if ($outer.GetName().Version.ToString() -ne "$version.0") { throw 'Incorrect wrapper assembly version' }
    $notes = if (!$preview) { "$root\docs\windows.md" } elseif ($version -eq '0.5.0') { "$root\docs\windows-native-preview.md" } else { "$root\docs\windows-native-$series.md" }
    if (!$historical -and (Get-FileHash -LiteralPath "$target\Nearcast\README.txt").Hash -ne (Get-FileHash -LiteralPath $notes).Hash) { throw 'Outdated README' }
    $hashes = Get-Content -LiteralPath "$target\SHA256SUMS-Windows-$version.txt"
    foreach ($item in @($programs + $bundleFile)) {
        $name = $item.Substring($target.Length + 1).Replace('\','/')
        $line = (Get-FileHash -LiteralPath $item).Hash.ToLowerInvariant() + '  ' + $name
        if ($hashes -notcontains $line) { throw "Missing checksum for $name" }
    }
    Write-Output 'PASS: allowlisted ZIP, licenses, folder bytes and SHA256 checksums'
}

function Remove-NearcastTestFolder([string] $Path, [string] $Run) {
    if (!(Test-Path -LiteralPath $Path)) { return }
    $resolved = (Resolve-Path -LiteralPath $Path).ProviderPath
    if (!$resolved.StartsWith($Run + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected test path' }
    for ($i = 0; $i -lt 10; $i++) {
        try { Remove-Item -LiteralPath $resolved -Recurse -Force; return }
        catch { Start-Sleep -Milliseconds 300 }
    }
    if (Test-Path -LiteralPath $resolved) { throw "Test process still using: $resolved" }
}

$fixture = $null
$previousFixture = $env:NEARCAST_TEST_GATEWAY
try {
if ($preview) {
    $fixtureScript = "$PSScriptRoot\gateway-checks.mjs"
    & "$target\Nearcast\node.exe" $fixtureScript
    if ($LASTEXITCODE) { throw 'Local gateway regression failed.' }
    $fixture = [Diagnostics.Process]::new()
    $fixture.StartInfo.FileName = "$target\Nearcast\node.exe"
    $fixture.StartInfo.Arguments = '"' + $fixtureScript + '" --fixture'
    $fixture.StartInfo.UseShellExecute = $false
    $fixture.StartInfo.CreateNoWindow = $true
    $fixture.StartInfo.WindowStyle = [Diagnostics.ProcessWindowStyle]::Hidden
    $fixture.StartInfo.RedirectStandardInput = $true
    $fixture.StartInfo.RedirectStandardOutput = $true
    [void]$fixture.Start()
    $reading = $fixture.StandardOutput.ReadLineAsync()
    if (!$reading.Wait(35000) -or $reading.Result -notmatch '^https://127\.0\.0\.1:\d+ [A-F0-9]{64}$') {
        throw 'Loopback HTTPS fixture failed to start.'
    }
    $env:NEARCAST_TEST_GATEWAY = $reading.Result
}
foreach ($program in $programs) {
    if ([Reflection.AssemblyName]::GetAssemblyName($program).Version.ToString() -ne "$version.0") { throw "Incorrect EXE version: $program" }
    $run = "$root\artifacts\windows-check-" + [Guid]::NewGuid().ToString('N').Substring(0,10)
    [void][IO.Directory]::CreateDirectory($run)
    Write-Output "Testing $program in $run"
    $child = Start-Process -FilePath $program -ArgumentList '--self-test' -WorkingDirectory $run -WindowStyle Hidden -PassThru
    if (!$child.WaitForExit(90000)) {
        [void]$child.CloseMainWindow()
        if (!$child.WaitForExit(6000)) { $child.Kill() }
        throw "Timed out in $run"
    }
    $work = @(Get-ChildItem -LiteralPath $run -Directory -Filter 'Nearcast-test-*')
    if ($work.Count -ne 1) { throw "No unique test output in $run (exit $($child.ExitCode))" }
    $directory = $work[0].FullName
    $report = Get-Content -LiteralPath "$directory\report.txt" -Encoding UTF8 -Raw
    Write-Output $report
    foreach ($part in @('Host','WebView')) { Remove-NearcastTestFolder "$directory\$part" $run }
    foreach ($cache in (Get-ChildItem -LiteralPath $run -Directory -Filter 'Portable-test-*')) {
        Remove-NearcastTestFolder $cache.FullName $run
    }
    if ($child.ExitCode -or !$report.Contains(' PASS') -or $report -match '(?m)^\d\S+ (FAILED |failure )') {
        throw "Test failed, exit $($child.ExitCode)."
    }
}
} finally {
    $env:NEARCAST_TEST_GATEWAY = $previousFixture
    if ($fixture) {
        try {
            $fixture.StandardInput.Close()
            if (!$fixture.WaitForExit(5000)) { $fixture.Kill() }
        } finally { $fixture.Dispose() }
    }
}
