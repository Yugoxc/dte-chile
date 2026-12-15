import type { Dependencias } from '../dependencias';
import type { DependenciasWorker } from './dependencias';

/**
 * Alerta una sola vez por documento Y por tipo de problema. Antes había un único
 * `alertadoEl`: avisar de «SII sin respuesta» silenciaba para siempre un rechazo o un
 * estado desconocido del mismo documento. Ahora cada tipo lleva su propia marca.
 *
 * La marca se toma con un UPDATE atómico (solo si el tipo aún no está): si dos
 * ejecuciones coinciden, una sola alerta sale. Devuelve si esta llamada fue la que alertó.
 */
export async function alertarUnaVez(
  deps: Pick<Dependencias, 'prisma' | 'alertar' | 'reloj'>,
  documentoId: string,
  tipo: string,
  asunto: string,
  detalle: string,
): Promise<boolean> {
  const marca = deps.reloj().toISOString();
  const tomadas = await deps.prisma.$executeRaw`
    UPDATE "Documento"
    SET "alertas" = "alertas" || jsonb_build_object(${tipo}::text, ${marca}::text)
    WHERE "id" = ${documentoId} AND NOT jsonb_exists("alertas", ${tipo}::text)`;
  if (tomadas === 0) return false;
  await deps.alertar(asunto, detalle);
  return true;
}

/**
 * Deja el documento en `revision`: el SII dijo algo que no sabemos interpretar o que
 * exige criterio humano (DNK, estado desconocido). No es un estado final ni se sigue
 * consultando solo: se avisa de inmediato y se avisa también al servicio que lo pidió.
 */
export async function pasarARevision(
  deps: Pick<DependenciasWorker, 'prisma' | 'alertar' | 'reloj' | 'notificarEstado'>,
  doc: { id: string; tipo: number; folio: number | null },
  tipoAlerta: string,
  asunto: string,
  detalle: string,
): Promise<void> {
  await deps.prisma.documento.update({ where: { id: doc.id }, data: { estado: 'revision', detalleEstado: detalle, reintentoEl: null } });
  await alertarUnaVez(deps, doc.id, tipoAlerta, asunto, `Documento ${doc.id} (tipo ${doc.tipo}, folio ${doc.folio}): ${detalle}`);
  await deps.notificarEstado(doc.id);
}

/** Fallos inesperados seguidos que se toleran antes de detener el documento y avisar. */
export const MAX_FALLOS_INESPERADOS = 5;

/**
 * Una excepción que no es del SII (bug, disco, base, llave maestra mala…) no puede quedar en un
 * loop silencioso: antes el trabajo fallaba, pg-boss no lo reintentaba y el barrido por minuto lo
 * volvía a recoger sin que nadie se enterara. Se cuenta por documento; mientras no llegue al
 * máximo se reagenda con espera creciente, y al llegar se detiene (`error` al emitir, `revision`
 * al seguir) con una alerta única. Devuelve true si se detuvo.
 *
 * El `detalleEstado` es público (lo devuelve el GET): lleva texto genérico, no el mensaje interno.
 * El mensaje real (recortado) va solo en la alerta a quien opera.
 */
export async function registrarFalloInesperado(
  deps: Pick<DependenciasWorker, 'prisma' | 'alertar' | 'reloj' | 'notificarEstado' | 'encolar'>,
  trabajo: 'emitir' | 'seguir',
  documentoId: string,
  datosCola: Record<string, string>,
  e: unknown,
  esperaSegundos: (n: number) => number,
): Promise<boolean> {
  const doc = await deps.prisma.documento.findUnique({ where: { id: documentoId }, select: { id: true, tipo: true, folio: true } });
  if (!doc) return false;
  const { fallosInesperados: n } = await deps.prisma.documento.update({
    where: { id: documentoId },
    data: { fallosInesperados: { increment: 1 } },
    select: { fallosInesperados: true },
  });
  // Solo se toca el documento si sigue en el estado de trabajo de este paso: si la excepción llegó
  // DESPUÉS de que avanzó (p. ej. fallar al encolar tras guardar el trackId), no se lo revierte ni se
  // le pisa el detalle; el contador sube y el error se relanza para que quede en el log.
  const enTrabajo = trabajo === 'emitir' ? { in: ['en_cola', 'firmado'] as ('en_cola' | 'firmado')[] } : { in: ['enviado'] as 'enviado'[] };
  const nombre = e instanceof Error ? e.name : 'Error';
  const mensaje = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  console.error(`fallo inesperado ${n}/${MAX_FALLOS_INESPERADOS} en ${trabajo} del documento ${documentoId}: ${nombre}`);
  if (n >= MAX_FALLOS_INESPERADOS) {
    const detenido = await deps.prisma.documento.updateMany({
      where: { id: documentoId, estado: enTrabajo },
      data: {
        estado: trabajo === 'emitir' ? 'error' : 'revision',
        detalleEstado: `el sistema falló ${n} veces seguidas por un error interno inesperado al ${trabajo === 'emitir' ? 'emitir' : 'seguir el estado'}; requiere revisión del operador`,
        reintentoEl: null,
      },
    });
    if (detenido.count === 0) return false;
    await alertarUnaVez(
      deps,
      documentoId,
      'fallo_inesperado',
      'Fallo inesperado repetido: documento detenido',
      `Documento ${documentoId} (tipo ${doc.tipo}, folio ${doc.folio}) falló ${n} veces seguidas en ${trabajo} (${nombre}: ${mensaje}). Revisar el log del worker; con folio asignado se reanuda con scripts/reanudar-documento.ts.`,
    );
    await deps.notificarEstado(documentoId);
    return true;
  }
  const espera = esperaSegundos(n);
  const agendado = await deps.prisma.documento.updateMany({
    where: { id: documentoId, estado: enTrabajo },
    data: {
      detalleEstado: `error interno inesperado (${n} de ${MAX_FALLOS_INESPERADOS}); se reintenta`,
      reintentoEl: new Date(deps.reloj().getTime() + espera * 1000),
    },
  });
  if (agendado.count === 0) return false;
  await deps.encolar(trabajo, datosCola, { esperaSegundos: espera });
  return false;
}

/** Un paso que terminó sin excepción corta la racha de fallos inesperados. */
export async function reiniciarFallosInesperados(deps: Pick<Dependencias, 'prisma'>, documentoId: string): Promise<void> {
  await deps.prisma.documento.updateMany({ where: { id: documentoId, fallosInesperados: { gt: 0 } }, data: { fallosInesperados: 0 } });
}
