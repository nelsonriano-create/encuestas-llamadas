# Encuestas telefónicas con llamadas grabadas

App web para que 5 encuestadores llamen desde el navegador (con diadema), diligencien el cuestionario
y cada llamada quede **grabada y ligada al ID del caso** (ej. `ENC-0001_20261221-093015_ab12cd34.mp3`).

```
Navegador (Chrome + diadema)
   │  HTTPS (app)  +  WSS (voz por WebRTC)
   ▼
Servidor en la nube (~US$6/mes, Ubuntu 24.04)
   ├─ nginx: sirve la app, HTTPS y las grabaciones con enlaces firmados (1 h)
   └─ Asterisk: recibe la llamada del navegador, graba (MixMonitor → mp3) y sale por la troncal SIP de Liwa
                                                                   │
Supabase (gratis): usuarios, casos, respuestas, llamadas           ▼
                                                            Teléfono del usuario
```

## Qué hace

- **Encuestador**: entra con correo y clave, toma el siguiente caso (o abre uno de “Mis casos”), presiona
  **Llamar**, lee el consentimiento (primera pregunta, Ley 1581), diligencia el formulario y al colgar elige
  el resultado (efectiva, no contesta, ocupado, buzón, rellamar, incompleta, rechazo, número errado, fuera de muestra).
  Si se recarga la página no pierde lo escrito.
- **Reglas**: solo es “efectiva” si el formulario está completo y con consentimiento; “no contesta/ocupado/buzón”
  vuelven a la cola a las 2 h, “rellamar” a la hora que se indique; máximo 6 intentos por caso.
- **Supervisor**: tablero de avance (efectivas vs. meta 800, por encuestador, hoy y total, minutos y costo
  aproximado), lista de llamadas con **▶ Escuchar**, carga de casos desde Excel/CSV, reparto automático,
  gestión del equipo, carga del cuestionario (JSON o XLSForm de Kobo) y **exportación a Excel**
  (hoja de casos con respuestas, hoja de llamadas con nombre de grabación, diccionario de códigos).
- **Grabación**: empieza cuando contestan; se guarda en el servidor en mp3 (~180 KB/min, ~2 GB toda la
  campaña) y, si se configura, se copia cada noche a Google Drive.

## Instalación

### 1. Supabase (10 min)
1. Ya aplicado en el proyecto contabilidad-pacifico (17-dic-2026). Si se necesitara en otro proyecto: **SQL Editor** → ejecutar `supabase/schema.sql`.
2. **Authentication → Users → Add user** para cada encuestador y el supervisor (correo + clave, marque *Auto confirm user*).
3. Vuelva al SQL Editor y registre al primer supervisor (los demás se agregan desde la app, pestaña Equipo):
   `insert into enc_perfiles(id, correo, nombre, rol) select id, email, 'Supervisor', 'supervisor' from auth.users where email = 'supervisor@...';`

> El proyecto de Supabase es compartido con otra app: las tablas de encuestas llevan prefijo `enc_` y nadie
> entra a la app de encuestas si el supervisor no lo agrega al equipo.
4. Anote la **Project URL** y la clave **anon / publishable** (Project Settings → API).

### 2. Servidor (20 min)
1. Cree un servidor **Ubuntu 24.04**, 1 vCPU / 1 GB, región **Miami** (Vultr, DigitalOcean o similar).
2. En el DNS de su dominio cree un registro **A**: `encuestas.sudominio.com → IP del servidor`.
3. Entre por SSH como root y:
   ```bash
   git clone <este repositorio> encuestas-llamadas   # o copie la carpeta con scp
   cd encuestas-llamadas/servidor
   cp config.env.ejemplo config.env && nano config.env   # dominio, Supabase y datos de Liwa
   bash instalar.sh
   ```
4. Al final el instalador imprime: (a) una línea SQL con el secreto de grabaciones → ejecútela en Supabase;
   (b) las cuentas SIP `enc1…enc6` con sus claves; (c) la IP para darle a Liwa.

Para cambiar algo (p. ej. datos de Liwa) edite `config.env` y vuelva a correr `bash instalar.sh`.

### 3. Liwa
Pida: servidor SIP (IP o nombre) y puerto, si autentican por **IP** (deles la IP del servidor) o con
**usuario/clave**, el **formato de marcación** (¿57 + 10 dígitos? ¿solo 10?) y cómo debe ir el número
Bogotá en el *From*. Póngalos en `config.env` (`LIWA_HOST`, `LIWA_PUERTO`, `LIWA_IP`, `LIWA_DID`, `PREFIJO`,
`LIWA_USUARIO`, `LIWA_CLAVE`) y reinstale.

### 4. Puesta a punto en la app (`https://encuestas.sudominio.com`)
1. Entre como supervisor → **Equipo**: a cada encuestador asígnele una cuenta SIP (`enc1`…) y su clave.
2. **Instrumento**: suba el cuestionario (JSON como `ejemplos/instrumento-ejemplo.json`, o XLSForm .xlsx con hojas
   `survey` y `choices`). Revise la vista previa y actívelo.
3. **Casos**: suba el Excel con columnas `id`, `telefono` (+ opcionales `telefono2`, `nombre`, `asignado`, y las
   que quiera). Luego **Repartir** o deje que cada encuestador tome “siguiente caso”.
4. Cada encuestador: Chrome, diadema USB, permitir micrófono, abrir **Pruebas de audio → Prueba de eco**
   (debe oírse a sí mismo) y **Prueba de grabación** (queda un archivo `PRUEBA-enc1_….mp3`).

### 5. Copia a Google Drive (opcional, recomendado)
En el servidor: `rclone config` → nuevo remoto llamado **`drive`**, tipo Google Drive, y en “auto config” responda
**n** (le da un comando para autorizar desde su computador). Desde esa noche se copian las grabaciones a
`grabaciones-encuestas` en su Drive a las 11:30 p. m.

### 6. Al terminar la campaña
1. **Casos → Exportar todo a Excel**.
2. Descargue las grabaciones: `scp -r root@IP:/var/grabaciones ./grabaciones` (o desde Drive).
3. Borre el servidor en el panel del proveedor (deja de cobrar) y anule el saldo/número en Liwa si no sigue.

## Actualizaciones

- **App web (HTML/JS/CSS):** se actualiza sola. Cada 5 minutos el servidor revisa `main` en GitHub y copia la carpeta `web/`. Esto lo hace un usuario sin privilegios (`encuestas-web`), que no ejecuta nada del repositorio y no reinicia Asterisk ni nginx, así que no corta llamadas. Para ver la versión nueva, recargue la página entre llamadas. Registro: `journalctl -u encuestas-actualizar-web`.
- **Asterisk, nginx o instalador:** se actualizan a mano con el comando de `arrancar.sh`. Ese comando reinicia Asterisk, así que hágalo cuando nadie esté en llamada.

## Verificación de grabaciones y copia en Google Drive

Cada 30 minutos el servidor publica `manifiesto.json`, la lista de las grabaciones con su tamaño. Si está conectado a Drive, primero copia las grabaciones nuevas y anota el ID de cada archivo en Drive. Al exportar (Casos → Exportar), cada fila trae:

- `verificacion`: OK, FALTA, VACÍA, REVISAR DURACIÓN u OK (aún no está en Drive).
- `bytes_audio`, `duracion_audio_seg` y `enlace_drive` (hipervínculo).

La hoja **Verificación** resume cuántas efectivas tienen su audio y lista las que tienen problema. Nada se borra.

**Conectar Google Drive (una sola vez, desde un computador con Windows):**

Se hace por SSH desde PowerShell y no desde la consola web de Vultr, porque así se puede copiar y pegar, y Google devuelve la autorización directo al servidor por el túnel. No hay que copiar códigos ni claves de Google. El permiso es `drive.file`: rclone solo ve la carpeta que él mismo crea.

1. Abra PowerShell y escriba `ssh -L 53682:127.0.0.1:53682 root@45.77.94.145`. Responda `yes` y pegue la contraseña de root que muestra el panel de Vultr (clic derecho pega; no se ve mientras escribe).
2. Cuando nadie esté en llamada, actualice: `curl -fsSL https://raw.githubusercontent.com/nelsonriano-create/encuestas-llamadas/main/servidor/arrancar.sh | bash` (termina en LISTO).
3. Necesita un cliente OAuth propio (el compartido de rclone se retira en 2026 y responde `rate_limit_exceeded`). En console.cloud.google.com cree un proyecto, habilite **Google Drive API** y configure la pantalla de consentimiento: tipo Externo, permiso `https://www.googleapis.com/auth/drive.file`, página principal `https://encuestas.pacificco.com.co`, política de privacidad `https://encuestas.pacificco.com.co/privacidad.html`, dominio autorizado `pacificco.com.co`. Después **publíquela** (en modo de prueba la autorización vence a los 7 días) y cree un cliente de tipo **App de escritorio**.
   Luego, en el servidor, ejecute esta línea. Le pide el ID y el secreto, y no deja el secreto en el historial:
   `rclone config delete drive 2>/dev/null; read -p "Client ID: " CID; read -s -p "Client secret: " CS; echo; rclone config create drive drive client_id "$CID" client_secret "$CS" scope=drive.file; unset CID CS`
   Aparece un enlace `http://127.0.0.1:53682/auth?state=…`.
4. Copie ese enlace (selecciónelo y clic derecho) y ábralo en el navegador del mismo computador. Entre con la cuenta de Google y pulse Permitir. El navegador dice *Success*, y PowerShell termina mostrando la configuración de `[drive]`.
5. Ejecute `/usr/local/bin/encuestas-manifiesto && rclone lsf drive:grabaciones-encuestas`. Debe listar los .mp3. En Drive aparece la carpeta privada **grabaciones-encuestas**.
6. Escriba `exit`.

## Archivos

| Ruta | Qué es |
|---|---|
| `web/` | App (HTML + JS sin compilación). `config.js` lo escribe el instalador. |
| `supabase/schema.sql` | Tablas `enc_*`, seguridad por filas y funciones. |
| `asterisk/` | Plantillas de Asterisk: WebRTC, troncal Liwa, plan de marcación con grabación. |
| `servidor/instalar.sh` | Instalación completa en Ubuntu 24.04. |
| `ejemplos/` | Cuestionario y base de casos de ejemplo. |

## Seguridad y datos personales
- Cada encuestador solo ve sus casos; solo el supervisor ve todo y escucha grabaciones.
- Las grabaciones no son públicas: el enlace lo genera la base de datos solo para supervisores y vence en 1 hora.
- El puerto SIP del servidor solo acepta a Liwa (si se llena `LIWA_IP`); el resto llega por HTTPS.
- El consentimiento es la primera pregunta. Si la persona no acepta, el formulario se cierra y el caso queda como
  “rechazo” (la grabación de ese momento sirve como soporte de que se informó).

## Probado
En Ubuntu 24.04 con Asterisk 20.6 (paquete oficial): registro WebRTC desde Chrome, prueba de eco, llamada saliente
por la troncal (INVITE `sip:57300…` con caller ID del DID y P-Asserted-Identity), grabación en mp3 con el nombre
del caso y descarga por enlace firmado de nginx.
