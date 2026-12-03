"""Arquivo fiscal local da Central. Nenhuma chamada SEFAZ parte da VPS."""
from __future__ import annotations
import base64
import gzip
import hashlib
import io
import json
import os
import re
import secrets
import sqlite3
import time
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from . import access

PREFIX = "/api/recebimentos/fiscal/"
WAIT = 3900  # margem de 5 min sobre a janela de 1 hora
MAX_BODY = 32_000_000
MAX_DOC = 4_000_000
TOKEN_TTL = 7200
BRIDGE_VERSION = "20261203.4"
DB = Path(os.environ.get("CENTRAL_FISCAL_DB", "/central-data/fiscal_nfe.db"))

@contextmanager
def connection():
    DB.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB, timeout=20)
    con.row_factory = sqlite3.Row
    try:
        os.chmod(DB, 0o600)
        con.executescript("""
        CREATE TABLE IF NOT EXISTS actors(
          owner TEXT PRIMARY KEY, nsu TEXT NOT NULL, last_status INTEGER,
          updated INTEGER NOT NULL DEFAULT 0, reported TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS fiscal_profiles(
          owner TEXT PRIMARY KEY, name TEXT NOT NULL, serial TEXT NOT NULL,
          uf TEXT NOT NULL, imported_nsu TEXT NOT NULL, imported_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS gates(
          scope TEXT PRIMARY KEY, owner TEXT NOT NULL, until_ts INTEGER NOT NULL,
          nonce TEXT NOT NULL DEFAULT '', requested TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS jobs(
          digest TEXT PRIMARY KEY, expires INTEGER NOT NULL, owner TEXT DEFAULT '');
        CREATE TABLE IF NOT EXISTS fiscal_devices(
          id TEXT PRIMARY KEY, secret_hash TEXT UNIQUE NOT NULL, created INTEGER NOT NULL,
          last_seen INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS fiscal_device_validation(
          device TEXT PRIMARY KEY, version TEXT NOT NULL, ready INTEGER NOT NULL,
          message TEXT NOT NULL, checked INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS fiscal_runs(
          id TEXT PRIMARY KEY, device TEXT NOT NULL, state TEXT NOT NULL,
          created INTEGER NOT NULL, updated INTEGER NOT NULL, message TEXT NOT NULL DEFAULT '',
          documents INTEGER NOT NULL DEFAULT 0, finished INTEGER NOT NULL DEFAULT 0,
          total INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS fiscal_runs_state ON fiscal_runs(state,created);
        CREATE TABLE IF NOT EXISTS fiscal_run_jobs(
          digest TEXT PRIMARY KEY, run_id TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS fiscal_run_jobs_run ON fiscal_run_jobs(run_id);
        CREATE TABLE IF NOT EXISTS committed_batches(
          nonce TEXT PRIMARY KEY, owner TEXT NOT NULL, response_hash TEXT NOT NULL, result TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS documents(
          owner TEXT NOT NULL, nsu TEXT NOT NULL, schema_name TEXT NOT NULL,
          key44 TEXT NOT NULL, xml_gzip BLOB NOT NULL, PRIMARY KEY(owner,nsu));
        CREATE TABLE IF NOT EXISTS notes(
          owner TEXT NOT NULL, key44 TEXT NOT NULL, number TEXT NOT NULL,
          issuer TEXT NOT NULL, issuer_id TEXT NOT NULL, issued TEXT NOT NULL,
          total TEXT NOT NULL, complete INTEGER NOT NULL, details TEXT NOT NULL,
          search_text TEXT NOT NULL, nsu TEXT NOT NULL,
          PRIMARY KEY(owner,key44));
        CREATE INDEX IF NOT EXISTS notes_number ON notes(number);
        """)
        con.execute("BEGIN IMMEDIATE")
        yield con
        con.commit()
    except BaseException:
        con.rollback()
        raise
    finally:
        con.close()

def digest(token):
    return hashlib.sha256(token.encode()).hexdigest()

def normal(value):
    return "".join(c for c in unicodedata.normalize("NFKD",str(value or "")).casefold()
                   if not unicodedata.combining(c))

def local(tag):
    return tag.rsplit("}",1)[-1]

def node(el, name):
    if el is None:
        return None
    return next((x for x in el if local(x.tag)==name),None)

def val(el, name):
    e=node(el,name)
    return (e.text or "").strip() if e is not None else ""

def parsed(raw):
    if b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():
        raise ValueError("XML com DTD não aceito.")
    return ET.fromstring(raw)

def nsu(value):
    s=str(value or "").strip()
    if not re.fullmatch(r"[0-9]{1,15}",s):
        raise ValueError("NSU inválido.")
    return s.zfill(15)

def owner_id(value):
    s=str(value or "").strip()
    if not re.fullmatch(r"(?:[0-9]{11}|[0-9A-Z]{12}[0-9]{2})",s):
        raise ValueError("Informe CPF ou CNPJ sem pontuação.")
    return s

def scope(owner):
    return owner[:8] if len(owner)==14 else owner

def unpack(z):
    with gzip.GzipFile(fileobj=io.BytesIO(z)) as f:
        raw=f.read(MAX_DOC+1)
    if len(raw)>MAX_DOC:
        raise ValueError("Documento fiscal excede o limite.")
    return raw

def extract(raw):
    root=parsed(raw)
    typ=local(root.tag)
    if typ=="resNFe":
        key=val(root,"chNFe")
        issuer=val(root,"xNome")
        issuer_id=val(root,"CNPJ") or val(root,"CPF")
        issued=val(root,"dhEmi")
        total=val(root,"vNF")
        number=key[25:34].lstrip("0") or "0"
        info={"items":[],"status":val(root,"cSitNFe")}
        complete=0
    elif typ in ("nfeProc","NFe"):
        nfe=node(root,"NFe") if typ=="nfeProc" else root
        inf=node(nfe,"infNFe")
        if inf is None:
            raise ValueError("NF-e sem infNFe.")
        key=inf.get("Id","").removeprefix("NFe")
        emit=node(inf,"emit")
        ide=node(inf,"ide")
        dest=node(inf,"dest")
        issuer=val(emit,"xNome")
        issuer_id=val(emit,"CNPJ") or val(emit,"CPF")
        issued=val(ide,"dhEmi") or val(ide,"dEmi")
        number=val(ide,"nNF").lstrip("0") or "0"
        total=val(node(node(inf,"total"),"ICMSTot"),"vNF")
        items=[]
        for det in inf:
            if local(det.tag)!="det": continue
            p=node(det,"prod")
            if p is not None:
                items.append({k:val(p,k) for k in ("cProd","xProd","NCM","CFOP","uCom","qCom","vUnCom","vProd")})
        info={"items":items,"recipient":val(dest,"xNome"),"recipient_id":val(dest,"CNPJ") or val(dest,"CPF"),
              "series":val(ide,"serie"),"operation":val(ide,"natOp"),
              "status":val(node(node(root,"protNFe"),"infProt"),"cStat")}
        complete=1
    else:
        key=next(((x.text or "").strip() for x in root.iter() if local(x.tag)=="chNFe"),"")
        return key,None
    if not re.fullmatch(r"[0-9A-Z]{44}",key):
        raise ValueError("Chave NF-e inválida no documento distribuído.")
    search=normal(" ".join([key,number,issuer,issuer_id,issued,total,
                            " ".join(x["xProd"] for x in info["items"])]))
    return key,(number,issuer,issuer_id,issued,total,complete,json.dumps(info,ensure_ascii=False),search)

def read_response(raw):
    root=parsed(raw)
    ret=next((x for x in root.iter() if local(x.tag)=="retDistDFeInt"),None)
    if ret is None:
        for x in root.iter():
            if x.text and "retDistDFeInt" in x.text:
                try:
                    sub=parsed(x.text.encode())
                    if local(sub.tag)=="retDistDFeInt": ret=sub;break
                except ET.ParseError: pass
    if ret is None:
        raise ValueError("Resposta sem retDistDFeInt.")
    status=int(val(ret,"cStat"))
    reported=val(ret,"ultNSU")
    maximum=val(ret,"maxNSU")
    docs=[]
    for e in ret.iter():
        if local(e.tag)!="docZip": continue
        n=nsu(e.get("NSU"))
        z=base64.b64decode("".join((e.text or "").split()),validate=True)
        xml=unpack(z)
        key,meta=extract(xml)
        docs.append((n,e.get("schema","")[:120],key,z,meta))
        if len(docs)>50: raise ValueError("Lote acima do limite de 50 documentos.")
    return status,reported,maximum,val(ret,"xMotivo"),docs

def body(handler):
    if handler.headers.get("Content-Type","").split(";")[0].strip()!="application/json":
        raise ValueError("Formato inválido.")
    size=int(handler.headers.get("Content-Length","0"))
    if not 2<=size<=MAX_BODY: raise ValueError("Tamanho inválido.")
    p=json.loads(handler.rfile.read(size))
    if not isinstance(p,dict): raise ValueError("Objeto inválido.")
    return p

def job(con, handler):
    token=handler.headers.get("Authorization","")
    if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}",token):
        raise PermissionError("Inicie uma nova sincronização na Central.")
    d=digest(token[7:])
    j=con.execute("SELECT * FROM jobs WHERE digest=? AND expires>?",(d,int(time.time()))).fetchone()
    if j is None: raise PermissionError("Autorização expirada. Inicie uma nova sincronização na Central.")
    link=con.execute("SELECT r.id,r.state,r.updated FROM fiscal_run_jobs l JOIN fiscal_runs r ON r.id=l.run_id WHERE l.digest=?",(d,)).fetchone()
    if link:
        now=int(time.time())
        if link["state"]!="running" or link["updated"]<now-TOKEN_TTL:
            raise PermissionError("Sincronização encerrada ou inativa. Inicie uma nova sincronização na Central.")
        # Renovar somente autorizações do mesmo trabalho manual em andamento.
        con.execute("UPDATE jobs SET expires=? WHERE digest IN (SELECT digest FROM fiscal_run_jobs WHERE run_id=?)",(now+TOKEN_TTL,link["id"]))
        con.execute("UPDATE fiscal_runs SET updated=? WHERE id=?",(now,link["id"]))
        j=con.execute("SELECT * FROM jobs WHERE digest=?",(d,)).fetchone()
    return d,j

def enroll(con,handler,p):
    # A ponte envia somente os campos mínimos; nunca o JSON completo do FSist.
    d,j=job(con,handler)
    if j["owner"]:
        raise PermissionError("Use uma autorização nova para sincronização coletiva.")
    profiles=p.get("profiles")
    if not isinstance(profiles,list) or not 1<=len(profiles)<=30:
        raise ValueError("Lista de titulares inválida.")
    now=int(time.time())
    result=[]
    seen=set()
    for profile in profiles:
        if not isinstance(profile,dict): raise ValueError("Titular inválido.")
        try:
            owner=owner_id(profile.get("owner"))
        except ValueError:
            name=str(profile.get("name") or "sem nome")[:100]
            raise ValueError("Cadastro fiscal: CPF/CNPJ inválido no titular "+name+". Nenhuma reserva realizada.") from None
        if owner in seen: raise ValueError("Titular duplicado na configuração.")
        seen.add(owner)
        initial=nsu(profile.get("initial"))
        if initial=="000000000000000":
            raise ValueError("O perfil importado deve ter um NSU anterior positivo.")
        serial=str(profile.get("serial","")).strip().upper()
        if not re.fullmatch(r"[0-9A-F]{1,128}",serial):
            raise ValueError("Número de série inválido.")
        uf=str(profile.get("uf",""))
        if uf not in ("11","12","13","14","15","16","17","21","22","23","24","25","26","27","28","29","31","32","33","35","41","42","43","50","51","52","53"):
            raise ValueError("UF inválida.")
        name=str(profile.get("name") or "").strip()[:160]
        # Nunca substituir cursor existente, mesmo se o FSist ainda tiver dados antigos.
        con.execute("INSERT OR IGNORE INTO actors(owner,nsu) VALUES(?,?)",(owner,initial))
        con.execute("""INSERT INTO fiscal_profiles VALUES(?,?,?,?,?,?)
            ON CONFLICT(owner) DO UPDATE SET name=excluded.name,serial=excluded.serial,uf=excluded.uf""",
            (owner,name,serial,uf,initial,now))
        actor=con.execute("SELECT nsu FROM actors WHERE owner=?",(owner,)).fetchone()
        token=secrets.token_urlsafe(32)
        con.execute("INSERT INTO jobs(digest,expires,owner) VALUES(?,?,?)",(digest(token),j["expires"],owner))
        con.execute("INSERT INTO fiscal_run_jobs(digest,run_id) SELECT ?,run_id FROM fiscal_run_jobs WHERE digest=?",(digest(token),d))
        result.append({"owner":owner,"name":name,"nsu":actor["nsu"],"token":token})
    # A autorização inicial é consumida, cada titular passa a ter seu próprio token.
    con.execute("DELETE FROM jobs WHERE digest=?",(d,))
    con.execute("DELETE FROM fiscal_run_jobs WHERE digest=?",(d,))
    return {"profiles":result}

def reserve(con, handler, p):
    d,j=job(con,handler)
    owner=owner_id(p.get("owner"))
    if j["owner"] and j["owner"]!=owner: raise PermissionError("Autorização já vinculada a outro titular.")
    now=int(time.time())
    gate=con.execute("SELECT * FROM gates WHERE scope=?",(scope(owner),)).fetchone()
    if gate and gate["nonce"]:
        # Não repetir uma consulta possivelmente recebida pela SEFAZ.
        raise ValueError("Há resposta pendente ou consulta interrompida. Recupere o arquivo local antes de consultar novamente.")
    if gate and gate["until_ts"]>now:
        raise ValueError("Aguarde até "+time.strftime("%d/%m/%Y %H:%M UTC",time.gmtime(gate["until_ts"]))+".")
    actor=con.execute("SELECT * FROM actors WHERE owner=?",(owner,)).fetchone()
    if actor is None:
        if not p.get("initial_confirmed"): return {"needs_initial":True}
        cursor=nsu(p.get("initial"))
        con.execute("INSERT INTO actors(owner,nsu) VALUES(?,?)",(owner,cursor))
    else:
        cursor=actor["nsu"]
        if actor["reported"] and actor["reported"]!=cursor:
            raise ValueError("NSU divergente da SEFAZ. Revise o cursor com o sistema anterior antes de prosseguir.")
    nonce=secrets.token_urlsafe(32)
    con.execute("UPDATE jobs SET owner=? WHERE digest=?",(owner,d))
    con.execute("""INSERT INTO gates(scope,owner,until_ts,nonce,requested) VALUES(?,?,?,?,?)
        ON CONFLICT(scope) DO UPDATE SET owner=excluded.owner,until_ts=excluded.until_ts,
        nonce=excluded.nonce,requested=excluded.requested""",(scope(owner),owner,now+WAIT,nonce,cursor))
    return {"owner":owner,"nsu":cursor,"nonce":nonce}

def commit(con,handler,p):
    d,j=job(con,handler)
    owner=owner_id(p.get("owner"))
    if j["owner"] and j["owner"]!=owner: raise PermissionError("Titular incompatível.")
    nonce=str(p.get("nonce",""))
    raw=str(p.get("response","")).encode("utf-8")
    response_hash=hashlib.sha256(raw).hexdigest()
    previous=con.execute("SELECT * FROM committed_batches WHERE nonce=?",(nonce,)).fetchone()
    if previous:
        if previous["owner"]!=owner or previous["response_hash"]!=response_hash:
            raise ValueError("Lote já confirmado com conteúdo diferente.")
        return json.loads(previous["result"])
    gate=con.execute("SELECT * FROM gates WHERE scope=?",(scope(owner),)).fetchone()
    if not gate or gate["owner"]!=owner or not gate["nonce"] or not secrets.compare_digest(gate["nonce"],str(p.get("nonce",""))):
        raise ValueError("Reserva inexistente. Não consulte a SEFAZ novamente para repetir este lote.")
    status,reported,maximum,motive,docs=read_response(raw)
    cursor=gate["requested"]
    now=int(time.time())
    more=False
    if status==138:
        end=nsu(reported); top=nsu(maximum)
        if not docs or end<=cursor or end>top or any(not cursor<n<=end for n,_,_,_,_ in docs):
            raise ValueError("Sequência NSU inesperada. Lote preservado localmente, cursor não alterado.")
        for n,schema,key,z,meta in docs:
            con.execute("INSERT OR IGNORE INTO documents VALUES(?,?,?,?,?)",(owner,n,schema,key,z))
            if meta:
                con.execute("""INSERT INTO notes(owner,key44,number,issuer,issuer_id,issued,total,complete,details,search_text,nsu)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(owner,key44) DO UPDATE SET number=excluded.number,issuer=excluded.issuer,
                issuer_id=excluded.issuer_id,issued=excluded.issued,total=excluded.total,complete=excluded.complete,
                details=excluded.details,search_text=excluded.search_text,nsu=excluded.nsu
                WHERE excluded.complete>=notes.complete""",(owner,key,*meta,n))
        cursor=end;more=end<top
        reported=""
    elif status==137:
        if reported and nsu(reported)!=cursor:
            reported=nsu(reported)
        else: reported=""
    elif status==656:
        reported=nsu(reported) if reported else ""
    else:
        reported=""
    con.execute("UPDATE actors SET nsu=?,last_status=?,updated=?,reported=? WHERE owner=?",
                (cursor,status,now,reported,owner))
    con.execute("UPDATE gates SET nonce='',until_ts=? WHERE scope=?",(now if more else now+WAIT,scope(owner)))
    con.execute("UPDATE jobs SET owner=? WHERE digest=?",(owner,d))
    result={"status":status,"message":motive,"nsu":cursor,"max_nsu":maximum,"documents":len(docs),"more":more,
            "complete":(status==138 and not more) or (status==137 and not reported)}
    con.execute("INSERT INTO committed_batches VALUES(?,?,?,?)",(nonce,owner,response_hash,json.dumps(result)))
    return result

def archive_search(con,q):
    q=normal(q).strip()
    if not q: return {"notes":[]}
    like="%"+q.replace("\\","\\\\").replace("%","\\%").replace("_","\\_")+"%"
    rows=con.execute("""SELECT owner,key44,number,issuer,issuer_id,issued,total,complete FROM notes
       WHERE search_text LIKE ? ESCAPE '\\' OR number=? ORDER BY issued DESC,key44 LIMIT 100""",
       (like,q.lstrip("0"))).fetchall()
    return {"notes":[dict(row) for row in rows]}

# Canal de comandos restrito: o agente apenas recebe pedidos de sincronização.
# Nenhum script, comando arbitrário ou credencial de certificado é recebido.
def device_auth(con,handler):
    token=handler.headers.get("Authorization","")
    if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}",token):
        raise PermissionError("Ponte Windows não autorizada.")
    row=con.execute("SELECT * FROM fiscal_devices WHERE secret_hash=?",(digest(token[7:]),)).fetchone()
    if row is None: raise PermissionError("Ponte não autorizada. Reinstale pela Central.")
    return row

def expire_runs(con,now):
    con.execute("UPDATE fiscal_runs SET state='expired',updated=?,message='A ponte não recebeu o pedido. Nenhuma nova consulta foi agendada.' WHERE state='queued' AND created<?",(now,now-120))
    # Nunca reexecutar uma tarefa abandonada. Os bloqueios NSU continuam intactos.
    con.execute("UPDATE fiscal_runs SET state='interrupted',updated=?,message='A ponte parou de informar progresso. Confira os lotes pendentes antes de tentar novamente.' WHERE state='running' AND updated<?",(now,now-TOKEN_TTL))
    con.execute("DELETE FROM jobs WHERE expires<=? OR digest IN (SELECT l.digest FROM fiscal_run_jobs l JOIN fiscal_runs r ON r.id=l.run_id WHERE r.state<>'running')",(now,))
    con.execute("DELETE FROM fiscal_run_jobs WHERE digest NOT IN (SELECT digest FROM jobs)")

def request_run(con):
    now=int(time.time())
    expire_runs(con,now)
    active=con.execute("SELECT * FROM fiscal_runs WHERE state IN ('queued','running') ORDER BY created DESC LIMIT 1").fetchone()
    if active: return {"run":dict(active),"existing":True}
    device=con.execute("""SELECT d.* FROM fiscal_devices d JOIN fiscal_device_validation v ON v.device=d.id
        WHERE d.last_seen>? AND v.ready=1 AND v.version=? AND v.checked>?
        ORDER BY d.last_seen DESC LIMIT 1""",(now-25,BRIDGE_VERSION,now-25)).fetchone()
    if device is None: raise ValueError("Ponte Windows desconectada, desatualizada ou com erro de sintaxe. Atualize a ponte antes de sincronizar.")
    run=secrets.token_urlsafe(18)
    con.execute("INSERT INTO fiscal_runs(id,device,state,created,updated,message) VALUES(?,?,'queued',?,?,?)",
                (run,device["id"],now,now,"Aguardando ponte Windows…"))
    return {"run":dict(con.execute("SELECT * FROM fiscal_runs WHERE id=?",(run,)).fetchone()),"existing":False}

def agent_poll(con,handler,p):
    dev=device_auth(con,handler)
    now=int(time.time())
    label=str(p.get("label") or "Windows")[:80]
    con.execute("UPDATE fiscal_devices SET last_seen=?,label=? WHERE id=?",(now,label,dev["id"]))
    version=str(p.get("version",""))[:40]
    ready=version==BRIDGE_VERSION and p.get("syntax_ok") is True
    message=("Ponte antiga. Atualize a instalação." if version!=BRIDGE_VERSION else
             "Sintaxe PowerShell validada." if ready else "Falha de sintaxe local. Reinstale a ponte.")
    con.execute("""INSERT INTO fiscal_device_validation VALUES(?,?,?,?,?)
        ON CONFLICT(device) DO UPDATE SET version=excluded.version,ready=excluded.ready,
        message=excluded.message,checked=excluded.checked""",
        (dev["id"],version,int(ready),message,now))
    expire_runs(con,now)
    if not ready: return {"run":None,"ready":False,"message":message}
    run=con.execute("SELECT * FROM fiscal_runs WHERE device=? AND state='queued' ORDER BY created LIMIT 1",(dev["id"],)).fetchone()
    if run is None: return {"run":None}
    token=secrets.token_urlsafe(32)
    con.execute("INSERT INTO jobs(digest,expires) VALUES(?,?)",(digest(token),now+TOKEN_TTL))
    con.execute("INSERT INTO fiscal_run_jobs(digest,run_id) VALUES(?,?)",(digest(token),run["id"]))
    con.execute("UPDATE fiscal_runs SET state='running',updated=?,message=? WHERE id=?",(now,"Ponte conectada. Preparando certificados…",run["id"]))
    return {"run":{"id":run["id"],"token":token}}

def agent_report(con,handler,p):
    dev=device_auth(con,handler)
    run_id=str(p.get("run",""))
    row=con.execute("SELECT * FROM fiscal_runs WHERE id=? AND device=?",(run_id,dev["id"])).fetchone()
    if row is None: raise PermissionError("Sincronização não pertence a esta ponte.")
    if row["state"]!="running": return {"ok":True,"state":row["state"]}
    state=str(p.get("state","running"))
    if state not in ("running","completed","partial","failed"): raise ValueError("Estado inválido.")
    message=str(p.get("message",""))[:500]
    docs=max(row["documents"],min(10_000_000,max(0,int(p.get("documents",0)))))
    total=max(row["total"],min(30,max(0,int(p.get("total",0)))))
    finished=max(row["finished"],min(total,max(0,int(p.get("finished",0)))))
    now=int(time.time())
    con.execute("UPDATE fiscal_devices SET last_seen=? WHERE id=?",(now,dev["id"]))
    con.execute("UPDATE fiscal_runs SET state=?,updated=?,message=?,documents=?,finished=?,total=? WHERE id=?",
                (state,now,message,docs,finished,total,run_id))
    if state=="running":
        con.execute("UPDATE jobs SET expires=? WHERE expires>? AND digest IN (SELECT digest FROM fiscal_run_jobs WHERE run_id=?)",(now+TOKEN_TTL,now,run_id))
    else:
        con.execute("DELETE FROM jobs WHERE digest IN (SELECT digest FROM fiscal_run_jobs WHERE run_id=?)",(run_id,))
        con.execute("DELETE FROM fiscal_run_jobs WHERE run_id=?",(run_id,))
    return {"ok":True,"state":state}

def bridge_status(con):
    now=int(time.time())
    expire_runs(con,now)
    dev=con.execute("""SELECT d.id,d.label,d.last_seen,v.version,v.ready,v.message
        FROM fiscal_devices d LEFT JOIN fiscal_device_validation v ON v.device=d.id
        WHERE d.last_seen>0 ORDER BY
        CASE WHEN d.last_seen>? AND v.version=? AND v.ready=1 THEN 0 ELSE 1 END,d.last_seen DESC LIMIT 1""",
        (now-25,BRIDGE_VERSION)).fetchone()
    run=con.execute("SELECT * FROM fiscal_runs ORDER BY created DESC,rowid DESC LIMIT 1").fetchone()
    online=bool(dev and dev["last_seen"]>now-25)
    # Durante um lote a ponte pode estar ocupada em TLS por até 90 segundos.
    if run and run["state"]=="running" and run["updated"]>now-240:
        online=True
    ready=bool(online and dev and dev["ready"] and dev["version"]==BRIDGE_VERSION)
    return {"online":online,"ready":ready,"required_version":BRIDGE_VERSION,
            "device":dict(dev) if dev else None,"run":dict(run) if run else None}

def installer_zip(con):
    now=int(time.time())
    secret=secrets.token_urlsafe(32)
    ident=secrets.token_urlsafe(18)
    con.execute("INSERT INTO fiscal_devices(id,secret_hash,created) VALUES(?,?,?)",(ident,digest(secret),now))
    root=Path(__file__).parent
    install=(root/"fiscal_install.ps1").read_text(encoding="utf-8").replace("__DEVICE_SECRET__",secret)
    buf=io.BytesIO()
    with zipfile.ZipFile(buf,"w",zipfile.ZIP_DEFLATED) as z:
        z.writestr("Instalar.ps1",install.encode("utf-8-sig"))
        z.writestr("Ponte.ps1",(root/"fiscal_agent.ps1").read_text(encoding="utf-8").encode("utf-8-sig"))
        z.writestr("Sincronizar.ps1",(root/"fiscal_bridge.ps1").read_text(encoding="utf-8").encode("utf-8-sig"))
        z.writestr("Instalar.cmd",'@echo off\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Instalar.ps1"\r\npause\r\n')
    return buf.getvalue()

def handle(handler):
    parsed_url=urlsplit(handler.path)
    if not parsed_url.path.startswith(PREFIX): return False
    action=parsed_url.path[len(PREFIX):]
    try:
        if action in ("reserve","commit","enroll"):
            if handler.command!="POST": raise ValueError("Método inválido.")
            p=body(handler)
            with connection() as con:
                result={"reserve":reserve,"commit":commit,"enroll":enroll}[action](con,handler,p)
            handler.respond(200,result);return True
        if action in ("agent-poll","agent-report"):
            if handler.command!="POST": raise ValueError("Método inválido.")
            p=body(handler)
            with connection() as con:
                result=(agent_poll if action=="agent-poll" else agent_report)(con,handler,p)
            handler.respond(200,result);return True
        if not handler.authorized(): raise PermissionError("Sessão não autorizada.")
        if action in ("install","start") and handler.command=="POST":
            if not access.trusted_origin(handler.headers.get("Origin","")): raise PermissionError("Origem não autorizada.")
            body(handler)
            with connection() as con:
                result=installer_zip(con) if action=="install" else request_run(con)
            if action=="install": handler.respond(200,result,"application/zip")
            else: handler.respond(200,result)
            return True
        if action=="bridge" and handler.command=="POST":
            handler.respond(410,{"erro":"Atualize a página. A sincronização agora utiliza a ponte Windows instalada."})
            return True
        if handler.command!="GET": raise ValueError("Método inválido.")
        args=parse_qs(parsed_url.query)
        with connection() as con:
            if action=="bridge-status":
                result=bridge_status(con)
            elif action=="status":
                result={"notes":con.execute("SELECT count(*) FROM notes").fetchone()[0],
                    "complete":con.execute("SELECT count(*) FROM notes WHERE complete=1").fetchone()[0],
                    "actors":[dict(x) for x in con.execute("SELECT a.*,coalesce(p.name,\'\') AS name FROM actors a LEFT JOIN fiscal_profiles p ON p.owner=a.owner ORDER BY p.name,a.owner")],
                    "pending":[dict(x) for x in con.execute("SELECT owner,until_ts FROM gates WHERE nonce<>''")]}
            elif action=="search":
                result=archive_search(con,args.get("q",[""])[0][:200])
            elif action=="detail":
                owner=owner_id(args.get("owner",[""])[0]);key=args.get("key",[""])[0]
                row=con.execute("SELECT owner,key44,number,issuer,issuer_id,issued,total,complete,details FROM notes WHERE owner=? AND key44=?",(owner,key)).fetchone()
                if row is None: raise ValueError("NF-e não localizada.")
                result=dict(row);result["details"]=json.loads(result["details"])
            elif action=="xml":
                owner=owner_id(args.get("owner",[""])[0]);key=args.get("key",[""])[0]
                row=con.execute("""SELECT d.xml_gzip FROM notes n JOIN documents d ON d.owner=n.owner AND d.nsu=n.nsu
                    WHERE n.owner=? AND n.key44=? AND n.complete=1""",(owner,key)).fetchone()
                if row is None: raise ValueError("XML integral ainda não disponível.")
                result=unpack(row[0])
            else:
                handler.respond(404,{"erro":"Rota inexistente."});return True
        if action=="xml": handler.respond(200,result,"application/xml; charset=utf-8")
        else: handler.respond(200,result)
    except PermissionError as e: handler.respond(403,{"erro":str(e)})
    except (ValueError,TypeError,ET.ParseError,OSError,EOFError,sqlite3.Error) as e:
        # Não enviar XML, credenciais ou caminhos privados no erro.
        handler.respond(400,{"erro":str(e) if isinstance(e,ValueError) else "Não foi possível concluir a operação fiscal. Consulte o lote local."})
    return True
