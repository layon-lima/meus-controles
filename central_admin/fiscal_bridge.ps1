# Central Fiscal - Windows PowerShell 5.1, certificado no repositório local.
# Não exporta certificados, não manifesta notas e não usa consultas por chave.
$ErrorActionPreference = 'Stop'
$token = '__CENTRAL_TOKEN__'
$central = 'https://controles.fazendanovohorizonte.com/central/api/recebimentos/fiscal/'
$sefaz = 'https://www1.nfe.fazenda.gov.br/NFeDistribuicaoDFe/NFeDistribuicaoDFe.asmx'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$headers = @{ Authorization = "Bearer $token" }
$folder = Join-Path $env:LOCALAPPDATA 'CentralNH\Fiscal'
New-Item -ItemType Directory -Path $folder -Force | Out-Null
$pending = Join-Path $folder 'lote-pendente.json'
$mutex = New-Object Threading.Mutex($false, 'Local\CentralNH-Fiscal')
$locked = $false
function Central($action, $payload) {
    $json = ConvertTo-Json -InputObject $payload -Depth 8 -Compress
    try {
        Invoke-RestMethod -Uri ($central+$action) -Method Post -Headers $headers -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 120
    } catch {
        if ($_.ErrorDetails.Message) {
            try { $problem = $_.ErrorDetails.Message | ConvertFrom-Json } catch { $problem = $null }
            if ($problem.erro) { throw $problem.erro }
        }
        throw
    }
}
try {
    $locked = $mutex.WaitOne(0)
    if (!$locked) { throw 'Já há uma sincronização aberta neste Windows.' }
    Write-Host 'CENTRAL - Distribuição NF-e (somente manual)' -ForegroundColor Cyan
    if (Test-Path -LiteralPath $pending) {
        Write-Host 'Recuperando lote local pendente. Nenhuma consulta à SEFAZ nesta recuperação.'
        $p = Get-Content -LiteralPath $pending -Raw -Encoding UTF8 | ConvertFrom-Json
        $result = Central 'commit' $p
        Remove-Item -LiteralPath $pending -Force
        Write-Host ("Lote recuperado: cStat {0}, NSU {1}. Abra uma nova sincronização para prosseguir." -f $result.status,$result.nsu)
        return
    }
    Add-Type -AssemblyName System.Security
    $certs = New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
    $seen = @{}
    foreach ($where in @('Cert:\CurrentUser\My','Cert:\LocalMachine\My')) {
        Get-ChildItem $where -ErrorAction SilentlyContinue | Where-Object {
            $_.HasPrivateKey -and $_.NotBefore -le (Get-Date) -and $_.NotAfter -gt (Get-Date)
        } | ForEach-Object {
            if (!$seen.ContainsKey($_.Thumbprint)) {
                $seen[$_.Thumbprint] = $true
                [void]$certs.Add($_)
            }
        }
    }
    if (!$certs.Count) { throw 'Nenhum certificado válido com chave privada foi encontrado no Windows.' }
    $picked = [Security.Cryptography.X509Certificates.X509Certificate2UI]::SelectFromCollection(
        $certs,'Central Fiscal','Selecione o certificado digital autorizado a consultar o titular.',
        [Security.Cryptography.X509Certificates.X509SelectionFlag]::SingleSelection)
    if (!$picked.Count) { return }
    $cert = $picked[0]
    Write-Host ('Certificado: '+$cert.Subject)
    $owner = (Read-Host 'CPF ou CNPJ autorizado (somente letras e números)').Trim().ToUpperInvariant()
    $owner = $owner -replace '[./\-\s]',''
    if ($owner -notmatch '^(?:[0-9]{11}|[0-9A-Z]{12}[0-9]{2})$') { throw 'CPF/CNPJ inválido.' }
    $tag = if ($owner.Length -eq 11) {'CPF'} else {'CNPJ'}
    $uf = (Read-Host 'Código IBGE da UF do titular (21 Maranhão; Enter para 21)').Trim()
    if (!$uf) {$uf='21'}
    if ($uf -notmatch '^(11|12|13|14|15|16|17|21|22|23|24|25|26|27|28|29|31|32|33|35|41|42|43|50|51|52|53)$') {throw 'UF inválida.'}
    Write-Host 'Não use outro distribuidor de NF-e para este CPF/CNPJ durante a sincronização.'
    if ((Read-Host 'Confirmar consulta real ao Ambiente Nacional? Digite SIM') -ne 'SIM') {return}
    $initialConfirmed = $false
    $initial = '0'
    $count = 0
    for ($batch=0; $batch -lt 100; $batch++) {
        $reservation = Central 'reserve' @{owner=$owner;initial_confirmed=$initialConfirmed;initial=$initial}
        if ($reservation.needs_initial) {
            Write-Host 'Primeira sincronização deste titular na Central. Se outro aplicativo já consultou, use seu último ultNSU.'
            $initial = (Read-Host 'Informe o último NSU correto (0 somente se for realmente uma primeira consulta)').Trim()
            if ($initial -notmatch '^\d{1,15}$') {throw 'NSU inicial inválido.'}
            if ((Read-Host "Confirma cursor $initial? Digite SIM") -ne 'SIM') {return}
            $initialConfirmed=$true
            $reservation=Central 'reserve' @{owner=$owner;initial_confirmed=$true;initial=$initial}
        }
        $cursor = [string]$reservation.nsu
        if ($cursor -notmatch '^\d{15}$' -or !$reservation.nonce) {throw 'Reserva inválida.'}
        $soap = @"
<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">
<soap:Body><nfeDistDFeInteresse xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/NFeDistribuicaoDFe">
<nfeDadosMsg><distDFeInt xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.01">
<tpAmb>1</tpAmb><cUFAutor>$uf</cUFAutor><$tag>$owner</$tag><distNSU><ultNSU>$cursor</ultNSU></distNSU>
</distDFeInt></nfeDadosMsg></nfeDistDFeInteresse></soap:Body></soap:Envelope>
"@
        Write-Host ("Consultando a partir de NSU "+$cursor)
        # Não há retry para a SEFAZ; qualquer falha incerta conserva a reserva.
        $response = Invoke-WebRequest -Uri $sefaz -Method Post -UseBasicParsing -Certificate $cert -MaximumRedirection 0 -TimeoutSec 90 -ContentType 'application/soap+xml; charset=utf-8; action="http://www.portalfiscal.inf.br/nfe/wsdl/NFeDistribuicaoDFe/nfeDistDFeInteresse"' -Body ([Text.Encoding]::UTF8.GetBytes($soap))
        $p = @{owner=$owner;nonce=[string]$reservation.nonce;response=[string]$response.Content}
        # Gravar resposta antes de enviar; recupera falha de rede com nova ponte.
        $tmp=$pending+'.tmp'
        ConvertTo-Json -InputObject $p -Compress -Depth 5 | Set-Content -LiteralPath $tmp -Encoding UTF8
        Move-Item -LiteralPath $tmp -Destination $pending -Force
        $result=Central 'commit' $p
        Remove-Item -LiteralPath $pending -Force
        $count += [int]$result.documents
        Write-Host ("SEFAZ {0}: {1} | documentos: {2} | NSU: {3}" -f $result.status,$result.message,$count,$result.nsu)
        if (!$result.more) {break}
        Start-Sleep -Seconds 3
    }
    Write-Host "Finalizado. Documentos recebidos nesta execução: $count. Consulte o Arquivo Fiscal na Central." -ForegroundColor Green
    if ($batch -eq 100) {Write-Host 'Limite de segurança de 100 lotes nesta execução. Retome manualmente em outro dia.'}
} catch {
    Write-Host ("Sincronização interrompida: "+$_.Exception.Message) -ForegroundColor Red
    Write-Host 'Não repita consultas na SEFAZ. Se houver lote local, baixe nova ponte para recuperar somente o envio à Central.'
} finally {
    if ($locked) {$mutex.ReleaseMutex()}
    $mutex.Dispose()
}
