// Módulo de Dirección. La pantalla solo esconde botones por comodidad:
// quien decide los permisos es el servidor (rol del token).
const API_URL = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'
  ? 'http://localhost:3000/api'
  : 'https://erp-modisa.onrender.com/api';

const TIPOS_PERMISO_TEXTO = {
  incapacidad: 'Incapacidad',
  maternidad: 'Maternidad',
  paternidad: 'Paternidad',
  home_office: 'Home office',
  otro: 'Otro',
};

let sesion = { es_director: false, tipos_incidencia: {}, tipos_permiso: [] };
let empleados = [];
let incidencias = [];
let permisos = [];
let accionModal = null;

const $ = (id) => document.getElementById(id);

function escapeHTML(valor) {
  if (valor === null || valor === undefined) return '';
  return String(valor)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

async function api(ruta, opciones = {}) {
  const token = localStorage.getItem('jwtToken');
  const respuesta = await fetch(`${API_URL}/direccion${ruta}`, {
    ...opciones,
    headers: {
      Authorization: token ? `Bearer ${token}` : '',
      ...(opciones.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (respuesta.status === 401) {
    window.location.href = '/index.html';
    throw new Error('Sesión expirada');
  }
  const datos = respuesta.headers.get('content-type')?.includes('application/json') ? await respuesta.json() : null;
  if (!respuesta.ok) throw new Error((datos && datos.error) || 'Error en el servidor');
  return datos;
}

const tarjeta = (valor, etiqueta, clase = '') =>
  `<div class="dir-tarjeta ${clase}"><div class="dir-tarjeta-valor">${escapeHTML(valor)}</div><div class="dir-tarjeta-etiqueta">${escapeHTML(etiqueta)}</div></div>`;

// ------------------------------------------------------------------ Incidencias
function renderIncidencias() {
  const propuestas = incidencias.filter((i) => i.estado === 'propuesta').length;
  const confirmadas = incidencias.filter((i) => i.estado === 'confirmada').length;
  const justificadas = incidencias.filter((i) => i.estado === 'propuesta' && i.justificacion).length;
  $('resumenIncidencias').innerHTML =
    tarjeta(propuestas, sesion.es_director ? 'Por revisar' : 'En revisión', propuestas ? 'alerta' : 'ok') +
    tarjeta(justificadas, 'Con justificación del empleado') +
    tarjeta(confirmadas, 'Confirmadas');

  if (incidencias.length === 0) {
    $('cuerpoIncidencias').innerHTML = '<tr><td colspan="9" class="tabla-vacia">Sin incidencias registradas.</td></tr>';
    return;
  }
  $('cuerpoIncidencias').innerHTML = incidencias.map((i) => {
    let acciones = '';
    if (sesion.es_director) {
      if (i.estado === 'propuesta') {
        acciones += `<button type="button" class="btn" data-action="confirmar" data-id="${i.id_incidencia}">Confirmar</button>`;
        acciones += `<button type="button" class="btn" data-action="descartar" data-id="${i.id_incidencia}">Descartar</button>`;
      }
      acciones += `<button type="button" class="btn" data-action="eliminar-incidencia" data-id="${i.id_incidencia}">Eliminar</button>`;
    } else if (i.estado === 'propuesta') {
      acciones = `<button type="button" class="btn" data-action="justificar" data-id="${i.id_incidencia}">${i.justificacion ? 'Editar justificación' : 'Justificar'}</button>`;
    }
    return `<tr>
      <td>${escapeHTML(i.empleado)}</td>
      <td>${escapeHTML(i.fecha)}</td>
      <td>${escapeHTML(i.tipo_texto)}</td>
      <td>${escapeHTML(i.descripcion)}</td>
      <td>${i.origen === 'automatica' ? '🤖 Automática' : '✍️ Manual'}</td>
      <td><span class="dir-estado ${escapeHTML(i.estado)}">${escapeHTML(i.estado)}</span></td>
      <td>${escapeHTML(i.justificacion) || '—'}</td>
      <td>${escapeHTML(i.comentario_director) || '—'}</td>
      <td>${acciones || '—'}</td>
    </tr>`;
  }).join('');
}

async function cargarIncidencias() {
  try {
    incidencias = await api('/incidencias');
    renderIncidencias();
  } catch (error) {
    $('cuerpoIncidencias').innerHTML = `<tr><td colspan="9" class="tabla-vacia">${escapeHTML(error.message)}</td></tr>`;
  }
}

// ------------------------------------------------------------------ Permisos especiales
function renderPermisos() {
  if (permisos.length === 0) {
    $('cuerpoPermisos').innerHTML = '<tr><td colspan="8" class="tabla-vacia">Sin permisos especiales registrados.</td></tr>';
    return;
  }
  $('cuerpoPermisos').innerHTML = permisos.map((p) => `<tr>
      <td>${escapeHTML(p.empleado)}</td>
      <td>${escapeHTML(TIPOS_PERMISO_TEXTO[p.tipo] || p.tipo)}</td>
      <td>${escapeHTML(p.fecha_inicio)}</td>
      <td>${escapeHTML(p.fecha_fin)}</td>
      <td>${escapeHTML(p.dias_habiles)}</td>
      <td>${escapeHTML(p.folio) || '—'}</td>
      <td>${escapeHTML(p.comentarios) || '—'}</td>
      <td>${sesion.es_director
        ? `<button type="button" class="btn" data-action="editar-permiso" data-id="${p.id_permiso}">Corregir</button>
           <button type="button" class="btn" data-action="eliminar-permiso" data-id="${p.id_permiso}">Eliminar</button>`
        : '—'}</td>
    </tr>`).join('');
}

async function cargarPermisos() {
  try {
    permisos = await api('/permisos');
    renderPermisos();
  } catch (error) {
    $('cuerpoPermisos').innerHTML = `<tr><td colspan="8" class="tabla-vacia">${escapeHTML(error.message)}</td></tr>`;
  }
}

// ------------------------------------------------------------------ Tiempos de respuesta
async function cargarTiempos() {
  try {
    const t = await api('/kpis/tiempos');
    const valor = (r) => (r.promedio === null ? '—' : `${r.promedio} días`);
    const atrasadas = t.pendientes_director.filter((p) => p.esperando_director >= t.alerta_dias).length;
    $('resumenTiempos').innerHTML =
      tarjeta(valor(t.director), `Promedio Dirección (${t.director.cantidad} solicitudes)`) +
      tarjeta(t.pendientes_director.length, 'Esperando a Dirección', t.pendientes_director.length ? 'alerta' : 'ok') +
      tarjeta(atrasadas, `Con ${t.alerta_dias}+ días hábiles sin respuesta`, atrasadas ? 'alerta' : 'ok') +
      tarjeta(t.pendientes_jefe.length, 'Esperando a jefe inmediato');

    $('cuerpoJefes').innerHTML = t.jefes.length
      ? t.jefes.map((j) => `<tr><td>${escapeHTML(j.nombre)}</td><td>${j.cantidad}</td><td>${j.promedio}</td><td>${j.mediana}</td><td>${j.maximo}</td></tr>`).join('')
      : '<tr><td colspan="5" class="tabla-vacia">Aún no hay respuestas registradas.</td></tr>';

    const dias = (resuelto, esperando) => {
      if (resuelto !== null && resuelto !== undefined) return resuelto;
      if (esperando === null || esperando === undefined) return '—';
      const clase = esperando >= t.alerta_dias ? 'alerta' : 'propuesta';
      return `<span class="dir-estado ${clase}">esperando ${esperando}</span>`;
    };
    $('cuerpoTiempos').innerHTML = t.detalle.length
      ? t.detalle.map((d) => `<tr>
          <td>${d.id_vacacion}</td>
          <td>${escapeHTML(d.empleado)}</td>
          <td>${escapeHTML(d.solicitada_en) || '—'}</td>
          <td>${escapeHTML(d.quien_jefe) || '—'}</td>
          <td>${escapeHTML(d.jefe_en) || '—'}</td>
          <td>${dias(d.dias_jefe, d.esperando_jefe)}</td>
          <td>${escapeHTML(d.director_en) || '—'}</td>
          <td>${dias(d.dias_director, d.esperando_director)}</td>
          <td>${escapeHTML(d.estado)}</td>
        </tr>`).join('')
      : '<tr><td colspan="9" class="tabla-vacia">Las solicitudes nuevas aparecerán aquí con sus tiempos.</td></tr>';
  } catch (error) {
    $('cuerpoTiempos').innerHTML = `<tr><td colspan="9" class="tabla-vacia">${escapeHTML(error.message)}</td></tr>`;
  }
}

// ------------------------------------------------------------------ Modal
const opcionesEmpleado = (seleccionado) => '<option value="">Selecciona…</option>' + empleados
  .map((e) => `<option value="${e.id_employee}" ${String(e.id_employee) === String(seleccionado) ? 'selected' : ''}>${escapeHTML(e.nombre)}</option>`).join('');

function abrirModal(titulo, camposHTML, alGuardar) {
  $('modalTitulo').textContent = titulo;
  $('modalCampos').innerHTML = camposHTML;
  $('modalError').classList.add('panel-oculto');
  accionModal = alGuardar;
  $('modalDireccion').classList.remove('panel-oculto');
  const primero = $('modalCampos').querySelector('select, input, textarea');
  if (primero) primero.focus();
}

function cerrarModal() {
  $('modalDireccion').classList.add('panel-oculto');
  accionModal = null;
}

const valorCampo = (nombre) => {
  const campo = $('formModal').elements[nombre];
  return campo ? campo.value.trim() : '';
};

function modalPermiso(permiso = null) {
  const p = permiso || {};
  const tipos = sesion.tipos_permiso.map((t) =>
    `<option value="${t}" ${p.tipo === t ? 'selected' : ''}>${TIPOS_PERMISO_TEXTO[t] || t}</option>`).join('');
  abrirModal(permiso ? 'Corregir permiso especial' : 'Registrar permiso especial', `
    <label for="m_emp">Empleado</label><select id="m_emp" name="id_employee" required>${opcionesEmpleado(p.id_employee)}</select>
    <label for="m_tipo">Tipo</label><select id="m_tipo" name="tipo" required>${tipos}</select>
    <div class="dir-fila">
      <div><label for="m_ini">Inicio</label><input id="m_ini" type="date" name="fecha_inicio" value="${escapeHTML(p.fecha_inicio)}" required></div>
      <div><label for="m_fin">Fin</label><input id="m_fin" type="date" name="fecha_fin" value="${escapeHTML(p.fecha_fin)}" required></div>
    </div>
    <label for="m_folio">Folio (IMSS u otro)</label><input id="m_folio" name="folio" maxlength="60" value="${escapeHTML(p.folio)}">
    <label for="m_com">Comentarios</label><textarea id="m_com" name="comentarios" maxlength="500">${escapeHTML(p.comentarios)}</textarea>`,
  async () => {
    const cuerpo = JSON.stringify({
      id_employee: valorCampo('id_employee'), tipo: valorCampo('tipo'),
      fecha_inicio: valorCampo('fecha_inicio'), fecha_fin: valorCampo('fecha_fin'),
      folio: valorCampo('folio'), comentarios: valorCampo('comentarios'),
    });
    if (permiso) await api(`/permisos/${permiso.id_permiso}`, { method: 'PUT', body: cuerpo });
    else await api('/permisos', { method: 'POST', body: cuerpo });
    await cargarPermisos();
  });
}

function modalIncidencia() {
  const tipos = Object.entries(sesion.tipos_incidencia)
    .map(([clave, texto]) => `<option value="${clave}">${escapeHTML(texto)}</option>`).join('');
  const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
  abrirModal('Registrar incidencia', `
    <label for="m_emp">Empleado</label><select id="m_emp" name="id_employee" required>${opcionesEmpleado()}</select>
    <div class="dir-fila">
      <div><label for="m_tipo">Tipo</label><select id="m_tipo" name="tipo" required>${tipos}</select></div>
      <div><label for="m_fecha">Fecha</label><input id="m_fecha" type="date" name="fecha" value="${hoy}" required></div>
    </div>
    <label for="m_desc">Descripción</label><textarea id="m_desc" name="descripcion" maxlength="500" required></textarea>`,
  async () => {
    await api('/incidencias', {
      method: 'POST',
      body: JSON.stringify({
        id_employee: valorCampo('id_employee'), tipo: valorCampo('tipo'),
        fecha: valorCampo('fecha'), descripcion: valorCampo('descripcion'),
      }),
    });
    await cargarIncidencias();
  });
}

function modalResolver(id, estado) {
  abrirModal(estado === 'confirmada' ? 'Confirmar incidencia' : 'Descartar incidencia', `
    <label for="m_com">Comentario de Dirección (opcional)</label>
    <textarea id="m_com" name="comentario" maxlength="500"></textarea>`,
  async () => {
    await api(`/incidencias/${id}/resolver`, {
      method: 'PATCH', body: JSON.stringify({ estado, comentario: valorCampo('comentario') }),
    });
    await cargarIncidencias();
  });
}

function modalJustificar(incidencia) {
  abrirModal('Justificar incidencia', `
    <p class="dir-nota">${escapeHTML(incidencia.tipo_texto)} · ${escapeHTML(incidencia.fecha)}<br>${escapeHTML(incidencia.descripcion)}</p>
    <label for="m_just">Tu justificación</label>
    <textarea id="m_just" name="justificacion" maxlength="1000" required>${escapeHTML(incidencia.justificacion)}</textarea>`,
  async () => {
    await api(`/incidencias/${incidencia.id_incidencia}/justificar`, {
      method: 'PATCH', body: JSON.stringify({ justificacion: valorCampo('justificacion') }),
    });
    await cargarIncidencias();
  });
}

// ------------------------------------------------------------------ Eventos de la página
async function exportarExcel() {
  const token = localStorage.getItem('jwtToken');
  const r = await fetch(`${API_URL}/direccion/exportar`, { headers: { Authorization: token ? `Bearer ${token}` : '' } });
  if (!r.ok) { alert('No se pudo generar el Excel.'); return; }
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = `KPIs_Direccion_${new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })}.xlsx`;
  a.click();
  URL.revokeObjectURL(url);
}

function cambiarVista(vista) {
  document.querySelectorAll('.dir-pestana').forEach((b) => b.classList.toggle('activa', b.dataset.vista === vista));
  document.querySelectorAll('.dir-vista').forEach((s) => s.classList.toggle('panel-oculto', s.id !== `vista-${vista}`));
  if (vista === 'tiempos') cargarTiempos();
}

document.addEventListener('click', async (evento) => {
  const pestana = evento.target.closest('.dir-pestana');
  if (pestana) { cambiarVista(pestana.dataset.vista); return; }

  const boton = evento.target.closest('[data-action]');
  if (!boton) return;
  const id = Number(boton.dataset.id);
  try {
    switch (boton.dataset.action) {
      case 'nuevo-permiso': modalPermiso(); break;
      case 'nueva-incidencia': modalIncidencia(); break;
      case 'exportar': await exportarExcel(); break;
      case 'editar-permiso': modalPermiso(permisos.find((p) => p.id_permiso === id)); break;
      case 'confirmar': modalResolver(id, 'confirmada'); break;
      case 'descartar': modalResolver(id, 'descartada'); break;
      case 'justificar': modalJustificar(incidencias.find((i) => i.id_incidencia === id)); break;
      case 'eliminar-permiso':
        if (confirm('¿Eliminar este permiso especial? No se puede deshacer.')) {
          await api(`/permisos/${id}`, { method: 'DELETE' });
          await cargarPermisos();
        }
        break;
      case 'eliminar-incidencia':
        if (confirm('¿Eliminar esta incidencia? No se puede deshacer.')) {
          await api(`/incidencias/${id}`, { method: 'DELETE' });
          await cargarIncidencias();
        }
        break;
      default: break;
    }
  } catch (error) {
    alert(error.message);
  }
});

$('modalCancelar').addEventListener('click', cerrarModal);
$('modalDireccion').addEventListener('click', (e) => { if (e.target === $('modalDireccion')) cerrarModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') cerrarModal(); });

$('formModal').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!accionModal) return;
  const boton = $('guardar');
  boton.disabled = true;
  try {
    await accionModal();
    cerrarModal();
  } catch (error) {
    $('modalError').textContent = error.message;
    $('modalError').classList.remove('panel-oculto');
  } finally {
    boton.disabled = false;
  }
});

// ------------------------------------------------------------------ Inicio
(async function iniciar() {
  try {
    sesion = await api('/yo');
  } catch (error) {
    return;
  }
  if (sesion.es_director) {
    document.querySelectorAll('.solo-director').forEach((el) => el.classList.remove('panel-oculto'));
    empleados = await api('/empleados').catch(() => []);
  } else {
    $('tituloDireccion').textContent = 'Mis incidencias y permisos especiales';
  }
  await Promise.all([cargarIncidencias(), cargarPermisos()]);
})();
