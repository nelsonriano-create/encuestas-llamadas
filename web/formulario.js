// =====================================================================
// Formulario dinámico: dibuja el instrumento desde JSON y convierte XLSForm.
// Formato JSON:
// { "version": "v1", "titulo": "...",
//   "preguntas": [
//     { "id": "p1", "tipo": "unica|multiple|texto|numero|fecha|nota|seccion",
//       "texto": "...", "ayuda": "...", "requerida": true,
//       "opciones": [{"valor":"1","etiqueta":"Sí"}],
//       "relevante": "${p0} = '1' and selected(${p2}, '3')",
//       "min": 0, "max": 120 } ] }
// =====================================================================

export const TEXTO_CONSENTIMIENTO_DEFECTO =
  'Buenos días/tardes, mi nombre es ___ y le llamo en nombre de ___ para conocer su opinión sobre la atención ' +
  'que recibió. La encuesta dura unos ___ minutos. Le informo que esta llamada está siendo grabada con fines de ' +
  'control de calidad y verificación de la información. Sus datos serán tratados de forma confidencial, solo con ' +
  'fines estadísticos y de mejoramiento del servicio, conforme a la Ley 1581 de 2012 y a la política de tratamiento ' +
  'de datos de ___, que puede consultar en ___. Usted puede conocer, actualizar, rectificar o suprimir sus datos. ' +
  'Su participación es voluntaria. ¿Acepta que la llamada sea grabada y participar en la encuesta?';

// Asegura que la primera pregunta sea el consentimiento
export function normalizarInstrumento(def) {
  const d = JSON.parse(JSON.stringify(def || {}));
  d.preguntas = Array.isArray(d.preguntas) ? d.preguntas : [];
  const ids = new Set();
  for (const p of d.preguntas) {
    if (!p.id) throw new Error('Hay una pregunta sin "id"');
    if (ids.has(p.id)) throw new Error('Id repetido: ' + p.id);
    ids.add(p.id);
    p.tipo = p.tipo || 'unica';
    if (['unica', 'multiple'].includes(p.tipo) && !(p.opciones || []).length)
      throw new Error('La pregunta ' + p.id + ' no tiene opciones');
    if (p.relevante) compilarCondicion(p.relevante); // valida sintaxis
  }
  const i = d.preguntas.findIndex(p => p.id === 'consentimiento');
  if (i > 0) d.preguntas.unshift(d.preguntas.splice(i, 1)[0]);
  if (i < 0) d.preguntas.unshift({
    id: 'consentimiento', tipo: 'unica', requerida: true,
    texto: (d.consentimiento && d.consentimiento.texto) || TEXTO_CONSENTIMIENTO_DEFECTO,
    opciones: [{ valor: 'si', etiqueta: 'Sí acepta' }, { valor: 'no', etiqueta: 'No acepta' }]
  });
  return d;
}

// ---------- Condiciones estilo XLSForm ----------
const cacheCond = new Map();
export function compilarCondicion(expr) {
  if (cacheCond.has(expr)) return cacheCond.get(expr);
  let js = String(expr)
    .replace(/\$\{([A-Za-z0-9_]+)\}/g, 'v("$1")')
    .replace(/\bselected\s*\(/g, 'sel(')
    .replace(/\bcount-selected\s*\(/g, 'cnt(')
    .replace(/\bnot\s*\(/g, '!(')
    .replace(/\band\b/g, '&&')
    .replace(/\bor\b/g, '||')
    .replace(/(^|[^<>!=])=(?!=)/g, '$1==');
  if (/[;{}`]|=>|\bfunction\b|\bwindow\b|\bdocument\b/.test(js)) throw new Error('Condición no permitida: ' + expr);
  const f = new Function('v', 'sel', 'cnt', '"use strict"; return (' + js + ');');
  cacheCond.set(expr, f);
  return f;
}
function evaluar(expr, resp) {
  if (!expr) return true;
  const v = id => { const x = resp[id]; return x === undefined || x === null ? '' : x; };
  const sel = (x, val) => Array.isArray(x) ? x.map(String).includes(String(val)) : String(x) === String(val);
  const cnt = x => Array.isArray(x) ? x.length : (x ? 1 : 0);
  try { return !!compilarCondicion(expr)(v, sel, cnt); } catch (e) { console.warn('Condición', expr, e); return true; }
}

// Preguntas visibles con las respuestas actuales (si no hay consentimiento, solo la 1ª)
export function visibles(def, resp) {
  if (resp.consentimiento === 'no') return def.preguntas.filter(p => p.id === 'consentimiento');
  if (resp.consentimiento !== 'si') return def.preguntas.filter(p => p.id === 'consentimiento');
  const out = [];
  for (const p of def.preguntas) if (evaluar(p.relevante, resp)) out.push(p);
  return out;
}

export function validar(def, resp) {
  const faltan = [];
  for (const p of visibles(def, resp)) {
    if (['nota', 'seccion'].includes(p.tipo)) continue;
    const v = resp[p.id];
    const vacio = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
    if (vacio) { if (p.requerida !== false) faltan.push(p.id); continue; }
    if (p.tipo === 'numero') {
      const n = Number(v);
      if (Number.isNaN(n) || (p.min !== undefined && n < p.min) || (p.max !== undefined && n > p.max)) faltan.push(p.id);
    }
  }
  return faltan;
}

// Deja solo las respuestas de preguntas visibles
export function limpiar(def, resp) {
  const out = {};
  for (const p of visibles(def, resp)) if (resp[p.id] !== undefined && resp[p.id] !== '') out[p.id] = resp[p.id];
  return out;
}

// ---------- Dibujo ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Lo que va entre paréntesis con NO LEER / escribir es instrucción: se muestra aparte, en gris.
const etiquetaOpcion = t => esc(t).replace(/\s*\(((?:NO LEER|escribir)[^)]*)\)/gi, ' <small class="instr">$1</small>');

export function dibujar(contenedor, def, resp, alCambiar) {
  contenedor.innerHTML = '';
  let n = 0;
  // Si los textos ya traen su número ("7. ¿…", "1A. ¿…"), no se agrega otro.
  const numerosPropios = def.preguntas.some(p => /^\d+[A-Z]?\.\s/.test(p.texto || ''));
  for (const p of def.preguntas) {
    const div = document.createElement('div');
    div.className = 'pregunta tipo-' + p.tipo + (p.instruccion ? ' instruccion' : '');
    div.dataset.id = p.id;
    const num = ['nota', 'seccion'].includes(p.tipo) || (numerosPropios && p.id !== 'consentimiento') ? '' : `<span class="num">${p.id === 'consentimiento' ? '★' : ++n + '.'}</span> `;
    let html = p.tipo === 'seccion' ? `<h3>${esc(p.texto)}</h3>` : `<div class="enunciado">${num}${esc(p.texto)}${p.requerida === false ? ' <em>(opcional)</em>' : ''}</div>`;
    if (p.ayuda) html += `<div class="ayuda">▸ ${esc(p.ayuda)}</div>`;
    const nombre = 'q_' + p.id;
    if (p.tipo === 'unica' || p.tipo === 'multiple') {
      const tipoInput = p.tipo === 'unica' ? 'radio' : 'checkbox';
      html += `<div class="opciones ${p.opciones.length > 6 ? 'muchas' : ''}">` + p.opciones.map(o =>
        `<label><input type="${tipoInput}" name="${nombre}" value="${esc(o.valor)}"> <span>${etiquetaOpcion(o.etiqueta)}</span></label>`).join('') + '</div>';
      if (p.tipo === 'unica') html += `<button type="button" class="limpiar" title="Borrar respuesta">borrar</button>`;
    } else if (p.tipo === 'texto') {
      html += `<textarea name="${nombre}" rows="2"></textarea>`;
    } else if (p.tipo === 'numero') {
      html += `<input type="number" name="${nombre}" ${p.min !== undefined ? `min="${p.min}"` : ''} ${p.max !== undefined ? `max="${p.max}"` : ''} step="any">`;
    } else if (p.tipo === 'fecha') {
      html += `<input type="date" name="${nombre}">`;
    }
    div.innerHTML = html;
    contenedor.appendChild(div);
  }
  // valores iniciales
  for (const [id, v] of Object.entries(resp)) {
    const els = contenedor.querySelectorAll(`[name="q_${CSS.escape(id)}"]`);
    els.forEach(el => {
      if (el.type === 'radio') el.checked = String(v) === el.value;
      else if (el.type === 'checkbox') el.checked = Array.isArray(v) && v.map(String).includes(el.value);
      else el.value = v;
    });
  }
  contenedor.oninput = contenedor.onchange = ev => {
    const el = ev.target; if (!el.name || !el.name.startsWith('q_')) return;
    const id = el.name.slice(2);
    if (el.type === 'checkbox') resp[id] = [...contenedor.querySelectorAll(`[name="${CSS.escape(el.name)}"]:checked`)].map(x => x.value);
    else if (el.type === 'radio') resp[id] = el.value;
    else resp[id] = el.type === 'number' ? (el.value === '' ? '' : Number(el.value)) : el.value;
    actualizarVisibilidad(contenedor, def, resp);
    alCambiar && alCambiar(resp, id);
  };
  contenedor.onclick = ev => {
    if (!ev.target.classList.contains('limpiar')) return;
    const div = ev.target.closest('.pregunta'); const id = div.dataset.id;
    div.querySelectorAll('input').forEach(i => i.checked = false);
    delete resp[id];
    actualizarVisibilidad(contenedor, def, resp);
    alCambiar && alCambiar(resp, id);
  };
  actualizarVisibilidad(contenedor, def, resp);
}

export function actualizarVisibilidad(contenedor, def, resp) {
  const vis = new Set(visibles(def, resp).map(p => p.id));
  contenedor.querySelectorAll('.pregunta').forEach(d => { d.hidden = !vis.has(d.dataset.id); });
}

export function marcarFaltantes(contenedor, faltan) {
  contenedor.querySelectorAll('.pregunta').forEach(d => d.classList.toggle('falta', faltan.includes(d.dataset.id)));
  const primera = contenedor.querySelector('.pregunta.falta');
  if (primera) primera.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ---------- XLSForm (hojas survey + choices) → JSON ----------
export function desdeXLSForm(XLSX, libro) {
  const hoja = n => {
    const nombre = libro.SheetNames.find(s => s.toLowerCase().trim() === n);
    return nombre ? XLSX.utils.sheet_to_json(libro.Sheets[nombre], { defval: '' }) : [];
  };
  const survey = hoja('survey'), choices = hoja('choices'), settings = hoja('settings');
  if (!survey.length) throw new Error('El archivo no tiene hoja "survey"');
  const col = (fila, base) => {
    if (fila[base] !== undefined && fila[base] !== '') return String(fila[base]);
    const k = Object.keys(fila).find(k => k.toLowerCase().startsWith(base + '::') && fila[k] !== '');
    return k ? String(fila[k]) : '';
  };
  const listas = {};
  for (const c of choices) {
    const l = String(c.list_name || c['list name'] || '').trim(); if (!l) continue;
    (listas[l] = listas[l] || []).push({ valor: String(c.name).trim(), etiqueta: col(c, 'label') || String(c.name) });
  }
  const preguntas = [];
  for (const f of survey) {
    const tipo = String(f.type || '').trim(); if (!tipo) continue;
    const [t, lista] = tipo.split(/\s+/);
    const base = { id: String(f.name || '').trim(), texto: col(f, 'label'), ayuda: col(f, 'hint') || undefined };
    const req = String(f.required || '').toLowerCase();
    base.requerida = ['yes', 'true', 'true()', 'si', 'sí', '1'].includes(req);
    if (f.relevant) base.relevante = String(f.relevant);
    if (t === 'begin_group' || t === 'begin' && lista === 'group') {
      if (base.texto) preguntas.push({ id: base.id || ('sec_' + preguntas.length), tipo: 'seccion', texto: base.texto, relevante: base.relevante });
      continue;
    }
    if (t === 'select_one') preguntas.push({ ...base, tipo: 'unica', opciones: listas[lista] || [] });
    else if (t === 'select_multiple') preguntas.push({ ...base, tipo: 'multiple', opciones: listas[lista] || [] });
    else if (t === 'text') preguntas.push({ ...base, tipo: 'texto' });
    else if (t === 'integer' || t === 'decimal') preguntas.push({ ...base, tipo: 'numero' });
    else if (t === 'date') preguntas.push({ ...base, tipo: 'fecha' });
    else if (t === 'note') preguntas.push({ ...base, tipo: 'nota', requerida: false });
    // otros tipos (calculate, start, end, deviceid, end_group...) se ignoran
  }
  const s = settings[0] || {};
  return { version: String(s.version || s.form_id || ('xls-' + new Date().toISOString().slice(0, 16))), titulo: String(s.form_title || 'Encuesta'), preguntas };
}
