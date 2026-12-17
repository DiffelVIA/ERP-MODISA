// Bitácora única de eventos: de aquí salen los tiempos de respuesta y los KPIs.
const pool = require('../config/db');

// Registra un evento. Nunca lanza error: si la bitácora falla, la operación principal sigue.
// `conexion` es opcional (para registrarlo dentro de una transacción abierta).
async function registrarEvento({ modulo, idRegistro, evento, idEmployee = null, detalle = null }, conexion = pool) {
  try {
    await conexion.query(
      `INSERT INTO eventos (modulo, id_registro, evento, id_employee, detalle) VALUES (?, ?, ?, ?, ?)`,
      [modulo, idRegistro, evento, idEmployee, detalle ? String(detalle).slice(0, 255) : null]
    );
  } catch (error) {
    console.error(`⚠️ No se pudo registrar el evento ${modulo}#${idRegistro} ${evento}:`, error.message);
  }
}

module.exports = { registrarEvento };
