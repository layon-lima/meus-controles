import sqlite3
import unittest
import gfarm_movimentos as gf
import pair


class TestMovimentos(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE controls(id INTEGER PRIMARY KEY,name TEXT,mode TEXT,closed_at TEXT)")
        self.db.execute("INSERT INTO controls VALUES(1,'Acerto','acerto_ab',NULL)")
        pair.initialize(self.db)
        pair.save_settings(self.db, 1, dict(party_a="Ana", party_b="Beto"))
        gf.initialize(self.db)
        self.e = dict(id="uuid-test", acao="debito", origem="ABASTECIMENTO",
                      destino=gf.catalogo(self.db)[0], devedor="A", valor="123.45",
                      preco=None, data="2026-12-14", quantidade="20", unidade="L",
                      descricao="M1 — Trator", numero="MOV-1")

    def test_reenvio_e_estorno(self):
        id = gf.aplicar(self.db, self.e)
        self.assertEqual(gf.aplicar(self.db, self.e), id)
        rev = dict(self.e, id="uuid-rev", original=self.e["id"], acao="estorno", estorno="E1")
        gf.aplicar(self.db, rev)
        gf.aplicar(self.db, rev)
        rows = pair.all_entries(self.db, 1)
        self.assertEqual(len(rows), 2)
        self.assertEqual(sum(pair.sign(x) for x in rows), 0)

    def test_arquivado_e_participante_alterado(self):
        self.db.execute("UPDATE controls SET closed_at='2026-12-10'")
        self.db.commit()
        with self.assertRaises(ValueError):
            gf.aplicar(self.db, self.e)
        self.db.execute("UPDATE controls SET closed_at=NULL")
        self.db.execute("UPDATE pair_settings SET party_a='Outro'")
        self.db.commit()
        with self.assertRaises(ValueError):
            gf.aplicar(self.db, self.e)
        self.assertFalse(pair.all_entries(self.db, 1))

    def test_periodo_fechado(self):
        self.db.execute("INSERT INTO pair_closures VALUES(1,1,'2026-12-01','2026-12-31','0','0','0',0,'{}',CURRENT_TIMESTAMP)")
        self.db.commit()
        with self.assertRaisesRegex(ValueError, "fechado"):
            gf.aplicar(self.db, self.e)
        self.assertFalse(pair.all_entries(self.db, 1))

    def test_estorno_nao_compensa_valor_editado(self):
        gf.aplicar(self.db, self.e)
        self.db.execute("UPDATE pair_entries SET amount='99.00'")
        self.db.commit()
        with self.assertRaises(ValueError):
            gf.aplicar(self.db, dict(self.e, id="r", original=self.e["id"], acao="estorno"))
        self.assertEqual(len(pair.all_entries(self.db, 1)), 1)
