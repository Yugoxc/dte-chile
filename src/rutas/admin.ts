import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Dependencias } from '../dependencias';
import { ErrorProduccion, pasarAProduccion, revisarProduccion } from '../empresas/produccion';
import { cargarCaf } from '../emision/folios';
import { ErrorReanudar, reanudarDocumento } from '../emision/reanudar';
import { autenticarServicio, puedeOperar } from '../auth/servicios';
import { rutValido, normalizarRut } from '../rut';
import { ErrorCaf } from '../sii/caf';
import { desdeIso88591 } from '../sii/codificacion';
import { exigirServicio } from './auth';

// El archivo del SII viene en ISO-8859-1 (lo declara en la cabecera XML); si se
// decodificara como UTF-8 la razón social con tildes quedaría corrupta.
function decodificar(b: Buffer): string {
  const cabecera = b.subarray(0, 100).toString('latin1');
  return /encoding=["']utf-8["']/i.test(cabecera) ? b.toString('utf8') : desdeIso88591(b);
}

export function registrarAdmin(app: FastifyInstance, deps: Dependencias): void {
  app.addContentTypeParser(['text/xml', 'application/xml'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post('/admin/empresas/:rut/caf', async (req, reply) => {
    const { rut } = z.object({ rut: z.string() }).parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    const servicio = await exigirServicio(deps, req, reply, rut);
    if (!servicio) return;
    // Solo el servicio «admin» carga folios; los demás servicios no tocan el CAF.
    if (servicio.nombre !== 'admin') return reply.code(403).send({ error: 'solo el servicio admin puede cargar CAF' });

    // El CAF no declara su ambiente: hay que indicarlo (?ambiente=certificacion|produccion). El mismo
    // rango puede cargarse una vez por ambiente; el chequeo de rangos que se pisan es por ambiente.
    const q = z.object({ ambiente: z.enum(['certificacion', 'produccion']) }).safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: 'falta el parámetro ambiente (certificacion o produccion)' });

    const empresa = await deps.prisma.empresa.findUnique({ where: { rut: normalizarRut(rut) } });
    if (!empresa) return reply.code(404).send({ error: 'empresa no encontrada' });
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'el cuerpo debe ser el XML del CAF (Content-Type: text/xml)' });

    try {
      const { caf, disponibles } = await cargarCaf(deps.prisma, empresa, decodificar(req.body), deps.llaveMaestra, q.data.ambiente, {
        alertar: deps.alertar,
        umbral: deps.umbralFolios,
      });
      await deps.prisma.auditoria.create({
        data: {
          servicioId: servicio.id,
          accion: 'caf_cargado',
          empresaRut: empresa.rut,
          datos: { tipo: caf.tipo, desde: caf.desde, hasta: caf.hasta, ambiente: caf.ambiente },
        },
      });
      return reply.code(201).send({ cafId: caf.id, tipo: caf.tipo, ambiente: caf.ambiente, desde: caf.desde, hasta: caf.hasta, foliosDisponibles: disponibles });
    } catch (e) {
      // El mensaje de ErrorCaf nunca incluye llaves: solo RUT, tipo y rango.
      if (e instanceof ErrorCaf) return reply.code(422).send({ error: e.message });
      throw e;
    }
  });

  // Paso de certificación a producción (src/empresas/produccion.ts). Sin vuelta atrás automática.
  // Con `dryRun: true` solo informa qué falta (no cambia nada ni pide la resolución); sin él, aplica el paso.
  app.post('/admin/empresas/:rut/produccion', async (req, reply) => {
    const { rut } = z.object({ rut: z.string() }).parse(req.params);
    if (!rutValido(rut)) return reply.code(400).send({ error: 'RUT inválido' });
    const servicio = await exigirServicio(deps, req, reply, rut);
    if (!servicio) return;
    if (servicio.nombre !== 'admin') return reply.code(403).send({ error: 'solo el servicio admin puede pasar una empresa a producción' });

    const cuerpo = z
      .object({
        dryRun: z.boolean().optional(),
        resolucionNumero: z.number().int().positive().optional(),
        resolucionFecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      })
      .safeParse(req.body ?? {});
    if (!cuerpo.success) return reply.code(400).send({ error: 'cuerpo inválido: dryRun (boolean), resolucionNumero (entero positivo) y resolucionFecha (AAAA-MM-DD)' });

    const empresa = await deps.prisma.empresa.findUnique({ where: { rut: normalizarRut(rut) } });
    if (!empresa) return reply.code(404).send({ error: 'empresa no encontrada' });

    if (cuerpo.data.dryRun) return reply.send(await revisarProduccion(deps, empresa.id));

    const { resolucionNumero, resolucionFecha } = cuerpo.data;
    if (resolucionNumero === undefined || resolucionFecha === undefined) {
      return reply.code(400).send({ error: 'faltan resolucionNumero y resolucionFecha (la resolución de producción del SII)' });
    }
    try {
      await pasarAProduccion(deps, empresa.id, { resolucionNumero, resolucionFecha }, { servicioId: servicio.id, via: 'api' });
    } catch (e) {
      // Los mensajes de ErrorProduccion nunca llevan secretos: solo qué falta o qué valor es inválido.
      if (e instanceof ErrorProduccion) return reply.code(e.faltas.length > 0 ? 409 : 400).send({ error: e.message, faltas: e.faltas });
      throw e;
    }
    const actual = await deps.prisma.empresa.findUniqueOrThrow({ where: { id: empresa.id } });
    return reply.send({ ambiente: actual.ambiente, resolucionNumero: actual.resolucionNumero, resolucionFecha: actual.resolucionFecha.toISOString().slice(0, 10), produccionDesde: actual.produccionDesde });
  });

  // Reanuda un documento en error que ya tiene folio (reutiliza folio y XML; no reserva otro).
  // No lleva RUT en la ruta: se autentica, se exige admin, y recién con el documento a la vista
  // se comprueba que ese servicio tenga permiso sobre la empresa dueña.
  app.post('/admin/documentos/:id/reanudar', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const servicio = await autenticarServicio(req.headers.authorization, deps.prisma);
    if (!servicio) return reply.code(401).send({ error: 'no autenticado' });
    if (servicio.nombre !== 'admin') return reply.code(403).send({ error: 'solo el servicio admin puede reanudar documentos' });
    const doc = await deps.prisma.documento.findUnique({ where: { id }, select: { empresa: { select: { rut: true } } } });
    if (!doc) return reply.code(404).send({ error: 'documento no encontrado' });
    if (!puedeOperar(servicio, doc.empresa.rut)) return reply.code(403).send({ error: 'sin permiso sobre esta empresa' });
    try {
      return reply.code(202).send(await reanudarDocumento(deps, id, { servicioId: servicio.id, via: 'api' }));
    } catch (e) {
      if (e instanceof ErrorReanudar) return reply.code(e.estadoHttp).send({ error: e.message });
      throw e;
    }
  });
}
