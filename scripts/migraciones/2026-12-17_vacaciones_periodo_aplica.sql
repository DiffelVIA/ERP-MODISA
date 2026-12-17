-- Periodo al que se cargan los días de una solicitud.
-- NULL  = el periodo de su fecha de inicio (caso normal).
-- Fecha = inicio del periodo al que se cargan (adelantos autorizados por Dirección Operativa).
-- Aplicar en producción ANTES de desplegar el código que la usa.
ALTER TABLE vacaciones
  ADD COLUMN periodo_aplica DATE NULL DEFAULT NULL AFTER dias_tomados;
