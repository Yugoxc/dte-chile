import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { autenticarServicio, crearServicio, puedeOperar } from '../../src/auth/servicios';
import { randomBytes } from 'node:crypto';
import { descifrarTexto } from '../../src/seguridad/cifrado';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';

const prisma = prismaDePrueba();
const llave = randomBytes(32);
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

test('token correcto devuelve el servicio', async () => {
  const { servicio, token } = await crearServicio(prisma, { nombre: 'erp', empresas: ['76.222.222-1'] }, llave);
  const r = await autenticarServicio(`Bearer ${token}`, prisma);
  assert.equal(r?.id, servicio.id);
  assert.deepEqual(r?.empresas, ['76222222-1']);
});

test('solo se guarda el hash del token', async () => {
  const { servicio, token } = await crearServicio(prisma, { nombre: 'otro-servicio', empresas: [] }, llave);
  assert.notEqual(servicio.tokenHash, token);
  assert.ok(!JSON.stringify(servicio).includes(token));
});

test('token incorrecto, ausente o mal formado devuelve null', async () => {
  await crearServicio(prisma, { nombre: 'erp', empresas: [] }, llave);
  assert.equal(await autenticarServicio('Bearer sii_falso', prisma), null);
  assert.equal(await autenticarServicio(undefined, prisma), null);
  assert.equal(await autenticarServicio('Basic abc', prisma), null);
  assert.equal(await autenticarServicio('Bearer', prisma), null);
});

test('puedeOperar es falso para un RUT no listado', async () => {
  const { servicio } = await crearServicio(prisma, { nombre: 'erp', empresas: ['76222222-1'] }, llave);
  assert.equal(puedeOperar(servicio, '76222222-1'), true);
  assert.equal(puedeOperar(servicio, '76.222.222-1'), true);
  assert.equal(puedeOperar(servicio, '11111111-1'), false);
  assert.equal(puedeOperar(servicio, 'basura'), false);
});

test('con webhookUrl se genera un secreto; sin ella no', async () => {
  const a = await crearServicio(prisma, { nombre: 'a', empresas: [], webhookUrl: 'http://erp:3000/sii' }, llave);
  const b = await crearServicio(prisma, { nombre: 'b', empresas: [] }, llave);
  assert.ok(a.webhookSecreto && a.webhookSecreto.length >= 32);
  assert.equal(b.webhookSecreto, null);
  assert.equal(b.servicio.webhookSecreto, null);
});

test('el secreto del webhook se guarda cifrado con la llave maestra, nunca en claro', async () => {
  const a = await crearServicio(prisma, { nombre: 'a', empresas: [], webhookUrl: 'http://erp:3000/sii' }, llave);
  const guardado = (await prisma.servicio.findUniqueOrThrow({ where: { id: a.servicio.id } })).webhookSecreto!;
  assert.match(guardado, /^v1\./);
  assert.ok(!guardado.includes(a.webhookSecreto!));
  assert.equal(descifrarTexto(guardado, llave), a.webhookSecreto);
  assert.throws(() => descifrarTexto(guardado, randomBytes(32)));
});
