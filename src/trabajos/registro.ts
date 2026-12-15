import type { PgBoss } from 'pg-boss';
import { SERVICIO_CERTIFICACION } from '../certificacion/emitir-lote';
import type { DependenciasWorker } from './dependencias';
import { emitir } from './emitir';
import { leerBuzon } from './leer-buzon';
import { entregarDocumento } from './entregar';
import { seguir } from './seguir';
import { sincronizarDirectorio } from './sincronizar-directorio';
import { vigilarCertificado } from './vigilar-certificado';
import { vigilarPlazos } from './vigilar-plazos';

/**
 * Recoge lo que se quedó a medias (el worker murió, o la API guardó el documento
 * y cayó antes de encolar): documentos en_cola/firmado sin movimiento reciente
 * vuelven a la cola. `emitir` es reanudable, así que repetirlo es seguro.
 */
// Sin acción agendada pendiente: o la agendada ya venció hace rato, o nunca se agendó y
// el documento lleva un rato sin tocarse.
const sinAccionAgendada = (corte: Date) => ({
  OR: [{ reintentoEl: { lt: corte } }, { reintentoEl: null, actualizadoEl: { lt: corte } }],
});

// Los documentos del servicio de certificación van todos en un solo envío y los maneja la herramienta de
// certificación: si el barrido los tomara, `emitir` subiría cada uno por separado y `seguir` entregaría PDF y correos.
const fueraDeCertificacion = { servicio: { nombre: { not: SERVICIO_CERTIFICACION } } };

export async function recogerPendientes(deps: DependenciasWorker, minutosSinMovimiento = 5): Promise<number> {
  const corte = new Date(deps.reloj().getTime() - minutosSinMovimiento * 60_000);
  const pendientes = await deps.prisma.documento.findMany({
    where: { estado: { in: ['en_cola', 'firmado'] }, ...fueraDeCertificacion, ...sinAccionAgendada(corte) },
    select: { id: true },
    take: 200,
  });
  for (const d of pendientes) await deps.encolar('emitir', { documentoId: d.id });
  // Los envíos subidos cuyo seguimiento se perdió también se retoman.
  const enviados = await deps.prisma.documento.findMany({
    where: { estado: 'enviado', envioId: { not: null }, ...fueraDeCertificacion, ...sinAccionAgendada(corte) },
    select: { envioId: true },
    take: 200,
  });
  for (const d of enviados) await deps.encolar('seguir', { envioId: d.envioId! });
  // Documentos aceptados cuya entrega se perdió (el worker murió entre aceptar y entregar). Los que
  // tienen un reintento agendado a futuro o ya agotaron sus intentos no se tocan.
  const porEntregar = await deps.prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "Documento"
    WHERE "estado" IN ('aceptado', 'aceptado_con_reparos') AND "entregadoEl" IS NULL
      AND NOT jsonb_exists("alertas", 'entrega_agotada')
      AND "servicioId" NOT IN (SELECT "id" FROM "Servicio" WHERE "nombre" = ${SERVICIO_CERTIFICACION})
      AND ("reintentoEl" < ${corte} OR ("reintentoEl" IS NULL AND "actualizadoEl" < ${corte}))
    LIMIT 200`;
  for (const d of porEntregar) await deps.encolar('entregar', { documentoId: d.id, intento: '1' });
  return pendientes.length + enviados.length + porEntregar.length;
}

/** Conecta los trabajos con pg-boss. Un solo worker con concurrencia 1: no hay dos `emitir` a la vez. */
export async function registrarTrabajos(boss: PgBoss, deps: DependenciasWorker): Promise<void> {
  await boss.work<{ documentoId: string }>('emitir', async ([job]) => {
    await emitir(deps, job.data.documentoId);
  });
  await boss.work<{ envioId: string }>('seguir', async ([job]) => {
    await seguir(deps, job.data.envioId);
  });
  await boss.work<{ documentoId: string; intento?: string }>('entregar', async ([job]) => {
    await entregarDocumento(deps, job.data.documentoId, Number(job.data.intento ?? 1));
  });
  await boss.work('recoger-pendientes', async () => {
    await recogerPendientes(deps);
  });
  await boss.work('vigilar-certificado', async () => {
    await vigilarCertificado(deps);
  });
  await boss.work('sincronizar-directorio', async () => {
    await sincronizarDirectorio(deps);
  });
  await boss.work('leer-buzon', async () => {
    await leerBuzon(deps);
  });
  await boss.work('vigilar-plazos', async () => {
    await vigilarPlazos(deps);
  });
  await boss.schedule('recoger-pendientes', '* * * * *');
  // El plazo de reclamo corre desde que el SII recibe el documento: se mira el buzón seguido.
  await boss.schedule('leer-buzon', '*/5 * * * *');
  // Una vez al día, a las 12:00 UTC (mañana en Chile).
  await boss.schedule('vigilar-certificado', '0 12 * * *');
  // Plazo de reclamo de los DTE recibidos (8 días): también a las 12:00 UTC, una vez al día.
  await boss.schedule('vigilar-plazos', '0 12 * * *');
  // El directorio del SII cambia poco: una vez al día, a las 11:00 UTC (madrugada en Chile, antes del horario de oficina).
  await boss.schedule('sincronizar-directorio', '0 11 * * *');
}
