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
# Valores pasados en la línea de comando (no quedan en el repositorio)
for v in LIWA_HOST LIWA_IP LIWA_PUERTO LIWA_DID LIWA_CLAVE LIWA_USUARIO PREFIJO CODEC DOMINIO; do
  if [ -n "${!v:-}" ]; then
    grep -v "^$v=" config.env > config.env.tmp || true
    printf "%s='%s'\n" "$v" "${!v}" >> config.env.tmp && mv config.env.tmp config.env
  fi
done
chmod 600 config.env
bash instalar.sh 2>&1 | tee /root/instalacion.log
