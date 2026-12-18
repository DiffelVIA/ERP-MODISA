// Entrega previa a vacaciones del Residente de obra (reglamento punto 23).
// Se llega desde el enlace del correo de recordatorio; siempre exige sesión iniciada.
(() => {
    const API_BASE = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
        ? 'http://localhost:3000/api'
        : 'https://erp-modisa.onrender.com/api';
    const MAX_MB = 10;
    const EXT_EXCEL = ['.xlsx', '.xlsm', '.xls'];
    const EXT_PLAN = ['.docx', '.doc', '.pdf'];

    const idVacacion = new URLSearchParams(window.location.search).get('id');
    const estado = document.getElementById('estadoEntrega');
    const form = document.getElementById('form-entrega');
    const boton = document.getElementById('btnEntregar');

    // Fechas legibles: 2027-01-11 → lunes 11 de enero de 2027
    const legible = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString('es-MX', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'
    });

    function irALogin() {
        // Al volver del login regresamos aquí (login.js solo acepta esta página como destino)
        localStorage.setItem('volverTrasLogin', `/Residentes/entrega_salida.html?id=${idVacacion}`);
        localStorage.removeItem('jwtToken');
        sessionStorage.removeItem('usuarioMODISA');
        window.location.href = '/';
    }

    function mostrar(texto, color = '#1e293b') {
        estado.textContent = texto;
        estado.style.color = color;
    }

    function revisar(archivo, extensiones, falta) {
        const nombre = archivo ? archivo.name.toLowerCase() : '';
        if (!archivo || !extensiones.some(ext => nombre.endsWith(ext))) return falta;
        if (archivo.size > MAX_MB * 1024 * 1024) return `"${archivo.name}" pesa más de ${MAX_MB} MB.`;
        return null;
    }

    async function cargar() {
        if (!/^\d+$/.test(idVacacion || '')) {
            mostrar('El enlace no es válido. Ábrelo de nuevo desde tu correo.', '#b91c1c');
            return;
        }
        const token = localStorage.getItem('jwtToken');
        if (!token) return irALogin();

        try {
            const res = await fetch(`${API_BASE}/vacaciones/${idVacacion}/entrega-salida`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            if (res.status === 401) return irALogin();
            // Ya estamos aquí con sesión: el destino guardado no debe afectar el siguiente login
            localStorage.removeItem('volverTrasLogin');
            const data = await res.json();
            if (!res.ok) {
                mostrar(data.error || 'No se pudo cargar la entrega.', '#b91c1c');
                return;
            }

            const limite = `${legible(data.fecha_limite)} antes de las ${data.hora_limite} h`;
            let texto = `${data.nombre}: vacaciones del ${legible(data.fecha_inicio)} al ${legible(data.fecha_fin)}. ` +
                `Fecha límite de entrega: ${limite}.`;
            if (data.entregado_en) {
                texto += ` ✅ Ya entregaste el ${data.entregado_en}. Si cambió algo, puedes volver a enviar.`;
            }
            if (!data.abierta) {
                mostrar(`${texto} Tus vacaciones ya iniciaron: la entrega está cerrada.`, '#64748b');
                return;
            }
            mostrar(texto);
            form.hidden = false;
        } catch (err) {
            console.error('❌ Error al cargar la entrega:', err);
            mostrar('No hay conexión con el servidor. Intenta de nuevo en unos minutos.', '#b91c1c');
        }
    }

    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const excel = document.getElementById('excel_obra').files[0];
        const plan = document.getElementById('plan_delegacion').files[0];
        const error = revisar(excel, EXT_EXCEL, 'Anexa el Excel actualizado del programa de obra.')
            || revisar(plan, EXT_PLAN, 'Anexa tu plan de delegación (Word o PDF).');
        if (error) {
            alert(`⚠️ ${error}`);
            return;
        }

        const cuerpo = new FormData();
        cuerpo.append('excel_obra', excel);
        cuerpo.append('plan_delegacion', plan);
        boton.disabled = true;
        boton.textContent = '⏳ Enviando...';
        try {
            const res = await fetch(`${API_BASE}/vacaciones/${idVacacion}/entrega-salida`, {
                method: 'POST',
                headers: { Authorization: `Bearer ${localStorage.getItem('jwtToken') || ''}` },
                body: cuerpo
            });
            if (res.status === 401) return irALogin();
            const data = await res.json();
            if (!res.ok) throw new Error(data.error || 'No se pudo completar la entrega.');
            alert(data.message);
            window.location.href = '../principal.html?panel=residentes';
        } catch (err) {
            alert(`❌ ${err.message}`);
            boton.disabled = false;
            boton.textContent = 'Entregar archivos';
        }
    });

    document.addEventListener('DOMContentLoaded', cargar);
})();
