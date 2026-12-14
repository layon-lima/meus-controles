"""Consome eventos da rede interna do GFARM. Sem rotas públicas de gravação."""
from contextlib import closing
import logging
import threading
import time

import pair
import receiving_gfarm


def initialize(con):
    con.executescript("""
        CREATE TABLE IF NOT EXISTS gfarm_movimentos (
            evento TEXT PRIMARY KEY,
            controle INTEGER NOT NULL,
            lancamento INTEGER NOT NULL,
            documento TEXT NOT NULL,
            acao TEXT NOT NULL,
            origem TEXT NOT NULL,
            UNIQUE(controle, origem, acao)
        );
    """)
    con.commit()


def catalogo(con):
    rows = con.execute("""
        SELECT c.id,c.name,s.party_a,s.party_b FROM controls c
        JOIN pair_settings s ON s.control_id=c.id
        WHERE c.mode='acerto_ab' AND c.closed_at IS NULL ORDER BY c.name,c.id
    """)
    return [dict(id=r["id"], nome=r["name"], A=r["party_a"], B=r["party_b"]) for r in rows]


def aplicar(con, evento):
    """A entrada e seu identificador ficam na mesma transação, inclusive em reenvios."""
    con.execute("BEGIN IMMEDIATE")
    try:
        anterior = con.execute("SELECT lancamento FROM gfarm_movimentos WHERE evento=?",
                               (evento["id"],)).fetchone()
        if anterior:
            con.commit()
            return anterior["lancamento"]
        destino = evento["destino"]
        cid = destino["id"]
        if destino not in catalogo(con):
            raise ValueError("Controle encerrado, removido ou com participantes alterados.")
        pair.check_editable(con, cid, evento["data"])
        acao = evento["acao"]
        origem = evento.get("original", evento["id"])
        devedor = evento["devedor"]
        if acao == "estorno":
            original = con.execute("""
                SELECT p.* FROM gfarm_movimentos g JOIN pair_entries p ON p.id=g.lancamento
                WHERE g.evento=? AND g.acao='debito' AND g.controle=? AND p.control_id=?
            """, (origem, cid, cid)).fetchone()
            if (not original or original["debtor"] != devedor or original["entry_kind"] != "debt"
                    or original["amount"] != evento["valor"] or origem not in original["notes"]):
                raise ValueError("Lançamento original alterado ou ausente. Confira o estorno.")
            devedor = {"A": "B", "B": "A"}[devedor]
        elif acao != "debito":
            raise ValueError("Ação de integração desconhecida.")
        tipo = {"ABASTECIMENTO": "ABASTECIMENTO", "SAIDA_CONSUMO": "SAÍDA PARA CONSUMO"}[evento["origem"]]
        prefixo = "ESTORNO " if acao == "estorno" else ""
        descricao = f"{prefixo}{tipo} · {evento['quantidade']} {evento['unidade']} · {evento['descricao']}"
        preco = "Custo do estoque" if evento["preco"] is None else "Preço fixo R$ " + evento["preco"]
        notas = (f"GFARM {evento['numero']} {evento.get('estorno', '')} · {preco} · "
                 f"{evento['descricao']} · Evento {evento['id']}")
        dados = pair.validate(dict(date=evento["data"], debtor=devedor, amount=evento["valor"],
                                   description=descricao[:220], notes=notas, kind="debt"))
        cursor = con.execute("""
            INSERT INTO pair_entries(control_id,entry_date,debtor,amount,description,notes,entry_kind)
            VALUES(?,?,?,?,?,?,?)
        """, (cid, *dados.values()))
        lid = cursor.lastrowid
        con.execute("""
            INSERT INTO gfarm_movimentos(evento,controle,lancamento,documento,acao,origem)
            VALUES(?,?,?,?,?,?)
        """, (evento["id"], cid, lid, evento["numero"], acao, origem))
        con.commit()
        return lid
    except Exception:
        con.rollback()
        raise


def sincronizar(db, conexao, retornos):
    url, token = conexao
    with closing(db()) as con:
        controles = catalogo(con)
    resposta = receiving_gfarm._request(
        url.rsplit("/", 1)[0] + "/central/sincronizar", token, "POST",
        {"controles": controles, "retornos": retornos})
    novos = []
    for evento in resposta["eventos"]:
        try:
            with closing(db()) as con:
                lid = aplicar(con, evento)
            novos.append({"id": evento["id"], "lancamento": lid})
        except (ValueError, LookupError) as erro:
            novos.append({"id": evento["id"], "erro": str(erro)[:300]})
        except Exception:
            logging.exception("Erro ao gravar evento GFARM %s", evento["id"])
            novos.append({"id": evento["id"], "erro": "Falha ao gravar na Central."})
    return novos


def worker(db, conexao):
    retornos = []
    pronto = False
    while True:
        try:
            if not pronto:
                with closing(db()) as con:
                    initialize(con)
                pronto = True
            retornos = sincronizar(db, conexao, retornos)
            time.sleep(1 if retornos else 20)
        except Exception as erro:
            logging.warning("Integração de movimentos GFARM indisponível (%s)", type(erro).__name__)
            time.sleep(60)


def start_worker(db):
    conexao = receiving_gfarm._connection()
    if conexao:
        threading.Thread(target=worker, args=(db, conexao), name="gfarm-movimentos", daemon=True).start()
