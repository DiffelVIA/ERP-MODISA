const express = require('express');
const router = express.Router();
const fs = require('fs');
const pool = require('../config/db');
const upload = require('../middlewares/uploads');
const { subirArchivoADrive } = require('../services/drive');
const { verificarToken } = require('../middlewares/authMiddleware');
const { notificarModificacionContrato } = require('../services/whatsapp');

const { gmail } = require('../config/google');

const esIdEnteroPositivo = (valor) => /^\d+$/.test(String(valor || '').trim()) && Number(valor) > 0;

const normalizarRolContrato = (rol) => {
  if (!rol) return '';
  return String(rol)
    .replace(/Ã±/g, 'n')
    .replace(/Ã‘/g, 'n')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const esGerenteDiseno = (rolNormalizado) => {
  if (!rolNormalizado) return false;
  return rolNormalizado === 'gerente de diseno'
    || rolNormalizado === 'gerente diseno'
    || (rolNormalizado.includes('gerente') && rolNormalizado.includes('diseno'));
};

async function enviarCorreoRechazoDireccion(idContrato, comentarioRechazo) {
  try {
    const sqlContrato = `
      SELECT 
        c.contract_key,
        c.supplier,
        COALESCE(p.project_name, 'Sin Proyecto') AS project_name,
        e_proj.email AS email_residente_proyecto,
        e_contr.email AS email_residente_contrato
      FROM contracts c
      LEFT JOIN projects p ON c.id_project = p.id_project
      LEFT JOIN employees e_proj ON p.id_user = e_proj.id_employee
      LEFT JOIN employees e_contr ON c.id_employee = e_contr.id_employee
      WHERE c.id_contract = ?
    `;

    const [rowsContrato] = await pool.query(sqlContrato, [idContrato]);
    if (rowsContrato.length === 0) return;

    const datosContrato = rowsContrato[0];

    const sqlCostos = `
      SELECT email 
      FROM employees 
      WHERE LOWER(TRIM(job_title)) LIKE '%costos%' 
         OR LOWER(TRIM(job_title)) LIKE '%gerente de costos%'
    `;

    const [rowsCostos] = await pool.query(sqlCostos);

    const correosDestino = new Set();

    if (datosContrato.email_residente_proyecto && datosContrato.email_residente_proyecto.includes('@')) {
      correosDestino.add(datosContrato.email_residente_proyecto.trim());
    }

    if (datosContrato.email_residente_contrato && datosContrato.email_residente_contrato.includes('@')) {
      correosDestino.add(datosContrato.email_residente_contrato.trim());
    }

    rowsCostos.forEach(emp => {
      if (emp.email && emp.email.includes('@')) {
        correosDestino.add(emp.email.trim());
      }
    });

    if (correosDestino.size === 0) {
      correosDestino.add('dvillalva@modisa.com.mx');
    }

    const listaDestinatarios = Array.from(correosDestino).join(', ');
    const asunto = `🚨 Contrato Rechazado: ${datosContrato.contract_key || '---'} (${datosContrato.project_name})`;

    const htmlContent = `
      <div style="font-family: Arial, sans-serif; background-color: #f8fafc; padding: 20px; color: #1e293b;">
          <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 6px rgba(0,0,0,0.05); border: 1px solid #e2e8f0;">
              <div style="padding: 24px;">
                  <h2 style="color: #dc2626; font-size: 18px; margin-top: 0;">⚠️ Contrato Rechazado</h2>
                  <p style="font-size: 14px; line-height: 1.5; color: #475569;">
                      Se ha actualizado el estado de la siguiente solicitud de contrato, revisa los comentarios:
                  </p>
                  <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 14px;">
                      <tr style="background-color: #f1f5f9;">
                          <td style="padding: 10px; border: 1px solid #cbd5e1; font-weight: bold; width: 40%;">Clave de Contrato:</td>
                          <td style="padding: 10px; border: 1px solid #cbd5e1;">${datosContrato.contract_key || '---'}</td>
                      </tr>
                      <tr>
                          <td style="padding: 10px; border: 1px solid #cbd5e1; font-weight: bold;">Proyecto:</td>
                          <td style="padding: 10px; border: 1px solid #cbd5e1;">${datosContrato.project_name}</td>
                      </tr>
                      <tr style="background-color: #f1f5f9;">
                          <td style="padding: 10px; border: 1px solid #cbd5e1; font-weight: bold;">Proveedor:</td>
                          <td style="padding: 10px; border: 1px solid #cbd5e1;">${datosContrato.supplier || '---'}</td>
                      </tr>
                  </table>

                  <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 15px; margin: 20px 0; border-radius: 0 4px 4px 0;">
                      <strong style="color: #991b1b; display: block; margin-bottom: 5px;">Comentarios:</strong>
                      <p style="margin: 0; color: #7f1d1d; font-size: 14px; white-space: pre-wrap;">${comentarioRechazo || 'Sin comentarios registrados.'}</p>
                  </div>

                  <p style="font-size: 12px; color: #94a3b8; margin-top: 30px; text-align: center;">
                      Este es un mensaje automático generado por el ERP MODISA, no contestar.
                  </p>
              </div>
          </div>
      </div>
    `;

    const utf8Subject = `=?utf-8?B?${Buffer.from(asunto).toString('base64')}?=`;
    const messageParts = [
      `To: ${listaDestinatarios}`,
      'Content-Type: text/html; charset=utf-8',
      'MIME-Version: 1.0',
      `Subject: ${utf8Subject}`,
      '',
      htmlContent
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
    console.log(`✉️ Correo de rechazo enviado vía Gmail API a: ${listaDestinatarios}`);
  } catch (err) {
    console.error('❌ Error al enviarle correo al Residente/Costos mediante Gmail API:', err);
  }
}

router.post('/', verificarToken, upload.single('pdfFile'), async (req, res) => {
    const usuarioSesion = req.usuario || {};
    const userRol = usuarioSesion.rol || req.headers['x-user-rol'];
    const rolNormalizado = normalizarRolContrato(userRol);

    const pdfFile = req.file;

    const limpiarArchivoTemporal = () => {
        if (pdfFile && pdfFile.path && fs.existsSync(pdfFile.path)) {
            try {
                fs.unlinkSync(pdfFile.path);
            } catch (e) {}
        }
    };

    const rolesPermitidos = ['residente de obra', 'director operativo', 'compras', 'gerente de costos'];
    if (!rolNormalizado || !rolesPermitidos.includes(rolNormalizado)) {
        limpiarArchivoTemporal();
        return res.status(403).json({ 
            success: false, 
            error: "⛔ Acceso denegado: Solo usuarios con rol de 'Residente de Obra' pueden registrar contratos." 
        }); 
    }

    if (!pdfFile) {
        return res.status(400).json({
            success: false,
            error: "⚠️ Debe adjuntar el archivo PDF del contrato."
        });
    }

    const {
        id_project,
        id_project_category, 
        contract_key,
        Concept,
        supplier,
        id_employee,
        start_date,
        end_date,
        total_amount
    } = req.body;

    if (!id_project || !contract_key || !supplier) {
        limpiarArchivoTemporal();
        return res.status(400).json({
            success: false,
            error: "⚠️ El proyecto, clave de contrato y proveedor son obligatorios."
        });
    }

    let urlDriveContrato = null;

    try {
        const ID_CARPETA_CONTRATOS_DRIVE = '1fh2e0QGmXYrwx5GoHJHmi058FP30B_q1';
        console.log("📤 Subiendo PDF de contrato a Google Drive...");

        urlDriveContrato = await subirArchivoADrive(pdfFile, ID_CARPETA_CONTRATOS_DRIVE);
        console.log("🔗 Enlace de Contrato generado exitosamente:", urlDriveContrato);

    } catch (errDrive) {
        limpiarArchivoTemporal();
        console.error("❌ Error al subir PDF del contrato a Google Drive:", errDrive.message);
        return res.status(500).json({
            success: false,
            error: "Fallo al almacenar el PDF del contrato en Google Drive."
        });
    }

    try {
        const sql = `
            INSERT INTO contracts 
                (id_project, id_project_category, contract_key, supplier, id_employee, Concept, start_date, end_date, total_amount, contract_file_url, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pendiente')
        `;

        const empleadoAsignado = id_employee || usuarioSesion.id_employee || null;

        const [resultado] = await pool.query(sql, [
            id_project,
            id_project_category || null, 
            String(contract_key).trim(),
            String(supplier).trim(),
            empleadoAsignado,
            Concept || null, 
            start_date || null,
            end_date || null,
            total_amount || 0,
            urlDriveContrato,
        ]);

        res.status(201).json({ 
            success: true, 
            message: "🎉 Contrato guardado en la base de datos exitosamente.",
            insertId: resultado.insertId 
        });

    } catch (error) {
        console.error("❌ Error en MySQL al insertar contrato:", error);
        res.status(500).json({ 
            success: false, 
            error: "No se pudo guardar el registro en la base de datos."
        });
    } finally {
        limpiarArchivoTemporal();
    }
});

router.get('/', verificarToken, async (req, res) => {
    try {
        const usuarioSesion = req.usuario;
        const userRol = normalizarRolContrato(usuarioSesion && usuarioSesion.rol);
        const employeeId = usuarioSesion
            ? (usuarioSesion.id_employee || usuarioSesion.id_user || null)
            : null;

        if (!userRol) {
            return res.status(403).json({ error: "⛔ Acceso denegado: Rol de sesión no válido." });
        }

        const rolesGlobales = [
            'director operativo',
            'subdirector de obra',
            'gerente administracion',
            'gerente de administracion',
            'compras',
            'gerente de costos',
            'costos',
            'director general',
            'gerente de diseno',
            'gerente diseno'
        ];

        const esRolGlobal = rolesGlobales.includes(userRol) || esGerenteDiseno(userRol);

        let sql = `
            SELECT 
                c.id_contract,
                c.contract_key,
                c.supplier,
                c.Concept,
                c.start_date,
                c.end_date,
                c.total_amount,
                c.contract_file_url,
                c.estado_costos,     
                c.comentarios_costos,
                c.status_direccion,  
                c.comentarios_direccion,
                c.comentarios_administracion,
                c.firma,
                COALESCE(p.project_name, 'Sin Proyecto') AS project_name,
                COALESCE(pc.grupo, '---') AS grupo,
                COALESCE(pc.categoria, '---') AS categoria,
                COALESCE(pc.subcategoria, '---') AS subcategoria,
                COALESCE(pc.contratos, 0) AS contratos_aut,
                CASE 
                    WHEN LOWER(TRIM(c.status)) = 'rechazado' OR LOWER(TRIM(c.status_direccion)) = 'rechazado' OR LOWER(TRIM(c.estado_costos)) = 'rechazado' THEN 'Rechazado'
                    
                    WHEN c.total_amount > 0 AND (
                        SELECT IFNULL(SUM(IFNULL(pod_sub.monto_pagado, 0)), 0)
                        FROM payment_order_details pod_sub
                        INNER JOIN payment_orders po_sub ON po_sub.id_payment_order = pod_sub.id_payment_order
                        WHERE pod_sub.id_contract = c.id_contract
                    ) >= c.total_amount THEN 'Pagado'
                    
                    ELSE 'Pendiente'
                END AS status,

                IFNULL((
                    SELECT SUM(IFNULL(pod_sub.monto_pagado, 0))
                    FROM payment_order_details pod_sub
                    INNER JOIN payment_orders po_sub ON po_sub.id_payment_order = pod_sub.id_payment_order
                    WHERE pod_sub.id_contract = c.id_contract
                ), 0) AS monto_pagado
            FROM contracts c
            LEFT JOIN projects p ON c.id_project = p.id_project
            LEFT JOIN project_categories pc ON c.id_project_category = pc.id_project_category
        `;
        
        const queryParams = [];

        if (!esRolGlobal) {
            if (!employeeId) {
                return res.json([]);
            }
            sql += ` WHERE (p.id_user = ? OR c.id_employee = ?)`;
            queryParams.push(employeeId, employeeId);
        }

        sql += ` ORDER BY c.id_contract DESC`;

        const [rows] = await pool.query(sql, queryParams);
        res.json(rows); 

    } catch (error) {
        console.error("❌ Error crítico al obtener contratos con relaciones:", error);
        res.status(500).json({ error: "Error en la base de datos al realizar los cruces de contratos." });
    }
});

router.put('/:id/actualizar-control', verificarToken, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ error: "Identificador de contrato no válido." });
    }

    const usuarioSesion = req.usuario;
    const userRol = normalizarRolContrato(usuarioSesion && usuarioSesion.rol);

    if (esGerenteDiseno(userRol)) {
        return res.status(403).json({ error: "⛔ Acceso denegado: Tu perfil tiene permisos exclusivamente de consulta." });
    }

    let { 
        status, 
        estado_costos, 
        status_direccion, 
        firma, 
        total_amount, 
        comentarios_costos,
        comentarios_direccion,
        comentarios_administracion
    } = req.body;

    const esCostos = userRol.includes('costos');
    const esDireccion = userRol.includes('director operativo');
    const esCompras = userRol.includes('compras') || (userRol.includes('gerente') && userRol.includes('administrac'));

    if (!esCostos && !esDireccion && !esCompras) {
        return res.status(403).json({ error: "⛔ Acceso denegado: No cuentas con permisos para modificar el control de contratos." });
    }

    try {
        const [contratoExistente] = await pool.query(
            `SELECT c.contract_key, c.comentarios_costos, c.comentarios_direccion, c.comentarios_administracion, c.total_amount, p.whatsapp_group_jid
             FROM contracts c
             LEFT JOIN projects p ON c.id_project = p.id_project
             WHERE c.id_contract = ?`,
            [id]
        );

        if (contratoExistente.length === 0) {
            return res.status(404).json({ error: "No se encontró el contrato especificado." });
        }

        const datosActuales = contratoExistente[0];
        const montoAnterior = Number(datosActuales.total_amount || 0);

        if (comentarios_costos !== undefined && comentarios_costos !== datosActuales.comentarios_costos && !esCostos) {
            return res.status(403).json({ error: "⛔ Acceso denegado: Solo el área de Costos puede editar sus comentarios." });
        }

        if (comentarios_direccion !== undefined && comentarios_direccion !== datosActuales.comentarios_direccion && !esDireccion) {
            return res.status(403).json({ error: "⛔ Acceso denegado: Solo el Director Operativo puede editar sus comentarios." });
        }

        if (comentarios_administracion !== undefined && comentarios_administracion !== datosActuales.comentarios_administracion && !esCompras) {
            return res.status(403).json({ error: "⛔ Acceso denegado: Solo Compras / Administración pueden editar sus comentarios." });
        }

        let nuevoTotal = montoAnterior;
        if (total_amount !== undefined && total_amount !== null) {
            const totalParseado = Number(total_amount);
            if (!Number.isFinite(totalParseado) || totalParseado < 0) {
                return res.status(400).json({ error: "⚠️ El monto del contrato no es válido." });
            }
            if (totalParseado !== montoAnterior && !esCostos) {
                return res.status(403).json({ error: "⛔ Acceso denegado: Solo el área de Costos puede modificar el monto del contrato." });
            }
            nuevoTotal = totalParseado;
        }

        const comentarioCostosValido = esCostos ? (comentarios_costos !== undefined ? comentarios_costos : datosActuales.comentarios_costos) : datosActuales.comentarios_costos;
        const comentarioDireccionValido = esDireccion ? (comentarios_direccion !== undefined ? comentarios_direccion : datosActuales.comentarios_direccion) : datosActuales.comentarios_direccion;
        const comentarioAdministracionValido = esCompras ? (comentarios_administracion !== undefined ? comentarios_administracion : datosActuales.comentarios_administracion) : datosActuales.comentarios_administracion;

        let fueRechazadoPorDireccion = false;

        if (status_direccion === 'Rechazado') {
            estado_costos = 'Rechazado';
            firma = 'Pendiente';
            status = 'Rechazado';
            fueRechazadoPorDireccion = true;
        } 
        else if (estado_costos === 'Rechazado') {
            status = 'Rechazado';
        }

        const estadoPagoValido = status ? (status.charAt(0).toUpperCase() + status.slice(1).toLowerCase()) : 'Pendiente';
        const estadoCostosValido = estado_costos || 'Pendiente';
        const statusDireccionValido = status_direccion || 'Pendiente';
        const firmaValida = firma || 'Pendiente';

        const sql = `
            UPDATE contracts 
            SET status = ?, estado_costos = ?, status_direccion = ?, firma = ?, total_amount = ?, comentarios_costos = ?, comentarios_direccion = ?, comentarios_administracion = ?
            WHERE id_contract = ?
        `;
        
        await pool.query(sql, [
            estadoPagoValido, 
            estadoCostosValido, 
            statusDireccionValido, 
            firmaValida, 
            nuevoTotal,
            comentarioCostosValido,
            comentarioDireccionValido,
            comentarioAdministracionValido,
            id
        ]);

        if (fueRechazadoPorDireccion) {
            await enviarCorreoRechazoDireccion(id, comentarioDireccionValido);
        }

        if (montoAnterior !== nuevoTotal) {
            const clave = datosActuales.contract_key || `ID #${id}`;
            const targetGroupJid = datosActuales.whatsapp_group_jid;
            await notificarModificacionContrato(clave, targetGroupJid, {
                tipo: 'monto',
                valorAnterior: montoAnterior,
                valorNuevo: nuevoTotal
            });
        }

        res.json({ success: true, message: "Control del contrato actualizado con éxito." });
    } catch (error) {
        console.error("❌ Error crítico en MySQL al auto-guardar contrato:", error);
        res.status(500).json({ error: "Error interno del servidor al actualizar registro." });
    }
});

router.put('/:id/actualizar-url', verificarToken, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ success: false, error: "Identificador de contrato no válido." });
    }

    const usuarioSesion = req.usuario;
    const { contract_file_url } = req.body;

    const userRol = normalizarRolContrato(usuarioSesion && usuarioSesion.rol);

    if (esGerenteDiseno(userRol)) {
        return res.status(403).json({
            success: false,
            error: "⛔ Acceso denegado: Tu perfil tiene permisos exclusivamente de consulta."
        });
    }

    const esCostos = userRol.includes('costos');
    if (!esCostos) {
        return res.status(403).json({
            success: false,
            error: "⛔ Acceso denegado: Solo el área de Costos puede editar el enlace del contrato."
        });
    }

    const urlLimpia = contract_file_url ? String(contract_file_url).trim() : '';
    if (!urlLimpia || urlLimpia.length > 255 || !/^https?:\/\/\S+$/i.test(urlLimpia)) {
        return res.status(400).json({
            success: false,
            error: "⚠️ Proporciona una URL válida (http:// o https://) de máximo 255 caracteres."
        });
    }

    try {
        const [contratoPrevio] = await pool.query(
            `SELECT c.contract_key, c.contract_file_url, p.whatsapp_group_jid 
             FROM contracts c
             LEFT JOIN projects p ON c.id_project = p.id_project
             WHERE c.id_contract = ?`,
            [id]
        );

        if (contratoPrevio.length === 0) {
            return res.status(404).json({ success: false, error: "No se encontró el contrato especificado." });
        }

        const urlAnterior = contratoPrevio[0].contract_file_url ? String(contratoPrevio[0].contract_file_url).trim() : '';

        const sql = `UPDATE contracts SET contract_file_url = ? WHERE id_contract = ?`;
        const [result] = await pool.query(sql, [urlLimpia, id]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ success: false, error: "No se encontró el contrato especificado." });
        }

        if (urlAnterior !== urlLimpia) {
            const clave = contratoPrevio[0].contract_key || `ID #${id}`;
            const targetGroupJid = contratoPrevio[0].whatsapp_group_jid;
            await notificarModificacionContrato(clave, targetGroupJid, {
                tipo: 'enlace'
            });
        }
        
        res.json({ success: true, message: "Contrato Actualizado con éxito." });    
    } catch (error) {
        console.error("Error al actualizar la URL del contrato:", error);
        res.status(500).json({ success: false, error: "Error interno del servidor al actualizar la URL del contrato." });
    }
});

router.get('/:id/saldo', verificarToken, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ error: "Identificador de contrato no válido." });
    }

    try {
        const [contrato] = await pool.query(
            `SELECT id_contract, total_amount FROM contracts WHERE id_contract = ?`, 
            [id]
        );

        if (contrato.length === 0) {
            return res.status(404).json({ error: "Contrato no encontrado" });
        }

        const [acumuladoBD] = await pool.query(
            `SELECT IFNULL(SUM(amount), 0) AS monto_solicitado_total 
             FROM payment_order_details 
             WHERE id_contract = ? AND LOWER(TRIM(IFNULL(status, ''))) != 'rechazado'`,
            [id]
        );

        res.json({
            id_contract: contrato[0].id_contract,
            total_amount: parseFloat(contrato[0].total_amount) || 0,
            monto_solicitado_total: parseFloat(acumuladoBD[0].monto_solicitado_total) || 0
        });
    } catch (error) {
        console.error("❌ Error al obtener el saldo del contrato:", error);
        res.status(500).json({ error: "Error interno al verificar saldo de contrato" });
    }
});

router.delete('/:id', verificarToken, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ success: false, error: "Identificador de contrato no válido." });
    }

    const usuarioSesion = req.usuario;

    const userRol = normalizarRolContrato(usuarioSesion && usuarioSesion.rol);

    if (esGerenteDiseno(userRol)) {
        return res.status(403).json({
            success: false,
            error: "⛔ Acceso denegado: Tu perfil tiene permisos exclusivamente de consulta."
        });
    }

    const rolesAutorizados = ['gerente de costos', 'costos', 'residente de obra', 'residente'];

    if (!rolesAutorizados.includes(userRol)) {
        return res.status(403).json({ 
            success: false, 
            error: "⛔ Acceso denegado: Solo el Gerente de Costos y el Residente de Obra pueden eliminar contratos." 
        });
    }

    try {
        const [pagosActivos] = await pool.query(
            `SELECT COUNT(*) AS total_pagos 
             FROM payment_order_details 
             WHERE id_contract = ? AND LOWER(TRIM(IFNULL(status, ''))) != 'rechazado'`,
            [id]
        );

        if (pagosActivos[0].total_pagos > 0) {
            return res.status(400).json({
                success: false,
                error: `🔒 Bloqueo Financiero: No se puede eliminar el contrato ID #${id} porque ya cuenta con ${pagosActivos[0].total_pagos} solicitud(es) de pago registrada(s).`
            });
        }

        const [resultado] = await pool.query(`DELETE FROM contracts WHERE id_contract = ?`, [id]);

        if (resultado.affectedRows === 0) {
            return res.status(404).json({ success: false, error: "El contrato no existe o ya fue eliminado previamente." });
        }

        return res.json({ 
            success: true, 
            message: `🗑️ Contrato ID #${id} eliminado correctamente de la base de datos.` 
        });

    } catch (error) {
        console.error("❌ Error al eliminar contrato:", error);
        return res.status(500).json({ 
            success: false, 
            error: "Error interno del servidor al intentar borrar el contrato."
        });
    }
});

module.exports = router;