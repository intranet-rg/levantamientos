'use strict';
/* =========================================================
   LEVANTAMIENTOS EN TERRENO — App v2 (funciona sin conexión)
   Sitio → Área → Sistema → Equipo (+ fotos y videos en cada nivel)
   ========================================================= */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
const ahoraISO = () => new Date().toISOString();
const vivo = (r) => r && !r.eliminado;

const TIPOS = {
  motor: { nombre: 'Motor eléctrico', pref: 'M', color: '#2563eb' },
  reductor: { nombre: 'Reductor', pref: 'R', color: '#7c3aed' },
  motorreductor: { nombre: 'Motorreductor', pref: 'MR', color: '#0d9488' },
  acople: { nombre: 'Acoplamiento', pref: 'A', color: '#ca8a04' },
  freno: { nombre: 'Freno', pref: 'F', color: '#dc2626' },
  variador: { nombre: 'Variador de frecuencia', pref: 'VDF', color: '#059669' },
  tablero: { nombre: 'Tablero eléctrico', pref: 'TAB', color: '#475569' },
  otro: { nombre: 'Otro equipo', pref: 'EQ', color: '#64748b' },
};
const infoTipo = (t) => TIPOS[t] || { nombre: String(t || '?').charAt(0).toUpperCase() + String(t || '').slice(1), pref: String(t || 'EQ').slice(0, 3).toUpperCase(), color: '#64748b' };
const ESTADOS = ['Operativo', 'Operativo con observaciones', 'Con falla', 'Fuera de servicio'];
const COLOR_ESTADO = { 'Operativo': '#16a34a', 'Operativo con observaciones': '#ca8a04', 'Con falla': '#dc2626', 'Fuera de servicio': '#6b7280' };
const ETIQUETAS_EQUIPO = ['Placa', 'General', 'Montaje', 'Eje / Medida', 'Entorno', 'Falla', 'Otro'];
const ETIQUETAS_LUGAR = ['General', 'Acceso', 'Entorno', 'Instalación', 'Seguridad', 'Falla', 'Otro'];
const ENTIDADES = ['sitios', 'areas', 'sistemas', 'equipos', 'fotos', 'notas'];
const ENT_NIVEL = { sitio: 'sitios', area: 'areas', sistema: 'sistemas', equipo: 'equipos' };
const ROLES = { admin: 'Administrador', tecnico: 'Técnico (crea levantamientos)', lector: 'Solo lectura' };
const MAX_VIDEO_MB = 300;
const CHUNK = 2 * 1024 * 1024; // 2 MB por parte (múltiplo de 256 KB, requisito de Drive)

const S = { cfg: { horasEdicion: 48 }, solicitudesPend: 0, usuario: null, apiUrl: '', plantillas: [], usuarios: [], ultimaSync: 0, sincronizando: false,
  etiqueta: { equipo: 'Placa', lugar: 'General' } };

/* ===================== Utilidades ===================== */

function toast(msg, ms = 2500) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function fecha(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleDateString('es-CL', { day: '2-digit', month: 'short' }) + ' ' + d.toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
}
const fechaLarga = (iso) => (iso ? new Date(iso).toLocaleDateString('es-CL', { day: '2-digit', month: 'long', year: 'numeric' }) : '—');
const mb = (n) => (Number(n || 0) / 1048576).toFixed(n > 10485760 ? 0 : 1) + ' MB';

// URLs temporales de videos (se liberan al cambiar de pantalla)
const URLS = [];
function objURL(blob) { const u = URL.createObjectURL(blob); URLS.push(u); return u; }
function liberarURLs() { while (URLS.length) URL.revokeObjectURL(URLS.pop()); }

async function guardar(ent, rec) {
  const ahora = ahoraISO();
  if (!rec.creadoEn) { rec.creadoEn = ahora; rec.creadoPor = S.usuario.nombre; }
  rec.actualizadoEn = ahora;
  rec.actualizadoPor = S.usuario.nombre;
  rec._dirty = true;
  await DB.put(ent, rec);
  actualizarBadge();
  return rec;
}

async function hijos(ent, campoPadre, idPadre) {
  return (await DB.all(ent)).filter((r) => vivo(r) && r[campoPadre] === idPadre);
}

function plantilla(tipo) { return S.plantillas.filter((p) => p.tipo === tipo); }
function tiposDisponibles() {
  const t = [...new Set(S.plantillas.map((p) => p.tipo).filter((x) => !x.startsWith('_')))];
  const orden = Object.keys(TIPOS);
  return t.sort((a, b) => (orden.indexOf(a) + 1 || 99) - (orden.indexOf(b) + 1 || 99));
}

function avance(tipo, datos) {
  const req = plantilla(tipo).filter((p) => p.obligatorio);
  const ok = req.filter((p) => String((datos || {})[p.campo] ?? '').trim() !== '').length;
  return { ok, total: req.length };
}

/* ===================== Permisos ===================== */
// Cada Sitio es un levantamiento: lo edita su responsable, sus colaboradores o un administrador.
// Los demás usuarios autorizados lo ven en modo solo lectura.

const esAdmin = () => S.usuario?.rol === 'admin';
const puedeCrearSitio = () => S.usuario && S.usuario.rol !== 'lector';
const listaCorreos = (s) => [...new Set(String(s || '').split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => x.includes('@')))];
function esDuenoSitio(s) {
  if (!s || !S.usuario) return false;
  return s.dueno ? String(s.dueno).toLowerCase() === S.usuario.email : s.creadoPor === S.usuario.nombre;
}
const esMiembro = (s) => !!s && !!S.usuario && (esDuenoSitio(s) || listaCorreos(s.colaboradores).includes(S.usuario.email));
// Plazo de edición: HORAS_EDICION desde que se creó el levantamiento, o hasta donde diga el permiso que dio el admin
function permisoHasta(s) {
  try { return Number(JSON.parse(s.permisos || '{}')[S.usuario.email]) || 0; } catch (e) { return 0; }
}
function ventana(s, comoAdmin = esAdmin()) {
  if (comoAdmin) return { abierto: true, tipo: 'admin' };
  const creado = Date.parse(s.creadoEn || '');
  const limite = isNaN(creado) ? Infinity : creado + (S.cfg.horasEdicion || 48) * 3600000;
  const p = permisoHasta(s), ahora = Date.now();
  if (ahora <= limite) return { abierto: true, tipo: 'plazo', hasta: Math.max(limite, p) };
  if (ahora <= p) return { abierto: true, tipo: 'permiso', hasta: p };
  return { abierto: false, tipo: 'cerrado' };
}
function puedeEditarSitio(s) {
  if (!s || !S.usuario) return false;
  return esAdmin() || (esMiembro(s) && ventana(s).abierto);
}
const gestionaSitio = (s) => esAdmin() || (esDuenoSitio(s) && ventana(s).abierto);
function quedan(ms) {
  const h = Math.max(0, (ms - Date.now()) / 3600000);
  return h >= 48 ? `${Math.floor(h / 24)} días` : h >= 1 ? `${Math.floor(h)} h` : `${Math.max(1, Math.round(h * 60))} min`;
}
async function solicitarPermiso(sitioId) {
  if (!navigator.onLine) return toast('Necesitas señal para pedir permiso');
  const motivo = prompt('¿Qué necesitas modificar? (el administrador verá este mensaje)');
  if (motivo === null) return;
  try {
    const r = await api('solicitarPermiso', { sitioId, motivo });
    toast(r.repetida ? 'Ya tienes una solicitud pendiente para este levantamiento' : 'Solicitud enviada al administrador ✓', 4000);
  } catch (e) { toast(e.message, 5000); }
}

async function sitioIdDe(ent, rec) {
  if (!rec) return null;
  if (ent === 'sitios') return rec.id;
  if (ent === 'areas') return rec.sitioId;
  if (ent === 'sistemas') return rec.areaId ? (await DB.get('areas', rec.areaId))?.sitioId : rec.sitioId;
  if (ent === 'equipos') { const [n, p] = padreEquipo(rec); return n === 'sitio' ? p : sitioIdDe(ENT_NIVEL[n], await DB.get(ENT_NIVEL[n], p)); }
  if (ent === 'fotos') { const e = ENT_NIVEL[nivelDe(rec)]; return sitioIdDe(e, await DB.get(e, padreDe(rec))); }
  return null;
}
async function puedeEditarEnt(ent, rec) {
  if (esAdmin()) return true;
  return puedeEditarSitio(await DB.get('sitios', await sitioIdDe(ent, rec)));
}
function nombreDe(email) {
  if (!email) return '—';
  const u = S.usuarios.find((x) => x.email === String(email).toLowerCase());
  return u ? u.nombre : String(email).split('@')[0];
}
function etiquetaRol(s) {
  if (esMiembro(s) && !esAdmin() && !ventana(s).abierto) return '<span class="rol r-lect">🔒 Cerrado</span>';
  if (esDuenoSitio(s)) return '<span class="rol r-dueno">Responsable</span>';
  if (listaCorreos(s.colaboradores).includes(S.usuario.email)) return '<span class="rol r-colab">Colaborador</span>';
  if (esAdmin()) return '<span class="rol r-admin">Admin</span>';
  return '<span class="rol r-lect">Solo lectura</span>';
}
function bloquear(contenedor) {
  $$('input, select, textarea', contenedor).forEach((el) => { if (!el.closest('.siempre-activo')) el.disabled = true; });
  $$('.solo-edicion', contenedor).forEach((el) => el.remove());
}

/* ===================== Comunicación con el servidor ===================== */

async function api(accion, datos = {}, timeout = 60000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(S.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ accion, sesion: S.usuario?.sesion, ...datos }),
      signal: ctrl.signal,
      redirect: 'follow',
    });
    const j = await r.json();
    if (!j.ok) {
      const msg = j.error || 'Error del servidor';
      if (msg.startsWith('SESION:')) { S.sesionVencida = true; avisoSesion(); throw new Error(msg.slice(7).trim()); }
      throw new Error(msg);
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('El servidor tardó demasiado en responder');
    throw e;
  } finally {
    clearTimeout(t);
  }
}

function avisoSesion() { $('#avisoSesion').hidden = !(S.usuario && S.sesionVencida); }

const sinDirty = ({ _dirty, _pending, ...r }) => r;

async function contarPendientes() {
  let n = 0;
  for (const e of ENTIDADES) n += (await DB.all(e)).filter((r) => r._dirty || r._pending).length;
  return n;
}

async function actualizarBadge() {
  const n = await contarPendientes();
  const b = $('#badge');
  b.textContent = n;
  b.hidden = n === 0;
}

function aBase64(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).replace(/^data:.*?;base64,/, ''));
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
}
function deBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Quita de este equipo lo que pertenece a levantamientos que el usuario no puede ver (no toca cambios sin subir)
async function purgarNoVisibles(vis) {
  const L = {};
  for (const e of ENTIDADES) L[e] = await DB.all(e);
  const M = mapas(L.areas, L.sistemas);
  const E = Object.fromEntries(L.equipos.map((e) => [e.id, e]));
  const porNivel = (n, p) => (n === 'sitio' ? p : n === 'area' ? M.A[p]?.sitioId : n === 'sistema' ? M.sitioSis(M.Si[p]) : (E[p] ? M.sitioEq(E[p]) : undefined));
  const sitioDe = { sitios: (r) => r.id, areas: (r) => r.sitioId, sistemas: (r) => M.sitioSis(r), equipos: (r) => M.sitioEq(r),
    fotos: (f) => porNivel(nivelDe(f), padreDe(f)), notas: (x) => porNivel(x.nivel, x.padreId) };
  let n = 0;
  for (const ent of ENTIDADES) {
    for (const r of L[ent]) {
      if (r._dirty || r._pending) continue;
      const sid = sitioDe[ent](r);
      if (sid && !vis.has(sid)) { await DB.del(ent, r.id); if (ent === 'fotos') await DB.del('blobs', r.id); n++; }
    }
  }
  return n;
}

async function sincronizar({ silencioso = false, completa = false } = {}) {
  if (S.sincronizando || !S.usuario) return;
  if (S.sesionVencida && silencioso) return;
  if (!navigator.onLine) { if (!silencioso) toast('Sin conexión. Se sincronizará al volver la señal.'); return; }
  S.sincronizando = true;
  $('#btnSync').classList.add('girando');
  try {
    // 1) Enviar cambios locales (registros)
    const cambios = {};
    const enviados = [];
    for (const e of ENTIDADES) {
      const sucios = (await DB.all(e)).filter((r) => r._dirty && !r._pending);
      if (sucios.length) {
        cambios[e] = sucios.map(sinDirty);
        sucios.forEach((r) => enviados.push([e, r.id, r.actualizadoEn]));
      }
    }
    const desde = completa ? 0 : S.ultimaSync;
    const res = await api('sync', { cambios, desde }, 90000);

    // 2) Marcar enviados como sincronizados (si no se editaron mientras tanto)
    for (const [e, id, act] of enviados) {
      const r = await DB.get(e, id);
      if (r && r.actualizadoEn === act) { r._dirty = false; await DB.put(e, r); }
    }

    // 3) Recibir cambios de otros técnicos
    for (const e of ENTIDADES) {
      for (const rec of res.datos[e] || []) {
        const local = await DB.get(e, rec.id);
        if (local && (local._dirty || local._pending) && String(local.actualizadoEn) > String(rec.actualizadoEn)) continue;
        await DB.put(e, { ...rec, _dirty: false, _pending: false });
      }
    }

    // 4) Cambios rechazados por el servidor (sin permiso o alguien editó después): queda la versión del servidor
    let sinPermiso = 0;
    for (const x of res.rechazados || []) {
      if (x.motivo === 'permiso' || x.motivo === 'cerrado') sinPermiso++;
      if (x.motivo === 'cerrado') S.huboCerrado = true;
      if (x.rec) await DB.put(x.ent, { ...x.rec, _dirty: false, _pending: false });
      else { await DB.del(x.ent, x.id); if (x.ent === 'fotos') await DB.del('blobs', x.id); }
    }

    if (res.yo) { Object.assign(S.usuario, res.yo); await DB.setMeta('usuario', S.usuario); }
    if (res.usuarios) { S.usuarios = res.usuarios; await DB.setMeta('usuarios', S.usuarios); }
    if (res.config) { S.cfg = res.config; await DB.setMeta('cfg', S.cfg); }
    // Visibilidad: se borran de este equipo los levantamientos que el usuario ya no puede ver
    if ('visibles' in res) {
      const prev = await DB.meta('visibles', undefined);
      await DB.setMeta('visibles', res.visibles);
      if (res.visibles) await purgarNoVisibles(new Set(res.visibles));
      const ganoAcceso = res.visibles === null ? prev !== null && prev !== undefined : Array.isArray(prev) && res.visibles.some((id) => !prev.includes(id));
      if (ganoAcceso && !completa) S.pedirCompleta = true;
    }
    S.solicitudesPend = res.solicitudesPend || 0;
    S.plantillas = res.plantillas || S.plantillas;
    await DB.setMeta('plantillas', S.plantillas);
    S.ultimaSync = res.ahora;
    await DB.setMeta('ultimaSync', S.ultimaSync);

    // 5) Subir fotos y videos pendientes (primero fotos, después videos)
    const pendientes = (await DB.all('fotos')).filter((f) => f._pending && !f.eliminado)
      .sort((a, b) => (a.tipo === 'video') - (b.tipo === 'video'));
    let subidas = 0, fallidas = 0, ultimoError = '';
    for (const f of pendientes) {
      const blob = await DB.get('blobs', f.id);
      if (!blob) continue;
      try {
        const srv = f.tipo === 'video' ? await subirVideo(f, blob) : (await api('foto', { foto: sinDirty(f), base64: blob.data }, 120000)).foto;
        const actual = await DB.get('fotos', f.id);
        if (!actual) continue;
        await DB.put('fotos', { ...actual, driveId: srv.driveId, url: srv.url, archivo: srv.archivo, _pending: false,
          _dirty: actual.actualizadoEn !== f.actualizadoEn });
        subidas++;
      } catch (err) {
        fallidas++; ultimoError = err.message;
        if (/conexi|fetch|tardó/i.test(err.message)) break;
      }
    }

    if (!silencioso || sinPermiso || fallidas) {
      let msg = 'Sincronizado ✓' + (subidas ? ` · ${subidas} archivo(s) subidos` : '');
      if (sinPermiso) msg += S.huboCerrado ? ` · ${sinPermiso} cambio(s) no guardados: el levantamiento está cerrado (pide permiso al administrador)`
        : ` · ${sinPermiso} cambio(s) no guardados: ese levantamiento es de otra persona`;
      S.huboCerrado = false;
      if (fallidas) msg += ` · ${fallidas} archivo(s) pendientes (${ultimoError})`;
      toast(msg, sinPermiso || fallidas ? 6000 : 2500);
    }
    if (S.pedirCompleta) { S.pedirCompleta = false; setTimeout(() => sincronizar({ silencioso: true, completa: true }), 300); }
    const ruta = location.hash.split('/')[1] || '';
    if (!['equipo', 'form', 'nuevo', 'foto', 'reporte', 'admin'].includes(ruta)) render();
    return true;
  } catch (err) {
    if (!silencioso) toast('No se pudo sincronizar: ' + err.message, 4000);
  } finally {
    S.sincronizando = false;
    $('#btnSync').classList.remove('girando');
    actualizarBadge();
  }
}

/* ===================== Fotos y videos ===================== */

const nivelDe = (f) => f.nivel || 'equipo';
const padreDe = (f) => f.padreId || f.equipoId;
const esVideo = (f) => f.tipo === 'video';
const rutaNivel = (nivel, id) => `#/${nivel}/${id}`;

async function medios(nivel, padreId) {
  return (await DB.all('fotos')).filter((f) => vivo(f) && nivelDe(f) === nivel && padreDe(f) === padreId)
    .sort((a, b) => String(a.creadoEn).localeCompare(String(b.creadoEn)));
}

function comprimir(file, max = 1920, calidad = 0.8) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      res(c.toDataURL('image/jpeg', calidad));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('No se pudo leer la imagen')); };
    img.src = url;
  });
}

/* ---- Fecha y hora en que se tomó la foto/video ---- */
// 1) EXIF de la cámara (DateTimeOriginal)  2) fecha del archivo  3) momento en que se cargó en la app
// Lee del EXIF de la foto: fecha de la toma y coordenadas GPS (si la cámara las guardó)
async function leerExif(file) {
  const out = {};
  try {
    const v = new DataView(await file.slice(0, 256 * 1024).arrayBuffer());
    if (v.getUint16(0) !== 0xFFD8) return out;
    let o = 2;
    while (o + 4 < v.byteLength) {
      const marca = v.getUint16(o), largo = v.getUint16(o + 2);
      if (marca === 0xFFE1 && v.getUint32(o + 4) === 0x45786966) { // "Exif"
        const t = o + 10, le = v.getUint16(t) === 0x4949;
        const u16 = (x) => v.getUint16(x, le), u32 = (x) => v.getUint32(x, le);
        const texto = (x, n) => { let r = ''; for (let i = 0; i < n; i++) { const c = v.getUint8(x + i); if (!c) break; r += String.fromCharCode(c); } return r; };
        const racional = (x) => { const d = u32(x + 4); return d ? u32(x) / d : 0; };
        const leerIFD = (ifd) => {
          const r = {}; const n = u16(t + ifd);
          for (let i = 0; i < n; i++) {
            const e = t + ifd + 2 + i * 12, tag = u16(e), tipo = u16(e + 2), cnt = u32(e + 4);
            const dato = cnt * (tipo === 5 ? 8 : 1) > 4 ? t + u32(e + 8) : e + 8;
            if (tag === 0x8769 || tag === 0x8825) r[tag] = u32(e + 8);
            else if (tipo === 2) r[tag] = texto(dato, cnt);
            else if (tipo === 5) r[tag] = Array.from({ length: cnt }, (_, k) => racional(dato + k * 8));
          }
          return r;
        };
        const ifd0 = leerIFD(u32(t + 4));
        const ex = ifd0[0x8769] ? leerIFD(ifd0[0x8769]) : {};
        const f = ex[0x9003] || ex[0x9004] || ifd0[0x0132];
        const m = typeof f === 'string' && f.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
        if (m && m[1] !== '0000') {
          const off = ex[0x9011];
          const d = typeof off === 'string' && /^[+-]\d{2}:\d{2}$/.test(off)
            ? new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${off}`)
            : new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
          if (!isNaN(d)) out.fecha = d.toISOString();
        }
        if (ifd0[0x8825]) {
          const g = leerIFD(ifd0[0x8825]);
          const dms = (a) => (Array.isArray(a) && a.length === 3 ? a[0] + a[1] / 60 + a[2] / 3600 : NaN);
          let lat = dms(g[2]), lng = dms(g[4]);
          if (g[1] === 'S') lat = -lat;
          if (g[3] === 'W') lng = -lng;
          if (isFinite(lat) && isFinite(lng) && (lat || lng)) { out.lat = lat; out.lng = lng; }
        }
        return out;
      }
      if ((marca & 0xFF00) !== 0xFF00) break;
      o += 2 + largo;
    }
  } catch (e) { /* sin EXIF */ }
  return out;
}
// GPS del teléfono (solo para fotos/videos tomados en el momento con la cámara)
function posicionActual(ms = 8000) {
  return new Promise((res) => {
    if (S.pos && Date.now() - S.pos.t < 120000) return res(S.pos);
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(
      (p) => { S.pos = { lat: p.coords.latitude, lng: p.coords.longitude, t: Date.now() }; res(S.pos); },
      () => res(null), { enableHighAccuracy: true, timeout: ms, maximumAge: 120000 });
  });
}
async function fechaToma(file, desdeCamara = false) {
  const ex = /jpe?g/i.test(file.type || file.name) ? await leerExif(file) : {};
  const out = {};
  if (ex.fecha) Object.assign(out, { tomadaEn: ex.fecha, fechaOrigen: 'camara' });
  else {
    const lm = Number(file.lastModified) || 0;
    if (lm > Date.parse('2000-01-01') && lm <= Date.now() + 60000) Object.assign(out, { tomadaEn: new Date(lm).toISOString(), fechaOrigen: 'archivo' });
    else Object.assign(out, { tomadaEn: ahoraISO(), fechaOrigen: 'app' });
  }
  if (ex.lat !== undefined) { out.lat = ex.lat.toFixed(6); out.lng = ex.lng.toFixed(6); }
  else if (desdeCamara) { const p = await posicionActual(); if (p) { out.lat = p.lat.toFixed(6); out.lng = p.lng.toFixed(6); } }
  return out;
}
// Fecha a mostrar: la de la toma; para fotos antiguas (antes de v2.2), la fecha en que se cargó
const fechaDeMedio = (f) => f.tomadaEn || f.creadoEn;
const fechaHora = (iso) => (iso ? new Date(iso).toLocaleString('es-CL', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
const ORIGEN_FECHA = { camara: 'según la cámara', archivo: 'según el archivo', app: 'al cargarla en la app' };

async function agregarMedios(nivel, padreId, archivos, desdeCamara = false) {
  const etq = S.etiqueta[nivel === 'equipo' ? 'equipo' : 'lugar'];
  for (const file of archivos) {
    try {
      const base = { id: uid(), nivel, padreId, equipoId: nivel === 'equipo' ? padreId : '', etiqueta: etq, nota: '',
        archivo: '', driveId: '', url: '', eliminado: false, _pending: true, ...(await fechaToma(file, desdeCamara)) };
      if (String(file.type).startsWith('video/') || /\.(mp4|mov|3gp|webm|m4v)$/i.test(file.name || '')) {
        if (file.size > MAX_VIDEO_MB * 1048576) { toast(`Video muy grande (${mb(file.size)}). Máximo ${MAX_VIDEO_MB} MB: graba clips más cortos.`, 5000); continue; }
        const mime = file.type || 'video/mp4';
        await DB.put('blobs', { id: base.id, blob: new Blob([file], { type: mime }), mime });
        await guardar('fotos', { ...base, tipo: 'video', mime, tamano: file.size });
      } else {
        const data = await comprimir(file);
        await DB.put('blobs', { id: base.id, data });
        await guardar('fotos', { ...base, tipo: 'foto', mime: 'image/jpeg', tamano: Math.round(data.length * 0.75) });
      }
    } catch (e) { toast(e.message); }
  }
  await pintarMedios(nivel, padreId);
}

async function subirVideo(f, b) {
  const total = b.blob.size;
  const datos = { foto: sinDirty(f), total };
  let r = await api('videoInicio', datos, 90000);
  let reintentos = 0;
  while (!r.completo) {
    const inicio = r.recibido || 0;
    const parte = b.blob.slice(inicio, Math.min(inicio + CHUNK, total));
    toast(`Subiendo video ${f.etiqueta}: ${Math.round((inicio / total) * 100)}%`, 8000);
    try {
      r = await api('videoParte', { foto: sinDirty(f), inicio, base64: await aBase64(parte) }, 180000);
    } catch (e) {
      if (e.message === 'REINICIAR' && reintentos++ < 2) { r = await api('videoInicio', datos, 90000); continue; }
      throw e;
    }
  }
  return r.foto;
}

// Descarga desde el servidor una foto que no está en este teléfono y la deja guardada
const descargando = {};
async function traerFoto(f) {
  const ya = await DB.get('blobs', f.id);
  if (ya && ya.data) return ya.data;
  if (!f.driveId || !navigator.onLine || !S.usuario) return null;
  if (!descargando[f.id]) {
    descargando[f.id] = api('verFoto', { id: f.id }, 90000)
      .then(async (r) => { await DB.put('blobs', { id: f.id, data: r.data, remota: true }); return r.data; })
      .catch(() => null)
      .finally(() => { delete descargando[f.id]; });
  }
  return descargando[f.id];
}

// Descarga un video por partes (2 MB) y lo deja guardado en el teléfono
async function traerVideo(f, alAvanzar = () => {}) {
  const ya = await DB.get('blobs', f.id);
  if (ya && ya.blob) return ya.blob;
  if (!f.driveId || !navigator.onLine) return null;
  const partes = [];
  let inicio = 0, total = 1, mime = f.mime || 'video/mp4';
  while (inicio < total) {
    const r = await api('verParte', { id: f.id, inicio }, 120000);
    total = r.total; if (r.mime) mime = f.mime || r.mime;
    const bytes = deBase64(r.base64);
    if (!bytes.length) break;
    partes.push(bytes);
    inicio += bytes.length;
    alAvanzar(inicio, total);
  }
  const blob = new Blob(partes, { type: mime });
  await DB.put('blobs', { id: f.id, blob, mime, remota: true });
  return blob;
}

const limpiarArchivo = (s) => String(s || '').replace(/[\\/:*?"<>|#]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Archivo';

async function blobDeMedio(f, alAvanzar) {
  if (esVideo(f)) return traerVideo(f, alAvanzar);
  const data = await traerFoto(f);
  return data ? (await fetch(data)).blob() : null;
}

function descargarBlob(blob, nombre) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nombre;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// Descarga 1 archivo directo, o varios juntos en un ZIP
async function descargarMedios(lista, base) {
  const ext = (f) => (esVideo(f) ? ({ 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/3gpp': '.3gp' }[String(f.mime).toLowerCase()] || '.mp4') : '.jpg');
  const cont = {};
  const nombre = (f) => { const b = limpiarArchivo(`${base}_${f.etiqueta || 'Archivo'}`); cont[b] = (cont[b] || 0) + 1; return `${b}_${String(cont[b]).padStart(2, '0')}${ext(f)}`; };
  try {
    if (lista.length === 1) {
      toast('Preparando descarga…', 15000);
      const blob = await blobDeMedio(lista[0], (n, t) => toast(`Descargando ${Math.round((n / t) * 100)}%…`, 15000));
      if (!blob) return toast('No disponible: necesitas señal para traerlo de Drive', 4000);
      descargarBlob(blob, nombre(lista[0]));
      toast('Descarga lista ✓');
      return;
    }
    const zip = new JSZip();
    let faltan = 0, i = 0;
    for (const f of lista) {
      toast(`Preparando ${++i}/${lista.length}…`, 30000);
      const blob = await blobDeMedio(f);
      if (blob) zip.file(nombre(f), blob); else faltan++;
    }
    const z = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
    descargarBlob(z, limpiarArchivo(base) + '.zip');
    toast(`ZIP listo ✓${faltan ? ` (${faltan} sin señal, no incluidos)` : ''}`, 4000);
  } catch (e) { toast('No se pudo descargar: ' + e.message, 5000); }
}

function modalOpciones(titulo, opciones, alElegir) {
  const fondo = document.createElement('div');
  fondo.className = 'modal';
  fondo.innerHTML = `<div class="hoja"><h3>${esc(titulo)}</h3>
    ${opciones.map((o, i) => `<button class="opcion ${o.clase || ''}" data-i="${i}">${o.html}</button>`).join('')}
    <button class="btn" data-cerrar>Cancelar</button></div>`;
  document.body.appendChild(fondo);
  fondo.onclick = (ev) => {
    const b = ev.target.closest('[data-i]');
    if (b) { fondo.remove(); alElegir(opciones[Number(b.dataset.i)].v); }
    else if (ev.target === fondo || ev.target.hasAttribute('data-cerrar')) fondo.remove();
  };
}

// Lugares del mismo levantamiento a donde se pueden mover fotos/videos
async function destinosMover(nivel, padreId) {
  const sid = await sitioIdDe(ENT_NIVEL[nivel], await DB.get(ENT_NIVEL[nivel], padreId));
  const sitio = await DB.get('sitios', sid);
  const arbol = await arbolSitio(sid);
  const out = [];
  const add = (nv, id, html, clase) => { if (!(nv === nivel && id === padreId)) out.push({ v: `${nv}|${id}`, html, clase }); };
  const eqs = (l, clase) => l.forEach((e) => add('equipo', e.id, `${chipTipo(e.tipo)} ${esc(e.tag)}`, clase));
  const sis = (s, c1, c2) => { add('sistema', s.id, `▸ Sistema: ${esc(s.nombre)}`, c1); eqs(s.equipos, c2); };
  add('sitio', sid, `📍 General del sitio: ${esc(sitio?.nombre || '')}`, 'n0');
  arbol.areas.forEach((a) => { add('area', a.id, `▸ Área: ${esc(a.nombre)}`, 'n1'); a.sistemas.forEach((s) => sis(s, 'n2', 'n3')); eqs(a.equipos, 'n2'); });
  arbol.sistemas.forEach((s) => sis(s, 'n1', 'n2'));
  eqs(arbol.equipos, 'n1');
  return out;
}

function panelMedios(nivel, titulo = 'Fotos y videos') {
  const grupo = nivel === 'equipo' ? 'equipo' : 'lugar';
  const lista = grupo === 'equipo' ? ETIQUETAS_EQUIPO : ETIQUETAS_LUGAR;
  if (!lista.includes(S.etiqueta[grupo])) S.etiqueta[grupo] = lista[0];
  return `<section class="panel fotos-panel">
    <div class="fila-tit medios-tit"><h3>${esc(titulo)} <span id="nFotos">0</span></h3>
      <div class="medios-acc"><button type="button" class="btn chico" id="btnSel">☑ Seleccionar</button>
        <button type="button" class="btn chico" id="btnBajarTodo">⬇ Descargar todas</button></div></div>
    <div id="barraSel" class="barra-sel" hidden>
      <b id="nSel">0 seleccionadas</b>
      <button type="button" class="btn chico" id="selTodas">Marcar todas</button>
      <button type="button" class="btn chico" id="selBajar">⬇ Descargar</button>
      <button type="button" class="btn chico solo-edicion" id="selEtq">🏷 Cambiar etiqueta</button>
      <button type="button" class="btn chico solo-edicion" id="selMover">↪ Mover a…</button>
      <button type="button" class="btn chico peligro solo-edicion" id="selBorrar">🗑 Eliminar</button>
      <button type="button" class="btn chico" id="selSalir">Listo</button>
    </div>
    <div class="solo-edicion">
      <div class="etiquetas">${lista.map((x) => `<button type="button" class="etq-btn ${x === S.etiqueta[grupo] ? 'activa' : ''}" data-etq="${esc(x)}">${esc(x)}</button>`).join('')}</div>
      <div class="botones-foto">
        <label class="btn primario">📷 Foto<input id="inCam" type="file" accept="image/*" capture="environment" hidden></label>
        <label class="btn primario">🎥 Video<input id="inVid" type="file" accept="video/*" capture="environment" hidden></label>
        <label class="btn">Galería<input id="inGal" type="file" accept="image/*,video/*" multiple hidden></label>
      </div>
    </div>
    <div id="gridFotos" class="grid-fotos"></div>
  </section>`;
}

function activarMedios(nivel, padreId) {
  const grupo = nivel === 'equipo' ? 'equipo' : 'lugar';
  S.modoSel = false; S.sel = new Set();
  const cont = $('#gridFotos');
  const repintar = () => pintarMedios(nivel, padreId);
  const elegidas = async () => (await medios(nivel, padreId)).filter((f) => S.sel.has(f.id));
  const modo = (on) => {
    S.modoSel = on; S.sel = new Set();
    $('#barraSel').hidden = !on; $('#btnSel').hidden = on; $('#btnBajarTodo').hidden = on;
    repintar();
  };
  const nombreBase = async () => { const p = await DB.get(ENT_NIVEL[nivel], padreId); return limpiarArchivo((p && (p.tag || p.nombre)) || 'Fotos'); };
  const conSel = async (fn) => { const l = await elegidas(); if (!l.length) return toast('Marca al menos un archivo'); await fn(l); };

  cont.onclick = async (ev) => {
    const baj = ev.target.closest('[data-bajar]');
    const tile = ev.target.closest('.foto');
    if (baj) {
      ev.preventDefault(); ev.stopPropagation();
      const f = await DB.get('fotos', baj.dataset.bajar);
      await descargarMedios([f], await nombreBase());
      return;
    }
    if (tile && S.modoSel) {
      ev.preventDefault();
      const id = tile.dataset.id;
      if (S.sel.has(id)) S.sel.delete(id); else S.sel.add(id);
      tile.classList.toggle('sel', S.sel.has(id));
      $('#nSel').textContent = `${S.sel.size} seleccionada${S.sel.size === 1 ? '' : 's'}`;
    }
  };
  $('#btnSel').onclick = () => modo(true);
  $('#selSalir').onclick = () => modo(false);
  $('#btnBajarTodo').onclick = async () => {
    const l = await medios(nivel, padreId);
    if (!l.length) return toast('No hay archivos');
    await descargarMedios(l, await nombreBase());
  };
  $('#selTodas').onclick = async () => {
    const l = await medios(nivel, padreId);
    S.sel = S.sel.size === l.length ? new Set() : new Set(l.map((f) => f.id));
    repintar();
  };
  $('#selBajar').onclick = () => conSel(async (l) => descargarMedios(l, await nombreBase()));
  const bEtq = $('#selEtq');
  if (bEtq) bEtq.onclick = () => conSel(async (l) => {
    const lista = grupo === 'equipo' ? ETIQUETAS_EQUIPO : ETIQUETAS_LUGAR;
    modalOpciones(`Etiqueta para ${l.length} archivo(s)`, lista.map((x) => ({ v: x, html: esc(x) })), async (v) => {
      for (const f of l) { const a = await DB.get('fotos', f.id); a.etiqueta = v; await guardar('fotos', a); }
      toast('Etiqueta cambiada ✓'); modo(false);
    });
  });
  const bMov = $('#selMover');
  if (bMov) bMov.onclick = () => conSel(async (l) => {
    const destinos = await destinosMover(nivel, padreId);
    modalOpciones(`Mover ${l.length} archivo(s) a…`, destinos, async (v) => {
      const [nv, pid] = v.split('|');
      for (const f of l) {
        const a = await DB.get('fotos', f.id);
        a.nivel = nv; a.padreId = pid; a.equipoId = nv === 'equipo' ? pid : '';
        await guardar('fotos', a);
      }
      toast(`${l.length} archivo(s) movidos ✓`); modo(false);
    });
  });
  const bBor = $('#selBorrar');
  if (bBor) bBor.onclick = () => conSel(async (l) => {
    if (!confirm(`¿Eliminar ${l.length} archivo(s)? Se eliminan para todos los usuarios.`)) return;
    for (const f of l) {
      const a = await DB.get('fotos', f.id);
      if (a._pending) await DB.del('fotos', f.id); else { a.eliminado = true; await guardar('fotos', a); }
      await DB.del('blobs', f.id);
    }
    actualizarBadge(); toast('Eliminados ✓'); modo(false);
  });
  $$('.etq-btn').forEach((b) => {
    b.onclick = () => { S.etiqueta[grupo] = b.dataset.etq; $$('.etq-btn').forEach((x) => x.classList.toggle('activa', x === b)); };
  });
  ['#inCam', '#inVid', '#inGal'].forEach((s) => {
    const el = $(s);
    if (el) el.onchange = async (ev) => { const files = [...ev.target.files]; ev.target.value = ''; await agregarMedios(nivel, padreId, files, s !== '#inGal'); };
  });
  pintarMedios(nivel, padreId);
}

async function pintarMedios(nivel, padreId) {
  const cont = $('#gridFotos');
  if (!cont) return;
  const lista = await medios(nivel, padreId);
  $('#nFotos').textContent = lista.length;
  if (S.modoSel && $('#nSel')) $('#nSel').textContent = `${S.sel.size} seleccionada${S.sel.size === 1 ? '' : 's'}`;
  if (!lista.length) {
    cont.innerHTML = `<p class="vacio">${nivel === 'equipo' ? 'Sin fotos. Empieza por la placa.' : 'Sin fotos ni videos todavía.'}</p>`;
    return;
  }
  const html = [];
  for (const f of lista) {
    const b = await DB.get('blobs', f.id);
    let dentro;
    if (esVideo(f)) {
      dentro = b && b.blob
        ? `<video src="${objURL(b.blob)}#t=0.1" muted playsinline preload="metadata"></video><span class="play">▶</span>`
        : `<div class="sin-local">▶ Video<br>${f.tamano ? mb(f.tamano) : ''}</div>`;
    } else {
      dentro = b && b.data ? `<img src="${b.data}" alt="">`
        : `<div class="sin-local" data-remota="${f.id}">${f.driveId ? (navigator.onLine ? 'Cargando…' : 'Sin señal') : 'Subiendo…'}</div>`;
    }
    html.push(`<a class="foto ${S.modoSel ? 'modo-sel' : ''} ${S.sel && S.sel.has(f.id) ? 'sel' : ''}" href="#/foto/${f.id}" data-id="${f.id}">${dentro}
      ${S.modoSel ? '<span class="chk">✓</span>' : `<button type="button" class="bajar1" data-bajar="${f.id}" aria-label="Descargar">⬇</button>`}
      <span class="etq">${esVideo(f) ? '🎥 ' : ''}${esc(f.etiqueta)}<small>${esc(fecha(fechaDeMedio(f)))}</small></span>
      ${f._pending ? '<span class="pend" title="Pendiente de subir"></span>' : ''}</a>`);
  }
  cont.innerHTML = html.join('');
  for (const f of lista) {
    const caja = cont.querySelector(`[data-remota="${f.id}"]`);
    if (!caja || !f.driveId) continue;
    const data = await traerFoto(f);
    if (data && caja.isConnected) caja.outerHTML = `<img src="${data}" alt="">`;
    else if (caja.isConnected) caja.textContent = 'Sin señal';
  }
}

/* ===================== Formularios ===================== */

function campoHTML(p, valor) {
  const id = 'f_' + p.campo;
  const req = p.obligatorio ? '<b class="req">*</b>' : '';
  const unidad = p.unidad ? `<span class="unidad">${esc(p.unidad)}</span>` : '';
  const ayuda = p.ayuda ? `<small>${esc(p.ayuda)}</small>` : '';
  const v = valor ?? '';
  let input;
  switch (p.tipoDato) {
    case 'lista':
      input = `<select id="${id}" data-k="${esc(p.campo)}"><option value="">—</option>${p.opciones
        .map((o) => `<option ${o === v ? 'selected' : ''}>${esc(o)}</option>`).join('')}${v && !p.opciones.includes(v) ? `<option selected>${esc(v)}</option>` : ''}</select>`;
      break;
    case 'sino':
      input = `<select id="${id}" data-k="${esc(p.campo)}"><option value="">—</option>${['Sí', 'No']
        .map((o) => `<option ${o === v ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
      break;
    case 'textarea':
      input = `<textarea id="${id}" data-k="${esc(p.campo)}" rows="3">${esc(v)}</textarea>`;
      break;
    case 'numero':
      input = `<input id="${id}" data-k="${esc(p.campo)}" inputmode="decimal" autocomplete="off" value="${esc(v)}">`;
      break;
    default:
      input = `<input id="${id}" data-k="${esc(p.campo)}" autocomplete="off" value="${esc(v)}">`;
  }
  return `<label class="campo ${p.obligatorio && !String(v).trim() ? 'falta' : ''}" for="${id}">
    <span class="lbl">${esc(p.etiqueta)} ${req}</span>
    <div class="ctrl">${input}${unidad}</div>${ayuda}</label>`;
}

function agrupar(campos) {
  const grupos = [];
  campos.forEach((p) => {
    let g = grupos.find((x) => x.nombre === p.grupo);
    if (!g) { g = { nombre: p.grupo, campos: [] }; grupos.push(g); }
    g.campos.push(p);
  });
  return grupos;
}

function gruposHTML(tipo, datos, abiertos = true) {
  return agrupar(plantilla(tipo)).map((g) => `<details class="grupo" ${abiertos ? 'open' : ''}>
      <summary>${esc(g.nombre)}</summary>
      <div class="campos" data-scope="datos">${g.campos.map((p) => campoHTML(p, datos[p.campo])).join('')}</div>
    </details>`).join('');
}

// Datos guardados que no pertenecen a la plantilla actual (p. ej. al cambiar el tipo de equipo). No se pierden.
function etiquetaCampo(k) {
  const p = S.plantillas.find((x) => x.campo === k) || S.plantillas.find((x) => x.campo === k.replace(/^[mr]_/, ''));
  return p ? p.etiqueta + (p.unidad ? ` [${p.unidad}]` : '') : k;
}
function otrosDatos(tipo, datos) {
  const enPlantilla = new Set(plantilla(tipo).map((p) => p.campo));
  return Object.entries(datos || {}).filter(([k, v]) => !enPlantilla.has(k) && String(v ?? '').trim());
}

function leerDatos(contenedor) {
  const datos = {};
  $$('[data-scope="datos"] [data-k]', contenedor).forEach((el) => { datos[el.dataset.k] = el.value.trim(); });
  return datos;
}

const FORM_BASE = {
  sitios: {
    titulo: 'Sitio', padre: null,
    campos: [
      { k: 'cliente', l: 'Cliente / empresa', req: true },
      { k: 'nombre', l: 'Nombre del sitio / faena / planta', req: true },
      { k: 'ubicacion', l: 'Ubicación / dirección' },
      { k: 'contacto', l: 'Contacto en sitio (nombre, teléfono)' },
      { k: 'notas', l: 'Notas', t: 'textarea' },
    ],
  },
  areas: {
    titulo: 'Área', padre: 'sitioId',
    campos: [
      { k: 'nombre', l: 'Nombre del área / zona / planta', req: true, ayuda: 'Ej: Chancado secundario, Sala de bombas' },
      { k: 'notas', l: 'Notas', t: 'textarea' },
    ],
  },
  sistemas: {
    titulo: 'Sistema', padre: 'areaId', plantilla: '_sistema',
    campos: [
      { k: 'nombre', l: 'Nombre del sistema / accionamiento', req: true, ayuda: 'Ej: Correa CV-03, Bomba B-101, Agitador TK-2' },
    ],
  },
};
const RUTA_DE = { sitios: 'sitio', areas: 'area', sistemas: 'sistema', equipos: 'equipo' };
const ENT_PADRE = { sitioId: 'sitios', areaId: 'areas', sistemaId: 'sistemas' };

/* ===================== Vistas ===================== */

function cabecera(titulo, subtitulo = '', volver = null) {
  $('#titulo').textContent = titulo;
  $('#subtitulo').textContent = subtitulo;
  const b = $('#btnVolver');
  b.hidden = !volver;
  b.onclick = () => { location.hash = volver; };
}

async function ruta(ent, id) {
  const out = {};
  if (ent === 'equipos') { const e = out.equipo = await DB.get('equipos', id); if (!e) return out; [ent, id] = ((p) => [ENT_NIVEL[p[0]], p[1]])(padreEquipo(e)); }
  if (ent === 'sistemas') { const s = out.sistema = await DB.get('sistemas', id); if (!s) return out; [ent, id] = ((p) => [ENT_NIVEL[p[0]], p[1]])(padreSistema(s)); }
  if (ent === 'areas') { out.area = await DB.get('areas', id); id = out.area?.sitioId; ent = 'sitios'; }
  if (ent === 'sitios') out.sitio = await DB.get('sitios', id);
  return out;
}

function tarjeta(href, titulo, sub, derecha = '', extra = '') {
  return `<a class="tarjeta" href="${href}">${extra}<div class="tx"><div class="t1">${titulo}</div><div class="t2">${sub}</div></div>
    <div class="der">${derecha}<svg viewBox="0 0 24 24" class="flecha"><path d="M9 5l7 7-7 7"/></svg></div></a>`;
}

function avisoSitio(sitio) {
  if (!sitio || esAdmin()) return '';
  if (esMiembro(sitio)) {
    const v = ventana(sitio);
    if (v.abierto) return `<div class="aviso-plazo">✏️ Puedes modificar este levantamiento hasta el ${fecha(v.hasta)} (quedan ${quedan(v.hasta)})${v.tipo === 'permiso' ? ' · permiso del administrador' : ''}.</div>`;
    return `<div class="aviso-cerrado">🔒 Levantamiento cerrado: pasaron más de ${S.cfg.horasEdicion || 48} h desde que se creó. Para modificarlo necesitas permiso del administrador.
      <button class="btn chico" onclick="solicitarPermiso('${sitio.id}')">Solicitar permiso de edición</button></div>`;
  }
  return avisoLectura(sitio);
}
function avisoLectura(sitio) {
  return `<div class="aviso-lectura">Solo lectura · Responsable: ${esc(nombreDe(sitio?.dueno) || sitio?.creadoPor || '—')}. Pídele que te agregue como colaborador para editar.</div>`;
}

function esperarGoogle(ms = 10000) {
  return new Promise((res) => {
    const t0 = Date.now();
    (function mirar() {
      if (window.google && google.accounts && google.accounts.id) return res(true);
      if (Date.now() - t0 > ms) return res(false);
      setTimeout(mirar, 200);
    })();
  });
}

function urlDeConfig() {
  return CONFIG.API_URL && !CONFIG.API_URL.startsWith('PEGAR') ? CONFIG.API_URL.trim() : '';
}

async function vistaLogin() {
  const reingreso = !!S.usuario;
  cabecera(CONFIG.NOMBRE_APP, reingreso ? (S.usuario.email || '') : '', reingreso ? '#/' : null);
  if (!reingreso) { ['#btnSync', '#btnAjustes', '#navInf'].forEach((x) => { $(x).hidden = true; }); document.body.classList.remove('con-nav'); }
  const urlConfig = urlDeConfig();
  const urlGuardada = urlConfig || (await DB.meta('apiUrl')) || '';
  $('#app').innerHTML = `<div class="panel login">
    <h2>${reingreso ? 'Volver a iniciar sesión' : 'Ingreso'}</h2>
    <p class="nota">${reingreso
      ? 'Tu sesión venció. Lo que tienes en este teléfono está a salvo; inicia sesión para seguir sincronizando.'
      : 'Entra con tu cuenta de Google de la empresa. La primera vez necesitas señal; después la app funciona sin conexión.'}</p>
    <div id="gBtn" class="g-btn"><p class="nota">Cargando…</p></div>
    <p class="nota centro">Solo cuentas @${esc(CONFIG.DOMINIO)} autorizadas por el administrador</p>
    ${urlConfig ? '' : `<details open><summary>Servidor</summary>
      <label class="campo"><span class="lbl">URL de Apps Script (/exec)</span><div class="ctrl"><input id="inUrl" value="${esc(urlGuardada)}"></div></label>
    </details>`}
  </div>`;
  const caja = $('#gBtn');
  if (!navigator.onLine) { caja.innerHTML = '<p class="vacio">Necesitas señal para iniciar sesión.</p>'; return; }
  if (!CONFIG.GOOGLE_CLIENT_ID || CONFIG.GOOGLE_CLIENT_ID.startsWith('PEGAR')) {
    caja.innerHTML = '<p class="vacio">Falta configurar GOOGLE_CLIENT_ID en config.js.</p>'; return;
  }
  if (!(await esperarGoogle())) {
    caja.innerHTML = '<p class="vacio">No se pudo cargar el inicio de sesión de Google. Revisa la señal y vuelve a abrir la app.</p>'; return;
  }
  google.accounts.id.initialize({
    client_id: CONFIG.GOOGLE_CLIENT_ID,
    hd: CONFIG.DOMINIO,
    auto_select: false,
    ux_mode: 'popup',
    callback: async (resp) => {
      S.apiUrl = urlConfig || ($('#inUrl') ? $('#inUrl').value.trim() : '');
      if (!S.apiUrl) { toast('Falta la URL del servidor'); return; }
      caja.innerHTML = '<p class="nota">Conectando…</p>';
      try {
        const r = await api('login', { idToken: resp.credential });
        if (reingreso && S.usuario.email && S.usuario.email !== r.email && (await contarPendientes())) {
          throw new Error(`Hay cambios sin subir de ${S.usuario.email}. Inicia sesión con esa cuenta.`);
        }
        S.usuario = { nombre: r.usuario, email: r.email, sesion: r.sesion, rol: r.rol || 'tecnico' };
        S.sesionVencida = false;
        avisoSesion();
        await DB.setMeta('apiUrl', S.apiUrl);
        await DB.setMeta('usuario', S.usuario);
        iniciarSesion();
        if (await sincronizar({ completa: true })) await DB.setMeta('migradoV2', true);
        location.hash = '#/';
        render();
      } catch (e) {
        toast(e.message === 'Failed to fetch' ? 'Sin conexión con el servidor. Revisa la URL y la señal.' : e.message, 7000);
        vistaLogin();
      }
    },
  });
  caja.innerHTML = '';
  google.accounts.id.renderButton(caja, { theme: 'filled_blue', size: 'large', shape: 'pill', text: 'signin_with', locale: 'es', width: 280 });
}

/* ---- Estructura flexible: Sitio › (Área) › (Sistema) › Equipo ----
   Un equipo puede estar dentro de un sistema, directo en un área o directo en el sitio.
   Un sistema puede estar en un área o directo en el sitio. */
const porNombre = (a, b) => String(a.nombre).localeCompare(String(b.nombre));
const CAMPO_PADRE = { sitio: 'sitioId', area: 'areaId', sistema: 'sistemaId' };
const padreEquipo = (e) => (e.sistemaId ? ['sistema', e.sistemaId] : e.areaId ? ['area', e.areaId] : ['sitio', e.sitioId]);
const padreSistema = (s) => (s.areaId ? ['area', s.areaId] : ['sitio', s.sitioId]);
const mismoPadre = (e, nivel, id) => { const [n, p] = padreEquipo(e); return n === nivel && p === id; };
async function equiposEn(nivel, id) { return (await DB.all('equipos')).filter((e) => vivo(e) && mismoPadre(e, nivel, id)).sort((a, b) => a.orden - b.orden); }
function mapas(areas, sistemas) {
  const A = Object.fromEntries(areas.map((a) => [a.id, a])), Si = Object.fromEntries(sistemas.map((s) => [s.id, s]));
  const sitioSis = (s) => (s ? (s.areaId ? A[s.areaId]?.sitioId : s.sitioId) : undefined);
  const sitioEq = (e) => (e.sistemaId ? sitioSis(Si[e.sistemaId]) : e.areaId ? A[e.areaId]?.sitioId : e.sitioId);
  const areaEq = (e) => (e.sistemaId ? Si[e.sistemaId]?.areaId : e.areaId);
  return { A, Si, sitioSis, sitioEq, areaEq };
}
async function arbolSitio(sid) {
  const [areas, sistemas, equipos] = await Promise.all(['areas', 'sistemas', 'equipos'].map((e) => DB.all(e)));
  const V = (l) => l.filter(vivo);
  const eqDe = (n, id) => V(equipos).filter((e) => mismoPadre(e, n, id)).sort((a, b) => a.orden - b.orden);
  const nodoSis = (s) => ({ ...s, equipos: eqDe('sistema', s.id) });
  return {
    areas: V(areas).filter((a) => a.sitioId === sid).sort(porNombre).map((a) => ({
      ...a, sistemas: V(sistemas).filter((s) => s.areaId === a.id).sort(porNombre).map(nodoSis), equipos: eqDe('area', a.id) })),
    sistemas: V(sistemas).filter((s) => !s.areaId && s.sitioId === sid).sort(porNombre).map(nodoSis),
    equipos: eqDe('sitio', sid),
  };
}
const ICONOS = {
  sitio: '<svg viewBox="0 0 24 24"><path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/></svg>',
  area: '<svg viewBox="0 0 24 24"><path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 12l9 4 9-4M3 17l9 4 9-4"/></svg>',
  sistema: '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="3"/><circle cx="18" cy="12" r="3"/><path d="M9 12h6"/></svg>',
  equipo: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
};
const icono = (t) => `<span class="ico ico-${t}">${ICONOS[t]}</span>`;

/* ===================== Portada y ubicación en el mapa ===================== */
const conGPS = (x) => x && x.lat !== '' && x.lng !== '' && x.lat != null && isFinite(+x.lat) && isFinite(+x.lng) && (+x.lat || +x.lng);
const mediana = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const linkMaps = (lat, lng) => `https://www.google.com/maps?q=${(+lat).toFixed(6)},${(+lng).toFixed(6)}`;

// Relaciona cada foto con su sitio (rápido, sin consultar uno por uno)
async function fotosPorSitio() {
  const [areas, sistemas, equipos, fotos] = await Promise.all(['areas', 'sistemas', 'equipos', 'fotos'].map((e) => DB.all(e)));
  const M = mapas(areas, sistemas);
  const E = Object.fromEntries(equipos.map((e) => [e.id, e]));
  const sitioDe = (f) => {
    const n = nivelDe(f), p = padreDe(f);
    if (n === 'sitio') return p;
    if (n === 'area') return M.A[p]?.sitioId;
    if (n === 'sistema') return M.sitioSis(M.Si[p]);
    return E[p] ? M.sitioEq(E[p]) : undefined;
  };
  const out = {};
  fotos.filter(vivo).forEach((f) => { const s = sitioDe(f); if (s) (out[s] = out[s] || []).push(f); });
  return out;
}

// Ubicación del levantamiento: la fijada a mano, o el centro de las fotos con GPS
function ubicacionSitio(sitio, fotos = []) {
  if (conGPS(sitio)) return { lat: +sitio.lat, lng: +sitio.lng, fuente: 'manual' };
  const g = fotos.filter(conGPS);
  if (!g.length) return null;
  return { lat: mediana(g.map((f) => +f.lat)), lng: mediana(g.map((f) => +f.lng)), fuente: 'fotos', n: g.length };
}

function crearMapa(el, puntos, { alto = 220 } = {}) {
  el.style.height = alto + 'px';
  if (!window.L) { el.innerHTML = '<p class="vacio">El mapa no se pudo cargar.</p>'; return null; }
  const m = L.map(el, { scrollWheelZoom: false, tap: true });
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(m);
  const capa = L.featureGroup().addTo(m);
  puntos.forEach((p) => {
    const mk = L.circleMarker([p.lat, p.lng], p.chico
      ? { radius: 5, color: '#fff', weight: 1.5, fillColor: '#2563eb', fillOpacity: .9 }
      : { radius: 10, color: '#fff', weight: 3, fillColor: '#f59e0b', fillOpacity: 1 }).addTo(capa);
    if (p.popup) mk.bindPopup(p.popup);
  });
  if (puntos.length > 1) m.fitBounds(capa.getBounds().pad(0.25), { maxZoom: 15 });
  else if (puntos.length === 1) m.setView([puntos[0].lat, puntos[0].lng], 14);
  else m.setView([-33.45, -70.66], 4);
  setTimeout(() => m.invalidateSize(), 200);
  if (!navigator.onLine) el.insertAdjacentHTML('beforeend', '<div class="mapa-aviso">Sin señal: el mapa de fondo no carga, pero los puntos están bien ubicados.</div>');
  return m;
}

async function pintarPortada(cont, fotoId) {
  if (!cont || !fotoId) return;
  const f = await DB.get('fotos', fotoId);
  if (!vivo(f)) return;
  const data = await traerFoto(f);
  if (data && cont.isConnected) cont.innerHTML = `<img src="${data}" alt="">`;
}

async function usarComoPortada(fotoId) {
  const f = await DB.get('fotos', fotoId);
  const sid = await sitioIdDe('fotos', f);
  const s = await DB.get('sitios', sid);
  if (!s) return;
  s.portadaId = fotoId;
  await guardar('sitios', s);
  toast('Portada del levantamiento actualizada ✓');
}

async function fijarUbicacion(sitioId, quitar = false) {
  const s = await DB.get('sitios', sitioId);
  if (quitar) { s.lat = ''; s.lng = ''; }
  else {
    toast('Buscando tu ubicación GPS…', 15000);
    const p = await posicionActual(20000);
    if (!p) return toast('No se pudo obtener el GPS. Revisa que la app tenga permiso de ubicación.', 5000);
    s.lat = p.lat.toFixed(6); s.lng = p.lng.toFixed(6);
  }
  await guardar('sitios', s);
  toast(quitar ? 'Se usará la ubicación de las fotos ✓' : 'Ubicación fijada ✓');
  render();
}

// Ubicar un levantamiento a mano: buscando la dirección o tocando el mapa (sirve también desde el PC)
async function elegirUbicacion(sitioId) {
  const s = await DB.get('sitios', sitioId);
  if (!puedeEditarSitio(s)) return toast('Este levantamiento está cerrado. Pide permiso al administrador.', 4000);
  if (!navigator.onLine || !window.L) return toast('Necesitas señal para usar el mapa');
  const fondo = document.createElement('div');
  fondo.className = 'modal';
  fondo.innerHTML = `<div class="hoja hoja-mapa"><h3>📍 Ubicar: ${esc(s.nombre)}</h3>
    <div class="fila-add"><div class="ctrl"><input id="busUbic" value="${esc(s.ubicacion || '')}" placeholder="Buscar lugar o dirección (ej: Salar de Atacama)"></div>
      <button class="btn" id="btnBus">Buscar</button></div>
    <div id="resBus" class="res-bus"></div>
    <div id="mapaPick" class="mapa"></div>
    <p class="nota">Toca el mapa para marcar el lugar exacto. Puedes acercar con + o con dos dedos.</p>
    <div class="acciones"><button class="btn primario" id="okUbic" disabled>Guardar ubicación</button><button class="btn" data-cerrar>Cancelar</button></div></div>`;
  document.body.appendChild(fondo);
  const porSitio = await fotosPorSitio();
  const ini = ubicacionSitio(s, porSitio[sitioId]);
  const el = $('#mapaPick', fondo);
  el.style.height = Math.min(360, Math.round(window.innerHeight * 0.45)) + 'px';
  const m = L.map(el);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(m);
  let punto = null, mk = null;
  const marcar = (lat, lng, zoom) => {
    punto = { lat, lng };
    if (mk) mk.setLatLng([lat, lng]);
    else mk = L.circleMarker([lat, lng], { radius: 11, color: '#fff', weight: 3, fillColor: '#f59e0b', fillOpacity: 1 }).addTo(m);
    if (zoom) m.setView([lat, lng], zoom);
    $('#okUbic', fondo).disabled = false;
  };
  if (ini) marcar(ini.lat, ini.lng, 14); else m.setView([-33.45, -70.66], 4);
  setTimeout(() => m.invalidateSize(), 250);
  m.on('click', (ev) => marcar(ev.latlng.lat, ev.latlng.lng));
  const buscar = async () => {
    const q = $('#busUbic', fondo).value.trim();
    if (!q) return;
    const res = $('#resBus', fondo);
    res.innerHTML = '<p class="nota">Buscando…</p>';
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&accept-language=es&q=${encodeURIComponent(q)}`);
      const l = await r.json();
      res.innerHTML = l.length ? l.map((x, i) => `<button class="opcion" data-i="${i}">${esc(x.display_name)}</button>`).join('') : '<p class="nota">Sin resultados. Prueba con otro nombre o marca el punto en el mapa.</p>';
      $$('[data-i]', res).forEach((b) => { b.onclick = () => { const x = l[+b.dataset.i]; marcar(+x.lat, +x.lon, 13); res.innerHTML = ''; }; });
    } catch (e) { res.innerHTML = '<p class="nota">No se pudo buscar. Marca el punto tocando el mapa.</p>'; }
  };
  $('#btnBus', fondo).onclick = buscar;
  $('#busUbic', fondo).onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); buscar(); } };
  const cerrar = () => { m.remove(); fondo.remove(); };
  fondo.onclick = (ev) => { if (ev.target === fondo || ev.target.hasAttribute('data-cerrar')) cerrar(); };
  $('#okUbic', fondo).onclick = async () => {
    if (!punto) return;
    const a = await DB.get('sitios', sitioId);
    a.lat = punto.lat.toFixed(6); a.lng = punto.lng.toFixed(6);
    await guardar('sitios', a);
    cerrar();
    toast('Ubicación guardada ✓');
    render();
    sincronizar({ silencioso: true });
  };
}

// Tomar la ubicación desde una foto: una foto del levantamiento que tenga GPS,
// o un archivo de foto original del PC/teléfono (la ubicación se lee del archivo, la foto no se sube)
async function ubicacionDesdeFoto(sitioId) {
  const s = await DB.get('sitios', sitioId);
  if (!puedeEditarSitio(s)) return toast('Este levantamiento está cerrado. Pide permiso al administrador.', 4000);
  const conUbic = ((await fotosPorSitio())[sitioId] || []).filter((f) => !esVideo(f) && conGPS(f));
  const fondo = document.createElement('div');
  fondo.className = 'modal';
  fondo.innerHTML = `<div class="hoja"><h3>📷 Ubicación desde una foto</h3>
    <label class="btn primario ancho">📂 Elegir archivo de foto (PC o teléfono)<input id="inUbicFoto" type="file" accept="image/jpeg,image/*" hidden></label>
    <p class="nota">Sirve con las fotos originales de la cámara (por ejemplo, copiadas del celular al PC). Solo se lee la ubicación; la foto no se agrega al levantamiento.</p>
    <h3 class="seccion">Fotos del levantamiento con GPS <span>${conUbic.length}</span></h3>
    ${conUbic.length ? `<div class="grid-fotos" id="gridUbic">${conUbic.map((f) => `<button class="foto" data-f="${f.id}"><div class="sin-local" data-remota="${f.id}">…</div>
      <span class="etq">${esc(f.etiqueta)}<small>${esc(fecha(fechaDeMedio(f)))}</small></span></button>`).join('')}</div>`
      : '<p class="nota">Ninguna foto de este levantamiento tiene GPS todavía.</p>'}
    <button class="btn ancho" data-cerrar>Cancelar</button></div>`;
  document.body.appendChild(fondo);
  const cerrar = () => fondo.remove();
  fondo.onclick = (ev) => { if (ev.target === fondo || ev.target.hasAttribute('data-cerrar')) cerrar(); };
  const aplicar = async (lat, lng, origen) => {
    if (!confirm(`¿Usar esta ubicación para el levantamiento?\n${(+lat).toFixed(5)}, ${(+lng).toFixed(5)} (${origen})`)) return;
    const a = await DB.get('sitios', sitioId);
    a.lat = (+lat).toFixed(6); a.lng = (+lng).toFixed(6);
    await guardar('sitios', a);
    cerrar(); toast('Ubicación guardada ✓'); render(); sincronizar({ silencioso: true });
  };
  $('#inUbicFoto', fondo).onchange = async (ev) => {
    const file = ev.target.files[0];
    ev.target.value = '';
    if (!file) return;
    const ex = await leerExif(file);
    if (ex.lat === undefined) return toast('Esa foto no tiene ubicación GPS guardada. Prueba con la foto original de la cámara.', 6000);
    aplicar(ex.lat, ex.lng, 'del archivo ' + file.name);
  };
  $$('[data-f]', fondo).forEach((b) => {
    b.onclick = async () => { const f = await DB.get('fotos', b.dataset.f); aplicar(f.lat, f.lng, `foto ${f.etiqueta}`); };
  });
  for (const f of conUbic) {
    const caja = $(`[data-remota="${f.id}"]`, fondo);
    const data = await traerFoto(f);
    if (caja && caja.isConnected) caja.outerHTML = data ? `<img src="${data}" alt="">` : '<div class="sin-local">Sin señal</div>';
  }
}

async function vistaMapa() {
  cabecera('Mapa de levantamientos', 'Ubicación según GPS');
  const sitios = (await DB.all('sitios')).filter(vivo);
  const porSitio = await fotosPorSitio();
  const puntos = [], sinUbic = [];
  sitios.forEach((s) => {
    const u = ubicacionSitio(s, porSitio[s.id]);
    if (u) puntos.push({ ...u, popup: `<b>${esc(s.nombre)}</b><br>${esc(s.cliente)}<br><a href="#/sitio/${s.id}">Abrir levantamiento ›</a>` });
    else sinUbic.push(s);
  });
  $('#app').innerHTML = `<div class="panel mapa-panel"><div id="mapaGeneral" class="mapa"></div></div>
    <p class="nota">${puntos.length} levantamiento(s) en el mapa. La ubicación sale del GPS de las fotos tomadas con la cámara de la app, o de la que fijó el responsable.</p>
    ${sinUbic.length ? `<h3 class="seccion">Sin ubicación <span>${sinUbic.length}</span></h3>
      <p class="nota">Las fotos cargadas antes de la versión 2.4 no tienen GPS. Ubícalos buscando el lugar o tocando el mapa.</p>
      ${sinUbic.map((s) => `<div class="fila-ubicar">${tarjeta(`#/sitio/${s.id}`, esc(s.nombre), esc(s.cliente), '', icono('sitio'))}
        ${puedeEditarSitio(s) ? `<div class="col-ubicar"><button class="btn" onclick="elegirUbicacion('${s.id}')">🗺 Mapa</button><button class="btn" onclick="ubicacionDesdeFoto('${s.id}')">📷 Foto</button></div>` : ''}</div>`).join('')}` : ''}`;
  crearMapa($('#mapaGeneral'), puntos, { alto: Math.max(320, Math.round(window.innerHeight * 0.6)) });
}

/* ===================== Avance de datos obligatorios ===================== */
function avanceDe(equipos) {
  let ok = 0, total = 0;
  equipos.forEach((e) => { const a = avance(e.tipo, e.datos); ok += a.ok; total += a.total; });
  return { ok, total, pct: total ? Math.round((ok / total) * 100) : null };
}
const clasePct = (p) => (p >= 75 ? 'v' : p >= 40 ? 'a' : 'r');
const pctBadge = (av) => (av && av.pct !== null ? `<span class="pct ${clasePct(av.pct)}">${av.pct}%</span>` : '');
const colorPct = (p) => (p >= 75 ? '#16a34a' : p >= 40 ? '#f59e0b' : '#dc2626');
const equiposDeArbol = (a) => [...a.equipos, ...a.sistemas.flatMap((s) => s.equipos)];

// Estado del plazo para mostrar en tarjetas (para el admin muestra el estado del equipo de trabajo)
function chipEstado(s) {
  if (!esMiembro(s) && !esAdmin()) return '<span class="chipE lec">👁 Solo lectura</span>';
  const v = ventana(s, false);
  return v.abierto ? `<span class="chipE ok">✏️ Abierto · quedan ${quedan(v.hasta)}</span>` : '<span class="chipE no">🔒 Cerrado</span>';
}

function tarjetaLevantamiento(s, nEq, nF, av) {
  return `<a class="card-lev" href="#/sitio/${s.id}">
    <div class="card-img fondo-portada" ${s.portadaId ? `data-portada-bg="${s.portadaId}"` : ''}>
      ${chipEstado(s)}
      <div class="cnts"><span>⚙️ ${nEq} eq.</span><span>📷 ${nF}</span></div>
    </div>
    <div class="card-tx"><b>${esc(s.nombre)}</b><small>${esc(s.cliente)}${s.ubicacion ? ' · ' + esc(s.ubicacion) : ''}</small>
      ${av.pct !== null ? `<div class="prog"><i style="width:${av.pct}%;background:${colorPct(av.pct)}"></i></div>
      <div class="prog-l"><span>Datos obligatorios</span><b>${av.pct}%</b></div>` : '<div class="prog-l"><span>Sin equipos todavía</span></div>'}
    </div></a>`;
}

async function pintarFondos(raiz = document) {
  for (const el of $$('[data-portada-bg]', raiz)) {
    const f = await DB.get('fotos', el.dataset.portadaBg);
    if (!vivo(f)) continue;
    const data = await traerFoto(f);
    if (data && el.isConnected) { el.style.backgroundImage = `url("${data}")`; el.classList.add('con-foto'); }
  }
}

async function vistaInicio() {
  cabecera(CONFIG.NOMBRE_APP, 'RG Energía');
  const [sitios, areas, sistemas, equipos] = await Promise.all(['sitios', 'areas', 'sistemas', 'equipos'].map((e) => DB.all(e)));
  const M = mapas(areas, sistemas);
  const eqPorSitio = {};
  equipos.filter(vivo).forEach((e) => { const sid = M.sitioEq(e); if (sid) (eqPorSitio[sid] = eqPorSitio[sid] || []).push(e); });
  const fotosSitio = await fotosPorSitio();
  const lista = sitios.filter(vivo).sort((a, b) => String(b.actualizadoEn).localeCompare(String(a.actualizadoEn)));
  const mios = lista.filter(esMiembro);
  const otros = lista.filter((s) => !mios.includes(s));
  const pend = await contarPendientes();
  const abiertos = mios.filter((s) => ventana(s, false).abierto).length;
  const card = (s) => tarjetaLevantamiento(s, (eqPorSitio[s.id] || []).length, (fotosSitio[s.id] || []).length, avanceDe(eqPorSitio[s.id] || []));
  let ultimo = await DB.meta('ultimo');
  if (ultimo && !vivo(await DB.get('equipos', ultimo.id))) ultimo = null;
  const resumen = [abiertos ? `${abiertos} levantamiento${abiertos > 1 ? 's' : ''} abierto${abiertos > 1 ? 's' : ''}` : 'Ningún levantamiento abierto',
    pend ? `${pend} cambio${pend > 1 ? 's' : ''} por subir` : 'todo sincronizado'].join(' · ');
  $('#app').innerHTML = `
    <div class="saludo">Hola, ${esc(String(S.usuario.nombre).split(' ')[0])} 👋<small>${resumen}</small></div>
    ${ultimo ? `<a class="continuar" href="#/equipo/${ultimo.id}">${chipTipo(ultimo.tipo)}<div><b>Continuar donde quedaste</b><span>${esc(ultimo.tag)} · ${esc(ultimo.donde || '')}</span></div><i>›</i></a>` : ''}
    ${esAdmin() && S.solicitudesPend ? `<a class="aviso-cerrado enlace-aviso" href="#/admin">🔔 ${S.solicitudesPend} solicitud(es) de permiso de edición pendientes</a>` : ''}
    <h3 class="seccion">Mis levantamientos <span>${mios.length}</span></h3>
    ${mios.length ? mios.map(card).join('') : `<p class="vacio">${puedeCrearSitio() ? 'Aún no tienes levantamientos. Crea el primero con “+ Nuevo sitio”.' : 'No tienes levantamientos asignados.'}</p>`}
    ${otros.length ? `<h3 class="seccion">${esAdmin() ? 'Levantamientos del equipo' : 'Otros levantamientos'} <span>${otros.length}</span></h3>${otros.map(card).join('')}` : ''}
    ${puedeCrearSitio() ? `<button class="fab" onclick="location.hash='#/nuevo/sitios/-'">+ Nuevo sitio</button>` : ''}`;
  pintarFondos();
}

const FILTROS_BUSCAR = [['todos', 'Todos'], ['motor', 'Motores'], ['reductor', 'Reductores'], ['motorreductor', 'Motorreductores'],
  ['variador', 'Variadores'], ['falla', 'Con falla'], ['incompletos', 'Incompletos']];

async function vistaBuscar() {
  cabecera('Buscar', 'Equipos en todos los levantamientos');
  S.filtro = S.filtro || 'todos';
  $('#app').innerHTML = `
    <div class="buscar"><input id="q" type="search" value="${esc(S.busq || '')}" placeholder="Tag, marca, modelo o N° de serie…" autocomplete="off"></div>
    <div class="filtros">${FILTROS_BUSCAR.map(([k, t]) => `<button class="filtro ${S.filtro === k ? 'on' : ''}" data-filtro="${k}">${t}</button>`).join('')}</div>
    <div id="resultados"></div>`;
  const [sitios, areas, sistemas, equipos] = await Promise.all(['sitios', 'areas', 'sistemas', 'equipos'].map((e) => DB.all(e)));
  const M = mapas(areas, sistemas);
  const sitio = Object.fromEntries(sitios.map((s) => [s.id, s]));
  const vivos = equipos.filter((e) => vivo(e) && vivo(sitio[M.sitioEq(e)]));
  const pasa = (e) => {
    const f = S.filtro;
    if (f === 'falla') return ['Con falla', 'Fuera de servicio'].includes(e.estado);
    if (f === 'incompletos') { const a = avance(e.tipo, e.datos); return a.ok < a.total; }
    return f === 'todos' || e.tipo === f;
  };
  const pintar = () => {
    const q = (S.busq || '').trim().toLowerCase();
    if (!q && S.filtro === 'todos') { $('#resultados').innerHTML = `<p class="vacio">Escribe para buscar entre ${vivos.length} equipos, o usa un filtro.</p>`; return; }
    const r = vivos.filter(pasa).filter((e) => !q || [e.tag, e.marca, e.modelo, e.serie, infoTipo(e.tipo).nombre].join(' ').toLowerCase().includes(q));
    $('#resultados').innerHTML = `<h3 class="seccion">${r.length} resultado${r.length === 1 ? '' : 's'}</h3>` + (r.length ? r.slice(0, 100).map((e) => {
      const s = M.Si[e.sistemaId] || {}; const a = M.A[M.areaEq(e)] || {}; const si = sitio[M.sitioEq(e)] || {};
      const av = avance(e.tipo, e.datos);
      return tarjeta(`#/equipo/${e.id}`, `${esc(e.tag)} <small>${esc(infoTipo(e.tipo).nombre)}</small>`,
        [si.nombre, a.nombre, s.nombre].filter(Boolean).map(esc).join(' › '),
        `<span class="estado" style="background:${COLOR_ESTADO[e.estado] || '#999'}" title="${esc(e.estado)}"></span>${av.total ? `<span class="cnt">${av.ok}/${av.total}</span>` : ''}`, chipTipo(e.tipo));
    }).join('') : '<p class="vacio">Sin resultados.</p>');
  };
  $('#q').oninput = debounce((ev) => { S.busq = ev.target.value; pintar(); }, 200);
  $$('[data-filtro]').forEach((b) => { b.onclick = () => { S.filtro = b.dataset.filtro; $$('[data-filtro]').forEach((x) => x.classList.toggle('on', x === b)); pintar(); }; });
  pintar();
  if (!S.busq) setTimeout(() => $('#q')?.focus(), 100);
}

function panelEquipoTrabajo(sitio) {
  const gestiona = gestionaSitio(sitio);
  const colab = listaCorreos(sitio.colaboradores);
  const candidatos = S.usuarios.filter((u) => u.email !== sitio.dueno && !colab.includes(u.email));
  return `<div class="panel equipo-trabajo">
    <h3 class="sub">Equipo del levantamiento</h3>
    <div><b>Responsable:</b> ${esc(nombreDe(sitio.dueno) || sitio.creadoPor)} <span class="nota-mini">${esc(sitio.dueno || '')}</span></div>
    <div class="chips"><b>Colaboradores:</b> ${colab.length ? colab.map((c) => `<span class="chip">${esc(nombreDe(c))}${gestiona ? ` <button class="x" data-quitar="${esc(c)}" aria-label="Quitar">✕</button>` : ''}</span>`).join('') : '<span class="nota-mini">ninguno</span>'}</div>
    ${gestiona ? `<div class="fila-add">
        <div class="ctrl"><select id="selColab"><option value="">Agregar colaborador…</option>${candidatos.map((u) => `<option value="${esc(u.email)}">${esc(u.nombre)} (${esc(u.email)})</option>`).join('')}</select></div>
        <button class="btn" id="btnColab">Agregar</button>
      </div>
      <p class="nota">Los colaboradores pueden editar este levantamiento. Solo aparecen usuarios autorizados en la app.${S.usuarios.length ? '' : ' Sincroniza con señal para cargar la lista.'}</p>` : ''}
    ${esAdmin() ? `<div class="fila-add"><div class="ctrl"><select id="selDueno">${[...new Map([[sitio.dueno, nombreDe(sitio.dueno)], ...S.usuarios.map((u) => [u.email, u.nombre])])]
        .filter(([e]) => e).map(([e, n]) => `<option value="${esc(e)}" ${e === sitio.dueno ? 'selected' : ''}>Responsable: ${esc(n)}</option>`).join('')}</select></div></div>` : ''}
  </div>`;
}

function activarEquipoTrabajo(sitio) {
  const cambiar = async (fn) => {
    const s = await DB.get('sitios', sitio.id);
    fn(s);
    await guardar('sitios', s);
    toast('Guardado ✓ (se aplica al sincronizar)');
    render();
    sincronizar({ silencioso: true });
  };
  $$('[data-quitar]').forEach((b) => {
    b.onclick = () => cambiar((s) => { s.colaboradores = listaCorreos(s.colaboradores).filter((c) => c !== b.dataset.quitar).join(','); });
  });
  const add = $('#btnColab');
  if (add) add.onclick = () => {
    const v = $('#selColab').value;
    if (!v) return toast('Elige un usuario');
    cambiar((s) => { s.colaboradores = [...listaCorreos(s.colaboradores), v].join(','); });
  };
  const d = $('#selDueno');
  if (d) d.onchange = () => {
    if (!confirm(`¿Cambiar el responsable a ${nombreDe(d.value)}?`)) { d.value = sitio.dueno; return; }
    cambiar((s) => { const ant = s.dueno; s.dueno = d.value; s.colaboradores = [...listaCorreos(s.colaboradores).filter((c) => c !== d.value), ant].filter(Boolean).join(','); });
  };
}

const DURACIONES = [[2, '2 horas'], [8, '8 horas'], [24, '24 horas'], [48, '48 horas'], [168, '7 días']];
const selDuracion = (attr = '') => `<select ${attr}>${DURACIONES.map(([h, t]) => `<option value="${h}" ${h === 24 ? 'selected' : ''}>${t}</option>`).join('')}</select>`;

function panelPermisos(sitio) {
  const miembros = [sitio.dueno, ...listaCorreos(sitio.colaboradores)].filter(Boolean);
  const creado = Date.parse(sitio.creadoEn || '');
  const limite = creado + (S.cfg.horasEdicion || 48) * 3600000;
  let perm = {};
  try { perm = JSON.parse(sitio.permisos || '{}'); } catch (e) { }
  return `<div class="panel">
    <h3 class="sub">🔒 Permisos de edición</h3>
    <p class="nota">${Date.now() <= limite ? `Abierto para su equipo hasta el ${fecha(limite)} (quedan ${quedan(limite)}).` : `Cerrado desde el ${fecha(limite)}: el equipo solo puede verlo. Dale permiso por un tiempo a quien necesite modificarlo.`}</p>
    ${miembros.map((m) => {
      const hasta = Number(perm[m]) || 0;
      return `<div class="permiso-fila" data-email="${esc(m)}"><div><b>${esc(nombreDe(m))}</b> <span class="nota-mini">${m === sitio.dueno ? 'responsable' : 'colaborador'}</span><br>
        <span class="nota-mini">${hasta > Date.now() ? `✅ Con permiso hasta ${fecha(hasta)}` : 'Sin permiso extra'}</span></div>
        <div class="fila-add"><div class="ctrl">${selDuracion('data-horas')}</div><button class="btn" data-dar>Dar permiso</button>
        ${hasta > Date.now() ? '<button class="btn peligro" data-quitar-perm>Quitar</button>' : ''}</div></div>`;
    }).join('')}
  </div>`;
}

async function darPermiso(sitioId, email, horas) {
  if (!navigator.onLine) return toast('Necesitas señal para dar permisos');
  try {
    const r = await api('darPermiso', { sitioId, email, horas });
    const local = await DB.get('sitios', sitioId);
    if (local) { local.permisos = r.sitio.permisos; await DB.put('sitios', local); }
    toast(horas ? `Permiso dado por ${horas} h ✓` : 'Permiso quitado ✓');
    return true;
  } catch (e) { toast(e.message, 5000); return false; }
}

function activarPermisos(sitio) {
  $$('.permiso-fila').forEach((f) => {
    const email = f.dataset.email;
    $('[data-dar]', f).onclick = async () => { if (await darPermiso(sitio.id, email, Number($('[data-horas]', f).value))) render(); };
    const q = $('[data-quitar-perm]', f);
    if (q) q.onclick = async () => { if (await darPermiso(sitio.id, email, 0)) render(); };
  });
}

/* ===================== Notas (bitácora) ===================== */
// Notas en cualquier nivel: sitio (nota general de la visita), área, sistema o equipo.
// Cada nota guarda quién la escribió y cuándo. Solo su autor (o el admin) la edita o elimina.
const CATEGORIAS_NOTA = [['General', '📝'], ['Hallazgo', '🔎'], ['Pendiente', '⏳'], ['Seguridad', '⚠️'], ['Cliente', '🤝']];
const icoNota = (c) => (CATEGORIAS_NOTA.find(([k]) => k === c) || ['', '📝'])[1];
async function notasDe(nivel, padreId) {
  return (await DB.all('notas')).filter((n) => vivo(n) && n.nivel === nivel && n.padreId === padreId)
    .sort((a, b) => String(b.creadoEn).localeCompare(String(a.creadoEn)));
}
const esAutorNota = (n) => esAdmin() || String(n.autorEmail || '').toLowerCase() === S.usuario.email || (!n.autorEmail && n.creadoPor === S.usuario.nombre);

function panelNotas(titulo = 'Notas') {
  return `<section class="panel notas-panel" id="panelNotas">
    <div class="fila-tit"><h3>📝 ${esc(titulo)} <span id="nNotas">0</span></h3></div>
    <div class="nota-nueva solo-edicion">
      <div class="ctrl"><textarea id="txtNota" rows="3" placeholder="Escribe una nota… (queda registrado quién la escribió y cuándo)"></textarea></div>
      <div class="fila-add">
        <div class="ctrl"><select id="catNota">${CATEGORIAS_NOTA.map(([k, i]) => `<option value="${k}">${i} ${k}</option>`).join('')}</select></div>
        <button type="button" class="btn primario" id="btnNota">Guardar nota</button>
      </div>
    </div>
    <div id="listaNotas"></div>
  </section>`;
}

async function activarNotas(nivel, padreId, ed) {
  const pintar = async () => {
    const lista = await notasDe(nivel, padreId);
    const n = $('#nNotas'); if (n) n.textContent = lista.length;
    const t = $('[data-tabeq="obs"]'); if (t) t.textContent = `Notas (${lista.length})`;
    const cont = $('#listaNotas');
    if (!cont) return;
    cont.innerHTML = lista.length ? lista.map((x) => {
      const editada = x.actualizadoEn && x.creadoEn && Date.parse(x.actualizadoEn) - Date.parse(x.creadoEn) > 60000;
      return `<div class="nota-item" data-nota="${x.id}">
        <div class="nota-cab"><span class="nota-cat">${icoNota(x.categoria)} ${esc(x.categoria || 'General')}</span>
          ${x._dirty ? '<span class="pend-mini" title="Pendiente de sincronizar">●</span>' : ''}</div>
        <div class="nota-txt">${esc(x.texto)}</div>
        <div class="nota-pie">✍️ <b>${esc(x.creadoPor || '—')}</b> · ${esc(fechaHora(x.creadoEn))}${editada ? ` · editada por ${esc(x.actualizadoPor || '')} el ${esc(fechaHora(x.actualizadoEn))}` : ''}
          ${ed && esAutorNota(x) ? `<span class="nota-acc"><button type="button" class="lnk" data-edit-nota="${x.id}">Editar</button><button type="button" class="lnk peligro" data-del-nota="${x.id}">Eliminar</button></span>` : ''}</div>
      </div>`;
    }).join('') : '<p class="vacio">Sin notas todavía.</p>';
    $$('[data-del-nota]', cont).forEach((b) => {
      b.onclick = async () => {
        if (!confirm('¿Eliminar esta nota? El administrador la puede restaurar desde la Papelera.')) return;
        const x = await DB.get('notas', b.dataset.delNota);
        x.eliminado = true; await guardar('notas', x); pintar();
      };
    });
    $$('[data-edit-nota]', cont).forEach((b) => {
      b.onclick = async () => {
        const x = await DB.get('notas', b.dataset.editNota);
        const caja = b.closest('.nota-item');
        caja.innerHTML = `<div class="ctrl"><textarea rows="4">${esc(x.texto)}</textarea></div>
          <div class="fila-add"><div class="ctrl"><select>${CATEGORIAS_NOTA.map(([k, i]) => `<option value="${k}" ${k === x.categoria ? 'selected' : ''}>${i} ${k}</option>`).join('')}</select></div>
          <button type="button" class="btn primario">Guardar</button><button type="button" class="btn">Cancelar</button></div>`;
        const [bG, bC] = $$('button', caja);
        bC.onclick = pintar;
        bG.onclick = async () => {
          const txt = $('textarea', caja).value.trim();
          if (!txt) return toast('La nota está vacía');
          x.texto = txt; x.categoria = $('select', caja).value;
          await guardar('notas', x); toast('Nota actualizada ✓'); pintar();
        };
      };
    });
  };
  const btn = $('#btnNota');
  if (btn) btn.onclick = async () => {
    const txt = $('#txtNota').value.trim();
    if (!txt) return toast('Escribe la nota primero');
    await guardar('notas', { id: uid(), nivel, padreId, categoria: $('#catNota').value, texto: txt, autorEmail: S.usuario.email, eliminado: false });
    $('#txtNota').value = '';
    toast('Nota guardada ✓');
    pintar();
  };
  await pintar();
}

const TABS_SITIO = [['estructura', 'Estructura'], ['fotos', 'Fotos'], ['notas', 'Notas'], ['mapa', 'Mapa'], ['info', 'Info']];

async function vistaSitio(id, tabPedida) {
  const sitio = await DB.get('sitios', id);
  if (!vivo(sitio)) { location.hash = '#/'; return; }
  const tab = TABS_SITIO.some(([k]) => k === tabPedida) ? tabPedida : 'estructura';
  const ed = puedeEditarSitio(sitio);
  cabecera(sitio.nombre, sitio.cliente, '#/');
  const arbol = await arbolSitio(id);
  const todosEq = [...arbol.areas.flatMap(equiposDeArbol), ...arbol.sistemas.flatMap((s) => s.equipos), ...arbol.equipos];
  const avSitio = avanceDe(todosEq);
  const fotosSitio = (await fotosPorSitio())[id] || [];
  const ubic = ubicacionSitio(sitio, fotosSitio);
  const portada = sitio.portadaId && fotosSitio.find((f) => f.id === sitio.portadaId);
  const fotosEq = fotosSitio.filter((f) => nivelDe(f) === 'equipo');
  const nNotasSitio = (await notasDe('sitio', id)).length;

  let cuerpo = '';
  if (tab === 'estructura') {
    cuerpo = `${avisoSitio(sitio)}
    ${arbol.areas.length ? `<h3 class="seccion">Áreas <span>${arbol.areas.length}</span></h3>${arbol.areas.map((a) => {
      const eqs = equiposDeArbol(a);
      return tarjeta(`#/area/${a.id}`, esc(a.nombre), `${a.sistemas.length} sistema${a.sistemas.length === 1 ? '' : 's'} · ${eqs.length} equipo${eqs.length === 1 ? '' : 's'}`,
        pctBadge(avanceDe(eqs)), icono('area'));
    }).join('')}` : ''}
    ${arbol.sistemas.length ? `<h3 class="seccion">Sistemas del sitio <span>${arbol.sistemas.length}</span></h3>${arbol.sistemas.map(tarjetaSistema).join('')}` : ''}
    ${arbol.equipos.length ? `<h3 class="seccion">Equipos del sitio <span>${arbol.equipos.length}</span></h3>${listaEquiposHTML(arbol.equipos, ed, fotosEq, false)}` : ''}
    ${!todosEq.length && !arbol.areas.length && !arbol.sistemas.length ? `<p class="vacio">${ed ? 'Usa “+ Agregar” para crear áreas, sistemas o equipos.' : 'Todavía no tiene áreas ni equipos.'}</p>` : ''}
    ${ed ? `<button class="fab" onclick="menuAgregar('sitio','${id}')">+ Agregar</button>` : ''}`;
  } else if (tab === 'fotos') {
    const n = { todas: fotosSitio.length, placa: fotosSitio.filter((f) => f.etiqueta === 'Placa').length,
      falla: fotosSitio.filter((f) => f.etiqueta === 'Falla').length, video: fotosSitio.filter(esVideo).length };
    cuerpo = `<div id="medios">${panelMedios('sitio', 'Registro general del sitio')}</div>
      <h3 class="seccion">Todas las fotos del levantamiento <span>${fotosSitio.length}</span></h3>
      <div class="filtros">${[['todas', 'Todas'], ['placa', 'Placas'], ['falla', 'Fallas'], ['video', 'Videos']].map(([k, t]) => `<button class="filtro ${k === 'todas' ? 'on' : ''}" data-gf="${k}">${t} ${n[k]}</button>`).join('')}</div>
      <div id="galeriaSitio" class="grid-fotos"></div>`;
  } else if (tab === 'notas') {
    cuerpo = `${avisoSitio(sitio)}${panelNotas('Notas generales de la visita')}
      <p class="nota">Las notas de cada área, sistema o equipo se agregan dentro de cada uno. Todas aparecen en el informe PDF.</p>`;
  } else if (tab === 'mapa') {
    cuerpo = `<div class="panel">
      <h3 class="sub">📍 Ubicación en el mapa</h3>
      ${ubic ? `<div id="mapaSitio" class="mapa"></div>
        <p class="nota">${ubic.lat.toFixed(5)}, ${ubic.lng.toFixed(5)} · ${ubic.fuente === 'manual' ? 'fijada por el responsable' : `según el GPS de ${ubic.n} foto(s)`} ·
          <a href="${linkMaps(ubic.lat, ubic.lng)}" target="_blank" rel="noopener">Abrir en Google Maps</a></p>`
        : '<p class="nota">Aún sin ubicación. Se calcula sola con las fotos tomadas con la cámara de la app, o puedes marcarla tú.</p>'}
      ${ed ? `<div class="acciones-fila"><button class="btn chico" onclick="elegirUbicacion('${id}')">🗺 Elegir en el mapa</button>
        <button class="btn chico" onclick="ubicacionDesdeFoto('${id}')">📷 Desde una foto</button>
        <button class="btn chico" onclick="fijarUbicacion('${id}')">📍 Usar mi ubicación actual</button>
        ${ubic && ubic.fuente === 'manual' ? `<button class="btn chico" onclick="fijarUbicacion('${id}', true)">Usar la de las fotos</button>` : ''}</div>` : ''}
    </div>`;
  } else {
    cuerpo = `${avisoSitio(sitio)}
    <div class="panel info">
      <h3 class="sub">Datos del sitio</h3>
      <div><b>Cliente:</b> ${esc(sitio.cliente)}</div>
      ${sitio.ubicacion ? `<div><b>Ubicación:</b> ${esc(sitio.ubicacion)}</div>` : ''}
      ${sitio.contacto ? `<div><b>Contacto:</b> ${esc(sitio.contacto)}</div>` : ''}
      ${sitio.notas ? `<div class="notas">${esc(sitio.notas)}</div>` : ''}
      <div class="nota">Creado por ${esc(sitio.creadoPor || '—')} el ${fecha(sitio.creadoEn)}</div>
      ${ed ? `<a class="btn chico" href="#/form/sitios/${id}">Editar datos del sitio</a>` : ''}
    </div>
    ${panelEquipoTrabajo(sitio)}
    ${esAdmin() ? panelPermisos(sitio) : ''}
    ${ed ? `<div class="panel zona-peligro"><h3 class="sub">Eliminar levantamiento</h3>
      <p class="nota">Elimina el sitio con todas sus áreas, sistemas, equipos, fotos y videos. ${esAdmin() ? 'Podrás restaurarlo desde Ajustes › Papelera.' : 'Solo el administrador puede restaurarlo.'}</p>
      <button class="btn peligro" onclick="eliminarConContenido('sitios','${id}')">🗑 Eliminar levantamiento completo</button></div>` : ''}`;
  }

  $('#app').innerHTML = `
    <div class="hero-sitio fondo-portada" ${portada ? `data-portada-bg="${portada.id}"` : ''}>
      <div class="hero-t"><b>${esc(sitio.nombre)}</b><span>${esc(sitio.cliente)}${sitio.ubicacion ? ' · ' + esc(sitio.ubicacion) : ''} · Responsable: ${esc(String(nombreDe(sitio.dueno) || sitio.creadoPor || '').split(' ')[0])}</span></div>
      <a class="hero-pdf" href="#/reporte/${id}">📄 Informe</a>
    </div>
    <div class="chips-sitio"><span>🗂 ${arbol.areas.length} área${arbol.areas.length === 1 ? '' : 's'}</span><span>⚙️ ${todosEq.length} equipos</span><span>📷 ${fotosSitio.length}</span>
      ${avSitio.pct !== null ? `<span class="c-${clasePct(avSitio.pct)}">✔ ${avSitio.pct}%</span>` : ''}${chipEstado(sitio)}</div>
    <nav class="tabs">${TABS_SITIO.map(([k, t]) => `<a class="${k === tab ? 'on' : ''}" href="#/sitio/${id}/${k}">${t}${k === 'notas' && nNotasSitio ? ` <i class="tab-n">${nNotasSitio}</i>` : ''}</a>`).join('')}</nav>
    <div class="tab-cuerpo">${cuerpo}</div>`;
  pintarFondos();

  if (tab === 'fotos') {
    if (!ed) bloquear($('#medios'));
    activarMedios('sitio', id);
    const galeria = async (filtro) => {
      const l = fotosSitio.filter((f) => filtro === 'todas' || (filtro === 'video' ? esVideo(f) : f.etiqueta.toLowerCase() === filtro))
        .sort((a, b) => String(fechaDeMedio(a)).localeCompare(String(fechaDeMedio(b))));
      const g = $('#galeriaSitio');
      const eqs = Object.fromEntries(todosEq.map((e) => [e.id, e]));
      g.innerHTML = l.length ? l.map((f) => `<a class="foto" href="#/foto/${f.id}"><div class="sin-local" data-gal="${f.id}">${esVideo(f) ? '▶ Video' : '…'}</div>
        <span class="etq">${esVideo(f) ? '🎥 ' : ''}${esc(f.etiqueta)}${nivelDe(f) === 'equipo' && eqs[padreDe(f)] ? ' · ' + esc(eqs[padreDe(f)].tag) : ''}<small>${esc(fecha(fechaDeMedio(f)))}</small></span></a>`).join('')
        : '<p class="vacio">No hay archivos con este filtro.</p>';
      for (const f of l) {
        if (esVideo(f)) continue;
        const caja = g.querySelector(`[data-gal="${f.id}"]`);
        const data = await traerFoto(f);
        if (caja && caja.isConnected) caja.outerHTML = data ? `<img src="${data}" alt="" loading="lazy">` : '<div class="sin-local">Sin señal</div>';
      }
    };
    $$('[data-gf]').forEach((b) => { b.onclick = () => { $$('[data-gf]').forEach((x) => x.classList.toggle('on', x === b)); galeria(b.dataset.gf); }; });
    galeria('todas');
  }
  if (tab === 'mapa' && ubic) crearMapa($('#mapaSitio'), [...fotosSitio.filter(conGPS).map((f) => ({ lat: +f.lat, lng: +f.lng, chico: true, popup: `${esc(f.etiqueta)} · ${esc(fecha(fechaDeMedio(f)))}<br><a href="#/foto/${f.id}">Ver ›</a>` })),
    { lat: ubic.lat, lng: ubic.lng, popup: `<b>${esc(sitio.nombre)}</b>` }], { alto: 320 });
  if (tab === 'info') { activarEquipoTrabajo(sitio); if (esAdmin()) activarPermisos(sitio); }
  if (tab === 'notas') { if (!ed) bloquear($('#panelNotas')); activarNotas('sitio', id, ed); }
}

function tarjetaSistema(s) {
  return tarjeta(`#/sistema/${s.id}`, esc(s.nombre), s.equipos.map((e) => esc(e.tag)).join(' → ') || esc(s.datos?.aplicacion || 'Sin equipos'),
    `${pctBadge(avanceDe(s.equipos))}<span class="cnt">${s.equipos.length} eq.</span>`, icono('sistema'));
}

async function vistaArea(id) {
  const { area, sitio } = await ruta('areas', id);
  if (!vivo(area)) { location.hash = '#/'; return; }
  const ed = puedeEditarSitio(sitio);
  cabecera(area.nombre, sitio?.nombre || '', `#/sitio/${area.sitioId}`);
  const arbol = await arbolSitio(area.sitioId);
  const nodo = arbol.areas.find((a) => a.id === id) || { sistemas: [], equipos: [] };
  const fotos = (await DB.all('fotos')).filter((f) => vivo(f) && nivelDe(f) === 'equipo');
  $('#app').innerHTML = `
    ${avisoSitio(sitio)}
    ${area.notas || ed ? `<div class="panel info">${area.notas ? `<div class="notas">${esc(area.notas)}</div>` : ''}
      ${ed ? `<a class="btn chico" href="#/form/areas/${id}">Editar área</a>` : ''}</div>` : ''}
    <div id="medios">${panelMedios('area', 'Fotos y videos del área')}</div>
    ${panelNotas('Notas del área')}
    ${nodo.sistemas.length ? `<h3 class="seccion">Sistemas <span>${nodo.sistemas.length}</span></h3>${nodo.sistemas.map(tarjetaSistema).join('')}` : ''}
    ${nodo.equipos.length ? `<h3 class="seccion">Equipos del área <span>${nodo.equipos.length}</span></h3>${listaEquiposHTML(nodo.equipos, ed, fotos, false)}` : ''}
    ${!nodo.sistemas.length && !nodo.equipos.length ? `<p class="vacio">${ed ? 'Usa “+ Agregar” para crear un sistema (motor → acople → reductor) o agregar equipos directo en esta área.' : 'Sin sistemas ni equipos.'}</p>` : ''}
    ${ed ? `<button class="fab" onclick="menuAgregar('area','${id}')">+ Agregar</button>` : ''}`;
  if (!ed) bloquear($('#medios'));
  activarMedios('area', id);
  if (!ed) bloquear($('#panelNotas'));
  activarNotas('area', id, ed);
}

function chipTipo(tipo) {
  const t = infoTipo(tipo);
  return `<span class="chip-tipo" style="background:${t.color}">${esc(t.pref)}</span>`;
}

function listaEquiposHTML(equipos, ed, fotos, cadena) {
  return `<div class="cadena">${equipos.map((e, i) => {
    const av = avance(e.tipo, e.datos);
    const nf = fotos.filter((f) => padreDe(f) === e.id).length;
    return `<div class="eslabon">
      ${tarjeta(`#/equipo/${e.id}`, `${esc(e.tag)} <small>${esc(infoTipo(e.tipo).nombre)}</small>`,
        `${esc([e.marca, e.modelo].filter(Boolean).join(' ') || 'Sin marca/modelo')}`,
        `<span class="estado" style="background:${COLOR_ESTADO[e.estado] || '#999'}" title="${esc(e.estado)}"></span>
         <span class="cnt">${nf} archivo${nf === 1 ? '' : 's'} · ${av.ok}/${av.total} oblig.</span>`, chipTipo(e.tipo))}
      ${ed && equipos.length > 1 ? `<div class="mover">
        <button ${i === 0 ? 'disabled' : ''} onclick="moverEquipo('${e.id}',-1)" aria-label="Subir">▲</button>
        <button ${i === equipos.length - 1 ? 'disabled' : ''} onclick="moverEquipo('${e.id}',1)" aria-label="Bajar">▼</button>
      </div>` : ''}
    </div>${cadena && i < equipos.length - 1 ? `<div class="conector" ${ed ? '' : 'style="margin-right:0"'}>↓</div>` : ''}`;
  }).join('')}</div>`;
}

async function vistaSistema(id) {
  const { sistema, area, sitio } = await ruta('sistemas', id);
  if (!vivo(sistema)) { location.hash = '#/'; return; }
  const ed = puedeEditarSitio(sitio);
  cabecera(sistema.nombre, [sitio?.nombre, area?.nombre].filter(Boolean).join(' › '), rutaNivel(...padreSistema(sistema)));
  const equipos = await equiposEn('sistema', id);
  const fotos = (await DB.all('fotos')).filter((f) => vivo(f) && nivelDe(f) === 'equipo');
  const d = sistema.datos || {};
  const resumen = plantilla('_sistema').filter((p) => d[p.campo]).slice(0, 4)
    .map((p) => `<div><b>${esc(p.etiqueta)}:</b> ${esc(d[p.campo])} ${esc(p.unidad)}</div>`).join('');
  $('#app').innerHTML = `
    ${avisoSitio(sitio)}
    <div class="panel info">${resumen || '<div class="nota">Sin datos de aplicación todavía.</div>'}
      <a class="btn chico" href="#/form/sistemas/${id}">${ed ? 'Editar sistema / aplicación' : 'Ver datos del sistema'}</a></div>
    <div id="medios">${panelMedios('sistema', 'Fotos y videos del sistema')}</div>
    ${panelNotas('Notas del sistema')}
    <h3 class="seccion">Equipos en orden de transmisión <span>${equipos.length}</span></h3>
    ${equipos.length ? listaEquiposHTML(equipos, ed, fotos, true)
      : '<p class="vacio">Agrega los equipos en el orden de la transmisión: motor → acople → reductor → carga. El variador o tablero también van aquí aunque estén en otra sala.</p>'}
    ${ed ? `<button class="fab" onclick="elegirTipo('sistema','${id}')">+ Agregar equipo</button>` : ''}`;
  if (!ed) bloquear($('#medios'));
  activarMedios('sistema', id);
  if (!ed) bloquear($('#panelNotas'));
  activarNotas('sistema', id, ed);
}

async function moverEquipo(id, delta) {
  const e = await DB.get('equipos', id);
  if (!(await puedeEditarEnt('equipos', e))) return;
  const lista = await equiposEn(...padreEquipo(e));
  lista.forEach((x, i) => { x.orden = i + 1; });
  const i = lista.findIndex((x) => x.id === id);
  const j = i + delta;
  if (j < 0 || j >= lista.length) return;
  [lista[i].orden, lista[j].orden] = [lista[j].orden, lista[i].orden];
  for (const x of lista) await guardar('equipos', x);
  render();
}

function modalTipos(titulo, alElegir, actual = null) {
  const tipos = tiposDisponibles().filter((t) => t !== actual);
  const fondo = document.createElement('div');
  fondo.className = 'modal';
  fondo.innerHTML = `<div class="hoja"><h3>${esc(titulo)}</h3>
    ${tipos.length ? tipos.map((t) => `<button class="opcion" data-t="${esc(t)}">${chipTipo(t)} ${esc(infoTipo(t).nombre)}</button>`).join('')
      : '<p class="vacio">No hay plantillas. Sincroniza con señal para descargarlas.</p>'}
    <button class="btn" data-cerrar>Cancelar</button></div>`;
  document.body.appendChild(fondo);
  fondo.onclick = async (ev) => {
    const b = ev.target.closest('[data-t]');
    if (b) { fondo.remove(); alElegir(b.dataset.t); }
    else if (ev.target === fondo || ev.target.hasAttribute('data-cerrar')) fondo.remove();
  };
}

// "+ Agregar": el usuario arma la estructura que necesite (no obliga a crear áreas ni sistemas)
function menuAgregar(nivel, id) {
  const op = (ico, t, sub) => `<span class="ico-op">${ico}</span><span class="op-tx"><b>${t}</b><small>${sub}</small></span>`;
  const ops = [];
  if (nivel === 'sitio') ops.push({ v: 'area', html: op(icono('area'), 'Área', 'Zona o sector de la planta (ej: Chancado, Sala de bombas)') });
  ops.push({ v: 'sistema', html: op(icono('sistema'), 'Sistema', 'Accionamiento completo: motor → acople → reductor') });
  ops.push({ v: 'equipo', html: op(icono('equipo'), 'Equipo', nivel === 'sitio' ? 'Directo en el sitio, sin área ni sistema' : 'Directo en esta área, sin sistema') });
  modalOpciones('¿Qué quieres agregar?', ops, (v) => {
    if (v === 'area') location.hash = `#/nuevo/areas/${id}`;
    if (v === 'sistema') location.hash = `#/nuevo/sistemas/${nivel}~${id}`;
    if (v === 'equipo') elegirTipo(nivel, id);
  });
}

function elegirTipo(nivel, padreId) {
  modalTipos('¿Qué equipo vas a levantar?', async (t) => {
    const id = await crearEquipo(nivel, padreId, t);
    location.hash = `#/equipo/${id}`;
  });
}

function sugerirTag(hermanos, tipo) {
  const pref = infoTipo(tipo).pref;
  const n = hermanos.filter((e) => e.tipo === tipo).length + 1;
  return `${pref}-${String(n).padStart(2, '0')}`;
}

async function crearEquipo(nivel, padreId, tipo, base = null) {
  const eqs = await equiposEn(nivel, padreId);
  const e = {
    id: uid(), sistemaId: '', areaId: '', sitioId: '', [CAMPO_PADRE[nivel]]: padreId, tipo,
    tag: sugerirTag(eqs, tipo),
    orden: Math.max(0, ...eqs.map((x) => x.orden || 0)) + 1,
    marca: base?.marca || '', modelo: base?.modelo || '', serie: '', estado: base?.estado || 'Operativo',
    datos: base ? { ...base.datos } : {}, observaciones: '', eliminado: false,
  };
  await guardar('equipos', e);
  return e.id;
}

// Cambiar un equipo de lugar (ej: estaba directo en el área y ahora va dentro de un sistema)
async function moverEquipoA(id) {
  const e = await DB.get('equipos', id);
  const sid = await sitioIdDe('equipos', e);
  const [pn, pid] = padreEquipo(e);
  const arbol = await arbolSitio(sid);
  const ops = [];
  const add = (n, i, html, clase) => { if (!(n === pn && i === pid)) ops.push({ v: `${n}|${i}`, html, clase }); };
  add('sitio', sid, `${icono('sitio')} Directo en el sitio`, 'n0');
  arbol.areas.forEach((a) => {
    add('area', a.id, `${icono('area')} Área: ${esc(a.nombre)}`, 'n1');
    a.sistemas.forEach((s) => add('sistema', s.id, `${icono('sistema')} Sistema: ${esc(s.nombre)}`, 'n2'));
  });
  arbol.sistemas.forEach((s) => add('sistema', s.id, `${icono('sistema')} Sistema: ${esc(s.nombre)}`, 'n1'));
  modalOpciones(`Mover ${e.tag} a…`, ops, async (v) => {
    const [n, i] = v.split('|');
    const a = await DB.get('equipos', id);
    a.sistemaId = ''; a.areaId = ''; a.sitioId = ''; a[CAMPO_PADRE[n]] = i;
    a.orden = Math.max(0, ...(await equiposEn(n, i)).map((x) => x.orden || 0)) + 1;
    await guardar('equipos', a);
    toast(`${a.tag} movido ✓`);
    render();
  });
}

// Convierte los datos al cambiar el tipo (motor ⇄ motorreductor ⇄ reductor). Nada se borra.
function convertirDatos(datos, de, a) {
  const d = { ...(datos || {}) };
  const tiene = (k) => String(d[k] ?? '').trim() !== '';
  const lleno = (v) => String(v ?? '').trim() !== '';
  if (a === 'motorreductor' && (de === 'motor' || de === 'reductor')) {
    const p = de === 'motor' ? 'm_' : 'r_';
    Object.entries(datos || {}).forEach(([k, v]) => { if (!/^[mr]_/.test(k) && lleno(v) && !tiene(p + k)) d[p + k] = v; });
    if (de === 'reductor') {
      if (lleno(datos.rpmEntrada) && !tiene('m_rpm')) d.m_rpm = datos.rpmEntrada;
      if (lleno(datos.potenciaNominal) && !tiene('m_potencia')) { d.m_potencia = datos.potenciaNominal; if (!tiene('m_unidadPotencia')) d.m_unidadPotencia = 'kW'; }
    }
  }
  if (de === 'motorreductor' && (a === 'motor' || a === 'reductor')) {
    const p = a === 'motor' ? 'm_' : 'r_';
    Object.entries(datos || {}).forEach(([k, v]) => { if (k.startsWith(p) && lleno(v) && !tiene(k.slice(2))) d[k.slice(2)] = v; });
    if (a === 'reductor') {
      if (lleno(datos.m_rpm) && !tiene('rpmEntrada')) d.rpmEntrada = datos.m_rpm;
      if (lleno(datos.m_potencia) && !tiene('potenciaNominal')) d.potenciaNominal = datos.m_potencia;
    }
  }
  return d;
}

async function cambiarTipo(id) {
  const e = await DB.get('equipos', id);
  modalTipos(`Cambiar ${e.tag} (${infoTipo(e.tipo).nombre}) a…`, async (nuevo) => {
    if (!confirm(`¿Cambiar ${e.tag} de ${infoTipo(e.tipo).nombre} a ${infoTipo(nuevo).nombre}?\n\nLos datos que coinciden se pasan al nuevo formulario y el resto queda guardado en "Otros datos guardados". Las fotos se mantienen.`)) return;
    const actual = await DB.get('equipos', id);
    const viejoPref = infoTipo(actual.tipo).pref;
    actual.datos = convertirDatos(actual.datos, actual.tipo, nuevo);
    if (new RegExp(`^${viejoPref}-\\d+$`).test(actual.tag)) actual.tag = sugerirTag((await equiposEn(...padreEquipo(actual))).filter((x) => x.id !== id), nuevo);
    actual.tipo = nuevo;
    await guardar('equipos', actual);
    toast(`Ahora es ${infoTipo(nuevo).nombre} ✓`);
    render();
  }, e.tipo);
}

async function vistaEquipo(id) {
  const { equipo: e, sistema, area, sitio } = await ruta('equipos', id);
  if (!vivo(e)) { location.hash = '#/'; return; }
  const ed = puedeEditarSitio(sitio);
  const t = infoTipo(e.tipo);
  cabecera(`${e.tag} · ${t.nombre}`, [area?.nombre, sistema?.nombre].filter(Boolean).join(' › ') || sitio?.nombre || '', rutaNivel(...padreEquipo(e)));
  e.datos = e.datos || {};
  const otros = otrosDatos(e.tipo, e.datos);
  const av = avance(e.tipo, e.datos);
  const nArch = (await medios('equipo', id)).length;
  DB.setMeta('ultimo', { id, tag: e.tag, tipo: e.tipo, donde: [sitio?.nombre, area?.nombre, sistema?.nombre].filter(Boolean).join(' › ') });
  S.tabEq = S.tabEq || 'datos';
  $('#app').innerHTML = `
    ${avisoSitio(sitio)}
    <div class="eq-cab">${chipTipo(e.tipo)}<div class="eq-cab-tx"><b id="cabTag">${esc(e.tag)}</b>
      <small>${esc([e.marca, e.modelo].filter(Boolean).join(' ') || t.nombre)} · <span style="color:${COLOR_ESTADO[e.estado] || '#999'}">${esc(e.estado || '')}</span></small></div>
      ${av.total ? `<div class="anillo" id="anillo" style="--p:${Math.round((av.ok / av.total) * 100)};--c:${colorPct((av.ok / av.total) * 100)}"><span>${av.ok}/${av.total}</span></div>` : ''}</div>
    <nav class="tabs tabs-eq">${[['datos', 'Datos'], ['fotos', `Fotos (${nArch})`], ['obs', 'Notas']].map(([k, n]) => `<a href="javascript:void 0" data-tabeq="${k}" class="${S.tabEq === k ? 'on' : ''}">${n}</a>`).join('')}</nav>
    <form id="fEq" class="formulario" autocomplete="off" onsubmit="return false">
      <div class="guardado" id="guardado">Guardado en el equipo ✓</div>
      <div data-tabc="fotos" ${S.tabEq === 'fotos' ? '' : 'hidden'}>${panelMedios('equipo')}</div>
      <div data-tabc="datos" ${S.tabEq === 'datos' ? '' : 'hidden'}>

      <details class="grupo" open><summary>Identificación</summary><div class="campos" data-scope="base">
        <div class="campo"><span class="lbl">Tipo de equipo</span><div class="ctrl tipo-actual">${chipTipo(e.tipo)} <b>${esc(t.nombre)}</b>
          <button type="button" class="btn chico solo-edicion" id="btnTipo">Cambiar tipo</button></div></div>
        <label class="campo"><span class="lbl">Tag / código <b class="req">*</b></span><div class="ctrl"><input data-b="tag" value="${esc(e.tag)}"></div><small>Como está marcado en planta, o el sugerido</small></label>
        <label class="campo"><span class="lbl">Marca</span><div class="ctrl"><input data-b="marca" value="${esc(e.marca)}" list="marcas"></div></label>
        <label class="campo"><span class="lbl">Modelo</span><div class="ctrl"><input data-b="modelo" value="${esc(e.modelo)}"></div></label>
        <label class="campo"><span class="lbl">N° de serie</span><div class="ctrl"><input data-b="serie" value="${esc(e.serie)}"></div></label>
        <label class="campo"><span class="lbl">Estado</span><div class="ctrl"><select data-b="estado">${ESTADOS.map((x) => `<option ${x === e.estado ? 'selected' : ''}>${x}</option>`).join('')}</select></div></label>
      </div></details>
      <datalist id="marcas">${['Siemens', 'WEG', 'ABB', 'Schneider Electric', 'TECO Westinghouse', 'Rossi', 'NORD', 'SEW-Eurodrive', 'Flender', 'Falk', 'Bonfiglioli', 'Sumitomo', 'Veikong', 'Newman', 'Rexnord', 'KTR', 'Danfoss', 'Allen-Bradley', 'Baldor', 'Toshiba'].map((m) => `<option>${m}</option>`).join('')}</datalist>

      ${gruposHTML(e.tipo, e.datos)}

      ${otros.length ? `<details class="grupo"><summary>Otros datos guardados (${otros.length})</summary>
        <div class="campos"><p class="nota">Datos ingresados con otro tipo de equipo o con una versión anterior del formulario. Se conservan y no se pierden.</p>
        ${otros.map(([k, v]) => `<div class="campo"><span class="lbl">${esc(etiquetaCampo(k))}</span><div class="valor">${esc(v)}</div></div>`).join('')}</div></details>` : ''}
      </div>

      <div data-tabc="obs" ${S.tabEq === 'obs' ? '' : 'hidden'}>
      <details class="grupo" open><summary>Observaciones generales del equipo</summary><div class="campos" data-scope="base">
        <label class="campo"><span class="lbl">Observaciones / hallazgos</span><div class="ctrl"><textarea data-b="observaciones" rows="4">${esc(e.observaciones)}</textarea></div></label>
      </div></details>
      ${panelNotas('Notas del equipo (con fecha y autor)')}

      <div class="acciones solo-edicion">
        <button type="button" class="btn" id="btnMoverEq">↪ Mover a otro lugar</button>
        <button type="button" class="btn" id="btnDuplicar">Duplicar equipo</button>
        <button type="button" class="btn peligro" id="btnEliminar">Eliminar</button>
      </div>
      </div>
    </form>`;

  const form = $('#fEq');
  $$('[data-tabeq]').forEach((b) => {
    b.onclick = () => {
      S.tabEq = b.dataset.tabeq;
      $$('[data-tabeq]').forEach((x) => x.classList.toggle('on', x === b));
      $$('[data-tabc]').forEach((c) => { c.hidden = c.dataset.tabc !== S.tabEq; });
    };
  });
  activarMedios('equipo', id);
  activarNotas('equipo', id, ed);
  if (!ed) { bloquear(form); return; }

  const guardarEq = async () => {
    const actual = await DB.get('equipos', id);
    $$('[data-b]', form).forEach((el) => { actual[el.dataset.b] = el.value.trim(); });
    actual.datos = { ...(actual.datos || {}), ...leerDatos(form) };
    await guardar('equipos', actual);
    $$('.campo', form).forEach((c) => {
      const el = $('[data-k]', c);
      if (el && $('.req', c)) c.classList.toggle('falta', !el.value.trim());
    });
    const g = $('#guardado');
    if (!g) return; // ya se cambió de pantalla (igual quedó guardado)
    const a2 = avance(actual.tipo, actual.datos), an = $('#anillo');
    if (an && a2.total) { const p = Math.round((a2.ok / a2.total) * 100); an.style.setProperty('--p', p); an.style.setProperty('--c', colorPct(p)); $('span', an).textContent = `${a2.ok}/${a2.total}`; }
    if ($('#cabTag')) $('#cabTag').textContent = actual.tag;
    $('#titulo').textContent = `${actual.tag} · ${t.nombre}`;
    g.classList.add('visible'); clearTimeout(g._t); g._t = setTimeout(() => g.classList.remove('visible'), 1200);
  };
  const enMedios = (ev) => ev.target.closest('.fotos-panel, .notas-panel');
  const guardarDeb = debounce(guardarEq, 600);
  form.addEventListener('input', (ev) => { if (!enMedios(ev)) guardarDeb(); });
  form.addEventListener('change', (ev) => { if (!enMedios(ev)) guardarEq(); });

  $('#btnTipo').onclick = () => cambiarTipo(id);
  $('#btnMoverEq').onclick = () => moverEquipoA(id);
  $('#btnEliminar').onclick = () => eliminarConContenido('equipos', id);
  $('#btnDuplicar').onclick = async () => {
    const actual = await DB.get('equipos', id);
    const nuevo = await crearEquipo(...padreEquipo(actual), actual.tipo, actual);
    toast('Equipo duplicado (sin fotos ni N° de serie)');
    location.hash = `#/equipo/${nuevo}`;
  };
}

async function vistaFoto(id) {
  const f = await DB.get('fotos', id);
  if (!vivo(f)) { history.back(); return; }
  const nivel = nivelDe(f), padre = padreDe(f);
  const p = await DB.get(ENT_NIVEL[nivel], padre);
  const ed = await puedeEditarEnt('fotos', f);
  const volver = rutaNivel(nivel, padre);
  cabecera(`${esVideo(f) ? 'Video' : 'Foto'} · ${f.etiqueta}`, p ? (p.tag || p.nombre || '') : '', volver);
  const b = await DB.get('blobs', id);
  const lista = nivel === 'equipo' ? ETIQUETAS_EQUIPO : ETIQUETAS_LUGAR;
  let visor;
  if (esVideo(f)) {
    visor = b && b.blob ? `<video src="${objURL(b.blob)}" controls playsinline></video>`
      : (f.driveId ? `<div class="sin-local grande">Video en Drive (${mb(f.tamano)}).<br><br>
          <button class="btn primario siempre-activo" id="btnBajarVideo">Descargar para ver</button></div>`
        : '<div class="sin-local grande">Este video se grabó en otro teléfono y aún no se sube a Drive.</div>');
  } else {
    visor = b && b.data ? `<img src="${b.data}" alt="">` : `<div class="sin-local grande">${f.driveId ? (navigator.onLine ? 'Cargando foto…' : 'Esta foto está en Drive. Conéctate a internet para verla.') : 'Esta foto se tomó en otro equipo y aún no se sube a Drive.'}</div>`;
  }
  $('#app').innerHTML = `
    <div class="visor" id="visor">${visor}</div>
    <div class="panel" id="panelFoto">
      <label class="campo"><span class="lbl">Etiqueta</span><div class="ctrl"><select id="fEtq">${[...new Set([...lista, f.etiqueta])].map((x) => `<option ${x === f.etiqueta ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></div></label>
      <label class="campo"><span class="lbl">Nota</span><div class="ctrl"><input id="fNota" value="${esc(f.nota)}" placeholder="Ej: medida de eje con pie de metro"></div></label>
      <div class="fecha-toma">📅 ${f.tomadaEn ? `Tomada el ${esc(fechaHora(f.tomadaEn))} <span class="nota-mini">(${ORIGEN_FECHA[f.fechaOrigen] || ''})</span>` : `Cargada el ${esc(fechaHora(f.creadoEn))} <span class="nota-mini">(foto anterior a la v2.2: no se guardó la hora de la cámara)</span>`}</div>
      ${conGPS(f) ? `<div class="nota">📍 ${(+f.lat).toFixed(5)}, ${(+f.lng).toFixed(5)} · <a href="${linkMaps(f.lat, f.lng)}" target="_blank" rel="noopener">Ver en Google Maps</a></div>` : ''}
      <div class="nota">${f._pending ? 'Pendiente de subir a Drive' : (f.driveId ? 'Guardado en Drive' : '')} · ${esc(f.creadoPor || '')} · cargada ${fecha(f.creadoEn)}${f.tamano ? ' · ' + mb(f.tamano) : ''}</div>
      ${esVideo(f) ? '' : `<button class="btn ancho solo-edicion" id="btnPortada">⭐ Usar como portada del levantamiento</button>`}
      <div class="acciones">
        <a class="btn primario" href="${volver}">Listo</a>
        <button class="btn" id="btnBajar1">⬇ Descargar</button>
        <button class="btn peligro solo-edicion" id="btnBorrarFoto">Eliminar</button>
      </div>
    </div>`;
  if (!esVideo(f) && !b && f.driveId) {
    traerFoto(f).then((data) => {
      const v = $('#visor');
      if (!v) return;
      v.innerHTML = data ? `<img src="${data}" alt="">` : '<div class="sin-local grande">No se pudo cargar la foto. Revisa la señal.</div>';
    });
  }
  const bajar = $('#btnBajarVideo');
  if (bajar) bajar.onclick = async () => {
    bajar.disabled = true;
    try {
      const blob = await traerVideo(f, (n, t) => { bajar.textContent = `Descargando ${Math.round((n / t) * 100)}%…`; });
      if (blob) $('#visor').innerHTML = `<video src="${objURL(blob)}" controls playsinline autoplay></video>`;
      else { bajar.disabled = false; bajar.textContent = 'Sin señal. Reintentar'; }
    } catch (e) { bajar.disabled = false; bajar.textContent = 'Reintentar'; toast(e.message, 5000); }
  };
  $('#btnBajar1').onclick = async () => descargarMedios([await DB.get('fotos', id)], limpiarArchivo((p && (p.tag || p.nombre)) || 'Archivo'));
  if (!ed) { bloquear($('#panelFoto')); return; }
  const bp = $('#btnPortada');
  if (bp) bp.onclick = () => usarComoPortada(id);
  const guardarF = async () => {
    const a = await DB.get('fotos', id);
    a.etiqueta = $('#fEtq').value; a.nota = $('#fNota').value.trim();
    await guardar('fotos', a);
  };
  $('#fEtq').onchange = guardarF;
  $('#fNota').oninput = debounce(guardarF, 500);
  $('#btnBorrarFoto').onclick = async () => {
    if (!confirm(`¿Eliminar ${esVideo(f) ? 'este video' : 'esta foto'}?`)) return;
    const a = await DB.get('fotos', id);
    if (a._pending) { await DB.del('fotos', id); } else { a.eliminado = true; await guardar('fotos', a); }
    await DB.del('blobs', id);
    actualizarBadge();
    location.hash = volver;
  };
}

async function vistaForm(ent, id, padreId) {
  const def = FORM_BASE[ent];
  if (!def) { location.hash = '#/'; return; }
  const nuevo = !id;
  const rec = nuevo ? { datos: {} } : await DB.get(ent, id);
  if (!rec) { location.hash = '#/'; return; }
  rec.datos = rec.datos || {};
  // Padre del registro nuevo: áreas → sitio; sistemas → área o sitio ("area~ID" / "sitio~ID")
  let pNivel = ent === 'areas' ? 'sitio' : 'area', pId = padreId;
  if (nuevo && ent === 'sistemas' && String(padreId).includes('~')) [pNivel, pId] = String(padreId).split('~');
  let ed;
  if (nuevo) ed = def.padre ? await puedeEditarEnt(ENT_NIVEL[pNivel], await DB.get(ENT_NIVEL[pNivel], pId)) : puedeCrearSitio();
  else ed = await puedeEditarEnt(ent, rec);
  if (nuevo && !ed) { toast('No tienes permiso para agregar aquí'); history.back(); return; }
  const volver = nuevo ? (def.padre ? rutaNivel(pNivel, pId) : '#/') : `#/${RUTA_DE[ent]}/${id}`;
  cabecera(`${nuevo ? 'Nuevo' : (ed ? 'Editar' : 'Ver')} ${def.titulo.toLowerCase()}`, '', volver);
  $('#app').innerHTML = `<form id="fGen" class="formulario" autocomplete="off">
    <div class="panel"><div class="campos">
    ${def.campos.map((c) => `<label class="campo"><span class="lbl">${esc(c.l)} ${c.req ? '<b class="req">*</b>' : ''}</span>
      <div class="ctrl">${c.t === 'textarea' ? `<textarea name="${c.k}" rows="3">${esc(rec[c.k])}</textarea>` : `<input name="${c.k}" value="${esc(rec[c.k])}" ${c.req ? 'required' : ''}>`}</div>
      ${c.ayuda ? `<small>${esc(c.ayuda)}</small>` : ''}</label>`).join('')}
    </div></div>
    ${def.plantilla ? gruposHTML(def.plantilla, rec.datos) : ''}
    <div class="acciones solo-edicion">
      <button class="btn primario" type="submit">Guardar</button>
      ${nuevo ? '' : '<button type="button" class="btn peligro" id="btnEliminarGen">Eliminar</button>'}
    </div></form>`;
  if (!ed) { bloquear($('#fGen')); return; }
  $('#fGen').onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const r = nuevo ? { id: uid(), eliminado: false, datos: {} } : await DB.get(ent, id);
    if (nuevo && ent === 'areas') r.sitioId = pId;
    if (nuevo && ent === 'sistemas') { r.areaId = pNivel === 'area' ? pId : ''; r.sitioId = pNivel === 'sitio' ? pId : ''; }
    if (nuevo && ent === 'sitios') { r.dueno = S.usuario.email; r.colaboradores = ''; }
    def.campos.forEach((c) => { r[c.k] = (f.get(c.k) || '').trim(); });
    if (def.plantilla) r.datos = { ...(r.datos || {}), ...leerDatos(ev.target) };
    await guardar(ent, r);
    toast('Guardado ✓');
    location.hash = `#/${RUTA_DE[ent]}/${r.id}`;
  };
  const del = $('#btnEliminarGen');
  if (del) {
    del.onclick = () => eliminarConContenido(ent, id);
  }
}

/* ===================== Administración de usuarios ===================== */

/* ===================== Eliminar con todo su contenido ===================== */
// Todo lo que está dentro de un sitio / área / sistema / equipo (incluye lo ya eliminado)
async function descendientes(ent, id) {
  const T = {};
  for (const e of ['areas', 'sistemas', 'equipos', 'fotos', 'notas']) T[e] = await DB.all(e);
  const padreDeRec = (e, r) => (e === 'areas' ? ['sitios', r.sitioId]
    : e === 'sistemas' ? ((p) => [ENT_NIVEL[p[0]], p[1]])(padreSistema(r))
      : e === 'equipos' ? ((p) => [ENT_NIVEL[p[0]], p[1]])(padreEquipo(r))
        : e === 'notas' ? [ENT_NIVEL[r.nivel], r.padreId] : [ENT_NIVEL[nivelDe(r)], padreDe(r)]);
  const dentro = new Set([`${ent}|${id}`]);
  const out = [];
  for (const e of ['areas', 'sistemas', 'equipos', 'fotos', 'notas']) {
    for (const r of T[e]) {
      const [pe, pid] = padreDeRec(e, r);
      if (dentro.has(`${pe}|${pid}`)) { dentro.add(`${e}|${r.id}`); out.push([e, r]); }
    }
  }
  return out;
}

// Elimina un elemento y todo lo que contiene. Queda en la Papelera y se puede restaurar completo.
async function eliminarConContenido(ent, id) {
  const raiz = await DB.get(ent, id);
  if (!raiz || !(await puedeEditarEnt(ent, raiz))) return toast('No tienes permiso para eliminar esto (o el levantamiento está cerrado).', 4000);
  const desc = (await descendientes(ent, id)).filter(([, r]) => vivo(r));
  const n = (e) => desc.filter(([x]) => x === e).length;
  const nombre = ent === 'equipos' ? raiz.tag : raiz.nombre;
  const detalle = [['areas', 'área(s)'], ['sistemas', 'sistema(s)'], ['equipos', 'equipo(s)'], ['fotos', 'foto(s)/video(s)'], ['notas', 'nota(s)']]
    .filter(([e]) => n(e)).map(([e, t]) => `• ${n(e)} ${t}`).join('\n');
  const tipo = { sitios: 'el levantamiento', areas: 'el área', sistemas: 'el sistema', equipos: 'el equipo' }[ent];
  if (!confirm(`¿Eliminar ${tipo} "${nombre}"${detalle ? ' y todo lo que contiene?\n\n' + detalle : '?'}\n\nSe ocultará para todos. El administrador lo puede restaurar desde la Papelera.`)) return;
  const ts = ahoraISO();
  const marcar = async (e, r) => {
    if (e === 'fotos' && r._pending) { await DB.del('fotos', r.id); await DB.del('blobs', r.id); return; }
    Object.assign(r, { eliminado: true, actualizadoEn: ts, actualizadoPor: S.usuario.nombre, _dirty: true });
    await DB.put(e, r);
  };
  for (const [e, r] of desc) await marcar(e, r);
  await marcar(ent, raiz);
  actualizarBadge();
  toast(`Eliminado ✓${desc.length ? ` (con ${desc.length} elemento(s) adentro)` : ''}`, 3500);
  location.hash = ent === 'sitios' ? '#/' : ent === 'areas' ? rutaNivel('sitio', raiz.sitioId)
    : ent === 'sistemas' ? rutaNivel(...padreSistema(raiz)) : rutaNivel(...padreEquipo(raiz));
  sincronizar({ silencioso: true });
}

async function vistaAdmin() {
  if (!esAdmin()) { location.hash = '#/'; return; }
  cabecera('Usuarios autorizados', 'Administración', '#/ajustes');
  $('#app').innerHTML = `<div class="panel">
      <h3 class="sub">Agregar usuario</h3>
      <form id="fUsr" class="campos">
        <label class="campo"><span class="lbl">Correo @${esc(CONFIG.DOMINIO)} <b class="req">*</b></span><div class="ctrl"><input id="uEmail" type="email" required placeholder="nombre.apellido@${esc(CONFIG.DOMINIO)}"></div></label>
        <label class="campo"><span class="lbl">Nombre</span><div class="ctrl"><input id="uNombre" placeholder="Se completa solo al ingresar si lo dejas vacío"></div></label>
        <label class="campo"><span class="lbl">Rol</span><div class="ctrl"><select id="uRol">${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === 'tecnico' ? 'selected' : ''}>${v}</option>`).join('')}</select></div></label>
        <div class="campo"><button class="btn primario" type="submit">Autorizar</button></div>
      </form>
      <p class="nota"><b>Administrador:</b> ve y edita todo, gestiona usuarios. <b>Técnico:</b> crea sus levantamientos y los edita; ve los de otros en solo lectura. <b>Solo lectura:</b> ve todo, no crea; puede editar solo donde lo agreguen como colaborador.<br>Solo entran los correos de esta lista con "Puede entrar". Cualquier otro correo, aunque sea @${esc(CONFIG.DOMINIO)}, no puede ingresar.</p>
    </div>
    <div class="panel">
      <h3 class="sub">👁 Quién puede ver los levantamientos</h3>
      <label class="check"><input type="radio" name="vis" value="propios" ${S.cfg.visibilidad !== 'todos' ? 'checked' : ''}> Cada usuario ve solo sus levantamientos y aquellos donde es colaborador</label>
      <label class="check"><input type="radio" name="vis" value="todos" ${S.cfg.visibilidad === 'todos' ? 'checked' : ''}> Todos los usuarios ven todos los levantamientos (los ajenos en solo lectura)</label>
      <p class="nota">Los administradores siempre ven todo. Con la primera opción puedes dejar que alguien vea todos marcando <b>“Ve todos los levantamientos”</b> en su ficha, más abajo.</p>
    </div>
    <div class="panel">
      <h3 class="sub">⏱ Plazo de edición por defecto</h3>
      <p class="nota">Tiempo que tiene un técnico para modificar su levantamiento desde que lo crea. Después queda cerrado y necesita tu permiso.</p>
      <div class="fila-add">
        <div class="ctrl"><input id="cfgHoras" type="number" min="1" max="2160" inputmode="numeric" value="${S.cfg.horasEdicion || 48}"><span class="unidad">horas</span></div>
        <button class="btn primario" id="cfgGuardar">Guardar</button>
      </div>
      <div class="chips" style="margin-top:8px">${[[24, '1 día'], [48, '2 días'], [72, '3 días'], [168, '1 semana']].map(([h, t]) => `<button type="button" class="chip" data-h="${h}">${t}</button>`).join('')}</div>
      <p class="nota">El cambio se aplica a todos los levantamientos (también a los ya creados), contando desde su fecha de creación.</p>
    </div>
    <div id="listaSol"></div>
    <div id="listaUsr"><p class="vacio">Cargando…</p></div>`;
  $$('[data-h]').forEach((b) => { b.onclick = () => { $('#cfgHoras').value = b.dataset.h; }; });
  $$('input[name="vis"]').forEach((rb) => {
    rb.onchange = async () => {
      const v = rb.value;
      const txt = v === 'todos' ? 'Todos los usuarios podrán ver todos los levantamientos (en solo lectura los ajenos).' : 'Cada usuario verá solo sus levantamientos y donde sea colaborador. Los demás se quitarán de su teléfono al sincronizar.';
      if (!confirm(txt + '\n\n¿Aplicar?')) { $$('input[name="vis"]').forEach((x) => { x.checked = x.value === (S.cfg.visibilidad || 'propios'); }); return; }
      try { const r = await api('configurar', { visibilidad: v }); S.cfg = r.config; await DB.setMeta('cfg', S.cfg); toast('Visibilidad actualizada ✓'); pintar(await api('usuarios')); }
      catch (e) { toast(e.message, 5000); }
    };
  });
  $('#cfgGuardar').onclick = async () => {
    const h = Math.round(Number($('#cfgHoras').value));
    if (!(h >= 1 && h <= 2160)) return toast('Escribe un plazo entre 1 y 2160 horas (90 días)');
    if (!confirm(`¿Cambiar el plazo de edición a ${h} horas (${(h / 24).toFixed(h % 24 ? 1 : 0)} días) para todos los levantamientos?`)) return;
    try {
      const r = await api('configurar', { horasEdicion: h });
      S.cfg = r.config; await DB.setMeta('cfg', S.cfg);
      toast(`Plazo de edición: ${h} horas ✓`);
    } catch (e) { toast(e.message, 5000); }
  };
  const pintarSol = (r) => {
    S.solicitudesPend = r.solicitudes.length;
    $('#listaSol').innerHTML = r.solicitudes.length ? `<h3 class="seccion">Solicitudes de permiso de edición <span>${r.solicitudes.length}</span></h3>` +
      r.solicitudes.map((o) => `<div class="panel usr pendiente" data-id="${esc(o.id)}" data-email="${esc(o.email)}" data-sitio="${esc(o.sitioId)}">
        <div class="t1">${esc(o.nombre)} <span class="rol r-pend">Pide editar</span></div>
        <div class="t2">${esc(o.sitio)} · ${fecha(o.fecha)}</div>
        ${o.motivo ? `<div class="notas">“${esc(o.motivo)}”</div>` : ''}
        <div class="fila-add"><div class="ctrl">${selDuracion('data-horas')}</div>
          <button class="btn primario" data-aprobar>Aprobar</button><button class="btn peligro" data-rechazar>Rechazar</button></div></div>`).join('') : '';
    $$('#listaSol .usr').forEach((row) => {
      $('[data-aprobar]', row).onclick = async () => {
        if (await darPermiso(row.dataset.sitio, row.dataset.email, Number($('[data-horas]', row).value))) pintarSol(await api('solicitudes'));
      };
      $('[data-rechazar]', row).onclick = async () => {
        try { pintarSol(await api('rechazarSolicitud', { id: row.dataset.id })); toast('Solicitud rechazada'); } catch (e) { toast(e.message, 4000); }
      };
    });
  };
  const pintar = (r) => {
    const orden = { PENDIENTE: 0, SI: 1, NO: 2 };
    const lista = r.usuarios.sort((a, b) => orden[a.activo] - orden[b.activo] || a.nombre.localeCompare(b.nombre));
    $('#listaUsr').innerHTML = `<h3 class="seccion">Usuarios <span>${lista.length}</span></h3>` + lista.map((u) => {
      const sa = u.email === r.superAdmin;
      return `<div class="panel usr ${u.activo === 'PENDIENTE' ? 'pendiente' : ''} ${u.activo === 'NO' ? 'inactivo' : ''}" data-email="${esc(u.email)}">
        <div class="t1">${esc(u.nombre)} ${u.activo === 'PENDIENTE' ? '<span class="rol r-pend">Pendiente</span>' : ''}${sa ? '<span class="rol r-admin">Admin principal</span>' : ''}</div>
        <div class="t2">${esc(u.email)}</div>
        <div class="fila-add">
          <div class="ctrl"><select data-f="rol" ${sa ? 'disabled' : ''}>${Object.entries(ROLES).map(([k, v]) => `<option value="${k}" ${k === u.rol ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          <div class="ctrl"><select data-f="activo" ${sa ? 'disabled' : ''}>
            <option value="SI" ${u.activo === 'SI' ? 'selected' : ''}>✅ Puede entrar</option>
            <option value="NO" ${u.activo === 'NO' ? 'selected' : ''}>⛔ Bloqueado</option>
            ${u.activo === 'PENDIENTE' ? '<option value="PENDIENTE" selected>⏳ Pendiente</option>' : ''}
          </select></div>
        </div>
        <label class="check"><input type="checkbox" data-vertodo ${u.verTodo ? 'checked' : ''} ${u.rol === 'admin' ? 'disabled' : ''}>
          Ve todos los levantamientos ${u.rol === 'admin' ? '<span class="nota-mini">(administrador: siempre)</span>' : S.cfg.visibilidad === 'todos' ? '<span class="nota-mini">(ahora todos ven todo)</span>' : ''}</label>
        <div class="fila-add">
          <button class="btn" data-editar="${esc(u.email)}">✏️ Editar nombre / correo</button>
          ${sa || u.email === S.usuario.email ? '' : `<button class="btn peligro" data-borrar="${esc(u.email)}">🗑 Eliminar</button>`}
        </div>
        <div class="editar-usr" hidden>
          <label class="campo"><span class="lbl">Nombre</span><div class="ctrl"><input data-e="nombre" value="${esc(u.nombre)}"></div></label>
          <label class="campo"><span class="lbl">Correo</span><div class="ctrl"><input data-e="email" type="email" value="${esc(u.email)}" ${sa ? 'disabled' : ''}></div>
            ${sa ? '' : '<small>Si corriges el correo, se actualiza también en los levantamientos donde es responsable o colaborador.</small>'}</label>
          <div class="fila-add"><button class="btn primario" data-guardar>Guardar</button><button class="btn" data-cancelar>Cancelar</button></div>
        </div></div>`;
    }).join('');
    $$('[data-vertodo]').forEach((cb) => {
      cb.onchange = async () => {
        const row = cb.closest('.usr');
        try { pintar(await api('guardarUsuario', { usuario: { email: row.dataset.email, verTodo: cb.checked } })); toast(cb.checked ? 'Ahora ve todos los levantamientos ✓' : 'Ahora ve solo los suyos ✓'); }
        catch (e) { toast(e.message, 4000); cb.checked = !cb.checked; }
      };
    });
    $$('[data-editar]').forEach((b) => {
      const row = b.closest('.usr');
      const caja = $('.editar-usr', row);
      b.onclick = () => { caja.hidden = !caja.hidden; if (!caja.hidden) $('[data-e="nombre"]', caja).focus(); };
      $('[data-cancelar]', caja).onclick = () => { caja.hidden = true; };
      $('[data-guardar]', caja).onclick = async () => {
        const nombre = $('[data-e="nombre"]', caja).value.trim();
        const email = $('[data-e="email"]', caja).value.trim().toLowerCase();
        if (!nombre) return toast('Escribe el nombre');
        if (!email.endsWith('@' + CONFIG.DOMINIO)) return toast('El correo debe ser @' + CONFIG.DOMINIO);
        if (email !== row.dataset.email && !confirm(`¿Cambiar el correo de ${row.dataset.email} a ${email}?`)) return;
        try {
          pintar(await api('guardarUsuario', { usuario: { emailAnterior: row.dataset.email, email, nombre } }));
          toast('Usuario actualizado ✓');
          sincronizar({ silencioso: true });
        } catch (e) { toast(e.message, 4000); }
      };
    });
    $$('[data-borrar]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm(`¿Eliminar a ${b.dataset.borrar}?\n\nYa no podrá entrar a la app y se cerrarán sus sesiones. Sus levantamientos se mantienen (puedes asignarles otro responsable).`)) return;
        try { pintar(await api('eliminarUsuario', { email: b.dataset.borrar })); toast('Usuario eliminado ✓'); }
        catch (e) { toast(e.message, 4000); }
      };
    });
    $$('.usr').forEach((row) => {
      $$('select', row).forEach((sel) => {
        sel.onchange = async () => {
          const datos = { email: row.dataset.email, rol: $('[data-f="rol"]', row).value, activo: $('[data-f="activo"]', row).value };
          try { pintar(await api('guardarUsuario', { usuario: datos })); toast('Usuario actualizado ✓'); }
          catch (e) { toast(e.message, 4000); }
        };
      });
    });
  };
  $('#fUsr').onsubmit = async (ev) => {
    ev.preventDefault();
    const email = $('#uEmail').value.trim().toLowerCase();
    if (!email.endsWith('@' + CONFIG.DOMINIO)) { toast('El correo debe ser @' + CONFIG.DOMINIO); return; }
    try {
      pintar(await api('guardarUsuario', { usuario: { email, nombre: $('#uNombre').value.trim(), rol: $('#uRol').value, activo: 'SI' } }));
      ev.target.reset();
      toast('Usuario autorizado ✓');
    } catch (e) { toast(e.message, 4000); }
  };
  if (!navigator.onLine) { $('#listaUsr').innerHTML = '<p class="vacio">Necesitas señal para administrar usuarios.</p>'; return; }
  try { pintar(await api('usuarios')); pintarSol(await api('solicitudes')); } catch (e) { $('#listaUsr').innerHTML = `<p class="vacio">${esc(e.message)}</p>`; }
}

// Papelera ordenada por levantamiento: restaurar todo, o solo una parte (área, sistema, equipo o fotos)
async function vistaPapelera() {
  if (!esAdmin()) { location.hash = '#/'; return; }
  cabecera('Papelera', 'Restaurar lo eliminado', '#/ajustes');
  const T = {};
  for (const e of ['sitios', 'areas', 'sistemas', 'equipos', 'fotos', 'notas']) T[e] = Object.fromEntries((await DB.all(e)).map((r) => [r.id, r]));
  const padreRec = (e, r) => (e === 'areas' ? ['sitios', r.sitioId] : e === 'sistemas' ? ((p) => [ENT_NIVEL[p[0]], p[1]])(padreSistema(r))
    : e === 'equipos' ? ((p) => [ENT_NIVEL[p[0]], p[1]])(padreEquipo(r)) : e === 'fotos' ? [ENT_NIVEL[nivelDe(r)], padreDe(r)]
      : e === 'notas' ? [ENT_NIVEL[r.nivel], r.padreId] : null);
  // hijos de cada registro y sitio al que pertenece
  const hijosDe = {};
  const sitioDe = (e, r, prof = 0) => { if (e === 'sitios') return r.id; const p = padreRec(e, r); const pr = p && T[p[0]][p[1]]; return pr && prof < 6 ? sitioDe(p[0], pr, prof + 1) : null; };
  for (const e of ['areas', 'sistemas', 'equipos', 'fotos', 'notas']) for (const r of Object.values(T[e])) {
    const p = padreRec(e, r); if (!p) continue;
    (hijosDe[p[0] + '|' + p[1]] = hijosDe[p[0] + '|' + p[1]] || []).push([e, r]);
  }
  const memo = {};
  const relevante = (e, r) => { const k = e + '|' + r.id; if (k in memo) return memo[k]; memo[k] = false;
    return (memo[k] = !!r.eliminado || (hijosDe[k] || []).some(([e2, r2]) => relevante(e2, r2))); };
  const grupos = Object.values(T.sitios).filter((s) => relevante('sitios', s))
    .sort((a, b) => Number(!!b.eliminado) - Number(!!a.eliminado) || String(a.nombre).localeCompare(String(b.nombre)));
  const contar = (e0, r0) => { const c = { areas: 0, sistemas: 0, equipos: 0, fotos: 0, notas: 0 };
    const rec = (e, r) => (hijosDe[e + '|' + r.id] || []).forEach(([e2, r2]) => { if (r2.eliminado) c[e2]++; rec(e2, r2); }); rec(e0, r0); return c; };
  const ICO = { areas: icono('area'), sistemas: icono('sistema') };
  const nombreDeRec = (e, r) => (e === 'equipos' ? `${r.tag} · ${infoTipo(r.tipo).nombre}` : e === 'fotos' ? `${esVideo(r) ? '🎥 Video' : '📷 Foto'} · ${r.etiqueta}` : r.nombre);
  const quien = (r) => `eliminado por ${esc(r.actualizadoPor || '—')} el ${fecha(r.actualizadoEn)}`;
  const nodo = (e, r) => {
    if (!relevante(e, r)) return '';
    const k = e + '|' + r.id;
    const kids = (hijosDe[k] || []).filter(([e2]) => e2 !== 'fotos' && e2 !== 'notas');
    const notasDel = (hijosDe[k] || []).filter(([e2, r2]) => e2 === 'notas' && r2.eliminado);
    const fotosDel = (hijosDe[k] || []).filter(([e2, r2]) => e2 === 'fotos' && r2.eliminado);
    const ico = e === 'equipos' ? chipTipo(r.tipo) : ICO[e] || '';
    const cab = `<div class="pap-fila ${r.eliminado ? 'del' : 'activo'}">${ico}<div class="pap-tx"><b>${esc(nombreDeRec(e, r))}</b>
        <small>${r.eliminado ? quien(r) : 'activo · contiene elementos eliminados'}</small></div>
        ${r.eliminado ? `<button class="btn chico" data-rest="${k}">↩ Restaurar</button>` : ''}</div>`;
    const fotos = fotosDel.length ? `<details class="pap-fotos"><summary>📷 ${fotosDel.length} foto(s)/video(s) eliminados
        <button class="btn chico" data-rest-fotos="${k}">↩ Restaurar ${fotosDel.length > 1 ? 'todas' : ''}</button></summary>
        ${fotosDel.map(([, f]) => `<div class="pap-fila del">${esc(nombreDeRec('fotos', f))}<small>${esc(fecha(fechaDeMedio(f)))} · ${quien(f)}</small>
          <button class="btn chico" data-rest="fotos|${f.id}">↩</button></div>`).join('')}</details>` : '';
    const notas = notasDel.map(([, x]) => `<div class="pap-fila del">📝 <div class="pap-tx"><b>${esc(String(x.texto).slice(0, 80))}</b>
        <small>nota de ${esc(x.creadoPor || '—')} (${esc(fecha(x.creadoEn))}) · ${quien(x)}</small></div><button class="btn chico" data-rest="notas|${x.id}">↩</button></div>`).join('');
    return `<div class="pap-nodo">${cab}<div class="pap-hijos">${fotos}${notas}${kids.map(([e2, r2]) => nodo(e2, r2)).join('')}</div></div>`;
  };
  $('#app').innerHTML = `<p class="nota">Nada de lo que se elimina se pierde. Está ordenado por levantamiento: puedes restaurarlo todo, o abrirlo y restaurar solo un área, sistema, equipo o foto. Al restaurar algo, también vuelve lo que lo contiene y lo que se eliminó junto con él.</p>
    ${grupos.length ? grupos.map((s) => {
      const c = contar('sitios', s);
      const resumen = [['areas', 'área(s)'], ['sistemas', 'sistema(s)'], ['equipos', 'equipo(s)'], ['fotos', 'foto(s)'], ['notas', 'nota(s)']].filter(([e]) => c[e]).map(([e, t]) => `${c[e]} ${t}`).join(' · ');
      return `<details class="panel pap-grupo">
        <summary><div class="pap-cab">${icono('sitio')}<div class="pap-tx"><b>${esc(s.nombre)}</b><small>${esc(s.cliente)}</small>
          <small>${s.eliminado ? '<span class="rol r-pend">Levantamiento eliminado</span> ' + quien(s) : '<span class="rol r-lect">Activo</span>'}${resumen ? ' · ' + resumen : ''}</small></div></div>
          <div class="pap-acc"><button class="btn primario chico" data-rest-todo="${s.id}">↩ Restaurar todo</button><span class="pap-ver">Ver detalle ▾</span></div></summary>
        <div class="pap-arbol">${s.eliminado ? nodo('sitios', s) : nodoContenido(s)}</div>
      </details>`;
    }).join('') : '<p class="vacio">La papelera está vacía.</p>'}`;
  function nodoContenido(s) { // sitio activo: muestra directamente lo eliminado adentro
    return nodo('sitios', s).replace(/^<div class="pap-nodo">/, '<div class="pap-nodo sin-cab">');
  }

  const restaurar = async (ent, id, { conTodo = false } = {}) => {
    let r = T[ent][id];
    const ts = r.actualizadoEn;
    let n = 0;
    const lista = conTodo ? (await descendientes(ent, id)).filter(([, x]) => x.eliminado)
      : (ent === 'fotos' || ent === 'notas') ? [] : (await descendientes(ent, id)).filter(([, x]) => x.eliminado && x.actualizadoEn === ts);
    for (const [e, x] of lista) { x.eliminado = false; await guardar(e, x); n++; }
    // también los contenedores, para que se vea
    let e = ent;
    while (r) {
      if (r.eliminado) { r.eliminado = false; await guardar(e, r); n++; }
      const p = padreRec(e, r); if (!p) break;
      e = p[0]; r = await DB.get(p[0], p[1]);
    }
    return n;
  };
  const fin = (n) => { toast(`Restaurado ✓ (${n} elemento${n === 1 ? '' : 's'}) · se aplica al sincronizar`, 3500); sincronizar({ silencioso: true }); vistaPapelera(); };
  $$('[data-rest-todo]').forEach((b) => {
    b.onclick = async (ev) => { ev.preventDefault(); ev.stopPropagation();
      const s = T.sitios[b.dataset.restTodo];
      if (!confirm(`¿Restaurar TODO lo eliminado de "${s.nombre}"?`)) return;
      fin(await restaurar('sitios', s.id, { conTodo: true })); };
  });
  $$('[data-rest]').forEach((b) => {
    b.onclick = async (ev) => { ev.preventDefault(); const [e, id] = b.dataset.rest.split('|'); fin(await restaurar(e, id)); };
  });
  $$('[data-rest-fotos]').forEach((b) => {
    b.onclick = async (ev) => { ev.preventDefault(); ev.stopPropagation();
      const k = b.dataset.restFotos; let n = 0;
      for (const [, f] of (hijosDe[k] || []).filter(([e, r]) => e === 'fotos' && r.eliminado)) n += await restaurar('fotos', f.id);
      fin(n); };
  });
}

async function vistaAjustes() {
  cabecera('Ajustes', S.usuario.nombre);
  const pend = await contarPendientes();
  let espacio = '';
  if (navigator.storage && navigator.storage.estimate) {
    try { const e = await navigator.storage.estimate(); espacio = `${mb(e.usage)} usados`; } catch (e) { }
  }
  $('#app').innerHTML = `<div class="panel">
    <div><b>Usuario:</b> ${esc(S.usuario.nombre)}</div>
    <div><b>Cuenta:</b> ${esc(S.usuario.email || '')}</div>
    <div><b>Rol:</b> ${esc(ROLES[S.usuario.rol] || S.usuario.rol || '—')}</div>
    <div><b>Última sincronización:</b> ${S.ultimaSync ? fecha(S.ultimaSync) : 'nunca'}</div>
    <div><b>Cambios pendientes:</b> ${pend}</div>
    <div><b>Tipos de equipo cargados:</b> ${tiposDisponibles().length}</div>
    ${espacio ? `<div><b>Espacio en el teléfono:</b> ${espacio}</div>` : ''}
    <div class="nota">Versión ${esc(CONFIG.VERSION)}</div>
    <h3 class="sub" style="margin-top:14px">Apariencia</h3>
    <div class="temas">${TEMAS.map(([k, n]) => `<button class="tema-op t-${k} ${S.tema === k ? 'activa' : ''}" data-tema="${k}"><i></i>${n}</button>`).join('')}</div>
    <div class="acciones col">
      ${esAdmin() ? `<a class="btn primario" href="#/admin">👥 Usuarios y permisos${S.solicitudesPend ? ` (${S.solicitudesPend} pendientes)` : ''}</a>
        <a class="btn" href="#/papelera">🗑 Papelera (restaurar lo eliminado)</a>` : ''}
      <button class="btn primario" id="aSync">Sincronizar ahora</button>
      <button class="btn" id="aFull">Descargar todo de nuevo</button>
      <button class="btn" id="aLiberar">Liberar espacio (fotos y videos ya subidos)</button>
      <button class="btn peligro" id="aSalir">Cerrar sesión</button>
    </div></div>`;
  $$('[data-tema]').forEach((b) => { b.onclick = () => { aplicarTema(b.dataset.tema); vistaAjustes(); }; });
  $('#aSync').onclick = () => sincronizar();
  $('#aFull').onclick = () => sincronizar({ completa: true });
  $('#aLiberar').onclick = async () => {
    if (!confirm('Se borran de este teléfono las fotos y videos que ya están en Drive (se vuelven a descargar cuando los abras). ¿Continuar?')) return;
    const fotos = Object.fromEntries((await DB.all('fotos')).map((f) => [f.id, f]));
    let n = 0;
    for (const b of await DB.all('blobs')) {
      const f = fotos[b.id];
      if (!f || (f.driveId && !f._pending)) { await DB.del('blobs', b.id); n++; }
    }
    toast(`${n} archivo(s) liberados ✓`);
    vistaAjustes();
  };
  $('#aSalir').onclick = async () => {
    const n = await contarPendientes();
    if (n && !confirm(`Hay ${n} cambio(s) sin subir que se PERDERÁN. ¿Cerrar sesión igual?`)) return;
    if (!n && !confirm('¿Cerrar sesión? Se borrarán los datos guardados en este teléfono (en el servidor quedan).')) return;
    const url = S.apiUrl;
    if (navigator.onLine) await api('logout', {}, 8000).catch(() => {});
    await DB.borrarTodo();
    await DB.setMeta('apiUrl', url);
    location.hash = '#/';
    location.reload();
  };
}

/* ===================== Router ===================== */

async function render() {
  window.scrollTo(0, 0);
  liberarURLs();
  marcarNav();
  const [, r, a, b] = (location.hash || '#/').split('/');
  if (!S.usuario || r === 'login') return vistaLogin();
  try {
    switch (r) {
      case 'sitio': return await vistaSitio(a, b);
      case 'buscar': return await vistaBuscar();
      case 'area': return await vistaArea(a);
      case 'sistema': return await vistaSistema(a);
      case 'equipo': return await vistaEquipo(a);
      case 'foto': return await vistaFoto(a);
      case 'form': return await vistaForm(a, b);
      case 'nuevo': return await vistaForm(a, null, b);
      case 'reporte': return await vistaReporte(a);
      case 'admin': return await vistaAdmin();
      case 'papelera': return await vistaPapelera();
      case 'mapa': return await vistaMapa();
      case 'ajustes': return await vistaAjustes();
      default: return await vistaInicio();
    }
  } catch (err) {
    console.error(err);
    $('#app').innerHTML = `<div class="panel"><p>Error: ${esc(err.message)}</p><a class="btn" href="#/">Volver al inicio</a></div>`;
  }
}

const TEMAS = [['terreno', 'Terreno'], ['noche', 'Noche'], ['claro', 'Claro']];
function aplicarTema(t) {
  S.tema = TEMAS.some(([k]) => k === t) ? t : 'terreno';
  document.body.classList.remove(...TEMAS.map(([k]) => 'tema-' + k));
  document.body.classList.add('tema-' + S.tema);
  const color = { terreno: '#0f2a44', noche: '#0b1220', claro: '#ffffff' }[S.tema];
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
  try { localStorage.setItem('tema', S.tema); } catch (e) { }
}

function estadoRed() { $('#estadoRed').hidden = navigator.onLine; }

function marcarNav() {
  const r = (location.hash || '#/').split('/')[1] || '';
  const sec = ['mapa', 'buscar'].includes(r) ? r : ['ajustes', 'admin', 'papelera'].includes(r) ? 'ajustes' : 'inicio';
  $$('#navInf a').forEach((a) => a.classList.toggle('on', a.dataset.sec === sec));
}

function iniciarSesion() {
  $('#btnSync').hidden = false;
  $('#navInf').hidden = false;
  document.body.classList.add('con-nav');
  actualizarBadge();
  if (!S.intervalo) S.intervalo = setInterval(() => { if (navigator.onLine) sincronizar({ silencioso: true }); }, 120000);
}

async function arrancar() {
  let t = 'terreno';
  try { t = localStorage.getItem('tema') || t; } catch (e) { }
  aplicarTema(t);
  S.apiUrl = urlDeConfig() || (await DB.meta('apiUrl')) || '';
  S.usuario = await DB.meta('usuario');
  if (S.usuario && !S.usuario.sesion) S.usuario = null; // datos de una versión anterior
  if (S.usuario) { S.usuario.email = String(S.usuario.email || '').toLowerCase(); S.usuario.rol = S.usuario.rol || 'tecnico'; }
  S.plantillas = (await DB.meta('plantillas')) || [];
  S.usuarios = (await DB.meta('usuarios')) || [];
  S.cfg = (await DB.meta('cfg')) || { horasEdicion: 48 };
  S.ultimaSync = (await DB.meta('ultimaSync')) || 0;
  $('#btnSync').onclick = () => sincronizar();
  $('#btnAjustes').onclick = () => { location.hash = '#/ajustes'; };
  window.addEventListener('hashchange', render);
  window.addEventListener('online', () => { estadoRed(); sincronizar({ silencioso: true }); });
  window.addEventListener('offline', estadoRed);
  estadoRed();
  if (S.usuario) {
    iniciarSesion();
    // La primera vez con v2 se descarga todo de nuevo para traer responsables y colaboradores
    const v2 = await DB.meta('migradoV2');
    sincronizar({ silencioso: true, completa: !v2 }).then((ok) => { if (ok) DB.setMeta('migradoV2', true); });
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  render();
}

arrancar();
