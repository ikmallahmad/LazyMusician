# Builds the zip to upload to the Chrome Web Store (only the files the extension needs).
# Run from the project folder:  powershell -ExecutionPolicy Bypass -File store\package.ps1
# Uses .NET directly so paths inside the zip use "/" (Compress-Archive on PowerShell 5.1 writes "\",
# which the Chrome Web Store can reject).
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content "$root\manifest.json" -Raw | ConvertFrom-Json).version
$out = Join-Path $root "dist\LazyMusician-$version.zip"
New-Item -ItemType Directory -Force (Split-Path $out) | Out-Null
Remove-Item $out -ErrorAction SilentlyContinue
$files = @(Get-ChildItem $root -File | Where-Object { $_.Extension -in '.json', '.js', '.html', '.css' -or $_.Name -eq 'LICENSE' }) +
         @(Get-ChildItem "$root\icons" -Filter *.png)
$zip = [IO.Compression.ZipFile]::Open($out, 'Create')
try {
  foreach ($f in $files) {
    $name = $f.FullName.Substring($root.Length + 1).Replace('\', '/')
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $f.FullName, $name, 'Optimal')
  }
} finally { $zip.Dispose() }
Write-Host "Created $out ($($files.Count) files)"
