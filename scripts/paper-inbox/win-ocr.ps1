# win-ocr.ps1 — read the text in an image with the OCR engine built into Windows 10/11.
# Runs entirely on this PC (no download, no network). Used by the Paper Inbox watcher for
# PERSONAL papers: Windows reads the printed text, then a local Ollama text model picks the
# vendor / total / date out of it — far more accurate on totals than asking a small vision
# model to read the photo directly.
#
# Usage: powershell -NoProfile -ExecutionPolicy Bypass -File win-ocr.ps1 -Path "C:\...\scan.jpg"
# Prints one recognised line per output line (UTF-8). Exit code 2 = OCR not available.

param([Parameter(Mandatory = $true)][string]$Path)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
} catch {
  [Console]::Error.WriteLine("Windows OCR is not available: $($_.Exception.Message)")
  exit 2
}

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Wait-WinRt($op, [Type]$type) {
  $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}

$full    = (Resolve-Path -LiteralPath $Path).ProviderPath
$file    = Wait-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($full)) ([Windows.Storage.StorageFile])
$stream  = Wait-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Wait-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap  = Wait-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $engine) {
  [Console]::Error.WriteLine('Windows OCR has no language pack for this user profile.')
  exit 2
}
$result = Wait-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$stream.Dispose()

# Windows returns the left column (item names, "TOTAL TT$") and the right column (amounts)
# as separate lines. Rebuild printed rows from word positions so "TOTAL TT$ 177.18" stays
# together — otherwise the text model has to guess which number belongs to which label.
$words = foreach ($line in $result.Lines) {
  foreach ($w in $line.Words) {
    $r = $w.BoundingRect
    [pscustomobject]@{ Text = $w.Text; X = $r.X; Cy = $r.Y + $r.Height / 2; H = $r.Height }
  }
}
if (-not $words) { exit 0 }
$heights = @($words | ForEach-Object { $_.H } | Sort-Object)
$tol = [Math]::Max(4, $heights[[int]($heights.Count / 2)] * 0.6)

$rows = New-Object System.Collections.ArrayList
foreach ($w in ($words | Sort-Object Cy)) {
  $last = if ($rows.Count) { $rows[$rows.Count - 1] } else { $null }
  if ($last -and [Math]::Abs($w.Cy - $last.Cy) -le $tol) {
    [void]$last.Words.Add($w)
  } else {
    $list = New-Object System.Collections.ArrayList
    [void]$list.Add($w)
    [void]$rows.Add([pscustomobject]@{ Cy = $w.Cy; Words = $list })
  }
}
foreach ($row in $rows) {
  [Console]::Out.WriteLine((($row.Words | Sort-Object X | ForEach-Object { $_.Text }) -join ' '))
}
