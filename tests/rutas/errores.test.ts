import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { construirServidor } from '../../src/servidor';
import { depsDePrueba } from '../ayudas/deps';

const deps = depsDePrueba();
const app = construirServidor(deps);
class ErrorPrismaFalso extends Error {
  code = 'P2002';
  constructor() {
    super('Invalid `prisma.documento.create()` invocation: Unique constraint failed on the fields: (`claveIdempotencia`) con datos {"rut":"76222222-1","secreto":"X"}');
    this.name = 'PrismaClientKnownRequestError';
  }
}
app.get('/prueba/error-interno', async () => {
  throw new ErrorPrismaFalso();
});
app.get('/prueba/zod', async () => {
  const { z } = await import('zod');
  return z.object({ n: z.number() }).parse({ n: 'x' });
});
app.post('/prueba/json', async (req) => req.body);
after(() => app.close());

function capturarLog<T>(f: () => Promise<T>): Promise<{ r: T; log: string }> {
  const original = console.error;
  const lineas: string[] = [];
  console.error = (...a: unknown[]) => void lineas.push(a.map(String).join(' '));
  return f().then(
    (r) => ((console.error = original), { r, log: lineas.join('\n') }),
    (e) => {
      console.error = original;
      throw e;
    },
  );
}

test('un error no controlado responde 500 genérico, sin mensajes internos, y queda registrado sin datos sensibles', async () => {
  const { r, log } = await capturarLog(() => app.inject({ method: 'GET', url: '/prueba/error-interno?rut=76222222-1', headers: { authorization: 'Bearer sii_secreto' } }));
  assert.equal(r.statusCode, 500);
  assert.deepEqual(r.json(), { error: 'error interno' });
  assert.ok(!r.body.includes('prisma') && !r.body.includes('Unique'));
  assert.match(log, /PrismaClientKnownRequestError/);
  assert.match(log, /P2002/);
  assert.match(log, /\/prueba\/error-interno/);
  assert.ok(!log.includes('claveIdempotencia'), 'el mensaje de Prisma (con argumentos) no se registra');
  assert.ok(!log.includes('sii_secreto'), 'ni los headers');
  assert.ok(!log.includes('76222222-1'), 'ni la query string');
});

test('un parse de zod fallido es 400, no 500', async () => {
  const r = await app.inject({ method: 'GET', url: '/prueba/zod' });
  assert.equal(r.statusCode, 400);
  assert.deepEqual(r.json(), { error: 'solicitud inválida' });
});

test('los errores 4xx propios de Fastify se conservan (JSON roto 400, tipo de contenido 415)', async () => {
  const roto = await app.inject({ method: 'POST', url: '/prueba/json', headers: { 'content-type': 'application/json' }, payload: '{no es json' });
  assert.equal(roto.statusCode, 400);
  assert.ok(typeof roto.json().error === 'string');
  const tipo = await app.inject({ method: 'POST', url: '/prueba/json', headers: { 'content-type': 'application/x-raro' }, payload: 'x' });
  assert.equal(tipo.statusCode, 415);
});
