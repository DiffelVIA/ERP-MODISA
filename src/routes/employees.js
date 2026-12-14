const express = require('express')
const router = express.Router();
const pool = require('../config/db');
const bcrypt = require('bcrypt');

const ExcelJS = require('exceljs');

const rolesPermitidos = [
    'director operativo',
    'gerente administración',
    'gerente administracion',
    'subdirector de obra',
    'compras'
]

const { verificarToken } = require('../middlewares/authMiddleware');

const esIdEnteroPositivo = (valor) => /^\d+$/.test(String(valor || '').trim()) && Number(valor) > 0;

const validarRolJWT = (req, res, next) => {
    if (!req.usuario || !req.usuario.rol) {
        return res.status(403).json({ error: "⛔ Acceso denegado: Se requiere un token válido." });
    }
    const rolRaw = req.usuario.rol ? String(req.usuario.rol) : '';
    const rolNormalizado = rolRaw.trim().toLocaleLowerCase().replace(/_/g, ' ');
    const coincideRol = rolesPermitidos.some(rolesPermitido => {
        const permitidoNormalizado = rolesPermitido.trim().toLowerCase().replace(/_/g, ' ');
        return permitidoNormalizado === rolNormalizado;
    });

    if (!coincideRol){
        return res.status(403).json({ error: "⛔ Acceso denegado: No tienes permisos para consultar esta sección."});
    }
    next();
};

function calcularDiasVacacionesLFT(hireDate) {
    if (!hireDate) return 0;

    const ingreso = new Date(hireDate);
    const hoy = new Date();
    
    let anos = hoy.getFullYear() - ingreso.getFullYear();
    const mes = hoy.getMonth() - ingreso.getMonth();
    if (mes < 0 || (mes === 0 && hoy.getDate() < ingreso.getDate())) {
        anos--;
    }

    if (anos < 1) return 0;
    
    if (anos === 1) return 12;
    if (anos === 2) return 14;
    if (anos === 3) return 16;
    if (anos === 4) return 18;
    if (anos === 5) return 20;
    if (anos >= 6 && anos <= 10) return 22;
    if (anos >= 11 && anos <= 15) return 24;
    if (anos >= 16 && anos <= 20) return 26;
    if (anos >= 21 && anos <= 25) return 28;
    if (anos >= 26 && anos <= 30) return 30;
    return 32;
}

function obtenerCicloVacacional(hireDate) {
    if (!hireDate) return { inicioCiclo: '2000-01-01', proximaRenovacion: null };

    const ingreso = new Date(hireDate);
    const hoy = new Date();

    let anioInicio = hoy.getFullYear();
    const fechaAniversarioEsteAnio = new Date(hoy.getFullYear(), ingreso.getMonth(), ingreso.getDate());

    if (hoy < fechaAniversarioEsteAnio) {
        anioInicio--;
    }

    const inicioCiclo = new Date(anioInicio, ingreso.getMonth(), ingreso.getDate());
    const proximaRenovacion = new Date(anioInicio + 1, ingreso.getMonth(), ingreso.getDate());

    return {
        inicioCiclo: inicioCiclo.toISOString().split('T')[0],
        proximaRenovacion: proximaRenovacion.toISOString().split('T')[0]
    };
}

router.get('/:id/vacaciones', verificarToken, validarRolJWT, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ error: "Identificador de empleado no válido." });
    }
    try {
        const [empRows] = await pool.query("SELECT hire_date FROM employees WHERE id_employee = ?", [id]);
        if (empRows.length === 0) {
            return res.status(404).json({ error: "Empleado no encontrado." });
        }

        const hireDate = empRows[0].hire_date;
        const diasLey = calcularDiasVacacionesLFT(hireDate);
        const { inicioCiclo, proximaRenovacion } = obtenerCicloVacacional(hireDate);

        const [vacRows] = await pool.query(
            "SELECT id_vacacion, fecha_inicio, fecha_fin, dias_tomados, motivo FROM vacaciones WHERE id_employee = ? ORDER BY fecha_inicio DESC", 
            [id]
        );

        const diasTomadosCicloActual = vacRows
            .filter(v => new Date(v.fecha_inicio) >= new Date(inicioCiclo))
            .reduce((acc, curr) => acc + (Number(curr.dias_tomados) || 0), 0);

        const diasRestantes = diasLey - diasTomadosCicloActual;

        res.json({
            dias_ley: diasLey,
            dias_tomados: diasTomadosCicloActual,
            dias_restantes: diasRestantes,
            proxima_renovacion: proximaRenovacion,
            historial: vacRows
        });
    } catch (error) {
        console.error('❌ Error al consultar vacaciones:', error);
        res.status(500).json({ error: "Error al consultar las vacaciones." });
    }
});

router.get('/exportar-excel', verificarToken, validarRolJWT, async (req, res) => {
    try {
        const sql = `
            SELECT name, last_name, hire_date, sueldo 
            FROM employees 
            ORDER BY name ASC
        `;
        const [rows] = await pool.query(sql);

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Empleados');

        worksheet.columns = [
            { header: 'Nombre', key: 'name', width: 25 },
            { header: 'Apellido', key: 'last_name', width: 25 },
            { header: 'Fecha de Ingreso', key: 'hire_date', width: 20 },
            { header: 'Sueldo', key: 'sueldo', width: 18 }
        ];

        const headerRow = worksheet.getRow(1);
        headerRow.font = { bold: true, size: 11 };

        rows.forEach(emp => {
            let fechaFormatted = '---';
            if (emp.hire_date) {
                const f = new Date(emp.hire_date);
                fechaFormatted = f.toISOString().split('T')[0];
            }

            const row = worksheet.addRow({
                name: emp.name || '',
                last_name: emp.last_name || '',
                hire_date: fechaFormatted,
                sueldo: Number(emp.sueldo || 0)
            });

            row.getCell('sueldo').numFmt = '"$"#,##0.00';
        });

        const fechaHoy = new Date().toISOString().split('T')[0];
        const nombreArchivo = `Reporte_Empleados_${fechaHoy}.xlsx`;

        res.setHeader(
            'Content-Type',
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        );
        res.setHeader(
            'Content-Disposition',
            `attachment; filename="${nombreArchivo}"`
        );

        await workbook.xlsx.write(res);
        res.end();

    } catch (error) {
        console.error('❌ Error al exportar empleados a Excel (.xlsx):', error);
        res.status(500).json({ error: "Error interno al generar el reporte en Excel." });
    }
});

router.post('/:id/vacaciones', verificarToken, validarRolJWT, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ error: "Identificador de empleado no válido." });
    }
    const { fecha_inicio, fecha_fin, dias_tomados } = req.body;

    if (!fecha_inicio || !fecha_fin || dias_tomados === undefined || dias_tomados === null || dias_tomados === '') {
        return res.status(400).json({ error: "Todos los campos de fecha y días son obligatorios." });
    }

    const diasNum = Number(dias_tomados);
    if (!Number.isFinite(diasNum) || diasNum <= 0) {
        return res.status(400).json({ error: "Los días tomados deben ser un número mayor a cero." });
    }

    if (String(fecha_fin) < String(fecha_inicio)) {
        return res.status(400).json({ error: "La fecha de fin no puede ser anterior a la fecha de inicio." });
    }

    try {
        await pool.query(
            "INSERT INTO vacaciones (id_employee, fecha_inicio, fecha_fin, dias_tomados) VALUES (?, ?, ?, ?)",
            [id, fecha_inicio, fecha_fin, diasNum]
        );

        res.json({ mensaje: "Registro de vacaciones guardado correctamente." });
    } catch (error) {
        console.error('❌ Error al registrar vacaciones:', error);
        res.status(500).json({ error: "Error al guardar el registro de vacaciones." });
    }
});

router.delete('/vacaciones/:id_vacacion', verificarToken, validarRolJWT, async (req, res) => {
    const { id_vacacion } = req.params;
    if (!esIdEnteroPositivo(id_vacacion)) {
        return res.status(400).json({ error: "Identificador de vacación no válido." });
    }
    try {
        await pool.query("DELETE FROM vacaciones WHERE id_vacacion = ?", [id_vacacion]);
        res.json({ success: true, message: "Registro de vacaciones eliminado." });
    } catch (error) {
        console.error('❌ Error al eliminar vacación:', error);
        res.status(500).json({ error: "Error al borrar el registro." });
    }
});

router.get('/gestion', verificarToken, validarRolJWT, async (req, res) => {
    try {
        const sql = `
            SELECT id_employee, name, last_name, email, phone, job_title, department, hire_date, sueldo, first_entry 
            FROM employees 
            ORDER BY name ASC
        `;
        const [rows] = await pool.query(sql);
        res.json(rows);
    } catch (error) {
        console.error('❌ Error al obtener empleados:', error);
        res.status(500).json({ error: "Error al consultar los empleados de la base de datos." });
    }
});

router.post('/', verificarToken, validarRolJWT, async (req, res) => {
    const { name, last_name, email, phone, job_title, department, password, hire_date, sueldo } = req.body;

    if (!name || !last_name || !email || !password || !job_title) {
        return res.status(400).json({ error: "⚠️ Por favor completa todos los campos obligatorios." });
    }

    try {
        const saltRounds = 10;
        const hashedPassword = await bcrypt.hash(password.trim(), saltRounds);

        const sueldoParseado = sueldo !== undefined && sueldo !== null && sueldo !== '' ? parseFloat(sueldo) : 0;

        const sql = `
            INSERT INTO employees (name, last_name, email, phone, job_title, department, hire_date, sueldo, password, first_entry)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `;
        const [result] = await pool.query(sql, [
            name.trim(), 
            last_name.trim(), 
            email.trim().toLowerCase(), 
            phone ? phone.trim() : null, 
            job_title.trim(), 
            department ? department.trim() : null, 
            hire_date || null,
            isNaN(sueldoParseado) ? 0 : sueldoParseado,
            hashedPassword
        ]);

        res.status(201).json({ success: true, message: "🎉 Empleado registrado con éxito.", insertId: result.insertId });
    } catch (error) {
        console.error('❌ Error al crear empleado:', error);
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ error: "⚠️ El correo electrónico ingresado ya pertenece a otro usuario." });
        }
        res.status(500).json({ error: "Error en la base de datos al guardar el empleado." });
    }
});

router.put('/:id', verificarToken, validarRolJWT, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ error: "Identificador de empleado no válido." });
    }
    const { name, last_name, email, phone, job_title, department, hire_date, sueldo } = req.body;

    if (!name || !last_name || !email || !job_title) {
        return res.status(400).json({ error: "⚠️ Por favor completa todos los campos obligatorios." });
    }

    try {
        const sueldoParseado = sueldo !== undefined && sueldo !== null && sueldo !== '' ? parseFloat(sueldo) : 0;

        const sql = `
            UPDATE employees 
            SET name = ?, last_name = ?, email = ?, phone = ?, job_title = ?, department = ?, hire_date = ?, sueldo = ?
            WHERE id_employee = ?
        `;
        const [result] = await pool.query(sql, [
            String(name).trim(), 
            String(last_name).trim(), 
            String(email).trim().toLowerCase(), 
            phone ? String(phone).trim() : null, 
            String(job_title).trim(), 
            department ? String(department).trim() : null, 
            hire_date || null, 
            isNaN(sueldoParseado) ? 0 : sueldoParseado,
            id
        ]);

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: "No se encontró el empleado especificado." });
        }

        res.json({ success: true, message: "Empleado actualizado correctamente." });
    } catch (error) {
        console.error('❌ Error al actualizar empleado:', error);
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(400).json({ error: "⚠️ El correo electrónico ingresado ya pertenece a otro usuario." });
        }
        res.status(500).json({ error: "Error al actualizar los datos del empleado." });
    }
});

router.delete('/:id', verificarToken, validarRolJWT, async (req, res) => {
    const { id } = req.params;
    if (!esIdEnteroPositivo(id)) {
        return res.status(400).json({ error: "Identificador de empleado no válido." });
    }

    try {
        const [result] = await pool.query("DELETE FROM employees WHERE id_employee = ?", [id]);
        if (result.affectedRows === 0) {
            return res.status(404).json({ error: "El empleado no existe o ya fue eliminado." });
        }
        res.json({ success: true, message: "Empleado eliminado del sistema." });
    } catch (error) {
        console.error('❌ Error al eliminar empleado:', error);
        res.status(500).json({ error: "No se puede eliminar el empleado porque tiene registros/historial vinculados." });
    }
});

module.exports = router;