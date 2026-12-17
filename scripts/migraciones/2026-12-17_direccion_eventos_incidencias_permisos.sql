-- Módulo de Dirección: bitácora de eventos, permisos especiales e incidencias.
-- Solo crea tablas nuevas: no toca datos existentes. Aplicar ANTES de desplegar el código.
SET NAMES utf8mb4;

-- Bitácora única: cada cambio de estado de cualquier módulo. Solo se inserta, nunca se edita ni borra.
CREATE TABLE IF NOT EXISTS eventos (
  id_evento    BIGINT NOT NULL AUTO_INCREMENT,
  modulo       VARCHAR(30)  NOT NULL,             -- vacaciones, contratos, minutas, pagos, direccion…
  id_registro  INT          NOT NULL,             -- id dentro de ese módulo
  evento       VARCHAR(40)  NOT NULL,             -- solicitada, autorizada_jefe, autorizada_director…
  id_employee  INT          NULL,                 -- quién lo hizo (NULL = el sistema)
  detalle      VARCHAR(255) NULL,
  creado_en    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id_evento),
  KEY idx_eventos_registro (modulo, id_registro),
  KEY idx_eventos_fecha (creado_en)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Permisos especiales: solo el Director Operativo los captura.
CREATE TABLE IF NOT EXISTS permisos_especiales (
  id_permiso     INT NOT NULL AUTO_INCREMENT,
  id_employee    INT NOT NULL,
  tipo           ENUM('incapacidad', 'maternidad', 'paternidad', 'home_office', 'otro') NOT NULL,
  fecha_inicio   DATE NOT NULL,
  fecha_fin      DATE NOT NULL,
  dias_habiles   INT  NOT NULL DEFAULT 0,
  folio          VARCHAR(60)  NULL,                -- folio IMSS u otro comprobante
  comentarios    VARCHAR(500) NULL,
  registrado_por INT NOT NULL,
  created_at     TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id_permiso),
  KEY idx_permisos_empleado (id_employee, fecha_inicio),
  CONSTRAINT fk_permisos_empleado FOREIGN KEY (id_employee) REFERENCES employees (id_employee)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Incidencias: las automáticas nacen 'propuesta'; el director confirma o descarta. El empleado puede justificar.
CREATE TABLE IF NOT EXISTS incidencias (
  id_incidencia  INT NOT NULL AUTO_INCREMENT,
  id_employee    INT NOT NULL,
  tipo           VARCHAR(40) NOT NULL,             -- pago_extemporaneo, minuta_atrasada, entrega_tardia…
  origen         ENUM('automatica', 'manual') NOT NULL DEFAULT 'manual',
  estado         ENUM('propuesta', 'confirmada', 'descartada') NOT NULL DEFAULT 'propuesta',
  fecha          DATE NOT NULL,                    -- fecha en que ocurrió
  descripcion    VARCHAR(500) NOT NULL,
  modulo         VARCHAR(30) NULL,                 -- de dónde viene (si es automática)
  id_registro    INT NULL,
  justificacion  VARCHAR(1000) NULL,
  justificada_en DATETIME NULL,
  resuelta_por   INT NULL,
  resuelta_en    DATETIME NULL,
  comentario_director VARCHAR(500) NULL,
  created_at     TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id_incidencia),
  KEY idx_incidencias_empleado (id_employee, fecha),
  KEY idx_incidencias_estado (estado),
  CONSTRAINT fk_incidencias_empleado FOREIGN KEY (id_employee) REFERENCES employees (id_employee)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
