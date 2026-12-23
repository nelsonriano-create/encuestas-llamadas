// =====================================================================
// App de encuestas telefónicas con grabación (Supabase + JsSIP/Asterisk)
// =====================================================================
import * as F from './formulario.js';
import { MAPA } from './mapa-cornare.js';

const C = window.CONFIG || {};
const sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_ANON_KEY);
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ETQ = {
  pendiente: 'Pendiente', en_curso: 'En curso', efectiva: 'Efectiva', no_contesta: 'No contesta', ocupado: 'Ocupado',
  buzon: 'Buzón', rellamar: 'Rellamar', incompleta: 'Incompleta', rechazo: 'Rechazo', numero_errado: 'Número errado', fuera_de_servicio: 'Fuera de servicio',
  fuera_de_muestra: 'Fuera de muestra'
};
// Casos de prueba (PRUEBA-…): no cuentan en avance, metas, verificación ni entrega; van aparte.
const esPrueba = id => String(id || '').startsWith('PRUEBA-');
const fmtFecha = t => t ? new Date(t).toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short' }) : '';
const fmtDur = s => s == null ? '' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

const S = {
  perfil: null, instrumento: null, ua: null,
  caso: null, resp: {}, llamada: null, sesion: null, sesionPrueba: null, cronometro: null,
  llamadaAbierta: false   // hay un intento registrado pendiente de cierre
};

// ====================================================================
// Sesión
// ====================================================================
async function iniciar() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return mostrarLogin();
  const { data: perfil, error } = await sb.from('enc_perfiles').select('*').eq('id', session.user.id).single();
  if (error || !perfil || !perfil.activo) {
    alert('Su usuario no tiene perfil activo. Pida al supervisor que lo active.');
    await sb.auth.signOut(); return mostrarLogin();
  }
  S.perfil = perfil;
  if (session.user.user_metadata?.debe_cambiar_clave) {
    // Primer ingreso (o contraseña restablecida): debe crear su propia contraseña antes de usar la app.
    $('vista-login').hidden = true;
    S.claveObligatoria = true;
    $('clave-nueva').value = ''; $('clave-repetir').value = '';
    $('clave-msg').textContent = 'Bienvenido. Antes de empezar, cree su propia contraseña (mínimo 8 caracteres).';
    $('clave-cancelar').hidden = true;
    $('dlg-clave').showModal();
    return;
  }
  $('vista-login').hidden = true; $('app').hidden = false;
  $('usuario-nombre').textContent = perfil.nombre || perfil.correo;
  document.querySelectorAll('.sup').forEach(b => b.hidden = perfil.rol !== 'supervisor');
  await cargarInstrumento();
  cargarMisAsignaciones();
  cargarTablero();
  conectarSIP();
  restaurarBorrador();
}
function mostrarLogin() { $('app').hidden = true; $('vista-login').hidden = false; }

// "Recordar usuario" guarda solo el correo en este navegador, nunca la contraseña.
if (localStorage.getItem('usuario_recordado')) { $('login-correo').value = localStorage.getItem('usuario_recordado'); $('login-recordar').checked = true; }
$('login-ver').onclick = () => {
  const i = $('login-clave'), ver = i.type === 'password';
  i.type = ver ? 'text' : 'password';
  $('login-ver').setAttribute('aria-label', ver ? 'Ocultar contraseña' : 'Mostrar contraseña');
};
$('form-login').onsubmit = async ev => {
  ev.preventDefault(); $('login-error').textContent = '';
  const correo = $('login-correo').value.trim();
  if (!correo || !$('login-clave').value) { $('login-error').textContent = 'Escriba su correo y su contraseña.'; return; }
  $('form-login').querySelector('.login-boton').disabled = true;
  const { error } = await sb.auth.signInWithPassword({ email: correo, password: $('login-clave').value });
  $('form-login').querySelector('.login-boton').disabled = false;
  if (error) { $('login-error').textContent = /banned/i.test(error.message) ? 'Su usuario está desactivado. Hable con el supervisor.' : 'Correo o contraseña incorrectos.'; return; }
  if ($('login-recordar').checked) localStorage.setItem('usuario_recordado', correo); else localStorage.removeItem('usuario_recordado');
  $('login-clave').value = ''; $('login-clave').type = 'password';
  iniciar();
};
// Cambiar contraseña (usuario con sesión iniciada)
$('btn-clave').onclick = () => {
  $('clave-nueva').value = ''; $('clave-repetir').value = ''; $('clave-msg').textContent = '';
  $('dlg-clave').showModal();
};
$('clave-cancelar').onclick = () => $('dlg-clave').close();
$('form-clave').onsubmit = async ev => {
  ev.preventDefault();
  const a = $('clave-nueva').value, b = $('clave-repetir').value;
  if (a.length < 8) { $('clave-msg').textContent = 'Use al menos 8 caracteres.'; return; }
  if (a !== b) { $('clave-msg').textContent = 'Las dos contraseñas no coinciden.'; return; }
  $('clave-guardar').disabled = true;
  const { error } = await sb.auth.updateUser(S.claveObligatoria ? { password: a, data: { debe_cambiar_clave: false } } : { password: a });
  $('clave-guardar').disabled = false;
  if (error) {
    $('clave-msg').textContent = /reauth|recent/i.test(error.message)
      ? 'Por seguridad, cierre sesión, vuelva a entrar y cámbiela enseguida.'
      : /same|different/i.test(error.message) ? 'La nueva contraseña debe ser distinta a la actual.'
      : /weak|short|characters/i.test(error.message) ? 'La contraseña es muy débil: use letras, números y al menos 8 caracteres.'
      : 'No se pudo cambiar: ' + error.message;
    return;
  }
  $('dlg-clave').close();
  if (S.claveObligatoria) {
    S.claveObligatoria = false; $('clave-cancelar').hidden = false;
    await sb.auth.refreshSession();
    alert('Listo. Use esta contraseña cada vez que entre.');
    return iniciar();
  }
  alert('Contraseña cambiada. Úsela la próxima vez que entre.');
};
$('btn-salir').onclick = async () => {
  if (S.llamadaAbierta && !confirm('Tiene un intento sin cerrar. ¿Salir de todas formas?')) return;
  try { S.ua && S.ua.stop(); } catch { }
  await sb.auth.signOut(); location.reload();
};
window.addEventListener('beforeunload', e => { if (S.sesion || S.llamadaAbierta) { e.preventDefault(); e.returnValue = ''; } });

// ====================================================================
// Pestañas
// ====================================================================
document.querySelectorAll('#pestanas button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#pestanas button').forEach(x => x.classList.toggle('activa', x === b));
  document.querySelectorAll('.vista').forEach(v => v.hidden = v.id !== 'vista-' + b.dataset.vista);
  const carga = { tablero: cargarTablero, 'mis-casos': cargarMisCasos, asignacion: cargarAsignacion, avance: cargarAvance, llamadas: cargarLlamadas, equipo: cargarEquipo, liquidacion: cargarLiquidacion, instrumento: mostrarInstrumento }[b.dataset.vista];
  carga && carga();
});

// ====================================================================
// Teléfono (JsSIP → Asterisk por WebSocket seguro)
// ====================================================================
function estadoSIP(clase, texto) { const e = $('estado-sip'); e.className = 'sip ' + clase; e.textContent = '● ' + texto; }

function conectarSIP() {
  const p = S.perfil;
  if (!p.sip_usuario || !p.sip_clave) { estadoSIP('desconectado', 'Sin cuenta SIP'); return; }
  if (!C.SIP_WSS) { estadoSIP('desconectado', 'Falta SIP_WSS en config.js'); return; }
  JsSIP.debug.disable('JsSIP:*');
  const ua = new JsSIP.UA({
    sockets: [new JsSIP.WebSocketInterface(C.SIP_WSS)],
    uri: `sip:${p.sip_usuario}@${C.SIP_DOMINIO}`,
    password: p.sip_clave, display_name: p.sip_usuario,
    register: true, session_timers: false, connection_recovery_min_interval: 2, connection_recovery_max_interval: 15
  });
  ua.on('connecting', () => estadoSIP('conectando', 'Conectando…'));
  ua.on('registered', () => estadoSIP('conectado', 'Teléfono listo'));
  ua.on('unregistered', () => estadoSIP('desconectado', 'Teléfono desconectado'));
  ua.on('registrationFailed', e => estadoSIP('desconectado', 'Error de registro: ' + (e.cause || '')));
  ua.on('disconnected', () => estadoSIP('desconectado', 'Sin conexión al servidor'));
  ua.on('newRTCSession', e => { if (e.originator === 'remote') e.session.terminate({ status_code: 486 }); });
  ua.start();
  S.ua = ua;
}

function opcionesLlamada(cabeceras, eventos) {
  return {
    eventHandlers: eventos,
    extraHeaders: cabeceras,
    mediaConstraints: { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false },
    pcConfig: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }], rtcpMuxPolicy: 'require' },
    rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false }
  };
}
// JsSIP crea la conexión dentro de ua.call(), antes de que podamos escuchar 'peerconnection':
// por eso se engancha la conexión ya creada (y, por si acaso, también el evento).
function engancharAudio(sesion) {
  const audio = $('audio-remoto');
  const poner = stream => {
    if (!stream || audio.srcObject === stream) return;
    const actual = audio.srcObject && audio.srcObject.getAudioTracks().map(t => t.id).join();
    if (actual && actual === stream.getAudioTracks().map(t => t.id).join()) return;
    audio.srcObject = stream;
    audio.play().catch(() => { });
  };
  const conectar = pc => {
    if (!pc || pc.__audioEnganchado) return;
    pc.__audioEnganchado = true;
    pc.addEventListener('track', ev => poner(ev.streams[0] || new MediaStream([ev.track])));
    const pistas = pc.getReceivers().map(r => r.track).filter(t => t && t.kind === 'audio');
    if (pistas.length) poner(new MediaStream(pistas));
  };
  conectar(sesion.connection);
  sesion.on('peerconnection', e => conectar(e.peerconnection));
  sesion.on('confirmed', () => conectar(sesion.connection));
  // No esperar a que termine toda la recolección ICE (acelera el marcado)
  sesion.on('icecandidate', e => { if (e.candidate && e.candidate.type === 'srflx') setTimeout(e.ready, 0); });
}
const ahoraBogota = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}${p.month}${p.day}-${p.hour}${p.minute}${p.second}`;
};

// Número colombiano a 10 dígitos (3xx celular / 60x fijo)
function normalizarTelefono(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('57')) d = d.slice(2);
  if (d.length === 7) d = '601' + d;            // fijo antiguo de Bogotá
  return /^[36]\d{9}$/.test(d) ? d : null;
}

// ====================================================================
// Caso actual
// ====================================================================
async function cargarInstrumento() {
  const { data } = await sb.from('enc_instrumento').select('*').eq('activo', true).maybeSingle();
  S.instrumento = data ? F.normalizarInstrumento(rellenarNombre({ ...data.definicion, version: data.version })) : null;
}

$('btn-siguiente').onclick = async () => {
  const { data, error } = await sb.rpc('enc_siguiente_caso');
  if (error) return alert(error.message);
  if (!data || !data.id) return alert('No hay más casos disponibles por ahora.');
  abrirCaso(data);
};

async function abrirCaso(caso, respuestasPrevias) {
  if (S.caso && S.caso.id !== caso.id && S.llamadaAbierta) { alert('Primero cierre el intento del caso ' + S.caso.id); return; }
  // Caso nuevo y sin llamada abierta: trae siempre el cuestionario vigente (y el saludo según la hora).
  if (!S.instrumento || (!S.llamadaAbierta && S.caso?.id !== caso.id)) await cargarInstrumento();
  if (!S.llamadaAbierta) revisarVersionApp();
  S.caso = caso;
  if (respuestasPrevias) S.resp = respuestasPrevias;
  else {
    const { data: r } = await sb.from('enc_respuestas').select('respuestas').eq('caso_id', caso.id).maybeSingle();
    const borrador = JSON.parse(localStorage.getItem('borrador_' + caso.id) || 'null');
    S.resp = (borrador && borrador.resp) || (r && r.respuestas) || {};
  }
  $('sin-caso').hidden = true; $('con-caso').hidden = false;
  $('caso-id').textContent = caso.id;
  $('caso-nombre').innerHTML = `${esc(caso.nombre || '')}<div class="caso-mun">📍 ${esc(caso.municipio || 'Sin reporte')}${caso.municipio === 'Sin reporte' ? ' · confirme el municipio con la P2' : ''}</div>`;
  const datos = Object.entries(caso.datos || {}).filter(([, v]) => v !== '' && v != null);
  $('caso-datos').innerHTML = datos.map(([k, v]) => `<div><b>${esc(k)}:</b> ${esc(v)}</div>`).join('');
  const tels = [caso.telefono, caso.telefono2].filter(Boolean);
  $('caso-telefono').innerHTML = tels.map(t => `<option value="${esc(t)}">${esc(t)}${normalizarTelefono(t) ? '' : ' (formato inválido)'}</option>`).join('');
  $('btn-llamar').disabled = false;
  $('llamada-estado').textContent = `Intentos previos: ${caso.intentos}`;
  $('panel-cierre').hidden = !S.llamadaAbierta;
  dibujarFormulario();
  cargarHistorial();
  guardarBorrador();
  document.querySelector('#pestanas [data-vista="llamar"]').click();
}

// Avisa (sin recargar sola) si se publicó una versión nueva de la app desde que se abrió la página.
let VERSION_APP;
async function firmaApp() {
  try {
    const r = await fetch('app.js', { method: 'HEAD', cache: 'no-store' });
    return r.headers.get('etag') || r.headers.get('last-modified');
  } catch { return null; }
}
firmaApp().then(v => { VERSION_APP = v; });
async function revisarVersionApp() {
  const v = await firmaApp();
  if (!v || !VERSION_APP || v === VERSION_APP || document.getElementById('aviso-version')) return;
  const d = document.createElement('div');
  d.id = 'aviso-version';
  d.innerHTML = 'Hay una versión nueva de la app. <button>Recargar ahora</button>';
  d.querySelector('button').onclick = () => {
    if (S.llamadaAbierta || S.sesion) return alert('Termine y cierre el intento antes de recargar.');
    location.reload();
  };
  document.body.prepend(d);
}

async function cargarHistorial() {
  const { data } = await sb.from('enc_llamadas').select('inicio,resultado,duracion_seg,notas').eq('caso_id', S.caso.id).order('inicio');
  $('caso-historial').innerHTML = (data || []).map(l =>
    `<li>${fmtFecha(l.inicio)} — ${esc(ETQ[l.resultado] || l.resultado || 'sin cerrar')} ${l.duracion_seg ? '(' + fmtDur(l.duracion_seg) + ')' : ''} ${l.notas ? '· ' + esc(l.notas) : ''}</li>`).join('') || '<li>Ninguno</li>';
}

// En los textos del instrumento, {ENCUESTADOR} se reemplaza por el nombre de quien entró y {SALUDO} por Buenos días/tardes/noches (hora de Bogotá).
function rellenarNombre(def) {
  const nombre = (S.perfil && (S.perfil.nombre || S.perfil.correo)) || '________';
  const h = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Bogota', hour: 'numeric', hourCycle: 'h23' }));
  const saludo = h < 12 ? 'Buenos días' : h < 18 ? 'Buenas tardes' : 'Buenas noches';
  const r = t => typeof t === 'string' ? t.replace(/\{ENCUESTADOR\}/g, nombre).replace(/\{SALUDO\}/g, saludo) : t;
  return { ...def, consentimiento: def.consentimiento && { ...def.consentimiento, texto: r(def.consentimiento.texto) },
    preguntas: (def.preguntas || []).map(p => ({ ...p, texto: r(p.texto), ayuda: r(p.ayuda) })) };
}
function dibujarFormulario() {
  const cont = $('formulario');
  if (!S.instrumento) { cont.innerHTML = '<p class="error">No hay un instrumento activo. El supervisor debe cargarlo en la pestaña Instrumento.</p>'; return; }
  $('form-titulo').textContent = S.instrumento.titulo || 'Formulario';
  F.dibujar(cont, S.instrumento, S.resp, (resp, id) => {
    guardarBorrador(); progresoFormulario();
    if (id === 'consentimiento' && resp.consentimiento === 'no' && !$('cierre-resultado').value) $('cierre-resultado').value = 'rechazo';
  });
  progresoFormulario();
}
function progresoFormulario() {
  if (!S.instrumento) return;
  const vis = F.visibles(S.instrumento, S.resp).filter(p => !['nota', 'seccion'].includes(p.tipo));
  const faltan = F.validar(S.instrumento, S.resp);
  const completa = S.resp.consentimiento === 'si' && faltan.length === 0;
  $('form-progreso').textContent = S.resp.consentimiento === 'si'
    ? `${vis.length - faltan.length}/${vis.length} respondidas${completa ? ' ✔' : ''}` : '';
}

// Borrador local: si se recarga la página no se pierde nada
function guardarBorrador() {
  if (!S.caso) return;
  localStorage.setItem('borrador_' + S.caso.id, JSON.stringify({ resp: S.resp, llamada: S.llamada, abierta: S.llamadaAbierta, caso: S.caso }));
  localStorage.setItem('caso_actual', S.caso.id);
}
function restaurarBorrador() {
  const id = localStorage.getItem('caso_actual'); if (!id) return;
  const b = JSON.parse(localStorage.getItem('borrador_' + id) || 'null'); if (!b || !b.caso) return;
  S.llamada = b.llamada; S.llamadaAbierta = !!b.abierta;
  abrirCaso(b.caso, b.resp || {});
}
function borrarBorrador() {
  if (S.caso) localStorage.removeItem('borrador_' + S.caso.id);
  localStorage.removeItem('caso_actual');
}

// ====================================================================
// Llamar / colgar
// ====================================================================
$('btn-llamar').onclick = async () => {
  if (!S.caso) return;
  if (!S.ua || !S.ua.isRegistered()) return alert('El teléfono no está conectado (indicador arriba a la derecha).');
  if (S.llamadaAbierta) return alert('Cierre primero el intento anterior (panel “Cerrar intento”).');
  const numero = normalizarTelefono($('caso-telefono').value);
  if (!numero) return alert('El teléfono no tiene un formato válido (10 dígitos, celular 3xx o fijo 60x).');
  const id = crypto.randomUUID();
  const base = `${S.caso.id.replace(/[^A-Za-z0-9-]/g, '')}_${ahoraBogota()}_${id.slice(0, 8)}`;
  const { error } = await sb.rpc('enc_abrir_llamada', { p_id: id, p_caso: S.caso.id, p_telefono: numero, p_archivo: base + '.mp3' });
  if (error) return alert('No se pudo registrar la llamada: ' + error.message);
  S.llamada = { id, archivo: base + '.mp3', contestada: false };
  S.llamadaAbierta = true; guardarBorrador();
  $('panel-cierre').hidden = false; $('cierre-resultado').value = ''; $('cierre-notas').value = ''; $('cierre-comentario').value = ''; $('cierre-error').textContent = '';
  setBotones(true);
  $('llamada-estado').textContent = 'Marcando ' + numero + '…';
  const s = S.ua.call(`sip:${numero}@${C.SIP_DOMINIO}`, opcionesLlamada(
    [`X-Caso: ${S.caso.id}`, `X-Archivo: ${base}`],
    {
      progress: () => { $('llamada-estado').textContent = 'Timbrando…'; },
      confirmed: () => {
        S.llamada.contestada = true; guardarBorrador();
        $('llamada-estado').textContent = 'En llamada (grabando)'; $('llamada-estado').classList.add('en-llamada');
        iniciarCronometro();
        S.eventos = enviarEvento({ p_id: id, p_evento: 'contestada' });
      },
      ended: e => finLlamada(id, e.cause),
      failed: e => finLlamada(id, e.cause)
    }));
  engancharAudio(s);
  S.sesion = s;
};
$('btn-colgar').onclick = () => { try { S.sesion && S.sesion.terminate(); } catch { } };
$('btn-silencio').onclick = () => {
  if (!S.sesion) return;
  if (S.sesion.isMuted().audio) { S.sesion.unmute({ audio: true }); $('btn-silencio').textContent = 'Silenciar'; }
  else { S.sesion.mute({ audio: true }); $('btn-silencio').textContent = 'Activar micrófono'; }
};
function setBotones(enLlamada) {
  $('btn-llamar').disabled = enLlamada; $('btn-colgar').disabled = !enLlamada; $('btn-silencio').disabled = !enLlamada;
  $('btn-siguiente').disabled = enLlamada; $('btn-silencio').textContent = 'Silenciar';
}
function finLlamada(id, causa) {
  S.sesion = null; setBotones(false); pararCronometro();
  $('llamada-estado').classList.remove('en-llamada');
  const sugerido = { Busy: 'ocupado', 'No Answer': 'no_contesta', Unavailable: 'buzon', 'Not Found': 'fuera_de_servicio', Rejected: 'no_contesta', 'Address Incomplete': 'fuera_de_servicio' }[causa];
  $('llamada-estado').textContent = 'Llamada terminada' + (causa && causa !== 'Terminated' && causa !== 'Canceled' ? ` (${causa})` : '') + '. Cierre el intento.';
  if (!$('cierre-resultado').value && sugerido && !S.llamada?.contestada) $('cierre-resultado').value = sugerido;
  $('cierre-resultado').dispatchEvent(new Event('change'));
  S.eventos = Promise.resolve(S.eventos).then(() => enviarEvento({ p_id: id, p_evento: 'fin', p_causa: causa || null }));
}
// Las llamadas rpc de supabase-js no se envían hasta que se esperan (await/then).
async function enviarEvento(args) {
  for (let i = 0; i < 3; i++) {
    const { error } = await sb.rpc('enc_evento_llamada', args);
    if (!error) return;
    console.warn('evento llamada', args.p_evento, error.message);
    await new Promise(r => setTimeout(r, 1000 * (i + 1)));
  }
}
function iniciarCronometro() {
  const t0 = Date.now();
  S.cronometro = setInterval(() => { $('llamada-tiempo').textContent = fmtDur(Math.floor((Date.now() - t0) / 1000)).padStart(5, '0'); }, 1000);
}
function pararCronometro() { clearInterval(S.cronometro); }

// ====================================================================
// Cierre del intento
// ====================================================================
$('cierre-resultado').onchange = () => {
  const r = $('cierre-resultado').value;
  const muestra = ['rellamar', 'no_contesta', 'ocupado', 'buzon'].includes(r);
  $('cierre-rellamar-l').hidden = !muestra;
  if (muestra && !$('cierre-rellamar').value) {
    const d = new Date(Date.now() + (r === 'rellamar' ? 24 : 2) * 3600e3 - new Date().getTimezoneOffset() * 60e3);
    $('cierre-rellamar').value = d.toISOString().slice(0, 16);
  }
};
$('btn-cerrar').onclick = async () => {
  if (S.sesion) return alert('Primero cuelgue la llamada.');
  if (!S.llamada) return;
  const resultado = $('cierre-resultado').value;
  $('cierre-error').textContent = '';
  if (!resultado) { $('cierre-error').textContent = 'Elija el resultado.'; return; }
  const faltan = S.instrumento ? F.validar(S.instrumento, S.resp) : [];
  const completa = S.resp.consentimiento === 'si' && faltan.length === 0;
  if (resultado === 'efectiva' && !completa) {
    F.marcarFaltantes($('formulario'), faltan);
    $('cierre-error').textContent = S.resp.consentimiento !== 'si' ? 'Sin consentimiento no puede ser efectiva.' : (faltan.length === 1 ? "Falta 1 pregunta" : `Faltan ${faltan.length} preguntas`) + " por responder.";
    return;
  }
  if (completa && resultado !== 'efectiva' && !confirm('El formulario está completo pero el resultado no es “Efectiva”. ¿Continuar?')) return;
  const rell = $('cierre-rellamar').value;
  await S.eventos;
  const resp = S.instrumento ? F.limpiar(S.instrumento, S.resp) : S.resp;
  const { error } = await sb.rpc('enc_cerrar_llamada', {
    p_id: S.llamada.id, p_resultado: resultado, p_notas: $('cierre-notas').value || null,
    p_rellamar_en: !$('cierre-rellamar-l').hidden && rell ? new Date(rell).toISOString() : null,
    p_respuestas: Object.keys(resp).length ? resp : null, p_completada: completa,
    p_consentimiento: S.resp.consentimiento ? S.resp.consentimiento === 'si' : null,
    p_version: S.instrumento ? S.instrumento.version : null
  });
  if (error) { $('cierre-error').textContent = error.message; return; }
  const comentario = $('cierre-comentario').value.trim();
  if (comentario) {
    const c = await sb.rpc('enc_guardar_comentario', { p_id: S.llamada.id, p_texto: comentario });
    if (c.error) alert('El intento quedó cerrado, pero no se guardó el comentario: ' + c.error.message);
  }
  $('cierre-comentario').value = '';
  S.llamadaAbierta = false; S.llamada = null;
  // Si el caso puede volver a llamarse, se conservan las respuestas parciales en el servidor
  borrarBorrador();
  S.caso = null; S.resp = {};
  $('panel-cierre').hidden = true; $('cierre-rellamar').value = ''; $('cierre-rellamar-l').hidden = true;
  $('con-caso').hidden = true; $('sin-caso').hidden = false; $('llamada-tiempo').textContent = '00:00';
  $('formulario').innerHTML = '<p class="vacio">Caso cerrado. Tome el siguiente.</p>'; $('form-progreso').textContent = '';
  cargarMisAsignaciones();
};

// ====================================================================
// Pruebas de audio (extensiones 600 eco y 601 eco grabado)
// ====================================================================
function prueba(ext) {
  if (!S.ua || !S.ua.isRegistered()) return alert('El teléfono no está conectado.');
  if (S.sesion || S.sesionPrueba) return;
  const base = `PRUEBA-${S.perfil.sip_usuario}_${ahoraBogota()}`;
  $('prueba-estado').textContent = 'Conectando…';
  const s = S.ua.call(`sip:${ext}@${C.SIP_DOMINIO}`, opcionesLlamada([`X-Archivo: ${base}`], {
    confirmed: () => { $('prueba-estado').textContent = ext === '601' ? `Hable: se está grabando como ${base}.mp3` : 'Hable: debe oír su voz.'; },
    ended: () => { S.sesionPrueba = null; $('prueba-estado').textContent = 'Prueba terminada.'; },
    failed: e => { S.sesionPrueba = null; $('prueba-estado').textContent = 'Falló: ' + e.cause; }
  }));
  engancharAudio(s); S.sesionPrueba = s;
}
$('btn-prueba-eco').onclick = () => prueba('600');
$('btn-prueba-grab').onclick = () => prueba('601');
$('btn-prueba-colgar').onclick = () => { try { S.sesionPrueba && S.sesionPrueba.terminate(); } catch { } };

// ====================================================================
// Mis casos
// ====================================================================
async function cargarMisCasos() {
  await cargarMisAsignaciones();
  let q = sb.from('enc_casos').select('*').eq('asignado_a', S.perfil.id).order('prioridad').order('id').limit(5000);
  if ($('mis-municipio').value) q = q.eq('municipio', $('mis-municipio').value);
  const f = $('mis-filtro').value;
  if (f === 'activos') q = q.or('estado.in.(pendiente,en_curso,no_contesta,ocupado,buzon,rellamar),and(estado.eq.fuera_de_servicio,rellamar_en.not.is.null)');
  if (f === 'efectiva') q = q.eq('estado', 'efectiva');
  if (f === 'cerrados') q = q.or('estado.in.(rechazo,incompleta,numero_errado,fuera_de_muestra),and(estado.eq.fuera_de_servicio,rellamar_en.is.null)');
  const { data, error } = await q;
  if (error) return alert(error.message);
  const activos = new Set(S.misAsig.filter(a => a.activa).map(a => a.municipio));
  $('tabla-mis-casos').innerHTML = '<tr><th class="num">N°</th><th>ID</th><th>Nombre</th><th>Municipio</th><th>Teléfono</th><th>Estado</th><th>Intentos</th><th>Rellamar</th><th></th></tr>' +
    data.map((c, i) => `<tr class="fila-${grupoEstado(c.estado, c.rellamar_en)}${activos.has(c.municipio) ? '' : ' fila-cerrado'}"><td class="num">${i + 1}</td><td><b>${esc(c.id)}</b></td><td>${esc(c.nombre)}</td><td>${esc(c.municipio)}</td><td>${esc(c.telefono)}</td>
      <td><span class="estado e-${c.estado}">${(c.estado === 'efectiva' ? 'Completa' : ETQ[c.estado] || c.estado)}</span></td>
      <td>${c.intentos}</td><td>${fmtFecha(c.rellamar_en)}</td><td>${c.estado === 'efectiva' ? '<span class="completa">✔ Completa</span>' : activos.has(c.municipio) ? `<button data-abrir="${esc(c.id)}">Abrir</button>` : ''}</td></tr>`).join('');
  $('tabla-mis-casos').onclick = ev => {
    const id = ev.target.dataset.abrir; if (!id) return;
    abrirCaso(data.find(c => c.id === id));
  };
}
$('mis-filtro').onchange = cargarMisCasos;
$('mis-municipio').onchange = cargarMisCasos;
$('mis-recargar').onclick = cargarMisCasos;

// ====================================================================
// Mis municipios y metas (encuestador) + avisos de meta cumplida
// ====================================================================
// "Fuera de servicio" sigue en gestión mientras tenga fecha de reintento (se cierra al 3er intento).
const grupoEstado = (e, rellamar) => e === 'pendiente' ? 'pend' : e === 'efectiva' ? 'efec' : ['rechazo', 'numero_errado', 'fuera_de_muestra', 'incompleta'].includes(e) || (e === 'fuera_de_servicio' && !rellamar) ? 'cerr' : 'gest';
const barra = (v, m) => `<div class="mini-barra"><div style="width:${Math.min(100, m ? v / m * 100 : 0)}%"></div></div>`;
S.misAsig = [];
async function cargarMisAsignaciones() {
  const { data } = await sb.from('enc_asignaciones_avance').select('*').eq('encuestador', S.perfil.id).eq('activa', true).order('municipio');
  S.misAsig = data || [];
  const sel = $('mis-municipio'), v = sel.value;
  sel.innerHTML = '<option value="">Todos mis municipios</option>' + S.misAsig.map(a => `<option>${esc(a.municipio)}</option>`).join('');
  sel.value = v;
  $('mis-municipios').innerHTML = S.misAsig.length ? S.misAsig.map(a => `<div class="mun-tarjeta${a.efectivas >= a.meta ? ' cumplida' : ''}">
      <b>${esc(a.municipio)}</b><span>${a.efectivas} de ${a.meta} efectivas</span>${barra(a.efectivas, a.meta)}<small>${a.sin_llamar} casos sin llamar</small></div>`).join('')
    : '<p class="nota">Aún no tiene municipios asignados. Pida al supervisor que le asigne uno.</p>';
  const cumplidas = S.misAsig.filter(a => a.efectivas >= a.meta);
  const av = $('avisos-meta');
  av.hidden = !cumplidas.length;
  av.innerHTML = cumplidas.map(a => `<div class="aviso">✔ <b>Meta cumplida en ${esc(a.municipio)}</b>: ${a.efectivas} de ${a.meta} efectivas.
      Puede seguir llamando o cerrar este municipio. <button data-cerrar-asig="${a.id}" data-mun="${esc(a.municipio)}">Cerrar ${esc(a.municipio)}</button></div>`).join('');
}
$('avisos-meta').onclick = async ev => {
  const id = ev.target.dataset.cerrarAsig; if (!id) return;
  if (!confirm(`¿Cerrar ${ev.target.dataset.mun}? Ya no le aparecerán casos de ese municipio.`)) return;
  const { error } = await sb.rpc('enc_cerrar_asignacion', { p_id: Number(id) });
  if (error) return alert(error.message);
  cargarMisAsignaciones();
};

// ====================================================================
// Asignación de municipios y metas (supervisor) — mando de control
// ====================================================================
let ASIG = { cuotas: [], resumen: [], asig: [] };
async function cargarAsignacion() {
  await cargarPerfiles();
  const [c, r, a] = await Promise.all([
    sb.from('enc_cuotas').select('*').order('poblacion', { ascending: false }),
    sb.from('enc_municipios_resumen').select('*'),
    sb.from('enc_asignaciones_avance').select('*').order('creada', { ascending: false })
  ]);
  if (c.error || r.error || a.error) return alert((c.error || r.error || a.error).message);
  ASIG = { cuotas: c.data, resumen: r.data, asig: a.data };
  const R = Object.fromEntries(r.data.map(x => [x.municipio, x]));
  const activas = a.data.filter(x => x.activa);
  const munis = [...c.data.map(x => x.municipio), ...r.data.map(x => x.municipio).filter(m => !c.data.some(x => x.municipio === m))];
  // Listas desplegables en orden alfabético (sin que las tildes lo alteren); las tablas siguen por población.
  const alfa = (a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' });
  const conCuota = new Set(c.data.map(x => x.municipio));
  const munisAlfa = [...munis].sort((a, b) => conCuota.has(b) - conCuota.has(a) || alfa(a, b)); // sin cuota propia, al final
  const encs = PERFILES.filter(p => p.activo && p.rol === 'encuestador').sort((a, b) => alfa(a.nombre || a.correo, b.nombre || b.correo));
  const selE = $('asig-encuestador'), vE = selE.value;
  selE.innerHTML = '<option value="">— elija —</option>' + encs.map(p => `<option value="${p.id}">${esc(p.nombre || p.correo)}</option>`).join('');
  selE.value = vE;
  const selM = $('asig-municipio'), vM = selM.value;
  selM.innerHTML = '<option value="">— elija —</option>' + munisAlfa.map(m => `<option value="${esc(m)}">${esc(m)} (${(R[m] || {}).libres || 0} libres)</option>`).join('');
  selM.value = vM;
  const cumplidas = activas.filter(x => x.efectivas >= x.meta);
  $('asig-avisos').innerHTML = cumplidas.map(x => `<div class="aviso">✔ <b>${esc(x.nombre_encuestador)}</b> cumplió la meta en <b>${esc(x.municipio)}</b> (${x.efectivas} de ${x.meta}). Puede cerrarlo y asignarle otro municipio, o dejarlo seguir.</div>`).join('');
  $('tabla-asig-activas').innerHTML = '<tr><th>Encuestador</th><th>Municipio</th><th>Meta</th><th>Efectivas</th><th>Avance</th><th>Casos</th><th>Sin llamar</th><th>Cambiar meta</th><th></th></tr>' +
    (activas.length ? activas.map(x => `<tr class="${x.efectivas >= x.meta ? 'fila-efec' : ''}"><td>${esc(x.nombre_encuestador)}</td><td><b>${esc(x.municipio)}</b></td><td>${x.meta}</td><td><b>${x.efectivas}</b></td>
      <td>${barra(x.efectivas, x.meta)} ${Math.round(x.efectivas / x.meta * 100)} %${x.efectivas >= x.meta ? ' ✔' : ''}</td><td>${x.casos}</td><td>${x.sin_llamar}</td>
      <td><input type="number" min="1" value="${x.meta}" style="width:5em" data-meta="${x.id}"> <button data-guardar-meta="${x.id}">Guardar</button></td>
      <td><button data-mas="${x.id}">+ casos</button> <button class="rojo" data-cerrar="${x.id}">Cerrar</button></td></tr>`).join('')
      : '<tr><td colspan="9" class="vacio">No hay asignaciones activas.</td></tr>');
  const metaAsig = {}; activas.forEach(x => metaAsig[x.municipio] = (metaAsig[x.municipio] || 0) + x.meta);
  const quien = {}; activas.forEach(x => (quien[x.municipio] = quien[x.municipio] || []).push(x.nombre_encuestador));
  const Q = Object.fromEntries(c.data.map(x => [x.municipio, x]));
  let tc = 0, te = 0;
  $('tabla-asig-municipios').innerHTML = '<tr><th>Municipio</th><th>% población</th><th>Cuota</th><th>Meta asignada</th><th>Casos en base</th><th>Libres</th><th>Llamados</th><th>Efectivas</th><th>Avance de la cuota</th><th>Encuestadores</th></tr>' +
    munis.map(m => {
      const q = Q[m], x = R[m] || { casos: 0, libres: 0, llamados: 0, efectivas: 0 };
      if (q) { tc += q.cuota; te += x.efectivas; }
      return `<tr><td><b>${esc(m)}</b></td><td>${q ? Number(q.porcentaje).toFixed(1) + ' %' : '—'}</td><td>${q ? q.cuota : '—'}</td><td>${metaAsig[m] || ''}</td>
        <td>${x.casos}</td><td>${x.libres}${x.libres_ya_llamados ? `<br><small>${x.libres_ya_llamados} ya llamados</small>` : ''}</td><td>${x.llamados}</td><td><b>${x.efectivas}</b>${x.efectivas_generales ? `<br><small>${x.efectivas_generales} de generales</small>` : ''}</td>
        <td>${q ? barra(x.efectivas, q.cuota) + ' ' + Math.round(x.efectivas / q.cuota * 100) + ' %' : 'se reparte según la P2'}</td><td>${esc((quien[m] || []).join(', '))}</td></tr>`;
    }).join('') + `<tr class="total"><td>Total</td><td>100 %</td><td>${tc}</td><td></td><td></td><td></td><td></td><td>${te}</td><td>${barra(te, tc)} ${tc ? Math.round(te / tc * 100) : 0} %</td><td></td></tr>`;
  const cerradas = a.data.filter(x => !x.activa);
  $('tabla-asig-cerradas').innerHTML = '<tr><th>Encuestador</th><th>Municipio</th><th>Meta</th><th>Efectivas</th><th>Cerrada</th><th>Motivo</th></tr>' +
    cerradas.map(x => `<tr><td>${esc(x.nombre_encuestador)}</td><td>${esc(x.municipio)}</td><td>${x.meta}</td><td>${x.efectivas}</td><td>${fmtFecha(x.cerrada)}</td><td>${esc(x.motivo_cierre)}</td></tr>`).join('');
}
$('asig-recargar').onclick = cargarAsignacion;
$('asig-municipio').onchange = () => {
  const m = $('asig-municipio').value, q = ASIG.cuotas.find(x => x.municipio === m);
  const yaAsignada = ASIG.asig.filter(x => x.activa && x.municipio === m).reduce((s, x) => s + x.meta, 0);
  $('asig-meta').value = q ? Math.max(1, q.cuota - yaAsignada) : '';
  $('asig-msg').textContent = q ? `Cuota de ${m}: ${q.cuota} efectivas${yaAsignada ? ` (ya asignadas ${yaAsignada})` : ''}.` : (m ? 'Este grupo no tiene cuota propia: defina la meta.' : '');
};
$('asig-asignar').onclick = async () => {
  const enc = $('asig-encuestador').value, m = $('asig-municipio').value, meta = Number($('asig-meta').value), n = $('asig-casos').value;
  if (!enc || !m || !meta) { $('asig-msg').textContent = 'Elija encuestador, municipio y meta.'; return; }
  const { data, error } = await sb.rpc('enc_asignar_municipio', { p_encuestador: enc, p_municipio: m, p_meta: meta, p_casos: n === '' ? null : Number(n) });
  if (error) { $('asig-msg').textContent = 'Error: ' + error.message; return; }
  $('asig-msg').textContent = `Listo: ${m} asignado con meta ${meta}. Se le entregaron ${data} casos.`;
  $('asig-casos').value = ''; cargarAsignacion();
};
$('tabla-asig-activas').onclick = async ev => {
  const d = ev.target.dataset, x = ASIG.asig.find(a => String(a.id) === (d.guardarMeta || d.mas || d.cerrar));
  if (!x) return;
  let res;
  if (d.guardarMeta) {
    const meta = Number(document.querySelector(`[data-meta="${x.id}"]`).value);
    res = await sb.rpc('enc_asignar_municipio', { p_encuestador: x.encuestador, p_municipio: x.municipio, p_meta: meta, p_casos: 0 });
  } else if (d.mas) {
    const n = prompt(`¿Cuántos casos libres más de ${x.municipio} le entrego a ${x.nombre_encuestador}? (vacío = todos los libres)`, '');
    if (n === null) return;
    res = await sb.rpc('enc_asignar_municipio', { p_encuestador: x.encuestador, p_municipio: x.municipio, p_meta: x.meta, p_casos: n === '' ? null : Number(n) });
  } else {
    if (!confirm(`¿Cerrar ${x.municipio} para ${x.nombre_encuestador}? Los contactos sin llamar y los que están en gestión (no contesta, ocupado, buzón, volver a llamar) quedan libres para otro encuestador. Las encuestas hechas y sus pagos no cambian.`)) return;
    res = await sb.rpc('enc_cerrar_asignacion', { p_id: x.id });
  }
  if (res.error) return alert(res.error.message);
  cargarAsignacion();
};

// ====================================================================
// Utilidad: traer todas las filas (Supabase devuelve máx. 1000 por consulta)
// ====================================================================
async function todo(tabla, columnas = '*', orden = 'id') {
  const out = [];
  for (let i = 0; ; i += 1000) {
    const { data, error } = await sb.from(tabla).select(columnas).order(orden).range(i, i + 999);
    if (error) throw error;
    out.push(...data); if (data.length < 1000) break;
  }
  return out;
}

// ====================================================================
// Avance (supervisor)
// ====================================================================
async function cargarAvance() {
  await cargarPerfiles();
  let [casos, ll] = await Promise.all([
    todo('enc_casos', 'id,estado'),
    todo('enc_llamadas', 'id,encuestador,caso_id,inicio,resultado,duracion_seg,contestada')
  ]);
  casos = casos.filter(c => !esPrueba(c.id)); ll = ll.filter(l => !esPrueba(l.caso_id));
  const hoyB = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  const diaB = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
  const porEnc = {};
  for (const l of ll) {
    const a = porEnc[l.encuestador] = porEnc[l.encuestador] || { nombre: nombrePerfil(l.encuestador), llamadas: 0, contestadas: 0, efectivas: 0, llamadas_hoy: 0, efectivas_hoy: 0, segundos_hablados: 0 };
    const hoy = diaB(l.inicio) === hoyB, ef = l.resultado === 'efectiva';
    a.llamadas++; if (l.contestada) a.contestadas++; if (ef) a.efectivas++; if (hoy) a.llamadas_hoy++; if (hoy && ef) a.efectivas_hoy++;
    a.segundos_hablados += l.duracion_seg || 0;
  }
  const av = Object.values(porEnc);
  const meta = C.META_EFECTIVAS || 800;
  const cuenta = {}; casos.forEach(c => cuenta[c.estado] = (cuenta[c.estado] || 0) + 1);
  const efectivas = cuenta.efectiva || 0;
  const minutos = ll.reduce((a, l) => a + Math.ceil((l.duracion_seg || 0) / 60), 0);
  const contestadas = ll.filter(l => l.contestada).length;
  const kpi = (t, v, s = '') => `<div class="kpi"><div class="v">${v}</div><div class="t">${t}</div><div class="s">${s}</div></div>`;
  $('kpis').innerHTML =
    kpi('Efectivas', `${efectivas} / ${meta}`, `${(efectivas / meta * 100).toFixed(1)} %`) +
    kpi('Llamadas', ll.length, `${contestadas} contestadas (${ll.length ? Math.round(contestadas / ll.length * 100) : 0} %)`) +
    kpi('Intentos por efectiva', efectivas ? (ll.length / efectivas).toFixed(1) : '—') +
    kpi('Minutos hablados', minutos.toLocaleString('es-CO'), `≈ $${(minutos * 35).toLocaleString('es-CO')} a $35/min`) +
    kpi('Casos en base', casos.length, `${(cuenta.pendiente || 0)} sin llamar`);
  $('barra-meta').style.width = Math.min(100, efectivas / meta * 100) + '%';
  $('tabla-avance').innerHTML = '<tr><th>Encuestador</th><th>Llamadas hoy</th><th>Efectivas hoy</th><th>Llamadas total</th><th>Contestadas</th><th>Efectivas total</th><th>Min. hablados</th></tr>' +
    (av || []).map(a => `<tr><td>${esc(a.nombre)}</td><td>${a.llamadas_hoy}</td><td><b>${a.efectivas_hoy}</b></td><td>${a.llamadas}</td><td>${a.contestadas}</td><td><b>${a.efectivas}</b></td><td>${Math.round(a.segundos_hablados / 60)}</td></tr>`).join('');
  $('tabla-estados').innerHTML = '<tr><th>Estado</th><th>Casos</th></tr>' +
    Object.entries(cuenta).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<tr><td><span class="estado e-${k}">${ETQ[k] || k}</span></td><td>${v}</td></tr>`).join('');
}
$('avance-recargar').onclick = cargarAvance;

// ====================================================================
// Llamadas y grabaciones (supervisor)
// ====================================================================
let PERFILES = [];
async function cargarPerfiles() { const { data } = await sb.from('enc_perfiles').select('*').order('correo'); PERFILES = data || []; return PERFILES; }
const nombrePerfil = id => { const p = PERFILES.find(x => x.id === id); return p ? (p.nombre || p.correo) : ''; };

let REV = {};
const ETQ_REV = { coincide: '✔ Coincide', parcial: '◐ En parte', no_coincide: '✘ No coincide' };
async function cargarLlamadas() {
  if (!PERFILES.length) await cargarPerfiles();
  const sel = $('ll-encuestador');
  if (sel.options.length === 1) sel.innerHTML += PERFILES.map(p => `<option value="${p.id}">${esc(p.nombre || p.correo)}</option>`).join('');
  let q = sb.from('enc_llamadas').select('*').order('inicio', { ascending: false }).limit(300);
  if ($('ll-caso').value.trim()) q = q.ilike('caso_id', '%' + $('ll-caso').value.trim() + '%');
  if (sel.value) q = q.eq('encuestador', sel.value);
  if ($('ll-resultado').value) q = q.eq('resultado', $('ll-resultado').value);
  if ($('ll-fecha').value) {
    const d = $('ll-fecha').value;
    q = q.gte('inicio', d + 'T00:00:00-05:00').lt('inicio', d + 'T23:59:59.999-05:00');
  }
  const { data: revs } = await sb.from('enc_revisiones').select('llamada_id,veredicto');
  REV = Object.fromEntries((revs || []).map(r => [r.llamada_id, r.veredicto]));
  const { data, error } = await q;
  if (error) return alert(error.message);
  $('tabla-llamadas').innerHTML = '<tr><th>Inicio</th><th>Caso</th><th>Encuestador</th><th>Teléfono</th><th>Duración</th><th>Resultado</th><th>Notas</th><th>Grabación</th></tr>' +
    data.map(l => `<tr><td>${fmtFecha(l.inicio)}</td><td>${esc(l.caso_id)}</td><td>${esc(nombrePerfil(l.encuestador))}</td><td>${esc(l.telefono)}</td>
      <td>${fmtDur(l.duracion_seg)}</td><td>${l.resultado ? `<span class="estado e-${l.resultado}">${ETQ[l.resultado] || l.resultado}</span>` : '<em>abierta</em>'}</td>
      <td>${esc(l.notas)}</td><td>${l.contestada && l.archivo ? `<button data-revisar="${esc(l.id)}">▶ Escuchar y revisar</button>` : ''}${REV[l.id] ? ` <span class="estado">${esc(ETQ_REV[REV[l.id]])}</span>` : ''}</td></tr>`).join('');
}
$('ll-buscar').onclick = cargarLlamadas;
$('tabla-llamadas').onclick = ev => { const id = ev.target.dataset.revisar; if (id) abrirRevision(id); };

// Revisión: escuchar la grabación y ver, al lado, lo que registró el encuestador en ESA llamada.
async function abrirRevision(llamadaId) {
  const { data: l, error } = await sb.from('enc_llamadas').select('*').eq('id', llamadaId).single();
  if (error) return alert(error.message);
  $('rev-titulo').textContent = `${l.caso_id} · ${nombrePerfil(l.encuestador)} · ${fmtFecha(l.inicio)} · ${ETQ[l.resultado] || l.resultado || 'sin cerrar'}`;
  $('rev-audio-msg').textContent = l.archivo; $('rev-msg').textContent = '';
  $('rev-comentario').hidden = !l.comentario; $('rev-comentario').textContent = l.comentario ? 'Comentario para CORNARE: ' + l.comentario : '';
  const a = $('rev-audio'); a.removeAttribute('src');
  const url = await sb.rpc('enc_url_grabacion', { p_archivo: l.archivo });
  if (url.error) $('rev-audio-msg').textContent = 'No se pudo abrir la grabación: ' + url.error.message;
  else { a.src = url.data; a.onerror = () => { $('rev-audio-msg').textContent = l.archivo + ' — no se encontró la grabación en el servidor.'; }; }
  // Respuestas: las guardadas con esta llamada
  const { data: r } = await sb.from('enc_respuestas').select('*').eq('llamada_id', llamadaId).maybeSingle();
  const lista = $('rev-respuestas');
  if (!r) lista.innerHTML = '<li class="rev-vacia">En esta llamada no se guardaron respuestas (por ejemplo, no aceptó o no era la persona).</li>';
  else {
    let def = S.instrumento;
    if (r.instrumento_version && (!def || def.version !== r.instrumento_version)) {
      const { data: ins } = await sb.from('enc_instrumento').select('*').eq('version', r.instrumento_version).maybeSingle();
      if (ins) def = F.normalizarInstrumento(rellenarNombre({ ...ins.definicion, version: ins.version }));
    }
    const resp = r.respuestas || {};
    const texto = (p, v) => {
      if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return null;
      if (!p.opciones) return String(v);
      const et = x => { const o = p.opciones.find(o => String(o.valor) === String(x)); return o ? o.etiqueta.replace(/\s*\((NO LEER|escribir)[^)]*\)/gi, '') : x; };
      return Array.isArray(v) ? v.map(et).join('; ') : et(v);
    };
    const preg = def ? F.visibles(def, resp).filter(p => !['nota', 'seccion'].includes(p.tipo)) : Object.keys(resp).map(id => ({ id, texto: id }));
    lista.innerHTML = preg.map(p => {
      const t = texto(p, resp[p.id]);
      const enunciado = p.id === 'consentimiento' ? '¿Acepta participar y que la llamada quede grabada?' : p.texto;
      return `<li><div class="rev-p">${esc(enunciado)}</div>${t === null ? '<div class="rev-vacia">Sin respuesta</div>' : `<div class="rev-r">${esc(t)}</div>`}</li>`;
    }).join('');
  }
  // Revisión previa
  document.querySelectorAll('input[name="rev-veredicto"]').forEach(x => x.checked = false); $('rev-nota').value = '';
  const { data: rv } = await sb.from('enc_revisiones').select('*').eq('llamada_id', llamadaId).maybeSingle();
  if (rv) {
    const x = document.querySelector(`input[name="rev-veredicto"][value="${rv.veredicto}"]`); if (x) x.checked = true;
    $('rev-nota').value = rv.nota || ''; $('rev-msg').textContent = `Revisada por ${nombrePerfil(rv.revisor)} el ${fmtFecha(rv.revisado)}`;
  }
  $('rev-guardar').onclick = async () => {
    const v = document.querySelector('input[name="rev-veredicto"]:checked');
    if (!v) { $('rev-msg').textContent = 'Elija Coincide, En parte o No coincide.'; return; }
    const { error } = await sb.from('enc_revisiones').upsert({ llamada_id: llamadaId, veredicto: v.value, nota: $('rev-nota').value || null, revisor: S.perfil.id, revisado: new Date().toISOString() });
    $('rev-msg').textContent = error ? 'No se pudo guardar: ' + error.message : 'Revisión guardada.';
    if (!error) { REV[llamadaId] = v.value; cargarLlamadas(); }
  };
  $('dlg-revision').showModal();
}
$('rev-cerrar').onclick = () => { $('rev-audio').pause(); $('dlg-revision').close(); };
$('dlg-revision').addEventListener('close', () => $('rev-audio').pause());

// ====================================================================
// Casos: carga, reparto y exportación (supervisor)
// ====================================================================
let FILAS_CASOS = null;
$('casos-archivo').onchange = async ev => {
  const f = ev.target.files[0]; if (!f) return;
  const libro = XLSX.read(await f.arrayBuffer(), { type: 'array', raw: false });
  const filas = XLSX.utils.sheet_to_json(libro.Sheets[libro.SheetNames[0]], { defval: '', raw: false });
  const norm = k => String(k).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, '_');
  FILAS_CASOS = filas.map(fila => {
    const o = { datos: {} };
    for (const [k, v] of Object.entries(fila)) {
      const n = norm(k);
      if (['id', 'telefono', 'telefono2', 'nombre', 'asignado', 'municipio', 'prioridad'].includes(n)) o[n] = String(v).trim();
      else o.datos[String(k).trim()] = v;
    }
    return o;
  });
  const sinId = FILAS_CASOS.filter(x => !x.id || !x.telefono).length;
  const malos = FILAS_CASOS.filter(x => x.telefono && !normalizarTelefono(x.telefono)).length;
  $('casos-msg').textContent = `${FILAS_CASOS.length} filas leídas. ${sinId ? sinId + ' sin id o teléfono (se omiten). ' : ''}${malos ? malos + ' con teléfono en formato dudoso.' : ''}`;
  $('casos-subir').disabled = false;
};
$('casos-subir').onclick = async () => {
  if (!FILAS_CASOS) return;
  $('casos-subir').disabled = true; let total = 0;
  for (let i = 0; i < FILAS_CASOS.length; i += 500) {
    const { data, error } = await sb.rpc('enc_cargar_casos', { p_casos: FILAS_CASOS.slice(i, i + 500) });
    if (error) { $('casos-msg').textContent = 'Error: ' + error.message; return; }
    total += data; $('casos-msg').textContent = `Cargando… ${total}`;
  }
  $('casos-msg').textContent = `Listo: ${total} casos cargados o actualizados.`;
};
// Lista de grabaciones que el servidor publica cada 30 min (tamaño y, si ya se copió, ID en Google Drive)
async function cargarManifiesto() {
  const { data: url, error } = await sb.rpc('enc_url_grabacion', { p_archivo: 'manifiesto.json' });
  if (error) throw new Error('no se pudo firmar el manifiesto: ' + error.message);
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error('el servidor aún no publica la lista de grabaciones (HTTP ' + r.status + ')');
  return r.json();
}
const KBPS_GRAB = 24;           // mp3 mono 24 kbps (post-grabacion.sh)
const MIN_BYTES_AUDIO = 10000;  // menos de ~3 s de audio = vacía
const HABLADA = ['efectiva', 'rechazo', 'incompleta', 'rellamar', 'fuera_de_muestra'];
const debeTenerAudio = l => !!l && (!!l.contestada || HABLADA.includes(l.resultado));
// requerida = la llamada fue contestada (o su resultado implica que alguien habló): debe tener audio.
function verificarGrabacion(M, archivo, requerida, duracionLlamada) {
  if (!M) return { verificacion: 'SIN VERIFICAR' };
  const a = archivo && M.archivos[archivo];
  const seg = a ? Math.round(a.b * 8 / (KBPS_GRAB * 1000)) : '';
  const enlace = a && a.d ? `https://drive.google.com/file/d/${a.d}/view` : '';
  let v = 'OK';
  if (!archivo || !a) v = requerida ? 'FALTA' : 'SIN AUDIO';
  else if (a.b < MIN_BYTES_AUDIO) v = requerida ? 'VACÍA' : 'SIN AUDIO';
  else if (duracionLlamada > 30 && Math.abs(seg - duracionLlamada) > Math.max(20, duracionLlamada * 0.3)) v = 'REVISAR DURACIÓN';
  else if (M.drive && !enlace) v = 'OK (aún no está en Drive)';
  return { verificacion: v, bytes_audio: a ? a.b : '', duracion_audio_seg: seg, enlace_drive: enlace };
}

$('casos-exportar').onclick = async () => {
  $('casos-msg2').textContent = 'Preparando Excel…';
  try {
    await cargarPerfiles(); await cargarInstrumento();
    const [casosT, respT, llamT] = await Promise.all([todo('enc_casos'), todo('enc_respuestas', '*', 'caso_id'), todo('enc_llamadas', '*', 'id')]);
    // Paginación por id (único) para no saltar ni repetir filas; luego se ordena por hora
    llamT.sort((a, b) => String(a.inicio).localeCompare(String(b.inicio)));
    // Los casos PRUEBA-… van solo en la hoja "Pruebas"
    const casos = casosT.filter(c => !esPrueba(c.id)), resp = respT.filter(r => !esPrueba(r.caso_id));
    const llam = llamT.filter(l => !esPrueba(l.caso_id)), llamPrueba = llamT.filter(l => esPrueba(l.caso_id));
    let RV = {};
    try { RV = Object.fromEntries((await todo('enc_revisiones', '*', 'llamada_id')).map(r => [r.llamada_id, r])); } catch { }
    let M = null, avisoM = '';
    try { M = await cargarManifiesto(); } catch (e) { avisoM = ' Ojo: grabaciones sin verificar (' + e.message + ').'; }
    const preg = S.instrumento ? S.instrumento.preguntas.filter(p => !['nota', 'seccion'].includes(p.tipo)) : [];
    const R = Object.fromEntries(resp.map(r => [r.caso_id, r]));
    const LL = Object.fromEntries(llam.map(l => [l.id, l]));
    const PorCaso = {}; llam.forEach(l => (PorCaso[l.caso_id] = PorCaso[l.caso_id] || []).push(l));
    const ultima = {}; llam.forEach(l => { if (l.resultado === 'efectiva' || !ultima[l.caso_id]) ultima[l.caso_id] = l; });
    const hojaCasos = casos.map(c => {
      const r = R[c.id] || {}; const rr = r.respuestas || {};
      const fila = {
        id: c.id, telefono: c.telefono, nombre: c.nombre, municipio: c.municipio, prioridad: c.prioridad, estado: c.estado, intentos: c.intentos,
        encuestador: nombrePerfil(c.asignado_a), ultima_llamada: fmtFecha(c.ultima_llamada),
        // La grabación es la de la llamada exacta en que se respondió el formulario (si no hay, la última)
        ...(() => { const l = (r.llamada_id && LL[r.llamada_id]) || ultima[c.id]; return {
          llamada_id: l ? l.id : '', fecha_llamada: l ? fmtFecha(l.inicio) : '', duracion_seg: l ? l.duracion_seg : '',
          grabacion: l ? l.archivo : '',
          // Si el formulario se llenó en más de una llamada (se cortó y se retomó), aquí quedan todas sus grabaciones
          ...(() => { const hab = (PorCaso[c.id] || []).filter(debeTenerAudio);
            return { llamadas_contestadas: hab.length, todas_las_grabaciones: hab.map(x => x.archivo).join(' | '),
              alerta: r.caso_id && !r.llamada_id ? 'RESPUESTA SIN LLAMADA' : (r.completada && hab.length > 1 ? 'VARIAS GRABACIONES: oír todas' : '') }; })(),
          ...verificarGrabacion(M, l && l.archivo, debeTenerAudio(l) || c.estado === 'efectiva', l && l.duracion_seg) }; })(),
        version_instrumento: r.instrumento_version || '', completada: r.completada ? 'sí' : ''
      };
      for (const [k, v] of Object.entries(c.datos || {})) fila['base_' + k] = v;
      for (const p of preg) { const v = rr[p.id]; fila[p.id] = Array.isArray(v) ? v.join(';') : (v ?? ''); }
      return fila;
    });
    const hojaLlam = llam.map(l => ({
      llamada_id: l.id, caso: l.caso_id, encuestador: nombrePerfil(l.encuestador), telefono: l.telefono,
      inicio: fmtFecha(l.inicio), contestada: fmtFecha(l.contestada), fin: fmtFecha(l.fin), duracion_seg: l.duracion_seg,
      resultado: l.resultado, causa: l.causa, notas: l.notas, grabacion: l.archivo,
      revision_calidad: RV[l.id] ? ETQ_REV[RV[l.id].veredicto] : '', nota_revision: RV[l.id] ? RV[l.id].nota || '' : '',
      ...verificarGrabacion(M, l.archivo, debeTenerAudio(l), l.duracion_seg)
    }));
    const efectivas = hojaCasos.filter(f => f.estado === 'efectiva');
    const habladas = hojaLlam.filter((f, i) => debeTenerAudio(llam[i]));
    const problemas = habladas.filter(f => !String(f.verificacion).startsWith('OK'));
    // Misma tabla de respuestas pero en palabras (para que quien verifique compare con el audio sin buscar códigos)
    const etiqueta = (p, v) => {
      if (v === undefined || v === null || v === '') return '';
      if (!p.opciones) return v;
      const et = x => { const o = p.opciones.find(o => String(o.valor) === String(x)); return o ? o.etiqueta.replace(/\s*\((NO LEER|escribir)[^)]*\)/gi, '') : x; };
      return Array.isArray(v) ? v.map(et).join('; ') : et(v);
    };
    const hojaTexto = hojaCasos.filter(f => R[f.id]).map(f => {
      const rr = R[f.id].respuestas || {};
      const fila = { id: f.id, estado: f.estado, encuestador: f.encuestador, fecha_llamada: f.fecha_llamada, verificacion: f.verificacion, alerta: f.alerta, enlace_drive: f.enlace_drive, grabacion: f.grabacion };
      for (const p of preg) fila[p.id === 'consentimiento' ? 'Acepta participar' : p.id + ' · ' + p.texto.slice(0, 50)] = etiqueta(p, rr[p.id]);
      return fila;
    });
    const dic = [];
    for (const p of preg) {
      if (p.opciones) p.opciones.forEach(o => dic.push({ pregunta: p.id, texto: p.texto, valor: o.valor, etiqueta: o.etiqueta }));
      else dic.push({ pregunta: p.id, texto: p.texto, valor: '', etiqueta: p.tipo });
    }
    const wb = XLSX.utils.book_new();
    const hC = XLSX.utils.json_to_sheet(hojaCasos);
    // El enlace de Drive como hipervínculo que se abre con clic
    const cols = Object.keys(hojaCasos[0] || {}), ci = cols.indexOf('enlace_drive');
    if (ci >= 0) hojaCasos.forEach((f, i) => { const ref = XLSX.utils.encode_cell({ r: i + 1, c: ci }); if (f.enlace_drive && hC[ref]) hC[ref].l = { Target: f.enlace_drive }; });
    XLSX.utils.book_append_sheet(wb, hC, 'Casos y respuestas');
    const hT = XLSX.utils.json_to_sheet(hojaTexto);
    hojaTexto.forEach((f, i) => { const ref = XLSX.utils.encode_cell({ r: i + 1, c: 6 }); if (f.enlace_drive && hT[ref]) hT[ref].l = { Target: f.enlace_drive }; });
    XLSX.utils.book_append_sheet(wb, hT, 'Respuestas en texto');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
      { dato: 'Encuestas efectivas', valor: efectivas.length },
      { dato: 'Efectivas con grabación OK', valor: efectivas.filter(f => String(f.verificacion).startsWith('OK')).length },
      { dato: 'Llamadas contestadas (todas: efectivas, rechazos, incompletas…)', valor: habladas.length },
      { dato: 'Contestadas con grabación OK', valor: habladas.length - problemas.length },
      { dato: 'Contestadas con problema (ver abajo)', valor: problemas.length },
      { dato: 'Lista de grabaciones del servidor', valor: M ? M.generado : 'no disponible' },
      { dato: 'Copia en Google Drive', valor: M ? (M.drive ? 'sí' : 'no configurada') : '' },
      ...hojaCasos.filter(f => f.alerta).map(f => ({ dato: f.id, valor: f.alerta + ' · ' + f.todas_las_grabaciones })),
      ...problemas.map(f => ({ dato: f.caso, valor: `${f.verificacion} · ${ETQ[f.resultado] || f.resultado || 'sin cerrar'} · ${f.inicio}${f.grabacion ? ' · ' + f.grabacion : ''}` }))
    ]), 'Verificación');
    const hL = XLSX.utils.json_to_sheet(hojaLlam);
    const colsL = Object.keys(hojaLlam[0] || {}), ciL = colsL.indexOf('enlace_drive');
    if (ciL >= 0) hojaLlam.forEach((f, i) => { const ref = XLSX.utils.encode_cell({ r: i + 1, c: ciL }); if (f.enlace_drive && hL[ref]) hL[ref].l = { Target: f.enlace_drive }; });
    XLSX.utils.book_append_sheet(wb, hL, 'Llamadas');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(dic), 'Diccionario');
    const coms = llam.filter(l => l.comentario).map(l => ({ id_caso: l.caso_id, fecha: fmtFecha(l.inicio), encuestador: nombrePerfil(l.encuestador),
      resultado: ETQ[l.resultado] || l.resultado || '', comentario: l.comentario }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(coms.length ? coms : [{ id_caso: '', fecha: '', encuestador: '', resultado: '', comentario: 'Sin comentarios por ahora' }]), 'Comentarios para CORNARE');
    if (llamPrueba.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(llamPrueba.map(l => ({
      llamada_id: l.id, caso: l.caso_id, encuestador: nombrePerfil(l.encuestador), inicio: fmtFecha(l.inicio), duracion_seg: l.duracion_seg,
      resultado: l.resultado, grabacion: l.archivo, ...verificarGrabacion(M, l.archivo, debeTenerAudio(l), l.duracion_seg),
      nota: 'Prueba del piloto: no cuenta' }))), 'Pruebas');
    XLSX.writeFile(wb, `encuestas_${ahoraBogota()}.xlsx`);
    $('casos-msg2').textContent = `Exportados ${casos.length} casos y ${llam.length} llamadas. Efectivas: ${efectivas.length}, contestadas: ${habladas.length}, con problema de grabación: ${M ? problemas.length : '?'}.` + avisoM;
  } catch (e) { $('casos-msg2').textContent = 'Error: ' + e.message; }
};

// ====================================================================
// Equipo (supervisor)
// ====================================================================
const pesos = v => v == null || v === '' ? '' : '$' + Number(v).toLocaleString('es-CO');
let TARIFAS = {};
async function cargarTarifas() {
  const { data } = await sb.from('enc_tarifas').select('encuestador,tarifa,desde').order('desde');
  TARIFAS = {}; (data || []).forEach(t => { TARIFAS[t.encuestador] = t.tarifa; });
}
// Una tarifa nueva vale desde ahora; la primera de cada persona vale también para lo que ya hizo.
async function guardarTarifa(id, valor) {
  if (valor === '' || valor == null || Number(valor) === Number(TARIFAS[id])) return null;
  const fila = { encuestador: id, tarifa: Number(valor) };
  if (TARIFAS[id] == null) fila.desde = '2000-01-01T00:00:00Z';
  const { error } = await sb.from('enc_tarifas').insert(fila);
  return error;
}
async function cargarEquipo() {
  await Promise.all([cargarPerfiles(), cargarTarifas()]);
  $('tabla-equipo').innerHTML = '<tr><th>Correo</th><th>Nombre</th><th>Teléfono</th><th>Documento</th><th>Rol</th><th>Tarifa por efectiva</th><th>Cuenta de llamadas</th><th>Estado</th><th></th></tr>' +
    PERFILES.map(p => {
      const yo = p.id === S.perfil.id;
      return `<tr data-id="${p.id}" class="${p.activo ? '' : 'fila-cerrado'}"><td>${esc(p.correo)}</td><td><input name="nombre" value="${esc(p.nombre)}"></td><td><input name="telefono" value="${esc(p.telefono)}" size="11"></td><td><input name="documento" value="${esc(p.documento)}" size="11"></td>
      <td>${yo ? esc(p.rol) : `<select name="rol"><option ${p.rol === 'encuestador' ? 'selected' : ''}>encuestador</option><option ${p.rol === 'supervisor' ? 'selected' : ''}>supervisor</option></select>`}</td>
      <td><input name="tarifa" type="number" min="0" step="100" value="${TARIFAS[p.id] ?? ''}" size="8"></td>
      <td>${esc(p.sip_usuario || '—')}</td><td>${p.activo ? 'Activo' : 'Desactivado'}</td>
      <td class="acciones"><button data-guardar>Guardar</button>${yo ? '' : (p.activo ? '<button data-accion="desactivar">Desactivar</button>' : '<button data-accion="reactivar">Reactivar</button>') +
        (p.creado_por_app ? ' <button data-accion="restablecer">Nueva contraseña</button>' : '')}</td></tr>`;
    }).join('');
}
// Acciones con permisos de administración: las hace la función de servidor enc-usuarios (verifica que sea supervisor).
async function usuariosServidor(cuerpo) {
  const { data, error } = await sb.functions.invoke('enc-usuarios', { body: cuerpo });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error || msg; } catch { }
    throw new Error(msg);
  }
  return data;
}
function mostrarCredenciales(titulo, nombre, correo, clave) {
  $('cred-titulo').textContent = titulo;
  $('cred-mensaje').value = `Hola${nombre ? ' ' + nombre.split(' ')[0] : ''}. Estos son sus datos para entrar a la app de encuestas de Pacífico Consultores:\n\n` +
    `Enlace: ${location.origin}${location.pathname}\nCorreo: ${correo}\nContraseña temporal: ${clave}\n\n` +
    `Al entrar, la app le pedirá crear su propia contraseña. Use Chrome o Edge en el computador, con audífonos y micrófono.`;
  $('dlg-credenciales').showModal();
}
$('cred-copiar').onclick = async () => {
  try { await navigator.clipboard.writeText($('cred-mensaje').value); $('cred-copiar').textContent = 'Copiado ✔'; }
  catch { $('cred-mensaje').select(); document.execCommand('copy'); $('cred-copiar').textContent = 'Copiado ✔'; }
};
$('cred-cerrar').onclick = () => { $('cred-mensaje').value = ''; $('cred-copiar').textContent = 'Copiar mensaje para WhatsApp'; $('dlg-credenciales').close(); };
$('eq-crear').onclick = async () => {
  const nombre = $('eq-nombre').value.trim(), correo = $('eq-correo').value.trim();
  $('eq-msg').textContent = '';
  if (!nombre || !correo) { $('eq-msg').textContent = 'Escriba el nombre y el correo.'; return; }
  $('eq-crear').disabled = true;
  try {
    const r = await usuariosServidor({ accion: 'crear', nombre, correo, telefono: $('eq-telefono').value.trim(), documento: $('eq-documento').value.trim() });
    await cargarTarifas();
    const errT = await guardarTarifa(r.id, $('eq-tarifa').value);
    if (errT) alert('El usuario quedó creado, pero no se guardó la tarifa: ' + errT.message);
    ['eq-nombre', 'eq-correo', 'eq-telefono', 'eq-documento', 'eq-tarifa'].forEach(id => $(id).value = '');
    await cargarEquipo();
    mostrarCredenciales(`Encuestador creado (cuenta de llamadas ${r.sip})`, nombre, r.correo, r.clave);
  } catch (e) { $('eq-msg').textContent = e.message; }
  finally { $('eq-crear').disabled = false; }
};
$('tabla-equipo').onclick = async ev => {
  const tr = ev.target.closest('tr'); if (!tr || !tr.dataset.id) return;
  const p = PERFILES.find(x => x.id === tr.dataset.id);
  if ('guardar' in ev.target.dataset) {
    const v = n => tr.querySelector(`[name="${n}"]`);
    const cambios = { nombre: v('nombre').value || null, telefono: v('telefono').value || null, documento: v('documento').value || null };
    if (v('rol')) cambios.rol = v('rol').value;
    let { error } = await sb.from('enc_perfiles').update(cambios).eq('id', tr.dataset.id);
    if (!error) error = await guardarTarifa(tr.dataset.id, v('tarifa').value);
    if (!error) await cargarTarifas();
    ev.target.textContent = error ? 'Error' : 'Guardado ✔';
    if (error) alert(error.message);
    return;
  }
  const accion = ev.target.dataset.accion; if (!accion) return;
  const preguntas = {
    desactivar: `¿Desactivar a ${p.nombre || p.correo}? No podrá entrar y su cuenta de llamadas (${p.sip_usuario || 'ninguna'}) queda libre para otra persona. También se cierran sus municipios y sus contactos pendientes quedan libres. Sus llamadas y encuestas se conservan.`,
    reactivar: `¿Reactivar a ${p.nombre || p.correo}? Se le asigna una cuenta de llamadas libre.`,
    restablecer: `¿Darle una contraseña nueva a ${p.nombre || p.correo}? La actual deja de servir.`
  };
  if (!confirm(preguntas[accion])) return;
  ev.target.disabled = true;
  try {
    const r = await usuariosServidor({ accion, id: p.id });
    await cargarEquipo();
    if (accion === 'restablecer') mostrarCredenciales('Contraseña nueva', p.nombre, r.correo, r.clave);
    else if (r.aviso) alert(r.aviso);
  } catch (e) { alert(e.message); ev.target.disabled = false; }
};

// ====================================================================
// Liquidación (supervisor)
// ====================================================================
const hoyBogota = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
let LIQ = [];
async function cargarLiquidacion() {
  if (!$('liq-desde').value) $('liq-desde').value = '2026-12-22';
  if (!$('liq-hasta').value) $('liq-hasta').value = hoyBogota();
  $('liq-msg').textContent = '';
  const { data, error } = await sb.rpc('enc_liquidacion', { p_desde: $('liq-desde').value, p_hasta: $('liq-hasta').value });
  if (error) { $('liq-msg').textContent = error.message; return; }
  LIQ = data || [];
  const t = LIQ.reduce((a, r) => ({ e: a.e + r.efectivas, v: a.v + Number(r.total), n: a.n + r.no_coincide, nv: a.nv + Number(r.valor_no_coincide) }), { e: 0, v: 0, n: 0, nv: 0 });
  $('tabla-liq').innerHTML = '<tr><th>Encuestador</th><th class="num">Tarifa actual</th><th class="num">Efectivas</th><th class="num">Total a pagar</th><th class="num">De esas, «No coincide»</th><th class="num">Valor «No coincide»</th></tr>' +
    LIQ.map(r => `<tr><td>${esc(r.nombre || r.correo)}${r.sin_tarifa ? ` <span class="error">(${r.sin_tarifa} sin tarifa)</span>` : ''}</td><td class="num">${pesos(r.tarifa_actual) || '<span class="error">sin tarifa</span>'}</td>
      <td class="num">${r.efectivas}</td><td class="num"><b>${pesos(r.total)}</b></td><td class="num">${r.no_coincide || ''}</td><td class="num">${r.no_coincide ? pesos(r.valor_no_coincide) : ''}</td></tr>`).join('') +
    `<tr><th>Total</th><th></th><th class="num">${t.e}</th><th class="num">${pesos(t.v)}</th><th class="num">${t.n || ''}</th><th class="num">${t.n ? pesos(t.nv) : ''}</th></tr>`;
}
$('liq-calcular').onclick = cargarLiquidacion;
$('liq-exportar').onclick = async () => {
  await cargarLiquidacion();
  const { data: det, error } = await sb.rpc('enc_liquidacion_detalle', { p_desde: $('liq-desde').value, p_hasta: $('liq-hasta').value });
  if (error) { $('liq-msg').textContent = error.message; return; }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(LIQ.map(r => ({
    encuestador: r.nombre || r.correo, correo: r.correo, tarifa_actual: r.tarifa_actual == null ? null : Number(r.tarifa_actual),
    efectivas: r.efectivas, total_a_pagar: Number(r.total), efectivas_no_coincide: r.no_coincide,
    valor_no_coincide: Number(r.valor_no_coincide), efectivas_sin_tarifa: r.sin_tarifa }))), 'Liquidación');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet((det || []).map(d => ({
    encuestador: d.encuestador, caso: d.caso_id, fecha: fmtFecha(d.fecha), tarifa: d.tarifa == null ? null : Number(d.tarifa),
    revision: ETQ_REV[d.revision] || (d.revision ? d.revision : 'Sin revisar') }))), 'Detalle');
  XLSX.writeFile(wb, `liquidacion_${$('liq-desde').value}_a_${$('liq-hasta').value}.xlsx`);
};

// ====================================================================
// Instrumento (supervisor)
// ====================================================================
let INSTR_NUEVO = null;
async function mostrarInstrumento() {
  const { data } = await sb.from('enc_instrumento').select('version,creado,activo').order('creado', { ascending: false });
  const act = (data || []).find(x => x.activo);
  $('instr-actual').innerHTML = act ? `Activo: <b>${esc(act.version)}</b> (cargado ${fmtFecha(act.creado)}). Versiones: ${data.length}.` : '<b>No hay instrumento activo.</b>';
  if (S.instrumento && !INSTR_NUEVO) F.dibujar($('instr-preview'), S.instrumento, { consentimiento: 'si' });
}
$('instr-archivo').onchange = async ev => {
  const f = ev.target.files[0]; if (!f) return;
  $('instr-msg').textContent = ''; INSTR_NUEVO = null; $('instr-activar').disabled = true;
  try {
    let def;
    if (f.name.toLowerCase().endsWith('.json')) def = JSON.parse(await f.text());
    else def = F.desdeXLSForm(XLSX, XLSX.read(await f.arrayBuffer(), { type: 'array' }));
    const norm = F.normalizarInstrumento(def);
    INSTR_NUEVO = def;
    F.dibujar($('instr-preview'), norm, {});
    $('instr-msg').textContent = '';
    $('instr-activar').disabled = false;
    $('instr-actual').innerHTML += `<br>Nuevo: <b>${esc(def.version)}</b>, ${norm.preguntas.length} preguntas (incluye consentimiento). Revise la vista previa.`;
  } catch (e) { $('instr-msg').textContent = 'Error en el archivo: ' + e.message; }
};
$('instr-activar').onclick = async () => {
  if (!INSTR_NUEVO) return;
  let version = String(INSTR_NUEVO.version || 'v' + Date.now());
  const { data: ya } = await sb.from('enc_instrumento').select('version').eq('version', version).maybeSingle();
  if (ya) version = version + '-' + ahoraBogota();
  let { error } = await sb.from('enc_instrumento').update({ activo: false }).eq('activo', true);
  if (!error) ({ error } = await sb.from('enc_instrumento').insert({ version, definicion: { ...INSTR_NUEVO, version }, activo: true }));
  if (error) { $('instr-msg').textContent = error.message; return; }
  INSTR_NUEVO = null; $('instr-activar').disabled = true;
  await cargarInstrumento(); mostrarInstrumento();
  $('instr-msg').textContent = 'Instrumento ' + version + ' activado. Los encuestadores deben recargar la página.';
};

iniciar();


// ====================================================================
// Tableros: el encuestador ve solo lo suyo; el supervisor ve el global y puede abrir a cada persona.
// Solo desempeño de campo: nada de respuestas de la encuesta. Las cifras salen de las mismas
// funciones de la base que Liquidación (casos ENC, sin PRUEBA).
// ====================================================================
const AYUDA = {
  intentos: 'Cada vez que se marcó un número, haya contestado o no.',
  contestadas: 'Llamadas en que alguien contestó (la grabación arranca ahí).',
  efectivas: 'Encuestas completas, guardadas como «Efectiva».',
  contacto: 'Tasa de contacto = contestadas ÷ intentos.',
  efectividad: 'Tasa de efectividad = efectivas ÷ contestadas.',
  rechazo: 'Tasa de rechazo = rechazos ÷ contestadas (contestó y no aceptó).',
  no_contesta: 'No contesta + ocupado + buzón: se vuelven a ofrecer más tarde.',
  fallas: 'Fuera de servicio + número errado.',
  ritmo: 'Efectivas que faltan ÷ días de campo que quedan (sin domingos ni festivos).',
  pagos: 'Efectivas de casos ENC por la tarifa que tenía cada persona cuando la cerró. Igual que en Liquidación.',
  semaforo: 'Cada municipio se compara con lo esperado a hoy: su cuota por la parte del campo que ya pasó. Al día: 90 % o más de lo esperado. En riesgo: 60 a 89 %. Atrasado: menos de 60 %. Por iniciar: todavía no se ha llamado en ese municipio o aún no se espera ninguna efectiva.',
  ganado: 'Sus efectivas por su tarifa. Es lo mismo que verá el supervisor en Liquidación.'
};
const i_ = k => `<span class="ayuda-i" title="${esc(AYUDA[k])}">?</span>`;
const num = n => Number(n || 0).toLocaleString('es-CO');
const pct = (a, b) => b ? Math.round(a / b * 100) + '%' : '—';
const kpi = (et, val, sub = '', ayuda = '', cls = '') => `<div class="kpi ${cls}"><div class="et">${et} ${ayuda ? i_(ayuda) : ''}</div><div class="val">${val}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
const filaBarra = (n, v, max, txt, cls = '') => `<div class="fb"><span class="n" title="${esc(n)}">${esc(n)}</span><span class="t"><i class="${cls}" style="width:${max ? Math.min(100, v / max * 100) : 0}%"></i></span><span class="v">${txt ?? num(v)}</span></div>`;
const filaMeta = (n, v, meta) => `<div class="fb"><span class="n" title="${esc(n)}">${esc(n)}</span><span class="t"><i class="meta" style="width:100%"></i><i class="${meta && v >= meta ? 'ok' : ''}" style="width:${meta ? Math.min(100, v / meta * 100) : 0}%"></i></span><span class="v">${num(v)} / ${num(meta)}</span></div>`;
const COL = { intentos: '#b9d3ea', contestadas: '#4a90d0', efectivas: '#0b3a5a' };
function graficaDias(dias, series) {
  if (!dias.length) return '<p class="nota">Sin llamadas en el rango.</p>';
  const W = 760, H = 230, pl = 34, pb = 24, pt = 8, bruto = Math.max(1, ...dias.map(d => Math.max(...series.map(s => d[s] || 0))));
  const paso = Math.max(1, Math.ceil(bruto / 4)), max = paso * Math.ceil(bruto / paso);
  const g = (W - pl) / dias.length, bw = Math.max(3, Math.min(18, (g - 6) / series.length - 2));
  const y = v => pt + (H - pt - pb) * (1 - v / max);
  let grid = '';
  for (let v = 0; v <= max; v += paso) grid += `<line x1="${pl}" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="#eef2f6"/><text x="${pl - 6}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  const cada = Math.ceil(dias.length / 12);
  const barras = dias.map((d, i) => {
    const x0 = pl + i * g + (g - series.length * (bw + 2)) / 2, f = d.dia.slice(5).split('-').reverse().join('/');
    return series.map((s, j) => { const v = d[s] || 0, yy = y(v), h = Math.max(0, H - pb - yy);
      return `<rect x="${x0 + j * (bw + 2)}" y="${yy}" width="${bw}" height="${h}" rx="${Math.min(3, h / 2)}" fill="${COL[s]}"><title>${f} · ${s}: ${v}</title></rect>`; }).join('') +
      (i % cada === 0 ? `<text x="${pl + i * g + g / 2}" y="${H - 6}" text-anchor="middle">${f}</text>` : '');
  }).join('');
  return `<div class="leyenda">${series.map(s => `<span style="--c:${COL[s]}">${s[0].toUpperCase() + s.slice(1)}</span>`).join('')}</div>
    <svg class="dias" viewBox="0 0 ${W} ${H}" role="img" aria-label="Llamadas por día">${grid}${barras}</svg>`;
}
function rangoTablero() {
  const hoy = hoyBogota(), r = document.querySelector('#tab-rango .activo')?.dataset.r;
  if (!$('tab-desde').value || r) {
    if (r === 'hoy') { $('tab-desde').value = hoy; $('tab-hasta').value = hoy; }
    else if (r === '7') { const d = new Date(hoy + 'T12:00:00'); d.setDate(d.getDate() - 6); $('tab-desde').value = d.toISOString().slice(0, 10); $('tab-hasta').value = hoy; }
    else { $('tab-desde').value = '2026-12-22'; $('tab-hasta').value = hoy; }
  }
  return { p_desde: $('tab-desde').value, p_hasta: $('tab-hasta').value };
}
document.querySelectorAll('#tab-rango button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#tab-rango button').forEach(x => x.classList.toggle('activo', x === b)); cargarTablero();
});
['tab-desde', 'tab-hasta'].forEach(id => $(id).onchange = () => { document.querySelectorAll('#tab-rango button').forEach(x => x.classList.remove('activo')); cargarTablero(); });
$('tab-recargar').onclick = () => cargarTablero();
const horaAct = t => 'Actualizado: ' + new Date(t).toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'medium', timeStyle: 'short' }) + ' (hora de Bogotá)';

async function cargarTablero() {
  if (!S.perfil) return;
  const r = rangoTablero(), sup = S.perfil.rol === 'supervisor';
  $('tab-titulo').textContent = sup ? 'Desempeño del campo' : 'Mi desempeño';
  const [res, filas] = await Promise.all([sup ? sb.rpc('enc_tablero_global', r) : sb.rpc('enc_tablero_mio', r), sup ? sb.rpc('enc_tablero_filas') : sb.rpc('enc_tablero_mis_filas')]);
  const { data, error } = res;
  if (error || filas.error) { $('tab-contenido').innerHTML = `<p class="error">${esc((error || filas.error).message)}</p>`; return; }
  $('tab-actualizado').textContent = horaAct(data.actualizado);
  if (sup) {
    const ids = filas.data.enc || [];
    TG.g = data;
    TG.filas = (filas.data.filas || []).map(a => ({ dia: a[0], h: a[1], mun: a[2], enc: ids[a[3]], res: a[4], con: a[5], dur: a[6], tar: a[7], nc: a[8] }));
    pintarGlobal();
    return;
  }
  $('tab-contenido').innerHTML = (window.TABLERO_EJEMPLO ? '<div class="ejemplo-banda">DATOS DE EJEMPLO para ver el diseño. No son cifras reales.</div>' : '') + htmlMio({ ...data, ...(await paramsCampo()) }, filas.data, true);
  activarTips($('tab-contenido'));
}

function htmlPersona(d, propio) {
  const nc = (d.no_contesta || 0) + (d.ocupado || 0) + (d.buzon || 0), c = d.casos || {};
  const metaTot = (d.municipios || []).reduce((a, m) => a + (m.meta || 0), 0), efTot = (d.municipios || []).reduce((a, m) => a + m.efectivas, 0);
  return `<div class="kpis">
      ${kpi(propio ? 'Lo que lleva ganado' : 'Ganado a la fecha', '$' + num(d.ganado_total), `${num(d.efectivas_total)} efectivas × ${d.tarifa != null ? '$' + num(d.tarifa) : 'sin tarifa'}`, 'ganado', 'destacado')}
      ${kpi('Efectivas', num(d.efectivas), 'en el rango', 'efectivas')}
      ${kpi('Contestadas', num(d.contestadas), `de ${num(d.intentos)} intentos`, 'contestadas')}
      ${kpi('Rechazos', num(d.rechazos), pct(d.rechazos, d.contestadas) + ' de las contestadas', 'rechazo')}
      ${kpi('No contesta', num(nc), `buzón ${num(d.buzon)} · ocupado ${num(d.ocupado)}`, 'no_contesta')}
      ${kpi('Fallas del número', num((d.fuera_servicio || 0) + (d.numero_errado || 0)), `fuera de servicio ${num(d.fuera_servicio)} · errado ${num(d.numero_errado)}`, 'fallas')}
    </div>
    <div class="paneles">
      <div class="panel"><h3>Cumplimiento por municipio</h3><p class="nota">Efectivas frente a la meta de cada municipio asignado. ${metaTot ? `Total: ${num(efTot)} de ${num(metaTot)} (${pct(efTot, metaTot)}).` : ''}</p>
        <div class="filas-barra">${(d.municipios || []).map(m => filaMeta(m.municipio, m.efectivas, m.meta)).join('') || '<p class="nota">Sin municipios asignados.</p>'}</div></div>
      <div class="panel"><h3>Mis casos</h3><p class="nota">${num(c.asignados)} casos asignados.</p>
        <div class="filas-barra">${filaBarra('Sin llamar', c.pendientes, c.asignados)}${filaBarra('En gestión', c.en_gestion, c.asignados)}${filaBarra('Efectivas', c.efectivas, c.asignados, null, 'ok')}${filaBarra('Cerrados', c.cerrados, c.asignados)}</div></div>
      <div class="panel"><h3>Tasas</h3><p class="nota">Pase el cursor por el «?» para ver cómo se calcula cada una.</p>
        <div class="filas-barra embudo">${filaBarra('Contacto', d.contestadas, d.intentos, pct(d.contestadas, d.intentos))}${filaBarra('Efectividad', d.efectivas, d.contestadas, pct(d.efectivas, d.contestadas), 'ok')}${filaBarra('Rechazo', d.rechazos, d.contestadas, pct(d.rechazos, d.contestadas), 'meta')}</div>
        <p class="nota" style="margin-top:.8rem">${i_('contacto')} contacto · ${i_('efectividad')} efectividad · ${i_('rechazo')} rechazo · Duración promedio de una efectiva: <b>${fmtDur(d.dur_efectiva) || '—'}</b></p></div>
    </div>
    <div class="panel"><h3>Por día</h3>${graficaDias(d.por_dia || [], ['intentos', 'contestadas', 'efectivas'])}</div>`;
}

// ---------- Tablero global del supervisor (v5, interactivo con filtros cruzados) ----------
const INICIO_CAMPO = '2026-12-23'; // arranque del campo con los encuestadores; lo del piloto (22-dic) cuenta en el primer día
function diasHabiles(desde, hasta, festivos, domingos) {
  const out = [], f = new Set(festivos || []);
  for (let d = new Date(desde + 'T12:00:00'); d <= new Date(hasta + 'T12:00:00'); d.setDate(d.getDate() + 1)) {
    const s = d.toISOString().slice(0, 10);
    if ((domingos || d.getDay() !== 0) && !f.has(s)) out.push(s);
  }
  return out;
}
const horaBogota = () => Number(new Date().toLocaleString('en-US', { timeZone: 'America/Bogota', hour: 'numeric', hour12: false }));
// Fracción del campo transcurrida (0–1): días hábiles cumplidos + la parte de hoy entre 8 a. m. y 6 p. m.
function avanceTiempo(d) {
  if (!d.fecha_fin) return null;
  const dias = diasHabiles(d.fecha_inicio || INICIO_CAMPO, d.fecha_fin, d.festivos, d.trabaja_domingos);
  if (!dias.length) return null;
  const hoy = hoyBogota();
  const antes = dias.filter(x => x < hoy).length, hoyHabil = dias.includes(hoy) ? Math.min(1, Math.max(0, (horaBogota() - 8) / 10)) : 0;
  return { dias, frac: Math.min(1, (antes + hoyHabil) / dias.length), total: dias.length, transcurridos: antes + hoyHabil };
}
const ESTADOS = {
  cumplida: { t: 'Cumplida', i: '✔', c: 'st-ok', f: '#0f6f66' },
  aldia: { t: 'Al día', i: '●', c: 'st-ok', f: '#86cdc1' },
  riesgo: { t: 'En riesgo', i: '▲', c: 'st-warn', f: '#f5bd8a' },
  atrasado: { t: 'Atrasado', i: '■', c: 'st-crit', f: '#ec9a9a' },
  inicio: { t: 'Por iniciar', i: '○', c: 'st-neutro', f: '#e4e9ee' }
};
const ORDEN_EST = ['cumplida', 'aldia', 'riesgo', 'atrasado', 'inicio'];
function estadoMun(ef, cuota, frac, intentos) {
  if (!cuota) return 'inicio';
  if (!ef && !intentos) return 'inicio'; // sin ninguna llamada todavía: no se marca en rojo
  if (ef >= cuota) return 'cumplida';
  const esp = cuota * (frac ?? 0);
  if (esp < 1) return ef > 0 ? 'aldia' : 'inicio';
  const r = ef / esp;
  return r >= 0.9 ? 'aldia' : r >= 0.6 ? 'riesgo' : 'atrasado';
}
const pill = k => `<span class="pill ${ESTADOS[k].c}"><b aria-hidden="true">${ESTADOS[k].i}</b>${ESTADOS[k].t}</span>`;
const chip = t => `<span class="chip">${t}</span>`;
const fDia = s => s.slice(8, 10) + '/' + s.slice(5, 7);
const corto = n => n.replace('San Vicente Ferrer', 'San Vicente').replace('Carmen de Viboral', 'El Carmen');

// ----- Datos y filtros -----
const TG = { g: null, filas: [], cargado: 0 };
const FT = { mun: null, enc: null, hora: null, flujo: null };
const SIN_CONTACTO = ['no_contesta', 'buzon', 'ocupado', 'fuera_de_servicio', 'numero_errado'];
const CAT = {
  contestadas: 'Contestadas', sin_contacto: 'Sin contacto', efectiva: 'Efectivas', rechazo: 'Rechazos', otras_con: 'Otras contestadas',
  no_contesta: 'No contesta', buzon: 'Buzón / apagado', ocupado: 'Ocupado', fuera_de_servicio: 'Fuera de servicio', numero_errado: 'Número errado', otros_sin: 'Otros sin contacto'
};
const cat = r => r.con ? (r.res === 'efectiva' ? 'efectiva' : r.res === 'rechazo' ? 'rechazo' : 'otras_con') : (SIN_CONTACTO.includes(r.res) ? r.res : 'otros_sin');
const enFlujo = (r, f) => f === 'contestadas' ? r.con : f === 'sin_contacto' ? !r.con : cat(r) === f;
function filtrar({ rango = false, sin = null } = {}) {
  const { p_desde, p_hasta } = rangoTablero();
  return TG.filas.filter(r => (!rango || (r.dia >= p_desde && r.dia <= p_hasta))
    && (sin === 'mun' || !FT.mun || r.mun === FT.mun)
    && (sin === 'enc' || !FT.enc || r.enc === FT.enc)
    && (sin === 'hora' || !FT.hora || (r.h === FT.hora.h && (!FT.hora.dia || r.dia === FT.hora.dia)))
    && (sin === 'flujo' || !FT.flujo || enFlujo(r, FT.flujo)));
}
function agg(rows) {
  const a = { intentos: rows.length, contestadas: 0, efectivas: 0, rechazos: 0, pagos: 0, sin_tarifa: 0, no_coincide: 0, durEf: 0, cats: {} };
  Object.keys(CAT).forEach(k => a.cats[k] = 0);
  rows.forEach(r => {
    if (r.con) a.contestadas++;
    if (r.res === 'efectiva') { a.efectivas++; a.durEf += r.dur || 0; if (r.tar == null) a.sin_tarifa++; else a.pagos += Number(r.tar); if (r.nc) a.no_coincide++; }
    if (r.res === 'rechazo') a.rechazos++;
    a.cats[cat(r)]++;
  });
  a.dur_efectiva = a.efectivas ? Math.round(a.durEf / a.efectivas) : null;
  return a;
}
const hayFiltro = () => !!(FT.mun || FT.enc || FT.hora || FT.flujo);
const modoMeta = () => !FT.enc && !FT.hora && (!FT.flujo || FT.flujo === 'efectiva');
const medida = rows => FT.flujo && FT.flujo !== 'efectiva' ? rows.length : rows.filter(r => r.res === 'efectiva').length;
const nombreMedida = () => FT.flujo && FT.flujo !== 'efectiva' ? CAT[FT.flujo] : 'Efectivas';
const nombreEnc = id => ((TG.g.encuestadores || []).find(e => e.id === id) || {}).nombre || 'Encuestador';

// ----- Componentes -----
function mapaMunicipios(datos, conteo) {
  const por = Object.fromEntries(datos.map(m => [m.municipio, m]));
  const max = Math.max(1, ...datos.map(m => m.valor || 0));
  const M = MAPA.municipios, pad = 8;
  const formas = Object.entries(M).map(([n, g]) => {
    const m = por[n] || { municipio: n, efectivas: 0, cuota: 0, intentos: 0, valor: 0, est: 'inicio' };
    const fill = conteo ? (m.valor ? `rgba(18,134,122,${(0.18 + 0.82 * m.valor / max).toFixed(2)})` : '#e4e9ee') : ESTADOS[m.est].f;
    const tip = conteo ? `<b>${esc(n)}</b><br>${esc(nombreMedida())}: ${num(m.valor)}` : `<b>${esc(n)}</b><br>${num(m.efectivas)} de ${num(m.cuota)} efectivas (${pct(m.efectivas, m.cuota)})<br>${num(m.intentos)} intentos · ${ESTADOS[m.est].t}`;
    return `<path d="${g.d}" fill="${fill}" class="${FT.mun && FT.mun !== n ? 'tenue' : ''}${FT.mun === n ? ' activo' : ''}" data-f-mun="${esc(n)}" data-tip="${esc(tip + '<br><i>Toque para filtrar</i>')}"/>`;
  }).join('');
  const etiquetas = Object.entries(M).map(([n, g]) => `<text x="${g.x}" y="${g.y + 3}" class="${g.a < 2500 ? 'peq' : ''}">${esc(corto(n))}</text>`).join('');
  return `<div class="mapa-caja" data-tip-caja><svg class="mapa" viewBox="${-pad} ${-pad} ${MAPA.w + 2 * pad} ${MAPA.h + 2 * pad}" role="img" aria-label="Mapa de los 26 municipios de CORNARE">
      <g class="vecinos">${MAPA.vecinos.map(d => `<path d="${d}"/>`).join('')}</g><g class="muns">${formas}</g><g class="etq">${etiquetas}</g></svg>
    <div class="mapa-tip" hidden></div></div>`;
}
function curvaAvance(efPorDia, t, meta, conEsperado) {
  if (!t) return '<p class="nota">Defina la fecha final del campo.</p>';
  const n = t.dias.length, hoy = hoyBogota(), porDia = {};
  efPorDia.forEach(([dia, v]) => { const dd = t.dias.find(x => x >= dia) || t.dias[n - 1]; porDia[dd] = (porDia[dd] || 0) + v; });
  let s = 0; const acum = [];
  t.dias.forEach((dd, i) => { if (dd > hoy) return; s += porDia[dd] || 0; acum.push([dd === hoy ? i + Math.max(0.15, Math.min(1, (horaBogota() - 8) / 10)) : i + 1, s]); });
  const tope = conEsperado ? meta : Math.max(4, Math.ceil(s * 1.25));
  const W = 520, H = 230, pl = 36, pr = 64, pt = 14, pb = 26;
  const x = i => pl + (W - pl - pr) * (i / n), y = v => pt + (H - pt - pb) * (1 - v / tope);
  const pts = [[x(0), y(0)], ...acum.map(([i, v]) => [x(i), y(v)])], ult = pts[pts.length - 1];
  const area = `M${pts.map(p => p.join(',')).join('L')}L${ult[0]},${y(0)}L${x(0)},${y(0)}Z`;
  const ejeY = [0, tope / 2, tope].map(v => `<line x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}" class="g"/><text x="${pl - 6}" y="${y(v) + 4}" text-anchor="end">${num(Math.round(v))}</text>`).join('');
  const marcas = t.dias.map((dd, i) => (i % Math.ceil(n / 6) === 0 || i === n - 1) ? `<text x="${x(i + 0.5)}" y="${H - 8}" text-anchor="middle">${fDia(dd)}</text>` : '').join('');
  const espHoy = Math.round(meta * t.frac);
  return `<svg class="curva" viewBox="0 0 ${W} ${H}" role="img" aria-label="Acumulado frente a lo esperado">
      ${ejeY}${marcas}
      ${conEsperado ? `<line x1="${x(0)}" y1="${y(0)}" x2="${x(n)}" y2="${y(meta)}" class="esperado"/><text x="${x(n) + 6}" y="${y(meta) + 4}" class="et-esp">Meta ${num(meta)}</text>` : ''}
      <path d="${area}" class="logrado-area"/><polyline points="${pts.map(p => p.join(',')).join(' ')}" class="logrado"/>
      <circle cx="${ult[0]}" cy="${ult[1]}" r="4.5" class="punto"/>
      <text x="${pl + 10}" y="${pt + 14}" class="et-log">Hoy: ${num(s)} ${conEsperado ? 'logradas' : esc(nombreMedida().toLowerCase())}</text>
      ${conEsperado ? `<text x="${pl + 10}" y="${pt + 30}" class="et-esp2">${num(espHoy)} esperadas a esta hora</text>` : ''}
    </svg>
    <div class="leyenda-linea"><span class="l-log">${conEsperado ? 'Logrado, acumulado' : esc(nombreMedida()) + ', acumulado'}</span>${conEsperado ? `<span class="l-esp">Ritmo esperado hasta el ${fDia(t.dias[n - 1])}</span>` : '<span class="sin-linea">La línea de lo esperado aplica al total o a un municipio.</span>'}</div>`;
}
function flujoLlamadas(a) {
  const I = a.intentos;
  if (!I) return '<p class="nota">No hay llamadas con estos filtros.</p>';
  const C = a.contestadas, c = a.cats;
  const destC = ['efectiva', 'rechazo', 'otras_con'].filter(k => c[k]).map(k => [k, c[k]]);
  const destN = ['no_contesta', 'buzon', 'ocupado', 'fuera_de_servicio', 'numero_errado', 'otros_sin'].filter(k => c[k]).map(k => [k, c[k]]).sort((p, q) => q[1] - p[1]);
  const W = 1000, H = 300, nw = 12, gap = 10, top = 8, x0 = 150, x1 = 520, x2 = 800;
  const k = (H - top * 2 - gap) / I, hMin = v => Math.max(v ? 2 : 0, v * k);
  const yI = top, hI = Math.max(2, I * k), hC = hMin(C), hN = hMin(I - C), yC = top, yN = top + hC + (hC ? gap : 0);
  const altoDer = [...destC, ...destN].reduce((s, x) => s + hMin(x[1]), 0);
  const gapD = Math.max(4, Math.min(14, (H - top * 2 - altoDer) / Math.max(1, destC.length + destN.length - 1)));
  let yy = top; const nd = [];
  destC.forEach(([k2, v]) => { nd.push({ k: k2, v, de: 'C', y: yy, h: hMin(v) }); yy += hMin(v) + gapD; });
  if (destC.length) yy += gapD * 0.6;
  destN.forEach(([k2, v]) => { nd.push({ k: k2, v, de: 'N', y: yy, h: hMin(v) }); yy += hMin(v) + gapD; });
  const sel = f => FT.flujo ? (FT.flujo === f ? ' activo' : ' tenue') : '';
  const banda = (xa, ya, ha, xb, yb, hb, cls, f, tip) => { const m = (xa + xb) / 2;
    return `<path class="flujo ${cls}${sel(f)}" data-f-flujo="${f}" data-tip="${esc(tip + '<br><i>Toque para filtrar</i>')}" d="M${xa},${ya}C${m},${ya} ${m},${yb} ${xb},${yb}L${xb},${yb + hb}C${m},${yb + hb} ${m},${ya + ha} ${xa},${ya + ha}Z"/>`; };
  let out = '';
  if (C) out += banda(x0 + nw, yI, hC, x1, yC, hC, 'co', 'contestadas', `<b>Contestadas</b><br>${num(C)} de ${num(I)} intentos (${pct(C, I)})`);
  if (I - C) out += banda(x0 + nw, yI + hC, hN, x1, yN, hN, 'nc', 'sin_contacto', `<b>Sin contacto</b><br>${num(I - C)} de ${num(I)} intentos (${pct(I - C, I)})`);
  let oC = 0, oN = 0;
  const clsD = { efectiva: 'ef', rechazo: 're', otras_con: 'ot' };
  nd.forEach(n => {
    if (n.de === 'C') { out += banda(x1 + nw, yC + oC, n.h, x2, n.y, n.h, clsD[n.k], n.k, `<b>${CAT[n.k]}</b><br>${num(n.v)} · ${pct(n.v, C)} de las contestadas`); oC += n.h; }
    else { out += banda(x1 + nw, yN + oN, n.h, x2, n.y, n.h, 'nc', n.k, `<b>${CAT[n.k]}</b><br>${num(n.v)} · ${pct(n.v, I)} de los intentos`); oN += n.h; }
  });
  const nodo = (x, y, h, cls, f) => `<rect x="${x}" y="${y}" width="${nw}" height="${Math.max(2, h)}" rx="2" class="nodo ${cls}"${f ? ` data-f-flujo="${f}"` : ''}/>`;
  out += nodo(x0, yI, hI, 'in') + (hC ? nodo(x1, yC, hC, 'co', 'contestadas') : '') + (hN ? nodo(x1, yN, hN, 'nc', 'sin_contacto') : '');
  nd.forEach(n => out += nodo(x2, n.y, n.h, clsD[n.k] || 'nc', n.k));
  const et = (x, y, t1, t2, anc, cls = '', f = '') => `<text x="${x}" y="${y}" text-anchor="${anc}" class="${cls}"${f ? ` data-f-flujo="${f}"` : ''}><tspan class="n">${t1}</tspan>${t2 ? `<tspan class="v" dx="6">${t2}</tspan>` : ''}</text>`;
  out += et(x0 - 10, yI + hI / 2 - 12, 'Intentos', '', 'end', 'grande') + `<text x="${x0 - 10}" y="${yI + hI / 2 + 18}" text-anchor="end" class="cifra-n">${num(I)}</text>`;
  if (hC) out += et(x1 - 10, Math.max(yC + 14, yC + hC / 2 + 4), 'Contestadas', `${num(C)} · ${pct(C, I)}`, 'end', 'medio', 'contestadas');
  if (hN) out += et(x1 - 10, yN + Math.max(14, hN / 2 + 4), 'Sin contacto', `${num(I - C)} · ${pct(I - C, I)}`, 'end', 'medio', 'sin_contacto');
  let yEt = -Infinity;
  nd.forEach(n => { const ye = Math.max(n.y + n.h / 2 + 4, yEt + 17); yEt = ye; out += et(x2 + nw + 8, ye, CAT[n.k], num(n.v), 'start', n.k === 'efectiva' ? 'fuerte' : '', n.k); });
  return `<div class="mapa-caja" data-tip-caja><svg class="sankey" viewBox="0 0 ${W} ${Math.max(H, yy + top, yEt + 8)}" role="img" aria-label="Flujo de las llamadas">${out}</svg><div class="mapa-tip" hidden></div></div>`;
}
function calorHoras(rows) {
  if (!rows.length) return '<p class="nota">No hay llamadas con estos filtros.</p>';
  const dias = [...new Set(rows.map(r => r.dia))].sort().slice(-10);
  const hs = []; for (let h = 7; h <= 20; h++) hs.push(h);
  const celdas = {}; const tot = {};
  rows.forEach(r => { const k = r.dia + '|' + r.h; (celdas[k] = celdas[k] || { i: 0, c: 0, e: 0 }); celdas[k].i++; if (r.con) celdas[k].c++; if (r.res === 'efectiva') celdas[k].e++;
    (tot[r.h] = tot[r.h] || { i: 0, c: 0, e: 0 }); tot[r.h].i++; if (r.con) tot[r.h].c++; if (r.res === 'efectiva') tot[r.h].e++; });
  const color = q => `rgba(18,134,122,${(0.12 + 0.88 * Math.min(1, q / 0.5)).toFixed(2)})`;
  const activa = (dia, h) => FT.hora && FT.hora.h === h && (FT.hora.dia || null) === (dia || null);
  const celda = (x, dia, h, lab) => x && x.i ? `<td data-f-hora="${h}" data-f-dia="${dia || ''}" class="${FT.hora ? (activa(dia, h) ? 'activo' : 'tenue') : ''}" data-tip="${esc(`<b>${lab}, ${h}:00</b><br>${num(x.c)} de ${num(x.i)} contestadas (${pct(x.c, x.i)})<br>${num(x.e)} efectivas<br><i>Toque para filtrar</i>`)}" style="background:${color(x.c / x.i)};color:${x.c / x.i > 0.3 ? '#fff' : '#14273D'}">${Math.round(x.c / x.i * 100)}</td>` : '<td class="vacia"></td>';
  return `<div class="mapa-caja" data-tip-caja><div style="overflow-x:auto"><table class="calor"><thead><tr><th></th>${hs.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>
      ${dias.map(dd => `<tr><th>${fDia(dd)}</th>${hs.map(h => celda(celdas[dd + '|' + h], dd, h, fDia(dd))).join('')}</tr>`).join('')}
      <tr class="total"><th>Todos</th>${hs.map(h => celda(tot[h], null, h, 'Todos los días')).join('')}</tr>
    </tbody></table></div><div class="mapa-tip" hidden></div></div>
    <div class="escala"><span>% que contesta</span><i></i><span>0</span><span>50 o más</span></div>`;
}
const sparkline = serie => {
  if (!serie.length || !serie.some(v => v)) return '<span class="spark-vacia">—</span>';
  const W = 90, H = 24, max = Math.max(1, ...serie), x = i => serie.length === 1 ? W / 2 : 2 + (W - 4) * i / (serie.length - 1), y = v => H - 3 - (H - 6) * v / max;
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" aria-hidden="true"><polyline points="${serie.map((v, i) => `${x(i)},${y(v)}`).join(' ')}"/><circle cx="${x(serie.length - 1)}" cy="${y(serie[serie.length - 1])}" r="2.5"/></svg>`;
};
function barraFiltros() {
  if (!hayFiltro()) return '<p class="pista-filtro">Consejo: toque un municipio, una hora, una corriente del flujo o un encuestador para filtrar todo el tablero.</p>';
  const c = [];
  if (FT.mun) c.push(['mun', 'Municipio: ' + FT.mun]);
  if (FT.enc) c.push(['enc', 'Encuestador: ' + nombreEnc(FT.enc)]);
  if (FT.hora) c.push(['hora', `Hora: ${FT.hora.h}:00${FT.hora.dia ? ' del ' + fDia(FT.hora.dia) : ''}`]);
  if (FT.flujo) c.push(['flujo', 'Resultado: ' + CAT[FT.flujo]]);
  return `<div class="barra-filtros"><span>Filtrando por</span>${c.map(([k, t]) => `<button class="filtro-activo" data-quitar="${k}" title="Quitar este filtro">${esc(t)} <b aria-hidden="true">✕</b></button>`).join('')}<button class="volver-general" data-quitar="todo">↺ Volver al general</button></div>`;
}

function htmlGlobal() {
  const g = TG.g, t = avanceTiempo(g), frac = t ? t.frac : null;
  const cuotas = Object.fromEntries((g.municipios || []).map(m => [m.municipio, m.cuota || 0]));
  const metaG = g.meta_total || 800;
  const mm = modoMeta(), meta = FT.mun ? (cuotas[FT.mun] || 0) : metaG;
  const todo = filtrar(), rango = filtrar({ rango: true }), A = agg(todo), R = agg(rango);
  const ef = mm ? A.efectivas : medida(todo);
  const esperado = mm && frac != null && meta ? Math.round(meta * frac) : null;
  const faltan = Math.max(0, meta - ef), ritmo = mm && g.dias_restantes ? Math.ceil(faltan / g.dias_restantes) : null;
  const promedio = t && t.transcurridos >= 0.5 ? ef / t.transcurridos : null;
  const fFin = g.fecha_fin ? new Date(g.fecha_fin + 'T12:00:00').toLocaleDateString('es-CO', { day: 'numeric', month: 'short' }) : '—';
  const dif = esperado != null ? ef - esperado : null;
  // Municipios (sin el filtro de municipio, para poder elegir otro)
  const rowsMun = filtrar({ sin: 'mun' });
  const porMun = {}; rowsMun.forEach(r => { const m = porMun[r.mun] = porMun[r.mun] || { i: 0, e: 0, v: [] }; m.i++; if (r.res === 'efectiva') m.e++; m.v.push(r); });
  const munis = Object.keys(cuotas).concat(Object.keys(porMun).filter(k => !(k in cuotas) && k !== 'Sin reporte')).map(n => {
    const p = porMun[n] || { i: 0, e: 0, v: [] };
    return { municipio: n, cuota: cuotas[n] || 0, intentos: p.i, efectivas: p.e, valor: medida(p.v), est: estadoMun(p.e, cuotas[n] || 0, frac, p.i) };
  });
  const cuenta = k => munis.filter(m => m.est === k).length;
  // Encuestadores (sin su propio filtro), en el rango
  const rowsEnc = filtrar({ rango: true, sin: 'enc' });
  const { p_desde, p_hasta } = rangoTablero(), diasR = diasHabiles(p_desde, p_hasta, g.festivos, true).slice(-14);
  const encs = (g.encuestadores || []).map(e => { const v = rowsEnc.filter(r => r.enc === e.id), a = agg(v);
    return { ...e, a, serie: diasR.map(dd => v.filter(r => r.dia === dd && r.res === 'efectiva').length) }; })
    .sort((p, q) => q.a.efectivas - p.a.efectivas || q.a.intentos - p.a.intentos);
  const totEnc = agg(rowsEnc);
  // Acumulado por día de la medida, todo el campo
  const porDia = {}; todo.forEach(r => { if (!FT.flujo || FT.flujo === 'efectiva' ? r.res === 'efectiva' : true) porDia[r.dia] = (porDia[r.dia] || 0) + 1; });
  const ctxMeta = FT.mun ? `cuota de ${esc(FT.mun)}` : 'meta del estudio';
  const noAplica = '<p class="nota">No aplica con este filtro: la meta es del estudio y de cada municipio.</p>';
  const lista = mm ? munis.filter(m => m.est === 'atrasado' || m.est === 'riesgo').sort((p, q) => (p.efectivas / (p.cuota * (frac || 1))) - (q.efectivas / (q.cuota * (frac || 1))) || q.cuota - p.cuota).slice(0, 6) : munis.filter(m => m.valor).sort((p, q) => q.valor - p.valor).slice(0, 6);
  return barraFiltros() + `<div class="g-fila g-kpis">
      <section class="panel c-meta"><h3>${mm ? (FT.mun ? 'Avance de la cuota' : 'Avance de la meta') : esc(nombreMedida())} ${chip('Todo el campo')}</h3>
        ${mm ? `<div class="cifra"><b>${num(ef)}</b> <span>de ${num(meta)} efectivas</span><em>${pct(ef, meta)}</em></div>
        <div class="barra-avance" role="img" aria-label="${num(ef)} de ${num(meta)}"><i style="width:${meta ? Math.min(100, ef / meta * 100) : 0}%"></i>${esperado != null ? `<b class="marca" style="left:${Math.min(100, frac * 100)}%"></b>` : ''}</div>
        <p class="nota">${dif == null ? '' : dif >= 0 ? `<span class="bien">▲ ${num(dif)} por encima</span> de lo esperado a hoy (${num(esperado)})` : `<span class="mal">▼ ${num(-dif)} por debajo</span> de lo esperado a hoy (${num(esperado)}), ${ctxMeta}`}</p>`
        : `<div class="cifra"><b>${num(ef)}</b><span>con estos filtros</span></div>${noAplica}`}</section>
      <section class="panel"><h3>Ritmo ${i_('ritmo')}</h3>
        ${ritmo != null ? `<div class="cifra"><b>${ritmo}</b><span>efectivas/día<br>necesarias</span></div>
        <p class="nota">Actual: <b>${promedio == null ? '—' : promedio.toFixed(1).replace('.', ',')}</b>/día · quedan <b>${g.dias_restantes ?? '—'}</b> días hasta el ${fFin}</p>` : `<div class="cifra"><b>${promedio == null ? '—' : promedio.toFixed(1).replace('.', ',')}</b><span>por día, en promedio</span></div>${noAplica}`}</section>
      <section class="panel"><h3>Contacto ${i_('contacto')}</h3>
        <div class="cifra"><b>${pct(R.contestadas, R.intentos)}</b><span>contesta</span></div>
        <p class="nota"><b>${num(R.contestadas)}</b> de ${num(R.intentos)} intentos, en el rango</p></section>
      <section class="panel"><h3>Efectividad ${i_('efectividad')}</h3>
        <div class="cifra"><b>${pct(R.efectivas, R.contestadas)}</b><span>de las contestadas</span></div>
        <p class="nota"><b>${num(R.efectivas)}</b> efectivas · rechazo ${pct(R.rechazos, R.contestadas)}, en el rango</p></section>
      <section class="panel"><h3>Pagos ${i_('pagos')}</h3>
        <div class="cifra"><b class="din">$${num(A.pagos)}</b></div>
        <p class="nota">Comprometidos a la fecha${hayFiltro() ? ', con estos filtros' : ''}${A.sin_tarifa ? ` · <span class="error">${A.sin_tarifa} sin tarifa</span>` : ''}</p></section>
    </div>
    <div class="g-fila g-mapa">
      <section class="panel p-mapa"><div class="cab-mapa"><div><h3>Mapa de campo · Oriente antioqueño ${chip('Todo el campo')}</h3>
          <p class="nota">${mm ? 'Cada municipio frente a lo esperado a hoy.' : `${esc(nombreMedida())} por municipio con estos filtros. Más oscuro: más.`} Toque un municipio para filtrar.</p></div>
          ${mm ? `<ul class="semaforo-h">${ORDEN_EST.map(k => `<li title="${esc(AYUDA.semaforo)}"><i style="background:${ESTADOS[k].f}"></i>${ESTADOS[k].t}<b>${cuenta(k)}</b></li>`).join('')}</ul>` : ''}</div>
        ${mapaMunicipios(munis, !mm)}
        <p class="fuente">Límites municipales: DANE. Cuotas proporcionales a la población.</p></section>
      <div class="col-der">
        <section class="panel"><h3>Avance acumulado ${chip('Todo el campo')}</h3><p class="nota">${mm ? `Efectivas día a día frente al ritmo que lleva a la ${ctxMeta}.` : `${esc(nombreMedida())} acumuladas día a día.`}</p>${curvaAvance(Object.entries(porDia), t, meta, mm && meta > 0)}</section>
        <section class="panel"><h3>${mm ? 'Municipios que requieren atención' : 'Municipios con más ' + esc(nombreMedida().toLowerCase())}</h3><p class="nota">${mm ? 'Los más atrasados frente a lo esperado, con su cuota.' : 'Con los filtros activos.'} Toque uno para filtrar.</p>
          ${lista.length ? `<ul class="atencion">${lista.map(m => `<li data-f-mun="${esc(m.municipio)}" class="${FT.mun === m.municipio ? 'activo' : ''}"><span>${esc(m.municipio)}</span>${mm ? `<span class="mbar"><i style="width:${Math.min(100, m.efectivas / m.cuota * 100)}%"></i>${frac != null ? `<b style="left:${frac * 100}%"></b>` : ''}</span><span class="v">${num(m.efectivas)}/${num(m.cuota)}</span>${pill(m.est)}` : `<span></span><span class="v">${num(m.valor)}</span><span></span>`}</li>`).join('')}</ul>` : `<p class="nota bien">${mm ? 'Ningún municipio está atrasado.' : 'Sin datos con estos filtros.'}</p>`}
        </section>
        <section class="panel"><h3>Cuándo contesta la gente ${chip('Rango')}</h3><p class="nota">Porcentaje de intentos contestados por día y hora. Toque una celda para filtrar esa hora.</p>${calorHoras(filtrar({ rango: true, sin: 'hora' }))}</section>
      </div>
    </div>
    <section class="panel g-flujo"><h3>Flujo de las llamadas ${chip('Rango')}</h3><p class="nota">Qué pasa con cada número marcado; el grosor es la cantidad de intentos. Toque una corriente para filtrar por ese resultado.</p>${flujoLlamadas(agg(filtrar({ rango: true, sin: 'flujo' })))}</section>
    <section class="panel g-munis"><h3>Municipios${mm ? ': efectivas frente a la cuota' : ''} ${chip('Todo el campo')}</h3><p class="nota">${mm ? 'La raya naranja marca lo esperado a hoy. ' : ''}Toque una fila para filtrar.</p>
      <div class="tabla-mun"><table class="tabla-tab"><thead><tr><th>Municipio</th><th class="num">Intentos</th><th class="num">${mm ? 'Efectivas' : esc(nombreMedida())}</th>${mm ? '<th class="barra-col">Cuota</th><th>Estado</th>' : ''}</tr></thead><tbody>
      ${munis.sort((p, q) => mm ? q.cuota - p.cuota : q.valor - p.valor || q.cuota - p.cuota).map(m => `<tr data-f-mun="${esc(m.municipio)}" class="${FT.mun === m.municipio ? 'activo' : FT.mun ? 'tenue' : ''}"><td>${esc(m.municipio)}</td><td class="num">${num(m.intentos)}</td>
        ${mm ? `<td class="num"><b>${num(m.efectivas)}</b> / ${num(m.cuota)}</td><td class="barra-col"><span class="mbar"><i style="width:${m.cuota ? Math.min(100, m.efectivas / m.cuota * 100) : 0}%"></i>${frac != null && m.cuota ? `<b style="left:${frac * 100}%"></b>` : ''}</span><small>${pct(m.efectivas, m.cuota)}</small></td><td>${pill(m.est)}</td>` : `<td class="num"><b>${num(m.valor)}</b></td>`}</tr>`).join('')}
      </tbody></table></div></section>
    <section class="panel g-enc"><h3>Rendimiento de encuestadores ${chip('Rango')}</h3><p class="nota">Toque una fila para filtrar el tablero por esa persona; con «Ver» abre su tablero personal.</p>
      <div style="overflow-x:auto"><table class="tabla-tab"><thead><tr><th>Nombre</th><th>Efectivas por día</th><th class="num">Intentos</th><th class="num">Contacto</th><th class="num">Efectivas</th><th class="num">Efectividad</th><th class="num">Rechazos</th><th class="num">Pago</th><th>Estado</th><th></th></tr></thead><tbody>
      ${encs.map(e => `<tr data-f-enc="${e.id}" class="${FT.enc === e.id ? 'activo' : FT.enc ? 'tenue' : ''}"><td>${esc(e.nombre)}</td><td>${sparkline(e.serie)}</td><td class="num">${num(e.a.intentos)}</td><td class="num">${pct(e.a.contestadas, e.a.intentos)}</td><td class="num"><b>${num(e.a.efectivas)}</b></td><td class="num">${pct(e.a.efectivas, e.a.contestadas)}</td><td class="num">${num(e.a.rechazos)}</td><td class="num">${e.tarifa == null && e.a.efectivas ? '<span class="error">sin tarifa</span>' : '$' + num(e.a.pagos)}</td>
        <td>${!e.activo ? '<span class="pill st-neutro">Inactivo</span>' : e.a.intentos ? '<span class="pill st-ok"><b aria-hidden="true">●</b>Llamando</span>' : '<span class="pill st-neutro"><b aria-hidden="true">○</b>Sin llamadas</span>'}</td>
        <td><button class="ver-persona" data-persona="${e.id}" data-nombre="${esc(e.nombre)}">Ver ↗</button></td></tr>`).join('') || '<tr><td colspan="10" class="nota">Aún no hay encuestadores.</td></tr>'}
      </tbody>${encs.length ? `<tfoot><tr><td>Total</td><td></td><td class="num">${num(totEnc.intentos)}</td><td class="num">${pct(totEnc.contestadas, totEnc.intentos)}</td><td class="num">${num(totEnc.efectivas)}</td><td class="num">${pct(totEnc.efectivas, totEnc.contestadas)}</td><td class="num">${num(totEnc.rechazos)}</td><td class="num">$${num(totEnc.pagos)}</td><td></td><td></td></tr></tfoot>` : ''}</table></div>
      <p class="nota" style="margin-top:.6rem">Duración media de una efectiva: <b>${fmtDur(R.dur_efectiva) || '—'}</b>${R.no_coincide ? ` · <span class="error">${num(R.no_coincide)} efectivas marcadas «No coincide» en la revisión</span>` : ''}</p></section>
    <details class="ajustes-meta panel"><summary>Ajustar meta, fecha final y festivos</summary>
      <div class="filtros"><label>Meta <input type="number" id="meta-total" value="${metaG}" min="1" style="width:6rem"></label>
        <label>Último día de campo <input type="date" id="meta-fin" value="${esc(g.fecha_fin || '')}"></label>
        <label>Festivos <input id="meta-festivos" value="${esc((g.festivos || []).join(', '))}" size="26" title="Fechas AAAA-MM-DD separadas por coma"></label>
        <button id="meta-guardar" class="primario">Guardar</button></div></details>`;
}
function pintarGlobal() {
  const raiz = $('tab-contenido'), y = window.scrollY;
  raiz.innerHTML = (window.TABLERO_EJEMPLO ? '<div class="ejemplo-banda">DATOS DE EJEMPLO para ver el diseño. No son cifras reales.</div>' : '') + htmlGlobal();
  window.scrollTo(0, y);
  const bf = raiz.querySelector('.barra-filtros'), cab = document.querySelector('#app > header');
  if (bf && cab) bf.style.top = (cab.offsetHeight + 6) + 'px';
  raiz.querySelectorAll('[data-tip-caja]').forEach(caja => {
    const tip = caja.querySelector('.mapa-tip'); if (!tip) return;
    caja.querySelectorAll('[data-tip]').forEach(el => {
      el.onmousemove = e => { const r = caja.getBoundingClientRect(); tip.innerHTML = el.dataset.tip; tip.hidden = false;
        tip.style.left = Math.max(0, Math.min(r.width - 200, e.clientX - r.left + 14)) + 'px'; tip.style.top = (e.clientY - r.top + 14) + 'px'; el.classList.add('sel'); };
      el.onmouseleave = () => { tip.hidden = true; el.classList.remove('sel'); };
    });
  });
  const alternar = (k, v, igual) => { FT[k] = igual ? null : v; pintarGlobal(); };
  raiz.querySelectorAll('[data-f-mun]').forEach(el => el.onclick = () => alternar('mun', el.dataset.fMun, FT.mun === el.dataset.fMun));
  raiz.querySelectorAll('[data-f-enc]').forEach(el => el.onclick = e => { if (e.target.closest('.ver-persona')) return; alternar('enc', el.dataset.fEnc, FT.enc === el.dataset.fEnc); });
  raiz.querySelectorAll('[data-f-flujo]').forEach(el => el.onclick = () => alternar('flujo', el.dataset.fFlujo, FT.flujo === el.dataset.fFlujo));
  raiz.querySelectorAll('[data-f-hora]').forEach(el => el.onclick = () => { const v = { h: Number(el.dataset.fHora), dia: el.dataset.fDia || null };
    alternar('hora', v, FT.hora && FT.hora.h === v.h && (FT.hora.dia || null) === v.dia); });
  raiz.querySelectorAll('[data-quitar]').forEach(el => el.onclick = () => { if (el.dataset.quitar === 'todo') Object.keys(FT).forEach(k => FT[k] = null); else FT[el.dataset.quitar] = null; pintarGlobal(); });
  raiz.querySelectorAll('.ver-persona').forEach(b => b.onclick = () => abrirPersona(b.dataset.persona, b.dataset.nombre));
  if ($('meta-guardar')) $('meta-guardar').onclick = guardarParametros;
}

// ---------- Tablero de cada encuestador (v5): solo lo suyo ----------
function mapaPropio(muns) {
  const por = Object.fromEntries(muns.map(m => [m.municipio, m]));
  const M = MAPA.municipios, pad = 8;
  const formas = Object.entries(M).map(([n, g]) => {
    const m = por[n];
    const tip = m ? `<b>${esc(n)}</b><br>${num(m.efectivas)} de ${num(m.meta)} efectivas (${pct(m.efectivas, m.meta)})<br>${num(m.pendientes)} contactos sin llamar · ${ESTADOS[m.est].t}` : `<b>${esc(n)}</b><br>No asignado a usted`;
    return `<path d="${g.d}" fill="${m ? (m.est === 'inicio' ? '#c9dcec' : ESTADOS[m.est].f) : '#f1f4f7'}" class="${m ? 'mio' : 'ajeno'}" data-tip="${esc(tip)}"/>`;
  }).join('');
  const etiquetas = Object.entries(M).map(([n, g]) => `<text x="${g.x}" y="${g.y + 3}" class="${g.a < 2500 ? 'peq' : ''}${por[n] ? ' mio' : ' ajeno'}">${esc(corto(n))}</text>`).join('');
  return `<div class="mapa-caja" data-tip-caja><svg class="mapa propio" viewBox="${-pad} ${-pad} ${MAPA.w + 2 * pad} ${MAPA.h + 2 * pad}" role="img" aria-label="Mapa con sus municipios asignados">
      <g class="vecinos">${MAPA.vecinos.map(d => `<path d="${d}"/>`).join('')}</g><g class="muns">${formas}</g><g class="etq">${etiquetas}</g></svg>
    <div class="mapa-tip" hidden></div></div>`;
}
function htmlMio(d, filasCrudas, propio) {
  const filas = (filasCrudas || []).map(a => ({ dia: a[0], h: a[1], mun: a[2], res: a[3], con: a[4], dur: a[5], tar: a[6] }));
  const { p_desde, p_hasta } = rangoTablero();
  const rango = filas.filter(r => r.dia >= p_desde && r.dia <= p_hasta), R = agg(rango);
  const t = avanceTiempo(d), frac = t ? t.frac : null;
  const efTot = d.efectivas_total || 0;
  const muns = (d.municipios || []).map(m => {
    const it = filas.filter(r => r.mun === m.municipio).length;
    return { ...m, intentos: it, est: estadoMun(m.efectivas, m.meta, frac, it) };
  });
  const meta = muns.reduce((a, m) => a + (m.meta || 0), 0), efMuns = muns.reduce((a, m) => a + m.efectivas, 0);
  const esperado = meta && frac != null ? Math.round(meta * frac) : null, dif = esperado != null ? efMuns - esperado : null;
  const ritmo = meta && d.dias_restantes ? Math.ceil(Math.max(0, meta - efMuns) / d.dias_restantes) : (meta ? Math.max(0, meta - efMuns) : null);
  const c = d.casos || {}, totC = (c.pendientes || 0) + (c.en_gestion || 0) + (c.efectivas || 0) + (c.cerrados || 0);
  const tu = propio ? 'Usted' : 'Esta persona', su = propio ? 'su' : 'su';
  const vacio = !filas.length;
  const porDia = {}; filas.forEach(r => { if (r.res === 'efectiva') porDia[r.dia] = (porDia[r.dia] || 0) + 1; });
  const segs = [['Efectivas', c.efectivas, '#12867a'], ['En gestión', c.en_gestion, '#8fd1c6'], ['Sin llamar', c.pendientes, '#dde3ea'], ['Cerrados', c.cerrados, '#9aa8b6']];
  const sinTip = h => h.replace(/<br><i>Toque para filtrar<\/i>/g, '').replace(/&lt;br&gt;&lt;i&gt;Toque para filtrar&lt;\/i&gt;/g, '');
  return `${vacio ? `<div class="aviso-vacio"><b>${propio ? 'Aún no tiene llamadas registradas.' : 'Esta persona aún no tiene llamadas registradas.'}</b> Cuando ${propio ? 'empiece' : 'empiece'}, aquí ${propio ? 'verá' : 'se verá'} el avance, lo ganado y a qué horas contesta más la gente. ${propio ? 'Para comenzar, entre a «Llamar» y toque «Tomar siguiente caso».' : ''}</div>` : ''}
    <div class="g-fila g-kpis">
      <section class="panel c-ganado"><h3>${propio ? 'Lo que lleva ganado' : 'Ganado a la fecha'} ${i_('ganado')}</h3>
        <div class="cifra"><b class="din">$${num(d.ganado_total)}</b></div>
        <p class="nota">${num(efTot)} efectivas × ${d.tarifa != null ? '$' + num(d.tarifa) : '<span class="error">sin tarifa</span>'}</p></section>
      <section class="panel c-meta"><h3>${propio ? 'Mi meta' : 'Su meta'} ${chip('Todo el campo')}</h3>
        ${meta ? `<div class="cifra"><b>${num(efMuns)}</b> <span>de ${num(meta)} efectivas</span><em>${pct(efMuns, meta)}</em></div>
        <div class="barra-avance"><i style="width:${Math.min(100, efMuns / meta * 100)}%"></i>${esperado != null ? `<b class="marca" style="left:${Math.min(100, frac * 100)}%"></b>` : ''}</div>
        <p class="nota">${dif == null ? '' : dif >= 0 ? `<span class="bien">▲ Va al día</span>: lo esperado a hoy es ${num(esperado)}` : `Lo esperado a hoy es <b>${num(esperado)}</b>; faltan <b>${num(-dif)}</b> para ponerse al día`}</p>`
        : '<p class="nota">Aún no tiene municipios asignados. El supervisor se los asigna.</p>'}</section>
      <section class="panel"><h3>Ritmo ${i_('ritmo')}</h3>
        <div class="cifra"><b>${ritmo ?? '—'}</b><span>efectivas por día<br>para cumplir</span></div>
        <p class="nota">Quedan <b>${d.dias_restantes ?? '—'}</b> días de campo</p></section>
      <section class="panel"><h3>Contacto ${i_('contacto')}</h3>
        <div class="cifra"><b>${pct(R.contestadas, R.intentos)}</b><span>contesta</span></div>
        <p class="nota"><b>${num(R.contestadas)}</b> de ${num(R.intentos)} intentos, en el rango</p></section>
      <section class="panel"><h3>Efectividad ${i_('efectividad')}</h3>
        <div class="cifra"><b>${pct(R.efectivas, R.contestadas)}</b><span>de las contestadas</span></div>
        <p class="nota"><b>${num(R.efectivas)}</b> efectivas · rechazo ${pct(R.rechazos, R.contestadas)}, en el rango</p></section>
    </div>
    <div class="g-fila g-mapa">
      <section class="panel p-mapa"><h3>${propio ? 'Mis municipios' : 'Sus municipios'} ${chip('Todo el campo')}</h3><p class="nota">En color, los asignados, según su avance frente a lo esperado a hoy. Pase el cursor para ver el detalle.</p>
        ${mapaPropio(muns)}</section>
      <div class="col-der">
        <section class="panel"><h3>Avance acumulado ${chip('Todo el campo')}</h3><p class="nota">Efectivas día a día frente al ritmo que lleva a ${propio ? 'su' : 'la'} meta.</p>${meta ? curvaAvance(Object.entries(porDia), t, meta, true) : '<p class="nota">Aparece cuando tenga municipios asignados.</p>'}</section>
        <section class="panel"><h3>Cumplimiento por municipio</h3><p class="nota">Efectivas frente a la meta de cada municipio. La raya naranja es lo esperado a hoy.</p>
          ${muns.length ? `<ul class="atencion mios">${muns.map(m => `<li><span>${esc(m.municipio)}<small>${num(m.pendientes)} contactos sin llamar</small></span><span class="mbar"><i style="width:${m.meta ? Math.min(100, m.efectivas / m.meta * 100) : 0}%"></i>${frac != null ? `<b style="left:${frac * 100}%"></b>` : ''}</span><span class="v">${num(m.efectivas)}/${num(m.meta)}</span>${pill(m.est)}</li>`).join('')}</ul>` : '<p class="nota">Sin municipios asignados.</p>'}
        </section>
        <section class="panel"><h3>${propio ? 'Mis casos' : 'Sus casos'}</h3><p class="nota">${num(c.asignados)} casos asignados.</p>
          ${totC ? `<div class="barra-seg">${segs.filter(s => s[1]).map(s => `<i style="flex:${s[1]};background:${s[2]}" title="${s[0]}: ${num(s[1])}"></i>`).join('')}</div>
          <ul class="ley-seg">${segs.map(s => `<li><i style="background:${s[2]}"></i>${s[0]}<b>${num(s[1] || 0)}</b></li>`).join('')}</ul>` : '<p class="nota">Aún no tiene casos asignados.</p>'}
        </section>
      </div>
    </div>
    <section class="panel g-flujo"><h3>Flujo de ${propio ? 'mis' : 'sus'} llamadas ${chip('Rango')}</h3><p class="nota">Qué pasa con cada número marcado; el grosor es la cantidad de intentos.</p>${vacio ? '<p class="nota">Aparecerá con las primeras llamadas.</p>' : sinTip(flujoLlamadas(R))}</section>
    <section class="panel g-calor"><h3>Cuándo ${propio ? 'me' : 'le'} contestan ${chip('Rango')}</h3><p class="nota">Porcentaje de intentos contestados por día y hora. Más oscuro: contestan más.</p>${vacio ? '<p class="nota">Aparecerá con las primeras llamadas.</p>' : sinTip(calorHoras(rango)).replace(/ data-f-hora="[^"]*" data-f-dia="[^"]*"/g, '')}</section>
    <p class="nota">Duración media de una efectiva: <b>${fmtDur(R.dur_efectiva) || '—'}</b></p>`;
}
// Meta de fecha del campo (enc_parametros), para el tablero de cada persona
async function paramsCampo() {
  if (!S.paramCampo) {
    const { data } = await sb.from('enc_parametros').select('clave,valor');
    const p = Object.fromEntries((data || []).map(x => [x.clave, x.valor]));
    S.paramCampo = { fecha_fin: p.fecha_fin || null, festivos: p.festivos || [], trabaja_domingos: !!p.trabaja_domingos };
  }
  const q = S.paramCampo;
  return { ...q, dias_restantes: q.fecha_fin ? diasHabiles(hoyBogota(), q.fecha_fin, q.festivos, q.trabaja_domingos).length : null };
}
function activarTips(raiz) {
  raiz.querySelectorAll('[data-tip-caja]').forEach(caja => {
    const tip = caja.querySelector('.mapa-tip'); if (!tip) return;
    caja.querySelectorAll('[data-tip]').forEach(el => {
      el.onmousemove = e => { const r = caja.getBoundingClientRect(); tip.innerHTML = el.dataset.tip; tip.hidden = false;
        tip.style.left = Math.max(0, Math.min(r.width - 200, e.clientX - r.left + 14)) + 'px'; tip.style.top = (e.clientY - r.top + 14) + 'px'; el.classList.add('sel'); };
      el.onmouseleave = () => { tip.hidden = true; el.classList.remove('sel'); };
    });
  });
}

async function abrirPersona(id, nombre) {
  $('per-titulo').textContent = nombre;
  $('per-contenido').innerHTML = '<p>Cargando…</p>';
  $('dlg-persona').showModal();
  const [res, filas] = await Promise.all([sb.rpc('enc_tablero_mio', { ...rangoTablero(), p_enc: id }), sb.rpc('enc_tablero_mis_filas', { p_enc: id })]);
  const err = res.error || filas.error;
  $('per-contenido').innerHTML = err ? `<p class="error">${esc(err.message)}</p>` : `<p class="tab-act">${horaAct(res.data.actualizado)}</p>` + htmlMio({ ...res.data, ...(await paramsCampo()) }, filas.data, false);
  activarTips($('per-contenido'));
}
$('per-cerrar').onclick = () => $('dlg-persona').close();

async function guardarParametros() {
  const fest = $('meta-festivos').value.split(',').map(x => x.trim()).filter(Boolean);
  if (fest.some(f => !/^\d{4}-\d{2}-\d{2}$/.test(f))) return alert('Escriba los festivos como AAAA-MM-DD, separados por coma.');
  const filas = [{ clave: 'meta_total', valor: Number($('meta-total').value) }, { clave: 'fecha_fin', valor: $('meta-fin').value }, { clave: 'festivos', valor: fest }];
  const { error } = await sb.from('enc_parametros').upsert(filas.map(f => ({ ...f, actualizado: new Date().toISOString() })));
  if (error) return alert(error.message);
  S.paramCampo = null;
  cargarTablero();
}
