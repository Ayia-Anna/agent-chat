param([string]$SigningThumbprint=$env:AGENT_CHAT_SIGNING_THUMBPRINT,
  [string]$TimestampUrl=$env:AGENT_CHAT_TIMESTAMP_URL,[switch]$Release)
$ErrorActionPreference='Stop'
if($Release -and !$SigningThumbprint){throw 'Release requires a code signing certificate'}
if($SigningThumbprint){
  if($SigningThumbprint -notmatch '^[a-f0-9]{40}$' -or $TimestampUrl -notmatch '^https://'){throw 'Provide certificate thumbprint and HTTPS timestamp URL'}
  $cert=Get-Item "Cert:\CurrentUser\My\$SigningThumbprint"
  if(!$cert.HasPrivateKey -or $cert.NotAfter -le (Get-Date)){throw 'Invalid signing certificate'}
  $signTool=(Get-Command signtool.exe -ErrorAction Stop).Source
}
function Set-ReleaseSignature([string]$File){
  if(!$SigningThumbprint){return}
  & $signTool sign /sha1 $SigningThumbprint /tr $TimestampUrl /td SHA256 /fd SHA256 $File
  if($LASTEXITCODE){throw 'Signing failed'}
  & $signTool verify /pa $File
  if($LASTEXITCODE){throw 'Signature verification failed'}
}
$root=(Resolve-Path "$PSScriptRoot/../..").Path
Set-Location $root
$cache="$root\.agent-chat-data\build"
$out="$root\dist\windows"
$bin="$cache\stage-$([guid]::NewGuid())"
New-Item -ItemType Directory -Force $bin,$out,"$bin\packages\server\src","$bin\apps\web" | Out-Null
function Get-BuildInput($url,$file,$sha){
  if(!(Test-Path -LiteralPath $file)){Invoke-WebRequest $url -OutFile $file}
  if((Get-FileHash -LiteralPath $file).Hash -ne $sha){throw "Invalid SHA256 $file"}
}
Get-BuildInput 'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3351.48/microsoft.web.webview2.1.0.3351.48.nupkg' "$cache\web.zip" 'AD98E9D951361E62B6EDC137273EC1787242C5C28539C1A101F98A1E07D060F9'
# The npm entry point for DeepSeek Harness runs on the bundled Node runtime.
$runtime="$cache\node-v24.24.0"
New-Item -ItemType Directory -Force $runtime | Out-Null
Get-BuildInput 'https://nodejs.org/dist/v24.24.0/win-x64/node.exe' "$runtime\node.exe" '48D1892809AC34D21AED7B21B3FBF6D6A4273B34A6637215E02F2D8FCEFCB38E'
Get-BuildInput 'https://raw.githubusercontent.com/nodejs/node/v24.24.0/LICENSE' "$runtime\NODE-LICENSE.txt" '0D3371E921EA91519C5FB046F169EB2FB3AC3A9CEE53D06A7E87604425DC491B'
Expand-Archive "$cache\web.zip" "$cache\web" -Force
Copy-Item "$runtime\node.exe","$runtime\NODE-LICENSE.txt","$cache\web\LICENSE.txt","$cache\web\NOTICE.txt","$cache\web\build\native\x64\WebView2Loader.dll","$cache\web\lib\net462\Microsoft.Web.WebView2.Core.dll","$cache\web\lib\net462\Microsoft.Web.WebView2.WinForms.dll" $bin
$version=(Get-Content "$root/package.json" -Raw | ConvertFrom-Json).version
if($version -notmatch '^\d+\.\d+\.\d+$'){throw 'Expected a stable version'}
Set-Content "$bin/VERSION" $version -Encoding ascii -NoNewline
Copy-Item "$root/LICENSE" "$bin/AgentChat-LICENSE.txt"
Push-Location apps/web
try{
  node ../../node_modules/vite/bin/vite.js build
  if($LASTEXITCODE){throw 'web build failed'}
}finally{Pop-Location}
Copy-Item apps/web/dist "$bin\apps\web" -Recurse
Copy-Item plugins $bin -Recurse
Copy-Item packages/server/src/adapters/codex-keeper.mjs "$bin\packages\server\src"
Copy-Item packages/server/src/adapters/acp-dsh-questions.mjs "$bin\packages\server\src"
Copy-Item packages/server/src/credentials.ts "$bin\packages\server\src"
Set-Content "$bin\packages\server\src\cli.ts" "import './cli.mjs';" -Encoding utf8
Set-Content "$bin\packages\server\package.json" '{"type":"module"}' -Encoding utf8
node --input-type=module -e "import {build} from 'esbuild';await build({entryPoints:['packages/server/src/cli.ts'],platform:'node',bundle:true,format:'esm',target:'node24',outfile:process.argv[1]})" "$bin\packages\server\src\cli.mjs"
if($LASTEXITCODE){throw 'service build failed'}
$csc="$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& "$PSScriptRoot\icon.ps1" -OutputFile "$cache\AgentChat.ico"
Set-Content "$cache\Version.cs" "[assembly:System.Reflection.AssemblyFileVersion(`"$version.0`")]`n[assembly:System.Reflection.AssemblyInformationalVersion(`"$version`")]" -Encoding utf8
$flags=@('/nologo','/utf8output','/target:winexe','/platform:x64','/codepage:65001','/r:Microsoft.CSharp.dll','/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll')
$flags+="/win32icon:$cache\AgentChat.ico"
$flags+="/win32manifest:$PSScriptRoot\app.manifest"
Copy-Item "$PSScriptRoot\AgentChat.exe.config" $bin
$maintenance=@("$PSScriptRoot\Setup.cs","$PSScriptRoot\InstallLayout.cs","$PSScriptRoot\RoomLinks.cs","$PSScriptRoot\InstallDialog.cs","$cache\Keys.cs","$cache\Version.cs")
& $csc @flags /r:System.Web.Extensions.dll "/r:$bin\Microsoft.Web.WebView2.Core.dll" "/r:$bin\Microsoft.Web.WebView2.WinForms.dll" "/out:$bin\AgentChat.exe" "$PSScriptRoot\Desktop.cs" "$PSScriptRoot\RoomLinks.cs" "$PSScriptRoot\ProjectFolderPicker.cs" "$PSScriptRoot\TrayMenu.cs" "$cache\Version.cs"
if($LASTEXITCODE){throw 'desktop build failed'}
$provider=[System.Security.Cryptography.CspParameters]::new(24)
$provider.KeyContainerName='AgentChat.LocalRelease.v1'
$key=[System.Security.Cryptography.RSACryptoServiceProvider]::new(3072,$provider)
$key.PersistKeyInCsp=$true
$public=$key.ToXmlString($false)
Set-Content "$cache\Keys.cs" ('static class Keys {public const string Public="'+$public+'";}') -Encoding utf8
& $csc @flags "/out:$bin\Maintenance.exe" @maintenance
if($LASTEXITCODE){throw 'maintenance build failed'}
Set-ReleaseSignature "$bin\AgentChat.exe"
Set-ReleaseSignature "$bin\Maintenance.exe"
$zip=$bin+'.zip'
[IO.Compression.ZipFile]::CreateFromDirectory($bin,$zip)
$bytes=[IO.File]::ReadAllBytes($zip)
$sig=$key.SignData($bytes,'SHA256')
$key.Dispose()
$update="$out\AgentChat.acupdate"
$stream=[IO.File]::Create($update)
try{$stream.Write($sig,0,$sig.Length);$stream.Write($bytes,0,$bytes.Length)}finally{$stream.Dispose()}
& $csc @flags "/resource:$update,package" "/out:$out\AgentChat-Setup.exe" @maintenance
if($LASTEXITCODE){throw 'installer build failed'}
Set-ReleaseSignature "$out\AgentChat-Setup.exe"
Get-FileHash "$out\AgentChat-Setup.exe",$update
Get-FileHash "$out\AgentChat-Setup.exe",$update | ForEach-Object { $_.Hash.ToLowerInvariant()+'  '+(Split-Path $_.Path -Leaf) } | Set-Content "$out\SHA256SUMS.txt" -Encoding ascii
if((Split-Path $bin -Parent) -eq $cache -and (Split-Path $bin -Leaf) -match '^stage-[0-9a-f-]{36}$'){
  [IO.File]::Delete($zip)
  [IO.Directory]::Delete($bin,$true)
}

