import sqlite3, tempfile, unittest
from unittest.mock import patch
import gfarm_movimentos as g
import pair

def control(c,cid):
    return dict(c.execute("SELECT * FROM controls WHERE id=?",(cid,)).fetchone())

class TestMovimentos(unittest.TestCase):
    def test_acerto(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        def db():
            c=sqlite3.connect(tmp.name+"/test.db")
            c.row_factory=sqlite3.Row
            return c
        c=db()
        self.addCleanup(c.close)
        c.executescript("""CREATE TABLE controls(id INTEGER PRIMARY KEY,mode TEXT,name TEXT,closed_at TEXT);
        INSERT INTO controls VALUES(1,'acerto_ab','Jonas x Régis',NULL);""")
        pair.initialize(c)
        g.init(c)
        c.execute("INSERT INTO pair_settings VALUES(1,'Jonas','Régis')")
        c.commit()
        ctrl=control(c,1)
        rows=[dict(doc="1",produto="p",un="L",data="2026-12-15",texto="Diesel",q=str(q),v=str(q*6),estorno=None) for q in (2,3)]
        def remote(p):
            if p.get("operadores"):return dict(itens=["Régis"])
            if p.get("catalogo"):return dict(itens=[["m","Trator"]])
            self.assertEqual(p["operador"],"Régis")
            return dict(itens=rows,apos="")
        p=dict(tipo="ABASTECIMENTO",inicio="2026-12-15",fim="",ids=[],busca="",preco="",lado="B",operador="Régis")
        with patch.object(g,"remote",remote),patch("__main__.get_control",control,create=True):
            with self.assertRaises(ValueError):g.handle(c,ctrl,dict(p,op="ativar",operador=""))
            self.assertEqual(g.handle(c,ctrl,dict(p,op="prever"))["total"],"30.00")
            self.assertEqual(g.handle(c,ctrl,dict(p,op="prever",preco="7,65"))["total"],"38.25")
            g.handle(c,ctrl,dict(p,op="ativar"))
            rule=c.execute("SELECT * FROM gf_rules_v2").fetchone()
            for _ in range(2):g.run(db,rule)
            a=pair.summary(c,1)
            self.assertEqual(len(a["entries"]),1)
            self.assertEqual(a["entries"][0]["debtor"],"B")
            self.assertEqual(a["entries"][0]["amount"],"30.00")
            for row in rows:row["estorno"]="2026-12-16"
            for _ in range(2):g.run(db,rule)
            a=pair.summary(c,1)
            self.assertEqual(len(a["entries"]),2)
            self.assertEqual(a["totals"]["balance"],"0.00")
