import type { Almacen } from '../almacen';
import type { Documento, Empresa, PrismaClient } from '../generated/prisma/client';
import { desdeIso88591 } from '../sii/codificacion';
import { leerEnvioPropio } from '../sii/envio';
import { ErrorLote, exigirCertificacion } from './emitir-lote';

// Los documentos de un lote de certificación se encuentran por el trackId que el SII dio al envío:
// el mismo camino de `consultarLote`. Sirve a las muestras impresas y al libro de ventas.

export interface DocumentoDeEnvio {
  documento: Documento;
  /** EnvioDTE completo (el del lote) guardado en el almacén, ya en texto. */
  envioXml: string;
}

/**
 * Documentos de cada envío (por trackId), en el orden pedido y, dentro de cada envío, por tipo y folio.
 * Un trackId repetido no duplica documentos. Falla si algún trackId no existe, no es de certificación o
 * los envíos son de empresas distintas (un libro o un PDF no mezcla emisores).
 */
export async function documentosDeEnvios(
  deps: { prisma: Pick<PrismaClient, 'envio'>; almacen: Almacen },
  trackIds: string[],
): Promise<{ empresa: Empresa; documentos: DocumentoDeEnvio[] }> {
  if (trackIds.length === 0) throw new ErrorLote('falta al menos un trackId');
  let empresa: Empresa | undefined;
  const vistos = new Set<string>();
  const documentos: DocumentoDeEnvio[] = [];
  const xmlPorClave = new Map<string, string>();
  for (const trackId of trackIds) {
    const envio = await deps.prisma.envio.findFirst({ where: { OR: [{ trackId }, { trackIds: { has: trackId } }] }, include: { empresa: true, documentos: true } });
    if (!envio) throw new ErrorLote(`no hay ningún envío con trackId ${trackId} en la base`);
    exigirCertificacion(envio.empresa);
    if (envio.documentos.some((d) => d.ambiente !== 'certificacion')) throw new ErrorLote(`el envío ${trackId} no es de certificación`);
    if (empresa && empresa.id !== envio.empresa.id) throw new ErrorLote('los trackId son de empresas distintas');
    empresa = envio.empresa;
    let envioXml = xmlPorClave.get(envio.xmlClave);
    if (envioXml === undefined) {
      const guardado = await deps.almacen.leer(envio.xmlClave);
      if (!guardado) throw new ErrorLote(`el XML del envío ${trackId} no está en el almacén (${envio.xmlClave})`);
      envioXml = desdeIso88591(guardado);
      xmlPorClave.set(envio.xmlClave, envioXml);
    }
    const propios = envio.documentos
      .filter((d) => d.folio !== null && !vistos.has(d.id))
      .sort((a, b) => a.tipo - b.tipo || a.folio! - b.folio!);
    for (const documento of propios) {
      vistos.add(documento.id);
      documentos.push({ documento, envioXml });
    }
  }
  return { empresa: empresa!, documentos };
}

/**
 * El <DTE> tal como se firmó, sacado del envío del lote. Es nuestro propio XML y los bytes importan (el timbre del
 * PDF417 y la firma), por eso se corta el texto con `leerEnvioPropio` y no se reserializa desde un DOM.
 */
export function dteDeEnvio(envioXml: string, tipo: number, folio: number): string {
  const marca = `<Documento ID="T${tipo}F${folio}">`;
  const dte = leerEnvioPropio(envioXml).dtes.find((d) => d.includes(marca));
  if (!dte) throw new ErrorLote(`el envío guardado no trae el documento ${tipo}-${folio}`);
  return dte;
}
