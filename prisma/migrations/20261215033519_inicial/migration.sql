-- CreateEnum
CREATE TYPE "EstadoDocumento" AS ENUM ('en_cola', 'firmado', 'enviado', 'aceptado', 'aceptado_con_reparos', 'rechazado', 'error', 'revision');

-- CreateEnum
CREATE TYPE "EstadoRecibido" AS ENUM ('recibido', 'aceptado', 'reclamado', 'aceptado_tacito', 'rechazado_recepcion');

-- CreateTable
CREATE TABLE "Empresa" (
    "id" TEXT NOT NULL,
    "rut" TEXT NOT NULL,
    "razonSocial" TEXT NOT NULL,
    "giro" TEXT NOT NULL,
    "acteco" INTEGER[],
    "direccion" TEXT NOT NULL,
    "comuna" TEXT NOT NULL,
    "ciudad" TEXT NOT NULL,
    "correoIntercambio" TEXT NOT NULL,
    "ambiente" TEXT NOT NULL DEFAULT 'certificacion',
    "resolucionNumero" INTEGER NOT NULL,
    "resolucionFecha" DATE NOT NULL,
    "produccionDesde" TIMESTAMP(3),
    "certificadoCifrado" TEXT NOT NULL,
    "certificadoClaveCifrada" TEXT NOT NULL,
    "certificadoVenceEl" TIMESTAMP(3) NOT NULL,
    "creadoEl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Empresa_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Caf" (
    "id" TEXT NOT NULL,
    "empresaId" TEXT NOT NULL,
    "tipo" INTEGER NOT NULL,
    "ambiente" TEXT NOT NULL,
    "desde" INTEGER NOT NULL,
    "hasta" INTEGER NOT NULL,
    "siguiente" INTEGER NOT NULL,
    "xmlCifrado" TEXT NOT NULL,
    "llavePrivadaCifrada" TEXT NOT NULL,
    "autorizadoEl" DATE NOT NULL,
    "activo" BOOLEAN NOT NULL DEFAULT true,
    "creadoEl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Caf_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Servicio" (
    "id" TEXT NOT NULL,
    "nombre" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "empresas" TEXT[],
    "webhookUrl" TEXT,
    "webhookSecreto" TEXT,
    "creadoEl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Servicio_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Documento" (
    "id" TEXT NOT NULL,
    "empresaId" TEXT NOT NULL,
    "servicioId" TEXT NOT NULL,
    "claveIdempotencia" TEXT NOT NULL,
    "huellaSolicitud" TEXT NOT NULL,
    "tipo" INTEGER NOT NULL,
    "ambiente" TEXT NOT NULL,
    "folio" INTEGER,
    "cafId" TEXT,
    "estado" "EstadoDocumento" NOT NULL DEFAULT 'en_cola',
    "receptorRut" TEXT NOT NULL,
    "fechaEmision" DATE NOT NULL,
    "montoTotal" INTEGER NOT NULL,
    "solicitud" JSONB NOT NULL,
    "xmlClave" TEXT,
    "pdfClave" TEXT,
    "entregadoEl" TIMESTAMP(3),
    "intercambioEnviadoEl" TIMESTAMP(3),
    "envioId" TEXT,
    "detalleEstado" TEXT,
    "alertas" JSONB NOT NULL DEFAULT '{}',
    "fallosInesperados" INTEGER NOT NULL DEFAULT 0,
    "reintentoEl" TIMESTAMP(3),
    "creadoEl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actualizadoEl" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Documento_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Envio" (
    "id" TEXT NOT NULL,
    "empresaId" TEXT NOT NULL,
    "trackId" TEXT,
    "trackIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "estado" TEXT NOT NULL DEFAULT 'pendiente',
    "subidaAmbigua" BOOLEAN NOT NULL DEFAULT false,
    "verificacionesNoRecibido" INTEGER NOT NULL DEFAULT 0,
    "ultimaVerificacion" TIMESTAMP(3),
    "xmlClave" TEXT NOT NULL,
    "intentos" INTEGER NOT NULL DEFAULT 0,
    "proximoIntento" TIMESTAMP(3),
    "respuesta" JSONB,
    "creadoEl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Envio_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Auditoria" (
    "id" TEXT NOT NULL,
    "servicioId" TEXT,
    "accion" TEXT NOT NULL,
    "empresaRut" TEXT NOT NULL,
    "documentoId" TEXT,
    "datos" JSONB NOT NULL,
    "creadoEl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Auditoria_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContribuyenteAutorizado" (
    "ambiente" TEXT NOT NULL,
    "rut" TEXT NOT NULL,
    "razonSocial" TEXT NOT NULL,
    "resolucionNumero" INTEGER NOT NULL,
    "resolucionFecha" DATE NOT NULL,
    "correoIntercambio" TEXT NOT NULL,
    "actualizadoEl" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContribuyenteAutorizado_pkey" PRIMARY KEY ("ambiente","rut")
);

-- CreateTable
CREATE TABLE "CorreoProcesado" (
    "id" TEXT NOT NULL,
    "empresaId" TEXT NOT NULL,
    "mensajeId" TEXT NOT NULL,
    "internetMessageId" TEXT NOT NULL,
    "remitente" TEXT NOT NULL,
    "recibidoEl" TIMESTAMP(3) NOT NULL,
    "resultado" TEXT NOT NULL,
    "detalle" TEXT,
    "procesadoEl" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CorreoProcesado_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Recibido" (
    "id" TEXT NOT NULL,
    "empresaId" TEXT NOT NULL,
    "ambiente" TEXT NOT NULL,
    "emisorRut" TEXT NOT NULL,
    "emisorRazonSocial" TEXT NOT NULL,
    "tipo" INTEGER NOT NULL,
    "folio" INTEGER NOT NULL,
    "fechaEmision" DATE NOT NULL,
    "montoNeto" BIGINT,
    "montoExento" BIGINT,
    "montoIva" BIGINT,
    "montoTotal" BIGINT NOT NULL,
    "xmlClave" TEXT NOT NULL,
    "correoId" TEXT NOT NULL,
    "estado" "EstadoRecibido" NOT NULL DEFAULT 'recibido',
    "codigoRecepcion" INTEGER NOT NULL,
    "firmaOk" BOOLEAN NOT NULL,
    "tedOk" BOOLEAN NOT NULL,
    "accionSii" TEXT,
    "accionEl" TIMESTAMP(3),
    "accionEnCursoEl" TIMESTAMP(3),
    "fechaRecepcionSii" TIMESTAMP(3),
    "plazoVenceEl" TIMESTAMP(3),
    "alertas" JSONB NOT NULL DEFAULT '{}',
    "creadoEl" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actualizadoEl" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Recibido_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Empresa_rut_key" ON "Empresa"("rut");

-- CreateIndex
CREATE INDEX "Caf_empresaId_tipo_activo_idx" ON "Caf"("empresaId", "tipo", "activo");

-- CreateIndex
CREATE UNIQUE INDEX "Caf_empresaId_tipo_ambiente_desde_key" ON "Caf"("empresaId", "tipo", "ambiente", "desde");

-- CreateIndex
CREATE UNIQUE INDEX "Servicio_nombre_key" ON "Servicio"("nombre");

-- CreateIndex
CREATE UNIQUE INDEX "Servicio_tokenHash_key" ON "Servicio"("tokenHash");

-- CreateIndex
CREATE INDEX "Documento_empresaId_fechaEmision_idx" ON "Documento"("empresaId", "fechaEmision");

-- CreateIndex
CREATE UNIQUE INDEX "Documento_servicioId_empresaId_claveIdempotencia_key" ON "Documento"("servicioId", "empresaId", "claveIdempotencia");

-- CreateIndex
CREATE UNIQUE INDEX "Documento_empresaId_ambiente_tipo_folio_key" ON "Documento"("empresaId", "ambiente", "tipo", "folio");

-- CreateIndex
CREATE INDEX "Auditoria_empresaRut_creadoEl_idx" ON "Auditoria"("empresaRut", "creadoEl");

-- CreateIndex
CREATE UNIQUE INDEX "CorreoProcesado_mensajeId_key" ON "CorreoProcesado"("mensajeId");

-- CreateIndex
CREATE UNIQUE INDEX "Recibido_empresaId_ambiente_emisorRut_tipo_folio_key" ON "Recibido"("empresaId", "ambiente", "emisorRut", "tipo", "folio");

-- AddForeignKey
ALTER TABLE "Caf" ADD CONSTRAINT "Caf_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Documento" ADD CONSTRAINT "Documento_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Documento" ADD CONSTRAINT "Documento_servicioId_fkey" FOREIGN KEY ("servicioId") REFERENCES "Servicio"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Documento" ADD CONSTRAINT "Documento_cafId_fkey" FOREIGN KEY ("cafId") REFERENCES "Caf"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Documento" ADD CONSTRAINT "Documento_envioId_fkey" FOREIGN KEY ("envioId") REFERENCES "Envio"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Envio" ADD CONSTRAINT "Envio_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Auditoria" ADD CONSTRAINT "Auditoria_servicioId_fkey" FOREIGN KEY ("servicioId") REFERENCES "Servicio"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CorreoProcesado" ADD CONSTRAINT "CorreoProcesado_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Recibido" ADD CONSTRAINT "Recibido_empresaId_fkey" FOREIGN KEY ("empresaId") REFERENCES "Empresa"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Numera las respuestas de intercambio (IdRespuesta y CodEnvio del acuse): el SII pide un número único de
-- hasta 10 dígitos por quien responde. Una secuencia no repite ni dentro del mismo segundo ni tras un reinicio.
CREATE SEQUENCE "RespuestaIntercambioSeq" AS BIGINT MINVALUE 1 MAXVALUE 9999999999 START 1;
