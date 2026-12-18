const express = require('express');
const router = express.Router();
const pool = require('../config/db');
const nodemailer = require('nodemailer');
const MailComposer = require('nodemailer/lib/mail-composer');
const fs = require('fs');
const path = require('path');

const { gmail } = require('../config/google');
const { verificarToken, verificarRol } = require('../middlewares/authMiddleware');

const multer = require('multer');
const { subirArchivoADrive } = require('../services/drive');
const {
  aniosCumplidos, diasPorLey, resumenPeriodo,
  esFechaValida, diasHabiles, sumarDias, decidirPeriodo, aTexto, restarDiasHabiles
} = require('../services/vacacionesLey');
const { registrarEvento } = require('../services/eventos');

// Reglamento de vacaciones: anticipación mínima en días naturales.
// La regla solo aplica desde su fecha de vigencia (cuando ya se comunicó a todo el personal).
const DIAS_ANTICIPACION = 15;
// Solicitud extemporánea (menos de 15 días): se permite con motivo y la marca va al inicio de `observaciones`
const PREFIJO_EXTEMPORANEA = 'EXTEMPORÁNEA';
const MIN_MOTIVO_EXTEMPORANEA = 10;
const MAX_MOTIVO_EXTEMPORANEA = 180;
const VIGENCIA_ANTICIPACION = '2027-01-04';
const hoyEnMexico = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
// Hora actual en México como 'HH:MM' (24 h), para comparar con la hora límite
const horaEnMexico = () => new Date().toLocaleTimeString('en-GB', { timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hour12: false });

const uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

// Reglamento punto 23: el Residente de obra anexa el Excel del programa de obra (Gantt y volúmenes)
// y su plan de delegación (Word), y ambos se envían por correo a la Subdirección de Obra y a la Dirección Operativa
const PUESTO_RESIDENTE_OBRA = 'residente de obra';
const PUESTOS_RECIBEN_EXCEL_OBRA = ['Subdirector de Obra', 'Director Operativo'];
const EXTENSIONES_EXCEL = ['.xlsx', '.xlsm', '.xls'];
// Reglamento punto 23 (segunda entrega): a más tardar 2 días hábiles antes de salir, antes de las 9:00,
// con recordatorios por correo 5 y 3 días hábiles antes. Sin entrega → incidencia automática.
const DIAS_LIMITE_ENTREGA_SALIDA = 2;
const DIAS_RECORDATORIOS_SALIDA = [5, 3];
const HORA_LIMITE_ENTREGA_SALIDA = '09:00';
const EVENTO_ENTREGA_SALIDA = 'entrega_salida';
const EVENTO_INCIDENCIA_SALIDA = 'incidencia_entrega_salida';
const URL_ERP = process.env.MODO_LOCAL === 'true'
  ? 'http://localhost:3000'
  : (process.env.FRONTEND_URL || 'https://erp-modisa.onrender.com');
const EXTENSIONES_PLAN = ['.docx', '.doc', '.pdf'];
const normalizarTexto = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

// Revisa que el archivo sea lo que dice ser (extensión + primeros bytes), no solo por el nombre
function tipoArchivoValido(archivo, extensionesPermitidas) {
  if (!archivo || !archivo.buffer || archivo.size === 0) return false;
  const ext = path.extname(archivo.originalname || '').toLowerCase();
  if (!extensionesPermitidas.includes(ext)) return false;
  const b = archivo.buffer;
  const esZip = b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04; // .xlsx .xlsm .docx
  const esOle = b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0; // .xls .doc antiguos
  const esPdf = b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46; // %PDF
  if (ext === '.xls' || ext === '.doc') return esOle;
  if (ext === '.pdf') return esPdf;
  return esZip;
}

// Recibe los anexos opcionales; si pesan de más responde 400 en lugar de un error 500
const recibirAnexosObra = (req, res, next) => {
  uploadMemory.fields([{ name: 'excel_obra', maxCount: 1 }, { name: 'plan_delegacion', maxCount: 1 }])(req, res, (err) => {
    if (err) {
      const mensaje = err.code === 'LIMIT_FILE_SIZE'
        ? 'Cada archivo anexo debe pesar máximo 10 MB.'
        : 'No se pudo leer el archivo anexo.';
      return res.status(400).json({ success: false, error: mensaje });
    }
    next();
  });
};

const ID_CARPETA_DRIVE_VACACIONES = process.env.GOOGLE_DRIVE_VACACIONES_FOLDER_ID || '1OY9sLfMIqnPDPhMMfhT13sc-Wm3FqOyS';

const ROLES_VISUALIZACION_GLOBAL = [
  'Director Operativo',
  'Director General',
  'Gerente de Administración',
  'Gerente administración',
  'Gerente Administracion',
  'Compras' // Reglamento: Compras asume la parte administrativa de vacaciones (dic 2026)
];

const ROLES_AUTORIZADORES = [
  'Director Operativo',
  'Director General'
];

// MODIFICACIÓN SOLUCIÓN: Sincronización exacta con las variables reales de tu .env (GMAIL_USER, GMAIL_FROM_NAME, GMAIL_FALLBACK_EMAIL)
const CORREO_FALLBACK = (process.env.GMAIL_FALLBACK_EMAIL || 'dvillalva@modisa.com.mx').trim();
const REMITENTE_EMAIL = (process.env.GMAIL_USER || 'noreply@modisa.com.mx').trim();
const REMITENTE_NOMBRE = (process.env.GMAIL_FROM_NAME || 'Notificaciones MODISA').replace(/[\r\n"]/g, '').trim();
const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

// Transporte SMTP dedicado opcional (se activa automáticamente si defines GMAIL_APP_PASSWORD en .env)
const smtpTransporter = process.env.GMAIL_APP_PASSWORD
  ? nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: {
        user: REMITENTE_EMAIL,
        pass: process.env.GMAIL_APP_PASSWORD
      }
    })
  : null;

// Helper de saneamiento HTML para evitar inyección en correos electrónicos
function escapeHTMLCorreo(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Guarda el correo como archivo HTML (solo en local) para poder revisarlo sin enviarlo
function guardarCorreoLocal({ destinatario, asunto, html, adjuntos = [] }) {
  const carpeta = path.join(__dirname, '..', '..', 'correos_local');
  fs.mkdirSync(carpeta, { recursive: true });
  const sello = new Date().toISOString().replace(/[:.]/g, '-');
  const nombre = `${sello}_${asunto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 60)}.html`;
  // Los adjuntos se guardan junto al correo, con el mismo sello de tiempo
  const nombresAdjuntos = adjuntos.map((a) => {
    const nombreAdjunto = `${sello}_ADJUNTO_${a.filename}`;
    fs.writeFileSync(path.join(carpeta, nombreAdjunto), a.content);
    return nombreAdjunto;
  });
  const encabezado = `<div style="font-family: Arial, sans-serif; font-size: 13px; color: #334155; background: #f1f5f9; padding: 12px 16px; border-radius: 8px; margin-bottom: 16px; max-width: 600px;">
    <div><strong>Para:</strong> ${escapeHTMLCorreo(destinatario)}</div>
    ${nombresAdjuntos.length ? `<div><strong>Adjuntos:</strong> ${nombresAdjuntos.map(escapeHTMLCorreo).join(', ')}</div>` : ''}
    <div><strong>Asunto:</strong> ${escapeHTMLCorreo(asunto)}</div>
    <div><strong>Fecha:</strong> ${new Date().toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })}</div>
  </div>`;
  fs.writeFileSync(path.join(carpeta, nombre), `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>${escapeHTMLCorreo(asunto)}</title></head><body style="padding: 20px;">${encabezado}${html}</body></html>`);
  return nombre;
}

// Envía el correo (validación anti Header-Injection; SMTP dedicado o Gmail API) y deja evidencia
// en la bitácora: correo_enviado, correo_fallido o correo_local
async function enviarCorreoGmail({ to, subject, html, idVacacion = null, adjuntos = [] }) {
  let destinatarioFinal = '';
  let asuntoLimpio = '';
  let resultado = 'correo_fallido';
  try {
    const candidatoTo = (to && typeof to === 'string') ? to.replace(/[\r\n]/g, '').trim() : '';
    destinatarioFinal = EMAIL_REGEX.test(candidatoTo) ? candidatoTo : CORREO_FALLBACK;
    asuntoLimpio = String(subject || 'Notificación MODISA').replace(/[\r\n]/g, ' ').trim();

    // En local no se mandan correos reales: se guardan como archivo en correos_local/
    if (process.env.MODO_LOCAL === 'true') {
      const archivo = guardarCorreoLocal({ destinatario: destinatarioFinal, asunto: asuntoLimpio, html, adjuntos });
      console.log(`📧 [MODO_LOCAL] Correo NO enviado → ${destinatarioFinal} | ${asuntoLimpio} | correos_local/${archivo}`);
      resultado = 'correo_local';
      return;
    }

    if (smtpTransporter) {
      await smtpTransporter.sendMail({
        from: `"${REMITENTE_NOMBRE}" <${REMITENTE_EMAIL}>`,
        replyTo: REMITENTE_EMAIL,
        to: destinatarioFinal,
        subject: asuntoLimpio,
        html,
        attachments: adjuntos
      });
      console.log(`✉️ Correo enviado vía SMTP desde ${REMITENTE_EMAIL} a: ${destinatarioFinal}`);
      resultado = 'correo_enviado';
      return;
    }

    // Con adjuntos, nodemailer arma el mensaje MIME completo y Gmail API solo lo envía
    if (adjuntos.length > 0) {
      const crudo = await new MailComposer({
        from: { name: REMITENTE_NOMBRE, address: REMITENTE_EMAIL },
        replyTo: REMITENTE_EMAIL,
        to: destinatarioFinal,
        subject: asuntoLimpio,
        html,
        attachments: adjuntos
      }).compile().build();
      await gmail.users.messages.send({
        userId: 'me',
        requestBody: { raw: crudo.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }
      });
      console.log(`✉️ Correo con adjunto enviado vía Gmail API desde ${REMITENTE_EMAIL} a: ${destinatarioFinal}`);
      resultado = 'correo_enviado';
      return;
    }

    const utf8Subject = `=?utf-8?B?${Buffer.from(asuntoLimpio).toString('base64')}?=`;
    const utf8FromName = `=?utf-8?B?${Buffer.from(REMITENTE_NOMBRE).toString('base64')}?=`;
    
    const messageParts = [
      `From: ${utf8FromName} <${REMITENTE_EMAIL}>`,
      `Reply-To: <${REMITENTE_EMAIL}>`,
      `To: ${destinatarioFinal}`,
      'Content-Type: text/html; charset=utf-8',
      'MIME-Version: 1.0',
      `Subject: ${utf8Subject}`,
      '',
      html
    ];
    const message = messageParts.join('\r\n');
    const encodedMessage = Buffer.from(message)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    await gmail.users.messages.send({
      userId: 'me',
      requestBody: { raw: encodedMessage }
    });
    console.log(`✉️ Correo enviado vía Gmail API desde ${REMITENTE_EMAIL} a: ${destinatarioFinal}`);
    resultado = 'correo_enviado';
  } catch (err) {
    console.error('❌ Error al enviar correo:', err);
  } finally {
    if (idVacacion) {
      await registrarEvento({
        modulo: 'vacaciones', idRegistro: idVacacion, evento: resultado,
        detalle: `${asuntoLimpio} → ${destinatarioFinal}`
      });
    }
  }
}

// Envía los anexos del residente (Excel de obra y plan de delegación) a la Subdirección de Obra y a la Dirección Operativa
async function enviarAnexosObra({ idVacacion, idEmpleado, nombreEmpleado, fechaInicio, fechaFin, dias, excel, plan, momento = 'solicitud', detalleExtra = '' }) {
  const esSalida = momento === 'salida';
  const nombreSeguro = String(nombreEmpleado).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const ext = (a) => path.extname(a.originalname).toLowerCase();
  // Antes de la vigencia puede venir solo uno de los dos archivos
  const adjuntos = [];
  if (excel) adjuntos.push({ filename: `Programa_de_obra_${nombreSeguro}_${fechaInicio}${ext(excel)}`, content: excel.buffer });
  if (plan) adjuntos.push({ filename: `Plan_de_delegacion_${nombreSeguro}_${fechaInicio}${ext(plan)}`, content: plan.buffer });

  const kb = (a) => `${Math.round(a.size / 1024)} KB`;
  const detalle = [
    detalleExtra || null,
    excel ? `Excel: ${excel.originalname} (${kb(excel)})` : 'Excel: no anexado',
    plan ? `Plan: ${plan.originalname} (${kb(plan)})` : 'Plan: no anexado'
  ].filter(Boolean).join(' | ');
  await registrarEvento({
    modulo: 'vacaciones', idRegistro: idVacacion, evento: esSalida ? EVENTO_ENTREGA_SALIDA : 'anexos_obra',
    idEmployee: idEmpleado, detalle: detalle.slice(0, 255)
  });

  const [destinatarios] = await pool.query(
    `SELECT email FROM employees WHERE job_title IN (?) AND email IS NOT NULL AND email != ''`,
    [PUESTOS_RECIBEN_EXCEL_OBRA]
  );

  const html = `
    <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; padding: 20px; border: 1px solid #cbd5e1; border-radius: 8px;">
      <h2 style="color: #2563eb; margin-top: 0;">${esSalida ? 'Entrega previa a la salida de vacaciones' : 'Anexos de obra por solicitud de vacaciones'}</h2>
      <p style="font-size: 14px;">Buena tarde,</p>
      ${esSalida
        ? `<p style="font-size: 14px;">El Residente de obra <strong>${escapeHTMLCorreo(nombreEmpleado)}</strong> entregó la versión actualizada de sus documentos antes de iniciar sus vacaciones del <strong>${escapeHTMLCorreo(fechaInicio)}</strong> al <strong>${escapeHTMLCorreo(fechaFin)}</strong>.</p>`
        : `<p style="font-size: 14px;">El Residente de obra <strong>${escapeHTMLCorreo(nombreEmpleado)}</strong> solicitó vacaciones del <strong>${escapeHTMLCorreo(fechaInicio)}</strong> al <strong>${escapeHTMLCorreo(fechaFin)}</strong> (${dias} días hábiles).</p>`}
      ${esSalida && detalleExtra ? `<p style="font-size: 13px; color: #b91c1c;"><strong>${escapeHTMLCorreo(detalleExtra)}</strong></p>` : ''}
      <p style="font-size: 14px;">${esSalida ? 'Se anexan los documentos actualizados:' : 'Se anexan los documentos que entregó con su solicitud:'}</p>
      <ul style="font-size: 14px;">
        ${excel ? '<li><strong>Programa de obra actualizado</strong> (Gantt y volúmenes de obra)</li>' : ''}
        ${plan ? '<li><strong>Plan de delegación</strong> (personal que queda encargado durante su ausencia)</li>' : ''}
      </ul>
      <p style="font-size: 12px; color: #64748b;">Archivos originales: ${[excel, plan].filter(Boolean).map(a => escapeHTMLCorreo(a.originalname)).join(' · ')}</p>
    </div>
  `;

  for (const { email } of destinatarios) {
    await enviarCorreoGmail({
      to: email,
      subject: esSalida ? `Entrega previa a vacaciones - ${nombreEmpleado}` : `Anexos de obra - Vacaciones de ${nombreEmpleado}`,
      html,
      idVacacion,
      adjuntos
    });
  }
}

async function depurarVacacionesRechazadas() {
  try {
    const sqlDelete = `
      DELETE FROM vacaciones 
      WHERE (estado = 'rechazada' OR estado_jefe = 'rechazada' OR estado_director = 'rechazada')
        AND updated_at <= NOW() - INTERVAL 10 DAY
    `;
    const [result] = await pool.query(sqlDelete);
    if (result.affectedRows > 0) {
      console.log(`🧹 Depuración de vacaciones: ${result.affectedRows} registro(s) rechazados antiguos eliminados.`);
    }
  } catch (error) {
    console.error('❌ Error durante la depuración de vacaciones rechazadas:', error);
  }
}

if (process.env.MODO_LOCAL !== 'true') {
  setInterval(depurarVacacionesRechazadas, 24 * 60 * 60 * 1000);
  setTimeout(depurarVacacionesRechazadas, 5000);
}

// GET / con campos de doble aprobación y fecha de solicitud
router.get('/', verificarToken, async (req, res) => {
  try {
    const rolUsuario = req.usuario ? req.usuario.rol : '';
    const idEmpleadoToken = req.usuario ? (req.usuario.id_employee || req.usuario.id || req.usuario.userId) : null;

    const rolUsuarioLimpio = (rolUsuario || '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    const esAdmin = ROLES_VISUALIZACION_GLOBAL.some(r => {
      const rLimpio = r.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return rLimpio === rolUsuarioLimpio || (rolUsuarioLimpio.includes('gerente') && rolUsuarioLimpio.includes('administrac'));
    });

    let sql = `
      SELECT 
        v.id_vacacion,
        v.id_employee,
        COALESCE(
          NULLIF(TRIM(CONCAT(COALESCE(e.name, ''), ' ', COALESCE(e.last_name, ''))), ''),
          CONCAT('Empleado ID #', v.id_employee)
        ) AS nombre_empleado,
        e.id_manager,
        DATE_FORMAT(e.hire_date, '%Y-%m-%d') AS hire_date,
        DATE_FORMAT(COALESCE(v.created_at, v.fecha_inicio), '%Y-%m-%d') AS fecha_solicitud,
        v.fecha_inicio,
        v.fecha_fin,
        COALESCE(v.dias_tomados, 0) AS dias_tomados,
        v.estado,
        COALESCE(v.estado_jefe, 'pendiente') AS estado_jefe,
        v.observaciones_jefe,
        COALESCE(v.estado_director, 'pendiente') AS estado_director,
        v.observaciones_director,
        v.observaciones,
        v.documento_firmado_url
      FROM vacaciones v
      INNER JOIN employees e ON e.id_employee = v.id_employee
      WHERE 1=1
    `;

    const params = [];

    if (!esAdmin) {
      if (!idEmpleadoToken) {
        return res.status(403).json({
          success: false,
          error: '⛔ No se pudo identificar la credencial del empleado en la sesión.'
        });
      }
      sql += ` AND (v.id_employee = ? OR e.id_manager = ?)`;
      params.push(idEmpleadoToken, idEmpleadoToken);
    }

    sql += ` ORDER BY v.id_vacacion DESC;`;

    const [rows] = await pool.query(sql, params);
    const hoy = new Date();
    res.json(rows.map(r => ({
      ...r,
      dias_vacaciones_ley: diasPorLey(aniosCumplidos(r.hire_date, hoy))
    })));

  } catch (error) {
    console.error('❌ Error al obtener listado de vacaciones:', error);
    res.status(500).json({
      success: false,
      error: 'Error interno del servidor al consultar vacaciones.'
    });
  }
});

// Extracción segura del ID de sesión para resolver pantalla de carga en vista Gantt
router.get('/gantt', verificarToken, async (req, res) => {
  try {
    const idEmpleadoBruto = req.usuario ? (req.usuario.id_employee || req.usuario.id || req.usuario.userId) : null;
    const idEmpleadoToken = parseInt(idEmpleadoBruto, 10);

    if (!Number.isInteger(idEmpleadoToken) || idEmpleadoToken <= 0) {
      return res.status(403).json({
        success: false,
        error: '⛔ No se pudo identificar la credencial del empleado en la sesión.'
      });
    }

    const vista = req.query.vista === 'general' ? 'general' : 'area';

    let anio = parseInt(req.query.anio, 10);
    if (!Number.isInteger(anio) || anio < 2000 || anio > 2100) {
      anio = new Date().getFullYear();
    }

    const [filasSolicitante] = await pool.query(
      'SELECT department FROM employees WHERE id_employee = ? LIMIT 1',
      [idEmpleadoToken]
    );

    if (filasSolicitante.length === 0) {
      return res.status(403).json({
        success: false,
        error: '⛔ El empleado de la sesión ya no existe en el sistema.'
      });
    }

    const area = filasSolicitante[0].department ? String(filasSolicitante[0].department).trim() : null;

    res.set('Cache-Control', 'no-store');

    if (vista === 'area' && !area) {
      return res.json({ success: true, vista, area: null, anio, datos: [] });
    }

    let sql = `
      SELECT
        v.id_vacacion,
        v.id_employee,
        COALESCE(
          NULLIF(TRIM(CONCAT(COALESCE(e.name, ''), ' ', COALESCE(e.last_name, ''))), ''),
          CONCAT('Empleado ID #', v.id_employee)
        ) AS nombre_empleado,
        DATE_FORMAT(v.fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
        DATE_FORMAT(v.fecha_fin, '%Y-%m-%d') AS fecha_fin,
        COALESCE(v.dias_tomados, 0) AS dias_tomados,
        v.estado
      FROM vacaciones v
      INNER JOIN employees e ON e.id_employee = v.id_employee
      WHERE v.estado IN ('pendiente', 'aprobada', 'autorizada')
        AND v.fecha_inicio <= ?
        AND v.fecha_fin >= ?
    `;

    const params = [`${anio}-12-31`, `${anio}-01-01`];

    if (vista === 'area') {
      sql += ` AND e.department = ?`;
      params.push(area);
    }

    sql += ` ORDER BY e.name ASC, v.fecha_inicio ASC;`;

    const [rows] = await pool.query(sql, params);

    res.json({ success: true, vista, area, anio, datos: rows });

  } catch (error) {
    console.error('❌ Error al consultar el calendario Gantt de vacaciones:', error);
    res.status(500).json({
      success: false,
      error: 'Error interno del servidor al obtener el calendario de vacaciones.'
    });
  }
});

// Mantener restricción propia estricta en la vista estatus para no administradores
router.get('/estatus', verificarToken, async (req, res) => {
  try {
    const rolUsuario = req.usuario ? req.usuario.rol : '';
    const idEmpleadoToken = req.usuario ? (req.usuario.id_employee || req.usuario.id || req.usuario.userId) : null;

    const rolUsuarioLimpio = (rolUsuario || '')
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    const esAdmin = ROLES_VISUALIZACION_GLOBAL.some(r => {
      const rLimpio = r.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      return rLimpio === rolUsuarioLimpio || (rolUsuarioLimpio.includes('gerente') && rolUsuarioLimpio.includes('administrac'));
    });

    let sql = `
      SELECT
        e.id_employee,
        COALESCE(
          NULLIF(TRIM(CONCAT(COALESCE(e.name, ''), ' ', COALESCE(e.last_name, ''))), ''),
          CONCAT('Empleado ID #', e.id_employee)
        ) AS nombre_empleado,
        DATE_FORMAT(e.hire_date, '%Y-%m-%d') AS hire_date,
        e.regimen_vacaciones
      FROM employees e
      WHERE 1=1
    `;

    const params = [];

    if (!esAdmin) {
      if (!idEmpleadoToken) {
        return res.status(403).json({
          success: false,
          error: '⛔ No se pudo identificar la credencial del empleado en la sesión.'
        });
      }
      sql += ` AND e.id_employee = ?`;
      params.push(idEmpleadoToken);
    }

    sql += ` ORDER BY nombre_empleado ASC;`;

    const [rows] = await pool.query(sql, params);

    // Solicitudes aprobadas de esos empleados; el periodo de cada una lo decide resumenPeriodo
    const ids = rows.map(r => r.id_employee);
    const solicitudesPorEmpleado = {};
    if (ids.length > 0) {
      const [solicitudes] = await pool.query(
        `SELECT id_employee,
                DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
                DATE_FORMAT(periodo_aplica, '%Y-%m-%d') AS periodo_aplica,
                dias_tomados
         FROM vacaciones
         WHERE estado IN ('aprobada', 'autorizada') AND id_employee IN (?)`,
        [ids]
      );
      for (const s of solicitudes) {
        (solicitudesPorEmpleado[s.id_employee] ||= []).push(s);
      }
    }

    const hoy = new Date();
    const resultado = rows.map(r => {
      const saldo = resumenPeriodo(r.hire_date, solicitudesPorEmpleado[r.id_employee], hoy);
      return {
        id_employee: r.id_employee,
        nombre_empleado: r.nombre_empleado,
        dias_ley: saldo.dias_ley,
        dias_tomados: saldo.dias_tomados,
        dias_restantes: Math.max(0, saldo.dias_restantes),
        inicio_periodo: saldo.inicio_periodo,
        proxima_renovacion: saldo.proxima_renovacion,
        regimen: r.regimen_vacaciones || 'ley'
      };
    });

    res.json(resultado);

  } catch (error) {
    console.error('❌ Error al consultar estatus de vacaciones:', error);
    res.status(500).json({
      success: false,
      error: 'Error interno del servidor al obtener el estatus de vacaciones.'
    });
  }
});

// Priorizar ID de sesión para prevenir ID Spoofing en solicitudes
router.post('/', verificarToken, recibirAnexosObra, async (req, res) => {
  if (!req.usuario) {
    return res.status(401).json({
      success: false,
      error: '⛔ Se requiere sesión activa para enviar una solicitud de vacaciones.'
    });
  }

  // Regla de oro: el empleado sale del token, nunca del body
  const idEmpleadoFinal = parseInt(req.usuario.id_employee || req.usuario.id || req.usuario.userId, 10);
  const { fecha_inicio, fecha_fin } = req.body || {};

  if (!Number.isInteger(idEmpleadoFinal) || !esFechaValida(fecha_inicio) || !esFechaValida(fecha_fin)) {
    return res.status(400).json({ success: false, error: 'Fechas faltantes o con formato inválido (AAAA-MM-DD).' });
  }
  if (fecha_fin < fecha_inicio) {
    return res.status(400).json({ success: false, error: 'La fecha de fin no puede ser anterior a la fecha de inicio.' });
  }

  // El servidor calcula los días hábiles (no confía en el número que manda el navegador)
  const diasTomadosFinal = diasHabiles(fecha_inicio, fecha_fin);
  if (diasTomadosFinal <= 0) {
    return res.status(400).json({ success: false, error: 'El rango elegido no tiene días hábiles (solo fines de semana o días feriados).' });
  }

  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();

    // FOR UPDATE: si el empleado manda dos solicitudes al mismo tiempo, la segunda espera a la primera
    const [empRows] = await connection.query(`
      SELECT
        TRIM(CONCAT(COALESCE(e.name, ''), ' ', COALESCE(e.last_name, ''))) AS nombre_completo,
        DATE_FORMAT(e.hire_date, '%Y-%m-%d') AS hire_date,
        e.regimen_vacaciones,
        e.job_title,
        j.email AS correo_jefe
      FROM employees e
      LEFT JOIN employees j ON j.id_employee = e.id_manager
      WHERE e.id_employee = ? LIMIT 1
      FOR UPDATE
    `, [idEmpleadoFinal]);

    if (empRows.length === 0) {
      await connection.rollback();
      return res.status(404).json({ success: false, error: 'Empleado no encontrado.' });
    }
    const empleado = empRows[0];
    const regimen = empleado.regimen_vacaciones || 'ley';

    // Reglamento punto 23: el Residente de obra anexa su Excel (Gantt y volúmenes) y su plan de delegación
    const esResidenteObra = normalizarTexto(empleado.job_title) === PUESTO_RESIDENTE_OBRA;
    const excelObra = req.files && req.files.excel_obra ? req.files.excel_obra[0] : null;
    const planDelegacion = req.files && req.files.plan_delegacion ? req.files.plan_delegacion[0] : null;
    // Igual que los 15 días: obligatorios solo desde la vigencia del reglamento. Antes son opcionales,
    // pero si el residente anexa un archivo, debe ser válido.
    const anexosObligatorios = esResidenteObra && hoyEnMexico() >= VIGENCIA_ANTICIPACION;
    if ((anexosObligatorios || excelObra) && !tipoArchivoValido(excelObra, EXTENSIONES_EXCEL)) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        error: excelObra
          ? 'El archivo del programa de obra no es un Excel válido (.xlsx, .xlsm o .xls).'
          : 'Como Residente de obra debes anexar el Excel actualizado del programa de obra (Gantt y volúmenes de obra): .xlsx, .xlsm o .xls.'
      });
    }
    if ((anexosObligatorios || planDelegacion) && !tipoArchivoValido(planDelegacion, EXTENSIONES_PLAN)) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        error: planDelegacion
          ? 'El archivo del plan de delegación no es un Word o PDF válido.'
          : 'Como Residente de obra debes anexar tu plan de delegación (Word o PDF) indicando a quién dejas encargado.'
      });
    }

    if (!empleado.hire_date && regimen !== 'libre') {
      await connection.rollback();
      return res.status(400).json({ success: false, error: 'Tu fecha de ingreso no está registrada. Pide a Administración que la capture para calcular tus días.' });
    }

    // Reglamento: solicitar con al menos 15 días naturales de anticipación (los socios están exentos).
    // Desde la vigencia, una solicitud con menos anticipación es EXTEMPORÁNEA: se permite si el
    // empleado justifica el motivo, queda marcada y la Dirección Operativa decide.
    const fechaMinima = sumarDias(new Date(), DIAS_ANTICIPACION);
    const anticipacionVigente = hoyEnMexico() >= VIGENCIA_ANTICIPACION;
    const esExtemporanea = anticipacionVigente && regimen !== 'libre' && fecha_inicio < fechaMinima;
    const motivoExtemporanea = String((req.body && req.body.motivo_extemporanea) || '').replace(/\s+/g, ' ').trim().slice(0, MAX_MOTIVO_EXTEMPORANEA);
    if (esExtemporanea && motivoExtemporanea.length < MIN_MOTIVO_EXTEMPORANEA) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        codigo: 'requiere_motivo',
        error: `Tu solicitud es extemporánea: el reglamento pide al menos ${DIAS_ANTICIPACION} días naturales de anticipación ` +
          `(la fecha más próxima sin justificar es ${fechaMinima}). Escribe el motivo (mínimo ${MIN_MOTIVO_EXTEMPORANEA} caracteres) ` +
          'y la Dirección Operativa decidirá si la autoriza.'
      });
    }

    // Sin traslapes con otras solicitudes propias (pendientes o aprobadas)
    const [traslapes] = await connection.query(`
      SELECT DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS inicio, DATE_FORMAT(fecha_fin, '%Y-%m-%d') AS fin
      FROM vacaciones
      WHERE id_employee = ? AND estado IN ('pendiente', 'aprobada')
        AND fecha_inicio <= ? AND fecha_fin >= ?
      LIMIT 1
    `, [idEmpleadoFinal, fecha_fin, fecha_inicio]);
    if (traslapes.length > 0) {
      await connection.rollback();
      return res.status(400).json({
        success: false,
        error: `Ya tienes una solicitud del ${traslapes[0].inicio} al ${traslapes[0].fin} que se cruza con estas fechas.`
      });
    }

    // Saldo: cuenta aprobadas y pendientes, para no pedir dos veces los mismos días
    const [previas] = await connection.query(`
      SELECT DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
             DATE_FORMAT(periodo_aplica, '%Y-%m-%d') AS periodo_aplica,
             dias_tomados
      FROM vacaciones
      WHERE id_employee = ? AND estado IN ('pendiente', 'aprobada')
    `, [idEmpleadoFinal]);

    // Régimen "acuerdo" y "libre": se registra sin bloquear por saldo
    const decision = regimen === 'ley'
      ? decidirPeriodo(empleado.hire_date, fecha_inicio, diasTomadosFinal, previas)
      : { periodoAplica: null };
    if (decision.error) {
      await connection.rollback();
      return res.status(400).json({ success: false, error: decision.error });
    }

    const observacionAdelanto = decision.periodoAplica
      ? `ADELANTO: se descuenta del periodo que inicia el ${decision.periodoAplica}. Requiere autorización de Dirección Operativa.`
      : null;
    const diasDeAnticipacion = Math.round((Date.parse(fecha_inicio) - Date.parse(hoyEnMexico())) / 86400000);
    const observacionExtemporanea = esExtemporanea
      ? `${PREFIJO_EXTEMPORANEA} (${diasDeAnticipacion} días de anticipación). Motivo: ${motivoExtemporanea}`
      : null;
    // La extemporánea va primero: es lo que el jefe y el director deben ver de inmediato
    const observacionesFinal = [observacionExtemporanea, observacionAdelanto].filter(Boolean).join(' | ').slice(0, 255) || null;

    const [insertResult] = await connection.query(`
      INSERT INTO vacaciones (
        id_employee, fecha_inicio, fecha_fin, dias_tomados, periodo_aplica, observaciones, estado, estado_jefe, estado_director
      ) VALUES (?, ?, ?, ?, ?, ?, 'pendiente', 'pendiente', 'pendiente')
    `, [idEmpleadoFinal, fecha_inicio, fecha_fin, diasTomadosFinal, decision.periodoAplica, observacionesFinal]);

    await registrarEvento({
      modulo: 'vacaciones', idRegistro: insertResult.insertId, evento: 'solicitada',
      idEmployee: idEmpleadoFinal,
      detalle: [esExtemporanea ? `extemporanea: ${motivoExtemporanea}` : null, decision.periodoAplica ? 'adelanto' : null]
        .filter(Boolean).join(' | ') || null
    }, connection);

    await connection.commit();

    const nombreEmpleadoCorreo = empleado.nombre_completo
      ? escapeHTMLCorreo(empleado.nombre_completo)
      : `Empleado ID #${idEmpleadoFinal}`;
    const correoJefe = empleado.correo_jefe || CORREO_FALLBACK;

    const htmlCorreo = `
      <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; padding: 20px; border: 1px solid #cbd5e1; border-radius: 8px;">
        <h2 style="color: #2563eb; margin-top: 0;">Nueva Solicitud de Vacaciones</h2>
        <p style="font-size: 14px;">Buena tarde,</p>
        <p style="font-size: 14px;"><strong>${nombreEmpleadoCorreo}</strong>, ha registrado una nueva solicitud del <strong>${escapeHTMLCorreo(fecha_inicio)}</strong> al <strong>${escapeHTMLCorreo(fecha_fin)}</strong> (${diasTomadosFinal} días hábiles).</p>
        ${observacionExtemporanea ? `<p style="font-size: 14px; color: #b91c1c;"><strong>⚠️ Solicitud EXTEMPORÁNEA</strong> (${diasDeAnticipacion} días de anticipación; el reglamento pide ${DIAS_ANTICIPACION}).<br>Motivo: ${escapeHTMLCorreo(motivoExtemporanea)}<br>La Dirección Operativa decide si se autoriza.</p>` : ''}
        ${observacionAdelanto ? `<p style="font-size: 14px; color: #b45309;"><strong>${escapeHTMLCorreo(observacionAdelanto)}</strong></p>` : ''}
        <p style="font-size: 14px;">Por favor ingresa al sistema para revisar y autorizar.</p>
      </div>
    `;

    enviarCorreoGmail({
      to: correoJefe,
      subject: `${esExtemporanea ? '[Extemporánea] ' : ''}Nueva Solicitud de Vacaciones Pendiente de Autorizar`,
      html: htmlCorreo,
      idVacacion: insertResult.insertId
    }).catch(err => console.error('❌ Error enviando correo:', err));

    if (esResidenteObra && (excelObra || planDelegacion)) {
      enviarAnexosObra({
        idVacacion: insertResult.insertId,
        idEmpleado: idEmpleadoFinal,
        nombreEmpleado: empleado.nombre_completo || `Empleado ID #${idEmpleadoFinal}`,
        fechaInicio: fecha_inicio,
        fechaFin: fecha_fin,
        dias: diasTomadosFinal,
        excel: excelObra,
        plan: planDelegacion
      }).catch(err => console.error('❌ Error enviando los anexos de obra:', err));
    }

    res.status(201).json({
      success: true,
      message: esExtemporanea
        ? `⚠️ Solicitud registrada como EXTEMPORÁNEA (${diasTomadosFinal} días hábiles). La Dirección Operativa decidirá si la autoriza.`
        : decision.periodoAplica
          ? `🎉 Solicitud registrada como ADELANTO (${diasTomadosFinal} días hábiles). Requiere autorización de Dirección Operativa.`
          : `🎉 Solicitud de vacaciones registrada correctamente (${diasTomadosFinal} días hábiles).`,
      extemporanea: esExtemporanea,
      id_vacacion: insertResult.insertId,
      dias_tomados: diasTomadosFinal,
      es_adelanto: Boolean(decision.periodoAplica)
    });

  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('❌ Error al insertar vacaciones:', error);
    res.status(500).json({
      success: false,
      error: 'Error interno del servidor al procesar la solicitud.'
    });
  } finally {
    if (connection) connection.release();
  }
});

// Validación estricta de id_manager para 'jefe', restricción exclusiva de Dirección Operativa para 'director' y rechazo de parámetros inválidos.
router.patch('/:id/estado', verificarToken, async (req, res) => {
  const idVacacion = parseInt(req.params.id, 10);
  if (!Number.isInteger(idVacacion) || idVacacion <= 0) {
    return res.status(400).json({ success: false, error: 'ID de vacación inválido.' });
  }

  const { estado, observaciones, nivel } = req.body;

  if (!estado || !nivel) {
    return res.status(400).json({ success: false, error: 'El estado y el nivel de autorización son obligatorios.' });
  }

  const nivelLimpio = String(nivel).toLowerCase().trim();
  if (nivelLimpio !== 'jefe' && nivelLimpio !== 'director') {
    return res.status(400).json({ success: false, error: 'Nivel de autorización no válido.' });
  }

  const estadoLimpio = String(estado).toLowerCase().trim();
  const estadoParaBD = (estadoLimpio === 'autorizada' || estadoLimpio === 'aprobada') ? 'autorizada' : (estadoLimpio === 'rechazada' ? 'rechazada' : 'pendiente');
  const comentarioFinal = (observaciones && String(observaciones).trim().length > 0) ? String(observaciones).trim() : 'Sin comentarios adicionales';
  const comentarioCorreoSeguro = escapeHTMLCorreo(comentarioFinal);

  try {
    const [filas] = await pool.query(`
      SELECT 
        v.*, 
        e.id_manager, 
        e.email AS correo_empleado,
        TRIM(CONCAT(COALESCE(e.name, ''), ' ', COALESCE(e.last_name, ''))) AS nombre_empleado
      FROM vacaciones v 
      INNER JOIN employees e ON e.id_employee = v.id_employee 
      WHERE v.id_vacacion = ?
    `, [idVacacion]);

    if (filas.length === 0) return res.status(404).json({ success: false, error: 'Solicitud no encontrada.' });

    const vac = filas[0];
    const esSolicitudExtemporanea = String(vac.observaciones || '').startsWith(PREFIJO_EXTEMPORANEA);
    const idUsuarioSesion = req.usuario ? (req.usuario.id_employee || req.usuario.id || req.usuario.userId) : null;
    const rolUsuarioRaw = req.usuario ? (req.usuario.rol || req.usuario.role || req.usuario.job_title || '') : '';
    const rolLimpio = rolUsuarioRaw.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    const [dirRows] = await pool.query(`
      SELECT email FROM employees 
      WHERE job_title = 'Director Operativo' AND email IS NOT NULL AND email != '' 
      LIMIT 1
    `);
    const correoDirectorOperativo = (dirRows.length > 0 && dirRows[0].email) ? dirRows[0].email : CORREO_FALLBACK;

    let sqlUpdate = '';
    const params = [];

    if (nivelLimpio === 'jefe') {
      const esJefeDirecto = (
        idUsuarioSesion !== null &&
        vac.id_manager !== null &&
        vac.id_manager !== undefined &&
        String(vac.id_manager) === String(idUsuarioSesion)
      );
      if (!esJefeDirecto) {
        return res.status(403).json({
          success: false,
          error: '⛔ Acceso denegado. Solo el Jefe Inmediato asignado a este colaborador puede modificar este estatus.'
        });
      }
      sqlUpdate = `UPDATE vacaciones SET estado_jefe = ?, observaciones_jefe = ? WHERE id_vacacion = ?`;
      params.push(estadoParaBD, comentarioFinal, idVacacion);
    } else if (nivelLimpio === 'director') {
      const esDirector = ROLES_AUTORIZADORES.some(r => r.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '') === rolLimpio);
      if (!esDirector) {
        return res.status(403).json({
          success: false,
          error: '⛔ Acceso denegado. Solo la Dirección Operativa puede modificar este nivel de autorización.'
        });
      }
      sqlUpdate = `UPDATE vacaciones SET estado_director = ?, observaciones_director = ? WHERE id_vacacion = ?`;
      params.push(estadoParaBD, comentarioFinal, idVacacion);
    }

    await pool.query(sqlUpdate, params);
    if (estadoParaBD !== 'pendiente') {
      await registrarEvento({
        modulo: 'vacaciones', idRegistro: idVacacion, evento: `${estadoParaBD}_${nivelLimpio}`,
        idEmployee: idUsuarioSesion, detalle: comentarioFinal
      });
    }

    const [filasActual] = await pool.query('SELECT * FROM vacaciones WHERE id_vacacion = ?', [idVacacion]);
    const vAct = filasActual[0];

    let estadoGlobal = 'pendiente';
    if (vAct.estado_jefe === 'rechazada' || vAct.estado_director === 'rechazada') {
      estadoGlobal = 'rechazada';
    } else if (
      (vAct.estado_jefe === 'autorizada' || vAct.estado_jefe === 'aprobada') && 
      (vAct.estado_director === 'autorizada' || vAct.estado_director === 'aprobada')
    ) {
      estadoGlobal = 'aprobada';
    }

    await pool.query('UPDATE vacaciones SET estado = ? WHERE id_vacacion = ?', [estadoGlobal, idVacacion]);

    const correoSolicitante = vac.correo_empleado || CORREO_FALLBACK;
    const nombreEmpleado = escapeHTMLCorreo(vac.nombre_empleado || `Empleado ID #${vac.id_employee}`);
    // mysql2 entrega DATE como objeto Date: String(Date) daba "Mon Jan 11 2027 00:00:00 GMT…" en los correos
    const fechaInicio = escapeHTMLCorreo(aTexto(vac.fecha_inicio) || '-');
    const fechaFin = escapeHTMLCorreo(aTexto(vac.fecha_fin) || '-');

    if (nivelLimpio === 'jefe') {
      if (estadoParaBD === 'autorizada') {
        const htmlSolicitante = `
          <div style="font-family: Arial, sans-serif; padding: 24px; border: 1px solid #cbd5e1; border-radius: 12px; max-width: 550px;">
            <h2 style="color: #2563eb; margin-top: 0;">Actualización de Solicitud</h2>
            <p>Buena tarde,</p>
            <p>Tu <strong>Jefe Inmediato</strong> ha <strong style="color: #16a34a;">AUTORIZADO</strong> tu solicitud del periodo vacacional (<strong>${fechaInicio}</strong> al <strong>${fechaFin}</strong>).</p>
            <p>Tu solicitud se encuentra actualmente <strong>pendiente de autorización por la Dirección Operativa</strong>.</p>
            <p style="font-size: 13px; color: #475569;">Observaciones de Jefatura: "${comentarioCorreoSeguro}"</p>
          </div>
        `;
        enviarCorreoGmail({ to: correoSolicitante, subject: 'Actualización de Solicitud - Autorización de Jefe Inmediato', html: htmlSolicitante, idVacacion }).catch(err => console.error(err));

        const htmlDirector = `
          <div style="font-family: Arial, sans-serif; padding: 24px; border: 1px solid #cbd5e1; border-radius: 12px; max-width: 550px;">
            <h2 style="color: #2563eb; margin-top: 0;">Solicitud de vacaciones pendiente</h2>
            <p>Buena tarde,</p>
            <p>El Jefe Inmediato de <strong>${nombreEmpleado}</strong> ha autorizado su solicitud de vacaciones (<strong>${fechaInicio}</strong> al <strong>${fechaFin}</strong>).</p>
            ${esSolicitudExtemporanea ? `<p style="color: #b91c1c;"><strong>⚠️ Solicitud EXTEMPORÁNEA.</strong> ${escapeHTMLCorreo(String(vac.observaciones || '').split(' | ')[0])}<br>Según el reglamento, la Dirección Operativa decide si se autoriza.</p>` : ''}
            <p>Por favor ingresa al sistema para revisar y otorgar la autorización de Dirección.</p>
            <p style="font-size: 13px; color: #475569;">Observaciones del Jefe: "${comentarioCorreoSeguro}"</p>
          </div>
        `;
        enviarCorreoGmail({ to: correoDirectorOperativo, subject: `${esSolicitudExtemporanea ? '[Extemporánea] ' : ''}Solicitud de Vacaciones Pendiente de Autorizar (Dirección Operativa)`, html: htmlDirector, idVacacion }).catch(err => console.error(err));

      } else if (estadoParaBD === 'rechazada') {
        const htmlSolicitanteRechazo = `
          <div style="font-family: Arial, sans-serif; padding: 24px; border: 1px solid #cbd5e1; border-radius: 12px; max-width: 550px;">
            <h2 style="color: #dc2626; margin-top: 0;">Actualización de Solicitud</h2>
            <p>Buena tarde,</p>
            <p>Lamentamos informarte que tu solicitud de vacaciones (<strong>${fechaInicio}</strong> al <strong>${fechaFin}</strong>) ha sido <strong style="color: #dc2626;">RECHAZADA</strong> por tu Jefe Inmediato.</p>
            <p>Puedes ingresar al sistema para realizar una nueva solicitud atendiendo las observaciones.</p>
            <p style="font-size: 13px; color: #475569;">Observaciones del Jefe: "${comentarioCorreoSeguro}"</p>
          </div>
        `;
        enviarCorreoGmail({ to: correoSolicitante, subject: 'Actualización de Solicitud - Rechazada por Jefe Inmediato', html: htmlSolicitanteRechazo, idVacacion }).catch(err => console.error(err));
      }

    } else if (nivelLimpio === 'director') {
      if (estadoParaBD === 'autorizada') {
        if (estadoGlobal === 'aprobada') {
          const htmlAprobadaTotal = `
            <div style="font-family: Arial, sans-serif; padding: 24px; border: 1px solid #cbd5e1; border-radius: 12px; max-width: 550px;">
              <h2 style="color: #16a34a; margin-top: 0;">¡Solicitud Autorizada Completamente!</h2>
              <p>Buena tarde,</p>
              <p>Te informamos que tu solicitud de vacaciones del <strong>${fechaInicio}</strong> al <strong>${fechaFin}</strong> cuenta con la <strong style="color: #16a34a;">AUTORIZACIÓN FINAL COMPLETA</strong> (Jefe Inmediato y Dirección Operativa).</p>
              <p>El departamento de Administración procederá a la impresión del formato para firma de expediente.</p>
              <p style="font-size: 13px; color: #475569;">Observaciones de Dirección: "${comentarioCorreoSeguro}"</p>
            </div>
          `;
          enviarCorreoGmail({ to: correoSolicitante, subject: 'Actualización de Solicitud - Autorización Final Completa', html: htmlAprobadaTotal, idVacacion }).catch(err => console.error(err));

          // Administración (Gerencia de Administración y Compras) imprime el formato y recaba firmas
          const [admins] = await pool.query(`
            SELECT email FROM employees
            WHERE (job_title LIKE 'Gerente%Administraci%' OR job_title = 'Compras')
              AND email IS NOT NULL AND email != ''
          `);
          const htmlAdministracion = `
            <div style="font-family: Arial, sans-serif; padding: 24px; border: 1px solid #cbd5e1; border-radius: 12px; max-width: 550px;">
              <h2 style="color: #2563eb; margin-top: 0;">Formato de vacaciones listo para firma</h2>
              <p>Buena tarde,</p>
              <p>La solicitud de vacaciones de <strong>${nombreEmpleado}</strong> (<strong>${fechaInicio}</strong> al <strong>${fechaFin}</strong>) cuenta con la <strong style="color: #16a34a;">AUTORIZACIÓN FINAL</strong> del Jefe Inmediato y de la Dirección Operativa.</p>
              <p>Por favor ingresa al sistema (Control de Vacaciones &rsaquo; Expediente) para <strong>imprimir el formato</strong>, recabar las firmas y <strong>subir el formato firmado</strong>.</p>
            </div>
          `;
          for (const admin of admins) {
            enviarCorreoGmail({ to: admin.email, subject: 'Formato de Vacaciones Listo para Firma', html: htmlAdministracion, idVacacion }).catch(err => console.error(err));
          }
        }
      } else if (estadoParaBD === 'rechazada') {
        const htmlDirectorRechazo = `
          <div style="font-family: Arial, sans-serif; padding: 24px; border: 1px solid #cbd5e1; border-radius: 12px; max-width: 550px;">
            <h2 style="color: #dc2626; margin-top: 0;">Actualización de Solicitud</h2>
            <p>Buena tarde,</p>
            <p>Te informamos que tu solicitud de vacaciones (<strong>${fechaInicio}</strong> al <strong>${fechaFin}</strong>) ha sido <strong style="color: #dc2626;">RECHAZADA</strong> por la Dirección Operativa.</p>
            <p>Puedes ingresar al sistema para coordinar y realizar una nueva solicitud atendiendo las observaciones.</p>
            <p style="font-size: 13px; color: #475569;">Observaciones de Dirección: "${comentarioCorreoSeguro}"</p>
          </div>
        `;
        enviarCorreoGmail({ to: correoSolicitante, subject: 'Actualización de Solicitud - Rechazada por Dirección Operativa', html: htmlDirectorRechazo, idVacacion }).catch(err => console.error(err));
      }
    }

    res.json({
      success: true,
      message: `✅ Estado actualizado con éxito a '${estadoParaBD}'.`,
      estado_global: estadoGlobal
    });

  } catch (error) {
    console.error('❌ Error al actualizar estado:', error);
    res.status(500).json({ success: false, error: 'Error interno del servidor.' });
  }
});

// Validación de entero en ID y restricción RBAC para subir expedientes PDF
router.post('/:id/expediente', verificarToken, uploadMemory.single('expediente'), async (req, res) => {
  const idVacacion = parseInt(req.params.id, 10);
  if (!Number.isInteger(idVacacion) || idVacacion <= 0) {
    return res.status(400).json({ success: false, error: 'ID de vacación inválido.' });
  }

  const rolUsuarioRaw = req.usuario ? (req.usuario.rol || req.usuario.role || req.usuario.job_title || '') : '';
  const rolLimpio = rolUsuarioRaw.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  const puedeSubirExpediente = ROLES_VISUALIZACION_GLOBAL.some(r => {
    const rLimpio = r.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    return rLimpio === rolLimpio || (rolLimpio.includes('gerente') && rolLimpio.includes('administrac'));
  });

  if (!puedeSubirExpediente) {
    return res.status(403).json({
      success: false,
      error: '⛔ No tienes permisos para subir expedientes firmados.'
    });
  }

  if (!req.file || req.file.mimetype !== 'application/pdf') {
    return res.status(400).json({ success: false, error: 'Debe seleccionar un archivo PDF válido.' });
  }

  try {
    const driveWebViewLink = await subirArchivoADrive(req.file, ID_CARPETA_DRIVE_VACACIONES, `VAC-${idVacacion}.pdf`);
    await pool.query('UPDATE vacaciones SET documento_firmado_url = ? WHERE id_vacacion = ?', [driveWebViewLink, idVacacion]);

    res.json({ success: true, message: '🎉 Expediente digital guardado en Google Drive y vinculado con éxito.', documento_firmado_url: driveWebViewLink });
  } catch (error) {
    console.error('❌ Error al procesar expediente:', error);
    res.status(500).json({ success: false, error: 'Error al subir el expediente.' });
  }
});

// Endpoint de eliminación atómica exclusivo para Director Operativo
router.delete('/:id', verificarToken, async (req, res) => {
  try {
    const idEmpleadoBruto = req.usuario ? (req.usuario.id_employee || req.usuario.id || req.usuario.userId) : null;
    const idEmpleadoToken = parseInt(idEmpleadoBruto, 10);

    if (!Number.isInteger(idEmpleadoToken) || idEmpleadoToken <= 0) {
      return res.status(401).json({
        success: false,
        error: '⛔ No se pudo verificar tu identidad de empleado en la sesión.'
      });
    }

    const idVacacion = parseInt(req.params.id, 10);
    if (!Number.isInteger(idVacacion) || idVacacion <= 0) {
      return res.status(400).json({ success: false, error: 'ID de vacación inválido.' });
    }

    // Consultar la solicitud para verificar propiedad y estado actual antes de borrar
    const [filas] = await pool.query(
      'SELECT id_vacacion, id_employee, estado, estado_jefe, estado_director, documento_firmado_url FROM vacaciones WHERE id_vacacion = ? LIMIT 1',
      [idVacacion]
    );

    if (filas.length === 0) {
      return res.status(404).json({ success: false, error: 'El registro de vacaciones no existe o ya fue eliminado.' });
    }

    const vacacion = filas[0];

    // Ciberseguridad: Ningún otro empleado (ni jefes ni administradores) puede eliminar una solicitud ajena
    if (Number(vacacion.id_employee) !== idEmpleadoToken) {
      return res.status(403).json({
        success: false,
        error: '⛔ Acción denegada. Solo el empleado que registró esta solicitud puede eliminarla.'
      });
    }

    // Integridad de datos: No permitir borrar solicitudes ya aprobadas/autorizadas o con expediente firmado
    const estGlobal = String(vacacion.estado || 'pendiente').toLowerCase().trim();
    const estJefe = String(vacacion.estado_jefe || 'pendiente').toLowerCase().trim();
    const estDir = String(vacacion.estado_director || 'pendiente').toLowerCase().trim();

    const yaFueProcesada = (
      ['aprobada', 'autorizada'].includes(estGlobal) ||
      ['aprobada', 'autorizada'].includes(estJefe) ||
      ['aprobada', 'autorizada'].includes(estDir) ||
      Boolean(vacacion.documento_firmado_url)
    );

    if (yaFueProcesada) {
      return res.status(409).json({
        success: false,
        error: '🔒 No puedes eliminar esta solicitud porque ya cuenta con autorización o expediente archivado.'
      });
    }

    const [result] = await pool.query(
      'DELETE FROM vacaciones WHERE id_vacacion = ? AND id_employee = ?',
      [idVacacion, idEmpleadoToken]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, error: 'No se pudo eliminar el registro de vacaciones.' });
    }

    res.json({
      success: true,
      message: '🗑️ Tu solicitud de vacaciones ha sido eliminada correctamente.'
    });

  } catch (error) {
    console.error('❌ Error al eliminar vacación:', error);
    res.status(500).json({ success: false, error: 'Error interno del servidor al eliminar la vacación.' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Reglamento punto 23, segunda entrega: el Residente de obra entrega su Excel (Gantt y volúmenes)
// y su plan de delegación ACTUALIZADOS a más tardar 2 días hábiles antes de salir, antes de las 9:00.
// ─────────────────────────────────────────────────────────────────────────────

// Fechas clave de la entrega previa para una vacación que inicia en `fechaInicio`
function calendarioEntregaSalida(fechaInicio) {
  return {
    limite: restarDiasHabiles(fechaInicio, DIAS_LIMITE_ENTREGA_SALIDA),
    recordatorios: DIAS_RECORDATORIOS_SALIDA.map(n => ({ dias: n, fecha: restarDiasHabiles(fechaInicio, n) }))
  };
}

// Solo aplica a vacaciones cuya fecha límite cae dentro de la vigencia del reglamento
const aplicaEntregaSalida = (fechaInicio) => calendarioEntregaSalida(fechaInicio).limite >= VIGENCIA_ANTICIPACION;

async function buscarVacacionDeResidente(idVacacion) {
  const [filas] = await pool.query(`
    SELECT v.id_vacacion, v.id_employee, v.estado, v.dias_tomados,
           DATE_FORMAT(v.fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
           DATE_FORMAT(v.fecha_fin, '%Y-%m-%d') AS fecha_fin,
           e.job_title, e.email,
           TRIM(CONCAT(COALESCE(e.name, ''), ' ', COALESCE(e.last_name, ''))) AS nombre
    FROM vacaciones v
    INNER JOIN employees e ON e.id_employee = v.id_employee
    WHERE v.id_vacacion = ? LIMIT 1
  `, [idVacacion]);
  return filas[0] || null;
}

async function ultimaEntregaSalida(idVacacion) {
  const [filas] = await pool.query(`
    SELECT DATE_FORMAT(creado_en, '%Y-%m-%d %H:%i') AS creado_en
    FROM eventos WHERE modulo = 'vacaciones' AND id_registro = ? AND evento = ?
    ORDER BY creado_en DESC LIMIT 1
  `, [idVacacion, EVENTO_ENTREGA_SALIDA]);
  return filas[0] ? filas[0].creado_en : null;
}

// Valida que quien abre la entrega sea el dueño, Residente de obra, y que la vacación esté aprobada
async function validarAccesoEntregaSalida(req, res) {
  const idSesion = parseInt(req.usuario && (req.usuario.id_employee || req.usuario.id || req.usuario.userId), 10);
  const idVacacion = parseInt(req.params.id, 10);
  if (!Number.isInteger(idVacacion) || idVacacion <= 0) {
    res.status(400).json({ success: false, error: 'Solicitud inválida.' });
    return null;
  }
  const vac = await buscarVacacionDeResidente(idVacacion);
  // Misma respuesta si no existe o si es de otra persona: no revelamos solicitudes ajenas
  if (!vac || vac.id_employee !== idSesion) {
    res.status(404).json({ success: false, error: 'No encontramos esa solicitud de vacaciones entre las tuyas.' });
    return null;
  }
  if (normalizarTexto(vac.job_title) !== PUESTO_RESIDENTE_OBRA) {
    res.status(403).json({ success: false, error: 'La entrega previa a vacaciones aplica solo a Residentes de obra.' });
    return null;
  }
  if (vac.estado !== 'aprobada') {
    res.status(409).json({ success: false, error: 'La entrega se habilita cuando tus vacaciones estén aprobadas por tu jefe y por Dirección.' });
    return null;
  }
  return vac;
}

// GET /:id/entrega-salida → datos para la pantalla de entrega
router.get('/:id/entrega-salida', verificarToken, async (req, res) => {
  try {
    const vac = await validarAccesoEntregaSalida(req, res);
    if (!vac) return;
    const { limite } = calendarioEntregaSalida(vac.fecha_inicio);
    res.json({
      success: true,
      nombre: vac.nombre,
      fecha_inicio: vac.fecha_inicio,
      fecha_fin: vac.fecha_fin,
      dias: vac.dias_tomados,
      fecha_limite: limite,
      hora_limite: HORA_LIMITE_ENTREGA_SALIDA,
      entregado_en: await ultimaEntregaSalida(vac.id_vacacion),
      abierta: hoyEnMexico() < vac.fecha_inicio
    });
  } catch (error) {
    console.error('❌ Error consultando la entrega previa a vacaciones:', error);
    res.status(500).json({ success: false, error: 'Error interno al consultar la entrega.' });
  }
});

// POST /:id/entrega-salida → recibe el Excel y el plan actualizados y los envía a Subdirección y Dirección
router.post('/:id/entrega-salida', verificarToken, recibirAnexosObra, async (req, res) => {
  try {
    const vac = await validarAccesoEntregaSalida(req, res);
    if (!vac) return;
    if (hoyEnMexico() >= vac.fecha_inicio) {
      return res.status(409).json({ success: false, error: 'Tus vacaciones ya iniciaron: la entrega previa se cerró.' });
    }
    const excel = req.files && req.files.excel_obra ? req.files.excel_obra[0] : null;
    const plan = req.files && req.files.plan_delegacion ? req.files.plan_delegacion[0] : null;
    if (!tipoArchivoValido(excel, EXTENSIONES_EXCEL)) {
      return res.status(400).json({ success: false, error: 'Anexa el Excel actualizado del programa de obra (.xlsx, .xlsm o .xls).' });
    }
    if (!tipoArchivoValido(plan, EXTENSIONES_PLAN)) {
      return res.status(400).json({ success: false, error: 'Anexa tu plan de delegación actualizado (Word o PDF).' });
    }

    const { limite } = calendarioEntregaSalida(vac.fecha_inicio);
    const ahora = horaEnMexico();
    const fueraDeTiempo = hoyEnMexico() > limite || (hoyEnMexico() === limite && ahora >= HORA_LIMITE_ENTREGA_SALIDA);

    // Se espera el envío: el residente debe saber si sus archivos de verdad llegaron
    await enviarAnexosObra({
      idVacacion: vac.id_vacacion,
      idEmpleado: vac.id_employee,
      nombreEmpleado: vac.nombre || `Empleado ID #${vac.id_employee}`,
      fechaInicio: vac.fecha_inicio,
      fechaFin: vac.fecha_fin,
      dias: vac.dias_tomados,
      excel,
      plan,
      momento: 'salida',
      detalleExtra: fueraDeTiempo ? `Entrega fuera de tiempo (límite: ${limite} antes de las ${HORA_LIMITE_ENTREGA_SALIDA})` : ''
    });

    res.status(201).json({
      success: true,
      fuera_de_tiempo: fueraDeTiempo,
      message: fueraDeTiempo
        ? '📨 Entrega recibida y enviada a Subdirección de Obra y Dirección Operativa (fuera de tiempo).'
        : '✅ Entrega recibida y enviada a Subdirección de Obra y Dirección Operativa. ¡Buenas vacaciones!'
    });
  } catch (error) {
    console.error('❌ Error en la entrega previa a vacaciones:', error);
    res.status(500).json({ success: false, error: 'No se pudo completar la entrega. Intenta de nuevo; si persiste, avisa a Sistemas.' });
  }
});

// Correos a quienes reciben los archivos de obra (Subdirector de Obra y Director Operativo)
async function correosReceptoresObra() {
  const [filas] = await pool.query(
    `SELECT email FROM employees WHERE job_title IN (?) AND email IS NOT NULL AND email != ''`,
    [PUESTOS_RECIBEN_EXCEL_OBRA]
  );
  return filas.map(f => f.email);
}

const plantillaCorreo = (titulo, cuerpo, color = '#2563eb') => `
  <div style="font-family: Arial, sans-serif; color: #1e293b; max-width: 600px; padding: 20px; border: 1px solid #cbd5e1; border-radius: 8px;">
    <h2 style="color: ${color}; margin-top: 0;">${titulo}</h2>
    ${cuerpo}
    <p style="font-size: 12px; color: #64748b;">Mensaje automático del ERP MODISA.</p>
  </div>`;

/**
 * Tarea diaria (días hábiles, 9:15 hora México): recordatorios 5 y 3 días hábiles antes de salir
 * y, si a la fecha límite (2 días hábiles antes, 9:00) no hay entrega, incidencia automática.
 * Idempotente: cada aviso deja un evento en la bitácora y no se repite. `hoy` permite probarla
 * con fechas simuladas.
 */
async function revisarEntregasSalidaVacaciones({ hoy = hoyEnMexico(), hora = horaEnMexico() } = {}) {
  const resumen = { recordatorios: 0, incidencias: 0 };
  // Solo vacaciones aprobadas que aún no inician, de Residentes de obra
  const [vacaciones] = await pool.query(`
    SELECT v.id_vacacion FROM vacaciones v
    INNER JOIN employees e ON e.id_employee = v.id_employee
    WHERE v.estado = 'aprobada' AND v.fecha_inicio > ?
  `, [hoy]);

  for (const { id_vacacion: idVacacion } of vacaciones) {
    try {
      const vac = await buscarVacacionDeResidente(idVacacion);
      if (!vac || normalizarTexto(vac.job_title) !== PUESTO_RESIDENTE_OBRA) continue;
      if (!aplicaEntregaSalida(vac.fecha_inicio)) continue;
      if (await ultimaEntregaSalida(idVacacion)) continue; // ya entregó: nada que hacer

      const { limite, recordatorios } = calendarioEntregaSalida(vac.fecha_inicio);
      const [hechos] = await pool.query(
        `SELECT evento FROM eventos
         WHERE modulo = 'vacaciones' AND id_registro = ? AND (evento LIKE 'recordatorio_salida_%' OR evento = ?)`,
        [idVacacion, EVENTO_INCIDENCIA_SALIDA]
      );
      const yaHecho = new Set(hechos.map(h => h.evento));
      const enlace = `${URL_ERP}/Residentes/entrega_salida.html?id=${idVacacion}`;
      const nombre = vac.nombre || `Empleado ID #${vac.id_employee}`;

      const limiteVencido = hoy > limite || (hoy === limite && hora >= HORA_LIMITE_ENTREGA_SALIDA);
      if (limiteVencido) {
        if (yaHecho.has(EVENTO_INCIDENCIA_SALIDA)) continue;
        // Justo: si la aprobación llegó el día límite o después, el residente no tuvo tiempo de entregar
        const [aprob] = await pool.query(`
          SELECT DATE_FORMAT(MAX(creado_en), '%Y-%m-%d') AS fecha FROM eventos
          WHERE modulo = 'vacaciones' AND id_registro = ? AND evento IN ('autorizada_jefe', 'autorizada_director')
        `, [idVacacion]);
        if (aprob[0] && aprob[0].fecha && aprob[0].fecha >= limite) continue;
        const descripcion = `No entregó el Gantt/volúmenes y el plan de delegación actualizados antes de sus vacaciones ` +
          `del ${vac.fecha_inicio} al ${vac.fecha_fin} (límite: ${limite} antes de las ${HORA_LIMITE_ENTREGA_SALIDA}).`;
        const [r] = await pool.query(`
          INSERT INTO incidencias (id_employee, tipo, origen, estado, fecha, descripcion, modulo, id_registro)
          VALUES (?, 'gantt_no_entregado', 'automatica', 'propuesta', ?, ?, 'vacaciones', ?)
        `, [vac.id_employee, limite, descripcion, idVacacion]);
        await registrarEvento({ modulo: 'vacaciones', idRegistro: idVacacion, evento: EVENTO_INCIDENCIA_SALIDA, idEmployee: vac.id_employee, detalle: `incidencia #${r.insertId}` });
        await registrarEvento({ modulo: 'incidencias', idRegistro: r.insertId, evento: 'registrada_automatica', idEmployee: vac.id_employee, detalle: 'entrega previa a vacaciones' });
        resumen.incidencias++;

        const fechasTexto = `del <strong>${escapeHTMLCorreo(vac.fecha_inicio)}</strong> al <strong>${escapeHTMLCorreo(vac.fecha_fin)}</strong>`;
        if (vac.email) {
          await enviarCorreoGmail({
            to: vac.email,
            subject: 'Entrega previa a vacaciones no recibida - incidencia registrada',
            idVacacion,
            html: plantillaCorreo('Entrega previa a vacaciones no recibida', `
              <p style="font-size: 14px;">Hola ${escapeHTMLCorreo(nombre)},</p>
              <p style="font-size: 14px;">No recibimos tu Gantt/volúmenes de obra y tu plan de delegación actualizados antes de la fecha límite (${escapeHTMLCorreo(limite)}, ${HORA_LIMITE_ENTREGA_SALIDA} h) para tus vacaciones ${fechasTexto}.</p>
              <p style="font-size: 14px;">Se registró una incidencia <strong>pendiente de revisión</strong>. Puedes justificarla en el ERP, y aún puedes hacer la entrega aquí (inicia sesión): <a href="${enlace}">Entregar archivos</a>.</p>`, '#b91c1c')
          });
        }
        for (const to of await correosReceptoresObra()) {
          await enviarCorreoGmail({
            to,
            subject: `Sin entrega previa a vacaciones - ${nombre}`,
            idVacacion,
            html: plantillaCorreo('Entrega previa a vacaciones no recibida', `
              <p style="font-size: 14px;">Buen día,</p>
              <p style="font-size: 14px;">El Residente de obra <strong>${escapeHTMLCorreo(nombre)}</strong> no entregó su Gantt/volúmenes de obra ni su plan de delegación actualizados antes de la fecha límite (${escapeHTMLCorreo(limite)}, ${HORA_LIMITE_ENTREGA_SALIDA} h). Sus vacaciones son ${fechasTexto}.</p>
              <p style="font-size: 14px;">Se registró una incidencia automática pendiente de revisión en el módulo de Incidencias.</p>`, '#b91c1c')
          });
        }
        continue;
      }

      // Antes de la fecha límite: el recordatorio más reciente que ya toca y que no se ha enviado
      const toca = recordatorios
        .filter(r => hoy >= r.fecha)
        .sort((a, b) => a.dias - b.dias)[0];
      if (!toca) continue;
      const evento = `recordatorio_salida_${toca.dias}`;
      if (yaHecho.has(evento)) continue;
      // Si el de 3 días ya salió, no mandamos el de 5 atrasado
      if (DIAS_RECORDATORIOS_SALIDA.some(d => d < toca.dias && yaHecho.has(`recordatorio_salida_${d}`))) continue;

      if (vac.email) {
        await enviarCorreoGmail({
          to: vac.email,
          subject: `Recordatorio: entrega previa a tus vacaciones (límite ${limite})`,
          idVacacion,
          html: plantillaCorreo('Recordatorio de entrega previa a vacaciones', `
            <p style="font-size: 14px;">Hola ${escapeHTMLCorreo(nombre)},</p>
            <p style="font-size: 14px;">Tus vacaciones del <strong>${escapeHTMLCorreo(vac.fecha_inicio)}</strong> al <strong>${escapeHTMLCorreo(vac.fecha_fin)}</strong> se acercan. Según el reglamento (punto 23), antes de salir debes entregar actualizados:</p>
            <ul style="font-size: 14px;">
              <li>Tu Excel del programa de obra (Gantt y volúmenes de obra).</li>
              <li>Tu plan de delegación (a quién dejas encargado).</li>
            </ul>
            <p style="font-size: 14px;"><strong>Fecha límite: ${escapeHTMLCorreo(limite)} antes de las ${HORA_LIMITE_ENTREGA_SALIDA} h.</strong> Si no se recibe, se registra una incidencia.</p>
            <p style="font-size: 14px;"><a href="${enlace}" style="display:inline-block; padding:10px 16px; background:#2563eb; color:#fff; border-radius:6px; text-decoration:none; font-weight:bold;">Entregar mis archivos</a></p>
            <p style="font-size: 12px; color: #64748b;">El enlace te pedirá iniciar sesión en el ERP.</p>`)
        });
      }
      await registrarEvento({ modulo: 'vacaciones', idRegistro: idVacacion, evento, idEmployee: vac.id_employee, detalle: `limite ${limite}` });
      resumen.recordatorios++;
    } catch (err) {
      console.error(`❌ Entrega previa a vacaciones (#${idVacacion}):`, err.message);
    }
  }
  return resumen;
}

module.exports = router;
module.exports.revisarEntregasSalidaVacaciones = revisarEntregasSalidaVacaciones;