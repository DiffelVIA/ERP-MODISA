-- Régimen de vacaciones por empleado.
-- ley     = aplica el reglamento completo (valor por defecto).
-- acuerdo = acuerdo personal con Dirección: se registra y se autoriza, pero no se bloquea por saldo.
-- libre   = socios/dueños: se registra sin anticipación mínima ni saldo.
-- Aplicar en producción ANTES de desplegar el código que la usa.
ALTER TABLE employees
  ADD COLUMN regimen_vacaciones ENUM('ley', 'acuerdo', 'libre') NOT NULL DEFAULT 'ley' AFTER hire_date;
