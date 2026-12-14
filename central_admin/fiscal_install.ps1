# Instalação por usuário; nenhuma consulta fiscal é executada.
$ErrorActionPreference='Stop'
$secret='__DEVICE_SECRET__'
if ($secret -notmatch '^[A-Za-z0-9_-]{43}$') {throw 'Instalador inválido. Baixe pela Central.'}
# Só substituir a instalação se todos os scripts forem válidos no Windows local.
foreach ($name in @('Ponte.ps1','Sincronizar.ps1')) {
    $path=Join-Path $PSScriptRoot $name
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) {throw ("Arquivo ausente: "+$name)}
    $tokens=$null
    $parseErrors=$null
    $ast=[System.Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$parseErrors)
    if ($parseErrors) {
        $parseErrors | ForEach-Object {Write-Host ("Linha {0}: {1}" -f $_.Extent.StartLineNumber,$_.Message) -ForegroundColor Red}
        throw ("Sintaxe inválida em "+$name+". Instalação cancelada sem consulta fiscal.")
    }
    if ($name -eq 'Sincronizar.ps1' -and !$ast.ParamBlock) {throw 'Worker sem parâmetros de autorização.'}
}
Write-Host 'Sintaxe da ponte e da sincronização validada pelo PowerShell. Nenhuma consulta realizada.' -ForegroundColor Green
$folder=Join-Path $env:LOCALAPPDATA 'CentralNH\Fiscal'
$power=Join-Path $PSHOME 'powershell.exe'
$mutex=New-Object Threading.Mutex($false,'Local\CentralNH-Fiscal')
$locked=$false
try {
    try {$locked=$mutex.WaitOne(0)} catch [Threading.AbandonedMutexException] {$locked=$true}
    if (!$locked) {throw 'Há sincronização em andamento. Não reinstale durante uma consulta.'}
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
    # Não encerrar um agente enquanto ele estiver com um trabalho em execução.
    # O mutex fiscal protege a rotina de distribuição e o lote pendente.
    $agentPath=Join-Path $folder 'Ponte.ps1'
    $existing=@(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.IndexOf($agentPath,[StringComparison]::OrdinalIgnoreCase) -ge 0 })
    foreach ($p in $existing) {Stop-Process -Id $p.ProcessId -ErrorAction Stop}
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Ponte.ps1') -Destination $agentPath -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Sincronizar.ps1') -Destination (Join-Path $folder 'Sincronizar.ps1') -Force
    $secure=ConvertTo-SecureString $secret -AsPlainText -Force
    ConvertFrom-SecureString $secure | Set-Content -LiteralPath (Join-Path $folder 'device.key') -Encoding ASCII
    $startup=[Environment]::GetFolderPath('Startup')
    $shell=New-Object -ComObject WScript.Shell
    $shortcut=$shell.CreateShortcut((Join-Path $startup 'Central Fiscal.lnk'))
    $shortcut.TargetPath=$power
    $shortcut.Arguments='-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$agentPath+'"'
    $shortcut.WorkingDirectory=$folder
    $shortcut.WindowStyle=7
    $shortcut.Save()
    Write-Host 'Ponte instalada para este usuário do Windows.' -ForegroundColor Green
} finally {
    if($locked){$mutex.ReleaseMutex()}
    $mutex.Dispose()
}
Start-Process -FilePath $power -ArgumentList ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$agentPath+'"') -WindowStyle Hidden
Write-Host 'Abra a Central e confira o estado da ponte. Nenhuma consulta à SEFAZ foi feita pela instalação.' -ForegroundColor Green
