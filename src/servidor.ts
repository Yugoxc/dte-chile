import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type { Dependencias } from './dependencias';
import { registrarAdmin } from './rutas/admin';
import { registrarDocumentos } from './rutas/documentos';
import { registrarRecibidos } from './rutas/recibidos';

export function construirServidor(deps: Dependencias): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorate('deps', deps);

  // Un error no controlado jamás devuelve su mensaje: los de Prisma traen la consulta y los datos
  // de la solicitud. Se responde 500 genérico y se registra solo lo que sirve para ubicarlo (tipo,
  // código, ruta y primeras líneas de la pila), nunca el mensaje, el cuerpo, la query ni los headers.
  app.setErrorHandler((error: FastifyError | ZodError, req, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: 'solicitud inválida' });
    const estado = (error as FastifyError).statusCode;
    // Los 4xx propios de Fastify (JSON roto, tipo de contenido, cuerpo muy grande) traen un mensaje seguro.
    if (estado !== undefined && estado >= 400 && estado < 500) return reply.code(estado).send({ error: error.message });
    console.error(
      JSON.stringify({
        nivel: 'error',
        evento: 'error no controlado',
        metodo: req.method,
        ruta: req.routeOptions?.url ?? 'desconocida',
        tipo: error.name,
        codigo: (error as { code?: string }).code ?? null,
        pila: (error.stack ?? '').split('\n').filter((l) => l.trimStart().startsWith('at ')).slice(0, 5),
      }),
    );
    return reply.code(500).send({ error: 'error interno' });
  });

  // Lo usa el healthcheck de Docker: 503 si la base no contesta. No expone nada sensible,
  // solo el ambiente y cuántos días le quedan al certificado (para verlo sin entrar al servidor).
  app.get('/salud', async (_req, reply) => {
    try {
      const empresa = await deps.prisma.empresa.findFirst({ select: { ambiente: true, certificadoVenceEl: true }, orderBy: { creadoEl: 'asc' } });
      return {
        ok: true,
        ambiente: empresa?.ambiente ?? null,
        certificadoVenceEnDias: empresa ? Math.floor((empresa.certificadoVenceEl.getTime() - deps.reloj().getTime()) / 86_400_000) : null,
      };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });
  registrarAdmin(app, deps);
  registrarDocumentos(app, deps);
  registrarRecibidos(app, deps);

  return app;
}

declare module 'fastify' {
  interface FastifyInstance {
    deps: Dependencias;
  }
}
