import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cargarEmpresa, datosEmpresa } from '../src/empresas';
import { descifrar, descifrarTexto } from '../src/seguridad/cifrado';
import { crearPfxDePrueba } from './ayudas/pfx-de-prueba';
import { limpiarBd, prismaDePrueba } from './ayudas/bd';

const prisma = prismaDePrueba();
const llave = randomBytes(32);
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

const datosPlano = {
  rut: '76.222.222-1',
  razonSocial: 'Empresa de Prueba SpA',
  giro: 'Servicios',
  acteco: [620100],
  direccion: 'Calle 1',
  comuna: 'Santiago',
  ciudad: 'Santiago',
  correoIntercambio: 'dte@ejemplo.cl',
  resolucionNumero: 0,
  resolucionFecha: '2026-12-01',
};
const datos = datosEmpresa.parse(datosPlano);

test('guarda el certificado y su clave cifrados, y el vencimiento', async () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
  const e = await cargarEmpresa(prisma, datos, pfx, clave, llave, new Date('2026-12-06'));
  assert.equal(e.rut, '76222222-1');
  assert.ok(!e.certificadoCifrado.includes(pfx.toString('base64').slice(0, 20)));
  assert.deepEqual(descifrar(e.certificadoCifrado, llave), pfx);
  assert.equal(descifrarTexto(e.certificadoClaveCifrada, llave), clave);
  assert.equal(e.certificadoVenceEl.toISOString().slice(0, 10), '2030-01-01');
});

test('rechaza un certificado vencido o con clave mala sin guardar nada', async () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2026-01-01') });
  await assert.rejects(cargarEmpresa(prisma, datos, pfx, clave, llave, new Date('2026-12-06')), /vencido/);
  await assert.rejects(cargarEmpresa(prisma, datos, pfx, 'mala', llave), /clave incorrecta/);
  assert.equal(await prisma.empresa.count(), 0);
});

test('actualizar sin ambiente ni resolución NO los pisa (una empresa en producción no vuelve a certificación)', async () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
  await cargarEmpresa(prisma, datos, pfx, clave, llave, new Date('2026-12-06'));
  await prisma.empresa.update({ where: { rut: '76222222-1' }, data: { ambiente: 'produccion', resolucionNumero: 80, resolucionFecha: new Date('2026-12-02') } });
  // Renovación del certificado: solo vienen los datos de la empresa y el .pfx nuevo.
  const { ambiente: _a, resolucionNumero: _n, resolucionFecha: _f, ...sinAmbiente } = datos;
  const { pfx: pfx2, clave: clave2 } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2031-01-01') });
  const e = await cargarEmpresa(prisma, datosEmpresa.parse(sinAmbiente), pfx2, clave2, llave, new Date('2026-12-06'));
  assert.equal(e.ambiente, 'produccion');
  assert.equal(e.resolucionNumero, 80);
  assert.equal(e.resolucionFecha.toISOString().slice(0, 10), '2026-12-02');
  assert.equal(e.certificadoVenceEl.toISOString().slice(0, 10), '2031-01-01');
});

test('si vienen explícitos, ambiente y resolución sí se actualizan', async () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
  await cargarEmpresa(prisma, datos, pfx, clave, llave, new Date('2026-12-06'));
  const e = await cargarEmpresa(prisma, datosEmpresa.parse({ ...datosPlano, ambiente: 'produccion', resolucionNumero: 80, resolucionFecha: '2026-12-02' }), pfx, clave, llave, new Date('2026-12-06'));
  assert.equal(e.ambiente, 'produccion');
  assert.equal(e.resolucionNumero, 80);
});

test('al crear una empresa nueva la resolución es obligatoria y el ambiente parte en certificación', async () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
  const { resolucionNumero: _n, resolucionFecha: _f, ...sinResolucion } = datos;
  await assert.rejects(cargarEmpresa(prisma, datosEmpresa.parse(sinResolucion), pfx, clave, llave, new Date('2026-12-06')), /resolución/);
  assert.equal(await prisma.empresa.count(), 0);
  const e = await cargarEmpresa(prisma, datos, pfx, clave, llave, new Date('2026-12-06'));
  assert.equal(e.ambiente, 'certificacion');
});
