import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { construirServidor } from '../../src/servidor';
import { crearServicio } from '../../src/auth/servicios';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { depsDePrueba } from '../ayudas/deps';
import { limpiarBd } from '../ayudas/bd';

const deps = depsDePrueba();
const RUT = '76222222-1';
before(() => limpiarBd(deps.prisma));
beforeEach(async () => {
  await limpiarBd(deps.prisma);
  await deps.prisma.empresa.create({
    data: {
      rut: RUT, razonSocial: 'Empresa de Prueba SpA', giro: 'x', acteco: [1], direccion: 'x', comuna: 'x', ciudad: 'x',
      correoIntercambio: 'a@b.cl', resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'),
      certificadoCifrado: 'x', certificadoClaveCifrada: 'x', certificadoVenceEl: new Date('2030-01-01'),
    },
  });
});
after(() => deps.prisma.$disconnect());

const post = (app: ReturnType<typeof construirServidor>, token: string | undefined, xml: string, query = '?ambiente=certificacion') =>
  app.inject({
    method: 'POST',
    url: `/admin/empresas/${RUT}/caf${query}`,
    headers: { 'content-type': 'text/xml', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload: xml,
  });

test('el servicio admin carga un CAF; los demás reciben 403 y sin token 401', async () => {
  const app = construirServidor(deps);
  const admin = await crearServicio(deps.prisma, { nombre: 'admin', empresas: [RUT] }, deps.llaveMaestra);
  const otro = await crearServicio(deps.prisma, { nombre: 'erp', empresas: [RUT] }, deps.llaveMaestra);
  const xml = crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 });

  assert.equal((await post(app, undefined, xml)).statusCode, 401);
  assert.equal((await post(app, otro.token, xml)).statusCode, 403);
  const ok = await post(app, admin.token, xml);
  assert.equal(ok.statusCode, 201);
  assert.deepEqual(ok.json(), { cafId: ok.json().cafId, tipo: 33, ambiente: 'certificacion', desde: 1, hasta: 30, foliosDisponibles: 30 });
  assert.equal(await deps.prisma.auditoria.count({ where: { accion: 'caf_cargado' } }), 1);

  const pisa = await post(app, admin.token, crearCafDePrueba({ rut: RUT, tipo: 33, desde: 10, hasta: 40 }));
  assert.equal(pisa.statusCode, 422);
  assert.match(pisa.json().error, /se pisa/);
  assert.ok(!JSON.stringify(ok.json()).includes('PRIVATE'));
  await app.close();
});

test('el mismo rango de un CAF se carga una vez por ambiente; repetido en el mismo ambiente, 422', async () => {
  const app = construirServidor(deps);
  const admin = await crearServicio(deps.prisma, { nombre: 'admin', empresas: [RUT] }, deps.llaveMaestra);
  const xml = crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 50 });
  assert.equal((await post(app, admin.token, xml, '?ambiente=certificacion')).statusCode, 201);
  assert.equal((await post(app, admin.token, xml, '?ambiente=produccion')).statusCode, 201);
  const repetido = await post(app, admin.token, xml, '?ambiente=produccion');
  assert.equal(repetido.statusCode, 422);
  assert.match(repetido.json().error, /se pisa/);
  await app.close();
});

test('POST /admin/documentos/:id/reanudar: solo admin con permiso sobre la empresa; reanuda un documento en error con folio', async () => {
  const app = construirServidor(deps);
  const admin = await crearServicio(deps.prisma, { nombre: 'admin', empresas: [RUT] }, deps.llaveMaestra);
  const adminAjeno = await crearServicio(deps.prisma, { nombre: 'admin2', empresas: ['11111111-1'] }, deps.llaveMaestra);
  const otro = await crearServicio(deps.prisma, { nombre: 'erp', empresas: [RUT] }, deps.llaveMaestra);
  const empresa = await deps.prisma.empresa.findUniqueOrThrow({ where: { rut: RUT } });
  const doc = await deps.prisma.documento.create({
    data: {
      empresaId: empresa.id, servicioId: otro.servicio.id, claveIdempotencia: 'k', huellaSolicitud: 'h', tipo: 33, ambiente: 'certificacion', folio: 7, estado: 'error',
      receptorRut: '76123456-0', fechaEmision: new Date('2026-12-06'), montoTotal: 119000, solicitud: {}, xmlClave: 'emitidos/x.xml',
    },
  });
  const url = `/admin/documentos/${doc.id}/reanudar`;
  const llamar = (token?: string) => app.inject({ method: 'POST', url, headers: token ? { authorization: `Bearer ${token}` } : {} });

  assert.equal((await llamar()).statusCode, 401);
  assert.equal((await llamar(otro.token)).statusCode, 403, 'solo el servicio admin');
  assert.equal((await llamar(adminAjeno.token)).statusCode, 403, 'admin sin permiso sobre la empresa del documento');
  assert.equal((await app.inject({ method: 'POST', url: '/admin/documentos/nada/reanudar', headers: { authorization: `Bearer ${admin.token}` } })).statusCode, 404);

  const ok = await llamar(admin.token);
  assert.equal(ok.statusCode, 202);
  assert.deepEqual(ok.json(), { id: doc.id, estado: 'firmado' });
  assert.deepEqual(deps.encolados.filter((x) => x.cola === 'emitir'), [{ cola: 'emitir', datos: { documentoId: doc.id } }]);
  assert.equal((await deps.prisma.documento.findUniqueOrThrow({ where: { id: doc.id } })).folio, 7);
  assert.equal((await llamar(admin.token)).statusCode, 409, 'ya no está en error');
  await app.close();
});

test('la carga de un CAF exige indicar el ambiente (?ambiente=certificacion|produccion)', async () => {
  const app = construirServidor(deps);
  const admin = await crearServicio(deps.prisma, { nombre: 'admin', empresas: [RUT] }, deps.llaveMaestra);
  const xml = crearCafDePrueba({ rut: RUT, tipo: 33, desde: 1, hasta: 30 });
  assert.equal((await post(app, admin.token, xml, '')).statusCode, 400);
  assert.equal((await post(app, admin.token, xml, '?ambiente=pruebas')).statusCode, 400);
  assert.equal(await deps.prisma.caf.count(), 0);
  assert.equal((await post(app, admin.token, xml, '?ambiente=produccion')).statusCode, 201);
  assert.equal((await deps.prisma.caf.findFirstOrThrow()).ambiente, 'produccion');
  assert.equal((await deps.prisma.auditoria.findFirstOrThrow({ where: { accion: 'caf_cargado' } })).datos && true, true);
  await app.close();
});
