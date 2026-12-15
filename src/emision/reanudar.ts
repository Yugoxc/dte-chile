import type { Dependencias } from '../dependencias';

/** El documento no se puede reanudar (no existe, o no está en el estado que corresponde). */
export class ErrorReanudar extends Error {
  constructor(
    mensaje: string,
    public readonly estadoHttp: 404 | 409,
  ) {
    super(mensaje);
    this.name = 'ErrorReanudar';
  }
}

/**
 * Reanuda un documento en `error` que YA tiene folio. Reutiliza el folio y el XML que el
 * documento ya tiene (jamás reserva otro: un folio quemado no se recupera) y lo devuelve a
 * la cola de `emitir`, que sabe seguir desde donde quedó. Si el envío había quedado con un
 * intento ambiguo, `emitir` sigue verificando con el SII antes de subir de nuevo.
 *
 * Es una decisión operativa: se usa cuando la causa del error ya se resolvió (el SII se
 * recuperó, se corrigió un defecto, se renovó algo). Las alertas se reinician para que un
 * problema nuevo vuelva a avisar.
 */
export async function reanudarDocumento(
  deps: Pick<Dependencias, 'prisma' | 'encolar'>,
  documentoId: string,
  quien: { servicioId?: string; via?: string } = {},
): Promise<{ id: string; estado: 'firmado' | 'en_cola' }> {
  const doc = await deps.prisma.documento.findUnique({ where: { id: documentoId }, include: { empresa: { select: { rut: true } } } });
  if (!doc) throw new ErrorReanudar('documento no encontrado', 404);
  if (doc.estado !== 'error') throw new ErrorReanudar(`solo se reanuda un documento en estado error (este está en ${doc.estado})`, 409);
  if (doc.folio === null) throw new ErrorReanudar('el documento no tiene folio: no hay nada que reanudar (hay que emitirlo de nuevo con otra clave)', 409);

  const estado = doc.xmlClave ? 'firmado' : 'en_cola';
  // Condicionado al estado leído: si dos operadores reanudan a la vez, solo uno lo logra.
  const r = await deps.prisma.documento.updateMany({
    where: { id: doc.id, estado: 'error', folio: { not: null } },
    data: { estado, detalleEstado: `reanudado por un operador; se reutiliza el folio ${doc.folio}`, reintentoEl: null, alertas: {}, fallosInesperados: 0 },
  });
  if (r.count === 0) throw new ErrorReanudar('el documento cambió de estado mientras se reanudaba', 409);

  await deps.prisma.auditoria.create({
    data: {
      servicioId: quien.servicioId ?? null,
      accion: 'documento_reanudado',
      empresaRut: doc.empresa.rut,
      documentoId: doc.id,
      datos: { folio: doc.folio, tipo: doc.tipo, via: quien.via ?? 'api', detalleAnterior: doc.detalleEstado },
    },
  });
  await deps.encolar('emitir', { documentoId: doc.id });
  return { id: doc.id, estado };
}
