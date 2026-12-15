import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { MockAgent } from 'undici';
import type { Correo } from '../../src/correo/graph';
import { crearServicio, secretoDeWebhook } from '../../src/auth/servicios';
import { ErrorEnvioIlegible, leerEnvioDte, MAX_BYTES_ENVIO } from '../../src/recepcion/leer-envio';
import { crearNotificarRecibido, recibirEnvio, type DependenciasRecepcion } from '../../src/recepcion/recibir';
import { aIso88591 } from '../../src/sii/codificacion';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { crearEscenario, type EscenarioWorker } from '../ayudas/escenario';
import { dteAjeno, envioAjeno } from '../ayudas/envio-de-prueba';
import { tokenVencidoReclamos } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
let e: EscenarioWorker;
after(async () => {
  await prisma.$disconnect();
  await e?.deps.prisma.$disconnect();
});

const correo = { id: 'c1', internetMessageId: '<c1@x>', remitente: 'prov@pena.cl', asunto: '', recibidoEl: new Date('2026-12-06T10:00:00Z') };
const evento = { tipo: 'documento_recibido' as const, recibidoId: 'r1', ambiente: 'produccion' as const, emisorRut: '76555444-3', documentoTipo: 33, folio: 1, montoTotal: 119000, plazoVenceEl: null };

function depsRecepcion(): { deps: DependenciasRecepcion; acuses: Correo[] } {
  const acuses: Correo[] = [];
  return { deps: { ...e.deps, enviarCorreo: async (c) => void acuses.push(c), notificarRecibido: async () => {} }, acuses };
}

test('leerEnvioDte distingue por qué no leyó: no es EnvioDTE, no parsea, pasa el tope', () => {
  const causa = (b: Buffer) => {
    try {
      leerEnvioDte(b);
    } catch (err) {
      return err instanceof ErrorEnvioIlegible ? err.causa : 'otra';
    }
    return 'leyó';
  };
  assert.equal(causa(Buffer.from('<Otra/>')), 'no_es_envio');
  assert.equal(causa(Buffer.from('<EnvioDTE><roto')), 'no_parsea');
  assert.equal(causa(Buffer.alloc(MAX_BYTES_ENVIO + 1)), 'tamano');
  assert.equal(causa(Buffer.from('<EnvioDTE xmlns="http://www.sii.cl/SiiDte"><x/></EnvioDTE>')), 'estructura');
});

test('un envío que pasa el tope no se lee ni se responde', async () => {
  e = await crearEscenario();
  const { deps, acuses } = depsRecepcion();
  const r = await recibirEnvio(deps, e.empresa, Buffer.concat([Buffer.from('<EnvioDTE><RutEmisor>76555444-3</RutEmisor>'), Buffer.alloc(MAX_BYTES_ENVIO)]), correo);
  assert.equal(r.resultado, 'ilegible');
  assert.equal(r.codigoEnvio, null);
  assert.equal(acuses.length, 0);
});

test('un EnvioDTE sin Documento (estructura rota pero parseable) también se contesta 91', async () => {
  e = await crearEscenario();
  const { deps, acuses } = depsRecepcion();
  const roto = Buffer.from('<EnvioDTE xmlns="http://www.sii.cl/SiiDte"><SetDTE ID="S"><Caratula><RutEmisor>76555444-3</RutEmisor></Caratula><DTE/></SetDTE></EnvioDTE>');
  const r = await recibirEnvio(deps, e.empresa, roto, correo);
  assert.deepEqual([r.resultado, r.codigoEnvio], ['ilegible', 91]);
  assert.deepEqual(acuses[0].para, ['prov@pena.cl']);
});

test('los números de respuesta no se repiten entre acuses', async () => {
  e = await crearEscenario();
  const { deps, acuses } = depsRecepcion();
  const a = aIso88591(envioAjeno([dteAjeno(1)]));
  await recibirEnvio(deps, e.empresa, a, correo);
  await recibirEnvio(deps, e.empresa, a, { ...correo, id: 'c2' });
  const ids = acuses.map((c) => /<IdRespuesta>(\d+)</.exec(c.adjuntos![0].contenido.toString('latin1'))![1]);
  assert.equal(new Set(ids).size, 2);
});

test('el aviso va a todo servicio con webhook y la empresa en su lista, firmado con su secreto; uno caído no frena al otro', async () => {
  e = await crearEscenario(); // ya trae el servicio «erp» (http://erp/sii) para 76222222-1
  await crearServicio(prisma, { nombre: 'reportes', empresas: ['76222222-1'], webhookUrl: 'http://reportes/sii' }, e.deps.llaveMaestra);
  await crearServicio(prisma, { nombre: 'ajeno', empresas: ['76111111-1'], webhookUrl: 'http://ajeno/sii' }, e.deps.llaveMaestra);
  await crearServicio(prisma, { nombre: 'sin-webhook', empresas: ['76222222-1'] }, e.deps.llaveMaestra);
  const web = new MockAgent();
  web.disableNetConnect();
  let cuerpo = '';
  let firma = '';
  web.get('http://erp').intercept({ path: '/sii', method: 'POST', body: (b) => ((cuerpo = String(b)), true), headers: (h) => ((firma = String(h['x-sii-firma'])), true) }).reply(200, 'ok');
  web.get('http://reportes').intercept({ path: '/sii', method: 'POST' }).reply(500, 'x').times(3);
  await crearNotificarRecibido(e.deps, { dispatcher: web, dormir: async () => {} })('76222222-1', evento);
  assert.deepEqual(JSON.parse(cuerpo), evento);
  const secreto = secretoDeWebhook(await prisma.servicio.findUniqueOrThrow({ where: { nombre: 'erp' } }), e.deps.llaveMaestra)!;
  assert.equal(firma, `sha256=${createHmac('sha256', secreto).update(cuerpo).digest('hex')}`);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].detalle, /reportes/);
  web.assertNoPendingInterceptors();
});

test('al recibir se pregunta cuándo lo recibió el SII: queda la fecha, el plazo (+8 días) y el webhook ya lo lleva', async () => {
  e = await crearEscenario();
  const avisos: (typeof evento)[] = [];
  const { deps } = depsRecepcion();
  deps.notificarRecibido = async (_rut, ev) => void avisos.push(ev as typeof evento);
  const recepcion = new Date('2026-12-05T14:00:00Z');
  e.sii.fechaRecepcion = recepcion;
  await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno([dteAjeno(1), dteAjeno(2)])), correo);
  const filas = await prisma.recibido.findMany({ orderBy: { folio: 'asc' } });
  assert.equal(filas.length, 2);
  for (const f of filas) {
    assert.equal(f.fechaRecepcionSii?.toISOString(), recepcion.toISOString());
    assert.equal(f.plazoVenceEl?.toISOString(), '2026-12-13T14:00:00.000Z');
  }
  assert.deepEqual(avisos.map((a) => a.plazoVenceEl), ['2026-12-13T14:00:00.000Z', '2026-12-13T14:00:00.000Z']);
});

test('si el SII aún no tiene la fecha, o está caído, el documento se recibe igual con el plazo en null y el acuse sale', async () => {
  for (const respuesta of [null, new Error('SII caído')]) {
    await limpiarBd(prisma);
    e = await crearEscenario();
    const { deps, acuses } = depsRecepcion();
    e.sii.fechaRecepcion = respuesta;
    const r = await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno([dteAjeno(1), dteAjeno(2)])), correo);
    assert.equal(r.recibidos.length, 2);
    assert.equal(acuses.length, 1);
    const filas = await prisma.recibido.findMany();
    assert.deepEqual(filas.map((f) => [f.fechaRecepcionSii, f.plazoVenceEl]), [[null, null], [null, null]]);
  }
});

test('por envío se consulta la fecha de recepción de a lo más 20 DTE; el resto lo completa vigilar-plazos', async () => {
  e = await crearEscenario();
  const { deps } = depsRecepcion();
  e.sii.fechaRecepcion = new Date('2026-12-05T14:00:00Z');
  await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno(Array.from({ length: 22 }, (_, i) => dteAjeno(i + 1)))), correo);
  const filas = await prisma.recibido.findMany();
  assert.equal(filas.length, 22);
  assert.equal(filas.filter((f) => f.plazoVenceEl !== null).length, 20);
  assert.equal(e.sii.ambientes.length, 21); // un token y 20 consultas
});

test('el ambiente del recibido sale de la resolución del envío (NroResol), no del de la empresa: ≠0 es producción, 0 certificación', async () => {
  for (const [numeroResolucion, esperado] of [[80, 'produccion'], [0, 'certificacion']] as const) {
    await limpiarBd(prisma);
    e = await crearEscenario(); // la empresa sigue en certificación
    assert.equal(e.empresa.ambiente, 'certificacion');
    const { deps } = depsRecepcion();
    e.sii.fechaRecepcion = new Date('2026-12-05T14:00:00Z');
    const r = await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno([dteAjeno(1)], { numeroResolucion })), correo);
    assert.equal(r.recibidos.length, 1);
    assert.equal((await prisma.recibido.findFirstOrThrow()).ambiente, esperado);
    // El token y la consulta de la fecha de recepción van al host del ambiente del documento (palena para producción).
    assert.deepEqual(e.sii.ambientes, [esperado, esperado], `NroResol ${numeroResolucion}`);
  }
});

test('el webhook documento_recibido lleva el monto exacto (2^53+1) y la firma cubre exactamente los bytes enviados', async () => {
  e = await crearEscenario();
  const web = new MockAgent();
  web.disableNetConnect();
  let cuerpo = '';
  let firma = '';
  web.get('http://erp').intercept({ path: '/sii', method: 'POST', body: (b) => ((cuerpo = String(b)), true), headers: (h) => ((firma = String(h['x-sii-firma'])), true) }).reply(200, 'ok');
  await crearNotificarRecibido(e.deps, { dispatcher: web, dormir: async () => {} })('76222222-1', { ...evento, montoTotal: 9007199254740993n });
  assert.match(cuerpo, /"montoTotal":9007199254740993,/);
  const secreto = secretoDeWebhook(await prisma.servicio.findUniqueOrThrow({ where: { nombre: 'erp' } }), e.deps.llaveMaestra)!;
  assert.equal(firma, `sha256=${createHmac('sha256', secreto).update(cuerpo).digest('hex')}`);
});

test('el acuse a un proveedor real va al correo del directorio de PRODUCCIÓN (el del ambiente del DTE), no al de la empresa', async () => {
  for (const [numeroResolucion, esperado] of [[80, 'real@pena.cl'], [0, 'prueba@pena.cl']] as const) {
    await limpiarBd(prisma);
    e = await crearEscenario(); // empresa en certificación
    const base = { rut: '76555444-3', razonSocial: 'Proveedor', resolucionNumero: 80, resolucionFecha: new Date('2018-01-01'), actualizadoEl: new Date('2026-12-06') };
    await prisma.contribuyenteAutorizado.createMany({ data: [{ ...base, ambiente: 'produccion', correoIntercambio: 'real@pena.cl' }, { ...base, ambiente: 'certificacion', correoIntercambio: 'prueba@pena.cl' }] });
    const { deps, acuses } = depsRecepcion();
    await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno([dteAjeno(1)], { numeroResolucion })), correo);
    assert.deepEqual(acuses[0].para, [esperado], `NroResol ${numeroResolucion}`);
  }
});

test('NroResol ilegible: el lector da null y, como el esquema lo exige, no se guarda ningún recibido', async () => {
  e = await crearEscenario();
  const xml = aIso88591(envioAjeno([dteAjeno(1)])).toString('latin1').replace('<NroResol>80</NroResol>', '<NroResol>abc</NroResol>');
  assert.equal(leerEnvioDte(Buffer.from(xml, 'latin1')).numeroResolucion, null);
  assert.equal(leerEnvioDte(aIso88591(envioAjeno([dteAjeno(1)]))).numeroResolucion, 80);
  const { deps } = depsRecepcion();
  const r = await recibirEnvio(deps, e.empresa, Buffer.from(xml, 'latin1'), correo);
  assert.equal(r.recibidos.length, 0);
  assert.equal(await prisma.recibido.count(), 0);
});

test('el mismo emisor, tipo y folio en certificación y en producción son dos recibidos distintos (ni repetido ni choque)', async () => {
  e = await crearEscenario();
  const { deps, acuses } = depsRecepcion();
  const prueba = await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno([dteAjeno(7)], { numeroResolucion: 0 })), { ...correo, id: 'c-prueba' });
  const real = await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno([dteAjeno(7)], { numeroResolucion: 80 })), { ...correo, id: 'c-real' });
  assert.equal(prueba.recibidos.length, 1);
  assert.equal(real.recibidos.length, 1, 'el folio real no es «repetido» de la prueba');
  const filas = await prisma.recibido.findMany({ orderBy: { ambiente: 'asc' } });
  assert.deepEqual(filas.map((f) => f.ambiente), ['certificacion', 'produccion']);
  // Cada uno guarda su XML bajo una clave con su ambiente: el real no pisa al de prueba.
  assert.equal(new Set(filas.map((f) => f.xmlClave)).size, 2);
  assert.ok(filas.every((f) => f.xmlClave.includes(`/${f.ambiente}/`)));
  assert.equal((await e.deps.almacen.leer(filas[0].xmlClave))!.length > 0, true);
  // Y el acuse del real dice «aceptado» (código 0), no repetido (4).
  assert.deepEqual([...acuses[1].adjuntos![0].contenido.toString('latin1').matchAll(/<EstadoRecepDTE>(\d)</g)].map((m) => m[1]), ['0']);
  // Reenviar el real por otro correo sí es repetido (misma clave en el mismo ambiente).
  const otra = await recibirEnvio(deps, e.empresa, aIso88591(envioAjeno([dteAjeno(7)], { numeroResolucion: 80 })), { ...correo, id: 'c-real-2' });
  assert.equal(otra.recibidos.length, 0);
  assert.equal(await prisma.recibido.count(), 2);
});

test('token vencido al preguntar la fecha de recepción: se renueva, se reintenta y el plazo queda completo', async () => {
  e = await crearEscenario();
  e.sii.guionFecha.push(tokenVencidoReclamos(), new Date('2026-12-05T10:00:00Z'));
  const { deps } = depsRecepcion();
  await recibirEnvio({ ...deps, clienteSii: e.sii }, e.empresa, aIso88591(envioAjeno([dteAjeno(1)])), correo);
  assert.equal(e.sii.tokensInvalidados, 1);
  assert.ok((await prisma.recibido.findFirstOrThrow()).plazoVenceEl);
});
