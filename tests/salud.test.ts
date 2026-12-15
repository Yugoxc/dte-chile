import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { construirServidor } from '../src/servidor';
import { limpiarBd } from './ayudas/bd';
import { depsDePrueba } from './ayudas/deps';

const deps = depsDePrueba();
before(() => limpiarBd(deps.prisma));
beforeEach(() => limpiarBd(deps.prisma));
after(() => deps.prisma.$disconnect());

test('GET /salud sin empresas cargadas responde ok con nulos', async () => {
  const app = construirServidor(deps);
  const r = await app.inject({ method: 'GET', url: '/salud' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { ok: true, ambiente: null, certificadoVenceEnDias: null });
  await app.close();
});

test('GET /salud informa el ambiente y los días que le quedan al certificado', async () => {
  await deps.prisma.empresa.create({
    data: {
      rut: '76222222-1', razonSocial: 'Empresa de Prueba SpA', giro: 'x', acteco: [620100], direccion: 'x', comuna: 'x', ciudad: 'x', correoIntercambio: 'a@b.cl',
      resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'), certificadoCifrado: 'x', certificadoClaveCifrada: 'x',
      certificadoVenceEl: new Date('2027-01-05T12:00:00Z'), // 30 días y algo después de «ahora» (2026-12-06 12:00)
    },
  });
  const app = construirServidor(deps);
  const r = await app.inject({ method: 'GET', url: '/salud' });
  assert.deepEqual(r.json(), { ok: true, ambiente: 'certificacion', certificadoVenceEnDias: 30 });
  await app.close();
});

test('GET /salud responde 503 si la base no contesta', async () => {
  const app = construirServidor({ ...deps, prisma: { empresa: { findFirst: async () => Promise.reject(new Error('sin base')) } } as never });
  const r = await app.inject({ method: 'GET', url: '/salud' });
  assert.equal(r.statusCode, 503);
  assert.equal(r.json().ok, false);
  await app.close();
});
