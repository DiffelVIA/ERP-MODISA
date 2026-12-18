require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const {
  iniciarWhatsApp,
  verificarYNotificarContratosSinFirma,
  verificarYNotificarMinutasPendientes,
  notificarEstatusMatutinoFlotilla,
  verificarYNotificarFlotillaSinResguardo
} = require('./src/services/whatsapp');
const authRouter = require('./src/routes/auth');
const projectsRouter = require('./src/routes/projects');
const categoriesRouter = require('./src/routes/categories');
const employeesRouter = require('./src/routes/employees');
const minutesRouter = require('./src/routes/minutes');
const materialesRouter = require('./src/routes/materials');
const creditosRouter = require('./src/routes/credits');
const contratosRouter = require('./src/routes/contracts');
const pagosRouter = require('./src/routes/payments');
const dashboardRouter = require('./src/routes/dashboardBackend');
const supervisionRouter = require('./src/routes/supervision');
const kpiRouter = require('./src/routes/kpi');
const vacacionesRouter = require('./src/routes/vacaciones');
const vehiclesRouter = require('./src/routes/vehicles');
const {
  router: prestamosRouter,
  verificarYNotificarPrestamosPorVencer
} = require('./src/routes/loans');

app.use('/api/auth/google', authRouter);
app.use('/api/auth', authRouter);
app.use('/api/proyectos', projectsRouter);
app.use('/api/projects-report', (req, res, next) => {
  req.url = '/report' + req.url;
  next();
}, projectsRouter);

app.use('/api/empleados', employeesRouter);
app.use('/api/materiales', materialesRouter);
app.use('/api/creditos', creditosRouter);
app.use('/api/contratos', contratosRouter);
app.use('/api/pagos', pagosRouter);
app.use('/api/dashboardBackend', dashboardRouter);

app.use('/api/supervision', supervisionRouter);
app.use('/api/kpi', kpiRouter);

app.use('/api/vacaciones', vacacionesRouter);
app.use('/api/direccion', require('./src/routes/direccion'));
app.use('/api/prestamos', prestamosRouter);
app.use('/api/camionetas', vehiclesRouter);

app.use('/api', categoriesRouter);
app.use('/api', minutesRouter);

app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: 'El archivo excede el tamaño máximo permitido de 10 MB.' });
  }
  console.error('❌ Error no controlado en el servidor:', err);
  return res.status(err && err.status ? err.status : 500).json({
    error: 'Ocurrió un error interno en el servidor.'
  });
});

const MODO_LOCAL = process.env.MODO_LOCAL === 'true';
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Servidor corriendo en el puerto ${PORT}`);
  if (MODO_LOCAL) {
    console.log('MODO_LOCAL activo: Whatsapp y tareas programadas desactivadas');
    return;
  }
  iniciarWhatsApp();

  const PROGRAMAR_HORA = 8;
  const PROGRAMAR_MINUTO = 30;
  const ZONA_HORARIA = 'America/Mexico_City';

  const calcularTiempoSiguienteEjecucion = () => {
      const ahora = new Date();
      const partes = new Intl.DateTimeFormat('en-US', {
          timeZone: ZONA_HORARIA,
          hour12: false,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit'
      }).formatToParts(ahora);

      const mapa = {};
      for (const p of partes) {
          mapa[p.type] = parseInt(p.value, 10);
      }

      const horaActualMx = mapa.hour === 24 ? 0 : mapa.hour;
      const ahoraMxEnMs = Date.UTC(mapa.year, mapa.month - 1, mapa.day, horaActualMx, mapa.minute, mapa.second);
      let objetivoMxEnMs = Date.UTC(mapa.year, mapa.month - 1, mapa.day, PROGRAMAR_HORA, PROGRAMAR_MINUTO, 0);

      if (ahoraMxEnMs >= objetivoMxEnMs) {
          objetivoMxEnMs += 24 * 60 * 60 * 1000;
      }

      return objetivoMxEnMs - ahoraMxEnMs;
  };

  // Periodo de descanso (p. ej. fin de año): con PAUSA_AVISOS=true en Render se callan los
  // recordatorios de seguimiento (contratos, minutas y estatus matutino de flotilla).
  // Siguen los de préstamos y el cierre de resguardo del viernes, que cuidan dinero y vehículos.
  const avisosEnPausa = () => String(process.env.PAUSA_AVISOS || '').trim().toLowerCase() === 'true';
  const diaSemanaMx = () => new Intl.DateTimeFormat('en-US', { timeZone: ZONA_HORARIA, weekday: 'short' }).format(new Date());
  // El seguimiento de contratos se manda solo martes y viernes (antes era diario y se sentía invasivo).
  const DIAS_SEGUIMIENTO_CONTRATOS = ['Tue', 'Fri'];

  const ejecutarRevisionesDiarias = async () => {
      const enPausa = avisosEnPausa();
      if (enPausa) {
          console.log('⏸️ PAUSA_AVISOS activa: hoy no se envían recordatorios de contratos ni de minutas.');
      }

      if (!enPausa && DIAS_SEGUIMIENTO_CONTRATOS.includes(diaSemanaMx())) {
          try {
              await verificarYNotificarContratosSinFirma();
          } catch (err) {
              console.error('❌ Error en tarea programada de contratos:', err.message);
          }
      }

      if (!enPausa) {
          try {
              await verificarYNotificarMinutasPendientes();
          } catch (err) {
              console.error('❌ Error en tarea programada de minutas:', err.message);
          }
      }

      try {
          await verificarYNotificarPrestamosPorVencer();
      } catch (err) {
          console.error('❌ Error en tarea programada de préstamos:', err.message);
      }
  };

  const iniciarCronDiario = () => {
      const msFaltantes = calcularTiempoSiguienteEjecucion();
      console.log(`⏱️ Próxima verificación automática (contratos, minutas y préstamos) programada en ${(msFaltantes / 1000 / 60 / 60).toFixed(2)} horas (8:30 AM hora México).`);

      setTimeout(() => {
          ejecutarRevisionesDiarias();
          setInterval(ejecutarRevisionesDiarias, 24 * 60 * 60 * 1000);
      }, msFaltantes);
  };

  iniciarCronDiario();

  let ultimaEjecucionMatutinaFlotilla = '';
  let ultimaEjecucionCierreViernesFlotilla = '';
  let ultimaEjecucionEntregaSalida = '';

  const revisarHorariosFlotilla = async () => {
      try {
          const ahora = new Date();
          const partes = new Intl.DateTimeFormat('en-US', {
              timeZone: ZONA_HORARIA,
              hour12: false,
              weekday: 'short',
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit'
          }).formatToParts(ahora);

          const mapa = {};
          for (const p of partes) {
              mapa[p.type] = p.value;
          }

          const diaSemana = mapa.weekday;
          const fechaClave = `${mapa.year}-${mapa.month}-${mapa.day}`;
          const hora = parseInt(mapa.hour === '24' ? '0' : mapa.hour, 10);
          const minuto = parseInt(mapa.minute, 10);

          const diasHabiles = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
          if (diasHabiles.includes(diaSemana) && hora === 9 && minuto === 0 && !avisosEnPausa()) {
              if (ultimaEjecucionMatutinaFlotilla !== fechaClave) {
                  const resMatutino = await notificarEstatusMatutinoFlotilla();
                  if (resMatutino && resMatutino.success !== false) {
                      ultimaEjecucionMatutinaFlotilla = fechaClave;
                  }
              }
          }

          // Entrega previa a vacaciones del Residente de obra (reglamento punto 23): 9:15, después
          // del corte de las 9:00. Si el servidor estuvo dormido, se intenta en cualquier momento
          // posterior del día; la bitácora de eventos evita avisos o incidencias duplicadas.
          const despuesDe915 = hora > 9 || (hora === 9 && minuto >= 15);
          if (diasHabiles.includes(diaSemana) && despuesDe915 && !avisosEnPausa()) {
              if (ultimaEjecucionEntregaSalida !== fechaClave) {
                  ultimaEjecucionEntregaSalida = fechaClave;
                  const r = await vacacionesRouter.revisarEntregasSalidaVacaciones();
                  console.log(`🏖️ Entrega previa a vacaciones: ${r.recordatorios} recordatorio(s), ${r.incidencias} incidencia(s).`);
              }
          }

          if (diaSemana === 'Fri' && hora === 20 && minuto === 0) {
              if (ultimaEjecucionCierreViernesFlotilla !== fechaClave) {
                  const resCierre = await verificarYNotificarFlotillaSinResguardo();
                  if (resCierre && resCierre.success !== false) {
                      ultimaEjecucionCierreViernesFlotilla = fechaClave;
                  }
              }
          }
      } catch (err) {
          console.error('❌ Error en tareas programadas de flotilla:', err.message);
      }
  };

  setInterval(revisarHorariosFlotilla, 30 * 1000);
  console.log('⏱️ Programador de flotilla activo (Lunes a Viernes 9:00 AM | Cierre Viernes 8:00 PM hora México).');
});