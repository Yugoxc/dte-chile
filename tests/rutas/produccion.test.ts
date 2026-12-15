import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { construirServidor } from '../../src/servidor';
import { crearServicio } from '../../src/auth/servicios';
import { cargarCaf } from '../../src/emision/folios';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { RUT, crearEscenario, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

let e: EscenarioWorker;
after(() => e?.deps.prisma.$disconnect());

async function listoParaProduccion() {
  e = await crearEscenario();
  for (const tipo of [33, 34, 46, 56, 61]) {
    await cargarCaf(e.deps.prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo, desde: 1, hasta: 50 }), e.deps.llaveMaestra, 'produccion', { alertar: e.deps.alertar, umbral: 0 });
  }
  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  const admin = await crearServicio(e.deps.prisma, { nombre: 'admin', empresas: [RUT] }, e.deps.llaveMaestra);
  return { app: construirServidor(e.deps), admin };
}

const llamar = (app: ReturnType<typeof construirServidor>, token: string | undefined, payload: unknown, rut = RUT) =>
  app.inject({ method: 'POST', url: `/admin/empresas/${rut}/produccion`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload: payload as object });

test('POST /admin/empresas/:rut/produccion: sin token 401, otro servicio 403, RUT inválido 400', async () => {
  const { app, admin } = await listoParaProduccion();
  assert.equal((await llamar(app, undefined, { dryRun: true })).statusCode, 401);
  assert.equal((await llamar(app, e.token, { dryRun: true })).statusCode, 403, 'erp no es admin');
  assert.equal((await llamar(app, admin.token, { dryRun: true }, '12345')).statusCode, 400);
  await app.close();
});

test('dryRun devuelve las faltas sin cambiar nada', async () => {
  const { app, admin } = await listoParaProduccion();
  await prisma.caf.deleteMany({ where: { empresaId: e.empresa.id, tipo: 46, ambiente: 'produccion' } });
  const r = await llamar(app, admin.token, { dryRun: true });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().listo, false);
  assert.match(r.json().faltas.join(' | '), /46/);
  assert.equal((await prisma.empresa.findUniqueOrThrow({ where: { rut: RUT } })).ambiente, 'certificacion');

  await cargarCaf(e.deps.prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo: 46, desde: 1, hasta: 50 }), e.deps.llaveMaestra, 'produccion', { alertar: e.deps.alertar, umbral: 0 });
  const ok = await llamar(app, admin.token, { dryRun: true });
  assert.deepEqual(ok.json(), { listo: true, faltas: [] });
  assert.equal((await prisma.empresa.findUniqueOrThrow({ where: { rut: RUT } })).ambiente, 'certificacion');
  assert.equal(await prisma.auditoria.count({ where: { accion: 'paso_a_produccion' } }), 0);
  await app.close();
});

test('sin dryRun: falta la resolución 400; con faltas 409 con la lista; listo 200 y la empresa queda en producción con auditoría del servicio', async () => {
  const { app, admin } = await listoParaProduccion();
  assert.equal((await llamar(app, admin.token, {})).statusCode, 400, 'falta la resolución');
  assert.equal((await llamar(app, admin.token, { resolucionNumero: 80, resolucionFecha: 'mañana' })).statusCode, 400);

  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'enviado' } });
  const pendiente = await llamar(app, admin.token, { resolucionNumero: 80, resolucionFecha: '2014-08-22' });
  assert.equal(pendiente.statusCode, 409);
  assert.match(pendiente.json().faltas.join(' | '), /certificaci[oó]n/i);
  assert.equal((await prisma.empresa.findUniqueOrThrow({ where: { rut: RUT } })).ambiente, 'certificacion');

  await prisma.documento.update({ where: { id: e.documento.id }, data: { estado: 'aceptado' } });
  const ok = await llamar(app, admin.token, { resolucionNumero: 80, resolucionFecha: '2014-08-22' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().ambiente, 'produccion');
  assert.equal(ok.json().resolucionNumero, 80);
  assert.ok(ok.json().produccionDesde);
  const aud = await prisma.auditoria.findFirstOrThrow({ where: { accion: 'paso_a_produccion' } });
  assert.equal(aud.servicioId, admin.servicio.id);

  const otra = await llamar(app, admin.token, { resolucionNumero: 80, resolucionFecha: '2014-08-22' });
  assert.equal(otra.statusCode, 409, 'ya está en producción');
  await app.close();
});
