const { makeWASocket, DisconnectReason, initAuthCreds, proto, Browsers, BufferJSON } = require('@whiskeysockets/baileys');
const pool = require('../config/db');

let sock = null;
let whatsappConectado = false;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 5;

const useMySQLAuthState = async (sessionId) => {
    const writeData = async (data, key) => {
        const jsonStr = JSON.stringify(data, BufferJSON.replacer);
        const sql = `
            INSERT INTO whatsapp_sessions (session_id, key_id, data) 
            VALUES (?, ?, ?) 
            ON DUPLICATE KEY UPDATE data = VALUES(data)
        `;
        await pool.query(sql, [sessionId, key, jsonStr]);
    };

    const readData = async (key) => {
        try {
            const sql = `SELECT data FROM whatsapp_sessions WHERE session_id = ? AND key_id = ?`;
            const [rows] = await pool.query(sql, [sessionId, key]);
            if (rows.length > 0) {
                return JSON.parse(rows[0].data, BufferJSON.reviver);
            }
            return null;
        } catch (error) {
            return null;
        }
    };

    const removeData = async (key) => {
        const sql = `DELETE FROM whatsapp_sessions WHERE session_id = ? AND key_id = ?`;
        await pool.query(sql, [sessionId, key]);
    };

    const creds = (await readData('creds')) || initAuthCreds();

    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    for (const id of ids) {
                        let value = await readData(`${type}-${id}`);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[id] = value;
                    }
                    return data;
                },
                set: async (data) => {
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id];
                            const key = `${category}-${id}`;
                            if (value) {
                                await writeData(value, key);
                            } else {
                                await removeData(key);
                            }
                        }
                    }
                }
            }
        },
        saveCreds: async () => {
            await writeData(creds, 'creds');
        }
    };
};

const iniciarWhatsApp = async () => {
    try {
        const sessionId = process.env.SESSION_ID || 'session_modisa_erp';
        const { state, saveCreds } = await useMySQLAuthState(sessionId);

        sock = makeWASocket({
            auth: state,
            printQRInTerminal: false,
            browser: Browsers.ubuntu('Chrome'),
            syncFullHistory: false
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('messages.upsert', async (m) => {
            const msg = m.messages[0];
            if (msg && msg.key && msg.key.remoteJid && msg.key.remoteJid.endsWith('@g.us')) {
                console.log(`📌 [JID DE GRUPO DETECTADO VÍA MENSAJE]: ${msg.key.remoteJid}`);
            }
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${encodeURIComponent(qr)}&size=300x300`;
                console.log('\n======================================================');
                console.log('🔗 ABRE ESTE ENLACE EN TU NAVEGADOR PARA ESCANEAR EL QR:');
                console.log(qrImageUrl);
                console.log('======================================================\n');
            }

            if (connection === 'close') {
                whatsappConectado = false;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const esConflictoSesion = statusCode === 440;
                const esRechazoRegistro405 = statusCode === 405;
                const esCierreSesion = statusCode === DisconnectReason.loggedOut || statusCode === 401;

                console.log(`🔴 Conexión de WhatsApp cerrada (Status ${statusCode}).`);

                if (esCierreSesion) {
                    console.log('🧹 Eliminando credenciales inválidas de WhatsApp en MySQL...');
                    await pool.query(`DELETE FROM whatsapp_sessions WHERE session_id = ?`, [sessionId]);
                    reconnectAttempts = 0;
                    return;
                }

                if (esConflictoSesion) {
                    console.warn('⚠ Conflict 440 detectado: Otra instancia activa con esta sesión. Se detiene la reconexión cíclica.');
                    reconnectAttempts = 0;
                    return;
                }

                if (esRechazoRegistro405) {
                    console.warn('⚠️ Status 405 detectado: WhatsApp rechazó el intento de conexión/registro. Se reintentará con espera.');
                }

                if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                    reconnectAttempts++;
                    const delayMs = Math.min(30000, 5000 * reconnectAttempts);
                    console.log(`🔄 Reintentando conexión de WhatsApp en ${delayMs / 1000} segundos (Intento ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})...`);
                    setTimeout(iniciarWhatsApp, delayMs);
                } else {
                    console.error('❌ Límite máximo de reintentos alcanzado para WhatsApp. Proceso pausado.');
                }

            } else if (connection === 'open') {
                whatsappConectado = true;
                reconnectAttempts = 0;
                console.log('✅ Conexión con WhatsApp establecida exitosamente.');

                try {
                    const grupos = await sock.groupFetchAllParticipating();
                    console.log('\n======================================================');
                    console.log('📋 --- LISTA DE GRUPOS DISPONIBLES Y SUS JIDs ---');
                    for (const id in grupos) {
                        console.log(`📌 Grupo: "${grupos[id].subject}" | JID: ${id}`);
                    }
                    console.log('======================================================\n');
                } catch (errGrupos) {
                    console.error('❌ Error al obtener el listado de grupos de WhatsApp:', errGrupos.message);
                }
            }
        });
    } catch (err) {
        whatsappConectado = false;
        console.error('❌ Error al inicializar servicio de WhatsApp:', err.message);
    }
};

const esperarPausaAleatoria = (minMs = 8000, maxMs = 14000) => {
    const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
    return new Promise(resolve => setTimeout(resolve, ms));
};

const sanearTextoWhatsApp = (texto, maxLen = 160) => {
    if (!texto) return '';
    return String(texto)
        .replace(/[*_~`]/g, '')
        .replace(/https?:\/\/\S+/gi, '[enlace]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
};

const normalizarTelefonoMexico = (telefonoRaw) => {
    if (!telefonoRaw) return null;
    const soloDigitos = String(telefonoRaw).replace(/\D/g, '');
    if (soloDigitos.length === 10) {
        return `521${soloDigitos}`;
    }
    if (soloDigitos.length === 12 && soloDigitos.startsWith('52')) {
        return `521${soloDigitos.slice(2)}`;
    }
    if (soloDigitos.length === 13 && soloDigitos.startsWith('521')) {
        return soloDigitos;
    }
    return null;
};

const esperarConexionWhatsApp = async (maxEsperaMs = 25000) => {
    const inicio = Date.now();
    while ((!sock || !whatsappConectado) && (Date.now() - inicio < maxEsperaMs)) {
        await new Promise(resolve => setTimeout(resolve, 2500));
    }
    return Boolean(sock && whatsappConectado);
};

const obtenerFechaHoyMexico = () => {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Mexico_City',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date());
};

const formatearMonedaMXN = (valor) => {
    const numero = Number(valor || 0);
    return numero.toLocaleString('es-MX', {
        style: 'currency',
        currency: 'MXN',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    });
};

const obtenerJidGrupoFlotilla = () => {
    const jid = process.env.WHATSAPP_GROUP_FLOTILLA_ID || process.env.WHATSAPP_FLOTILLA_JID;
    return jid ? String(jid).trim() : null;
};

const notificarModificacionContrato = async (contractKey, targetGroupJid, detalleCambio = null) => {
    try {
        if (!targetGroupJid) {
            console.warn(`⚠️ No hay un grupo de WhatsApp asociado para el contrato/proyecto: ${contractKey}`);
            return { success: false, message: 'No hay grupo de WhatsApp asociado.' };
        }
        const listo = await esperarConexionWhatsApp(15000);
        if (!listo) {
            console.warn('⚠️ WhatsApp no está conectado.');
            return { success: false, message: 'WhatsApp no está conectado.' };
        }

        const claveLimpia = sanearTextoWhatsApp(contractKey, 80) || 'Sin clave';
        let detalleTexto = '';

        if (detalleCambio && detalleCambio.tipo === 'monto') {
            const anteriorTxt = formatearMonedaMXN(detalleCambio.valorAnterior);
            const nuevoTxt = formatearMonedaMXN(detalleCambio.valorNuevo);
            detalleTexto = `\n• Campo modificado: Monto del contrato\n• Anterior: ${anteriorTxt}\n• Nuevo: ${nuevoTxt}`;
        } else if (detalleCambio && detalleCambio.tipo === 'enlace') {
            detalleTexto = `\n• Campo modificado: Enlace del documento del contrato`;
        }

        const mensaje = `El Contrato (${claveLimpia}) ha sido modificado, está pendiente de autorización y firma.${detalleTexto}`;
        await sock.sendMessage(targetGroupJid, { text: mensaje });
        console.log(`📲 Notificación enviada al grupo ${targetGroupJid} para contrato: ${claveLimpia}`);
        return { success: true, message: 'Notificación de contrato enviada.' };
    } catch (error) {
        console.error('❌ Error al enviar notificación por WhatsApp:', error.message);
        return { success: false, message: error.message };
    }
};

// Etapa en la que está detenido un contrato: el orden es Costos → Dirección → firma.
// Así el mensaje dice qué área tiene que actuar, en lugar de listar todo lo que falta.
const etapaPendienteContrato = (contrato) => {
    const estadoCostos = String(contrato.estado_costos || '').toLowerCase().trim();
    const statusDireccion = String(contrato.status_direccion || '').toLowerCase().trim();
    const estadoFirma = String(contrato.firma || '').toLowerCase().trim();
    if (!['revisado', 'aprobado'].includes(estadoCostos)) return 'costos';
    if (!['autorizado', 'autorizada'].includes(statusDireccion)) return 'direccion';
    if (!['firmado', 'si', 'sí'].includes(estadoFirma)) return 'firma';
    return null;
};

const SECCIONES_SEGUIMIENTO = [
    { etapa: 'costos', titulo: '🔍 *Pendientes de revisión (Costos):*' },
    { etapa: 'direccion', titulo: '✅ *Pendientes de autorización (Dirección):*' },
    { etapa: 'firma', titulo: '✍️ *Pendientes de firma (contrato firmado / Compras):*' },
];

// Arma un mensaje por grupo de WhatsApp, con una sección por área responsable.
// Devuelve [{ jid, texto, total }]. Es una función pura para poder probarla sin WhatsApp.
const armarMensajesSeguimientoContratos = (contratos) => {
    const porGrupo = new Map();
    for (const contrato of contratos) {
        const jid = contrato.whatsapp_group_jid ? String(contrato.whatsapp_group_jid).trim() : '';
        const etapa = etapaPendienteContrato(contrato);
        if (!jid || !etapa) continue;
        if (!porGrupo.has(jid)) porGrupo.set(jid, { proyectos: new Set(), costos: [], direccion: [], firma: [] });
        const grupo = porGrupo.get(jid);
        if (contrato.project_name) grupo.proyectos.add(sanearTextoWhatsApp(contrato.project_name, 80));
        const clave = sanearTextoWhatsApp(contrato.contract_key, 80) || `ID #${contrato.id_contract}`;
        const proveedor = sanearTextoWhatsApp(contrato.supplier, 60);
        grupo[etapa].push(`• ${clave}${proveedor ? ` – ${proveedor}` : ''}`);
    }

    const mensajes = [];
    for (const [jid, grupo] of porGrupo.entries()) {
        const encabezado = grupo.proyectos.size === 1
            ? `📋 *Seguimiento de contratos – ${[...grupo.proyectos][0]}*`
            : '📋 *Seguimiento de contratos*';
        const partes = [encabezado];
        let total = 0;
        for (const { etapa, titulo } of SECCIONES_SEGUIMIENTO) {
            if (grupo[etapa].length === 0) continue;
            partes.push('', titulo, ...grupo[etapa]);
            total += grupo[etapa].length;
        }
        partes.push('', '_Mensaje automático del ERP MODISA (martes y viernes)_');
        mensajes.push({ jid, texto: partes.join('\n'), total });
    }
    return mensajes;
};

const verificarYNotificarContratosSinFirma = async () => {
    try {
        const listo = await esperarConexionWhatsApp();
        if (!listo) {
            console.warn('⚠️ No se ejecutó la revisión de contratos: WhatsApp no está conectado.');
            return { success: false, message: 'WhatsApp no está conectado.' };
        }

        console.log('🔍 Ejecutando seguimiento de contratos (≥ 2 días desde su registro)...');

        const [contratos] = await pool.query(`
            SELECT c.id_contract, c.contract_key, c.supplier, c.estado_costos, c.status_direccion, c.firma,
                   p.project_name, p.whatsapp_group_jid
            FROM contracts c
            LEFT JOIN projects p ON c.id_project = p.id_project
            WHERE DATEDIFF(NOW(), c.created_at) >= 2
              AND LOWER(TRIM(IFNULL(c.status, ''))) != 'rechazado'
              AND LOWER(TRIM(IFNULL(c.status_direccion, ''))) != 'rechazado'
              AND LOWER(TRIM(IFNULL(c.estado_costos, ''))) != 'rechazado'
            ORDER BY c.contract_key
        `);

        const sinGrupo = contratos.filter(c => !c.whatsapp_group_jid && etapaPendienteContrato(c));
        for (const c of sinGrupo) {
            console.warn(`⚠️ Contrato ${c.contract_key} omitido: el proyecto "${c.project_name || 'Sin Proyecto'}" aún no tiene whatsapp_group_jid configurado.`);
        }

        const mensajes = armarMensajesSeguimientoContratos(contratos);
        if (mensajes.length === 0) {
            console.log('✅ No hay contratos con seguimiento pendiente hoy.');
            return { success: true, message: 'No hay contratos con seguimiento pendiente hoy.' };
        }

        for (const { jid, texto, total } of mensajes) {
            await sock.sendMessage(jid, { text: texto });
            console.log(`📲 Seguimiento de contratos enviado a (${jid}) con ${total} contrato(s).`);
        }

        return {
            success: true,
            message: `Proceso finalizado. Mensajes enviados: ${mensajes.length}`,
            totalContratosIdentificados: mensajes.reduce((s, m) => s + m.total, 0)
        };
    } catch (error) {
        console.error('❌ Error en la verificación automática de contratos:', error);
        throw error;
    }
};

const enviarNotificacionMinutasPorTipo = async (listaMinutas, tipoEvento) => {
    try {
        if (!Array.isArray(listaMinutas) || listaMinutas.length === 0) {
            return;
        }

        const listo = await esperarConexionWhatsApp(15000);
        if (!listo) {
            console.warn(`⚠️ No se pudo notificar minuta (${tipoEvento}) al instante: WhatsApp no está conectado.`);
            return;
        }

        const [empleados] = await pool.query(`
            SELECT id_employee, name, last_name, phone
            FROM employees
            WHERE phone IS NOT NULL AND TRIM(phone) != ''
        `);

        const mapaEmpleados = new Map();
        for (const emp of empleados) {
            const nombreCompleto = `${emp.name || ''} ${emp.last_name || ''}`
                .toLowerCase()
                .replace(/\s+/g, ' ')
                .trim();
            if (nombreCompleto) {
                mapaEmpleados.set(nombreCompleto, emp);
            }
        }

        const hoyMexico = obtenerFechaHoyMexico();
        const agrupadoPorEmpleado = new Map();
        const etiquetaFecha = tipoEvento === 'aplazada' ? 'Nueva fecha de vencimiento' : 'Fecha de vencimiento';

        for (const item of listaMinutas) {
            const respKey = String(item.responsable || '').toLowerCase().replace(/\s+/g, ' ').trim();
            const empleado = mapaEmpleados.get(respKey);

            if (!empleado) {
                console.warn(`⚠️ No se encontró empleado con teléfono para responsable: "${item.responsable}"`);
                continue;
            }

            const numeroNormalizado = normalizarTelefonoMexico(empleado.phone);
            if (!numeroNormalizado) {
                console.warn(`⚠️ Teléfono inválido para empleado "${empleado.name} ${empleado.last_name}"`);
                continue;
            }

            if (!agrupadoPorEmpleado.has(empleado.id_employee)) {
                agrupadoPorEmpleado.set(empleado.id_employee, {
                    nombre: sanearTextoWhatsApp(empleado.name, 60),
                    numero: numeroNormalizado,
                    actividades: [],
                    ids: [],
                    idsVencimientoInmediato: []
                });
            }

            const grupo = agrupadoPorEmpleado.get(empleado.id_employee);
            const proyectoLimpio = sanearTextoWhatsApp(item.proyecto, 80);
            const actividadLimpia = sanearTextoWhatsApp(item.descripcion, 180);
            const fechaLimpia = sanearTextoWhatsApp(item.fecha, 20);
            const comentarioRaw = sanearTextoWhatsApp(item.comentarioDirector || item.comentariodirector, 180);
            const comentarioLimpio = comentarioRaw !== '' ? comentarioRaw : 'Sin comentarios';

            grupo.actividades.push(
                `- Proyecto: ${proyectoLimpio}\n` +
                `- Actividad: ${actividadLimpia}\n` +
                `- ${etiquetaFecha}: ${fechaLimpia}\n` +
                `- Comentarios: ${comentarioLimpio}`
            );

            grupo.ids.push(item.id);

            const diffDias = Math.round((new Date(`${fechaLimpia}T00:00:00`) - new Date(`${hoyMexico}T00:00:00`)) / (1000 * 60 * 60 * 24));
            if (diffDias === 0 || diffDias === 1) {
                grupo.idsVencimientoInmediato.push(item.id);
            }
        }

        for (const [, datosEmp] of agrupadoPorEmpleado.entries()) {
            try {
                const [verificacionWa] = await sock.onWhatsApp(`${datosEmp.numero}@s.whatsapp.net`);
                if (!verificacionWa || !verificacionWa.exists) {
                    console.warn(`⚠️ Número ${datosEmp.numero} (${datosEmp.nombre}) no tiene cuenta activa de WhatsApp.`);
                    continue;
                }

                const encabezado = tipoEvento === 'aplazada'
                    ? `Hola ${datosEmp.nombre}, la siguiente actividad ha sido aplazada:`
                    : `Hola ${datosEmp.nombre}, se te ha asignado la(s) siguiente(s) actividad(es) :`;

                const mensaje = `${encabezado}\n\n${datosEmp.actividades.join('\n\n')}`;

                await sock.sendMessage(verificacionWa.jid, { text: mensaje });

                if (datosEmp.idsVencimientoInmediato.length > 0) {
                    await pool.query(
                        `UPDATE minutas SET aviso_vencimiento_enviado = 1 WHERE id IN (?)`,
                        [datosEmp.idsVencimientoInmediato]
                    );
                }

                console.log(`📲 Notificación de minuta (${tipoEvento}) enviada a ${datosEmp.nombre} (${verificacionWa.jid}).`);

                if (agrupadoPorEmpleado.size > 1) {
                    await esperarPausaAleatoria(5000, 9000);
                }
            } catch (errEnvio) {
                console.error(`❌ Error al notificar minuta (${tipoEvento}) a ${datosEmp.nombre}:`, errEnvio.message);
            }
        }
    } catch (error) {
        console.error(`❌ Error en enviarNotificacionMinutasPorTipo (${tipoEvento}):`, error.message);
    }
};

const notificarNuevasMinutas = async (nuevasMinutas) => {
    await enviarNotificacionMinutasPorTipo(nuevasMinutas, 'nueva');
};

const notificarMinutasAplazadas = async (minutasAplazadas) => {
    await enviarNotificacionMinutasPorTipo(minutasAplazadas, 'aplazada');
};

const verificarYNotificarMinutasPendientes = async () => {
    try {
        const listo = await esperarConexionWhatsApp();
        if (!listo) {
            console.warn('⚠️ No se ejecutó la revisión de minutas: WhatsApp no está conectado.');
            return { success: false, message: 'WhatsApp no está conectado.' };
        }

        const hoyMexico = obtenerFechaHoyMexico();

        await pool.query(`
            UPDATE minutas
            SET estado = 'atrasada'
            WHERE fecha < ?
              AND LOWER(TRIM(IFNULL(estado, 'pendiente'))) NOT IN ('completada', 'atrasada')
        `, [hoyMexico]);

        console.log('🔍 Ejecutando revisión automática de acuerdos de minutas (por vencer y vencidas cada 5 días)...');

        const sql = `
            SELECT
                m.id,
                m.proyecto,
                m.responsable,
                m.semana,
                DATE_FORMAT(m.fecha, '%Y-%m-%d') AS fecha_compromiso,
                m.descripcion,
                m.comentarioDirector,
                m.estado,
                m.aviso_vencimiento_enviado,
                m.ultima_notificacion_wa,
                DATEDIFF(?, m.fecha) AS dias_atraso,
                e.id_employee,
                e.name,
                e.last_name,
                e.phone
            FROM minutas m
            INNER JOIN employees e
                ON LOWER(TRIM(REPLACE(CONCAT(COALESCE(e.name, ''), ' ', COALESCE(e.last_name, '')), '  ', ' ')))
                 = LOWER(TRIM(REPLACE(COALESCE(m.responsable, ''), '  ', ' ')))
            WHERE LOWER(TRIM(IFNULL(m.estado, 'pendiente'))) != 'completada'
              AND (
                  (DATEDIFF(m.fecha, ?) IN (0, 1) AND COALESCE(m.aviso_vencimiento_enviado, 0) = 0)
                  OR
                  (m.fecha < ? AND (m.ultima_notificacion_wa IS NULL OR DATEDIFF(?, DATE(m.ultima_notificacion_wa)) >= 5))
              )
            ORDER BY e.id_employee ASC, m.fecha ASC
        `;

        const [actividades] = await pool.query(sql, [hoyMexico, hoyMexico, hoyMexico, hoyMexico]);

        if (actividades.length === 0) {
            console.log('✅ No hay minutas por vencer ni vencidas pendientes de notificación hoy.');
            return { success: true, message: 'Sin minutas por notificar hoy.' };
        }

        const notificacionesPorEmpleado = new Map();

        for (const act of actividades) {
            const numeroNormalizado = normalizarTelefonoMexico(act.phone);
            if (!numeroNormalizado) {
                console.warn(`⚠️ Minuta ${act.id} omitida: el empleado "${act.name} ${act.last_name}" no tiene un teléfono celular válido de 10 dígitos en employees.`);
                continue;
            }

            if (!notificacionesPorEmpleado.has(act.id_employee)) {
                notificacionesPorEmpleado.set(act.id_employee, {
                    id_employee: act.id_employee,
                    nombre: sanearTextoWhatsApp(act.name || act.responsable, 60),
                    numero: numeroNormalizado,
                    porVencer: [],
                    vencidas: [],
                    idsPorVencer: [],
                    idsVencidas: []
                });
            }

            const grupoEmp = notificacionesPorEmpleado.get(act.id_employee);
            const proyectoLimpio = sanearTextoWhatsApp(act.proyecto, 60);
            const descLimpia = sanearTextoWhatsApp(act.descripcion, 140);
            const comentarioRaw = sanearTextoWhatsApp(act.comentarioDirector, 120);
            const comentarioLimpio = comentarioRaw !== '' ? comentarioRaw : 'Sin comentarios';
            const diasAtraso = Number(act.dias_atraso || 0);

            if (diasAtraso <= 0) {
                const cuando = diasAtraso === 0 ? 'Vence HOY' : 'Vence MAÑANA';
                grupoEmp.porVencer.push(`- ${proyectoLimpio} (${cuando} - ${act.fecha_compromiso}): ${descLimpia} | Comentarios: ${comentarioLimpio}`);
                grupoEmp.idsPorVencer.push(act.id);
            } else {
                grupoEmp.vencidas.push(`- ${proyectoLimpio} (Venció hace ${diasAtraso} día(s) - ${act.fecha_compromiso}): ${descLimpia} | Comentarios: ${comentarioLimpio}`);
                grupoEmp.idsVencidas.push(act.id);
            }
        }

        let mensajesEnviados = 0;

        for (const [, datosEmp] of notificacionesPorEmpleado.entries()) {
            try {
                const [verificacionWa] = await sock.onWhatsApp(`${datosEmp.numero}@s.whatsapp.net`);
                if (!verificacionWa || !verificacionWa.exists) {
                    console.warn(`⚠️ Número ${datosEmp.numero} (${datosEmp.nombre}) no tiene cuenta activa de WhatsApp.`);
                    continue;
                }

                const secciones = [];
                secciones.push(`Hola ${datosEmp.nombre}, tienes actividades pendientes de seguimiento:`);

                if (datosEmp.porVencer.length > 0) {
                    secciones.push(`\n⏳ Próximas a vencer:\n${datosEmp.porVencer.join('\n')}`);
                }

                if (datosEmp.vencidas.length > 0) {
                    secciones.push(`\n⚠️ Actividades vencidas:\n${datosEmp.vencidas.join('\n')}`);
                }

                await sock.sendMessage(verificacionWa.jid, { text: secciones.join('\n') });
                mensajesEnviados++;

                if (datosEmp.idsPorVencer.length > 0) {
                    await pool.query(
                        `UPDATE minutas SET aviso_vencimiento_enviado = 1, ultima_notificacion_wa = NOW() WHERE id IN (?)`,
                        [datosEmp.idsPorVencer]
                    );
                }

                if (datosEmp.idsVencidas.length > 0) {
                    await pool.query(
                        `UPDATE minutas SET ultima_notificacion_wa = NOW() WHERE id IN (?)`,
                        [datosEmp.idsVencidas]
                    );
                }

                console.log(`📲 Recordatorio consolidado de minutas enviado a ${datosEmp.nombre} (${verificacionWa.jid}).`);

                await esperarPausaAleatoria(8000, 14000);

            } catch (errEnvio) {
                console.error(`❌ Error al enviar WhatsApp de minutas a ${datosEmp.nombre}:`, errEnvio.message);
            }
        }

        return {
            success: true,
            message: `Revisión de minutas finalizada. Responsables notificados: ${mensajesEnviados}`,
            totalActividadesEvaluadas: actividades.length
        };

    } catch (error) {
        console.error('❌ Error en la verificación automática de minutas:', error);
        throw error;
    }
};

const notificarAlertaFlotilla = async (mensajeAlerta) => {
    try {
        const jidDestino = obtenerJidGrupoFlotilla();
        if (!jidDestino) {
            console.warn('⚠️ No se envió notificación de flotilla: WHATSAPP_GROUP_FLOTILLA_ID no está configurado.');
            return { success: false, message: 'WHATSAPP_GROUP_FLOTILLA_ID no está configurado.' };
        }
        const listo = await esperarConexionWhatsApp(15000);
        if (!listo) {
            console.warn('⚠️ No se envió notificación de flotilla: WhatsApp no está conectado.');
            return { success: false, message: 'WhatsApp no está conectado.' };
        }
        await sock.sendMessage(jidDestino, { text: mensajeAlerta });
        console.log(`📲 Notificación de flotilla enviada al grupo ${jidDestino}.`);
        return { success: true, message: 'Notificación enviada al grupo de flotilla.' };
    } catch (error) {
        console.error('❌ Error al enviar notificación de flotilla por WhatsApp:', error.message);
        return { success: false, message: error.message };
    }
};

const notificarEstatusMatutinoFlotilla = async () => {
    try {
        const jidDestino = obtenerJidGrupoFlotilla();
        if (!jidDestino) {
            return { success: false, message: 'WHATSAPP_GROUP_FLOTILLA_ID no configurado.' };
        }

        const listo = await esperarConexionWhatsApp();
        if (!listo) {
            console.warn('⚠️ No se ejecutó el pase de lista matutino de flotilla: WhatsApp no está conectado.');
            return { success: false, message: 'WhatsApp no está conectado.' };
        }

        const [unidades] = await pool.query(`
            SELECT 
                v.id_vehicle,
                v.unit_name,
                v.status,
                v.last_location,
                CONCAT(e.name, ' ', e.last_name) AS conductor,
                p.project_name AS proyecto
            FROM vehicles v
            LEFT JOIN employees e ON v.current_driver_id = e.id_employee
            LEFT JOIN projects p ON v.current_project_id = p.id_project
            ORDER BY v.id_vehicle ASC
        `);

        if (unidades.length === 0) {
            return { success: true, message: 'No hay camionetas registradas.' };
        }

        const lineas = unidades.map(u => {
            const nombreUnidad = sanearTextoWhatsApp(u.unit_name, 50);
            if (u.status === 'En uso') {
                const conductor = sanearTextoWhatsApp(u.conductor || 'Sin asignar', 60);
                const obra = sanearTextoWhatsApp(u.proyecto || u.last_location || 'Obra', 60);
                return `• Camioneta "${nombreUnidad}" en posesión de ${conductor} (Obra: ${obra})`;
            }
            if (u.status === 'Mantenimiento') {
                return `• Camioneta "${nombreUnidad}" en mantenimiento`;
            }
            return `• Camioneta "${nombreUnidad}" está disponible`;
        });

        const mensaje = [
            '📋 *Estatus de Flotilla — 9:00 AM*',
            '',
            ...lineas
        ].join('\n');

        await sock.sendMessage(jidDestino, { text: mensaje });
        console.log(`📲 Estatus matutino de flotilla enviado a (${jidDestino}).`);

        return { success: true, message: 'Estatus matutino de flotilla enviado correctamente.' };
    } catch (error) {
        console.error('❌ Error al enviar estatus matutino de flotilla:', error);
        throw error;
    }
};

const verificarYNotificarFlotillaSinResguardo = async () => {
    try {
        const jidDestino = obtenerJidGrupoFlotilla();
        if (!jidDestino) {
            return { success: false, message: 'WHATSAPP_GROUP_FLOTILLA_ID no configurado.' };
        }

        const listo = await esperarConexionWhatsApp();
        if (!listo) {
            console.warn('⚠️ No se ejecutó el cierre semanal de flotilla: WhatsApp no está conectado.');
            return { success: false, message: 'WhatsApp no está conectado.' };
        }

        const hoyMexico = obtenerFechaHoyMexico();

        const [unidades] = await pool.query(`
            SELECT 
                v.id_vehicle,
                v.unit_name,
                v.status,
                v.last_location,
                CONCAT(e.name, ' ', e.last_name) AS conductor_actual,
                p.project_name AS proyecto_actual
            FROM vehicles v
            LEFT JOIN employees e ON v.current_driver_id = e.id_employee
            LEFT JOIN projects p ON v.current_project_id = p.id_project
            ORDER BY v.id_vehicle ASC
        `);

        if (unidades.length === 0) {
            return { success: true, message: 'No hay camionetas registradas.' };
        }

        const [resguardosHoy] = await pool.query(`
            SELECT 
                vl.id_vehicle,
                vl.log_type,
                vl.created_at,
                CONCAT(e.name, ' ', e.last_name) AS residente
            FROM vehicle_logs vl
            INNER JOIN employees e ON vl.id_employee = e.id_employee
            WHERE vl.log_type IN ('Resguardo_FinSemana', 'Entrega')
              AND DATE(CONVERT_TZ(vl.created_at, '+00:00', '-06:00')) = ?
            ORDER BY vl.created_at DESC
        `, [hoyMexico]);

        const mapaResguardos = new Map();
        for (const r of resguardosHoy) {
            if (!mapaResguardos.has(r.id_vehicle)) {
                mapaResguardos.set(r.id_vehicle, r);
            }
        }

        const lineas = unidades.map(u => {
            const nombreUnidad = sanearTextoWhatsApp(u.unit_name, 50);

            if (u.status === 'En uso') {
                const conductor = sanearTextoWhatsApp(u.conductor_actual || 'Sin asignar', 60);
                const obra = sanearTextoWhatsApp(u.proyecto_actual || u.last_location || 'Obra', 60);
                return `• ⚠️ Camioneta "${nombreUnidad}" NO ha sido resguardada — Sigue en posesión de ${conductor} (Obra: ${obra})`;
            }

            if (u.status === 'Mantenimiento') {
                return `• Camioneta "${nombreUnidad}" en mantenimiento`;
            }

            const reg = mapaResguardos.get(u.id_vehicle);
            if (reg) {
                const residente = sanearTextoWhatsApp(reg.residente, 60);
                const horaFormateada = new Intl.DateTimeFormat('es-MX', {
                    timeZone: 'America/Mexico_City',
                    hour: '2-digit',
                    minute: '2-digit',
                    hour12: false
                }).format(new Date(reg.created_at));
                return `• Camioneta "${nombreUnidad}" ha sido resguardada a las ${horaFormateada} hrs por ${residente}`;
            }

            return `• Camioneta "${nombreUnidad}" está disponible (sin salidas hoy)`;
        });

        const mensaje = [
            '🔒 *Cierre Semanal de Resguardo — Viernes 8:00 PM*',
            '',
            ...lineas
        ].join('\n');

        await sock.sendMessage(jidDestino, { text: mensaje });
        console.log(`📲 Cierre semanal de resguardo enviado a (${jidDestino}).`);

        return {
            success: true,
            message: 'Reporte de cierre semanal de resguardo enviado.'
        };
    } catch (error) {
        console.error('❌ Error en el cierre semanal de resguardo de flotilla:', error);
        throw error;
    }
};

module.exports = {
    iniciarWhatsApp,
    notificarModificacionContrato,
    verificarYNotificarContratosSinFirma,
    armarMensajesSeguimientoContratos,
    notificarNuevasMinutas,
    notificarMinutasAplazadas,
    verificarYNotificarMinutasPendientes,
    notificarAlertaFlotilla,
    notificarEstatusMatutinoFlotilla,
    verificarYNotificarFlotillaSinResguardo 
};