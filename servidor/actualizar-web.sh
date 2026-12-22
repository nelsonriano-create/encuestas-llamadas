#!/bin/bash
# Actualización automática de la app web (la corre un temporizador systemd cada 5 min).
# Corre como el usuario sin privilegios "encuestas-web": solo puede tocar /opt/encuestas/web.
# Solo copia archivos estáticos (HTML/JS/CSS): no ejecuta nada del repositorio, no reinicia
# Asterisk ni nginx, así que no corta llamadas. Los cambios de Asterisk o del servidor
# se aplican a mano con arrancar.sh, fuera del horario de llamadas.
set -euo pipefail
REPO=/var/lib/encuestas-web/repo
DEST=/opt/encuestas/web
LOG() { echo "$(date '+%F %T') $*"; }
git -C "$REPO" fetch -q origin main
ANTES=$(git -C "$REPO" rev-parse HEAD)
DESPUES=$(git -C "$REPO" rev-parse origin/main)
[ "$ANTES" = "$DESPUES" ] && exit 0
git -C "$REPO" reset -q --hard origin/main
CAMBIOS=$(git -C "$REPO" diff --name-only "$ANTES" "$DESPUES")
if echo "$CAMBIOS" | grep -qv '^web/'; then
  LOG "AVISO: hay cambios fuera de web/ que requieren actualización manual (arrancar.sh):"
  echo "$CAMBIOS" | grep -v '^web/' | sed 's/^/    /'
fi
if echo "$CAMBIOS" | grep -q '^web/'; then
  rsync -a --delete --exclude config.js "$REPO/web/" "$DEST/"
  LOG "App web actualizada a ${DESPUES:0:7}"
fi
