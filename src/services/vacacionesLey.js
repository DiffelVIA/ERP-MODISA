// Reglas de vacaciones según la LFT (art. 76, reforma 2023) y el reglamento interno.
// Fuente única: cualquier ruta que necesite días de ley o el periodo vigente usa este archivo.

// Convierte un Date (o texto 'YYYY-MM-DD...') a texto 'YYYY-MM-DD' sin brincos de zona horaria
function aTexto(fecha) {
  if (!fecha) return null;
  if (typeof fecha === 'string') return fecha.slice(0, 10);
  const y = fecha.getFullYear();
  const m = String(fecha.getMonth() + 1).padStart(2, '0');
  const d = String(fecha.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Aniversario número `anios` (el 29 de febrero se recorre al 28 en años no bisiestos)
function aniversario(ingresoTexto, anios) {
  const [y, m, d] = ingresoTexto.split('-').map(Number);
  const anio = y + anios;
  const ultimoDiaMes = new Date(anio, m, 0).getDate();
  return `${anio}-${String(m).padStart(2, '0')}-${String(Math.min(d, ultimoDiaMes)).padStart(2, '0')}`;
}

// Años completos entre el ingreso y una fecha
function aniosCumplidos(ingreso, fecha) {
  const ingresoTexto = aTexto(ingreso);
  const fechaTexto = aTexto(fecha);
  if (!ingresoTexto || !fechaTexto || fechaTexto < ingresoTexto) return 0;

  let anios = Number(fechaTexto.slice(0, 4)) - Number(ingresoTexto.slice(0, 4));
  if (aniversario(ingresoTexto, anios) > fechaTexto) anios--;
  return Math.max(0, anios);
}

// Tabla del art. 76 LFT
function diasPorLey(anios) {
  if (anios < 1) return 0;
  if (anios <= 5) return 10 + anios * 2;          // 1→12, 2→14, 3→16, 4→18, 5→20
  return 22 + Math.floor((anios - 6) / 5) * 2;    // 6-10→22, 11-15→24, 16-20→26…
}

// Inicio del periodo al que pertenece una fecha (último aniversario; en el primer año, el ingreso)
function inicioPeriodo(ingreso, fecha) {
  const ingresoTexto = aTexto(ingreso);
  return aniversario(ingresoTexto, aniosCumplidos(ingresoTexto, fecha));
}

// Periodo al que se cargan los días de una solicitud:
// el que diga periodo_aplica (adelantos) o, si va vacío, el de su fecha de inicio.
function periodoDeSolicitud(ingreso, solicitud) {
  return aTexto(solicitud.periodo_aplica) || inicioPeriodo(ingreso, solicitud.fecha_inicio);
}

// Saldo del periodo vigente. `solicitudes` = solo las aprobadas del empleado.
function resumenPeriodo(ingreso, solicitudes = [], hoy = new Date()) {
  if (!ingreso) {
    return { dias_ley: 0, dias_tomados: 0, dias_restantes: 0, inicio_periodo: null, proxima_renovacion: null };
  }
  const ingresoTexto = aTexto(ingreso);
  const anios = aniosCumplidos(ingresoTexto, hoy);
  const inicio = aniversario(ingresoTexto, anios);
  const diasLey = diasPorLey(anios);

  const diasTomados = solicitudes
    .filter((s) => periodoDeSolicitud(ingresoTexto, s) === inicio)
    .reduce((total, s) => total + (Number(s.dias_tomados) || 0), 0);

  return {
    dias_ley: diasLey,
    dias_tomados: diasTomados,
    dias_restantes: diasLey - diasTomados,
    inicio_periodo: inicio,
    proxima_renovacion: aniversario(ingresoTexto, anios + 1),
  };
}

// ---------- Días hábiles (lunes a viernes, sin descanso obligatorio del art. 74 LFT) ----------

// N-ésimo lunes (u otro día) de un mes. mes: 1-12, diaSemana: 0=domingo … 1=lunes
function nEsimoDia(anio, mes, diaSemana, n) {
  const primero = new Date(anio, mes - 1, 1).getDay();
  const dia = 1 + ((diaSemana - primero + 7) % 7) + (n - 1) * 7;
  return `${anio}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

function festivosLFT(anio) {
  const festivos = new Set([
    `${anio}-01-01`,            // Año Nuevo
    nEsimoDia(anio, 2, 1, 1),   // 1er lunes de febrero
    nEsimoDia(anio, 3, 1, 3),   // 3er lunes de marzo
    `${anio}-05-01`,            // Día del Trabajo
    `${anio}-09-16`,            // Independencia
    nEsimoDia(anio, 11, 1, 3),  // 3er lunes de noviembre
    `${anio}-12-25`,            // Navidad
  ]);
  if ((anio - 2024) % 6 === 0) festivos.add(`${anio}-10-01`); // Transmisión del Poder Ejecutivo (2024, 2030…)
  return festivos;
}

const FECHA_REGEX = /^\d{4}-\d{2}-\d{2}$/;

// ¿Es una fecha real con formato 'YYYY-MM-DD'? (rechaza '2026-02-31')
function esFechaValida(texto) {
  if (typeof texto !== 'string' || !FECHA_REGEX.test(texto)) return false;
  const [y, m, d] = texto.split('-').map(Number);
  const f = new Date(y, m - 1, d);
  return f.getFullYear() === y && f.getMonth() === m - 1 && f.getDate() === d;
}

function diasHabiles(inicioTexto, finTexto) {
  const [yi, mi, di] = inicioTexto.split('-').map(Number);
  const [yf, mf, df] = finTexto.split('-').map(Number);
  const actual = new Date(yi, mi - 1, di);
  const fin = new Date(yf, mf - 1, df);
  const cache = {};
  let total = 0;
  while (actual <= fin) {
    const anio = actual.getFullYear();
    cache[anio] ||= festivosLFT(anio);
    const diaSemana = actual.getDay();
    if (diaSemana !== 0 && diaSemana !== 6 && !cache[anio].has(aTexto(actual))) total++;
    actual.setDate(actual.getDate() + 1);
  }
  return total;
}

// Fecha que queda `n` días hábiles ANTES de `fechaTexto` (sin contarla). Ej.: lunes, 2 → jueves.
// Se usa para la entrega previa a vacaciones del Residente de obra (recordatorios y fecha límite).
function restarDiasHabiles(fechaTexto, n) {
  const [y, m, d] = fechaTexto.split('-').map(Number);
  const actual = new Date(y, m - 1, d);
  const cache = {};
  let contados = 0;
  while (contados < n) {
    actual.setDate(actual.getDate() - 1);
    const anio = actual.getFullYear();
    cache[anio] ||= festivosLFT(anio);
    const diaSemana = actual.getDay();
    if (diaSemana !== 0 && diaSemana !== 6 && !cache[anio].has(aTexto(actual))) contados++;
  }
  return aTexto(actual);
}

function sumarDias(fecha, dias) {
  const f = new Date(fecha.getFullYear(), fecha.getMonth(), fecha.getDate());
  f.setDate(f.getDate() + dias);
  return aTexto(f);
}

// ---------- ¿A qué periodo se cargan los días de una solicitud nueva? ----------
// Reglamento: se usan primero los días del periodo de la fecha de inicio. Solo cuando ese
// periodo ya no tiene días (o en el primer año), la solicitud es ADELANTO del siguiente
// periodo y requiere autorización de Dirección Operativa.
// `previas` = solicitudes pendientes y aprobadas del empleado.
// Devuelve { periodoAplica: null } (normal), { periodoAplica: 'YYYY-MM-DD' } (adelanto) o { error }.
function decidirPeriodo(ingreso, fechaInicio, dias, previas = []) {
  const ingresoTexto = aTexto(ingreso);
  const usadosEn = (periodo) => previas
    .filter((s) => periodoDeSolicitud(ingresoTexto, s) === periodo)
    .reduce((total, s) => total + (Number(s.dias_tomados) || 0), 0);

  const anios = aniosCumplidos(ingresoTexto, fechaInicio);
  const periodo = aniversario(ingresoTexto, anios);
  const disponibles = diasPorLey(anios) - usadosEn(periodo);

  if (dias <= disponibles) return { periodoAplica: null };

  if (disponibles > 0) {
    return {
      error: `Para esas fechas te quedan ${disponibles} días del periodo que inició el ${periodo} y pediste ${dias}. ` +
        `Solicita primero tus ${disponibles} días; cuando se agoten, los siguientes se piden como adelanto.`
    };
  }

  const siguiente = aniversario(ingresoTexto, anios + 1);
  const disponiblesSiguiente = diasPorLey(anios + 1) - usadosEn(siguiente);
  if (dias <= disponiblesSiguiente) return { periodoAplica: siguiente };

  return {
    error: `No tienes días disponibles para esas fechas, y como adelanto del periodo que inicia el ${siguiente} ` +
      `solo quedarían ${Math.max(0, disponiblesSiguiente)}. Pediste ${dias}.`
  };
}

module.exports = {
  aTexto, aniversario, aniosCumplidos, diasPorLey, inicioPeriodo, periodoDeSolicitud, resumenPeriodo,
  festivosLFT, esFechaValida, diasHabiles, restarDiasHabiles, sumarDias, decidirPeriodo,
};
