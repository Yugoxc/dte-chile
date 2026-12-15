import { createHmac } from 'node:crypto';
import { request } from 'undici';
import type { Servicio } from '../generated/prisma/client';
import { jsonConBigint } from '../json';
import type { OpcionesHttp } from '../sii/soap';

export interface EventoDocumentoActualizado {
  tipo: 'documento_actualizado';
  documentoId: string;
  estado: string;
  folio?: number;
}

/** Llegó un DTE de un proveedor. En la base el monto es BigInt y sale como número exacto en el JSON (`jsonConBigint`). */
export interface EventoDocumentoRecibido {
  tipo: 'documento_recibido';
  recibidoId: string;
  /**
   * Ambiente del recibido, por la resolución del envío (NroResol 0 = certificacion). Un EnvioDTE de prueba también llega
   * por este webhook: el consumidor (el sistema que llama a esta API) solo debe proponer un egreso para `produccion`.
   */
  ambiente: 'certificacion' | 'produccion';
  emisorRut: string;
  documentoTipo: number;
  folio: number;
  montoTotal: number | bigint;
  /** Fin del plazo de reclamo (ISO); null mientras no se conoce la fecha de recepción en el SII. */
  plazoVenceEl: string | null;
}

export type EventoDocumento = EventoDocumentoActualizado | EventoDocumentoRecibido;

/** Firma del cuerpo con el secreto del servicio: el receptor la recalcula para saber que viene de acá. */
export function firmarCuerpo(secreto: string, cuerpo: string): string {
  return `sha256=${createHmac('sha256', secreto).update(cuerpo).digest('hex')}`;
}

/**
 * Avisa al servicio que el documento cambió. Hasta 3 intentos con espera creciente;
 * si todos fallan lanza error (el servicio igual puede consultar el estado por la API).
 * Sin webhookUrl o sin secreto no hace nada: un webhook sin firma no se envía.
 */
export async function notificar(
  servicio: Pick<Servicio, 'webhookUrl' | 'webhookSecreto'>,
  evento: EventoDocumento,
  opts: OpcionesHttp & { esperasMs?: number[]; dormir?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  if (!servicio.webhookUrl || !servicio.webhookSecreto) return;
  // La firma se calcula sobre estos mismos bytes: el texto se arma una vez y es el que se firma y el que se envía.
  const cuerpo = jsonConBigint(evento);
  const firma = firmarCuerpo(servicio.webhookSecreto, cuerpo);
  const esperas = opts.esperasMs ?? [1000, 5000];
  const dormir = opts.dormir ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let ultimo = 'sin respuesta';
  for (let intento = 0; intento < 3; intento++) {
    if (intento > 0) await dormir(esperas[Math.min(intento - 1, esperas.length - 1)]);
    try {
      const res = await request(servicio.webhookUrl, {
        method: 'POST',
        dispatcher: opts.dispatcher,
        headers: { 'content-type': 'application/json', 'x-sii-firma': firma },
        body: cuerpo,
        headersTimeout: opts.timeoutMs ?? 10_000,
        bodyTimeout: opts.timeoutMs ?? 10_000,
      });
      await res.body.dump();
      if (res.statusCode >= 200 && res.statusCode < 300) return;
      ultimo = `HTTP ${res.statusCode}`;
    } catch (e) {
      ultimo = e instanceof Error ? e.message : 'error de red';
    }
  }
  throw new Error(`el webhook no respondió tras 3 intentos (${ultimo})`);
}
