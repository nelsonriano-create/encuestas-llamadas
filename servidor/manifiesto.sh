#!/bin/bash
# Corre cada 30 min (cron, root):
#  1) Si existe el remoto rclone "drive", copia las grabaciones nuevas a Google Drive.
#  2) Escribe /var/grabaciones/manifiesto.json: cada mp3 con su tamaño y, si está en Drive, su ID.
#     La app (supervisor) lo lee al exportar para verificar que cada encuesta tenga su audio.
# No borra ni modifica ninguna grabación.
set -u
exec 9>/run/encuestas-manifiesto.lock; flock -n 9 || exit 0
DIR=/var/grabaciones
CARPETA=${DRIVE_CARPETA:-grabaciones-encuestas}
IDS=/tmp/drive-ids.json; echo '[]' > "$IDS"
if rclone listremotes 2>/dev/null | grep -q '^drive:'; then
  rclone copy "$DIR" "drive:$CARPETA" --include '*.mp3' --exclude 'manifiesto*' >> /var/log/encuestas-respaldo.log 2>&1
  rclone lsjson "drive:$CARPETA" --files-only --no-mimetype --no-modtime > "$IDS.tmp" 2>>/var/log/encuestas-respaldo.log && mv "$IDS.tmp" "$IDS"
fi
python3 - "$DIR" "$IDS" <<'PY'
import json, os, sys, datetime
d, ids = sys.argv[1], sys.argv[2]
try: drive = {f['Name']: f.get('ID') for f in json.load(open(ids))}
except Exception: drive = {}
arch = {}
for n in os.listdir(d):
    if n.endswith('.mp3'):
        arch[n] = {'b': os.path.getsize(os.path.join(d, n))}
        if drive.get(n): arch[n]['d'] = drive[n]
out = {'generado': datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds'), 'drive': bool(drive), 'archivos': arch}
tmp = os.path.join(d, '.manifiesto.tmp')
with open(tmp, 'w') as f: json.dump(out, f, separators=(',', ':'))
os.chmod(tmp, 0o644); os.replace(tmp, os.path.join(d, 'manifiesto.json'))
PY
