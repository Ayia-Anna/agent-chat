# Rasterize the workbench wordmark's four bars directly at each Windows icon size.
param([Parameter(Mandatory)][string]$OutputFile)
Add-Type -AssemblyName System.Drawing
$sizes=16,20,24,32,40,48,64,96,128,256
$streams=@()
$ink=[Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml('#211f1e'))
$accent=[Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml('#ff7946'))
$paper=[Drawing.SolidBrush]::new([Drawing.ColorTranslator]::FromHtml('#f4f0e5'))
foreach($n in $sizes){
    $image=[Drawing.Bitmap]::new($n,$n)
    $g=[Drawing.Graphics]::FromImage($image)
    $cut=[Math]::Round($n*0.18)
    $g.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.FillPolygon($ink,[Drawing.Point[]]@(
        [Drawing.Point]::new(0,0),[Drawing.Point]::new($n,0),[Drawing.Point]::new($n,($n-$cut)),
        [Drawing.Point]::new(($n-$cut),$n),[Drawing.Point]::new(0,$n)))
    $g.SmoothingMode=[Drawing.Drawing2D.SmoothingMode]::None
    $x=[int][Math]::Round($n/8)
    $w=$n-2*$x
    $h=[int][Math]::Round($n/8)
    $dy=[int][Math]::Round($n*0.21)
    $y=[int][Math]::Floor(($n-$h)/2)
    $g.FillRectangle($accent,$x,($y-$dy),[int]($w*18/26),$h)
    $g.FillRectangle($accent,$x,$y,[int]($w*12/26),$h)
    $g.FillRectangle($accent,$x,($y+$dy),[int]($w*8/26),$h)
    $white=[int]($w*11/26)
    $g.FillRectangle($paper,($x+$w-$white),$y,$white,$h)
    $png=[IO.MemoryStream]::new()
    $image.Save($png,[Drawing.Imaging.ImageFormat]::Png)
    $streams+=$png
    $g.Dispose();$image.Dispose()
}
$writer=[IO.BinaryWriter]::new([IO.File]::Create($OutputFile))
try{
    $writer.Write([uint16]0);$writer.Write([uint16]1);$writer.Write([uint16]$sizes.Count)
    $offset=6+16*$sizes.Count
    for($i=0;$i -lt $sizes.Count;$i++){
        $dim=[byte]($sizes[$i]%256)
        $writer.Write($dim);$writer.Write($dim);$writer.Write([uint16]0)
        $writer.Write([uint16]1);$writer.Write([uint16]32)
        $writer.Write([int]$streams[$i].Length);$writer.Write([int]$offset)
        $offset+=$streams[$i].Length
    }
    foreach($png in $streams){$writer.Write($png.ToArray());$png.Dispose()}
}finally{$writer.Dispose();$ink.Dispose();$accent.Dispose();$paper.Dispose()}
