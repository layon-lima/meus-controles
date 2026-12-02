"""Painel de Funcionários da Central Novo Horizonte.

Visão consolidada somente leitura de CONTAS (contas, holerites, Pix e
pagamentos), Vales (parcelas, baixas), e do journal independente da Central.
Uma conta NÃO vira dívida de funcionário apenas por coincidência de nome:
sugestões são separadas até confirmação explícita em tabela da Central.
"""
from __future__ import annotations

from collections import defaultdict
from contextlib import closing
from datetime import date
from decimal import Decimal
from urllib.parse import parse_qs, urlsplit
import re
import sqlite3
import http.client
import json
import secrets

from . import access
from . import vales_holerites as bridge


ZERO=Decimal("0")
CENT=Decimal("0.01")


def amount(value):
    """Para indicadores, número malformado não se transforma em dívida."""
    try:
        value=Decimal(str(value if value is not None else 0))
    except Exception:
        return ZERO
    return value if value.is_finite() and value>=0 else ZERO


def serial(value):
    return str(value.quantize(CENT))


def competence(value=None):
    if value in (None,""):
        return date.today().strftime("%Y-%m")
    return bridge.valid_month(value)


def monthly_payment_label(month):
    names=("janeiro","fevereiro","março","abril","maio","junho","julho","agosto","setembro","outubro","novembro","dezembro")
    month=bridge.valid_month(month)
    return "Pagamento mês de "+names[int(month[5:7])-1]+"/"+month[:4]


def month_payment_status(person,month):
    # Competência de holerite e mês original do pagamento manual, nunca
    # o simples saldo total ou a existência de um pagamento antigo.
    current=[a for a in person["holerites"] if a["competencia"]==month]
    current.extend(a for a in person["outras_contas"]
                   if a.get("pagamento_manual") and a.get("vencimento","")[:7]==month)
    if not current:
        return {"estado":"none","total":0,"enviados":0,"pagos":0}
    paid=sum(bool(a["paga"]) for a in current)
    sent=sum(bool(a["paga"] or a["enviado"]) for a in current)
    status=("paid" if paid==len(current) else "sent" if sent==len(current)
            else "partial" if sent else "none")
    return {"estado":status,"total":len(current),"enviados":sent,"pagos":paid}


def account_links(con):
    con.execute("""CREATE TABLE IF NOT EXISTS staff_account_links(
        account_id INTEGER PRIMARY KEY,
        contas_employee_id INTEGER NOT NULL,
        confirmed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )""")
    return {int(r["account_id"]):int(r["contas_employee_id"])
            for r in con.execute("SELECT account_id,contas_employee_id FROM staff_account_links")}


def read_contas():
    with closing(bridge.sqlite_accounts()) as con:
        tables={r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        if not {"contas","pagamentos","holerite_funcionarios","holerite_lancamentos"}.issubset(tables):
            raise bridge.BridgeError("CONTAS não possui as tabelas necessárias de funcionários.")
        employees=[dict(r) for r in con.execute(
            "SELECT id,nome,chave_pix FROM holerite_funcionarios ORDER BY nome COLLATE NOCASE")]
        accounts=[dict(r) for r in con.execute("""
          SELECT c.id,c.fornecedor,c.documento,c.referencia,c.observacoes,
                 c.valor,c.vencimento,c.enviado_pagamento_em,h.funcionario_id,h.competencia,
                 CASE WHEN EXISTS(
                    SELECT 1 FROM pagamentos p
                    WHERE p.conta_id=c.id AND p.data_pagamento IS NOT NULL
                    AND TRIM(p.data_pagamento)!='') THEN 1 ELSE 0 END AS paga,
                 (SELECT MAX(p.data_pagamento) FROM pagamentos p
                    WHERE p.conta_id=c.id AND p.data_pagamento IS NOT NULL
                    AND TRIM(p.data_pagamento)!='') AS data_pagamento
          FROM contas c
          LEFT JOIN holerite_lancamentos h ON h.conta_id=c.id
          ORDER BY c.vencimento,c.id DESC
        """)]
        if "staff_manual_accounts" in tables:
            manual={int(r["account_id"]):int(r["employee_id"]) for r in con.execute("SELECT account_id,employee_id FROM staff_manual_accounts")}
            for a in accounts:
                a["manual_employee_id"]=manual.get(int(a["id"]))
    return employees,accounts


def dashboard(month=None):
    month=competence(month)
    employees,accounts=read_contas()
    staff,installments=bridge.read_controls()
    with bridge.LOCK, closing(bridge.journal()) as con:
        explicit=bridge.linked(con)
        links=bridge.unique_name_links(staff,employees,explicit)
        manual_links=account_links(con)
        employment={int(r["employee_id"]):bool(r["active"]) for r in con.execute("SELECT employee_id,active FROM staff_employment")}
        for a in accounts:
            if a.get("manual_employee_id"):
                manual_links[int(a["id"])]=int(a["manual_employee_id"])
        batches=[dict(r) for r in con.execute("SELECT * FROM staff_payment_batches ORDER BY created_at DESC")]
        grouped_accounts={int(r[0]) for r in con.execute("SELECT account_id FROM staff_payment_members")}
        discounts=[dict(r) for r in con.execute(
            """SELECT account_id,vale_installment_id,competence,original_amount,
                      amount,status,vale_payment_id,last_error
               FROM discounts ORDER BY id""")]
    employees_by_id={int(x["id"]):x for x in employees}
    accounts_by_id={int(x["id"]):x for x in accounts}
    # Numa competência específica, uma conta comum pode ter vencimento em
    # outro mês, mas só as contas ainda abertas entram no total de dívida.
    for id_account,id_employee in list(manual_links.items()):
        a=accounts_by_id.get(id_account)
        if not a or id_employee not in employees_by_id or a["funcionario_id"]:
            manual_links.pop(id_account,None)
    # Não inferir relacionamentos por nomes repetidos/ambíguos.
    exact=defaultdict(list)
    for person in employees:
        exact[bridge.name_key(person["nome"])].append(int(person["id"]))
    rows={}
    for person in employees:
        eid=int(person["id"])
        rows[eid]={
          "id":eid,"nome":person["nome"],"origem_cadastro":"contas",
          "pix_cadastrado":bool(str(person.get("chave_pix") or "").strip()),
          "chave_pix":str(person.get("chave_pix") or ""),
          "vales_ids":[],"holerites":[],"outras_contas":[],"sugestoes":[],
          "parcelas":[],"descontos":[],"totais":{},
        }
    # O módulo de Funcionários também inclui cadastros que só existem
    # no Meus Controles. São perfis de CONSULTA com ID virtual negativo:
    # não criam funcionário/PIX no Contas nem geram holerite/pagamento.
    # Assim todos os vales ficam visíveis mesmo antes do primeiro holerite.
    virtual_ids=set()
    for vale in staff:
        vid=int(vale["id"])
        if links.get(vid) in rows:
            continue
        eid=-vid
        virtual_ids.add(eid)
        rows[eid]={
          "id":eid,"nome":str(vale["name"]),"origem_cadastro":"vales",
          "pix_cadastrado":False,"chave_pix":"",
          "vales_ids":[],"holerites":[],"outras_contas":[],"sugestoes":[],
          "parcelas":[],"descontos":[],"totais":{},
        }
    for vale in staff:
        vid=int(vale["id"])
        employee_id=links.get(vid,-vid)
        if employee_id in rows:
            rows[employee_id]["vales_ids"].append(vid)
    pending_by_employee=defaultdict(list)
    for item in installments:
        pending_by_employee[int(item["employee_id"])].append(item)
    used_accounts=set()
    suggestions=defaultdict(list)
    for a in accounts:
        account_id=int(a["id"])
        employee_id=a["funcionario_id"]
        payload={
          "id":account_id,
          "fornecedor":str(a.get("fornecedor") or ""),
          "documento":str(a.get("documento") or ""),
          "referencia":str(a.get("referencia") or ""),
          "observacoes":str(a.get("observacoes") or "")[:200],
          "vencimento":str(a.get("vencimento") or ""),
          "competencia":str(a.get("competencia") or ""),
          "valor":serial(amount(a["valor"])),
          "paga":bool(a["paga"]),
          "enviado":bool(str(a.get("enviado_pagamento_em") or "").strip()),
          "data_pagamento":str(a.get("data_pagamento") or ""),
          "origem_vinculo":"holerite" if employee_id else "confirmado",
          "pagamento_manual":bool(a.get("manual_employee_id")),
        }
        if employee_id in rows:
            rows[employee_id]["holerites"].append(payload)
            used_accounts.add(account_id)
        elif manual_links.get(account_id) in rows:
            rows[manual_links[account_id]]["outras_contas"].append(payload)
            used_accounts.add(account_id)
        elif not employee_id:
            matches=exact.get(bridge.name_key(a["fornecedor"]),[])
            if len(matches)==1:
                suggestions[matches[0]].append({
                    **payload,"origem_vinculo":"sugestao_por_nome"
                })
    for eid,possible in suggestions.items():
        # Sugestões são sinalizadas e nunca contam como obrigação confirmada.
        rows[eid]["sugestoes"]=possible
    journal_by_account=defaultdict(list)
    for d in discounts:
        journal_by_account[int(d["account_id"])].append(d)

    total_pending=ZERO
    payroll_pending=ZERO
    other_pending=ZERO
    pending_people=0
    total_payroll_month=0
    total_paid_month=0
    total_vales_to_deduct=ZERO
    linked_reserved_total=ZERO
    unlinked=[]

    for person in rows.values():
        eid=person["id"]
        person["ativo"]=employment.get(eid,all(employment.get(-v,True) for v in person["vales_ids"]))
        person["sem_holerite"]=not bool(person["holerites"])
        person["pagamento_mes"]=month_payment_status(person,month)
        holerites=[a for a in person["holerites"] if a["competencia"]==month]
        all_other=person["outras_contas"]
        # Outras contas sem competência de holerite não somem do painel:
        # valor aberto é a dívida REAL, mesmo com vencimento noutro mês.
        pending_salary=sum((amount(a["valor"]) for a in holerites if not a["paga"]),ZERO)
        pending_other=sum((amount(a["valor"]) for a in all_other if not a["paga"]),ZERO)
        paid_month=sum(1 for a in holerites if a["paga"])
        total_payroll_month+=len(holerites)
        total_paid_month+=paid_month
        account_ids={a["id"] for a in person["holerites"]+person["outras_contas"]}
        person["pagamentos_gerados"]=[{"operation":b["operation"],"status":b["status"],"message":b["message"],
            "ids":[x["id"] for x in json.loads(b["payload"])["accounts"]]}
            for b in batches if b["employee_id"]==eid and (b["status"]=="pending" or any(x["id"] in account_ids and not accounts_by_id[x["id"]]["paga"] for x in json.loads(b["payload"])["accounts"] if x["id"] in accounts_by_id))]
        for account_id in account_ids:
            for d in journal_by_account.get(account_id,[]):
                person["descontos"].append({
                   "conta_id":account_id,
                   "parcela_id":d["vale_installment_id"],
                   "competencia":d["competence"],
                   "valor":serial(amount(d["amount"])),
                   "original_holerite":serial(amount(d["original_amount"])),
                   "status":d["status"],"erro":str(d["last_error"] or ""),
                })
        person["reservas_antigas"]=[d for d in person["descontos"] if d["status"]=="reserved"
            and d["conta_id"] not in grouped_accounts and d["conta_id"] in accounts_by_id
            and not accounts_by_id[d["conta_id"]]["paga"]]
        reserved_by_installment=defaultdict(Decimal)
        for d in person["descontos"]:
            if d["status"] in ("reserved","error"):
                reserved_by_installment[int(d["parcela_id"])]+=amount(d["valor"])
        linked_res=sum((amount(d["valor"]) for d in person["descontos"]
                         if d["competencia"]==month and d["status"] in ("reserved","error")),ZERO)
        person["quantidade_vales"]=len({item.get("debt_id",item["id"]) for vid in person["vales_ids"]
            for item in pending_by_employee.get(vid,[])})
        scheduled=ZERO
        overdue=ZERO
        for vale_id in person["vales_ids"]:
            for item in pending_by_employee.get(vale_id,[]):
                remaining=max(ZERO,amount(item["amount"])-amount(item["paid"]))
                if remaining==ZERO and item["due_month"]!=month:
                    continue
                committed=reserved_by_installment.get(int(item["id"]),ZERO)
                open_balance=max(ZERO,remaining-committed)
                p={
                  "id":int(item["id"]),"vale_id":vale_id,
                  "control_id":int(item["control_id"]),
                  "titulo":str(item["title"] or "Vale"),
                  "parcela":int(item["installment_number"]),
                  "competencia":str(item["due_month"]),
                  "valor":serial(amount(item["amount"])),
                  "ja_descontado":serial(amount(item["paid"])),
                  "reservado":serial(committed),
                  "saldo_a_descontar":serial(open_balance),
                }
                person["parcelas"].append(p)
                if item["due_month"]==month:
                    scheduled+=open_balance
                elif item["due_month"]<month:
                    overdue+=open_balance
        is_due=bool(pending_salary or pending_other)
        if is_due:pending_people+=1
        total_pending+=pending_salary+pending_other
        payroll_pending+=pending_salary
        other_pending+=pending_other
        total_vales_to_deduct+=scheduled
        linked_reserved_total+=linked_res
        person["totais"]={
            "holerites_abertos":serial(pending_salary),
            "outras_contas_abertas":serial(pending_other),
            "total_a_pagar":serial(pending_salary+pending_other),
            "vales_previstos":serial(scheduled),
            "vales_reservados":serial(linked_res),
            "vales_atrasados":serial(overdue),
            "holerites_mes":len(holerites),
            "holerites_pagos_mes":paid_month,
            "holerites_pendentes_mes":len(holerites)-paid_month,
            "sugestoes_contas":len(person["sugestoes"]),
        }
        # Todos os holerites permanecem disponíveis para histórico,
        # mesmo quando não pertencem à competência selecionada.
        person["holerites"].sort(key=lambda a:(a["competencia"],a["id"]),reverse=True)
        person["outras_contas"].sort(key=lambda a:(a["paga"],a["vencimento"],a["id"]))
        person["parcelas"].sort(key=lambda a:(a["competencia"],a["id"]))
    # Não há mais uma fila de pareamento manual: todos os perfis de Vales
    # estão nos cards da Central, com seus saldos e competências.
    # Vínculos ambíguos permanecem em cadastros virtuais separados.
    unlinked=[]
    return {
       "ok":True,"competencia":month,
       "indicadores":{
          "funcionarios":len(rows),
          "funcionarios_com_pagamentos":pending_people,
          "holerites_mes":total_payroll_month,
          "holerites_pagos_mes":total_paid_month,
          "holerites_pendentes_mes":total_payroll_month-total_paid_month,
          "total_holerites_pendentes":serial(payroll_pending),
          "total_outras_contas_pendentes":serial(other_pending),
          "total_a_pagar":serial(total_pending),
          "vales_a_descontar":serial(total_vales_to_deduct),
          "vales_ja_reservados":serial(linked_reserved_total),
          "vales_sem_vinculo":len(virtual_ids),
          "funcionarios_somente_vales":len(virtual_ids),
          "total_sugestoes":sum(len(x["sugestoes"]) for x in rows.values()),
       },
       "funcionarios":list(rows.values()),
       "vales_sem_vinculo":unlinked,
       "nota":"Cadastros exclusivos de Vales aparecem como perfis de leitura. Contas sugeridas por nome não entram no total até confirmação. "
              "Vales reservados já foram abatidos do valor do holerite e não são descontados novamente."
    }


def find_account_candidates(query):
    """Busca contas não vinculadas, sem criar novas obrigações por nome."""
    query=str(query or "").strip()
    if len(query)<2 or len(query)>90:
        raise bridge.BridgeError("Pesquise pelo menos 2 caracteres do fornecedor ou o número da conta.")
    with bridge.LOCK, closing(bridge.journal()) as con:
        confirmed=set(account_links(con))
    with closing(bridge.sqlite_accounts()) as con:
        found=[dict(r) for r in con.execute("""
            SELECT c.id,c.fornecedor,c.documento,c.valor,c.vencimento,
              CASE WHEN EXISTS (SELECT 1 FROM pagamentos p
                WHERE p.conta_id=c.id AND p.data_pagamento IS NOT NULL
                AND TRIM(p.data_pagamento)!='') THEN 1 ELSE 0 END AS paga
            FROM contas c
            WHERE (LOWER(c.fornecedor) LIKE '%' || LOWER(?) || '%'
                   OR CAST(c.id AS TEXT)=?)
              AND NOT EXISTS (SELECT 1 FROM holerite_lancamentos h
                              WHERE h.conta_id=c.id)
            ORDER BY c.vencimento DESC,c.id DESC LIMIT 45
        """,(query,query))]
    return {"ok":True,"contas":[{
        "id":int(a["id"]),"fornecedor":str(a["fornecedor"] or ""),
        "documento":str(a["documento"] or ""),
        "valor":serial(amount(a["valor"])),"vencimento":str(a["vencimento"] or ""),
        "paga":bool(a["paga"])
    } for a in found if int(a["id"]) not in confirmed][:25]}


def assign_account(payload):
    account_id=bridge.positive_id(payload.get("conta_id"))
    employee_id=bridge.positive_id(payload.get("funcionario_id"))
    employees,accounts=read_contas()
    employee=next((p for p in employees if int(p["id"])==employee_id),None)
    if not employee:
        raise bridge.BridgeError("Funcionário não cadastrado no CONTAS.")
    account=next((a for a in accounts if int(a["id"])==account_id),None)
    if not account:
        raise bridge.BridgeError("Conta não encontrada.")
    if account["funcionario_id"]:
        raise bridge.BridgeError("Holerite já vinculado a um funcionário; vínculo não pode ser alterado aqui.")
    # Não validar apenas o nome: associação explícita exige confirmação
    # no navegador e integra somente contas existentes (nunca gera cobrança).
    with bridge.LOCK, closing(bridge.journal()) as con:
        con.execute("BEGIN IMMEDIATE")
        existing=account_links(con).get(account_id)
        if existing not in (None,employee_id):
            raise bridge.BridgeError("Conta já está vinculada a outro funcionário. Revise antes de alterar.")
        con.execute("""INSERT INTO staff_account_links(account_id,contas_employee_id)
          VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET
          contas_employee_id=excluded.contas_employee_id,
          confirmed_at=CURRENT_TIMESTAMP""",(account_id,employee_id))
        bridge.event(con,"conta_funcionario_confirmada",account_id,None,
                     f"funcionario={employee_id}")
        con.commit()
    return {"ok":True,"conta_id":account_id,"funcionario_id":employee_id}


def staff_employment(payload):
    try:eid=int(payload.get("funcionario_id"))
    except (ValueError,TypeError):raise bridge.BridgeError("Funcionário inválido.") from None
    active=payload.get("ativo")
    if type(active) is not bool:raise bridge.BridgeError("Situação inválida.")
    with bridge.LOCK,closing(bridge.journal()) as con:
        person=next((p for p in dashboard()["funcionarios"] if p["id"]==eid),None)
        if not person:raise bridge.BridgeError("Funcionário não localizado.")
        con.execute("""INSERT INTO staff_employment(employee_id,active,changed_at)
            VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(employee_id) DO UPDATE SET active=excluded.active,changed_at=CURRENT_TIMESTAMP""",
            (eid,int(active)))
        bridge.event(con,"funcionario_reativado" if active else "funcionario_desligado",detail=str(eid))
        con.commit()
    return {"ok":True,"ativo":active}


def rename_staff(payload):
    try:eid=int(payload.get("funcionario_id"))
    except (ValueError,TypeError):raise bridge.BridgeError("Funcionário inválido.") from None
    name=str(payload.get("nome") or "").strip()
    previous=str(payload.get("nome_anterior") or "").strip()
    if not name or len(name)>160 or any(ord(c)<32 for c in name):
        raise bridge.BridgeError("Informe um nome válido.")
    with bridge.LOCK,closing(bridge.journal()) as con:
        _,old,owned,staff,people,links=_vale_context(eid)
        if old!=previous:
            raise bridge.BridgeError("Nome alterado em outra sessão. Atualize a lista.")
        if name==old:return {"ok":True,"funcionario_id":eid}
        if any(int(p["id"])!=eid and bridge.name_key(p["nome"])==bridge.name_key(name) for p in people):
            raise bridge.BridgeError("Já existe outro funcionário com esse nome.")
        own_ids={int(v["id"]) for v in owned}
        if any(int(v["id"]) not in own_ids and bridge.name_key(v["name"])==bridge.name_key(name) for v in staff):
            raise bridge.BridgeError("Já existe outro funcionário com esse nome nos Vales.")
        if eid>0:
            employee=next(p for p in people if int(p["id"])==eid)
            # Fixar vínculos encontrados por nome antes de mudar o cadastro.
            for v in owned:
                con.execute("INSERT OR IGNORE INTO staff_links(vale_employee_id,contas_employee_id) VALUES(?,?)",(int(v["id"]),eid))
            con.commit()
            result=_contas_payment_request("/api/holerites/funcionarios",{"id":eid,"nome":name,"chave_pix":employee.get("chave_pix") or ""})
            new_id=bridge.positive_id(result.get("id"))
            if new_id!=eid:raise bridge.BridgeError("Cadastro divergente.")
        else:
            if len(owned)!=1 or any(bridge._same_employee_name(p["nome"],old) for p in people):
                raise bridge.BridgeError("Cadastro semelhante existente. Confira o vínculo.")
            # Um perfil exclusivo de Vales ganha cadastro estável no Contas,
            # sem holerite nem Pix fictício; preservar dívida pelo ID original.
            result=_contas_payment_request("/api/holerites/funcionarios",{"nome":name,"chave_pix":""})
            new_id=bridge.positive_id(result.get("id"))
            con.execute("INSERT INTO staff_links(vale_employee_id,contas_employee_id) VALUES(?,?)",(-eid,new_id))
            con.execute("INSERT OR IGNORE INTO staff_employment(employee_id,active,changed_at) SELECT ?,active,changed_at FROM staff_employment WHERE employee_id=?",(new_id,eid))
        bridge.event(con,"funcionario_renomeado",detail=str(new_id))
        con.commit()
    return {"ok":True,"funcionario_id":new_id}


def update_pix(payload):
    """Altera somente o Pix de um funcionário existente pelo motor original.
    O token interno nunca sai do servidor e a base continua montada só leitura.
    """
    from .operations_gateway import _upstream, _requested_origin
    try:employee_id=int(payload.get("funcionario_id"))
    except (ValueError,TypeError):raise bridge.BridgeError("Funcionário inválido.") from None
    key=payload.get("chave_pix")
    previous=payload.get("chave_anterior")
    if not isinstance(key,str) or not isinstance(previous,str) or len(key)>150 or any(ord(c)<32 for c in key):
        raise bridge.BridgeError("Chave Pix inválida.")
    key=key.strip()
    if employee_id<0:
        if previous or not key:
            raise bridge.BridgeError("Informe uma chave Pix para cadastrar o funcionário.")
        with bridge.LOCK,closing(bridge.journal()) as con:
            eid,name,owned,staff,people,links=_vale_context(employee_id)
            if len(owned)!=1 or any(bridge._same_employee_name(p["nome"],name) for p in people):
                raise bridge.BridgeError("Cadastro semelhante existente. Confira o vínculo antes de cadastrar Pix.")
            result=_contas_payment_request("/api/holerites/funcionarios",{"nome":name,"chave_pix":key})
            new_id=bridge.positive_id(result.get("id"))
            con.execute("INSERT INTO staff_links(vale_employee_id,contas_employee_id) VALUES(?,?)",(-eid,new_id))
            # A situação do perfil virtual continua válida após cadastrar Pix.
            con.execute("INSERT OR IGNORE INTO staff_employment(employee_id,active,changed_at) SELECT ?,active,changed_at FROM staff_employment WHERE employee_id=?",(new_id,eid))
            con.commit()
            return {"ok":True,"funcionario_id":new_id}
    employees,_=read_contas()
    employee=next((p for p in employees if int(p["id"])==employee_id),None)
    if not employee:
        raise bridge.BridgeError("Funcionário não cadastrado no Contas.")
    if str(employee.get("chave_pix") or "")!=previous:
        raise bridge.BridgeError("A chave foi alterada em outra sessão. Atualize a lista antes de editar.")
    host,port=_upstream("contas")
    origin=_requested_origin("contas")
    headers={"Host":urlsplit(origin).netloc,"Accept-Encoding":"identity"}
    conn=http.client.HTTPConnection(host,port,timeout=15)
    try:
        conn.request("GET","/?desktop=1",headers=headers)
        response=conn.getresponse()
        if response.status!=200:
            raise bridge.BridgeError("Não foi possível abrir a sessão do Contas.")
        html=response.read(4_000_000).decode("utf-8")
        match=re.search(r'window\.__CONTAS_TOKEN__\s*=\s*("(?:[^"\\]|\\.)*")\s*;',html)
        if not match:
            raise bridge.BridgeError("Sessão do Contas indisponível.")
        token=json.loads(match.group(1))
        headers.update({"X-Local-Token":token,"Origin":origin,"Content-Type":"application/json"})
        # Reutiliza o cadastro original, preservando ID e nome; não cria conta.
        body=json.dumps({"id":employee_id,"nome":employee["nome"],"chave_pix":key}).encode("utf-8")
        conn.request("POST","/api/holerites/funcionarios",body=body,headers=headers)
        response=conn.getresponse()
        result=json.loads(response.read(100_000))
        if response.status!=200 or not result.get("ok") or int(result.get("id") or 0)!=employee_id:
            raise bridge.BridgeError("O Contas não confirmou a alteração do Pix. Confira a chave e tente novamente.")
        return {"ok":True,"funcionario_id":employee_id}
    finally:
        conn.close()


def _vale_context(employee_id):
    """Resolve o perfil pelo mesmo vínculo usado no painel e nos holerites."""
    try:
        eid=int(employee_id)
    except (ValueError,TypeError):
        raise bridge.BridgeError("Selecione um funcionário.") from None
    people=bridge.read_staff()
    staff,_=bridge.read_controls()
    with closing(bridge.journal()) as con:
        links=bridge.unique_name_links(staff,people,bridge.linked(con))
    if eid<0:
        owned=[v for v in staff if int(v["id"])==-eid and int(v["id"]) not in links]
        name=owned[0]["name"] if owned else ""
    else:
        person=next((p for p in people if int(p["id"])==eid),None)
        name=person["nome"] if person else ""
        owned=[v for v in staff if links.get(int(v["id"]))==eid]
    if not name:
        raise bridge.BridgeError("Funcionário não encontrado. Atualize o painel.")
    return eid,name,owned,staff,people,links


def _vale_records(owned):
    result=[]
    for cid in sorted({int(v["control_id"]) for v in owned}):
        report=bridge._control_request("GET",f"/api/controls/{cid}/vales")
        ids={int(v["id"]) for v in owned}
        result.extend({**p,"control_id":cid} for p in report["employees"] if int(p["id"]) in ids)
    return result


def vale_details(employee_id):
    with bridge.LOCK:
        eid,name,owned,*_=_vale_context(employee_id)
        records=_vale_records(owned)
        with closing(bridge.journal()) as con:
            reserved=bridge.available_allocations(con)
            locked_payments={int(r[0]) for r in con.execute(
                "SELECT vale_payment_id FROM discounts WHERE vale_payment_id IS NOT NULL")}
        for person in records:
            ids={int(i["id"]) for d in person["debts"] for i in d["installments"]}
            history=bridge._control_request("GET",f"/api/controls/{person['control_id']}/vales/payments")
            person["payments"]=[{**p,"protegido":int(p["id"]) in locked_payments}
                for p in history if int(p["installment_id"]) in ids]
            for debt in person["debts"]:
                for i in debt["installments"]:
                    i["reservado"]=serial(reserved.get(int(i["id"]),ZERO))
        return {"ok":True,"funcionario_id":eid,"nome":name,"cadastros":records}


def _new_vale_control():
    catalog=bridge._control_request("GET","/api/state")
    choices=[c for c in catalog["controls"] if c.get("mode")=="vale_funcionarios" and not c.get("closed_at")]
    if len(choices)!=1:
        raise bridge.BridgeError("É necessário um único controle ativo de Vales para cadastrar funcionários.")
    return int(choices[0]["id"])


def _vale_payload(payload):
    principal=bridge.dec(payload.get("amount"))
    if principal<=ZERO:raise bridge.BridgeError("Informe um valor positivo.")
    title=str(payload.get("title") or "").strip()
    description=str(payload.get("description") or "").strip()
    if not title or len(title)>160 or len(description)>500:
        raise bridge.BridgeError("Informe um título válido (até 160 caracteres) e descrição de até 500.")
    first=bridge.valid_month(payload.get("first_month"))
    count=payload.get("count",1)
    if type(count) is not int or not 1<=count<=120:
        raise bridge.BridgeError("Informe entre 1 e 120 parcelas.")
    result={"amount":bridge.money(principal),"title":title,"description":description,
            "first_month":first,"count":count}
    if payload.get("each") not in (None,""):
        result["each"]=bridge.money(bridge.dec(payload["each"]))
    if "installments" in payload:
        result["installments"]=payload["installments"]
    return result


def vale_action(payload):
    action=payload.get("action")
    with bridge.LOCK:
        if action=="register":
            name=str(payload.get("name") or "").strip()
            if not name or len(name)>160:raise bridge.BridgeError("Informe o nome completo.")
            staff,_=bridge.read_controls()
            people=bridge.read_staff()
            if any(bridge._same_employee_name(v["name"],name) for v in staff) or any(
                bridge._same_employee_name(p["nome"],name) for p in people):
                raise bridge.BridgeError("Funcionário já existente ou nome semelhante. Use o cadastro existente.")
            result=bridge._control_request("POST",f"/api/controls/{_new_vale_control()}/vales/employees",{"name":name})
            return {"ok":True,"funcionario_id":-int(result["id"])}
        eid,name,owned,staff,people,links=_vale_context(payload.get("funcionario_id"))
        if action=="add":
            data=_vale_payload(payload)
            if not owned:
                if any(bridge._same_employee_name(v["name"],name) for v in staff) or sum(
                    bridge.name_key(p["nome"])==bridge.name_key(name) for p in people)!=1:
                    raise bridge.BridgeError("Cadastro ambíguo de funcionário. Confira os nomes antes de lançar.")
                vid=bridge.positive_id(bridge._control_request("POST",
                    f"/api/controls/{_new_vale_control()}/vales/employees",{"name":name})["id"])
                # Fixar o vínculo ao perfil selecionado, sem criar conta ou holerite.
                with closing(bridge.journal()) as con:
                    con.execute("INSERT INTO staff_links(vale_employee_id,contas_employee_id) VALUES(?,?)",(vid,eid))
                    con.commit()
            else:
                active=[v for v in owned if v.get("active",True)]
                if len(active)!=1:
                    raise bridge.BridgeError("Selecione um cadastro ativo de Vales; reative-o se necessário.")
                vid=int(active[0]["id"])
            result=bridge._control_request("POST",f"/api/vales-employees/{vid}/debts",data)
            return {"ok":True,"id":result["id"],"funcionario_id":eid}
        details=vale_details(eid)["cadastros"]
        by_employee={int(p["id"]):p for p in details}
        debts={int(d["id"]):d for p in details for d in p["debts"]}
        installments={int(i["id"]):i for d in debts.values() for i in d["installments"]}
        payments={int(p["id"]):p for v in details for p in v["payments"]}
        rid=bridge.positive_id(payload.get("id"))
        if action=="active" and rid in by_employee:
            if type(payload.get("active")) is not bool:raise bridge.BridgeError("Status inválido.")
            bridge._control_request("PATCH",f"/api/vales-employees/{rid}",{"active":payload["active"]})
        elif action=="edit" and rid in debts:
            bridge._control_request("PATCH",f"/api/vales-debts/{rid}",{
                "title":payload.get("title"),"description":payload.get("description","")})
        elif action in ("plan","settle","delete") and rid in debts:
            if any(amount(i["reservado"])>ZERO for i in debts[rid]["installments"]):
                raise bridge.BridgeError("Vale reservado em holerite. Não altere enquanto houver desconto reservado.")
            base=f"/api/vales-debts/{rid}"
            if action=="plan":bridge._control_request("PUT",base+"/plan",{"installments":payload.get("installments")})
            elif action=="settle":bridge._control_request("POST",base+"/pay",{"month":bridge.valid_month(payload.get("month"))})
            else:bridge._control_request("DELETE",base)
        elif action=="payment" and rid in installments:
            i=installments[rid]
            payment=bridge.dec(payload.get("amount"))
            if payment<=ZERO or payment>amount(i["remaining"])-amount(i["reservado"]):
                raise bridge.BridgeError("Desconto supera o saldo disponível da parcela.")
            bridge._control_request("POST",f"/api/vales-installments/{rid}/payments",{
                "month":bridge.valid_month(payload.get("month")),"amount":bridge.money(payment),
                "notes":payload.get("notes","")})
        elif action=="undo" and rid in payments:
            if payments[rid]["protegido"]:
                raise bridge.BridgeError("Desconto vinculado ao holerite. Não pode ser estornado por aqui.")
            bridge._control_request("DELETE",f"/api/vales-payments/{rid}")
        else:
            raise bridge.BridgeError("Operação ou registro não pertence ao funcionário selecionado.")
        return {"ok":True,"funcionario_id":eid}


class PaymentRejected(bridge.BridgeError):
    pass


def _contas_payment_request(route,payload):
    from .operations_gateway import _upstream,_requested_origin
    host,port=_upstream("contas")
    origin=_requested_origin("contas")
    headers={"Host":urlsplit(origin).netloc,"Accept-Encoding":"identity"}
    conn=http.client.HTTPConnection(host,port,timeout=30)
    try:
        conn.request("GET","/?desktop=1",headers=headers)
        res=conn.getresponse()
        html=res.read(4_000_000).decode("utf-8")
        match=re.search(r'window\.__CONTAS_TOKEN__\s*=\s*("(?:[^"\\]|\\.)*")\s*;',html)
        if res.status!=200 or not match:
            raise bridge.BridgeError("Sessão do Contas indisponível. Tente novamente.")
        headers.update({"X-Local-Token":json.loads(match.group(1)),"Origin":origin,"Content-Type":"application/json"})
        conn.request("POST",route,body=json.dumps(payload).encode(),headers=headers)
        res=conn.getresponse()
        result=json.loads(res.read(2_000_000))
        if 400<=res.status<500 and result.get("error"):
            raise PaymentRejected(result["error"])
        if res.status!=200 or not result.get("ok"):
            raise bridge.BridgeError("O Contas não confirmou a operação. Confira antes de repetir.")
        return result
    finally:
        conn.close()


def _payment_person(eid):
    person=next((p for p in dashboard()["funcionarios"] if p["id"]==eid),None)
    if not person or eid<=0:
        raise bridge.BridgeError("Cadastre a chave Pix do funcionário em Gerenciar Pix antes de gerar.")
    return person


def _payment_ids(raw,required=False):
    if not isinstance(raw,list) or len(raw)>200 or (required and not raw):
        raise bridge.BridgeError("Seleção de lançamentos inválida.")
    ids=[bridge.positive_id(x) for x in raw]
    if len(set(ids))!=len(ids):
        raise bridge.BridgeError("Lançamento repetido.")
    return ids


def _payment_quote(person,payload):
    if person.get("ativo") is False:
        raise bridge.BridgeError("Funcionário desligado. Reative o cadastro para gerar novo pagamento.")
    manual=payload.get("manual_amount") not in (None,"")
    ids=_payment_ids(payload.get("ids"),not manual)
    deductions=_payment_ids(payload.get("vales",[]))
    all_accounts={a["id"]:a for a in person["holerites"]+person["outras_contas"]}
    all_vales={v["id"]:v for v in person["parcelas"]}
    if any(i not in all_accounts or all_accounts[i]["paga"] for i in ids):
        raise bridge.BridgeError("Há contas já pagas ou de outro funcionário. Atualize o painel.")
    legacy={d["conta_id"] for d in person.get("reservas_antigas",[])}
    if legacy.intersection(ids):
        raise bridge.BridgeError("Libere a reserva antiga do holerite antes de gerar o pagamento.")
    grouped={i for b in person.get("pagamentos_gerados",[]) for i in b["ids"]}
    if grouped.intersection(ids):
        raise bridge.BridgeError("Uma conta já pertence a pagamento agrupado. Consulte a mensagem enviada ou confirme o pagamento existente.")
    if any(all_accounts[i]["enviado"] for i in ids) and payload.get("include_sent") is not True:
        raise bridge.BridgeError("Confirme que as contas já enviadas ainda não foram pagas antes de incluí-las.")
    if any(i not in all_vales or amount(all_vales[i]["saldo_a_descontar"])<=ZERO for i in deductions):
        raise bridge.BridgeError("Há parcelas indisponíveis. Atualize o painel.")
    if not person["pix_cadastrado"]:
        raise bridge.BridgeError("Cadastre o Pix deste funcionário antes de gerar o pagamento.")
    accounts=[all_accounts[i] for i in ids]
    if manual:
        if person["holerites"] or ids or any(not a["paga"] for a in person["outras_contas"]):
            raise bridge.BridgeError("Valor avulso permitido apenas sem holerite cadastrado e sem outro crédito em aberto.")
        gross=bridge.dec(payload["manual_amount"])
        if gross<=ZERO:raise bridge.BridgeError("Informe um valor positivo.")
        accounts=[{"id":0,"valor":serial(gross),"enviado":False,"competencia":"","referencia":monthly_payment_label(competence())}]
    vales=[all_vales[i] for i in deductions]
    credit=sum((amount(a["valor"]) for a in accounts),ZERO)
    debit=sum((amount(v["saldo_a_descontar"]) for v in vales),ZERO)
    if credit-debit< CENT*len(accounts):
        raise bridge.BridgeError("Os descontos devem deixar saldo positivo em cada conta selecionada.")
    existing={(d["conta_id"],d["parcela_id"]) for d in person["descontos"]}
    prepared=[{"id":a["id"],"before":a["valor"],"after":a["valor"],"already_sent":a["enviado"]} for a in accounts]
    allocations=[]
    for v in vales:
        remaining=amount(v["saldo_a_descontar"])
        for a in prepared:
            if (a["id"],v["id"]) in existing:continue
            applied=min(remaining,amount(a["after"])-CENT)
            if applied<=ZERO:continue
            a["after"]=serial(amount(a["after"])-applied)
            allocations.append({"account_id":a["id"],"installment_id":v["id"],"control_id":v["control_id"],
                "competence":v["competencia"],"original":a["before"],"amount":serial(applied)})
            remaining-=applied
            if remaining==ZERO:break
        if remaining:
            raise bridge.BridgeError("Não foi possível distribuir os descontos sem repetir uma parcela já vinculada.")
    def brl(x):
        return "R$ "+format(amount(x),",.2f").replace(",","@").replace(".",",").replace("@",".")
    lines=["PAGAMENTO — "+person["nome"].upper(),"TOTAL: "+brl(credit-debit),""]
    for a in accounts:
        label=bridge.name_key(str(a.get("referencia") or "")+" "+str(a.get("observacoes") or ""))
        kind="13º salário" if ("DECIMO" in label or "13º" in label or "13°" in label) else "Holerite"
        title=(kind+" "+a["competencia"][5:7]+"/"+a["competencia"][:4] if a["competencia"] else
               a["referencia"] or a["documento"] or "Conta")
        if not a["competencia"] and bridge.name_key(title)=="PAGAMENTO AVULSO" and re.fullmatch(r"20\d{2}-(?:0[1-9]|1[0-2])-\d{2}",a.get("vencimento","")):
            title=monthly_payment_label(a["vencimento"][:7])
        if any(d["conta_id"]==a["id"] for d in person["descontos"]):title+=" (líquido anterior)"
        lines.append("+ "+brl(a["valor"])+" — "+title)
    for v in vales:
        lines.append("- "+brl(v["saldo_a_descontar"])+" — "+v["titulo"]+" · parcela "+str(v["parcela"])+" · "+v["competencia"][5:7]+"/"+v["competencia"][:4])
    lines.extend(["","","PIX: "+person["chave_pix"]])
    return {"accounts":prepared,"allocations":allocations,"credit":serial(credit),"debit":serial(debit),
        "net":serial(credit-debit),"message":"\n".join(lines)}



def _resend_quote(con,person,payload):
    """Read-only reissue of a previously sent request; never allocate vales again."""
    ids=_payment_ids(payload.get("ids"),True)
    selected={a["id"]:a for a in person["holerites"]+person["outras_contas"]}
    if not person["pix_cadastrado"]:
        raise bridge.BridgeError("Cadastre a chave Pix antes de reenviar.")
    if any(i not in selected or selected[i]["paga"] or not selected[i]["enviado"] for i in ids):
        raise bridge.BridgeError("Selecione somente contas enviadas e ainda em aberto deste funcionário.")
    placeholders=",".join("?" for _ in ids)
    memberships=[dict(r) for r in con.execute(
        "SELECT m.account_id,b.operation,b.employee_id,b.status,b.payload,b.message "
        "FROM staff_payment_members m JOIN staff_payment_batches b ON b.operation=m.operation "
        "WHERE m.account_id IN ("+placeholders+")",ids)]
    if memberships:
        operations={r["operation"] for r in memberships}
        if len(operations)!=1 or len(memberships)!=len(ids):
            raise bridge.BridgeError("Selecione um pagamento agrupado por vez, sem misturar com outros lançamentos.")
        batch=memberships[0]
        if batch["employee_id"]!=person["id"] or batch["status"]!="sent" or not bridge.staff_operation_applied(batch["operation"]):
            raise bridge.BridgeError("Envio anterior ainda não confirmado. Retome a operação original.")
        plan=json.loads(batch["payload"])
        if set(ids)!={a["id"] for a in plan["accounts"]}:
            raise bridge.BridgeError("Selecione todas as contas do pagamento original. Se parte já foi paga, confira no Contas antes de reenviar.")
        if any(amount(selected[a["id"]]["valor"])!=amount(a["after"]) for a in plan["accounts"]):
            raise bridge.BridgeError("Valores atuais divergem da solicitação original. Confira no Contas.")
        # Preserve exact credits, discounts and net; reject changed Pix to avoid
        # forwarding an outdated destination without review.
        previous=str(batch["message"])
        if previous.rsplit("PIX: ",1)[-1].strip()!=person["chave_pix"].strip():
            raise bridge.BridgeError("A chave Pix mudou desde o envio original. Confira antes de reenviar.")
        return {"ok":True,"message":previous,"net":plan["net"],"ids":ids}
    # Older requests created outside Funcionários have no saved batch.
    # Reconstruct only from the actual current net and recorded deductions.
    _,installments=bridge.read_controls()
    lookup={(int(v["control_id"]),int(v["id"])):v for v in installments}
    discounts=[dict(r) for r in con.execute("SELECT * FROM discounts WHERE account_id IN ("+placeholders+") ORDER BY id",ids)]
    if any(d["employee_id"]!=person["id"] or d["status"] not in ("reserved","error","settled") for d in discounts):
        raise bridge.BridgeError("Descontos anteriores precisam de conferência.")
    def brl(v):
        return "R$ "+format(v,",.2f").replace(",","@").replace(".",",").replace("@",".")
    net=sum((amount(selected[i]["valor"]) for i in ids),ZERO)
    lines=["PAGAMENTO — "+person["nome"].upper(),"TOTAL: "+brl(net),""]
    by_installment={}
    for aid in ids:
        a=selected[aid]
        ds=[d for d in discounts if d["account_id"]==aid]
        current=amount(a["valor"])
        gross=current+sum((amount(d["amount"]) for d in ds),ZERO)
        if ds and {amount(d["original_amount"]) for d in ds}!={gross}:
            raise bridge.BridgeError("Descontos anteriores não conciliam com o valor em aberto.")
        label=bridge.name_key(str(a.get("referencia") or "")+" "+str(a.get("observacoes") or ""))
        kind="13º salário" if ("DECIMO" in label or "13º" in label or "13°" in label) else "Holerite"
        month=a.get("competencia") or ""
        title=(kind+" "+month[5:7]+"/"+month[:4] if month else a.get("referencia") or a.get("observacoes") or a.get("documento") or "Conta")
        lines.append("+ "+brl(gross)+" — "+" ".join(str(title).split()))
        for d in ds:
            key=(int(d["control_id"]),int(d["vale_installment_id"]))
            v=lookup.get(key,{})
            title=str(v.get("title") or "Vale (parcela "+str(key[1])+")")
            if v.get("installment_number"):title+=" · parcela "+str(v["installment_number"])
            m=str(d["competence"]);title+=" · "+m[5:7]+"/"+m[:4]
            by_installment[key]=(title,by_installment.get(key,(title,ZERO))[1]+amount(d["amount"]))
    lines.extend("- "+brl(v)+" — "+title for title,v in by_installment.values() if v>ZERO)
    lines.extend(["","","PIX: "+person["chave_pix"]])
    return {"ok":True,"message":"\n".join(lines),"net":serial(net),"ids":ids}


def _resume_payment(con,batch):
    operation=batch["operation"]
    plan=json.loads(batch["payload"])
    try:
        if not bridge.staff_operation_applied(operation):
            _contas_payment_request("/api/staff/payment-send",{"operation":operation,"accounts":plan["accounts"]})
        if not bridge.staff_operation_applied(operation):
            raise bridge.BridgeError("Envio ainda não confirmado. Use Retomar envio, sem gerar outro pagamento.")
    except PaymentRejected:
        # Only a definitive rejection with no committed operation frees the reservation.
        if not bridge.staff_operation_applied(operation):
            con.execute("BEGIN IMMEDIATE")
            for d in plan["allocations"]:
                con.execute("DELETE FROM discounts WHERE account_id=? AND vale_installment_id=? AND status='reserved'",
                            (d["account_id"],d["installment_id"]))
            con.execute("DELETE FROM staff_payment_members WHERE operation=?", (operation,))
            con.execute("DELETE FROM staff_payment_batches WHERE operation=?", (operation,))
            con.commit()
            raise
    except Exception as exc:
        raise bridge.BridgeError("Envio não confirmado. Retome o envio salvo; não gere outro pagamento.") from exc
    con.execute("UPDATE staff_payment_batches SET status='sent' WHERE operation=?", (operation,))
    return {"ok":True,"operation":operation,"message":batch["message"],"net":plan["net"]}


def release_legacy_discounts(employee_id=None, allow_sent=False):
    """Release only legacy pre-payment reservations, with a durable audit."""
    restored=[]; skipped=[]
    with bridge.LOCK,closing(bridge.journal()) as con:
        ids=[int(r[0]) for r in con.execute("""SELECT DISTINCT d.account_id FROM discounts d
            LEFT JOIN staff_payment_members m ON m.account_id=d.account_id
            WHERE m.account_id IS NULL AND d.status='reserved' AND d.vale_payment_id IS NULL
            AND (? IS NULL OR d.employee_id=?) ORDER BY d.account_id""",(employee_id,employee_id))]
        for aid in ids:
            operation=None
            try:
                rows=[dict(r) for r in con.execute("SELECT * FROM discounts WHERE account_id=? ORDER BY id",(aid,))]
                if not rows or any(r["status"]!="reserved" or r["vale_payment_id"] is not None for r in rows):
                    skipped.append({"id":aid,"reason":"Há descontos já baixados ou em revisão."});continue
                pending=con.execute("SELECT * FROM legacy_discount_releases WHERE account_id=? AND status='pending'",(aid,)).fetchone()
                acc=bridge.read_account(aid)
                if pending:
                    plan=json.loads(pending["payload"])
                    operation=pending["operation"]
                    if not bridge.staff_operation_applied(operation):
                        if acc["paga"]:
                            con.execute("UPDATE legacy_discount_releases SET status='cancelled' WHERE operation=?",(operation,))
                            skipped.append({"id":aid,"reason":"Pagamento já confirmado."});continue
                        if plan["sent"] and not allow_sent:
                            skipped.append({"id":aid,"reason":"Já enviado: requer confirmação manual."});continue
                else:
                    if acc["paga"]:continue
                    sent=bool(str(acc.get("enviado_pagamento_em") or "").strip())
                    if sent and not allow_sent:
                        skipped.append({"id":aid,"reason":"Já enviado: requer confirmação manual."});continue
                    originals={bridge.dec(r["original_amount"]) for r in rows}
                    if len(originals)!=1 or any(r["employee_id"]!=acc["funcionario_id"] or r["competence"]!=acc["competencia"] for r in rows):
                        skipped.append({"id":aid,"reason":"Vínculo ou valor original divergente."});continue
                    original=next(iter(originals))
                    discount=sum((bridge.dec(r["amount"]) for r in rows),ZERO)
                    if discount<=ZERO or bridge.dec(acc["valor"])+discount!=original:
                        skipped.append({"id":aid,"reason":"Valor atual não corresponde ao desconto registrado."});continue
                    operation=secrets.token_hex(16)
                    plan={"operation":operation,"id":aid,"employee_id":int(acc["funcionario_id"]),
                          "before":serial(bridge.dec(acc["valor"])),"after":serial(original),"sent":sent,
                          "discounts":rows}
                    con.execute("INSERT INTO legacy_discount_releases(operation,account_id,payload) VALUES(?,?,?)",
                                (operation,aid,json.dumps(plan,ensure_ascii=False)))
                if not bridge.staff_operation_applied(operation):
                    _contas_payment_request("/api/staff/restore-legacy-discount",
                                            {k:v for k,v in plan.items() if k!="discounts"})
                if not bridge.staff_operation_applied(operation):
                    raise bridge.BridgeError("Restauração não confirmada. Repita a operação existente.")
                con.execute("BEGIN IMMEDIATE")
                for row in plan["discounts"]:
                    con.execute("DELETE FROM discounts WHERE id=? AND status='reserved' AND vale_payment_id IS NULL",(row["id"],))
                    bridge.event(con,"reserva_antiga_liberada",aid,row["vale_installment_id"],json.dumps(row,ensure_ascii=False))
                con.execute("UPDATE legacy_discount_releases SET status='done' WHERE operation=?",(operation,))
                con.commit()
                restored.append({"id":aid,"valor":plan["after"],"desconto_liberado":serial(bridge.dec(plan["after"])-bridge.dec(plan["before"]))})
            except PaymentRejected as exc:
                con.rollback()
                if operation and not bridge.staff_operation_applied(operation):
                    con.execute("UPDATE legacy_discount_releases SET status='cancelled' WHERE operation=? AND account_id=?",(operation,aid))
                skipped.append({"id":aid,"reason":str(exc)})
            except Exception:
                con.rollback()
                skipped.append({"id":aid,"reason":"Restauração não confirmada; repetir sem alterar manualmente o valor."})
    return {"ok":True,"restored":restored,"skipped":skipped}


def staff_payment(payload):
    eid=bridge.positive_id(payload.get("funcionario_id"))
    action=payload.get("action")
    if action=="release_legacy":
        return release_legacy_discounts(eid,allow_sent=payload.get("confirm_unsent_payment") is True)
    with bridge.LOCK,closing(bridge.journal()) as con:
        if action=="resume":
            batch=con.execute("SELECT * FROM staff_payment_batches WHERE operation=? AND employee_id=?",
                              (str(payload.get("operation") or ""),eid)).fetchone()
            if not batch:raise bridge.BridgeError("Envio não encontrado.")
            return _resume_payment(con,dict(batch))
        person=_payment_person(eid)
        if action=="resend_quote":
            return _resend_quote(con,person,payload)
        if action=="quote":
            return {"ok":True,**_payment_quote(person,payload)}
        if action=="send":
            if any(b["status"]=="pending" for b in person["pagamentos_gerados"]):
                raise bridge.BridgeError("Retome o envio pendente antes de gerar outro.")
            plan=_payment_quote(person,payload)
            if payload.get("message")!=plan["message"]:
                raise bridge.BridgeError("Valores ou Pix foram alterados. Gere uma nova conferência.")
            operation=secrets.token_hex(16)
            if plan["accounts"][0]["id"]==0:
                # Cria crédito real em aberto antes de reservar os vales. Em falha,
                # o crédito fica visível e impede outro avulso até a confirmação.
                result=_contas_payment_request("/api/staff/manual-credit",{"operation":operation,"employee_id":eid,
                    "amount":plan["accounts"][0]["before"],"due":date.today().isoformat()})
                aid=bridge.positive_id(result.get("id"))
                plan["accounts"][0]["id"]=aid
                for d in plan["allocations"]:d["account_id"]=aid
            con.execute("BEGIN IMMEDIATE")
            con.execute("INSERT INTO staff_payment_batches(operation,employee_id,payload,message) VALUES(?,?,?,?)",
                        (operation,eid,json.dumps(plan,ensure_ascii=False),plan["message"]))
            for a in plan["accounts"]:
                con.execute("INSERT INTO staff_payment_members(account_id,operation) VALUES(?,?)",(a["id"],operation))
            for d in plan["allocations"]:
                con.execute("""INSERT INTO discounts(account_id,vale_installment_id,control_id,employee_id,
                     competence,original_amount,amount,status) VALUES(?,?,?,?,?,?,?,'reserved')""",
                     (d["account_id"],d["installment_id"],d["control_id"],eid,d["competence"],d["original"],d["amount"]))
            con.commit()
            return _resume_payment(con,{"operation":operation,"payload":json.dumps(plan),"message":plan["message"]})
        if action=="pay":
            ids=_payment_ids(payload.get("ids"),True)
            selected={a["id"]:a for a in person["holerites"]+person["outras_contas"]}
            if any(i not in selected or not selected[i]["enviado"] for i in ids):
                raise bridge.BridgeError("Selecione apenas contas enviadas deste funcionário.")
            for i in ids:
                member=con.execute("SELECT operation FROM staff_payment_members WHERE account_id=?", (i,)).fetchone()
                if member and not bridge.staff_operation_applied(member["operation"]):
                    raise bridge.BridgeError("Retome o envio pendente antes de confirmar o pagamento.")
            pending=[i for i in ids if not selected[i]["paga"]]
            result=_contas_payment_request("/api/batch/pay",{"ids":pending,"data_pagamento":payload.get("data_pagamento")}) if pending else {"paid":[],"errors":{}}
            settled=[i for i in ids if bridge.read_account(i)["paga"]]
            failures=[]
            for i in settled:
                try:
                    if not bridge.settle_account(i).get("ok"):failures.append(i)
                except Exception:failures.append(i)
            return {"ok":True,"paid":settled,"errors":result.get("errors",{}),"vales_pendentes":failures}
        raise bridge.BridgeError("Operação de pagamento inválida.")



def _receipt_details(employee_id, account_id):
    """Use confirmed payments, explicit group and historical discounts."""
    person=next((p for p in dashboard()["funcionarios"] if p["id"]==employee_id),None)
    if not person:
        raise bridge.BridgeError("Funcionário não localizado.")
    linked={a["id"]:a for a in person["holerites"]+person["outras_contas"] if a["paga"]}
    if account_id not in linked:
        raise bridge.BridgeError("Selecione uma conta paga vinculada a este funcionário.")
    with closing(bridge.sqlite_accounts()) as con:
        columns={r["name"] for r in con.execute("PRAGMA table_info(pagamentos)")}
        if not {"id","conta_id","valor_pago","data_pagamento","pdf_comprovante","detalhes_conferencia"}.issubset(columns):
            raise bridge.BridgeError("Histórico de comprovantes indisponível.")
        sql="SELECT id,conta_id,valor_pago,data_pagamento,pdf_comprovante,detalhes_conferencia FROM pagamentos WHERE TRIM(COALESCE(data_pagamento,''))<>''"
        def paid_rows(aid):
            return [dict(r) for r in con.execute(sql+" AND conta_id=?",(aid,))]
        initial=paid_rows(account_id)
        if len(initial)!=1:
            raise bridge.BridgeError("Histórico de pagamento ambíguo. Confira no Contas.")
        first=initial[0]
        if not str(first["pdf_comprovante"] or "").strip():
            raise bridge.BridgeError("Esta conta ainda não possui comprovante anexado no Contas.")
        group=re.search(r"\bGRUPO:([a-f0-9]{24})\b",str(first["detalhes_conferencia"] or ""))
        members=[first]
        if group:
            marker=group.group(0)
            members=[dict(r) for r in con.execute(sql+" AND detalhes_conferencia LIKE ? ORDER BY conta_id",("%"+marker+"%",))
                if re.search(r"\b"+re.escape(marker)+r"\b",str(r["detalhes_conferencia"] or ""))]
            if not 2<=len(members)<=20:
                raise bridge.BridgeError("Grupo composto incompleto. Confira no Contas.")
            hashes=[re.search(r"\bSHA256:([a-f0-9]{64})\b",str(r["detalhes_conferencia"] or "")) for r in members]
            if any(h is None for h in hashes) or len({h.group(1) for h in hashes})!=1:
                raise bridge.BridgeError("Identidade do comprovante composto divergente.")
            if any("PDF_UNIFICADO_V1" not in str(r["detalhes_conferencia"] or "") for r in members):
                raise bridge.BridgeError("O PDF deste grupo ainda não foi unificado. Execute a correção retroativa do Contas antes de compartilhar.")
        ids=[int(r["conta_id"]) for r in members]
        if len(set(ids))!=len(ids) or any(i not in linked or len(paid_rows(i))!=1 for i in ids):
            raise bridge.BridgeError("O grupo inclui conta sem vínculo confirmado com este funcionário ou histórico ambíguo.")
        dates={str(r["data_pagamento"]) for r in members}
        if len(dates)!=1 or any(not str(r["pdf_comprovante"] or "").strip() for r in members):
            raise bridge.BridgeError("Datas ou comprovantes do grupo incompletos.")
    _,installments=bridge.read_controls()
    installment_map={(int(v["control_id"]),int(v["id"])):v for v in installments}
    with bridge.LOCK,closing(bridge.journal()) as con:
        placeholders=",".join("?" for _ in ids)
        discounts=[dict(r) for r in con.execute("SELECT * FROM discounts WHERE account_id IN ("+placeholders+") ORDER BY id",ids)]
    if any(int(d["employee_id"])!=employee_id for d in discounts):
        raise bridge.BridgeError("Desconto vinculado a outro funcionário. Confira o histórico.")
    if any(d["status"] not in ("settled","reserved","error") for d in discounts):
        raise bridge.BridgeError("Há desconto com situação não reconhecida.")
    def brl(x):
        return "R$ "+format(x,",.2f").replace(",","@").replace(".",",").replace("@",".")
    credits=[];net=ZERO;by_installment={};pending=False
    for payment in members:
        aid=int(payment["conta_id"]);a=linked[aid];paid=amount(payment["valor_pago"])
        if paid<=ZERO:
            raise bridge.BridgeError("Valor pago inválido no histórico.")
        ds=[d for d in discounts if int(d["account_id"])==aid]
        debit=sum((amount(d["amount"]) for d in ds),ZERO)
        if ds and ({amount(d["original_amount"]) for d in ds}!={paid+debit}):
            raise bridge.BridgeError("Valor original e descontos não conciliam. Confira o histórico antes de enviar.")
        label=bridge.name_key(str(a.get("referencia") or "")+" "+str(a.get("observacoes") or ""))
        kind="13º salário" if ("DECIMO" in label or "13º" in label or "13°" in label) else "Holerite"
        month=a.get("competencia") or ""
        title=(kind+" "+month[5:7]+"/"+month[:4] if month else
               a.get("referencia") or a.get("observacoes") or a.get("documento") or "Conta")
        if not month and bridge.name_key(title)=="PAGAMENTO AVULSO" and re.fullmatch(r"20\d{2}-(?:0[1-9]|1[0-2])-\d{2}",a.get("vencimento","")):
            title=monthly_payment_label(a["vencimento"][:7])
        credits.append((" ".join(str(title).split()),paid+debit));net+=paid
        for d in ds:
            key=(int(d["control_id"]),int(d["vale_installment_id"]))
            v=installment_map.get(key,{})
            m=str(d["competence"])
            title=str(v.get("title") or "Vale (parcela "+str(key[1])+")")
            if v.get("installment_number"):
                title+=" · parcela "+str(v["installment_number"])
            title+=" · "+m[5:7]+"/"+m[:4]
            pending=pending or d["status"]!="settled"
            old=by_installment.get(key,(title,ZERO))
            by_installment[key]=(title,old[1]+amount(d["amount"]))
    debits=list(by_installment.values())
    credit=sum((v for _,v in credits),ZERO);debit=sum((v for _,v in debits),ZERO)
    if credit-debit!=net:
        raise bridge.BridgeError("Valores do comprovante não conciliam.")
    paid_on=next(iter(dates))
    try:day=date.fromisoformat(paid_on[:10]).strftime("%d/%m/%Y")
    except ValueError:raise bridge.BridgeError("Data de pagamento inválida.")
    lines=["Olá! Segue o comprovante do seu pagamento.","","*"+person["nome"].upper()+"*","Data: "+day,"","*CRÉDITOS*"]
    lines.extend("+ "+brl(v)+" — "+title for title,v in credits)
    if debit > ZERO:
        lines.extend(["","*DESCONTOS*"])
        lines.extend("- "+brl(v)+" — "+title for title,v in debits if v > ZERO)
    lines.extend(["","*TOTAL PAGO: "+brl(net)+"*"])
    return {"ok":True,"ids":ids,"group":group.group(1) if group else None,
            "message":"\n".join(lines),"total":serial(net),"credit":serial(credit),"debit":serial(debit),
            "date":paid_on[:10],"warning":"Há baixa de vale pendente de conciliação." if pending else ""}


def _receipt_pdf(account_id):
    from .operations_gateway import _upstream,_requested_origin
    host,port=_upstream("contas");origin=_requested_origin("contas")
    headers={"Host":urlsplit(origin).netloc,"Accept-Encoding":"identity"}
    conn=http.client.HTTPConnection(host,port,timeout=45)
    try:
        conn.request("GET","/?desktop=1",headers=headers)
        res=conn.getresponse();html=res.read(4_000_000).decode("utf-8")
        match=re.search(r'window\.__CONTAS_TOKEN__\s*=\s*("(?:[^"\\]|\\.)*")\s*;',html)
        if res.status!=200 or not match:
            raise bridge.BridgeError("Sessão do Contas indisponível.")
        headers.update({"X-Local-Token":json.loads(match.group(1)),"Origin":origin})
        conn.request("GET","/api/accounts/"+str(account_id)+"/pdf?receipt=1",headers=headers)
        res=conn.getresponse();data=res.read(30*1024*1024+1)
        if res.status==404:
            # O PDF pago pode estar somente no R2. Usar a rota original
            # apenas se os dois caminhos registrados apontam ao mesmo PDF.
            with closing(bridge.sqlite_accounts()) as db:
                row=db.execute("SELECT c.pdf_conta,p.pdf_comprovante FROM contas c JOIN pagamentos p ON p.conta_id=c.id WHERE c.id=? AND TRIM(COALESCE(p.data_pagamento,''))<>''",(account_id,)).fetchone()
            if row and row["pdf_conta"] and row["pdf_conta"]==row["pdf_comprovante"]:
                conn.request("GET","/api/accounts/"+str(account_id)+"/pdf",headers=headers)
                res=conn.getresponse();data=res.read(30*1024*1024+1)
        if res.status!=200 or not data.startswith(b"%PDF-") or len(data)>30*1024*1024:
            raise bridge.BridgeError("PDF do comprovante indisponível no Contas.")
        return data
    finally:
        conn.close()


def handle(handler):
    uri=urlsplit(handler.path)
    path=uri.path
    if not path.startswith("/api/funcionarios/"):
        return False
    if not handler.authorized():
        handler.respond(401,{"ok":False,"erro":"Sessão não autorizada."})
        return True
    if handler.command!="GET" and not access.trusted_origin(handler.headers.get("Origin","")):
        handler.respond(403,{"ok":False,"erro":"Origem não autorizada."})
        return True
    try:
        if handler.command=="GET" and path=="/api/funcionarios/painel":
            month=parse_qs(uri.query).get("competencia",[""])[0]
            result=dashboard(month)
        elif handler.command=="GET" and path=="/api/funcionarios/buscar-contas":
            query=parse_qs(uri.query).get("q",[""])[0]
            result=find_account_candidates(query)
        elif handler.command=="GET" and path=="/api/funcionarios/vales":
            result=vale_details(parse_qs(uri.query).get("funcionario_id",[""])[0])
        elif handler.command=="POST" and path=="/api/funcionarios/vales":
            result=vale_action(bridge.read_body(handler))
        elif handler.command=="POST" and path in ("/api/funcionarios/comprovante","/api/funcionarios/comprovante/pdf"):
            payload=bridge.read_body(handler)
            aid=bridge.positive_id(payload.get("conta_id"))
            eid=bridge.positive_id(payload.get("funcionario_id"))
            result=_receipt_details(eid,aid)
            if path.endswith("/pdf"):
                data=_receipt_pdf(aid)
                handler.respond(200,data,mime="application/pdf")
                return True
        elif handler.command=="POST" and path=="/api/funcionarios/pagamento":
            result=staff_payment(bridge.read_body(handler))
        elif handler.command=="POST" and path=="/api/funcionarios/situacao":
            result=staff_employment(bridge.read_body(handler))
        elif handler.command=="POST" and path=="/api/funcionarios/renomear":
            result=rename_staff(bridge.read_body(handler))
        elif handler.command=="POST" and path=="/api/funcionarios/pix":
            result=update_pix(bridge.read_body(handler))
        elif handler.command=="POST" and path=="/api/funcionarios/vincular-conta":
            result=assign_account(bridge.read_body(handler))
        else:
            handler.respond(404,{"ok":False,"erro":"Rota de funcionários não encontrada."})
            return True
        handler.respond(200,result)
    except bridge.BridgeError as exc:
        handler.respond(409,{"ok":False,"erro":str(exc)})
    except (sqlite3.Error,ValueError):
        handler.respond(503,{"ok":False,"erro":"Não foi possível consolidar os funcionários, sem alterar os dados."})
    except Exception:
        handler.respond(503,{"ok":False,"erro":"Fontes de funcionários indisponíveis. Nenhuma conta foi alterada."})
    return True
