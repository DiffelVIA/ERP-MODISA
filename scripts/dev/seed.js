// Crea datos INVENTADOS en la base local de desarrollo (modisa_dev).
// Uso: node scripts/dev/seed.js
// La contraseña de prueba se guarda en .env.dev-usuarios (ignorado por git).
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const mysql = require('mysql2/promise');

// Candado: solo corre contra la base local. Nunca contra producción.
const hostLocal = ['127.0.0.1', 'localhost'].includes(process.env.DB_HOST);
if (!hostLocal || process.env.DB_NAME !== 'modisa_dev') {
  console.error('⛔ Este script solo corre con DB_HOST local y DB_NAME=modisa_dev.');
  process.exit(1);
}

const archivoPass = path.join(__dirname, '../../.env.dev-usuarios');

function obtenerPasswordPrueba() {
  if (fs.existsSync(archivoPass)) {
    const linea = fs.readFileSync(archivoPass, 'utf8').match(/^DEV_PASSWORD=(.+)$/m);
    if (linea) return linea[1].trim();
  }
  const nueva = crypto.randomBytes(9).toString('base64url');
  fs.writeFileSync(archivoPass,
    `# Usuarios de prueba de modisa_dev (correo@example.com). Solo local.\nDEV_PASSWORD=${nueva}\n`,
    { mode: 0o600 });
  return nueva;
}

// Hoy (fecha del sistema) para calcular antigüedades de prueba
function haceAnios(anios, mesesExtra = 0) {
  const d = new Date();
  d.setFullYear(d.getFullYear() - anios);
  d.setMonth(d.getMonth() - mesesExtra);
  return d.toISOString().slice(0, 10);
}

// [clave, nombre, apellido, puesto, departamento, ingreso, clave del jefe]
const empleados = [
  ['dirop',   'Dora',    'Operativa', 'Director Operativo',     'Dirección',      haceAnios(12),    null],
  ['geradm',  'Gina',    'Admin',     'Gerente Administración', 'Administración', haceAnios(7),     'dirop'],
  ['compras', 'Carlos',  'Compras',   'Compras',                'Administración', haceAnios(3),     'dirop'],
  ['subobra', 'Sergio',  'Obra',      'Subdirector de Obra',    'Obra',           haceAnios(6, 2),  'dirop'],
  ['res1',    'Rita',    'Nueva',     'Residente de Obra',      'Obra',           haceAnios(0, 6),  'subobra'], // < 1 año
  ['res2',    'Raúl',    'Uno',       'Residente de Obra',      'Obra',           haceAnios(1, 3),  'subobra'], // 12 días
  ['res3',    'Rosa',    'Seis',      'Residente de Obra',      'Obra',           haceAnios(6, 1),  'subobra'], // 22 días (bug: da 20)
  ['dis1',    'Diego',   'Once',      'Diseñador',              'Diseño',         haceAnios(11, 1), 'dirop'],   // 24 días (bug: da 22)
  ['dev',     'Dev',     'Pruebas',   'Becario',                'Sistemas',       haceAnios(2),     'dirop'],
];

(async () => {
  const pass = obtenerPasswordPrueba();
  const hash = await bcrypt.hash(pass, 10);
  const db = await mysql.createConnection({
    host: process.env.DB_HOST, port: process.env.DB_PORT,
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
  });

  await db.query('SET FOREIGN_KEY_CHECKS = 0');
  await db.query('TRUNCATE vacaciones');
  await db.query('TRUNCATE employees');
  await db.query('SET FOREIGN_KEY_CHECKS = 1');

  const ids = {};
  for (const [clave, nombre, apellido, puesto, depto, ingreso, jefe] of empleados) {
    const [r] = await db.query(
      `INSERT INTO employees (name, last_name, email, password, job_title, department, hire_date, first_entry, id_manager)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [nombre, apellido, `${clave}@example.com`, hash, puesto, depto, ingreso, jefe ? ids[jefe] : null]
    );
    ids[clave] = r.insertId;
  }

  // Algunas solicitudes para ver estados distintos
  const vac = [
    ['res2', '2026-11-02', '2026-11-04', 3, 'aprobada',  'autorizada', 'autorizada'],
    ['res3', '2026-12-28', '2026-12-31', 4, 'pendiente', 'pendiente',  'pendiente'],
    ['dis1', '2026-10-05', '2026-10-09', 5, 'rechazada', 'rechazada',  'pendiente'],
  ];
  for (const [clave, ini, fin, dias, est, jefe, dir] of vac) {
    await db.query(
      `INSERT INTO vacaciones (id_employee, fecha_inicio, fecha_fin, dias_tomados, estado, estado_jefe, estado_director)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [ids[clave], ini, fin, dias, est, jefe, dir]
    );
  }

  console.log(`✅ ${empleados.length} empleados y ${vac.length} solicitudes de prueba creados.`);
  console.log('   Correos: <clave>@example.com (ej. res3@example.com). Contraseña en .env.dev-usuarios');
  await db.end();
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
