import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent } from 'undici';
import { RUTAS } from '../../src/sii/ambientes';
import { correoIntercambioDe, descargarDirectorio, leerDirectorio, parsearDirectorio } from '../../src/sii/directorio';
import { ErrorSii } from '../../src/sii/errores';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

const ARCHIVO = [
  'RUT;RAZON SOCIAL;NRO RESOLUCION;FECHA RESOLUCION;MAIL INTERCAMBIO;URL',
  '76.123.456-0;Cliente Ñandú SpA;80;15-03-2018;DTE@Cliente.cl;https://cliente.cl',
  '76222222-1;Empresa de Prueba SpA;0;2026-12-01;dte@ejemplo.cl;',
  '',
  '1-9;Persona Natural;12;03/11/2019;pn@correo.cl',
  'esto no es una línea del directorio',
].join('\n');

test('parsea las líneas válidas, salta la cabecera y las vacías sin contarlas, y cuenta las rotas', () => {
  const r = leerDirectorio(ARCHIVO);
  assert.equal(r.contribuyentes.length, 3);
  assert.equal(r.descartadas, 1);
  assert.deepEqual(r.contribuyentes[0], {
    rut: '76123456-0',
    razonSocial: 'Cliente Ñandú SpA',
    resolucionNumero: 80,
    resolucionFecha: new Date('2018-03-15T00:00:00Z'),
    correoIntercambio: 'dte@cliente.cl', // en minúsculas
  });
  assert.equal(r.contribuyentes[1].rut, '76222222-1');
  assert.deepEqual(r.contribuyentes[2].resolucionFecha, new Date('2019-11-03T00:00:00Z'));
});

test('una línea es mala si el RUT no cuadra, falta el correo, el correo es inválido o la fecha no existe', () => {
  const malas = [
    '76123456-1;Dígito malo;80;15-03-2018;a@b.cl',
    '76123456-0;Sin correo;80;15-03-2018;',
    '76123456-0;Correo malo;80;15-03-2018;no-es-correo',
    '76123456-0;Fecha mala;80;31-02-2018;a@b.cl',
    '76123456-0;Resolución mala;ochenta;15-03-2018;a@b.cl',
    '76123456-0;Pocas columnas;80',
  ];
  const r = leerDirectorio(malas.join('\n'));
  assert.equal(r.contribuyentes.length, 0);
  assert.equal(r.descartadas, malas.length);
});

test('parsearDirectorio devuelve la lista (y acepta CRLF)', () => {
  const lista = parsearDirectorio(ARCHIVO.replace(/\n/g, '\r\n'));
  assert.equal(lista.length, 3);
  assert.equal(lista[0].rut, '76123456-0');
});

test('correoIntercambioDe busca por ambiente y RUT (con o sin puntos) y da null si no está', async () => {
  await prisma.contribuyenteAutorizado.create({
    data: { ambiente: 'produccion', rut: '76123456-0', razonSocial: 'X', resolucionNumero: 1, resolucionFecha: new Date('2018-03-15'), correoIntercambio: 'dte@cliente.cl', actualizadoEl: new Date() },
  });
  assert.equal(await correoIntercambioDe(prisma, 'produccion', '76123456-0'), 'dte@cliente.cl');
  assert.equal(await correoIntercambioDe(prisma, 'produccion', '76.123.456-0'), 'dte@cliente.cl');
  assert.equal(await correoIntercambioDe(prisma, 'certificacion', '76123456-0'), null);
  assert.equal(await correoIntercambioDe(prisma, 'produccion', '11111111-1'), null);
  assert.equal(await correoIntercambioDe(prisma, 'produccion', 'basura'), null);
});

function agente() {
  const a = new MockAgent();
  a.disableNetConnect();
  return a;
}

test('descargarDirectorio baja el archivo con la cookie TOKEN y lo decodifica como ISO-8859-1', async () => {
  const a = agente();
  let cookie = '';
  a.get('https://maullin.sii.cl')
    .intercept({ path: RUTAS.directorio, method: 'GET', headers: (h) => ((cookie = String(h.cookie)), true) })
    .reply(200, Buffer.from('76123456-0;Cliente Ñandú SpA;80;15-03-2018;dte@cliente.cl', 'latin1'));
  const texto = await descargarDirectorio('certificacion', 'tok123', { dispatcher: a });
  assert.equal(cookie, 'TOKEN=tok123');
  assert.match(texto, /Cliente Ñandú SpA/);
});

test('descargarDirectorio: un HTTP de error o una página HTML es un ErrorSii reintentable', async () => {
  const a = agente();
  a.get('https://palena.sii.cl').intercept({ path: RUTAS.directorio, method: 'GET' }).reply(503, 'caído');
  await assert.rejects(descargarDirectorio('produccion', 't', { dispatcher: a }), (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === 'HTTP_503');
  const b = agente();
  b.get('https://palena.sii.cl').intercept({ path: RUTAS.directorio, method: 'GET' }).reply(200, '<html><body>Sesión expirada</body></html>');
  await assert.rejects(descargarDirectorio('produccion', 't', { dispatcher: b }), (e: unknown) => e instanceof ErrorSii && e.codigo === 'RESPUESTA');
});
