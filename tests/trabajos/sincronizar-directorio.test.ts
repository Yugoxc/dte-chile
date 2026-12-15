import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { dvDe } from '../../src/rut';
import { sincronizarDirectorio } from '../../src/trabajos/sincronizar-directorio';
import { caido } from '../ayudas/escenario';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { crearEscenario } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
let cierre: (() => Promise<void>) | undefined;
after(async () => {
  await prisma.$disconnect();
  await cierre?.();
});

const rutN = (n: number) => `${n}-${dvDe(n)}`;
const archivo = (desde: number, cuantas: number, correo = (n: number) => `dte${n}@empresa.cl`) =>
  ['RUT;RAZON SOCIAL;NRO RESOLUCION;FECHA RESOLUCION;MAIL INTERCAMBIO;URL']
    .concat(Array.from({ length: cuantas }, (_, i) => `${rutN(desde + i)};Empresa ${desde + i} Ltda;80;15-03-2018;${correo(desde + i)};`))
    .join('\n');

async function escenario() {
  const e = await crearEscenario();
  cierre = () => e.deps.prisma.$disconnect();
  return e;
}

test('guarda el directorio del ambiente de la empresa y correrlo dos veces no duplica', async () => {
  const e = await escenario();
  e.sii.directorio = archivo(76000001, 3) + '\nlínea rota';
  const r1 = await sincronizarDirectorio(e.deps);
  const r2 = await sincronizarDirectorio(e.deps);
  assert.deepEqual(r1, [{ ambiente: 'certificacion', filas: 3, descartadas: 1, aplicado: true }, { ambiente: 'produccion', filas: 3, descartadas: 1, aplicado: true }]);
  assert.equal(r2[0].aplicado, true);
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 3);
  const fila = await prisma.contribuyenteAutorizado.findUniqueOrThrow({ where: { ambiente_rut: { ambiente: 'certificacion', rut: rutN(76000001) } } });
  assert.equal(fila.razonSocial, 'Empresa 76000001 Ltda');
  assert.equal(fila.correoIntercambio, 'dte76000001@empresa.cl');
  assert.equal(fila.resolucionNumero, 80);
  assert.equal(fila.actualizadoEl.toISOString(), '2026-12-06T12:00:00.000Z');
  assert.equal(e.sii.descargasDirectorio, 4); // certificación y producción, dos pasadas
  assert.deepEqual(e.deps.alertas, []);
});

test('actualiza los correos que cambiaron y borra los contribuyentes que dejaron de estar', async () => {
  const e = await escenario();
  e.sii.directorio = archivo(76000001, 4);
  await sincronizarDirectorio(e.deps);
  // Al día siguiente: uno cambió de correo y uno ya no figura.
  e.deps.reloj = () => new Date('2026-12-07T11:00:00Z');
  e.sii.directorio = archivo(76000001, 3, (n) => `nuevo${n}@empresa.cl`);
  await sincronizarDirectorio(e.deps);
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 3);
  assert.equal((await prisma.contribuyenteAutorizado.findUniqueOrThrow({ where: { ambiente_rut: { ambiente: 'certificacion', rut: rutN(76000001) } } })).correoIntercambio, 'nuevo76000001@empresa.cl');
  assert.equal(await prisma.contribuyenteAutorizado.findUnique({ where: { ambiente_rut: { ambiente: 'certificacion', rut: rutN(76000004) } } }), null);
});

test('un archivo con menos de la mitad de las filas guardadas no borra ni cambia nada y alerta', async () => {
  const e = await escenario();
  e.sii.directorio = archivo(76000001, 100);
  await sincronizarDirectorio(e.deps);
  e.deps.reloj = () => new Date('2026-12-07T11:00:00Z');
  e.sii.directorio = archivo(76000001, 10, (n) => `otro${n}@empresa.cl`);
  const r = await sincronizarDirectorio(e.deps);
  assert.equal(r[0].aplicado, false);
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 100);
  assert.equal((await prisma.contribuyenteAutorizado.findUniqueOrThrow({ where: { ambiente_rut: { ambiente: 'certificacion', rut: rutN(76000001) } } })).correoIntercambio, 'dte76000001@empresa.cl');
  assert.equal(e.deps.alertas.filter((a) => /Ambiente certificacion/.test(a.detalle)).length, 1);
  assert.match(e.deps.alertas[0].asunto, /[Dd]irectorio/);
  assert.match(e.deps.alertas.find((a) => /Ambiente certificacion/.test(a.detalle))!.detalle, /10.*100/);
});

test('exactamente la mitad sí se aplica', async () => {
  const e = await escenario();
  e.sii.directorio = archivo(76000001, 100);
  await sincronizarDirectorio(e.deps);
  e.deps.reloj = () => new Date('2026-12-07T11:00:00Z');
  e.sii.directorio = archivo(76000001, 50);
  const r = await sincronizarDirectorio(e.deps);
  assert.equal(r[0].aplicado, true);
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 50);
});

test('un archivo sin ninguna fila válida (formato cambiado, página de error) no toca la tabla y alerta', async () => {
  const e = await escenario();
  e.sii.directorio = 'Servicio no disponible\nIntente más tarde';
  const r = await sincronizarDirectorio(e.deps);
  assert.equal(r[0].aplicado, false);
  assert.equal(e.deps.alertas.filter((a) => /Ambiente certificacion/.test(a.detalle)).length, 1);
});

test('si la bajada falla alerta y no toca la tabla', async () => {
  const e = await escenario();
  e.sii.directorio = archivo(76000001, 5);
  await sincronizarDirectorio(e.deps);
  e.sii.directorio = caido();
  const r = await sincronizarDirectorio(e.deps);
  assert.equal(r[0].aplicado, false);
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 5);
  assert.equal(e.deps.alertas.filter((a) => /Ambiente certificacion/.test(a.detalle)).length, 1);
  assert.match(e.deps.alertas.find((a) => /Ambiente certificacion/.test(a.detalle))!.detalle, /503/);
});

test('filas repetidas en el archivo no rompen la carga (queda la última)', async () => {
  const e = await escenario();
  e.sii.directorio = `${archivo(76000001, 2)}\n${rutN(76000001)};Repetida Ltda;81;16-03-2018;ultimo@empresa.cl;`;
  const r = await sincronizarDirectorio(e.deps);
  assert.equal(r[0].filas, 2);
  assert.equal((await prisma.contribuyenteAutorizado.findUniqueOrThrow({ where: { ambiente_rut: { ambiente: 'certificacion', rut: rutN(76000001) } } })).correoIntercambio, 'ultimo@empresa.cl');
});

test('un archivo grande entra por tandas', async () => {
  const e = await escenario();
  e.sii.directorio = archivo(10000000, 12000);
  const r = await sincronizarDirectorio(e.deps);
  assert.equal(r[0].filas, 12000);
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 12000);
});

test('siempre baja también el de producción (los proveedores reales están ahí) aunque la empresa siga en certificación', async () => {
  const e = await escenario();
  e.sii.directorioPorAmbiente = { certificacion: archivo(76000001, 2), produccion: archivo(77000001, 3, (n) => `real${n}@proveedor.cl`) };
  const r = await sincronizarDirectorio(e.deps);
  assert.deepEqual(r.map((x) => [x.ambiente, x.filas, x.aplicado]), [['certificacion', 2, true], ['produccion', 3, true]]);
  assert.deepEqual(e.sii.ambientes.filter((a) => a === 'produccion').length > 0, true);
  const fila = await prisma.contribuyenteAutorizado.findUniqueOrThrow({ where: { ambiente_rut: { ambiente: 'produccion', rut: rutN(77000001) } } });
  assert.equal(fila.correoIntercambio, 'real77000001@proveedor.cl');
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 2);
});

test('con la empresa en producción solo baja el de producción', async () => {
  const e = await escenario();
  await prisma.empresa.update({ where: { id: e.empresa.id }, data: { ambiente: 'produccion' } });
  e.sii.directorio = archivo(76000001, 3);
  const r = await sincronizarDirectorio(e.deps);
  assert.deepEqual(r.map((x) => x.ambiente), ['produccion']);
  assert.equal(e.sii.descargasDirectorio, 1);
});

test('si producción falla mientras la empresa está en certificación: alerta y el de certificación se actualiza igual', async () => {
  const e = await escenario();
  e.sii.directorioPorAmbiente = { certificacion: archivo(76000001, 4), produccion: caido() };
  const r = await sincronizarDirectorio(e.deps);
  assert.deepEqual(r.map((x) => [x.ambiente, x.aplicado]), [['certificacion', true], ['produccion', false]]);
  assert.equal(await prisma.contribuyenteAutorizado.count({ where: { ambiente: 'certificacion' } }), 4);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].detalle, /produccion/);
});
