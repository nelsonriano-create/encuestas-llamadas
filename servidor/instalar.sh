#!/bin/bash
# =====================================================================
# Instala todo en un servidor Ubuntu 24.04 limpio (como root):
#   Asterisk (WebRTC + troncal Liwa + grabación), nginx (app + HTTPS),
#   certificado Let's Encrypt, firewall y copia de seguridad opcional.
# Uso:  cd encuestas-llamadas/servidor && cp config.env.ejemplo config.env
#       nano config.env && sudo bash instalar.sh
# Se puede volver a correr para aplicar cambios (no borra grabaciones).
# =====================================================================
set -euo pipefail
cd "$(dirname "$0")"
RAIZ=$(cd .. && pwd)
[ -f config.env ] || { echo "Falta servidor/config.env (copie config.env.ejemplo)"; exit 1; }
set -a; source ./config.env; set +a
: "${DOMINIO:?}" "${SUPABASE_URL:?}" "${SUPABASE_ANON_KEY:?}"
# Sin datos de Liwa todavía: se instala igual (funcionan las pruebas de eco y grabación); luego se reinstala.
LIWA_HOST=${LIWA_HOST:-127.0.0.2}; LIWA_DID=${LIWA_DID:-6010000000}
LIWA_PUERTO=${LIWA_PUERTO:-5060}; CODEC=${CODEC:-alaw}; N_ENCUESTADORES=${N_ENCUESTADORES:-6}; PREFIJO=${PREFIJO:-}

echo "==> Paquetes"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q asterisk asterisk-core-sounds-en-gsm nginx certbot lame ufw rclone openssl curl git rsync

IP_PUBLICA=$(curl -4 -s https://api.ipify.org)
echo "    IP pública: $IP_PUBLICA"

echo "==> Secretos (se conservan entre reinstalaciones)"
mkdir -p /etc/encuestas && chmod 700 /etc/encuestas
# El secreto puede venir en la variable SECRETO (así queda igual al guardado en Supabase)
if [ ! -f /etc/encuestas/secreto ]; then
  if [ -n "${SECRETO:-}" ]; then echo "$SECRETO" > /etc/encuestas/secreto; else openssl rand -hex 24 > /etc/encuestas/secreto; fi
  chmod 600 /etc/encuestas/secreto
fi
SECRETO=$(cat /etc/encuestas/secreto)
CRED=/etc/encuestas/cuentas-sip.txt
touch "$CRED"; chmod 600 "$CRED"
# Clave SIP de cada cuenta = primeros 20 caracteres de sha256("secreto:encN")
for i in $(seq 1 "$N_ENCUESTADORES"); do
  grep -q "^enc$i " "$CRED" || echo "enc$i $(printf '%s' "$SECRETO:enc$i" | sha256sum | cut -c1-20)" >> "$CRED"
done

echo "==> Asterisk"
CLAVE_SED=$(printf '%s' "${LIWA_CLAVE:-}" | sed -e 's/[\\&|]/\\&/g')
reemplazar() {
  sed -e "s|__IP_PUBLICA__|$IP_PUBLICA|g" -e "s|__LIWA_HOST__|$LIWA_HOST|g" \
      -e "s|__LIWA_PUERTO__|$LIWA_PUERTO|g" -e "s|__LIWA_DID__|$LIWA_DID|g" \
      -e "s|__PREFIJO__|$PREFIJO|g" -e "s|__LIWA_USUARIO__|${LIWA_USUARIO:-}|g" \
      -e "s|__LIWA_CLAVE__|$CLAVE_SED|g" -e "s|__CODEC__|$CODEC|g" "$1"
}
[ -d /etc/asterisk.original ] || cp -a /etc/asterisk /etc/asterisk.original
for f in pjsip.conf extensions.conf http.conf rtp.conf logger.conf; do
  reemplazar "$RAIZ/asterisk/$f" > /etc/asterisk/$f
done
if [ -n "${LIWA_USUARIO:-}" ]; then   # autenticación por usuario/clave
  sed -i -e 's/^;outbound_auth=liwa-auth/outbound_auth=liwa-auth/' \
         -e '/^;\[liwa-auth\]/,/^;password=/ s/^;//' \
         -e '/^;\[liwa-reg\]/,/^;retry_interval=/ s/^;//' /etc/asterisk/pjsip.conf
fi
{
  echo "; generado por instalar.sh — una cuenta por encuestador"
  while read -r u c; do
    printf '\n[%s](webrtc-endpoint)\nauth=%s\naors=%s\ncallerid=%s <%s>\n[%s](webrtc-auth)\nusername=%s\npassword=%s\n[%s](webrtc-aor)\n' \
      "$u" "$u" "$u" "$u" "$u" "$u" "$u" "$c" "$u"
  done < "$CRED"
} > /etc/asterisk/pjsip_encuestadores.conf
cat > /etc/asterisk/modules.conf <<'MOD'
[modules]
autoload=yes
noload => chan_sip.so
noload => chan_iax2.so
noload => chan_skinny.so
noload => chan_mgcp.so
noload => chan_unistim.so
noload => cdr_radius.so
noload => cel_radius.so
MOD
chown -R asterisk:asterisk /etc/asterisk
install -m 755 "$RAIZ/servidor/post-grabacion.sh" /usr/local/bin/post-grabacion.sh
mkdir -p /var/grabaciones
chown asterisk:asterisk /var/grabaciones && chmod 755 /var/grabaciones
systemctl enable asterisk && systemctl restart asterisk

echo "==> App web"
mkdir -p /opt/encuestas
rm -rf /opt/encuestas/web && cp -a "$RAIZ/web" /opt/encuestas/web
cat > /opt/encuestas/web/config.js <<CFG
window.CONFIG = {
  SUPABASE_URL: "$SUPABASE_URL",
  SUPABASE_ANON_KEY: "$SUPABASE_ANON_KEY",
  SIP_DOMINIO: "$DOMINIO",
  SIP_WSS: "wss://$DOMINIO/ws",
  META_EFECTIVAS: 800
};
CFG

echo "==> Actualización automática de la app web (cada 5 min, sin root)"
id encuestas-web >/dev/null 2>&1 || useradd --system --home /var/lib/encuestas-web --shell /usr/sbin/nologin encuestas-web
mkdir -p /var/lib/encuestas-web
rm -rf /var/lib/encuestas-web/repo
git clone -q "$(git -C "$RAIZ" remote get-url origin)" /var/lib/encuestas-web/repo
git -C /var/lib/encuestas-web/repo checkout -q -B main "$(git -C "$RAIZ" rev-parse HEAD)"
git -C /var/lib/encuestas-web/repo branch -q -u origin/main main
chown -R encuestas-web:encuestas-web /var/lib/encuestas-web /opt/encuestas/web
chown root:root /opt/encuestas/web/config.js && chmod 644 /opt/encuestas/web/config.js
install -m 755 "$RAIZ/servidor/actualizar-web.sh" /usr/local/bin/encuestas-actualizar-web
cat > /etc/systemd/system/encuestas-actualizar-web.service <<'UNIT'
[Unit]
Description=Actualiza la app web de encuestas desde GitHub
After=network-online.target
[Service]
Type=oneshot
User=encuestas-web
ExecStart=/usr/local/bin/encuestas-actualizar-web
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/encuestas-web /opt/encuestas/web
PrivateTmp=yes
UNIT
cat > /etc/systemd/system/encuestas-actualizar-web.timer <<'UNIT'
[Unit]
Description=Revisa cada 5 minutos si hay versión nueva de la app web
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now encuestas-actualizar-web.timer

echo "==> Firewall"
ufw --force reset >/dev/null
ufw default deny incoming; ufw default allow outgoing
ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp
ufw allow 10000:10200/udp            # audio (RTP)
if [ -n "${LIWA_IP:-}" ]; then
  for ip in $LIWA_IP; do ufw allow from "$ip" to any port 5060 proto udp; done
else
  ufw allow 5060/udp
fi
ufw --force enable

echo "==> HTTPS"
if [ ! -f /etc/letsencrypt/live/$DOMINIO/fullchain.pem ]; then
  rm -f /etc/nginx/sites-enabled/default
  cat > /etc/nginx/sites-enabled/acme <<ACME
server { listen 80; server_name $DOMINIO; location /.well-known/acme-challenge/ { root /var/www/html; } }
ACME
  systemctl reload nginx || systemctl restart nginx
  if [ -n "${CORREO_CERT:-}" ]; then CORREO_ARG=(-m "$CORREO_CERT"); else CORREO_ARG=(--register-unsafely-without-email); fi
  certbot certonly --webroot -w /var/www/html -d "$DOMINIO" "${CORREO_ARG[@]}" --agree-tos -n
  rm -f /etc/nginx/sites-enabled/acme
fi
sed -e "s|__DOMINIO__|$DOMINIO|g" -e "s|__SECRETO__|$SECRETO|g" "$RAIZ/servidor/nginx-encuestas.conf" > /etc/nginx/sites-available/encuestas
ln -sf /etc/nginx/sites-available/encuestas /etc/nginx/sites-enabled/encuestas
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl reload nginx\n' > /etc/letsencrypt/renewal-hooks/deploy/nginx.sh
chmod +x /etc/letsencrypt/renewal-hooks/deploy/nginx.sh

echo "==> Verificación de grabaciones y copia a Google Drive (cada 30 min; Drive solo si existe el remoto rclone 'drive')"
install -m 755 "$RAIZ/servidor/manifiesto.sh" /usr/local/bin/encuestas-manifiesto
cat > /etc/cron.d/encuestas-respaldo <<CRON
*/30 * * * * root DRIVE_CARPETA=${DRIVE_CARPETA:-grabaciones-encuestas} /usr/local/bin/encuestas-manifiesto
CRON
/usr/local/bin/encuestas-manifiesto || true

echo
echo "====================================================================="
echo " LISTO. Pasos que faltan:"
echo " 1) Si es la primera instalación, guarde el secreto en Supabase (SQL Editor):"
echo "    insert into enc_config_privada values ('secure_link_secreto', '<contenido de /etc/encuestas/secreto>')"
echo "      on conflict (clave) do update set valor = excluded.valor;"
echo " 2) Claves SIP de los encuestadores (no se muestran aquí): cat /etc/encuestas/cuentas-sip.txt"
echo "    La app web se actualiza sola cada 5 min (log: journalctl -u encuestas-actualizar-web)."
echo " 3) Si Liwa autentica por IP, deles esta IP: $IP_PUBLICA"
echo " 4) Abra https://$DOMINIO"
echo "====================================================================="
