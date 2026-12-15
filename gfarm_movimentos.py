import re, json, threading, logging, unicodedata, urllib.request, sys
from contextlib import closing
from datetime import date,datetime
from zoneinfo import ZoneInfo
from decimal import Decimal,ROUND_HALF_UP
import receiving_gfarm,pair

wake=threading.Event()
labels={"ABASTECIMENTO":"Abastecimento","SAIDA_CONSUMO":"Saída para consumo"}
def init(c):
    c.executescript("""
    CREATE TABLE IF NOT EXISTS gf_rules_v2(id INTEGER PRIMARY KEY,cid INTEGER NOT NULL REFERENCES controls(id) ON DELETE CASCADE,
      spec TEXT NOT NULL,active INTEGER DEFAULT 1,msg TEXT DEFAULT 'Aguardando leitura');
    CREATE TABLE IF NOT EXISTS gf_log_v2(id INTEGER PRIMARY KEY,cid INTEGER NOT NULL REFERENCES controls(id) ON DELETE CASCADE,
      rid INTEGER NOT NULL,source_key TEXT NOT NULL,day TEXT,descr TEXT,val TEXT,side TEXT,lid INTEGER,snap TEXT,
      UNIQUE(cid,source_key));
    """)
    c.execute("CREATE INDEX IF NOT EXISTS gf_log_ctrl ON gf_log_v2(cid,id)")
    c.commit()

def remote(p):
    conn=receiving_gfarm._connection()
    if not conn: raise ValueError("Conexão interna GFARM ausente.")
    url,key=conn
    req=urllib.request.Request(url.rsplit("/",1)[0]+"/central/leitura",data=json.dumps(p).encode(),
        headers={"X-Integracao-Token":key,"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(req,timeout=25) as r:return json.load(r)
    except Exception as e:raise ValueError("GFARM indisponível. Confira a conexão interna.") from e

def norm(s):
    return "".join(x for x in unicodedata.normalize("NFD",s.casefold()) if not unicodedata.combining(x))

def collect(p):
    groups={}
    after=""
    while True:
        page=remote(dict(p,apos=after))
        for x in page["itens"]:
            k=json.dumps([x["doc"],x["produto"],x["un"]])
            g=groups.setdefault(k,dict(x,total=Decimal(0),qty=Decimal(0),texts=[]))
            g["total"]+=Decimal(x["v"])
            g["qty"]+=Decimal(x["q"])
            if x["texto"] not in g["texts"]:g["texts"].append(x["texto"])
        after=page["apos"]
        if not after:break
    for k,g in sorted(groups.items(),key=lambda item:item[1]["data"]):
        s=" · ".join(g["texts"])
        if p["busca"] and not any(norm(w.strip()) in norm(s) for w in p["busca"].split(",") if w.strip()):continue
        v=g["qty"]*Decimal(p["preco"]) if p["preco"] else g["total"]
        v=v.quantize(Decimal(".01"),rounding=ROUND_HALF_UP)
        desc=f'{labels[p["tipo"]]} · {format(g["qty"].normalize(),"f").replace(".",",")} {g["un"]} · {s}'
        yield dict(key=k,day=g["data"],desc=desc[:950],val=str(v),rev=g["estorno"],ok=v>0 and g["qty"]>0)

def options(c,ctrl):
    mode=ctrl["mode"]
    if mode=="acerto_ab":
        d=pair.settings(c,ctrl["id"])
        return {"A":d["party_a"]+" deve a "+d["party_b"],"B":d["party_b"]+" deve a "+d["party_a"]}
    if mode=="caminhao":
        import truck
        return {x:"Despesa · "+x for x in truck.settings(c,ctrl["id"])["categories"]}
    if mode=="divida":return {"P":"Abater como pagamento"}
    if mode in ("saldo","calculo","financeiro"):
        return {str(t["key"]):("Crédito" if t["direction"]==1 else "Débito")+" · "+t["label"] for t in ctrl["types"] if t["direction"]}
    return {"+":"Crédito","-":"Débito"}

def table(mode):
    return {"acerto_ab":"pair_entries","caminhao":"truck_entries","divida":"debt_payments",
        "saldo":"entries","financeiro":"entries","calculo":"entries"}.get(mode)

def snapshot(c,t,cid,lid):
    if not t:return ""
    r=c.execute(f"SELECT * FROM {t} WHERE control_id=? AND id=?",(cid,lid)).fetchone()
    return json.dumps(dict(r),sort_keys=True,default=str) if r else None

def post(c,ctrl,p,x,rid):
    cid=ctrl["id"]
    mode=ctrl["mode"]
    t=table(mode)
    key=x["key"]
    old=c.execute("SELECT * FROM gf_log_v2 WHERE cid=? AND source_key=?",(cid,key)).fetchone()
    rev=x["rev"]
    if rev:
        if not old or old["rid"]!=rid:return
        key="R"+key
        if c.execute("SELECT id FROM gf_log_v2 WHERE cid=? AND source_key=?",(cid,key)).fetchone():return
        if snapshot(c,t,cid,old["lid"])!=old["snap"]:raise ValueError("Original alterado ou excluído. Conferir estorno.")
        if mode in ("caminhao","divida"):raise ValueError("Estorno exige conferência manual de "+old["descr"][:100])
    elif old:return
    if not x["ok"]:raise ValueError("Quantidade ou valor inválido em "+x["desc"][:100])
    day=rev or x["day"]
    desc=("ESTORNO · " if rev else "")+x["desc"]
    v=old["val"] if rev else x["val"]
    side=p["lado"]
    opts=options(c,ctrl)
    if opts.get(side)!=p["rotulo"]:raise ValueError("Participantes ou tipos alterados. Revise a regra.")
    note="GFARM · "+desc+" · "+("R$ "+p["preco"]+"/un." if p["preco"] else "Custo do estoque")
    lid=None
    if mode=="acerto_ab":
        if rev:side="B" if side=="A" else "A"
        pair.check_editable(c,cid,day)
        data=pair.validate(dict(date=day,description=desc[:220],amount=v,debtor=side,notes=note))
        lid=c.execute("INSERT INTO pair_entries(control_id,entry_date,debtor,amount,description,notes,entry_kind) VALUES(?,?,?,?,?,?,?)",(cid,*data.values())).lastrowid
    elif mode=="caminhao":
        import truck,truck_workflow
        truck_workflow.assert_entry_editable(c,cid,day)
        values=truck.compute_entry(c,cid,dict(date=day,kind="expense",category=side,description=desc[:200],notes=note,amount=v))
        lid=c.execute("INSERT INTO truck_entries(control_id,event_date,kind,category,description,weight_kg,price_tonne,commission_pct,amount,commission_amount,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?)",values).lastrowid
    elif mode=="divida":
        import debt
        data=debt.validate_payment(dict(date=day,description=desc[:200],notes=note,amount=v))
        debt.can_pay(c,cid,data["amount"])
        lid=c.execute("INSERT INTO debt_payments(control_id,payment_date,description,amount,notes) VALUES(?,?,?,?,?)",(cid,*data.values())).lastrowid
    elif t=="entries":
        typ=next(z for z in ctrl["types"] if z["key"]==side)
        if rev:
            opp=[z for z in ctrl["types"] if z["direction"]==-typ["direction"]]
            if len(opp)!=1:raise ValueError("Estorno pendente. Confira o tipo de contrapartida.")
            typ=opp[0]
            side=typ["key"]
        payload={}
        for f in ctrl["fields"]:
            if f["type"]=="date":payload[f["key"]]=day
            elif f["key"]==typ["source"] or (typ["source"]=="manual" and f["type"]=="currency" and norm(f["label"]) in ("valor","total")):payload[f["key"]]=v
            elif f["type"]=="text" and norm(f["label"]) in ("descricao","historico","observacao","produto"):payload[f["key"]]=desc
        values,computed,amt,typ=sys.modules["__main__"].evaluate(ctrl,payload,side,v)
        if Decimal(amt)!=Decimal(v):raise ValueError("Fórmula incompatível com o total GFARM.")
        lid=c.execute("INSERT INTO entries(control_id,type_key,type_label,direction,category,notes,data_json,calculated_json,amount) VALUES(?,?,?,?,?,?,?,?,?)",
           (cid,side,typ["label"],typ["direction"],"GFARM",day+" · "+note,json.dumps(values),json.dumps(computed),amt)).lastrowid
    elif rev:side="+" if side=="-" else "-"
    c.execute("INSERT INTO gf_log_v2(cid,rid,source_key,day,descr,val,side,lid,snap) VALUES(?,?,?,?,?,?,?,?,?)",
       (cid,rid,key,day,desc,v,opts[side],lid,snapshot(c,t,cid,lid)))

def run(db,r):
    p=json.loads(r["spec"])
    errors=[]
    with closing(db()) as c:
        seen={z["source_key"]:z["rid"] for z in c.execute("SELECT source_key,rid FROM gf_log_v2 WHERE cid=?",(r["cid"],))}
    for x in collect(p):
        k=x["key"]
        if x["rev"]:
            if seen.get(k)!=r["id"] or "R"+k in seen:continue
        elif k in seen:continue
        with closing(db()) as c:
            try:
                c.execute("BEGIN IMMEDIATE")
                if not c.execute("SELECT id FROM gf_rules_v2 WHERE id=? AND active=1",(r["id"],)).fetchone():return
                ctrl=sys.modules["__main__"].get_control(c,r["cid"])
                if ctrl["closed_at"] or ctrl["mode"]!=p["modo"]:raise ValueError("Controle encerrado ou alterado.")
                post(c,ctrl,p,x,r["id"])
                c.commit()
            except Exception as e:
                c.rollback()
                errors.append(str(e) if isinstance(e,ValueError) else "Confira o lançamento "+x["desc"][:80])
    return (f"{len(errors)} pendência(s) · "+errors[0]) if errors else "Sincronizado "+now().strftime("%d/%m %H:%M")

def now():return datetime.now(ZoneInfo("America/Sao_Paulo"))

def worker(db):
    while True:
        wake.clear()
        try:
            with closing(db()) as c:
                rules=list(c.execute("SELECT r.* FROM gf_rules_v2 r JOIN controls c ON c.id=r.cid WHERE r.active=1 AND c.closed_at IS NULL ORDER BY r.id"))
            for r in rules:
                try:msg=run(db,r)
                except Exception as e:msg=str(e) if isinstance(e,ValueError) else "Falha na leitura. Nova tentativa automática."
                if msg:
                    with closing(db()) as c:
                        c.execute("UPDATE gf_rules_v2 SET msg=? WHERE id=?",(msg[:350],r["id"]))
                        c.commit()
        except Exception:logging.exception("Falha GFARM")
        wake.wait(120)

def start_worker(db):
    with closing(db()) as c:init(c)
    threading.Thread(target=worker,args=(db,),daemon=True).start()

def handle(c,ctrl,p):
    cid=ctrl["id"]
    if ctrl["closed_at"]:raise ValueError("Controle encerrado.")
    op=p.get("op","listar")
    opts=options(c,ctrl)
    if op=="listar":
        rules=[dict(id=r["id"],active=r["active"],msg=r["msg"],**json.loads(r["spec"])) for r in c.execute("SELECT * FROM gf_rules_v2 WHERE cid=? ORDER BY id DESC",(cid,))]
        hist=[dict(x) for x in c.execute("SELECT day,descr,val,side FROM gf_log_v2 WHERE cid=? ORDER BY id DESC LIMIT 60",(cid,))]
        return dict(opts=opts,rules=rules,hist=hist,today=now().date().isoformat(),native=bool(table(ctrl["mode"])))
    if op=="alternar":
        c.execute("BEGIN IMMEDIATE")
        c.execute("UPDATE gf_rules_v2 SET active=1-active,msg='Aguardando leitura' WHERE cid=? AND id=?",(cid,int(p["id"])))
    elif op=="sincronizar":pass
    else:
        tipo=p["tipo"]
        if tipo not in labels:raise ValueError("Origem inválida.")
        if op=="operadores":return remote(dict(tipo=tipo,operadores=True))
        catalog=dict(remote(dict(tipo=tipo,catalogo=True))["itens"])
        if op=="catalogo":return catalog
        ids=sorted(set(p["ids"]))
        if not set(ids)<=catalog.keys():raise ValueError("Filtro inválido.")
        operador=p.get("operador","").strip() if tipo=="ABASTECIMENTO" else ""
        if operador and operador not in remote(dict(tipo=tipo,operadores=True))["itens"]:
            raise ValueError("Operador indisponível. Atualize a lista.")
        if not (ids or operador or p["busca"].strip() or p.get("todos")):
            raise ValueError("Escolha um filtro ou confirme a inclusão de todos.")
        ini=date.fromisoformat(p["inicio"])
        if p["fim"] and date.fromisoformat(p["fim"])<ini:raise ValueError("Intervalo inválido.")
        price=p["preco"].strip().replace(",",".")
        if price and (not re.fullmatch(r"[0-9]{1,10}(?:[.][0-9]{1,6})?",price) or not Decimal(0)<Decimal(price)<=Decimal(10**9)):raise ValueError("Preço inválido.")
        side=p["lado"]
        if side not in opts:raise ValueError("Destino inválido.")
        spec=dict(operador=operador,tipo=tipo,modo=ctrl["mode"],inicio=ini.isoformat(),fim=p["fim"],preco=price,ids=ids,
          nomes=[catalog[i] for i in ids],busca=p["busca"].strip()[:160],lado=side,rotulo=opts[side])
        if op=="prever":
            seen={r["source_key"] for r in c.execute("SELECT source_key FROM gf_log_v2 WHERE cid=?",(cid,))}
            items=[x for x in collect(spec) if not x["rev"] and x["key"] not in seen]
            return dict(n=len(items),total=str(sum(Decimal(x["val"]) for x in items if x["ok"])),items=items[:8])
        if op!="ativar":raise ValueError("Operação inválida.")
        c.execute("BEGIN IMMEDIATE")
        raw=json.dumps(spec,sort_keys=True)
        if c.execute("SELECT id FROM gf_rules_v2 WHERE cid=? AND spec=?",(cid,raw)).fetchone():raise ValueError("Regra já cadastrada.")
        c.execute("INSERT INTO gf_rules_v2(cid,spec) VALUES(?,?)",(cid,raw))
    c.commit()
    wake.set()
    return {"ok":True}
