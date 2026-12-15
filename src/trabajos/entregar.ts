import { alertarUnaVez } from './alertas-documento';
import type { DependenciasWorker } from './dependencias';

// Espera (segundos) tras el fallo del intento n: 5 min, 15 min, 30 min, 1 h, 3 h y luego cada 6 h.
const ESPERA_ENTREGA = [300, 900, 1800, 3600, 10800, 21600];
/** Tras tantos intentos se da por agotada la entrega y se avisa; el PDF y el XML siguen disponibles por la API. */
export const MAX_INTENTOS_ENTREGA = 8;

export function esperaEntrega(intento: number): number {
  return ESPERA_ENTREGA[Math.min(Math.max(intento - 1, 0), ESPERA_ENTREGA.length - 1)];
}

/**
 * Entrega de un documento ya aceptado (PDF guardado y correo al receptor). Un fallo acá no cambia el
 * estado tributario, pero antes se perdía: se avisaba y nadie más lo intentaba, así que el cliente
 * nunca recibía su PDF. Ahora el fallo agenda un trabajo propio con espera creciente.
 *
 * `entregadoEl` evita mandar dos veces el correo si el trabajo se repite; el PDF ya se genera una sola vez.
 */
export async function entregarDocumento(deps: DependenciasWorker, documentoId: string, intento = 1): Promise<void> {
  const doc = await deps.prisma.documento.findUnique({ where: { id: documentoId }, select: { id: true, estado: true, folio: true, entregadoEl: true } });
  if (!doc || doc.entregadoEl || (doc.estado !== 'aceptado' && doc.estado !== 'aceptado_con_reparos')) return;
  try {
    await deps.entregar(doc.id);
    await deps.prisma.documento.update({ where: { id: doc.id }, data: { entregadoEl: deps.reloj(), reintentoEl: null } });
  } catch (e) {
    const motivo = e instanceof Error ? e.message : 'error';
    await alertarUnaVez(deps, doc.id, 'entrega', 'Falló la entrega del documento', `Documento ${doc.id} (folio ${doc.folio}) aceptado, pero no se pudo entregar: ${motivo}. Se reintenta solo.`);
    if (intento >= MAX_INTENTOS_ENTREGA) {
      await alertarUnaVez(
        deps,
        doc.id,
        'entrega_agotada',
        'Entrega del documento agotada',
        `Documento ${doc.id} (folio ${doc.folio}): se agotaron los ${MAX_INTENTOS_ENTREGA} intentos de entrega (${motivo}). El PDF y el XML se pueden bajar por la API; hay que enviarlos a mano.`,
      );
      return;
    }
    const espera = esperaEntrega(intento);
    await deps.prisma.documento.update({ where: { id: doc.id }, data: { reintentoEl: new Date(deps.reloj().getTime() + espera * 1000) } });
    await deps.encolar('entregar', { documentoId: doc.id, intento: String(intento + 1) }, { esperaSegundos: espera });
  }
}
