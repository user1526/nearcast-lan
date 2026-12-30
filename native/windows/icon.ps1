# Rasterize the project's existing two-path SVG using WPF. No external assets.
function Export-NearcastIcon([string] $Source, [string] $Destination) {
    Add-Type -AssemblyName PresentationCore
    [xml] $svg = Get-Content -LiteralPath $Source -Raw -Encoding UTF8
    $drawings = @()
    $offset = 6 + 16 * 7
    $writer = [System.IO.BinaryWriter]::new([System.IO.File]::Create($Destination))
    try {
        foreach ($v in @(0, 1, 7)) { $writer.Write([UInt16]$v) }
        foreach ($size in @(16, 24, 32, 48, 64, 128, 256)) {
            $visual = [System.Windows.Media.DrawingVisual]::new()
            $dc = $visual.RenderOpen()
            $dc.PushTransform([System.Windows.Media.ScaleTransform]::new(($size / 44.0), ($size / 44.0)))
            $dc.DrawRoundedRectangle([System.Windows.Media.Brush]$svg.svg.rect.fill, $null, [System.Windows.Rect]::new(1,1,42,42), 13, 13)
            $stroke = $svg.svg.path[0]
            $pen = [System.Windows.Media.Pen]::new([System.Windows.Media.Brush]$stroke.stroke, [double]$stroke.'stroke-width')
            $pen.StartLineCap = $pen.EndLineCap = $pen.LineJoin = 'Round'
            $dc.PushTransform([System.Windows.Media.TranslateTransform]::new(0,-3))
            $dc.DrawGeometry($null, $pen, [System.Windows.Media.Geometry]::Parse($stroke.d))
            $dc.Pop()
            $dc.DrawGeometry([System.Windows.Media.Brush]$svg.svg.path[1].fill, $null, [System.Windows.Media.Geometry]::Parse($svg.svg.path[1].d))
            $dc.Pop()
            $dc.Close()
            $bitmap = [System.Windows.Media.Imaging.RenderTargetBitmap]::new($size,$size,96,96,[System.Windows.Media.PixelFormats]::Pbgra32)
            $bitmap.Render($visual)
            $encoder = [System.Windows.Media.Imaging.PngBitmapEncoder]::new()
            $encoder.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($bitmap))
            $bytes = [System.IO.MemoryStream]::new()
            $encoder.Save($bytes)
            $drawings += ,$bytes.ToArray()
            $bytes.Dispose()
            $writer.Write([byte]($size % 256))
            $writer.Write([byte]($size % 256))
            foreach ($v in @(0, 1, 32)) { $writer.Write([UInt16]$v) }
            $writer.Write([int]$drawings[-1].Length)
            $writer.Write([int]$offset)
            $offset += $drawings[-1].Length
        }
        foreach ($data in $drawings) { $writer.Write([byte[]]$data) }
    } finally {
        $writer.Dispose()
    }
}
