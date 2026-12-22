// =====================================================================
// App de encuestas telefónicas con grabación (Supabase + JsSIP/Asterisk)
// =====================================================================
import * as F from './formulario.js';

const C = window.CONFIG || {};
const sb = window.supabase.createClient(C.SUPABASE_URL, C.SUPABASE_ANON_KEY);
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ETQ = {
  pendiente: 'Pendiente', en_curso: 'En curso', efectiva: 'Efectiva', no_contesta: 'No contesta', ocupado: 'Ocupado',
  buzon: 'Buzón', rellamar: 'Rellamar', incompleta: 'Incompleta', rechazo: 'Rechazo', numero_errado: 'Número errado',
  fuera_de_muestra: 'Fuera de muestra'
};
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
  $('vista-login').hidden = true; $('app').hidden = false;
  $('usuario-nombre').textContent = perfil.nombre || perfil.correo;
  document.querySelectorAll('.sup').forEach(b => b.hidden = perfil.rol !== 'supervisor');
  await cargarInstrumento();
  cargarMisAsignaciones();
  conectarSIP();
  restaurarBorrador();
}
function mostrarLogin() { $('app').hidden = true; $('vista-login').hidden = false; }

$('form-login').onsubmit = async ev => {
  ev.preventDefault(); $('login-error').textContent = '';
  const { error } = await sb.auth.signInWithPassword({ email: $('login-correo').value.trim(), password: $('login-clave').value });
  if (error) { $('login-error').textContent = 'Correo o contraseña incorrectos.'; return; }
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
  const { error } = await sb.auth.updateUser({ password: a });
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
  const carga = { 'mis-casos': cargarMisCasos, asignacion: cargarAsignacion, avance: cargarAvance, llamadas: cargarLlamadas, equipo: cargarEquipo, instrumento: mostrarInstrumento }[b.dataset.vista];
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
  if (!S.instrumento) await cargarInstrumento();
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
  $('panel-cierre').hidden = false; $('cierre-resultado').value = ''; $('cierre-notas').value = ''; $('cierre-error').textContent = '';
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
  const sugerido = { Busy: 'ocupado', 'No Answer': 'no_contesta', Unavailable: 'buzon', 'Not Found': 'numero_errado', Rejected: 'no_contesta', 'Address Incomplete': 'numero_errado' }[causa];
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
  if (f === 'activos') q = q.in('estado', ['pendiente', 'en_curso', 'no_contesta', 'ocupado', 'buzon', 'rellamar']);
  if (f === 'efectiva') q = q.eq('estado', 'efectiva');
  if (f === 'cerrados') q = q.in('estado', ['rechazo', 'incompleta', 'numero_errado', 'fuera_de_muestra']);
  const { data, error } = await q;
  if (error) return alert(error.message);
  const activos = new Set(S.misAsig.filter(a => a.activa).map(a => a.municipio));
  $('tabla-mis-casos').innerHTML = '<tr><th class="num">N°</th><th>ID</th><th>Nombre</th><th>Municipio</th><th>Teléfono</th><th>Estado</th><th>Intentos</th><th>Rellamar</th><th></th></tr>' +
    data.map((c, i) => `<tr class="fila-${grupoEstado(c.estado)}${activos.has(c.municipio) ? '' : ' fila-cerrado'}"><td class="num">${i + 1}</td><td><b>${esc(c.id)}</b></td><td>${esc(c.nombre)}</td><td>${esc(c.municipio)}</td><td>${esc(c.telefono)}</td>
      <td><span class="estado e-${c.estado}">${ETQ[c.estado] || c.estado}</span></td>
      <td>${c.intentos}</td><td>${fmtFecha(c.rellamar_en)}</td><td>${c.estado !== 'efectiva' && activos.has(c.municipio) ? `<button data-abrir="${esc(c.id)}">Abrir</button>` : ''}</td></tr>`).join('');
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
const grupoEstado = e => e === 'pendiente' ? 'pend' : e === 'efectiva' ? 'efec' : ['rechazo', 'numero_errado', 'fuera_de_muestra', 'incompleta'].includes(e) ? 'cerr' : 'gest';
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
  const encs = PERFILES.filter(p => p.activo && p.rol === 'encuestador');
  const selE = $('asig-encuestador'), vE = selE.value;
  selE.innerHTML = '<option value="">— elija —</option>' + encs.map(p => `<option value="${p.id}">${esc(p.nombre || p.correo)}</option>`).join('');
  selE.value = vE;
  const selM = $('asig-municipio'), vM = selM.value;
  selM.innerHTML = '<option value="">— elija —</option>' + munis.map(m => `<option value="${esc(m)}">${esc(m)} (${(R[m] || {}).libres || 0} libres)</option>`).join('');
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
        <td>${x.casos}</td><td>${x.libres}</td><td>${x.llamados}</td><td><b>${x.efectivas}</b></td>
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
    if (!confirm(`¿Cerrar ${x.municipio} para ${x.nombre_encuestador}? Los casos que no ha llamado quedan libres para otro encuestador.`)) return;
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
  const [{ data: av }, casos, ll] = await Promise.all([
    sb.from('enc_avance').select('*'),
    todo('enc_casos', 'estado'),
    todo('enc_llamadas', 'duracion_seg,contestada')
  ]);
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
    const [casos, resp, llam] = await Promise.all([todo('enc_casos'), todo('enc_respuestas', '*', 'caso_id'), todo('enc_llamadas', '*', 'id')]);
    // Paginación por id (único) para no saltar ni repetir filas; luego se ordena por hora
    llam.sort((a, b) => String(a.inicio).localeCompare(String(b.inicio)));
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
    XLSX.writeFile(wb, `encuestas_${ahoraBogota()}.xlsx`);
    $('casos-msg2').textContent = `Exportados ${casos.length} casos y ${llam.length} llamadas. Efectivas: ${efectivas.length}, contestadas: ${habladas.length}, con problema de grabación: ${M ? problemas.length : '?'}.` + avisoM;
  } catch (e) { $('casos-msg2').textContent = 'Error: ' + e.message; }
};

// ====================================================================
// Paquete de entrega al cliente: un .zip con el Excel y la carpeta "grabaciones".
// Los enlaces del Excel son relativos (grabaciones/ARCHIVO.mp3): funcionan sin internet
// una vez descomprimido. El zip se escribe directo al disco (no se carga 1 GB en memoria).
// No incluye columnas internas (notas, revisión de calidad, teléfono ni nombre de la base).
// ====================================================================
$('casos-paquete').onclick = async () => {
  const msg = t => { $('casos-msg2').textContent = t; };
  if (!window.showSaveFilePicker) return alert('Use Google Chrome o Microsoft Edge en un computador para generar el paquete.');
  const hoy = ahoraBogota().slice(0, 8);
  let archivo;
  try { archivo = await window.showSaveFilePicker({ suggestedName: `Entrega_encuestas_CORNARE_${hoy}.zip`, types: [{ description: 'Archivo zip', accept: { 'application/zip': ['.zip'] } }] }); }
  catch { return; }
  const salida = await archivo.createWritable();
  let cola = Promise.resolve(), errorZip = null;
  const zip = new fflate.Zip((err, chunk, final) => {
    if (err) { errorZip = err; return; }
    cola = cola.then(() => salida.write(chunk));
    if (final) cola = cola.then(() => salida.close());
  });
  const CARP = `Entrega_encuestas_CORNARE_${hoy}/`;
  const meter = (nombre, datos, comprimir) => {
    const f = comprimir ? new fflate.ZipDeflate(CARP + nombre, { level: 6 }) : new fflate.ZipPassThrough(CARP + nombre);
    zip.add(f); f.push(datos, true);
  };
  try {
    msg('Leyendo datos…');
    await cargarPerfiles(); await cargarInstrumento();
    const [casos, resp, llam] = await Promise.all([todo('enc_casos'), todo('enc_respuestas', '*', 'caso_id'), todo('enc_llamadas', '*', 'id')]);
    llam.sort((a, b) => String(a.inicio).localeCompare(String(b.inicio)));
    const C = Object.fromEntries(casos.map(c => [c.id, c]));
    const LL = Object.fromEntries(llam.map(l => [l.id, l]));
    const conPrueba = casos.some(c => String(c.id).startsWith('PRUEBA-')) && confirm('¿Incluir los casos de prueba (PRUEBA-…)? Para la entrega real responda Cancelar.');
    const valido = id => conPrueba || !String(id).startsWith('PRUEBA-');
    const habladas = llam.filter(l => debeTenerAudio(l) && valido(l.caso_id));
    // 1) Grabaciones: se descargan una por una y se meten al zip sin comprimir (mp3 ya está comprimido)
    const estado = {};   // archivo -> {bytes, ok}
    let n = 0;
    for (const l of habladas) {
      n++; msg(`Grabaciones: ${n} de ${habladas.length}…`);
      if (!l.archivo || estado[l.archivo]) continue;
      let bytes = 0;
      try {
        const { data: url, error } = await sb.rpc('enc_url_grabacion', { p_archivo: l.archivo });
        if (error) throw error;
        const r = await fetch(url);
        if (r.ok) { const buf = new Uint8Array(await r.arrayBuffer()); bytes = buf.length; if (bytes >= MIN_BYTES_AUDIO) meter('grabaciones/' + l.archivo, buf, false); }
      } catch (e) { console.warn(l.archivo, e); }
      estado[l.archivo] = { bytes, ok: bytes >= MIN_BYTES_AUDIO };
      if (errorZip) throw errorZip;
    }
    const enlace = a => a && estado[a] && estado[a].ok ? 'grabaciones/' + a : '';
    const audio = a => !a ? 'SIN GRABACIÓN' : !estado[a] ? 'SIN GRABACIÓN' : estado[a].ok ? 'OK' : (estado[a].bytes ? 'VACÍA' : 'FALTA');
    // 2) Excel para el cliente
    const preg = S.instrumento ? S.instrumento.preguntas.filter(p => !['nota', 'seccion'].includes(p.tipo)) : [];
    const et = (p, v) => {
      if (v === undefined || v === null || v === '') return '';
      if (!p.opciones) return v;
      const e1 = x => { const o = p.opciones.find(o => String(o.valor) === String(x)); return o ? o.etiqueta.replace(/\s*\((NO LEER|escribir)[^)]*\)/gi, '') : x; };
      return Array.isArray(v) ? v.map(e1).join('; ') : e1(v);
    };
    const titulo = p => p.id === 'consentimiento' ? 'Acepta participar y grabación' : p.id + ' · ' + p.texto.slice(0, 50);
    const filasEnc = [], filasCod = [];
    for (const r of resp) {
      if (!valido(r.caso_id)) continue;
      const c = C[r.caso_id] || {}; const l = LL[r.llamada_id];
      const otras = llam.filter(x => x.caso_id === r.caso_id && debeTenerAudio(x) && x.id !== r.llamada_id).map(x => x.archivo).filter(enlace);
      const base = { ID: r.caso_id, municipio_base: c.municipio || '', resultado: ETQ[c.estado] || c.estado, encuesta_completa: r.completada ? 'Sí' : 'No',
        fecha_llamada: l ? fmtFecha(l.inicio) : '', duracion_min: l && l.duracion_seg ? +(l.duracion_seg / 60).toFixed(1) : '',
        encuestador: nombrePerfil(r.encuestador), grabacion: l ? enlace(l.archivo) : '', estado_audio: l ? audio(l.archivo) : 'SIN GRABACIÓN',
        otras_grabaciones_del_caso: otras.map(enlace).join(' | ') };
      const fe = { ...base }, fc = { ...base };
      const rr = r.respuestas || {};
      for (const p of preg) { fe[titulo(p)] = et(p, rr[p.id]); const v = rr[p.id]; fc[p.id] = Array.isArray(v) ? v.join(';') : (v ?? ''); }
      filasEnc.push(fe); filasCod.push(fc);
    }
    const filasLl = habladas.map(l => ({ ID: l.caso_id, fecha: fmtFecha(l.inicio), duracion_min: l.duracion_seg ? +(l.duracion_seg / 60).toFixed(1) : '',
      resultado: ETQ[l.resultado] || l.resultado || 'Sin cerrar', encuestador: nombrePerfil(l.encuestador), grabacion: enlace(l.archivo), estado_audio: audio(l.archivo) }));
    const conProblema = filasLl.filter(f => f.estado_audio !== 'OK');
    const vincular = (hoja, filas, col) => { const ks = Object.keys(filas[0] || {}); const ci = ks.indexOf(col); if (ci < 0) return;
      filas.forEach((f, i) => { const ref = XLSX.utils.encode_cell({ r: i + 1, c: ci }); if (f[col] && hoja[ref]) hoja[ref].l = { Target: f[col], Tooltip: 'Escuchar grabación' }; }); };
    const wb = XLSX.utils.book_new();
    const instr = [
      ['Entrega de encuestas telefónicas · Pacífico Consultores S.A.S. · ' + fmtFecha(new Date().toISOString())],
      [''], ['CÓMO USAR'],
      ['1. Descomprima (extraiga) todo el .zip antes de abrir este Excel. Si lo abre dentro del zip, los enlaces no funcionan.'],
      ['2. No cambie de lugar ni renombre la carpeta "grabaciones": debe quedar junto a este Excel.'],
      ['3. En la hoja "Encuestas", dé clic en la columna "grabacion" para escuchar el audio y compare con las respuestas de esa fila.'],
      ['4. Si Excel pregunta si desea abrir el archivo, responda Sí. El audio se abre con el reproductor del computador.'],
      [''], ['HOJAS'],
      ['Encuestas: una fila por ID con las respuestas en texto y el enlace a su grabación.'],
      ['Encuestas (códigos): las mismas respuestas en códigos, para análisis estadístico; ver hoja Diccionario.'],
      ['Llamadas contestadas: todas las llamadas en que alguien contestó (incluye quienes no aceptaron), con su grabación.'],
      ['Control: totales y verificación de que cada grabación existe y no está vacía.'],
      [''], ['Si una encuesta se hizo en dos llamadas (se cortó y se retomó), la columna "otras_grabaciones_del_caso" trae el resto del audio.']
    ];
    const hI = XLSX.utils.aoa_to_sheet(instr); hI['!cols'] = [{ wch: 120 }];
    XLSX.utils.book_append_sheet(wb, hI, 'Instrucciones');
    const hE = XLSX.utils.json_to_sheet(filasEnc); vincular(hE, filasEnc, 'grabacion'); XLSX.utils.book_append_sheet(wb, hE, 'Encuestas');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(filasCod), 'Encuestas (códigos)');
    const hL = XLSX.utils.json_to_sheet(filasLl); vincular(hL, filasLl, 'grabacion'); XLSX.utils.book_append_sheet(wb, hL, 'Llamadas contestadas');
    const dic = []; for (const p of preg) (p.opciones || [{ valor: '', etiqueta: '(texto libre)' }]).forEach(o => dic.push({ pregunta: p.id, texto: p.id === 'consentimiento' ? '¿Acepta participar y que la llamada quede grabada?' : p.texto, codigo: o.valor, respuesta: o.etiqueta }));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(dic), 'Diccionario');
    const efect = filasEnc.filter(f => f.resultado === ETQ.efectiva);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([
      { control: 'Encuestas efectivas', valor: efect.length },
      { control: 'Efectivas con grabación OK', valor: efect.filter(f => f.estado_audio === 'OK').length },
      { control: 'Llamadas contestadas', valor: filasLl.length },
      { control: 'Grabaciones incluidas en la carpeta', valor: Object.values(estado).filter(x => x.ok).length },
      { control: 'Llamadas contestadas sin grabación válida', valor: conProblema.length },
      ...conProblema.map(f => ({ control: f.ID + ' · ' + f.fecha, valor: f.estado_audio }))
    ]), 'Control');
    msg('Escribiendo el Excel…');
    meter('Encuestas_CORNARE.xlsx', new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' })), true);
    meter('LEAME.txt', fflate.strToU8(instr.map(r => r[0]).join('\r\n')), true);
    zip.end();
    await cola;
    if (errorZip) throw errorZip;
    msg(`Paquete listo: ${filasEnc.length} encuestas, ${Object.values(estado).filter(x => x.ok).length} grabaciones. Problemas de audio: ${conProblema.length}${conProblema.length ? ' (ver hoja Control)' : ''}.`);
  } catch (e) {
    try { zip.terminate(); await salida.abort(); } catch { }
    msg('No se pudo generar el paquete: ' + (e.message || e));
  }
};

// ====================================================================
// Equipo (supervisor)
// ====================================================================
async function cargarEquipo() {
  await cargarPerfiles();
  $('tabla-equipo').innerHTML = '<tr><th>Correo</th><th>Nombre</th><th>Teléfono</th><th>Documento</th><th>Rol</th><th>Cuenta SIP</th><th>Clave SIP</th><th>Activo</th><th></th></tr>' +
    PERFILES.map(p => `<tr data-id="${p.id}"><td>${esc(p.correo)}</td><td><input name="nombre" value="${esc(p.nombre)}"></td><td><input name="telefono" value="${esc(p.telefono)}" size="11"></td><td><input name="documento" value="${esc(p.documento)}" size="11"></td>
      <td><select name="rol"><option ${p.rol === 'encuestador' ? 'selected' : ''}>encuestador</option><option ${p.rol === 'supervisor' ? 'selected' : ''}>supervisor</option></select></td>
      <td><input name="sip_usuario" value="${esc(p.sip_usuario)}" placeholder="enc1" size="6"></td>
      <td><input name="sip_clave" value="${esc(p.sip_clave)}" type="password" size="14"></td>
      <td><input name="activo" type="checkbox" ${p.activo ? 'checked' : ''}></td><td><button data-guardar>Guardar</button></td></tr>`).join('');
}
$('eq-agregar').onclick = async () => {
  const { error } = await sb.rpc('enc_agregar_miembro', { p_correo: $('eq-correo').value, p_rol: $('eq-rol').value, p_nombre: $('eq-nombre').value || null,
    p_telefono: $('eq-telefono').value || null, p_documento: $('eq-documento').value || null });
  if (error) return alert(error.message);
  $('eq-correo').value = ''; $('eq-nombre').value = ''; $('eq-telefono').value = ''; $('eq-documento').value = ''; cargarEquipo();
};
$('tabla-equipo').onclick = async ev => {
  if (!('guardar' in ev.target.dataset)) return;
  const tr = ev.target.closest('tr'); const v = n => tr.querySelector(`[name="${n}"]`);
  const { error } = await sb.from('enc_perfiles').update({
    nombre: v('nombre').value || null, telefono: v('telefono').value || null, documento: v('documento').value || null, rol: v('rol').value, sip_usuario: v('sip_usuario').value.trim() || null,
    sip_clave: v('sip_clave').value || null, activo: v('activo').checked
  }).eq('id', tr.dataset.id);
  ev.target.textContent = error ? 'Error' : 'Guardado ✔';
  if (error) alert(error.message);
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
