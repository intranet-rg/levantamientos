'use strict';
/* =========================================================
   INFORME PDF + ZIP DE FOTOS (se genera en el teléfono/PC)
   Usa jspdf.umd.min.js y jszip.min.js (guardados en la app, funcionan sin señal
   para lo que ya está descargado en el equipo).
   ========================================================= */

const limpiarN = (s) => String(s || '').replace(/[\\/:*?"<>|#]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'SinNombre';
const n2 = (i) => String(i).padStart(2, '0');
const extDe = (f) => (esVideo(f) ? ({ 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/3gpp': '.3gp' }[String(f.mime).toLowerCase()] || '.mp4') : '.jpg');

// jsPDF con fuentes estándar solo admite caracteres Latin-1
function tx(s) {
  const m = { 'φ': 'phi', 'Δ': 'D', '→': '->', '›': '>', '–': '-', '—': '-', '“': '"', '”': '"', '‘': "'", '’': "'", '…': '...', '✓': 'OK', '≥': '>=', '≤': '<=', '•': '-', '±': '±' };
  return String(s ?? '').replace(/[^\x00-\xFF]/g, (c) => (m[c] !== undefined ? m[c] : '')).replace(/\r/g, '');
}

async function datosInforme(sitioId, areaId) {
  const sitio = await DB.get('sitios', sitioId);
  const F = (await DB.all('fotos')).filter(vivo);
  const med = (nivel, id) => F.filter((f) => nivelDe(f) === nivel && padreDe(f) === id)
    .sort((a, b) => String(a.creadoEn).localeCompare(String(b.creadoEn)));
  const arbol = await arbolSitio(sitioId);
  const N = (await DB.all('notas')).filter(vivo);
  const nt = (nivel, id) => N.filter((n) => n.nivel === nivel && n.padreId === id).sort((a, b) => String(a.creadoEn).localeCompare(String(b.creadoEn)));
  const conEq = (l) => l.map((e) => ({ ...e, medios: med('equipo', e.id), notasL: nt('equipo', e.id) }));
  const conSis = (l) => l.map((s) => ({ ...s, medios: med('sistema', s.id), notasL: nt('sistema', s.id), equipos: conEq(s.equipos) }));
  const A = arbol.areas.filter((a) => !areaId || a.id === areaId)
    .map((a) => ({ ...a, medios: med('area', a.id), notasL: nt('area', a.id), sistemas: conSis(a.sistemas), equipos: conEq(a.equipos) }));
  const d = { sitio, areaId, medios: areaId ? [] : med('sitio', sitioId), notasL: areaId ? [] : nt('sitio', sitioId), areas: A,
    sistemas: areaId ? [] : conSis(arbol.sistemas), equipos: areaId ? [] : conEq(arbol.equipos) };
  // Lista plana de equipos con su ubicación (para la tabla resumen)
  d.lista = [];
  const fechas = [sitio.creadoEn, sitio.actualizadoEn];
  d.todos = [...d.medios];
  const verEq = (e, area, sis) => { d.lista.push({ e, area, sis }); d.todos.push(...e.medios); fechas.push(e.creadoEn, e.actualizadoEn); };
  const verSis = (s, area) => { d.todos.push(...s.medios); fechas.push(s.creadoEn); s.equipos.forEach((e) => verEq(e, area, s.nombre)); };
  A.forEach((a) => { d.todos.push(...a.medios); fechas.push(a.creadoEn, a.actualizadoEn); a.sistemas.forEach((s) => verSis(s, a.nombre)); a.equipos.forEach((e) => verEq(e, a.nombre, '')); });
  d.sistemas.forEach((s) => verSis(s, ''));
  d.equipos.forEach((e) => verEq(e, '', ''));
  const f = fechas.filter(Boolean).sort();
  d.desde = f[0]; d.hasta = f[f.length - 1];
  d.nSis = A.reduce((n, a) => n + a.sistemas.length, 0) + d.sistemas.length;
  d.nEq = d.lista.length;
  d.nFotos = d.todos.filter((x) => !esVideo(x)).length;
  const tomas = d.todos.map(fechaDeMedio).filter(Boolean).sort();
  d.fotosDesde = tomas[0]; d.fotosHasta = tomas[tomas.length - 1];
  d.nVideos = d.todos.filter(esVideo).length;
  return d;
}

async function fotoLocal(f) { const b = await DB.get('blobs', f.id); return b && b.data ? b.data : null; }

function cargarImg(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('img')); i.src = src; });
}
async function paraPdf(src, maxPx) {
  const img = await cargarImg(src);
  const k = Math.min(1, maxPx / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return { data: c.toDataURL('image/jpeg', 0.62), w: c.width, h: c.height };
}
async function logoData() {
  try {
    const b = await (await fetch('icon-192.png')).blob();
    return await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = () => res(null); fr.readAsDataURL(b); });
  } catch (e) { return null; }
}

/* ===================== Descarga previa de fotos (en paralelo) ===================== */
// Las fotos que no están en este equipo se traen de Drive de a 4 a la vez (mucho más rápido que una por una)
async function prepararFotos(lista, prog, cancel) {
  const faltan = [];
  for (const f of lista) if (!esVideo(f) && f.driveId && !(await fotoLocal(f))) faltan.push(f);
  if (!faltan.length || !navigator.onLine) return 0;
  let i = 0, hechas = 0, fallidas = 0;
  prog({ fase: 'Descargando fotos de Drive', n: 0, total: faltan.length });
  const trabajador = async () => {
    while (i < faltan.length) {
      if (cancel.v) throw new Error('Cancelado');
      const f = faltan[i++];
      if (!(await traerFoto(f))) fallidas++;
      prog({ fase: 'Descargando fotos de Drive', n: ++hechas, total: faltan.length });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, faltan.length) }, trabajador));
  return fallidas;
}

/* ===================== PDF ===================== */

async function generarPDF(d, opc, prog) {
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ unit: 'mm', format: 'a4', compress: true });
  const W = 210, H = 297, M = 14, CW = W - 2 * M, PIE = 12;
  const C = { azul: [15, 42, 68], acento: [245, 158, 11], suave: [91, 100, 114], texto: [17, 24, 39], zebra: [244, 246, 250], borde: [211, 217, 226], gris: [238, 241, 245] };
  const LH = (pt) => pt * 0.3528 * 1.2;
  let y = M;
  const set = (pt, estilo = 'normal', c = C.texto) => { doc.setFont('helvetica', estilo); doc.setFontSize(pt); doc.setTextColor(...c); };
  const nueva = () => { doc.addPage(); y = M + 6; };
  const ensure = (h) => { if (y + h > H - PIE - 4) nueva(); };
  const lineas = (t, w) => doc.splitTextToSize(tx(t), w);
  const hex = (h) => [1, 3, 5].map((i) => parseInt(String(h).slice(i, i + 2), 16));
  const s = d.sitio;

  function texto(t, pt = 9.5, estilo = 'normal', c = C.texto) {
    if (!String(t || '').trim()) return;
    set(pt, estilo, c);
    for (const l of lineas(t, CW)) { ensure(LH(pt)); doc.text(l, M, y, { baseline: 'top' }); y += LH(pt); }
    y += 1.5;
  }
  function kv(filas) {
    filas = filas.filter(([, v]) => String(v ?? '').trim() !== '');
    const lw = 60, vw = CW - lw, pt = 9;
    filas.forEach(([l, v], i) => {
      set(pt, 'bold'); const ll = lineas(l, lw - 4);
      set(pt, 'normal'); const vl = lineas(v, vw - 4);
      const h = Math.max(ll.length, vl.length) * LH(pt) + 2.4;
      ensure(h);
      if (i % 2 === 0) { doc.setFillColor(...C.zebra); doc.rect(M, y, CW, h, 'F'); }
      set(pt, 'bold', C.suave); doc.text(ll, M + 2, y + 1.2, { baseline: 'top', lineHeightFactor: 1.2 });
      set(pt, 'normal', C.texto); doc.text(vl, M + lw + 2, y + 1.2, { baseline: 'top', lineHeightFactor: 1.2 });
      y += h;
    });
    y += 2;
  }
  function notas(lista, titulo) {
    if (!lista || !lista.length) return;
    subgrupo(titulo);
    for (const n of lista) {
      ensure(LH(9) * 2 + 4);
      set(8, 'bold', C.azul); doc.text(tx(`[${n.categoria || 'General'}]`), M, y, { baseline: 'top' }); y += LH(8) + 0.5;
      texto(n.texto, 9);
      set(7.5, 'italic', C.suave); ensure(LH(7.5)); doc.text(tx(`${n.creadoPor || ''} · ${fechaHora(n.creadoEn)}`), M, y - 1, { baseline: 'top' }); y += LH(7.5) + 2;
    }
  }
  function subgrupo(t) {
    ensure(9);
    set(8, 'bold', C.suave); doc.text(tx(String(t).toUpperCase()), M, y + 1, { baseline: 'top' });
    doc.setDrawColor(...C.borde); doc.setLineWidth(0.3); doc.line(M, y + 5, M + CW, y + 5);
    y += 6.5;
  }
  function tabla(cols, filas) {
    const pt = 7.8;
    const cabeza = () => {
      ensure(8);
      doc.setFillColor(...C.azul); doc.rect(M, y, CW, 6.5, 'F');
      set(pt, 'bold', [255, 255, 255]);
      let x = M; cols.forEach((c) => { doc.text(tx(c.t), x + 1.5, y + 1.6, { baseline: 'top' }); x += c.w; });
      y += 6.5;
    };
    cabeza();
    filas.forEach((f, i) => {
      set(pt, 'normal');
      const ls = f.map((v, j) => lineas(v, cols[j].w - 3));
      const h = Math.max(...ls.map((l) => l.length)) * LH(pt) + 2.2;
      if (y + h > H - PIE - 4) { nueva(); cabeza(); set(pt, 'normal'); }
      if (i % 2 === 0) { doc.setFillColor(...C.zebra); doc.rect(M, y, CW, h, 'F'); }
      let x = M;
      ls.forEach((l, j) => { set(pt, j === 2 ? 'bold' : 'normal'); doc.text(l, x + 1.5, y + 1.1, { baseline: 'top', lineHeightFactor: 1.2 }); x += cols[j].w; });
      y += h;
    });
    y += 4;
  }

  let hechas = 0;
  async function galeria(lista) {
    const fotos = lista.filter((f) => !esVideo(f));
    const videos = lista.filter(esVideo);
    if (fotos.length && opc.fotos) {
      const cols = opc.cols, gap = 4;
      const cw = (CW - gap * (cols - 1)) / cols, ch = cw * 0.75, capH = LH(7.2) * 2 + 1.5;
      const maxPx = cols === 1 ? 1300 : cols === 2 ? 850 : 600;
      for (let i = 0; i < fotos.length; i += cols) {
        ensure(ch + capH + 2);
        for (let j = 0; j < cols && i + j < fotos.length; j++) {
          const f = fotos[i + j];
          const x = M + j * (cw + gap);
          if (opc.cancel && opc.cancel.v) throw new Error('Cancelado');
          prog({ fase: 'Armando el PDF', n: ++hechas, total: d.nFotos });
          doc.setFillColor(...C.gris); doc.rect(x, y, cw, ch, 'F');
          let src = await fotoLocal(f);
          if (!src && navigator.onLine) src = await traerFoto(f);
          let ok = false;
          if (src) {
            try {
              const im = await paraPdf(src, maxPx);
              const r = Math.min(cw / im.w, ch / im.h), w = im.w * r, h = im.h * r;
              doc.addImage(im.data, 'JPEG', x + (cw - w) / 2, y + (ch - h) / 2, w, h, undefined, 'FAST');
              ok = true;
            } catch (e) { /* imagen dañada */ }
          }
          if (!ok) { set(8, 'normal', C.suave); doc.text('Foto no disponible (sin señal)', x + cw / 2, y + ch / 2, { align: 'center', baseline: 'middle' }); }
          set(7.2, 'bold', C.texto);
          doc.text(lineas([f.etiqueta, f.nota].filter(Boolean).join(' · '), cw)[0] || '', x, y + ch + 1.2, { baseline: 'top' });
          set(7, 'normal', C.suave);
          doc.text(tx((f.tomadaEn ? 'Tomada: ' : 'Cargada: ') + fechaHora(fechaDeMedio(f))), x, y + ch + 1.2 + LH(7.2), { baseline: 'top' });
        }
        y += ch + capH + 2.5;
      }
    } else if (fotos.length) {
      texto(`${fotos.length} foto(s) registradas (se entregan en el archivo ZIP de fotos).`, 8.5, 'italic', C.suave);
    }
    for (const f of videos) {
      ensure(LH(9) + 1.5);
      const etq = `Video: ${f.etiqueta}${f.nota ? ' · ' + f.nota : ''} · ${f.tomadaEn ? 'grabado' : 'cargado'} ${fechaHora(fechaDeMedio(f))}${f.tamano ? ' (' + mb(f.tamano) + ')' : ''}`;
      if (f.url) {
        const t = tx(etq + '  -  Ver en Drive');
        set(9, 'normal', [29, 78, 216]); doc.text(t, M, y, { baseline: 'top' });
        doc.link(M, y, doc.getTextWidth(t), LH(9), { url: f.url });
      } else { set(9, 'normal', C.suave); doc.text(tx(etq + '  (pendiente de subir a Drive)'), M, y, { baseline: 'top' }); }
      y += LH(9) + 1.5;
    }
    if (lista.length) y += 2;
  }

  // ---------- Portada ----------
  prog('Armando portada…');
  doc.setFillColor(...C.azul); doc.rect(0, 0, W, 44, 'F');
  doc.setFillColor(...C.acento); doc.rect(0, 44, W, 1.6, 'F');
  const logo = await logoData();
  if (logo) { try { doc.addImage(logo, 'PNG', M, 10, 24, 24); } catch (e) { } }
  const xT = logo ? M + 30 : M;
  set(19, 'bold', [255, 255, 255]); doc.text('Informe de levantamiento en terreno', xT, 13, { baseline: 'top' });
  set(12, 'normal', [255, 255, 255]); doc.text(lineas(`${s.cliente} - ${s.nombre}`, W - xT - M).slice(0, 2), xT, 23, { baseline: 'top' });
  set(8.5, 'normal', [220, 228, 238]); doc.text(tx(`Generado el ${fechaLarga(new Date().toISOString())} por ${S.usuario.nombre}`), xT, 36, { baseline: 'top' });
  y = 54;
  // Foto de portada
  if (s.portadaId) {
    const fp = await DB.get('fotos', s.portadaId);
    let src = vivo(fp) ? await fotoLocal(fp) : null;
    if (vivo(fp) && !src && navigator.onLine) src = await traerFoto(fp);
    if (src) {
      try {
        const im = await paraPdf(src, 1600), hP = 78;
        const r = Math.min(CW / im.w, hP / im.h), w = im.w * r, h = im.h * r;
        doc.setFillColor(...C.gris); doc.rect(M, y, CW, hP, 'F');
        doc.addImage(im.data, 'JPEG', M + (CW - w) / 2, y + (hP - h) / 2, w, h, undefined, 'FAST');
        y += hP + 6;
      } catch (e) { /* sin portada */ }
    }
  }
  const ubic = ubicacionSitio(s, d.todos);
  const areaSel = d.areaId ? d.areas[0] : null;
  kv([
    ['Cliente / empresa', s.cliente], ['Sitio / faena / planta', s.nombre], ['Ubicación', s.ubicacion], ['Contacto en sitio', s.contacto],
    ['Coordenadas GPS', ubic ? `${ubic.lat.toFixed(5)}, ${ubic.lng.toFixed(5)} (${ubic.fuente === 'manual' ? 'fijadas en terreno' : 'según GPS de ' + ubic.n + ' foto(s)'})` : ''],
    ['Alcance del informe', areaSel ? `Solo área: ${areaSel.nombre}` : 'Levantamiento completo'],
    ['Responsable', `${nombreDe(s.dueno) || s.creadoPor || ''}${s.dueno ? ' (' + s.dueno + ')' : ''}`],
    ['Colaboradores', listaCorreos(s.colaboradores).map(nombreDe).join(', ')],
    ['Fotos y videos tomados', d.fotosDesde ? `${fechaHora(d.fotosDesde)} al ${fechaHora(d.fotosHasta)}` : ''],
    ['Fecha del levantamiento', d.desde ? (fechaLarga(d.desde) + (fechaLarga(d.hasta) !== fechaLarga(d.desde) ? ' al ' + fechaLarga(d.hasta) : '')) : ''],
  ]);
  if (ubic) {
    const t = 'Ver ubicación en Google Maps';
    set(9, 'bold', [29, 78, 216]); doc.text(tx(t), M, y, { baseline: 'top' });
    doc.link(M, y, doc.getTextWidth(tx(t)), LH(9), { url: linkMaps(ubic.lat, ubic.lng) });
    y += LH(9) + 3;
  }
  // Cifras
  const cifras = [['Áreas', d.areas.length], ['Sistemas', d.nSis], ['Equipos', d.nEq], ['Fotos', d.nFotos], ['Videos', d.nVideos]];
  const bw = (CW - 4 * 3) / 5;
  ensure(20);
  cifras.forEach(([t, n], i) => {
    const x = M + i * (bw + 3);
    doc.setFillColor(...C.zebra); doc.setDrawColor(...C.borde); doc.roundedRect(x, y, bw, 17, 2, 2, 'FD');
    set(15, 'bold', C.azul); doc.text(String(n), x + bw / 2, y + 3, { align: 'center', baseline: 'top' });
    set(8, 'normal', C.suave); doc.text(tx(t), x + bw / 2, y + 11, { align: 'center', baseline: 'top' });
  });
  y += 23;
  if (s.notas) { subgrupo('Notas del sitio'); texto(s.notas, 9); }
  notas(d.notasL, 'Notas de la visita');

  // Resumen de equipos
  const filasEq = [];
  const estados = {};
  d.lista.forEach(({ e, area, sis }) => {
    filasEq.push([area || '-', sis || '-', e.tag, infoTipo(e.tipo).nombre, [e.marca, e.modelo].filter(Boolean).join(' '), e.estado || '']);
    estados[e.estado || 'Sin estado'] = (estados[e.estado || 'Sin estado'] || 0) + 1;
  });
  if (filasEq.length) {
    subgrupo('Resumen de equipos');
    texto(Object.entries(estados).map(([k, v]) => `${k}: ${v}`).join('   ·   '), 8.5, 'normal', C.suave);
    tabla([{ t: 'Área', w: 30 }, { t: 'Sistema', w: 32 }, { t: 'Tag', w: 30 }, { t: 'Tipo', w: 28 }, { t: 'Marca / modelo', w: 36 }, { t: 'Estado', w: 26 }], filasEq);
  }

  // Registro general del sitio
  if (d.medios.length) {
    ensure(40);
    subgrupo('Registro general del sitio');
    await galeria(d.medios);
  }

  async function pintarEquipo(e) {
    ensure(55);
    const t = infoTipo(e.tipo);
    doc.setFillColor(...hex(t.color)); doc.roundedRect(M, y, 16, 8, 1.5, 1.5, 'F');
    set(8, 'bold', [255, 255, 255]); doc.text(tx(t.pref), M + 8, y + 4, { align: 'center', baseline: 'middle' });
    set(11.5, 'bold', C.texto); doc.text(tx(`${e.tag}  ·  ${t.nombre}`), M + 19, y + 1.5, { baseline: 'top' });
    if (e.estado) { set(8.5, 'bold', hex(COLOR_ESTADO[e.estado] || '#6b7280')); doc.text(tx(e.estado), M + CW, y + 2, { align: 'right', baseline: 'top' }); }
    y += 10.5;
    const av = avance(e.tipo, e.datos);
    kv([['Marca', e.marca], ['Modelo', e.modelo], ['N° de serie', e.serie],
      ['Datos obligatorios', av.total ? `${av.ok} de ${av.total} completos` : '']]);
    const de = e.datos || {};
    for (const g of agrupar(plantilla(e.tipo))) {
      const filas = g.campos.map((p) => [p.etiqueta, String(de[p.campo] ?? '').trim() ? `${de[p.campo]} ${p.unidad || ''}`.trim() : '']);
      if (!filas.some(([, v]) => v)) continue;
      subgrupo(g.nombre);
      kv(filas);
    }
    const otros = otrosDatos(e.tipo, de);
    if (otros.length && opc.otros) { subgrupo('Otros datos registrados'); kv(otros.map(([k, v]) => [etiquetaCampo(k), v])); }
    if (String(e.observaciones || '').trim()) { subgrupo('Observaciones'); texto(e.observaciones, 9); }
    notas(e.notasL, 'Notas del equipo');
    if (e.medios.length) { subgrupo(`Fotos y videos (${e.medios.length})`); await galeria(e.medios); }
    y += 3;
  }
  async function pintarSistema(si) {
    ensure(40);
    doc.setFillColor(...C.acento); doc.rect(M, y, 1.8, 8, 'F');
    set(12, 'bold', C.azul); doc.text(tx('Sistema: ' + si.nombre), M + 4.5, y + 1.4, { baseline: 'top' });
    y += 10;
    if (si.equipos.length) texto('Cadena: ' + si.equipos.map((e) => e.tag).join('  ->  '), 8, 'normal', C.suave);
    const dsi = si.datos || {};
    const filasSi = plantilla('_sistema').map((p) => [p.etiqueta, String(dsi[p.campo] ?? '').trim() ? `${dsi[p.campo]} ${p.unidad || ''}`.trim() : '']);
    if (filasSi.some(([, v]) => v)) kv(filasSi);
    notas(si.notasL, 'Notas del sistema');
    if (si.medios.length) { subgrupo('Fotos y videos del sistema'); await galeria(si.medios); }
    for (const e of si.equipos) await pintarEquipo(e);
  }
  function tituloSeccion(t) {
    nueva();
    doc.setFillColor(...C.azul); doc.rect(M, y, CW, 10, 'F');
    set(13, 'bold', [255, 255, 255]); doc.text(tx(t), M + 3, y + 2.6, { baseline: 'top' });
    y += 13;
  }

  // ---------- Áreas ----------
  for (const a of d.areas) {
    tituloSeccion('Área: ' + a.nombre);
    texto(a.notas, 9);
    notas(a.notasL, 'Notas del área');
    if (a.medios.length) { subgrupo('Fotos y videos del área'); await galeria(a.medios); }
    if (!a.sistemas.length && !a.equipos.length) texto('Sin sistemas ni equipos registrados en esta área.', 8.5, 'italic', C.suave);
    for (const si of a.sistemas) await pintarSistema(si);
    if (a.equipos.length) {
      ensure(30); subgrupo(a.sistemas.length ? 'Otros equipos del área' : 'Equipos del área');
      for (const e of a.equipos) await pintarEquipo(e);
    }
  }
  // ---------- Sistemas y equipos directos del sitio (sin área) ----------
  if (d.sistemas.length || d.equipos.length) {
    tituloSeccion('Sistemas y equipos del sitio (sin área)');
    for (const si of d.sistemas) await pintarSistema(si);
    if (d.equipos.length) { ensure(30); subgrupo('Equipos del sitio'); for (const e of d.equipos) await pintarEquipo(e); }
  }

  // ---------- Encabezado y pie ----------
  const n = doc.getNumberOfPages();
  for (let i = 1; i <= n; i++) {
    doc.setPage(i);
    doc.setDrawColor(...C.borde); doc.setLineWidth(0.3); doc.line(M, H - PIE, W - M, H - PIE);
    set(7.5, 'normal', C.suave);
    doc.text(tx(`${s.cliente} - ${s.nombre}`), M, H - PIE + 2.5, { baseline: 'top' });
    doc.text(`Página ${i} de ${n}`, W - M, H - PIE + 2.5, { baseline: 'top', align: 'right' });
    if (i > 1) { doc.text(tx('Informe de levantamiento en terreno - RG Energía'), M, 6.5, { baseline: 'top' }); }
  }
  prog('Guardando PDF…');
  return doc.output('blob');
}

/* ===================== ZIP de fotos en alta calidad ===================== */

async function generarZIP(d, opc, prog, pdf) {
  const zip = new JSZip();
  const raiz = limpiarN(`${d.sitio.cliente} - ${d.sitio.nombre}`);
  const cont = {};
  const faltan = [], videosFuera = [];
  let i = 0;
  const total = d.todos.length;
  async function agregar(carpeta, base, f) {
    const d = new Date(fechaDeMedio(f) || Date.now());
    const sello = isNaN(d) ? '' : `_${d.getFullYear()}-${n2(d.getMonth() + 1)}-${n2(d.getDate())}_${n2(d.getHours())}${n2(d.getMinutes())}`;
    const nombre = limpiarN(`${base}_${f.etiqueta || (esVideo(f) ? 'Video' : 'Foto')}${sello}`);
    const k = carpeta + '/' + nombre;
    cont[k] = (cont[k] || 0) + 1;
    const ruta = `${k}_${n2(cont[k])}${extDe(f)}`;
    if (opc.cancel && opc.cancel.v) throw new Error('Cancelado');
    prog({ fase: 'Agregando archivos al ZIP', n: ++i, total });
    if (esVideo(f)) {
      const b = await DB.get('blobs', f.id);
      let blob = b && b.blob;
      if (!blob && opc.videos && navigator.onLine && f.driveId) {
        try { blob = await traerVideo(f, (n, t) => prog(`Descargando video ${i}/${total}: ${Math.round((n / t) * 100)}%`)); } catch (e) { }
      }
      if (blob && opc.videos) zip.file(ruta, blob);
      else videosFuera.push(`${ruta}  ->  ${f.url || '(pendiente de subir a Drive)'}`);
      return;
    }
    let src = await fotoLocal(f);
    if (!src && navigator.onLine) src = await traerFoto(f);
    if (src) zip.file(ruta, src.replace(/^data:.*?;base64,/, ''), { base64: true });
    else faltan.push(ruta);
  }
  for (const f of d.medios) await agregar(`${raiz}/00 General sitio`, 'Sitio', f);
  const zEq = async (carpeta, l, desde = 1) => {
    for (const [ie, e] of l.entries()) {
      const ce = `${carpeta}/${n2(ie + desde)} ${limpiarN(e.tag)} ${limpiarN(infoTipo(e.tipo).nombre)}`;
      for (const f of e.medios) await agregar(ce, limpiarN(e.tag), f);
    }
  };
  const zSis = async (carpeta, l) => {
    for (const [is, si] of l.entries()) {
      const cs = `${carpeta}/${n2(is + 1)} ${limpiarN(si.nombre)}`;
      for (const f of si.medios) await agregar(`${cs}/00 General sistema`, limpiarN(si.nombre), f);
      await zEq(cs, si.equipos);
    }
  };
  for (const [ia, a] of d.areas.entries()) {
    const ca = `${raiz}/${n2(ia + 1)} ${limpiarN(a.nombre)}`;
    for (const f of a.medios) await agregar(`${ca}/00 General area`, limpiarN(a.nombre), f);
    await zSis(ca, a.sistemas);
    await zEq(ca, a.equipos, a.sistemas.length + 1);
  }
  await zSis(`${raiz}/99 Sin area`, d.sistemas);
  await zEq(`${raiz}/99 Sin area`, d.equipos, d.sistemas.length + 1);
  if (pdf) zip.file(`${raiz}/Informe ${raiz}.pdf`, pdf);
  if (videosFuera.length) zip.file(`${raiz}/Videos (enlaces Drive).txt`, 'Videos no incluidos en el ZIP (ver en Drive):\r\n\r\n' + videosFuera.join('\r\n'));
  if (faltan.length) zip.file(`${raiz}/FALTANTES.txt`, 'Fotos que no se pudieron descargar (sin señal o aún no subidas):\r\n\r\n' + faltan.join('\r\n'));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (m) => prog({ fase: 'Comprimiendo el ZIP', n: Math.round(m.percent), total: 100, sinCuenta: true }));
  return { blob, faltan: faltan.length };
}

/* ===================== Pantalla ===================== */

// Sube el informe a Drive por partes y devuelve un enlace (solo cuentas de la empresa)
async function subirArchivoDrive(blob, nombre, sitioId, prog) {
  let r = await api('archivoInicio', { nombre, mime: blob.type || 'application/octet-stream', total: blob.size, sitioId }, 90000);
  const clave = r.clave;
  let inicio = 0;
  for (;;) {
    prog(Math.round((inicio / blob.size) * 100));
    r = await api('archivoParte', { clave, inicio, base64: await aBase64(blob.slice(inicio, inicio + CHUNK)) }, 180000);
    if (r.completo) return r;
    inicio = r.recibido;
  }
}

function botonesArchivo(blob, nombre, titulo, sitioId) {
  const id = 'r' + Math.random().toString(36).slice(2, 8);
  const url = objURL(blob);
  setTimeout(() => {
    const caja = document.getElementById(id);
    if (!caja) return;
    const file = new File([blob], nombre, { type: blob.type });
    const bComp = $('[data-comp]', caja);
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      bComp.onclick = async () => {
        try { await navigator.share({ files: [file], title: nombre }); }
        catch (e) {
          if (e.name !== 'AbortError') toast(`Este equipo no pudo compartir el archivo (${mb(blob.size)}). Usa "Subir a Drive y copiar enlace".`, 7000);
        }
      };
    } else bComp.remove();
    const bDrive = $('[data-drive]', caja);
    bDrive.onclick = async () => {
      if (!navigator.onLine) return toast('Necesitas señal para subir a Drive');
      bDrive.disabled = true;
      try {
        const r = await subirArchivoDrive(blob, nombre, sitioId, (pc) => { bDrive.textContent = `Subiendo a Drive ${pc}%…`; });
        bDrive.remove();
        const enl = $('.enlace', caja);
        enl.hidden = false;
        $('input', enl).value = r.url;
        $('[data-abrir]', enl).href = r.url;
        $('[data-copiar]', enl).onclick = async () => {
          try { await navigator.clipboard.writeText(r.url); }
          catch (e) { $('input', enl).select(); document.execCommand('copy'); }
          toast('Enlace copiado ✓');
        };
        const bShare = $('[data-compenl]', enl);
        if (navigator.share) bShare.onclick = () => navigator.share({ title: nombre, url: r.url }).catch(() => {}); else bShare.remove();
      } catch (e) { bDrive.disabled = false; bDrive.textContent = '☁ Reintentar subir a Drive'; toast('No se pudo subir: ' + e.message, 5000); }
    };
  });
  return `<div class="panel resultado" id="${id}"><div class="t1">${esc(titulo)}</div><div class="t2">${esc(nombre)} · ${mb(blob.size)}</div>
    <div class="acciones"><a class="btn primario" href="${url}" download="${esc(nombre)}">⬇ Descargar</a><button class="btn" data-comp>Compartir…</button></div>
    <button class="btn ancho" data-drive>☁ Subir a Drive y copiar enlace</button>
    <div class="enlace" hidden>
      <div class="ctrl"><input readonly onclick="this.select()"></div>
      <p class="nota">Solo cuentas @${esc(CONFIG.DOMINIO)} pueden abrir este enlace.</p>
      <div class="acciones"><button class="btn primario" data-copiar>📋 Copiar enlace</button><button class="btn" data-compenl>Compartir enlace…</button><a class="btn" data-abrir target="_blank" rel="noopener">Abrir</a></div>
    </div></div>`;
}

async function vistaReporte(sitioId) {
  const sitio = await DB.get('sitios', sitioId);
  if (!vivo(sitio)) { location.hash = '#/'; return; }
  cabecera('Informe y fotos', sitio.nombre, `#/sitio/${sitioId}`);
  const areas = (await hijos('areas', 'sitioId', sitioId)).sort((a, b) => a.nombre.localeCompare(b.nombre));
  $('#app').innerHTML = `
    <div id="progreso" class="progreso" hidden></div>
    <div id="resultados"></div>
    <div class="panel">
      <h3 class="sub">Informe PDF del levantamiento</h3>
      <p class="nota" id="infoFotos"></p>
      <p class="nota">Resumen ordenado con datos, observaciones y fotos de cada área, sistema y equipo, listo para enviar.</p>
      <label class="campo"><span class="lbl">Alcance</span><div class="ctrl"><select id="rArea"><option value="">Todo el levantamiento</option>${areas.map((a) => `<option value="${a.id}">Solo área: ${esc(a.nombre)}</option>`).join('')}</select></div></label>
      <label class="check"><input type="checkbox" id="rFotos" checked> Incluir fotos en el PDF</label>
      <label class="campo"><span class="lbl">Tamaño de las fotos</span><div class="ctrl"><select id="rCols">
        <option value="3">Chicas (3 por fila, PDF más liviano)</option><option value="2" selected>Medianas (2 por fila)</option><option value="1">Grandes (1 por fila)</option></select></div></label>
      <label class="check"><input type="checkbox" id="rOtros"> Incluir "otros datos guardados" de los equipos</label>
      <button class="btn primario ancho" id="btnPdf">📄 Generar PDF</button>
    </div>
    <div class="panel">
      <h3 class="sub">Fotos en alta calidad (ZIP)</h3>
      <p class="nota">Descarga todas las fotos ordenadas en carpetas: Área › Sistema › Equipo, con nombres por tag y etiqueta.</p>
      <label class="check"><input type="checkbox" id="zPdf" checked> Incluir el informe PDF dentro del ZIP</label>
      <label class="check"><input type="checkbox" id="zVid"> Incluir videos (puede pesar mucho; si no, van como enlaces a Drive)</label>
      <button class="btn primario ancho" id="btnZip">🗂 Descargar ZIP de fotos</button>
    </div>
    `;
  // Panel de avance: fase, barra, cantidad y tiempo estimado restante
  const cancel = { v: false };
  let fase = '', t0 = 0;
  const tiempo = (seg) => (seg < 45 ? 'menos de 1 minuto' : seg < 90 ? 'cerca de 1 minuto' : `unos ${Math.round(seg / 60)} minutos`);
  const prog = (x) => {
    const p = $('#progreso');
    if (!p) return;
    p.hidden = false;
    if (typeof x === 'string') { p.innerHTML = `<b>${esc(x)}</b>`; return; }
    if (x.fase !== fase) { fase = x.fase; t0 = Date.now(); }
    const pct = x.total ? Math.min(100, Math.round((x.n / x.total) * 100)) : 0;
    const seg = (Date.now() - t0) / 1000;
    const resto = x.n >= 3 && seg > 1.5 ? (seg / x.n) * (x.total - x.n) : null;
    p.innerHTML = `<div class="prog-fila"><b>${esc(x.fase)}…</b><span>${pct}%</span></div>
      <div class="prog"><i style="width:${pct}%"></i></div>
      <div class="prog-fila"><small>${x.sinCuenta ? '' : `${x.n} de ${x.total}`}${resto !== null && x.n < x.total ? ` · faltan ${tiempo(resto)}` : ''}</small>
        <button class="btn chico" id="btnCancelar">Cancelar</button></div>
      <small class="nota-mini">No cierres esta pantalla mientras se genera.</small>`;
    $('#btnCancelar').onclick = () => { cancel.v = true; p.innerHTML = '<b>Cancelando…</b>'; };
  };
  // Aviso previo: cuántas fotos hay que descargar y cuánto podría demorar
  (async () => {
    const d = await datosInforme(sitioId, '');
    let faltan = 0;
    for (const f of d.todos) if (!esVideo(f) && f.driveId && !(await fotoLocal(f))) faltan++;
    const el = $('#infoFotos');
    if (el) el.innerHTML = `${d.nFotos} foto(s) en total.` + (faltan ? ` <b>${faltan} están en Drive y se descargarán primero</b> (aprox. ${tiempo(faltan * 0.8)} con buena señal).` : ' Todas están en este equipo, el PDF sale rápido.');
  })();
  const opc = () => ({ fotos: $('#rFotos').checked, cols: Number($('#rCols').value), otros: $('#rOtros').checked, videos: $('#zVid').checked, cancel });
  const nombreBase = () => limpiarN(`Levantamiento ${sitio.cliente} ${sitio.nombre} ${new Date().toISOString().slice(0, 10)}`);
  const ocupado = (si) => {
    ['#btnPdf', '#btnZip'].forEach((b) => { $(b).disabled = si; });
    if (si) { cancel.v = false; fase = ''; $('#progreso').hidden = false; window.scrollTo({ top: 0, behavior: 'smooth' }); }
  };
  const terminar = (e) => {
    console.error(e);
    prog(e.message === 'Cancelado' ? 'Cancelado. Las fotos que alcanzaron a descargarse quedan guardadas, la próxima vez será más rápido.' : 'Error: ' + e.message);
  };
  const avisoFaltantes = async (d) => {
    if (navigator.onLine) return true;
    let sin = 0;
    for (const f of d.todos) if (!esVideo(f) && !(await fotoLocal(f))) sin++;
    return !sin || confirm(`Estás sin señal y ${sin} foto(s) no están en este teléfono; saldrán como "no disponible". ¿Generar igual?`);
  };

  $('#btnPdf').onclick = async () => {
    ocupado(true);
    try {
      const d = await datosInforme(sitioId, $('#rArea').value);
      if (!(await avisoFaltantes(d))) return;
      if ($('#rFotos').checked) await prepararFotos(d.todos, prog, cancel);
      const pdf = await generarPDF(d, opc(), prog);
      $('#resultados').insertAdjacentHTML('afterbegin', botonesArchivo(pdf, nombreBase() + '.pdf', 'Informe PDF listo', sitioId));
      prog('✅ Listo. Descárgalo abajo.');
    } catch (e) { terminar(e); }
    finally { ocupado(false); }
  };
  $('#btnZip').onclick = async () => {
    ocupado(true);
    try {
      const d = await datosInforme(sitioId, $('#rArea').value);
      if (!(await avisoFaltantes(d))) return;
      await prepararFotos(d.todos, prog, cancel);
      const pdf = $('#zPdf').checked ? await generarPDF(d, opc(), prog) : null;
      const r = await generarZIP(d, opc(), prog, pdf);
      $('#resultados').insertAdjacentHTML('afterbegin', botonesArchivo(r.blob, nombreBase() + '.zip', 'ZIP de fotos listo' + (r.faltan ? ` (${r.faltan} faltantes, ver FALTANTES.txt)` : ''), sitioId));
      prog('✅ Listo. Descárgalo abajo.');
    } catch (e) { terminar(e); }
    finally { ocupado(false); }
  };
}
