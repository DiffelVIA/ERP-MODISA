// Módulo de Dirección: permisos especiales, incidencias, tiempos de respuesta (KPIs) y export.
// Regla: solo el Director Operativo registra, corrige o elimina. Cada empleado consulta lo suyo
// y puede justificar sus incidencias propuestas. El rol SIEMPRE sale del token.
const express = require('express');
const router = express.Router();
const ExcelJS = require('exceljs');
const pool = require('../config/db');
const { verificarToken } = require('../middlewares/authMiddleware');
const { esFechaValida, diasHabiles, aTexto } = require('../services/vacacionesLey');
const { registrarEvento } = require('../services/eventos');

router.use(verificarToken);

const ROLES_DIRECCION = ['director operativo'];
const TIPOS_PERMISO = ['incapacidad', 'maternidad', 'paternidad', 'home_office', 'otro'];
const TIPOS_INCIDENCIA = {
  pago_extemporaneo: 'Solicitud de pago extemporánea',
  minuta_atrasada: 'Minuta atrasada',
  entrega_tardia: 'Entrega semanal tardía',
  entrega_no_realizada: 'Entrega semanal no realizada',
  gantt_no_entregado: 'Gantt o plan de delegación no entregado',
  firma_tardia: 'Contrato firmado entregado tarde',
  cumplimiento_falso: 'Cumplimiento declarado sin cumplir',
  ausencia_injustificada: 'Ausencia injustificada',
  otra: 'Otra',
};
const DIAS_ALERTA_DIRECTOR = 15;

// La base guarda las horas en UTC (Aiven). Para mostrar y para contar días hábiles
// se convierte siempre a hora de México; si no, lo de después de las 6 pm caería al día siguiente.
const ZONA_MX = 'America/Mexico_City';
const fechaMx = (d) => (d ? new Date(d).toLocaleDateString('en-CA', { timeZone: ZONA_MX }) : null);
const horaMx = (d) => (d
  ? `${fechaMx(d)} ${new Date(d).toLocaleTimeString('en-GB', { timeZone: ZONA_MX, hour: '2-digit', minute: '2-digit' })}`
  : null);

const normalizar = (t) => String(t || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const esDirector = (req) => ROLES_DIRECCION.includes(normalizar(req.usuario.rol));
const idSesion = (req) => Number(req.usuario.id_employee);
const esIdValido = (v) => /^\d+$/.test(String(v)) && Number(v) > 0;
const texto = (v, max) => (v === undefined || v === null ? null : String(v).trim().slice(0, max) || null);

function soloDirector(req, res, next) {
  if (!esDirector(req)) {
    return res.status(403).json({ error: '⛔ Solo la Dirección Operativa puede realizar esta acción.' });
  }
  next();
}

// Días hábiles transcurridos entre dos momentos, contados en hora de México (mismo día = 0)
function diasHabilesEntre(desde, hasta) {
  const a = fechaMx(desde);
  const b = fechaMx(hasta);
  if (!a || !b || b <= a) return 0;
  const siguiente = new Date(`${a}T12:00:00`);
  siguiente.setDate(siguiente.getDate() + 1);
  return diasHabiles(aTexto(siguiente), b);
}

function resumir(valores) {
  if (valores.length === 0) return { cantidad: 0, promedio: null, mediana: null, maximo: null };
  const ordenados = [...valores].sort((x, y) => x - y);
  const mitad = Math.floor(ordenados.length / 2);
  const mediana = ordenados.length % 2 ? ordenados[mitad] : (ordenados[mitad - 1] + ordenados[mitad]) / 2;
  const promedio = ordenados.reduce((s, v) => s + v, 0) / ordenados.length;
  return {
    cantidad: ordenados.length,
    promedio: Math.round(promedio * 10) / 10,
    mediana,
    maximo: ordenados[ordenados.length - 1],
  };
}

// ---------------------------------------------------------------- Sesión y catálogos
router.get('/yo', (req, res) => {
  res.json({
    id_employee: idSesion(req),
    es_director: esDirector(req),
    tipos_permiso: TIPOS_PERMISO,
    tipos_incidencia: TIPOS_INCIDENCIA,
  });
});

router.get('/empleados', soloDirector, async (req, res) => {
  try {
    const [rows] = await pool.query(`
      SELECT id_employee, TRIM(CONCAT(name, ' ', last_name)) AS nombre, job_title AS puesto
      FROM employees ORDER BY name, last_name`);
    res.json(rows);
  } catch (error) {
    console.error('❌ direccion/empleados:', error);
    res.status(500).json({ error: 'Error al consultar empleados.' });
  }
});

// ---------------------------------------------------------------- Permisos especiales
router.get('/permisos', async (req, res) => {
  try {
    const params = [];
    let filtro = '';
    if (!esDirector(req)) {
      filtro = 'WHERE p.id_employee = ?';
      params.push(idSesion(req));
    }
    const [rows] = await pool.query(`
      SELECT p.id_permiso, p.id_employee, TRIM(CONCAT(e.name, ' ', e.last_name)) AS empleado,
             p.tipo, DATE_FORMAT(p.fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
             DATE_FORMAT(p.fecha_fin, '%Y-%m-%d') AS fecha_fin, p.dias_habiles, p.folio, p.comentarios,
             p.created_at AS registrado_en
      FROM permisos_especiales p
      INNER JOIN employees e ON e.id_employee = p.id_employee
      ${filtro}
      ORDER BY p.fecha_inicio DESC`, params);
    res.json(rows.map((r) => ({ ...r, registrado_en: horaMx(r.registrado_en) })));
  } catch (error) {
    console.error('❌ direccion/permisos GET:', error);
    res.status(500).json({ error: 'Error al consultar permisos especiales.' });
  }
});

function validarPermiso(body) {
  const { id_employee, tipo, fecha_inicio, fecha_fin } = body || {};
  if (!esIdValido(id_employee)) return 'Selecciona un empleado.';
  if (!TIPOS_PERMISO.includes(tipo)) return 'Tipo de permiso no válido.';
  if (!esFechaValida(fecha_inicio) || !esFechaValida(fecha_fin)) return 'Fechas inválidas (AAAA-MM-DD).';
  if (fecha_fin < fecha_inicio) return 'La fecha de fin no puede ser anterior a la de inicio.';
  return null;
}

router.post('/permisos', soloDirector, async (req, res) => {
  const error = validarPermiso(req.body);
  if (error) return res.status(400).json({ error });
  const { id_employee, tipo, fecha_inicio, fecha_fin, folio, comentarios } = req.body;
  try {
    const [r] = await pool.query(`
      INSERT INTO permisos_especiales
        (id_employee, tipo, fecha_inicio, fecha_fin, dias_habiles, folio, comentarios, registrado_por)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id_employee, tipo, fecha_inicio, fecha_fin, diasHabiles(fecha_inicio, fecha_fin),
        texto(folio, 60), texto(comentarios, 500), idSesion(req)]);
    await registrarEvento({ modulo: 'permisos', idRegistro: r.insertId, evento: 'registrado', idEmployee: idSesion(req), detalle: tipo });
    res.status(201).json({ ok: true, id_permiso: r.insertId });
  } catch (err) {
    console.error('❌ direccion/permisos POST:', err);
    res.status(500).json({ error: 'Error al registrar el permiso.' });
  }
});

router.put('/permisos/:id', soloDirector, async (req, res) => {
  if (!esIdValido(req.params.id)) return res.status(400).json({ error: 'Id inválido.' });
  const error = validarPermiso(req.body);
  if (error) return res.status(400).json({ error });
  const { id_employee, tipo, fecha_inicio, fecha_fin, folio, comentarios } = req.body;
  try {
    const [r] = await pool.query(`
      UPDATE permisos_especiales
      SET id_employee = ?, tipo = ?, fecha_inicio = ?, fecha_fin = ?, dias_habiles = ?, folio = ?, comentarios = ?
      WHERE id_permiso = ?`,
      [id_employee, tipo, fecha_inicio, fecha_fin, diasHabiles(fecha_inicio, fecha_fin),
        texto(folio, 60), texto(comentarios, 500), req.params.id]);
    if (r.affectedRows === 0) return res.status(404).json({ error: 'Permiso no encontrado.' });
    await registrarEvento({ modulo: 'permisos', idRegistro: Number(req.params.id), evento: 'corregido', idEmployee: idSesion(req) });
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ direccion/permisos PUT:', err);
    res.status(500).json({ error: 'Error al corregir el permiso.' });
  }
});

router.delete('/permisos/:id', soloDirector, async (req, res) => {
  if (!esIdValido(req.params.id)) return res.status(400).json({ error: 'Id inválido.' });
  try {
    const [r] = await pool.query('DELETE FROM permisos_especiales WHERE id_permiso = ?', [req.params.id]);
    if (r.affectedRows === 0) return res.status(404).json({ error: 'Permiso no encontrado.' });
    await registrarEvento({ modulo: 'permisos', idRegistro: Number(req.params.id), evento: 'eliminado', idEmployee: idSesion(req) });
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ direccion/permisos DELETE:', err);
    res.status(500).json({ error: 'Error al eliminar el permiso.' });
  }
});

// ---------------------------------------------------------------- Incidencias
router.get('/incidencias', async (req, res) => {
  try {
    const params = [];
    const filtros = [];
    if (!esDirector(req)) {
      filtros.push('i.id_employee = ?');
      params.push(idSesion(req));
    }
    if (['propuesta', 'confirmada', 'descartada'].includes(req.query.estado)) {
      filtros.push('i.estado = ?');
      params.push(req.query.estado);
    }
    const [rows] = await pool.query(`
      SELECT i.id_incidencia, i.id_employee, TRIM(CONCAT(e.name, ' ', e.last_name)) AS empleado,
             i.tipo, i.origen, i.estado, DATE_FORMAT(i.fecha, '%Y-%m-%d') AS fecha, i.descripcion,
             i.justificacion, i.justificada_en,
             i.comentario_director, i.resuelta_en
      FROM incidencias i
      INNER JOIN employees e ON e.id_employee = i.id_employee
      ${filtros.length ? 'WHERE ' + filtros.join(' AND ') : ''}
      ORDER BY FIELD(i.estado, 'propuesta', 'confirmada', 'descartada'), i.fecha DESC`, params);
    res.json(rows.map((r) => ({
      ...r,
      tipo_texto: TIPOS_INCIDENCIA[r.tipo] || r.tipo,
      justificada_en: horaMx(r.justificada_en),
      resuelta_en: horaMx(r.resuelta_en),
    })));
  } catch (error) {
    console.error('❌ direccion/incidencias GET:', error);
    res.status(500).json({ error: 'Error al consultar incidencias.' });
  }
});

// Manual: la registra el director y queda confirmada de una vez
router.post('/incidencias', soloDirector, async (req, res) => {
  const { id_employee, tipo, fecha, descripcion } = req.body || {};
  if (!esIdValido(id_employee)) return res.status(400).json({ error: 'Selecciona un empleado.' });
  if (!TIPOS_INCIDENCIA[tipo]) return res.status(400).json({ error: 'Tipo de incidencia no válido.' });
  if (!esFechaValida(fecha)) return res.status(400).json({ error: 'Fecha inválida (AAAA-MM-DD).' });
  if (!texto(descripcion, 500)) return res.status(400).json({ error: 'La descripción es obligatoria.' });
  try {
    const [r] = await pool.query(`
      INSERT INTO incidencias (id_employee, tipo, origen, estado, fecha, descripcion, resuelta_por, resuelta_en)
      VALUES (?, ?, 'manual', 'confirmada', ?, ?, ?, NOW())`,
      [id_employee, tipo, fecha, texto(descripcion, 500), idSesion(req)]);
    await registrarEvento({ modulo: 'incidencias', idRegistro: r.insertId, evento: 'registrada_manual', idEmployee: idSesion(req) });
    res.status(201).json({ ok: true, id_incidencia: r.insertId });
  } catch (err) {
    console.error('❌ direccion/incidencias POST:', err);
    res.status(500).json({ error: 'Error al registrar la incidencia.' });
  }
});

// El director confirma o descarta una incidencia propuesta (o corrige una resuelta)
router.patch('/incidencias/:id/resolver', soloDirector, async (req, res) => {
  const { estado, comentario } = req.body || {};
  if (!esIdValido(req.params.id)) return res.status(400).json({ error: 'Id inválido.' });
  if (!['confirmada', 'descartada'].includes(estado)) return res.status(400).json({ error: 'Estado no válido.' });
  try {
    const [r] = await pool.query(`
      UPDATE incidencias SET estado = ?, comentario_director = ?, resuelta_por = ?, resuelta_en = NOW()
      WHERE id_incidencia = ?`, [estado, texto(comentario, 500), idSesion(req), req.params.id]);
    if (r.affectedRows === 0) return res.status(404).json({ error: 'Incidencia no encontrada.' });
    await registrarEvento({ modulo: 'incidencias', idRegistro: Number(req.params.id), evento: estado, idEmployee: idSesion(req) });
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ direccion/incidencias resolver:', err);
    res.status(500).json({ error: 'Error al resolver la incidencia.' });
  }
});

// El empleado justifica SU incidencia mientras está propuesta
router.patch('/incidencias/:id/justificar', async (req, res) => {
  if (!esIdValido(req.params.id)) return res.status(400).json({ error: 'Id inválido.' });
  const justificacion = texto(req.body && req.body.justificacion, 1000);
  if (!justificacion) return res.status(400).json({ error: 'Escribe tu justificación.' });
  try {
    const [r] = await pool.query(`
      UPDATE incidencias SET justificacion = ?, justificada_en = NOW()
      WHERE id_incidencia = ? AND id_employee = ? AND estado = 'propuesta'`,
      [justificacion, req.params.id, idSesion(req)]);
    if (r.affectedRows === 0) {
      return res.status(404).json({ error: 'Solo puedes justificar tus incidencias que siguen en revisión.' });
    }
    await registrarEvento({ modulo: 'incidencias', idRegistro: Number(req.params.id), evento: 'justificada', idEmployee: idSesion(req) });
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ direccion/incidencias justificar:', err);
    res.status(500).json({ error: 'Error al guardar la justificación.' });
  }
});

router.delete('/incidencias/:id', soloDirector, async (req, res) => {
  if (!esIdValido(req.params.id)) return res.status(400).json({ error: 'Id inválido.' });
  try {
    const [r] = await pool.query('DELETE FROM incidencias WHERE id_incidencia = ?', [req.params.id]);
    if (r.affectedRows === 0) return res.status(404).json({ error: 'Incidencia no encontrada.' });
    await registrarEvento({ modulo: 'incidencias', idRegistro: Number(req.params.id), evento: 'eliminada', idEmployee: idSesion(req) });
    res.json({ ok: true });
  } catch (err) {
    console.error('❌ direccion/incidencias DELETE:', err);
    res.status(500).json({ error: 'Error al eliminar la incidencia.' });
  }
});

// ---------------------------------------------------------------- KPIs: tiempos de respuesta en vacaciones
async function calcularTiemposVacaciones() {
  const [solicitudes] = await pool.query(`
    SELECT v.id_vacacion, TRIM(CONCAT(e.name, ' ', e.last_name)) AS empleado,
           DATE_FORMAT(v.fecha_inicio, '%Y-%m-%d') AS fecha_inicio, v.dias_tomados,
           v.estado, v.estado_jefe, v.estado_director,
           TRIM(CONCAT(j.name, ' ', j.last_name)) AS jefe
    FROM vacaciones v
    INNER JOIN employees e ON e.id_employee = v.id_employee
    LEFT JOIN employees j ON j.id_employee = e.id_manager
    WHERE EXISTS (SELECT 1 FROM eventos ev WHERE ev.modulo = 'vacaciones' AND ev.id_registro = v.id_vacacion AND ev.evento = 'solicitada')
    ORDER BY v.id_vacacion DESC`);
  const [eventos] = await pool.query(`
    SELECT ev.id_registro, ev.evento, ev.creado_en, TRIM(CONCAT(e.name, ' ', e.last_name)) AS quien
    FROM eventos ev LEFT JOIN employees e ON e.id_employee = ev.id_employee
    WHERE ev.modulo = 'vacaciones' ORDER BY ev.creado_en`);

  const porSolicitud = {};
  for (const ev of eventos) {
    const s = (porSolicitud[ev.id_registro] ||= {});
    if (ev.evento === 'solicitada') s.solicitada = ev.creado_en;
    if (/_jefe$/.test(ev.evento)) { s.jefe = ev.creado_en; s.quienJefe = ev.quien; }
    if (/_director$/.test(ev.evento)) { s.director = ev.creado_en; s.quienDirector = ev.quien; }
  }

  const hoy = new Date();
  return solicitudes.map((s) => {
    const t = porSolicitud[s.id_vacacion] || {};
    // El reloj del director corre desde que el jefe autorizó
    const inicioDirector = t.jefe && s.estado_jefe === 'autorizada' ? t.jefe : null;
    return {
      ...s,
      solicitada_en: horaMx(t.solicitada),
      jefe_en: horaMx(t.jefe),
      director_en: horaMx(t.director),
      quien_jefe: t.quienJefe || s.jefe,
      quien_director: t.quienDirector || null,
      dias_jefe: t.jefe ? diasHabilesEntre(t.solicitada, t.jefe) : null,
      dias_director: t.director && inicioDirector ? diasHabilesEntre(inicioDirector, t.director) : null,
      esperando_jefe: !t.jefe && s.estado === 'pendiente' ? diasHabilesEntre(t.solicitada, hoy) : null,
      esperando_director: !t.director && inicioDirector && s.estado === 'pendiente' ? diasHabilesEntre(inicioDirector, hoy) : null,
    };
  });
}

router.get('/kpis/tiempos', soloDirector, async (req, res) => {
  try {
    const detalle = await calcularTiemposVacaciones();
    const porJefe = {};
    for (const d of detalle) {
      if (d.dias_jefe !== null) (porJefe[d.quien_jefe || 'Sin jefe'] ||= []).push(d.dias_jefe);
    }
    const director = detalle.filter((d) => d.dias_director !== null).map((d) => d.dias_director);
    res.json({
      alerta_dias: DIAS_ALERTA_DIRECTOR,
      director: resumir(director),
      jefes: Object.entries(porJefe).map(([nombre, v]) => ({ nombre, ...resumir(v) })),
      pendientes_director: detalle.filter((d) => d.esperando_director !== null),
      pendientes_jefe: detalle.filter((d) => d.esperando_jefe !== null),
      detalle,
    });
  } catch (err) {
    console.error('❌ direccion/kpis/tiempos:', err);
    res.status(500).json({ error: 'Error al calcular tiempos de respuesta.' });
  }
});

// ---------------------------------------------------------------- Export a Excel (para KPIs / Power BI)
router.get('/exportar', soloDirector, async (req, res) => {
  try {
    const [incidencias] = await pool.query(`
      SELECT TRIM(CONCAT(e.name, ' ', e.last_name)) AS empleado, e.job_title AS puesto, i.tipo, i.origen, i.estado,
             DATE_FORMAT(i.fecha, '%Y-%m-%d') AS fecha, i.descripcion, i.justificacion, i.comentario_director
      FROM incidencias i INNER JOIN employees e ON e.id_employee = i.id_employee ORDER BY i.fecha`);
    const [permisos] = await pool.query(`
      SELECT TRIM(CONCAT(e.name, ' ', e.last_name)) AS empleado, e.job_title AS puesto, p.tipo,
             DATE_FORMAT(p.fecha_inicio, '%Y-%m-%d') AS fecha_inicio, DATE_FORMAT(p.fecha_fin, '%Y-%m-%d') AS fecha_fin,
             p.dias_habiles, p.folio, p.comentarios
      FROM permisos_especiales p INNER JOIN employees e ON e.id_employee = p.id_employee ORDER BY p.fecha_inicio`);
    const tiempos = await calcularTiemposVacaciones();

    const libro = new ExcelJS.Workbook();
    const hoja = (nombre, columnas, filas) => {
      const h = libro.addWorksheet(nombre);
      h.columns = columnas.map(([header, key, width]) => ({ header, key, width }));
      h.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      h.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      filas.forEach((f) => h.addRow(f));
      h.autoFilter = { from: 'A1', to: { row: 1, column: columnas.length } };
    };
    hoja('Incidencias', [['Empleado', 'empleado', 28], ['Puesto', 'puesto', 22], ['Tipo', 'tipo', 22], ['Origen', 'origen', 12],
      ['Estado', 'estado', 12], ['Fecha', 'fecha', 12], ['Descripción', 'descripcion', 50], ['Justificación', 'justificacion', 40],
      ['Comentario Dirección', 'comentario_director', 40]], incidencias);
    hoja('Permisos especiales', [['Empleado', 'empleado', 28], ['Puesto', 'puesto', 22], ['Tipo', 'tipo', 14],
      ['Inicio', 'fecha_inicio', 12], ['Fin', 'fecha_fin', 12], ['Días hábiles', 'dias_habiles', 12], ['Folio', 'folio', 16],
      ['Comentarios', 'comentarios', 40]], permisos);
    hoja('Tiempos vacaciones', [['Solicitud', 'id_vacacion', 10], ['Empleado', 'empleado', 28], ['Solicitada', 'solicitada_en', 17],
      ['Jefe', 'quien_jefe', 24], ['Respuesta jefe', 'jefe_en', 17], ['Días hábiles jefe', 'dias_jefe', 16],
      ['Director', 'quien_director', 24], ['Respuesta director', 'director_en', 17], ['Días hábiles director', 'dias_director', 19],
      ['Estado', 'estado', 12]], tiempos);

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="KPIs_Direccion_${fechaMx(new Date())}.xlsx"`);
    await libro.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error('❌ direccion/exportar:', err);
    res.status(500).json({ error: 'Error al generar el Excel.' });
  }
});

module.exports = router;
