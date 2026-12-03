# Ponte fiscal permanente. Aguarda comando manual da Central; nunca consulta por horário.
$ErrorActionPreference='Stop'
$folder=Join-Path $env:LOCALAPPDATA 'CentralNH\Fiscal'
$central='https://controles.fazendanovohorizonte.com/central/api/recebimentos/fiscal/'
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
$mutex=New-Object Threading.Mutex($false,'Local\CentralNH-Fiscal-Agent')
$locked=$false
try {
    try {$locked=$mutex.WaitOne(0)} catch [Threading.AbandonedMutexException] {$locked=$true}
    if (!$locked) {return}
    $protected=Get-Content -LiteralPath (Join-Path $folder 'device.key') -Raw
    $credential=ConvertTo-SecureString $protected.Trim()
    $bstr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($credential)
    try {$secret=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)}
    finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)}
    if ($secret -notmatch '^[A-Za-z0-9_-]{43}$') {throw 'Credencial da ponte inválida.'}
    $deviceHeaders=@{Authorization=("Bearer "+$secret)}
    function Agent-Post($action,$payload) {
        $json=ConvertTo-Json -InputObject $payload -Depth 6 -Compress
        Invoke-RestMethod -Uri ($central+$action) -Method Post -Headers $deviceHeaders -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 15
    }
    # Validação pelo parser nativo do PowerShell, sem executar o arquivo.
    $workerPath=Join-Path $folder 'Sincronizar.ps1'
    function Test-FiscalWorker {
        if (!(Test-Path -LiteralPath $workerPath -PathType Leaf)) {return $false}
        $tokens=$null
        $parseErrors=$null
        try {
            $ast=[System.Management.Automation.Language.Parser]::ParseFile($workerPath,[ref]$tokens,[ref]$parseErrors)
            return [bool]($ast -and !$parseErrors -and $ast.ParamBlock)
        } catch {return $false}
    }
    while ($true) {
        try {
            $syntaxOK=Test-FiscalWorker
            $reply=Agent-Post 'agent-poll' @{label=$env:COMPUTERNAME;version='20261203.3';syntax_ok=$syntaxOK}
            if ($reply.run) {
                $runId=[string]$reply.run.id
                $runToken=[string]$reply.run.token
                $lastReport=@{state='running';message='Ponte preparando a sincronização…';documents=0;finished=0;total=0}
                $progress={
                    param($state,$message,$documents,$finished,$total)
                    $report=@{run=$runId;state=$state;message=$message;documents=$documents;finished=$finished;total=$total}
                    foreach($key in @('state','message','documents','finished','total')) {$lastReport[$key]=$report[$key]}
                    try {Agent-Post 'agent-report' $report | Out-Null} catch {}
                }
                try {
                    if (!(Test-FiscalWorker)) {throw 'Sintaxe do worker inválida. Nenhuma consulta fiscal executada.'}
                    & $workerPath -Token $runToken -Progress $progress
                } catch {
                    & $progress 'failed' ("Ponte interrompida: "+$_.Exception.Message) $lastReport.documents $lastReport.finished $lastReport.total
                }
                if ($lastReport.state -eq 'running') {
                    $lastReport.state='failed'
                    $lastReport.message='A execução terminou sem confirmar sua situação. Confira os NSUs antes de repetir.'
                }
                # Reenvia exclusivamente o relatório à Central, nunca uma consulta SEFAZ.
                $lastReport.run=$runId
                for($i=0;$i -lt 3;$i++){
                    try {Agent-Post 'agent-report' $lastReport | Out-Null;break}
                    catch {Start-Sleep -Seconds 5}
                }
                $runToken=$null
            }
        } catch {
            # A indisponibilidade do servidor não provoca consulta fiscal nem retry fiscal.
        }
        Start-Sleep -Seconds 5
    }
} finally {
    if($locked){$mutex.ReleaseMutex()}
    $mutex.Dispose()
}
