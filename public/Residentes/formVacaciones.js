(() => {
    const API_BASE = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' 
        ? 'http://localhost:3000/api' 
        : 'https://erp-modisa.onrender.com/api';

    // MODIFICACIÓN (LFT Dinámica): Obtiene el N-ésimo día de la semana de un mes/año
    function obtenerNthDiaDelMes(anio, mesZeroBased, diaSemanaDeseado, nOcurrencia) {
        let fecha = new Date(anio, mesZeroBased, 1);
        let conteo = 0;
        while (fecha.getMonth() === mesZeroBased) {
            if (fecha.getDay() === diaSemanaDeseado) {
                conteo++;
                if (conteo === nOcurrencia) {
                    const m = String(mesZeroBased + 1).padStart(2, '0');
                    const d = String(fecha.getDate()).padStart(2, '0');
                    return `${anio}-${m}-${d}`;
                }
            }
            fecha.setDate(fecha.getDate() + 1);
        }
        return null;
    }

    // MODIFICACIÓN: Genera el conjunto de días festivos oficiales LFT (México) para un año específico
    function obtenerFestivosOficialesMexico(anio) {
        return new Set([
            `${anio}-01-01`, // Año Nuevo
            `${anio}-05-01`, // Día del Trabajo
            `${anio}-09-16`, // Día de la Independencia
            `${anio}-12-25`, // Navidad
            // Lunes conmemorativos según Art. 74 LFT:
            obtenerNthDiaDelMes(anio, 1, 1, 1), // Aniversario Constitución (1er lunes de Feb)
            obtenerNthDiaDelMes(anio, 2, 1, 3), // Natalicio Benito Juárez (3er lunes de Mar)
            obtenerNthDiaDelMes(anio, 10, 1, 3) // Revolución Mexicana (3er lunes de Nov)
        ]);
    }

    const EXTENSIONES_EXCEL = ['.xlsx', '.xlsm', '.xls'];
    const EXTENSIONES_PLAN = ['.docx', '.doc', '.pdf'];
    const MAX_EXCEL_MB = 10;
    // Igual que en el servidor: los anexos son obligatorios desde la vigencia del reglamento
    const VIGENCIA_ANEXOS = '2027-01-04';
    const anexosObligatorios = () =>
        new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }) >= VIGENCIA_ANEXOS;
    // Solicitud extemporánea: menos de 15 días naturales de anticipación, desde la misma vigencia
    const DIAS_ANTICIPACION = 15;
    const MIN_MOTIVO_EXTEMPORANEA = 10;
    const hoyMx = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
    function fechaMinimaSinJustificar() {
        const [y, m, d] = hoyMx().split('-').map(Number);
        const f = new Date(y, m - 1, d + DIAS_ANTICIPACION);
        return `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}-${String(f.getDate()).padStart(2, '0')}`;
    }
    function esFechaExtemporanea(fechaInicio) {
        return Boolean(fechaInicio) && hoyMx() >= VIGENCIA_ANEXOS && fechaInicio < fechaMinimaSinJustificar();
    }
    function mostrarMotivoExtemporanea(mostrar) {
        const bloque = document.getElementById('bloqueExtemporanea');
        if (bloque) bloque.hidden = !mostrar;
    }

    const normalizarTexto = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

    // Reglamento punto 23: el Residente de obra anexa su Excel (Gantt y volúmenes de obra)
    function esResidenteObra() {
        const payload = obtenerDatosDesdeJWT();
        return normalizarTexto(payload && payload.rol) === 'residente de obra';
    }

    function configurarExcelObra() {
        if (!esResidenteObra()) return;
        [['bloqueExcelObra', 'excel_obra'], ['bloquePlanDelegacion', 'plan_delegacion']].forEach(([idBloque, idInput]) => {
            const bloque = document.getElementById(idBloque);
            const input = document.getElementById(idInput);
            if (!bloque || !input) return;
            bloque.hidden = false;
            input.required = anexosObligatorios();
            if (!input.required) {
                const label = bloque.querySelector('label');
                if (label) label.textContent += ' (opcional hasta el 4 de enero de 2027)';
            }
        });
    }

    // Devuelve un mensaje de error, o null si el archivo está bien
    function revisarArchivo(archivo, extensiones, mensajeFalta) {
        const nombre = archivo ? archivo.name.toLowerCase() : '';
        if (!archivo || !extensiones.some(ext => nombre.endsWith(ext))) return mensajeFalta;
        if (archivo.size > MAX_EXCEL_MB * 1024 * 1024) return `⚠️ "${archivo.name}" pesa más de ${MAX_EXCEL_MB} MB.`;
        return null;
    }

    document.addEventListener('DOMContentLoaded', () => {
        configurarExcelObra();
        inicializarSolicitante();
        configurarCalculoDiasHabiles();
        configurarEnvioFormulario();
    });

    function obtenerDatosDesdeJWT() {
        const token = localStorage.getItem('jwtToken');
        if (!token) return null;
        try {
            const base64Url = token.split('.')[1];
            if (!base64Url) return null;
            const base64 = base64Url.replace(/-/g, '+').replace(/_/g, '/');
            const jsonPayload = decodeURIComponent(atob(base64).split('').map(c => {
                return '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2);
            }).join(''));
            return JSON.parse(jsonPayload);
        } catch (e) {
            console.error("❌ Error al decodificar JWT:", e);
            return null;
        }
    }

    async function inicializarSolicitante() {
        const payload = obtenerDatosDesdeJWT();
        const inputHiddenId = document.getElementById('id_employee');
        const inputNombre = document.getElementById('nombre_solicitante');

        if (!payload || (!payload.id_employee && !payload.id && !payload.userId)) {
            alert('⚠️ No se pudo verificar la sesión. Por favor vuelve a iniciar sesión.');
            window.location.href = '../login.html';
            return;
        }

        const idEmpleado = payload.id_employee || payload.id || payload.userId;
        if (inputHiddenId) inputHiddenId.value = idEmpleado;

        const nombreJWT = payload.nombre_completo || 
                        payload.nombre || 
                        (payload.name ? `${payload.name} ${payload.last_name || payload.apellidos || ''}` : null) ||
                        payload.usuario;

        if (nombreJWT && String(nombreJWT).trim() !== '') {
            if (inputNombre) inputNombre.value = String(nombreJWT).trim();
            return;
        }

        try {
            const token = localStorage.getItem('jwtToken') || '';
            const res = await fetch(`${API_BASE}/vacaciones`, {
                headers: {
                    'Authorization': token ? `Bearer ${token}` : ''
                }
            });

            if (res.ok) {
                const solicitudes = await res.json();
                if (Array.isArray(solicitudes) && solicitudes.length > 0 && solicitudes[0].nombre_empleado) {
                    if (inputNombre) inputNombre.value = solicitudes[0].nombre_empleado;
                    return;
                }
            }
        } catch (err) {
            console.error("❌ Error al consultar nombre de empleado:", err);
        }

        if (inputNombre) inputNombre.value = `Empleado ID #${idEmpleado}`;
    }

    // MODIFICACIÓN: Integración del cálculo de días hábiles omitiendo festivos LFT y fines de semana
    function configurarCalculoDiasHabiles() {
        const inputInicio = document.getElementById('fecha_inicio');
        const inputFin = document.getElementById('fecha_fin');
        const inputDias = document.getElementById('dias_tomados');

        if (!inputInicio || !inputFin || !inputDias) return;

        function calcularDiasHabiles() {
            const fInicioVal = inputInicio.value;
            const fFinVal = inputFin.value;

            if (!fInicioVal || !fFinVal) return;

            const [yearI, monthI, dayI] = fInicioVal.split('-').map(Number);
            const [yearF, monthF, dayF] = fFinVal.split('-').map(Number);

            const fechaActual = new Date(yearI, monthI - 1, dayI);
            const fechaFin = new Date(yearF, monthF - 1, dayF);

            if (fechaFin < fechaActual) {
                alert('⚠️ La fecha de fin no puede ser anterior a la fecha de inicio.');
                inputFin.value = '';
                inputDias.value = '';
                return;
            }

            let diasHabiles = 0;
            const cacheFestivosAnio = {};

            while (fechaActual <= fechaFin) {
                const diaSemana = fechaActual.getDay();
                const anio = fechaActual.getFullYear();
                const mes = String(fechaActual.getMonth() + 1).padStart(2, '0');
                const dia = String(fechaActual.getDate()).padStart(2, '0');
                const fechaClave = `${anio}-${mes}-${dia}`;

                if (!cacheFestivosAnio[anio]) {
                    cacheFestivosAnio[anio] = obtenerFestivosOficialesMexico(anio);
                }

                // Omitir Sábados (6), Domingos (0) y Días Festivos LFT
                if (diaSemana !== 0 && diaSemana !== 6 && !cacheFestivosAnio[anio].has(fechaClave)) {
                    diasHabiles++;
                }

                fechaActual.setDate(fechaActual.getDate() + 1);
            }

            inputDias.value = diasHabiles;
        }

        inputInicio.addEventListener('change', calcularDiasHabiles);
        // El servidor tiene la última palabra (los socios están exentos), pero avisamos desde aquí
        inputInicio.addEventListener('change', () => mostrarMotivoExtemporanea(esFechaExtemporanea(inputInicio.value)));
        inputFin.addEventListener('change', calcularDiasHabiles);
    }

    function configurarEnvioFormulario() {
        const form = document.getElementById('form-vacaciones');
        const btnGuardar = document.getElementById('guardar');
        if (!form || !btnGuardar) return;

        form.addEventListener('submit', async (e) => {
            e.preventDefault();

            const idEmployee = document.getElementById('id_employee').value;
            const fechaInicio = document.getElementById('fecha_inicio').value;
            const fechaFin = document.getElementById('fecha_fin').value;
            const diasTomados = parseInt(document.getElementById('dias_tomados').value, 10);

            if (!idEmployee) {
                alert('⚠️ Error de autenticación: No se identificó el empleado.');
                return;
            }

            if (!fechaInicio || !fechaFin || isNaN(diasTomados) || diasTomados <= 0) {
                alert('⚠️ Por favor selecciona un rango de fechas válido con al menos 1 día hábil.');
                return;
            }

            const inputMotivo = document.getElementById('motivo_extemporanea');
            const bloqueMotivo = document.getElementById('bloqueExtemporanea');
            const motivoExtemporanea = (bloqueMotivo && !bloqueMotivo.hidden && inputMotivo) ? inputMotivo.value.trim() : '';
            if (bloqueMotivo && !bloqueMotivo.hidden && motivoExtemporanea.length < MIN_MOTIVO_EXTEMPORANEA) {
                alert(`⚠️ Tu solicitud es extemporánea. Escribe el motivo (mínimo ${MIN_MOTIVO_EXTEMPORANEA} caracteres).`);
                if (inputMotivo) inputMotivo.focus();
                return;
            }

            const residente = esResidenteObra();
            const inputExcel = document.getElementById('excel_obra');
            const inputPlan = document.getElementById('plan_delegacion');
            const excelObra = residente && inputExcel ? inputExcel.files[0] : null;
            const planDelegacion = residente && inputPlan ? inputPlan.files[0] : null;
            // Antes de la vigencia solo se revisa el archivo que sí se anexó
            const revisarSi = (archivo, ...args) => (anexosObligatorios() || archivo ? revisarArchivo(archivo, ...args) : null);
            if (residente) {
                const error = revisarSi(excelObra, EXTENSIONES_EXCEL, '⚠️ Anexa el Excel actualizado del programa de obra (Gantt y volúmenes de obra).')
                    || revisarSi(planDelegacion, EXTENSIONES_PLAN, '⚠️ Anexa tu plan de delegación (Word o PDF) indicando a quién dejas encargado.');
                if (error) {
                    alert(error);
                    return;
                }
            }

            const textoOriginalBtn = btnGuardar.textContent;
            btnGuardar.disabled = true;
            btnGuardar.textContent = '⏳ Enviando...';
            btnGuardar.style.cursor = 'not-allowed';

            const payload = {
                id_employee: parseInt(idEmployee, 10),
                fecha_inicio: fechaInicio,
                fecha_fin: fechaFin,
                dias_tomados: diasTomados
            };
            if (motivoExtemporanea) payload.motivo_extemporanea = motivoExtemporanea;

            try {
                const token = localStorage.getItem('jwtToken') || '';
                const headers = { 'Authorization': token ? `Bearer ${token}` : '' };
                let body;
                if (residente && (excelObra || planDelegacion)) {
                    // Con archivo se manda como formulario; el navegador pone el Content-Type solo
                    body = new FormData();
                    Object.entries(payload).forEach(([k, v]) => body.append(k, v));
                    if (excelObra) body.append('excel_obra', excelObra);
                    if (planDelegacion) body.append('plan_delegacion', planDelegacion);
                } else {
                    headers['Content-Type'] = 'application/json';
                    body = JSON.stringify(payload);
                }
                const res = await fetch(`${API_BASE}/vacaciones`, { method: 'POST', headers, body });

                const data = await res.json();
                if (!res.ok && data.codigo === 'requiere_motivo') {
                    // El servidor detectó que es extemporánea: mostramos el campo del motivo
                    mostrarMotivoExtemporanea(true);
                    if (inputMotivo) inputMotivo.focus();
                }
                if (!res.ok) throw new Error(data.error || 'Error al registrar la solicitud.');

                alert(data.message || '🎉 Solicitud de vacaciones registrada correctamente.');

                window.location.href = '../principal.html?panel=residentes';

            } catch (err) {
                console.error('❌ Error en solicitud de vacaciones:', err);
                alert(`❌ ${err.message}`);

                btnGuardar.disabled = false;
                btnGuardar.textContent = textoOriginalBtn;
                btnGuardar.style.cursor = 'pointer';
            }
        });
    }
})();