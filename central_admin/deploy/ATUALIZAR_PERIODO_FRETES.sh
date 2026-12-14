#!/usr/bin/env bash
# Atualização pontual: não substituir as alterações locais da gestão mobile.
set -Eeuo pipefail
BASE=/opt/apps/central-novo-horizonte
APP="$BASE/central_admin"
COMPOSE="$APP/deploy/compose.yml"
REV=2183b7598822e553812e8ee27c9bef129a94778e
[[ -f "$APP/static/operations.js" && -f "$APP/operations_gateway.py" && -f "$COMPOSE" ]] || { echo "Central não encontrada."; exit 1; }
TMP="$(mktemp -d)"
BACKUP="/opt/apps/backups/central-periodo-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -p "$BACKUP"
cp -p "$APP/static/operations.js" "$APP/operations_gateway.py" "$BACKUP/"
changed=0
finish(){
  result=$?
  trap - EXIT
  if [[ "$result" != 0 && "$changed" == 1 ]]; then
    echo "Falha: restaurando apenas os dois arquivos alterados."
    cp -p "$BACKUP/operations.js" "$APP/static/operations.js"
    cp -p "$BACKUP/operations_gateway.py" "$APP/operations_gateway.py"
    docker compose -f "$COMPOSE" up -d --build --no-deps painel || true
  fi
  rm -rf "$TMP"
  exit "$result"
}
trap finish EXIT
curl -fsSL --retry 2 "https://raw.githubusercontent.com/layon-lima/meus-controles/$REV/central_admin/static/operations.js" -o "$TMP/source.js"
python3 - "$TMP" "$APP" <<'PY'
import re,sys
from pathlib import Path
tmp,app=map(Path,sys.argv[1:])
start="/* NH_FREIGHT_PERIOD_AUTO_BEGIN */"
end="/* NH_FREIGHT_PERIOD_AUTO_END */"
src=(tmp/"source.js").read_text()
assert src.count(start)==src.count(end)==1,"Bloco da função inválido"
block=src[src.index(start):src.index(end)+len(end)]
live=(app/"static/operations.js").read_text()
assert live.count(start)==live.count(end)<=1,"Bloco local duplicado ou incompleto"
if start in live:
    live=live[:live.index(start)]+live[live.index(end)+len(end):]
(tmp/"operations.js").write_text(live.rstrip()+"\n\n"+block+"\n")
gateway=(app/"operations_gateway.py").read_text()
gateway,n=re.subn(r"(/central/operations\.js\?v=)[A-Za-z0-9_-]+",r"\g<1>20261214autoperiod1",gateway)
assert n==1,"Referência do JavaScript não localizada de forma única"
compile(gateway,"operations_gateway.py","exec")
(tmp/"operations_gateway.py").write_text(gateway)
print("OK: atualização isolada; restante do código local preservado.")
PY
if command -v node >/dev/null 2>&1; then node --check "$TMP/operations.js"; fi
changed=1
cat "$TMP/operations.js" > "$APP/static/operations.js"
cat "$TMP/operations_gateway.py" > "$APP/operations_gateway.py"
docker compose -f "$COMPOSE" up -d --build --no-deps painel
ok=0
for i in $(seq 1 30); do
  if curl -fsS --max-time 4 http://127.0.0.1:18771/health >/dev/null 2>&1 &&
     curl -fsS --max-time 4 http://127.0.0.1:18771/operations.js -o "$TMP/served.js" &&
     cmp -s "$APP/static/operations.js" "$TMP/served.js"; then ok=1; break; fi
  sleep 2
done
[[ "$ok" == 1 ]] || { echo "Não foi possível confirmar a publicação."; exit 1; }
changed=0
echo "OK: PERÍODO AUTOMÁTICO PUBLICADO."
echo "Backup: $BACKUP"
echo "Atualize a página com Ctrl+F5."
