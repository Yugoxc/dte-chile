import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Dependencias } from '../dependencias';
import { calcularTotales, esCorreccionDeTexto, retieneIvaTotal } from '../emision/montos';
import { entradaDeSolicitud, esquemaSolicitud, huellaDeSolicitud } from '../emision/solicitud';
import { validarEntrada, type ErrorCampo } from '../emision/validacion';
import { Prisma } from '../generated/prisma/client';
import { normalizarRut, rutValido } from '../rut';
import { exigirServicio } from './auth';

const MAX_LISTA = 500;
const LISTA_POR_DEFECTO = 100;

const paramsRut = z.object({ rut: z.string() });

function formatoDocumento(d: {
  id: string; tipo: number; ambiente: string; folio: number | null; estado: string; detalleEstado: string | null; montoTotal: number; fechaEmision: Date; receptorRut: string;
}) {
  return {
    id: d.id,
    tipo: d.tipo,
    ambiente: d.ambiente,
    folio: d.folio,
    estado: d.estado,
    detalleEstado: d.detalleEstado,
    montoTotal: d.montoTotal,
    fechaEmision: d.fechaEmision.toISOString().slice(0, 10),
    receptorRut: d.receptorRut,
  };
}

export function registrarDocumentos(app: FastifyInstance, deps: Dependencias): void {
  const { prisma } = deps;

  async function empresaDe(rut: string) {
    return prisma.empresa.findUnique({ where: { rut: normalizarRut(rut) } });
  }

  // ── Emitir ──
  app.post('/v1/empresas/:rut/documentos', async (req, reply) => {
    const { rut } = paramsRut.parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    const servicio = await exigirServicio(deps, req, reply, rut);
    if (!servicio) return;

    const clave = req.headers['idempotency-key'];
    if (typeof clave !== 'string' || clave.length < 1 || clave.length > 200 || !/^[\x21-\x7e]+$/.test(clave)) {
      return reply.code(400).send({ error: 'falta el header Idempotency-Key (1 a 200 caracteres visibles)' });
    }

    const parseo = esquemaSolicitud.safeParse(req.body);
    if (!parseo.success) {
      const errores: ErrorCampo[] = parseo.error.issues.map((i) => ({ campo: i.path.join('.') || 'cuerpo', mensaje: i.message }));
      return reply.code(422).send({ error: 'solicitud inválida', errores });
    }
    const solicitud = parseo.data;
    solicitud.receptor.rut = rutValido(solicitud.receptor.rut) ? normalizarRut(solicitud.receptor.rut) : solicitud.receptor.rut;
    const empresa = await empresaDe(rut);
    if (!empresa) return reply.code(404).send({ error: 'empresa no encontrada' });

    // La búsqueda por clave va ANTES de las validaciones que dependen del reloj (fecha de
    // emisión): un reintento de algo ya aceptado debe devolver su documento aunque hoy la
    // fecha ya no pase la regla de los 60 días.
    const huella = huellaDeSolicitud(solicitud, empresa.rut);
    const existente = await prisma.documento.findUnique({ where: { servicioId_empresaId_claveIdempotencia: { servicioId: servicio.id, empresaId: empresa.id, claveIdempotencia: clave } } });
    if (existente) {
      if (existente.huellaSolicitud !== huella) return reply.code(409).send({ error: 'esa Idempotency-Key ya se usó con otro cuerpo' });
      return reply.code(202).send({ id: existente.id, estado: existente.estado });
    }

    const entrada = entradaDeSolicitud(solicitud);
    // Única excepción al «total > 0»: una nota (56/61) cuyas referencias son todas de código 2 (corrige texto)
    // no lleva montos. validarEntrada y calcularTotales la limitan con esCorreccionDeTexto; cualquier otro total 0 se rechaza.
    const opcionesTotales = { permitirTotalCero: true };
    const errores = validarEntrada(entrada, deps.reloj(), opcionesTotales);
    if (errores.length === 0 && solicitud.totalEsperado !== undefined) {
      const calculado = calcularTotales(entrada.tipo, entrada.items, entrada.descuentoGlobal, {
        permitirTotalCero: esCorreccionDeTexto(entrada.tipo, entrada.referencias),
        retencionIvaTotal: retieneIvaTotal(entrada.tipo, entrada.referencias, entrada.retencionIvaTotal),
      }).montoTotal;
      if (calculado !== solicitud.totalEsperado) {
        errores.push({ campo: 'totalEsperado', mensaje: `el total calculado por la API es ${calculado}, no ${solicitud.totalEsperado}` });
      }
    }
    if (errores.length > 0) return reply.code(422).send({ error: 'solicitud inválida', errores });

    const totales = calcularTotales(entrada.tipo, entrada.items, entrada.descuentoGlobal, {
      permitirTotalCero: esCorreccionDeTexto(entrada.tipo, entrada.referencias),
      retencionIvaTotal: retieneIvaTotal(entrada.tipo, entrada.referencias, entrada.retencionIvaTotal),
    });
    let doc;
    try {
      doc = await prisma.documento.create({
        data: {
          empresaId: empresa.id,
          servicioId: servicio.id,
          claveIdempotencia: clave,
          huellaSolicitud: huella,
          tipo: entrada.tipo,
          // El documento queda fijo en el ambiente que la empresa tiene AHORA: así sigue ahí aunque después cambie.
          ambiente: empresa.ambiente,
          receptorRut: entrada.receptor.rut,
          fechaEmision: new Date(`${entrada.fechaEmision}T00:00:00Z`),
          montoTotal: totales.montoTotal,
          solicitud: JSON.parse(JSON.stringify(entrada)),
        },
      });
    } catch (e) {
      // Dos solicitudes iguales a la vez: gana una, la otra devuelve la misma.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const ganador = await prisma.documento.findUnique({ where: { servicioId_empresaId_claveIdempotencia: { servicioId: servicio.id, empresaId: empresa.id, claveIdempotencia: clave } } });
        if (ganador) {
          if (ganador.huellaSolicitud !== huella) return reply.code(409).send({ error: 'esa Idempotency-Key ya se usó con otro cuerpo' });
          return reply.code(202).send({ id: ganador.id, estado: ganador.estado });
        }
      }
      throw e;
    }
    await prisma.auditoria.create({
      data: {
        servicioId: servicio.id,
        accion: 'emision_solicitada',
        empresaRut: empresa.rut,
        documentoId: doc.id,
        datos: { tipo: doc.tipo, claveIdempotencia: clave, montoTotal: doc.montoTotal },
      },
    });
    await deps.encolar('emitir', { documentoId: doc.id });
    return reply.code(202).send({ id: doc.id, estado: doc.estado });
  });

  // ── Consultar uno ──
  app.get('/v1/empresas/:rut/documentos/:id', async (req, reply) => {
    const { rut, id } = z.object({ rut: z.string(), id: z.string() }).parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    if (!(await exigirServicio(deps, req, reply, rut))) return;
    const empresa = await empresaDe(rut);
    const doc = empresa && (await prisma.documento.findFirst({ where: { id, empresaId: empresa.id } }));
    if (!doc) return reply.code(404).send({ error: 'documento no encontrado' });
    return formatoDocumento(doc);
  });

  // ── Listar ──
  app.get('/v1/empresas/:rut/documentos', async (req, reply) => {
    const { rut } = paramsRut.parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    if (!(await exigirServicio(deps, req, reply, rut))) return;
    const q = z
      .object({
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        tipo: z.coerce.number().int().optional(),
        ambiente: z.enum(['certificacion', 'produccion']).optional(),
        limite: z.coerce.number().int().min(1).max(MAX_LISTA).default(LISTA_POR_DEFECTO),
        cursor: z.string().min(1).max(100).optional(),
      })
      .safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'parámetros inválidos (desde/hasta AAAA-MM-DD, tipo numérico, ambiente certificacion|produccion, limite entre 1 y 500, cursor)' });
    const empresa = await empresaDe(rut);
    if (!empresa) return reply.code(404).send({ error: 'empresa no encontrada' });
    // El cursor es el id del último documento de la página anterior; debe ser de esta empresa.
    if (q.data.cursor && !(await prisma.documento.findFirst({ where: { id: q.data.cursor, empresaId: empresa.id }, select: { id: true } }))) {
      return reply.code(400).send({ error: 'cursor inválido' });
    }
    // Se pide uno de más para saber si hay otra página sin hacer un count.
    const filas = await prisma.documento.findMany({
      where: {
        empresaId: empresa.id,
        // Por defecto solo el ambiente actual de la empresa: los de certificación no se mezclan con los reales.
        ambiente: q.data.ambiente ?? empresa.ambiente,
        ...(q.data.tipo ? { tipo: q.data.tipo } : {}),
        ...(q.data.desde || q.data.hasta
          ? { fechaEmision: { ...(q.data.desde ? { gte: new Date(`${q.data.desde}T00:00:00Z`) } : {}), ...(q.data.hasta ? { lte: new Date(`${q.data.hasta}T00:00:00Z`) } : {}) } }
          : {}),
      },
      // Más nuevos primero; el id desempata (dos documentos pueden compartir fecha y milisegundo)
      // para que el cursor sea estable.
      orderBy: [{ fechaEmision: 'desc' }, { creadoEl: 'desc' }, { id: 'desc' }],
      take: q.data.limite + 1,
      ...(q.data.cursor ? { cursor: { id: q.data.cursor }, skip: 1 } : {}),
    });
    const hayMas = filas.length > q.data.limite;
    const docs = hayMas ? filas.slice(0, q.data.limite) : filas;
    return { documentos: docs.map(formatoDocumento), siguienteCursor: hayMas ? docs[docs.length - 1].id : null };
  });

  // ── Descargar XML / PDF ──
  for (const [sufijo, campo, tipoContenido] of [
    ['xml', 'xmlClave', 'application/xml; charset=ISO-8859-1'],
    ['pdf', 'pdfClave', 'application/pdf'],
  ] as const) {
    app.get(`/v1/empresas/:rut/documentos/:id/${sufijo}`, async (req, reply) => {
      const { rut, id } = z.object({ rut: z.string(), id: z.string() }).parse(req.params);
      if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
      if (!(await exigirServicio(deps, req, reply, rut))) return;
      const empresa = await empresaDe(rut);
      const doc = empresa && (await prisma.documento.findFirst({ where: { id, empresaId: empresa.id } }));
      if (!doc) return reply.code(404).send({ error: 'documento no encontrado' });
      const clave = doc[campo];
      const datos = clave ? await deps.almacen.leer(clave) : null;
      if (!datos) return reply.code(404).send({ error: `el ${sufijo.toUpperCase()} aún no está disponible` });
      return reply.header('content-type', tipoContenido).send(datos);
    });
  }
}
