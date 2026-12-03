# Central Fiscal - Windows PowerShell 5.1, certificado no repositório local.
# Não exporta certificados, não manifesta notas e não usa consultas por chave.
param([Parameter(Mandatory=$true)][string]$Token, [Parameter(Mandatory=$true)][scriptblock]$Progress)
$ErrorActionPreference = 'Stop'
if ($Token -notmatch '^[A-Za-z0-9_-]{43}
$central = 'https://controles.fazendanovohorizonte.com/central/api/recebimentos/fiscal/'
$sefaz = 'https://www1.nfe.fazenda.gov.br/NFeDistribuicaoDFe/NFeDistribuicaoDFe.asmx'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$headers = @{ Authorization = "Bearer $token" }
$folder = Join-Path $env:LOCALAPPDATA 'CentralNH\Fiscal'
New-Item -ItemType Directory -Path $folder -Force | Out-Null
$pending = Join-Path $folder 'lote-pendente.json'
$mutex = New-Object Threading.Mutex($false, 'Local\CentralNH-Fiscal')
$locked = $false
$grandTotal=0
$finished=0
$total=0
function Report-Fiscal($state,$message) {
    & $Progress $state $message $grandTotal $finished $total | Out-Null
}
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
    Report-Fiscal 'running' 'Preparando configuração e certificados do Windows…'
    if (Test-Path -LiteralPath $pending) {
        Write-Host 'Recuperando lote local pendente. Nenhuma consulta à SEFAZ nesta recuperação.'
        $p = Get-Content -LiteralPath $pending -Raw -Encoding UTF8 | ConvertFrom-Json
        $result = Central 'commit' $p
        Remove-Item -LiteralPath $pending -Force
        $grandTotal=[int]$result.documents
        Report-Fiscal 'partial' ("Lote recuperado: cStat {0}, NSU {1}. Nenhuma nova consulta foi feita nesta execução." -f $result.status,$result.nsu)
        return
    }
    $profileFile=Join-Path $folder 'titulares.json'
    $ufCodes=@{RO='11';AC='12';AM='13';RR='14';PA='15';AP='16';TO='17';MA='21';PI='22';CE='23';RN='24';PB='25';PE='26';AL='27';SE='28';BA='29';MG='31';ES='32';RJ='33';SP='35';PR='41';SC='42';RS='43';MS='50';MT='51';GO='52';DF='53'}
    if (Test-Path -LiteralPath $profileFile) {
        $profiles=@(Get-Content -LiteralPath $profileFile -Raw -Encoding UTF8 | ConvertFrom-Json)
    } else {
        $roots=@((Join-Path $env:APPDATA 'FSist'),(Join-Path $env:LOCALAPPDATA 'FSist_Sistemas_Online'))
        $configs=@(Get-ChildItem -LiteralPath $roots -Recurse -Force -File -Filter 'user.config' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
        $profiles=@()
        foreach ($cfg in $configs) {
            try {
                [xml]$xml=Get-Content -LiteralPath $cfg.FullName -Raw -Encoding UTF8
                foreach ($v in $xml.SelectNodes('//value')) {
                    if ($v.InnerText -notmatch '"ultNSUNFe"') {continue}
                    $old=$v.InnerText | ConvertFrom-Json
                    if (!$old.Empresas) {continue}
                    $names=@{}
                    if ($old.CertificadosUltimaLista) {
                        try {
                            $catalog=$old.CertificadosUltimaLista | ConvertFrom-Json
                            foreach ($c in $catalog.itens) {
                                $id=([string]$c.cnpjcpf) -replace '[./\-\s]',''
                                if ($id -and $c.name_curto) {$names[$id]=[string]$c.name_curto}
                            }
                        } catch {}
                    }
                    $found=@()
                    foreach ($e in $old.Empresas) {
                        $id=([string]$e.CNPJCPF).ToUpperInvariant() -replace '[./\-\s]',''
                        $serial=([string]$e.CertificadoSerial).ToUpperInvariant() -replace '\s',''
                        $initial=[string]$e.ultNSUNFe
                        $uf=$ufCodes[[string]$e.UF]
                        if ($id -notmatch '^(?:[0-9]{11}|[0-9A-Z]{12}[0-9]{2})$' -or $serial -notmatch '^[0-9A-F]{1,128}$' -or $initial -notmatch '^\d{1,15}$' -or [decimal]$initial -le 0 -or !$uf) {
                            throw 'Configuração antiga incompleta: não é seguro inferir os NSUs.'
                        }
                        $name=if ($names.ContainsKey($id)) {$names[$id]} else {[string]$e.Nome}
                        $found+=@{owner=$id;name=$name;serial=$serial;initial=$initial.PadLeft(15,'0');uf=$uf}
                    }
                    if ($found.Count) {$profiles=$found;break}
                }
            } catch { Write-Host 'Não foi possível interpretar uma configuração antiga.' -ForegroundColor Yellow }
            if ($profiles.Count) {break}
        }
        if (!$profiles.Count) {
            throw 'Configuração residual do FSist não localizada ou sem NSU válido. Nenhuma consulta realizada. Preserve o arquivo user.config.'
        }
        # Guarda exclusivamente os dados necessários, nunca senhaBytes ou credenciais.
        $tmpProfile=$profileFile+'.tmp'
        ConvertTo-Json -InputObject @($profiles) -Depth 5 | Set-Content -LiteralPath $tmpProfile -Encoding UTF8
        Move-Item -LiteralPath $tmpProfile -Destination $profileFile -Force
    }
    if (!$profiles.Count) {throw 'Nenhum titular configurado.'}
    $total=$profiles.Count
    Report-Fiscal 'running' ("$total titular(es) recuperado(s). Verificando certificados…")
    $certs=@(foreach ($where in @('Cert:\CurrentUser\My','Cert:\LocalMachine\My')) {
        Get-ChildItem $where -ErrorAction SilentlyContinue | Where-Object {
            $_.HasPrivateKey -and $_.NotBefore -le (Get-Date) -and $_.NotAfter -gt (Get-Date)
        }
    })
    function Find-Certificate($profile) {
        $serial=([string]$profile.serial).TrimStart('0').ToUpperInvariant()
        $certs | Where-Object { $_.SerialNumber.TrimStart('0').ToUpperInvariant() -eq $serial } | Select-Object -First 1
    }
    Write-Host 'Titulares recuperados (NSUs originais do FSist; a VPS preserva os cursores mais recentes):'
    foreach ($profile in $profiles) {
        $cert=Find-Certificate $profile
        $status=if($cert){'Certificado localizado'}else{'Certificado ausente ou vencido - será ignorado'}
        Write-Host ("{0} | NSU {1} | {2}" -f $profile.name,$profile.initial,$status)
    }
    # A autorização explícita foi dada na página antes de criar o pedido.
    Report-Fiscal 'running' 'Cadastrando titulares e preservando NSUs existentes…'
    $enrolled=Central 'enroll' @{profiles=@($profiles)}
    $grandTotal=0
    $finished=0
    foreach ($profile in $profiles) {
        $cert=Find-Certificate $profile
        if (!$cert) {Report-Fiscal 'running' ("Ignorado: "+$profile.name+" (certificado indisponível ou vencido)");continue}
        $owner=[string]$profile.owner
        $auth=@($enrolled.profiles | Where-Object { $_.owner -eq $owner }) | Select-Object -First 1
        if (!$auth.token) {throw 'Autorização individual não recebida.'}
        $headers=@{Authorization=("Bearer "+$auth.token)}
        $tag=if($owner.Length -eq 11){'CPF'}else{'CNPJ'}
        $uf=[string]$profile.uf
        $count=0
        $requestInFlight=$false
        Report-Fiscal 'running' ("Sincronizando: "+$profile.name)
        try {
            for ($batch=0; $batch -lt 100; $batch++) {
                $requestInFlight=$false
                $reservation=Central 'reserve' @{owner=$owner}
                $requestInFlight=$true
                if ($reservation.needs_initial) {throw 'Titular ainda não cadastrado. Nenhuma consulta realizada.'}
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
        Report-Fiscal 'running' ($profile.name+" · Consultando NSU "+$cursor)
        # Não há retry para a SEFAZ; qualquer falha incerta conserva a reserva.
        $response = Invoke-WebRequest -Uri $sefaz -Method Post -UseBasicParsing -Certificate $cert -MaximumRedirection 0 -TimeoutSec 90 -ContentType 'application/soap+xml; charset=utf-8; action="http://www.portalfiscal.inf.br/nfe/wsdl/NFeDistribuicaoDFe/nfeDistDFeInteresse"' -Body ([Text.Encoding]::UTF8.GetBytes($soap))
        $p = @{owner=$owner;nonce=[string]$reservation.nonce;response=[string]$response.Content}
        # Gravar resposta antes de enviar; recupera falha de rede com nova ponte.
        $tmp=$pending+'.tmp'
        ConvertTo-Json -InputObject $p -Compress -Depth 5 | Set-Content -LiteralPath $tmp -Encoding UTF8
        Move-Item -LiteralPath $tmp -Destination $pending -Force
        $result=Central 'commit' $p
        Remove-Item -LiteralPath $pending -Force
        $requestInFlight=$false
        $count += [int]$result.documents
        $grandTotal += [int]$result.documents
        Report-Fiscal 'running' ("{0} · SEFAZ {1}: {2} | NSU {3}" -f $profile.name,$result.status,$result.message,$result.nsu)
        if ($result.status -eq 656) {Report-Fiscal 'partial' ("SEFAZ retornou 656 para "+$profile.name+". Sincronização interrompida; respeite o intervalo de segurança.");return}
                if (!$result.more) {break}
                Start-Sleep -Seconds 3
            }
            if ($result.status -in @(137,138) -and !$result.more) {$finished++}
            Report-Fiscal 'running' ("{0}: {1} documento(s), retorno {2}." -f $profile.name,$count,$result.status)
            if ($batch -eq 100) {Write-Host 'Limite de 100 lotes por titular. Retome em outro dia.'}
        } catch {
            Report-Fiscal 'running' ("Titular interrompido: "+$profile.name+" | "+$_.Exception.Message)
            if ((Test-Path -LiteralPath $pending) -or $requestInFlight) {throw}
        }
    }
    $state=if ($finished -eq $total) {'completed'} else {'partial'}
    Report-Fiscal $state ("Finalizado: {0}/{1} titulares concluídos; {2} documentos recebidos." -f $finished,$total,$grandTotal)
} catch {
    Report-Fiscal 'failed' ("Sincronização interrompida: "+$_.Exception.Message+". Se houver lote pendente, preserve-o; não repita consultas externas.")
} finally {
    if ($locked) {$mutex.ReleaseMutex()}
    $mutex.Dispose()
}
) {throw 'Autorização inválida.'}
$token = $Token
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
    $profileFile=Join-Path $folder 'titulares.json'
    $ufCodes=@{RO='11';AC='12';AM='13';RR='14';PA='15';AP='16';TO='17';MA='21';PI='22';CE='23';RN='24';PB='25';PE='26';AL='27';SE='28';BA='29';MG='31';ES='32';RJ='33';SP='35';PR='41';SC='42';RS='43';MS='50';MT='51';GO='52';DF='53'}
    if (Test-Path -LiteralPath $profileFile) {
        $profiles=@(Get-Content -LiteralPath $profileFile -Raw -Encoding UTF8 | ConvertFrom-Json)
    } else {
        $roots=@((Join-Path $env:APPDATA 'FSist'),(Join-Path $env:LOCALAPPDATA 'FSist_Sistemas_Online'))
        $configs=@(Get-ChildItem -LiteralPath $roots -Recurse -Force -File -Filter 'user.config' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
        $profiles=@()
        foreach ($cfg in $configs) {
            try {
                [xml]$xml=Get-Content -LiteralPath $cfg.FullName -Raw -Encoding UTF8
                foreach ($v in $xml.SelectNodes('//value')) {
                    if ($v.InnerText -notmatch '"ultNSUNFe"') {continue}
                    $old=$v.InnerText | ConvertFrom-Json
                    if (!$old.Empresas) {continue}
                    $names=@{}
                    if ($old.CertificadosUltimaLista) {
                        try {
                            $catalog=$old.CertificadosUltimaLista | ConvertFrom-Json
                            foreach ($c in $catalog.itens) {
                                $id=([string]$c.cnpjcpf) -replace '[./\-\s]',''
                                if ($id -and $c.name_curto) {$names[$id]=[string]$c.name_curto}
                            }
                        } catch {}
                    }
                    $found=@()
                    foreach ($e in $old.Empresas) {
                        $id=([string]$e.CNPJCPF).ToUpperInvariant() -replace '[./\-\s]',''
                        $serial=([string]$e.CertificadoSerial).ToUpperInvariant() -replace '\s',''
                        $initial=[string]$e.ultNSUNFe
                        $uf=$ufCodes[[string]$e.UF]
                        if ($id -notmatch '^(?:[0-9]{11}|[0-9A-Z]{12}[0-9]{2})$' -or $serial -notmatch '^[0-9A-F]{1,128}$' -or $initial -notmatch '^\d{1,15}$' -or [decimal]$initial -le 0 -or !$uf) {
                            throw 'Configuração antiga incompleta: não é seguro inferir os NSUs.'
                        }
                        $name=if ($names.ContainsKey($id)) {$names[$id]} else {[string]$e.Nome}
                        $found+=@{owner=$id;name=$name;serial=$serial;initial=$initial.PadLeft(15,'0');uf=$uf}
                    }
                    if ($found.Count) {$profiles=$found;break}
                }
            } catch { Write-Host 'Não foi possível interpretar uma configuração antiga.' -ForegroundColor Yellow }
            if ($profiles.Count) {break}
        }
        if (!$profiles.Count) {
            throw 'Configuração residual do FSist não localizada ou sem NSU válido. Nenhuma consulta realizada. Preserve o arquivo user.config.'
        }
        # Guarda exclusivamente os dados necessários, nunca senhaBytes ou credenciais.
        $tmpProfile=$profileFile+'.tmp'
        ConvertTo-Json -InputObject @($profiles) -Depth 5 | Set-Content -LiteralPath $tmpProfile -Encoding UTF8
        Move-Item -LiteralPath $tmpProfile -Destination $profileFile -Force
    }
    if (!$profiles.Count) {throw 'Nenhum titular configurado.'}
    $certs=@(foreach ($where in @('Cert:\CurrentUser\My','Cert:\LocalMachine\My')) {
        Get-ChildItem $where -ErrorAction SilentlyContinue | Where-Object {
            $_.HasPrivateKey -and $_.NotBefore -le (Get-Date) -and $_.NotAfter -gt (Get-Date)
        }
    })
    function Find-Certificate($profile) {
        $serial=([string]$profile.serial).TrimStart('0').ToUpperInvariant()
        $certs | Where-Object { $_.SerialNumber.TrimStart('0').ToUpperInvariant() -eq $serial } | Select-Object -First 1
    }
    Write-Host 'Titulares recuperados (NSUs originais do FSist; a VPS preserva os cursores mais recentes):'
    foreach ($profile in $profiles) {
        $cert=Find-Certificate $profile
        $status=if($cert){'Certificado localizado'}else{'Certificado ausente ou vencido - será ignorado'}
        Write-Host ("{0} | NSU {1} | {2}" -f $profile.name,$profile.initial,$status)
    }
    Write-Host 'Não use outro distribuidor de NF-e para estes titulares.'
    if ((Read-Host 'Confirmar cadastro e sincronização real dos titulares disponíveis? Digite SIM') -ne 'SIM') {return}
    $enrolled=Central 'enroll' @{profiles=@($profiles)}
    $grandTotal=0
    $finished=0
    foreach ($profile in $profiles) {
        $cert=Find-Certificate $profile
        if (!$cert) {Write-Host ("Ignorado: "+$profile.name+" (certificado indisponível)") -ForegroundColor Yellow;continue}
        $owner=[string]$profile.owner
        $auth=@($enrolled.profiles | Where-Object { $_.owner -eq $owner }) | Select-Object -First 1
        if (!$auth.token) {throw 'Autorização individual não recebida.'}
        $headers=@{Authorization=("Bearer "+$auth.token)}
        $tag=if($owner.Length -eq 11){'CPF'}else{'CNPJ'}
        $uf=[string]$profile.uf
        $count=0
        $requestInFlight=$false
        Write-Host ("SINCRONIZANDO: "+$profile.name) -ForegroundColor Cyan
        try {
            for ($batch=0; $batch -lt 100; $batch++) {
                $requestInFlight=$false
                $reservation=Central 'reserve' @{owner=$owner}
                $requestInFlight=$true
                if ($reservation.needs_initial) {throw 'Titular ainda não cadastrado. Nenhuma consulta realizada.'}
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
        $requestInFlight=$false
        $count += [int]$result.documents
        Write-Host ("SEFAZ {0}: {1} | documentos: {2} | NSU: {3}" -f $result.status,$result.message,$count,$result.nsu)
                if (!$result.more) {break}
                Start-Sleep -Seconds 3
            }
            $grandTotal+=$count
            if ($result.status -in @(137,138)) {$finished++}
            if ($batch -eq 100) {Write-Host 'Limite de 100 lotes por titular. Retome em outro dia.'}
        } catch {
            Write-Host ("Titular interrompido: "+$profile.name+" | "+$_.Exception.Message) -ForegroundColor Yellow
            if ((Test-Path -LiteralPath $pending) -or $requestInFlight) {throw}
        }
    }
    Write-Host ("Finalizado. Titulares concluídos: {0}/{1} | Documentos: {2}. Consulte o Arquivo Fiscal." -f $finished,$profiles.Count,$grandTotal) -ForegroundColor Green
} catch {
    Write-Host ("Sincronização interrompida: "+$_.Exception.Message) -ForegroundColor Red
    Write-Host 'Não repita consultas na SEFAZ. Se houver lote local, baixe nova ponte para recuperar somente o envio à Central.'
} finally {
    if ($locked) {$mutex.ReleaseMutex()}
    $mutex.Dispose()
}
