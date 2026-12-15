import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Dependencias } from '../dependencias';
import { jsonConBigint } from '../json';
import { certificadoDeEmpresa } from '../emision/certificados';
import type { Empresa, Recibido } from '../generated/prisma/client';
import { accionReal, ACCIONES, estadoDeAccion, guardarAccion, limiteLocal, marcarAlerta, MINUTOS_ACCION_EN_CURSO } from '../recepcion/acciones';
import { normalizarRut, rutValido } from '../rut';
import { ErrorSii } from '../sii/errores';
import type { AccionSii } from '../sii/reclamos';
import { conReintentoDeToken, tokenDelSii } from '../trabajos/token';
import { exigirServicio } from './auth';

const MAX_LISTA = 500;
const LISTA_POR_DEFECTO = 100;
const ESTADOS = ['recibido', 'aceptado', 'reclamado', 'aceptado_tacito', 'rechazado_recepcion'] as const;

const paramsRut = z.object({ rut: z.string() });
const paramsId = z.object({ rut: z.string(), id: z.string() });

// Los montos de documentos ajenos son BigInt en la base (no se puede rechazar lo que otro emitió) y JSON.stringify
// no sabe serializarlos: las respuestas se arman con bigint y salen por `jsonConBigint` como número EXACTO (Number()
// redondearía sobre 2^53), conservando el null de lo que el documento no trae.
const responder = (reply: FastifyReply, cuerpo: unknown) => reply.type('application/json; charset=utf-8').send(jsonConBigint(cuerpo));
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

type Conflicto = { correoId: string; xmlClave: string; el: string };
function conflictosDe(r: Pick<Recibido, 'alertas'>): Conflicto[] {
  const a = r.alertas && typeof r.alertas === 'object' && !Array.isArray(r.alertas) ? (r.alertas as { conflicto?: unknown }) : {};
  return Array.isArray(a.conflicto) ? (a.conflicto as Conflicto[]) : [];
}

function formatoRecibido(r: Recibido) {
  return {
    id: r.id,
    emisorRut: r.emisorRut,
    emisorRazonSocial: r.emisorRazonSocial,
    tipo: r.tipo,
    folio: r.folio,
    fechaEmision: r.fechaEmision.toISOString().slice(0, 10),
    ambiente: r.ambiente,
    montoNeto: r.montoNeto,
    montoExento: r.montoExento,
    montoIva: r.montoIva,
    montoTotal: r.montoTotal,
    estado: r.estado,
    accionSii: r.accionSii,
    plazoVenceEl: iso(r.plazoVenceEl),
    // La firma y el timbre prueban integridad, NO que el emisor sea quien dice: el certificado y el CAF vienen dentro
    // del documento. La señal de legitimidad es que el SII lo tenga registrado (`confirmadoSii`).
    firmaOk: r.firmaOk,
    tedOk: r.tedOk,
    confirmadoSii: r.fechaRecepcionSii !== null,
    // Otro correo trajo el mismo folio con datos distintos: uno de los dos es falso o está alterado.
    conflicto: conflictosDe(r).length > 0,
  };
}

function formatoDetalle(r: Recibido) {
  return {
    ...formatoRecibido(r),
    accionEl: iso(r.accionEl),
    fechaRecepcionSii: iso(r.fechaRecepcionSii),
    conflictos: conflictosDe(r),
  };
}

export function registrarRecibidos(app: FastifyInstance, deps: Dependencias): void {
  const { prisma } = deps;

  const empresaDe = (rut: string) => prisma.empresa.findUnique({ where: { rut: normalizarRut(rut) } });

  // ── Listar ──
  app.get('/v1/empresas/:rut/recibidos', async (req, reply) => {
    const { rut } = paramsRut.parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    if (!(await exigirServicio(deps, req, reply, rut))) return;
    const q = z
      .object({
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        estado: z.enum(ESTADOS).optional(),
        ambiente: z.enum(['certificacion', 'produccion']).optional(),
        limite: z.coerce.number().int().min(1).max(MAX_LISTA).default(LISTA_POR_DEFECTO),
        cursor: z.string().min(1).max(100).optional(),
      })
      .safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'parámetros inválidos (desde/hasta AAAA-MM-DD, estado, ambiente certificacion|produccion, limite entre 1 y 500, cursor)' });
    const empresa = await empresaDe(rut);
    if (!empresa) return reply.code(404).send({ error: 'empresa no encontrada' });
    if (q.data.cursor && !(await prisma.recibido.findFirst({ where: { id: q.data.cursor, empresaId: empresa.id }, select: { id: true } }))) {
      return reply.code(400).send({ error: 'cursor inválido' });
    }
    const filas = await prisma.recibido.findMany({
      where: {
        empresaId: empresa.id,
        // Sin ?ambiente= salen los dos: un proveedor real recibido con la empresa aún en certificación es `produccion`
        // y tiene plazo de reclamo de 8 días; esconderlo sería omitir justo lo que corre contra un plazo legal.
        ...(q.data.ambiente ? { ambiente: q.data.ambiente } : {}),
        ...(q.data.estado ? { estado: q.data.estado } : {}),
        ...(q.data.desde || q.data.hasta
          ? { fechaEmision: { ...(q.data.desde ? { gte: new Date(`${q.data.desde}T00:00:00Z`) } : {}), ...(q.data.hasta ? { lte: new Date(`${q.data.hasta}T00:00:00Z`) } : {}) } }
          : {}),
      },
      // El id desempata: el cursor tiene que ser estable aunque dos recibidos compartan fecha y milisegundo.
      orderBy: [{ fechaEmision: 'desc' }, { creadoEl: 'desc' }, { id: 'desc' }],
      take: q.data.limite + 1,
      ...(q.data.cursor ? { cursor: { id: q.data.cursor }, skip: 1 } : {}),
    });
    const hayMas = filas.length > q.data.limite;
    const pagina = hayMas ? filas.slice(0, q.data.limite) : filas;
    return responder(reply, { recibidos: pagina.map(formatoRecibido), siguienteCursor: hayMas ? pagina[pagina.length - 1].id : null });
  });

  async function recibidoDe(rut: string, id: string): Promise<{ empresa: Empresa; recibido: Recibido } | null> {
    const empresa = await empresaDe(rut);
    const recibido = empresa && (await prisma.recibido.findFirst({ where: { id, empresaId: empresa.id } }));
    return empresa && recibido ? { empresa, recibido } : null;
  }

  // ── Consultar uno ──
  app.get('/v1/empresas/:rut/recibidos/:id', async (req, reply) => {
    const { rut, id } = paramsId.parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    if (!(await exigirServicio(deps, req, reply, rut))) return;
    const r = await recibidoDe(rut, id);
    if (!r) return reply.code(404).send({ error: 'documento recibido no encontrado' });
    return responder(reply, formatoDetalle(r.recibido));
  });

  // ── XML original (el EnvioDTE completo tal como llegó) ──
  app.get('/v1/empresas/:rut/recibidos/:id/xml', async (req, reply) => {
    const { rut, id } = paramsId.parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    if (!(await exigirServicio(deps, req, reply, rut))) return;
    const r = await recibidoDe(rut, id);
    if (!r) return reply.code(404).send({ error: 'documento recibido no encontrado' });
    const datos = await deps.almacen.leer(r.recibido.xmlClave);
    if (!datos) return reply.code(404).send({ error: 'el XML no está disponible' });
    return reply.header('content-type', 'application/xml; charset=ISO-8859-1').send(datos);
  });

  // ── Aceptar o reclamar ──
  app.post('/v1/empresas/:rut/recibidos/:id/accion', async (req, reply) => {
    const { rut, id } = paramsId.parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    const servicio = await exigirServicio(deps, req, reply, rut);
    if (!servicio) return;
    const cuerpo = z.object({ accion: z.enum(ACCIONES as [AccionSii, ...AccionSii[]]), glosa: z.string().max(500).optional() }).safeParse(req.body);
    if (!cuerpo.success) return reply.code(400).send({ error: `cuerpo inválido: accion debe ser ${ACCIONES.join(', ')} y glosa un texto de hasta 500 caracteres` });
    const { accion, glosa } = cuerpo.data;
    const r = await recibidoDe(rut, id);
    if (!r) return reply.code(404).send({ error: 'documento recibido no encontrado' });
    const { empresa, recibido } = r;
    const ahora = deps.reloj();

    const auditar = (nombre: string, datos: Record<string, unknown>) =>
      // `Auditoria.documentoId` es de un Documento emitido: el recibido va dentro de `datos`.
      prisma.auditoria.create({ data: { servicioId: servicio.id, accion: nombre, empresaRut: empresa.rut, datos: { recibidoId: recibido.id, accion, ...datos } as object } });
    // Las respuestas se arman como datos y se envían DESPUÉS de soltar la marca de «en curso»: si se enviaran antes, quien
    // reciba la respuesta y reintente al instante todavía vería la marca puesta.
    const salida = (codigo: number, cuerpo: unknown) => ({ codigo, cuerpo });
    const enviar = (s: { codigo: number; cuerpo: unknown }) => reply.code(s.codigo).send(s.cuerpo);
    const respuestaYaTiene = (actual: { estado: string; accionSii: string | null; accionEl: Date | null }) =>
      salida(409, { error: 'el documento ya tiene una acción registrada', estado: actual.estado, accionSii: actual.accionSii, accionEl: iso(actual.accionEl) });

    // Lo que ya sabemos localmente se contesta sin molestar al SII.
    if (recibido.accionSii) return enviar(respuestaYaTiene(recibido));
    // Solo se niega localmente pasado el FIN del día calendario del plazo (ver `limiteLocal`). `aceptado_tacito` es una
    // inferencia nuestra, no un veredicto del SII: no bloquea; si el SII aún acepta la acción, esa pisa al tácito.
    if (recibido.plazoVenceEl && ahora.getTime() >= limiteLocal(recibido.plazoVenceEl).getTime()) {
      return enviar(salida(422, { error: 'el plazo de 8 días para registrar una acción ya venció', codigo: 'FUERA_DE_PLAZO', plazoVenceEl: iso(recibido.plazoVenceEl) }));
    }

    // Una sola acción a la vez por documento: sin esto dos POST podían leer «sin acción» y llamar los dos al SII, y el
    // segundo cliente recibía 200 con un estado que la base no tenía. El UPDATE condicional es atómico.
    const corteMarca = new Date(ahora.getTime() - MINUTOS_ACCION_EN_CURSO * 60_000);
    const tomada = await prisma.recibido.updateMany({
      where: { id: recibido.id, accionSii: null, OR: [{ accionEnCursoEl: null }, { accionEnCursoEl: { lt: corteMarca } }] },
      data: { accionEnCursoEl: ahora },
    });
    if (tomada.count === 0) {
      const actual = await prisma.recibido.findUniqueOrThrow({ where: { id: recibido.id } });
      if (actual.accionSii) return enviar(respuestaYaTiene(actual));
      return enviar(salida(409, { error: 'hay otra acción en curso sobre este documento; reintentar en unos segundos', codigo: 'EN_CURSO' }));
    }
    let resultado;
    try {
      resultado = await ejecutar();
    } finally {
      // Toda salida (200, 409, 422, 502, 503 o una excepción) suelta la marca; solo la propia, no la de quien la tomó después.
      await prisma.recibido.updateMany({ where: { id: recibido.id, accionEnCursoEl: ahora }, data: { accionEnCursoEl: null } });
    }
    return enviar(resultado);

    async function ejecutar() {

    // Se usa el ambiente del recibido, no el de la empresa: uno de certificación sigue yendo a maullin aunque la empresa ya esté en producción.
    const ambiente = recibido.ambiente as 'certificacion' | 'produccion';
    const doc = { emisorRut: recibido.emisorRut, tipo: recibido.tipo, folio: recibido.folio };
    const cert = certificadoDeEmpresa(empresa, deps.llaveMaestra);
    const ref = { token: '' };
    try {
      ref.token = await tokenDelSii(deps, ambiente, cert);
    } catch (e) {
      if (!(e instanceof ErrorSii)) throw e;
      return responderErrorSii(e);
    }
    // Un token vencido o revocado se renueva y la llamada se reintenta una vez (ver `conReintentoDeToken`).
    const conToken = <T>(llamada: (token: string) => Promise<T>) => conReintentoDeToken(deps, ambiente, cert, ref, llamada);

    /**
     * Un veredicto del SII que una persona debe mirar: el estado local NO cambia (hoy todo código distinto de 0 es
     * provisional, o sea sin verificar contra respuestas reales), queda en auditoría y avisa una sola vez.
     */
    async function pendienteDeRevision(e: ErrorSii, estado: number, titulo: string) {
      await auditar('recibido_accion_sin_resolver', { codigo: e.codigo, provisional: e.provisional, mensaje: e.message, glosa });
      if (await marcarAlerta(prisma, recibido.id, `sii_${e.codigo}`, ahora.toISOString())) {
        await deps.alertar(titulo, `Recibido ${recibido.id} (${recibido.emisorRut}, tipo ${recibido.tipo}, folio ${recibido.folio}), acción ${accion}: ${e.message}. ${e.provisional ? 'El código del SII aún no está verificado: ' : ''}el estado local no se cambió; decidir a mano.`);
      }
      return salida(estado, { error: e.message, codigo: e.codigo, provisional: e.provisional });
    }

    async function responderErrorSii(e: ErrorSii) {
      if (e.codigo === 'FUERA_DE_PLAZO') return pendienteDeRevision(e, 422, 'El SII dice que el documento recibido está fuera de plazo');
      if (e.codigo === 'NO_EXISTE') return pendienteDeRevision(e, 422, 'El SII dice que el documento recibido no existe');
      // REGISTRO_<n> y EVENTOS_<n> son reintentables pero provisionales (código sin interpretar): se miran antes de la
      // regla «reintentable → 503», si no se perderían como si fuera una caída del SII.
      if (e.provisional) return pendienteDeRevision(e, 502, 'Respuesta del SII sin interpretar al registrar una acción');
      if (e.reintentable) return salida(503, { error: 'el SII no está disponible o no respondió; reintentar más tarde', codigo: e.codigo });
      return salida(502, { error: e.message, codigo: e.codigo });
    }

    try {
      await conToken((t) => deps.clienteSii.registrarAccion(ambiente, t, doc, accion));
    } catch (e) {
      if (!(e instanceof ErrorSii)) throw e;
      if (e.codigo !== 'YA_TIENE_ACCION') return responderErrorSii(e);
      // «Ya tiene acción» (código aún provisional): no se da por cierto hasta ver el evento real en el historial.
      let eventos;
      try {
        eventos = await conToken((t) => deps.clienteSii.listarEventos(ambiente, t, doc));
      } catch (e2) {
        if (!(e2 instanceof ErrorSii)) throw e2;
        return responderErrorSii(e2);
      }
      const real = accionReal(eventos);
      if (!real) return pendienteDeRevision(e, 502, 'El SII dice que el documento recibido ya tiene acción, pero no hay evento');
      await guardarAccion(prisma, recibido.id, real.accion, real.fecha);
      await auditar('recibido_accion_ya_registrada', { accionReal: real.accion, accionEl: real.fecha.toISOString(), glosa });
      const actual = await prisma.recibido.findUniqueOrThrow({ where: { id: recibido.id } });
      return respuestaYaTiene(actual);
    }

    // El SII la aceptó. Si la base ya tenía otra acción (el trabajo diario la descubrió entretanto) no se contesta 200
    // con un estado que no es el guardado: se responde 409 con lo guardado y, si difiere de lo pedido, se alerta.
    if (!(await guardarAccion(prisma, recibido.id, accion, ahora))) {
      const actual = await prisma.recibido.findUniqueOrThrow({ where: { id: recibido.id } });
      if (actual.accionSii !== accion) {
        await auditar('recibido_accion_conflicto', { guardada: actual.accionSii, glosa });
        await deps.alertar(
          'Acción distinta a la que el SII acaba de aceptar',
          `Recibido ${recibido.id} (${recibido.emisorRut}, tipo ${recibido.tipo}, folio ${recibido.folio}): el SII aceptó ${accion} pero la base ya tenía ${actual.accionSii}. Revisar el historial del documento en el SII.`,
        );
        return respuestaYaTiene(actual);
      }
    }
    // La glosa no viaja al SII (la operación no tiene dónde): queda solo en nuestra auditoría.
    await auditar('recibido_accion', { estado: estadoDeAccion(accion), glosa });
    return salida(200, { estado: estadoDeAccion(accion), accionSii: accion });
    }
  });
}
