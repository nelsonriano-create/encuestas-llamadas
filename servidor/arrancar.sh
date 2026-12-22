#!/bin/bash
# Instalación en un paso desde la consola del servidor (como root):
#   curl -fsSL https://raw.githubusercontent.com/nelsonriano-create/encuestas-llamadas/main/servidor/arrancar.sh | SECRETO=xxxx bash
# Se puede repetir: actualiza el código y reinstala sin borrar grabaciones ni claves.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
command -v git >/dev/null || { apt-get update -q && apt-get install -y -q git; }
if [ -d /opt/encuestas-llamadas/.git ]; then git -C /opt/encuestas-llamadas pull -q
else git clone -q https://github.com/nelsonriano-create/encuestas-llamadas /opt/encuestas-llamadas; fi
cd /opt/encuestas-llamadas/servidor
[ -f config.env ] || cp config.pacifico.env config.env
bash instalar.sh 2>&1 | tee /root/instalacion.log
