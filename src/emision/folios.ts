import type { PrismaClient } from '../db';
import type { Caf } from '../generated/prisma/client';
import { cifrarTexto, descifrarTexto } from '../seguridad/cifrado';
import { leerCaf, ErrorCaf, TIPOS_DTE_PERMITIDOS, type CafLeido } from '../sii/caf';

export class ErrorFolios extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorFolios';
  }
}

/** Señal interna: el documento ya tenía folio, hay que revertir la reserva para no quemar otro. */
class DocumentoYaTeniaFolio extends Error {}

export type Alertar = (asunto: string, detalle: string) => Promise<void>;

export interface OpcionesFolios {
  alertar?: Alertar;
  /** Avisar cuando quedan menos de N folios del tipo (UMBRAL_FOLIOS). */
  umbral?: number;
  /**
   * Ambiente del que se reserva. Sin esto manda el del documento (si se pasa `documentoId`) y, sin
   * documento, el de la empresa. Nunca se mezclan: un CAF de certificación no timbra en producción.
   */
  ambiente?: AmbienteCaf;
}

export type AmbienteCaf = 'certificacion' | 'produccion';
const AMBIENTES: readonly string[] = ['certificacion', 'produccion'];

/** Folios que quedan del tipo en ese ambiente (un CAF de otro ambiente no cuenta: no se puede usar). */
export async function foliosDisponibles(prisma: Pick<PrismaClient, 'caf'>, empresaId: string, tipo: number, ambiente: AmbienteCaf): Promise<number> {
  const cafs = await prisma.caf.findMany({ where: { empresaId, tipo, ambiente, activo: true } });
  return cafs.reduce((t, c) => t + Math.max(0, c.hasta - c.siguiente + 1), 0);
}

/**
 * Entrega el próximo folio del tipo, una sola vez, aunque lo pidan 20 a la vez:
 * bloquea la fila del CAF (SELECT … FOR UPDATE) dentro de una transacción.
 * Si se pasa `documentoId`, el folio queda asignado al documento EN LA MISMA
 * transacción: así un corte entre «reservar» y «guardar» no quema un folio.
 */
export async function reservarFolio(
  prisma: PrismaClient,
  empresaId: string,
  tipo: number,
  documentoId?: string,
  opts: OpcionesFolios = {},
): Promise<{ folio: number; cafId: string }> {
  const umbral = opts.umbral ?? 20;
  const yaAsignado = async () => {
    if (!documentoId) return null;
    const d = await prisma.documento.findUnique({ where: { id: documentoId }, select: { folio: true, cafId: true } });
    return d?.folio != null && d.cafId ? { folio: d.folio, cafId: d.cafId } : null;
  };
  // Un documento que ya tiene folio no reserva otro: devuelve el suyo (sin tocar el CAF ni alertar).
  const previo = await yaAsignado();
  if (previo) return previo;

  let r;
  try {
    r = await prisma.$transaction(async (tx) => {
      // Solo se usan CAF del ambiente del documento (o el pedido, o el actual de la empresa si no hay
      // documento): un CAF de certificación jamás timbra en producción ni al revés, ni siquiera si la
      // empresa cambió de ambiente después de crearse el documento.
      const ambiente = opts.ambiente ?? (documentoId ? (await tx.documento.findUniqueOrThrow({ where: { id: documentoId }, select: { ambiente: true } })).ambiente : (await tx.empresa.findUniqueOrThrow({ where: { id: empresaId }, select: { ambiente: true } })).ambiente);
      const filas = await tx.$queryRaw<{ id: string; siguiente: number }[]>`
        SELECT id, siguiente FROM "Caf"
        WHERE "empresaId" = ${empresaId} AND tipo = ${tipo} AND ambiente = ${ambiente} AND activo = true AND siguiente <= hasta
        ORDER BY "autorizadoEl" ASC, desde ASC
        LIMIT 1
        FOR UPDATE`;
      const caf = filas[0];
      if (!caf) {
        const otros = await tx.caf.findMany({ where: { empresaId, tipo, activo: true, ambiente: { not: ambiente } } });
        return { vacio: true as const, ambiente, otroAmbiente: otros.some((c) => c.siguiente <= c.hasta) };
      }
      await tx.caf.update({ where: { id: caf.id }, data: { siguiente: caf.siguiente + 1 } });
      if (documentoId) {
        // Solo si aún no tiene folio: dos reservas del mismo documento a la vez no pueden asignarle
        // dos. La perdedora lanza y la transacción entera (incluido el avance del CAF) se revierte.
        const asignado = await tx.documento.updateMany({ where: { id: documentoId, folio: null }, data: { folio: caf.siguiente, cafId: caf.id } });
        if (asignado.count === 0) throw new DocumentoYaTeniaFolio();
      }
      const cafs = await tx.caf.findMany({ where: { empresaId, tipo, ambiente, activo: true } });
      const restantes = cafs.reduce((t, c) => t + Math.max(0, c.hasta - c.siguiente + 1), 0);
      return { vacio: false as const, folio: caf.siguiente, cafId: caf.id, restantes };
    });
  } catch (e) {
    if (!(e instanceof DocumentoYaTeniaFolio)) throw e;
    // Otra reserva del mismo documento ganó: esta se revirtió (el folio de más no se quemó) y se
    // devuelve el que el documento ya tiene. Sin alertas: no se consumió nada.
    const ganador = await yaAsignado();
    if (!ganador) throw e;
    return ganador;
  }

  if (r.vacio) {
    // Sin consumir nada: la transacción no escribió. Se avisa porque emitir queda detenido.
    const detalleAmbiente = r.otroAmbiente ? ` Hay folios cargados de otro ambiente, pero no se usan: este documento es de ${r.ambiente}.` : '';
    await opts.alertar?.('Sin folios', `No quedan folios disponibles del tipo ${tipo} en ${r.ambiente} (empresa ${empresaId}). Cargar un CAF nuevo.${detalleAmbiente}`);
    throw new ErrorFolios(r.otroAmbiente ? `sin folios en ${r.ambiente} (hay CAF de otro ambiente, que no se usa)` : 'sin folios');
  }
  // Se avisa al cruzar el umbral (una vez) y al agotarse.
  if (r.restantes + 1 >= umbral && r.restantes < umbral) {
    await opts.alertar?.('Quedan pocos folios', `Quedan ${r.restantes} folios del tipo ${tipo} (empresa ${empresaId}).`);
  } else if (r.restantes === 0) {
    await opts.alertar?.('Folios agotados', `Se usó el último folio del tipo ${tipo} (empresa ${empresaId}).`);
  }
  return { folio: r.folio, cafId: r.cafId };
}

/**
 * Valida y guarda un CAF (cifrado). Rechaza CAF de otro RUT, de un tipo fuera de
 * 33/34/46/56/61 y rangos que se pisan con otro ya cargado del mismo ambiente
 * (reusar un folio es el peor error posible).
 */
export async function cargarCaf(
  prisma: PrismaClient,
  empresa: { id: string; rut: string },
  xml: string,
  llaveMaestra: Buffer,
  ambiente: AmbienteCaf,
  opts: OpcionesFolios = {},
): Promise<{ caf: Caf; disponibles: number }> {
  // El CAF no dice en qué ambiente sirve: lo declara quien lo carga, y es obligatorio.
  if (!AMBIENTES.includes(ambiente)) throw new ErrorCaf('hay que indicar el ambiente del CAF: certificacion o produccion');
  const leido = leerCaf(xml);
  if (leido.rutEmisor !== empresa.rut) throw new ErrorCaf(`el CAF es del RUT ${leido.rutEmisor}, no de ${empresa.rut}`);
  if (!(TIPOS_DTE_PERMITIDOS as readonly number[]).includes(leido.tipo)) {
    throw new ErrorCaf(`tipo de documento ${leido.tipo} no permitido (solo 33, 34, 46, 56 y 61)`);
  }
  const pisa = await prisma.caf.findFirst({
    // Solo del mismo ambiente: certificación y producción numeran por separado y pueden repetir rangos.
    where: { empresaId: empresa.id, tipo: leido.tipo, ambiente, desde: { lte: leido.hasta }, hasta: { gte: leido.desde } },
  });
  if (pisa) throw new ErrorCaf(`el rango ${leido.desde}-${leido.hasta} se pisa con el CAF ya cargado ${pisa.desde}-${pisa.hasta}`);

  const caf = await prisma.caf.create({
    data: {
      empresaId: empresa.id,
      tipo: leido.tipo,
      ambiente,
      desde: leido.desde,
      hasta: leido.hasta,
      siguiente: leido.desde,
      xmlCifrado: cifrarTexto(xml, llaveMaestra),
      llavePrivadaCifrada: cifrarTexto(leido.llavePrivadaPem, llaveMaestra),
      autorizadoEl: new Date(`${leido.autorizadoEl}T00:00:00Z`),
    },
  });
  const disponibles = await foliosDisponibles(prisma, empresa.id, leido.tipo, ambiente);
  if (disponibles < (opts.umbral ?? 20)) {
    await opts.alertar?.('Quedan pocos folios', `Con el CAF recién cargado quedan ${disponibles} folios del tipo ${leido.tipo}.`);
  }
  return { caf, disponibles };
}

/** Abre un CAF guardado (descifra) para timbrar. */
export function abrirCaf(caf: Pick<Caf, 'xmlCifrado'>, llaveMaestra: Buffer): CafLeido {
  return leerCaf(descifrarTexto(caf.xmlCifrado, llaveMaestra));
}
