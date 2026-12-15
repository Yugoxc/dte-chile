import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent } from 'undici';
import { crearBuzon, ErrorGraph } from '../../src/correo/buzon';
import { ErrorEnvioGraph } from '../../src/correo/graph';
import type { Correo } from '../../src/correo/graph';
import type { EventoDocumentoRecibido } from '../../src/notificaciones/webhooks';
import { crearNotificarRecibido } from '../../src/recepcion/recibir';
import { aIso88591 } from '../../src/sii/codificacion';
import { validarContraXsd } from '../../src/sii/validar-xsd';
import { verificarFirmaXml } from '../../src/sii/verificar-firma';
import { leerBuzon } from '../../src/trabajos/leer-buzon';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { crearEscenario, type EscenarioWorker } from '../ayudas/escenario';
import { caratulaPara, dteAjeno, dtesAjenos, envioAjeno, RUT_PROVEEDOR } from '../ayudas/envio-de-prueba';
import { CFG_GRAPH, graphFalso, type AdjuntoFalso, type MensajeFalso } from '../ayudas/graph-falso';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
let e: EscenarioWorker;
after(async () => {
  await prisma.$disconnect();
  await e?.deps.prisma.$disconnect();
});

const xml = (texto: string) => aIso88591(texto);
const adjXml = (id: string, bytes: Buffer, nombre = 'envio.xml'): AdjuntoFalso => ({ id, nombre, bytes });
const correoDe = (id: string, adjuntos: AdjuntoFalso[], over: Partial<MensajeFalso> = {}): MensajeFalso => ({ id, recibido: '2026-12-06T10:00:00Z', adjuntos, ...over });
const campo = (texto: string, nombre: string): string[] => [...texto.matchAll(new RegExp(`<${nombre}>([^<]*)</${nombre}>`, 'g'))].map((m) => m[1]);
const textoAcuse = (c: Correo) => c.adjuntos![0].contenido.toString('latin1');

/** Escenario con el buzón simulado, acuses y avisos capturados, y el proveedor en el directorio. */
async function preparar(mensajes: MensajeFalso[], opts: { directorio?: boolean } = {}) {
  e = await crearEscenario();
  const g = graphFalso(mensajes);
  const acuses: Correo[] = [];
  const avisos: EventoDocumentoRecibido[] = [];
  e.deps.buzon = crearBuzon(CFG_GRAPH, { dispatcher: g.agente });
  e.deps.enviarCorreo = async (c) => void acuses.push(c);
  e.deps.notificarRecibido = async (_rut, ev) => void avisos.push(ev);
  if (opts.directorio !== false) {
    await prisma.contribuyenteAutorizado.create({
      // El envío de prueba trae NroResol 80: es de producción y el acuse busca en el directorio de su ambiente.
      data: { ambiente: 'produccion', rut: RUT_PROVEEDOR, razonSocial: 'Servicios Peñalolén Ltda', resolucionNumero: 80, resolucionFecha: new Date('2020-01-01'), correoIntercambio: 'intercambio@pena.cl', actualizadoEl: new Date() },
    });
  }
  return { g, acuses, avisos };
}

test('EnvioDTE válido: Recibido, XML en el almacén, acuse 0 al correo del directorio, aviso y correo procesado', async () => {
  const original = xml(envioAjeno([dteAjeno(1)]));
  const { g, acuses, avisos } = await preparar([correoDe('m1', [adjXml('a1', original, 'Envío-Peñalolén.xml')])]);
  const r = await leerBuzon(e.deps);
  assert.deepEqual(r, { revisados: 1, procesados: 1, errores: 0 });

  const rec = await prisma.recibido.findMany();
  assert.equal(rec.length, 1);
  assert.equal(rec[0].emisorRut, RUT_PROVEEDOR);
  assert.equal(rec[0].tipo, 33);
  assert.equal(rec[0].folio, 1);
  assert.equal(rec[0].montoTotal, 119000n);
  assert.equal(rec[0].estado, 'recibido');
  assert.equal(rec[0].codigoRecepcion, 0);
  assert.equal(rec[0].correoId, 'm1');
  assert.equal(rec[0].firmaOk && rec[0].tedOk, true);
  assert.equal(rec[0].plazoVenceEl, null);
  assert.equal(rec[0].ambiente, 'produccion'); // el envío trae NroResol 80: es de un proveedor real aunque la empresa siga en certificación
  assert.equal(rec[0].xmlClave, `recibidos/76222222-1/produccion/${RUT_PROVEEDOR}/33/1.xml`);
  assert.deepEqual(await e.deps.almacen.leer(rec[0].xmlClave), original);

  assert.equal(acuses.length, 1);
  assert.deepEqual(acuses[0].para, ['intercambio@pena.cl']);
  const t = textoAcuse(acuses[0]);
  assert.deepEqual(validarContraXsd(t, 'RespuestaEnvioDTE'), { ok: true, errores: [] });
  assert.equal(verificarFirmaXml(t, 'Resultado'), true);
  assert.deepEqual(campo(t, 'EstadoRecepEnv'), ['0']);
  assert.deepEqual(campo(t, 'EstadoRecepDTE'), ['0']);
  assert.deepEqual(campo(t, 'RutRecibe'), [RUT_PROVEEDOR]);
  assert.deepEqual(campo(t, 'RutResponde'), ['76222222-1']);
  assert.equal(campo(t, 'IdRespuesta')[0], campo(t, 'CodEnvio')[0]);

  assert.deepEqual(avisos, [{ tipo: 'documento_recibido', recibidoId: rec[0].id, ambiente: 'produccion', emisorRut: RUT_PROVEEDOR, documentoTipo: 33, folio: 1, montoTotal: 119000n, plazoVenceEl: null }]);
  const c = await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'm1' } });
  assert.equal(c.resultado, 'procesado');
  assert.equal(c.remitente, 'proveedor@pena.cl');
  assert.equal(c.internetMessageId, '<m1@x>');
  assert.deepEqual(g.estado.prohibidas, []);
  assert.deepEqual(e.deps.alertas, []);
});

test('correr el trabajo dos veces no duplica nada', async () => {
  const { g, acuses, avisos } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))])]);
  await leerBuzon(e.deps);
  const segunda = await leerBuzon(e.deps);
  assert.equal(segunda.revisados, 0);
  assert.equal(await prisma.recibido.count(), 1);
  assert.equal(await prisma.correoProcesado.count(), 1);
  assert.equal(acuses.length, 1);
  assert.equal(avisos.length, 1);
  assert.equal(g.estado.descargas.length, 1);
});

test('el mismo XML en dos correos: un Recibido y el segundo acuse lo marca repetido (4) sin pisar el original', async () => {
  const original = xml(envioAjeno([dteAjeno(1)]));
  const { acuses, avisos } = await preparar([correoDe('m1', [adjXml('a1', original)]), correoDe('m2', [adjXml('a2', Buffer.concat([original, Buffer.from('\n')]))], { recibido: '2026-12-06T11:00:00Z' })]);
  await leerBuzon(e.deps);
  assert.equal(await prisma.recibido.count(), 1);
  assert.equal((await prisma.recibido.findFirstOrThrow()).correoId, 'm1');
  assert.deepEqual(await e.deps.almacen.leer(`recibidos/76222222-1/produccion/${RUT_PROVEEDOR}/33/1.xml`), original);
  assert.equal(avisos.length, 1);
  assert.equal(acuses.length, 2);
  const t2 = textoAcuse(acuses[1]);
  assert.deepEqual(campo(t2, 'EstadoRecepEnv'), ['0']);
  assert.deepEqual(campo(t2, 'EstadoRecepDTE'), ['4']);
  assert.notEqual(campo(textoAcuse(acuses[0]), 'IdRespuesta')[0], campo(t2, 'IdRespuesta')[0]);
  // El mismo documento reenviado es un repetido normal: ni alerta de conflicto ni clave de conflicto.
  assert.deepEqual(e.deps.alertas, []);
  assert.deepEqual((await prisma.recibido.findFirstOrThrow()).alertas, {});
  assert.deepEqual([...e.deps.almacen.objetos.keys()], [`recibidos/76222222-1/produccion/${RUT_PROVEEDOR}/33/1.xml`]);
  assert.doesNotMatch((await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'm2' } })).detalle!, /CONFLICTO/);
});

test('solo un PDF: sin_envio y sin acuse; XML que no es EnvioDTE: sin_envio y sin acuse', async () => {
  const { acuses } = await preparar([
    correoDe('pdf', [{ id: 'a1', nombre: 'factura.pdf', tipo: 'application/pdf', bytes: Buffer.from('%PDF-1.4') }]),
    correoDe('otro', [adjXml('a2', Buffer.from('<?xml version="1.0"?><Factura><Total>5</Total></Factura>'))], { recibido: '2026-12-06T10:30:00Z' }),
  ]);
  await leerBuzon(e.deps);
  assert.deepEqual((await prisma.correoProcesado.findMany({ orderBy: { recibidoEl: 'asc' } })).map((c) => [c.mensajeId, c.resultado]), [['pdf', 'sin_envio'], ['otro', 'sin_envio']]);
  assert.equal(acuses.length, 0);
  assert.equal(await prisma.recibido.count(), 0);
});

test('XML cortado que dice EnvioDTE: ilegible y acuse 91 al REMITENTE (válido contra el XSD); sin «EnvioDTE», sin acuse', async () => {
  const cortado = xml(envioAjeno([dteAjeno(1)])).subarray(0, 900);
  const { acuses } = await preparar([
    correoDe('roto', [adjXml('a1', cortado)]),
    correoDe('basura', [adjXml('a2', Buffer.from('<Factura><RutEmisor>76555444-3</RutEmisor><roto'))], { recibido: '2026-12-06T10:30:00Z' }),
    correoDe('sinrut', [adjXml('a3', Buffer.from('<EnvioDTE><roto'))], { recibido: '2026-12-06T10:40:00Z' }),
  ]);
  await leerBuzon(e.deps);
  assert.deepEqual((await prisma.correoProcesado.findMany({ orderBy: { recibidoEl: 'asc' } })).map((c) => [c.mensajeId, c.resultado]), [['roto', 'ilegible'], ['basura', 'ilegible'], ['sinrut', 'ilegible']]);
  assert.equal(acuses.length, 1);
  assert.deepEqual(acuses[0].para, ['proveedor@pena.cl']);
  const t = textoAcuse(acuses[0]);
  assert.deepEqual(validarContraXsd(t, 'RespuestaEnvioDTE'), { ok: true, errores: [] });
  assert.equal(verificarFirmaXml(t, 'Resultado'), true);
  assert.deepEqual(campo(t, 'EstadoRecepEnv'), ['91']);
  assert.deepEqual(campo(t, 'RutRecibe'), [RUT_PROVEEDOR]);
  assert.match((await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'sinrut' } })).detalle!, /RutEmisor/);
  assert.equal(await prisma.recibido.count(), 0);
});

test('EnvioDTE dirigido a otro RUT: acuse 3 y ningún Recibido', async () => {
  const { acuses, avisos } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)], caratulaPara({ rutReceptor: '76111111-1' }))))])]);
  await leerBuzon(e.deps);
  assert.equal(await prisma.recibido.count(), 0);
  assert.equal(avisos.length, 0);
  assert.deepEqual(campo(textoAcuse(acuses[0]), 'EstadoRecepEnv'), ['3']);
  assert.equal((await prisma.correoProcesado.findFirstOrThrow()).resultado, 'procesado');
});

test('sin el emisor en el directorio el acuse va al remitente; el nombre del archivo raro no lo rompe', async () => {
  const nombre = '📄'.repeat(60) + 'Ñandú<&>.xml';
  const { acuses } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])), nombre)])], { directorio: false });
  await leerBuzon(e.deps);
  assert.deepEqual(acuses[0].para, ['proveedor@pena.cl']);
  const t = textoAcuse(acuses[0]);
  assert.deepEqual(validarContraXsd(t, 'RespuestaEnvioDTE'), { ok: true, errores: [] });
  assert.ok(campo(t, 'NmbEnvio')[0].length <= 80);
  assert.equal((await prisma.correoProcesado.findFirstOrThrow()).resultado, 'procesado');
});

test('un envío con varios DTE guarda el original una vez y todos apuntan a él', async () => {
  const { acuses, avisos } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno(dtesAjenos(3))))])]);
  await leerBuzon(e.deps);
  const filas = await prisma.recibido.findMany({ orderBy: { folio: 'asc' } });
  assert.deepEqual(filas.map((f) => f.folio), [1, 2, 3]);
  assert.equal(new Set(filas.map((f) => f.xmlClave)).size, 1);
  assert.equal(filas[0].xmlClave, `recibidos/76222222-1/produccion/${RUT_PROVEEDOR}/33/1.xml`);
  assert.equal(e.deps.almacen.objetos.size, 1);
  assert.equal(avisos.length, 3);
  assert.deepEqual(campo(textoAcuse(acuses[0]), 'EstadoRecepDTE'), ['0', '0', '0']);
});

test('el buzón nunca recibe PATCH, DELETE ni POST, aunque haya de todo', async () => {
  const { g } = await preparar([
    correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))]),
    correoDe('m2', [adjXml('a2', Buffer.from('<EnvioDTE><roto <RutEmisor>76555444-3</RutEmisor>'))], { recibido: '2026-12-06T10:30:00Z' }),
    correoDe('m3', [{ id: 'a3', nombre: 'x.pdf', tipo: 'application/pdf', bytes: Buffer.from('x') }], { recibido: '2026-12-06T10:40:00Z' }),
  ]);
  await leerBuzon(e.deps);
  assert.equal(await prisma.correoProcesado.count(), 3);
  assert.deepEqual(g.estado.prohibidas, []);
  assert.ok(g.estado.peticiones.every((p) => p.metodo === 'GET'));
});

test('lo que enviamos nosotros (en Enviados del mismo buzón) no se procesa ni se responde', async () => {
  const { acuses, g } = await preparar([correoDe('propio', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))], { de: 'dte@ejemplo.cl' }), correoDe('borrador', [adjXml('a2', Buffer.from('<x/>'))], { de: null, recibido: '2026-12-06T10:30:00Z' })]);
  await leerBuzon(e.deps);
  assert.equal(acuses.length, 0);
  assert.equal(await prisma.recibido.count(), 0);
  assert.equal(g.estado.descargas.length, 1); // solo el del borrador (sin remitente)
  assert.equal((await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'propio' } })).resultado, 'sin_envio');
});

test('un EnvioDTE cuyo emisor somos nosotros (copia de un envío propio) no se responde', async () => {
  const { acuses } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)], caratulaPara({ rutEmisor: '76222222-1' }))))])]);
  await leerBuzon(e.deps);
  assert.equal(acuses.length, 0);
  assert.equal((await prisma.correoProcesado.findFirstOrThrow()).resultado, 'sin_envio');
});

test('un adjunto que declara pasar el tope no se baja: ilegible sin acuse', async () => {
  const { acuses, g } = await preparar([correoDe('m1', [{ id: 'a1', nombre: 'enorme.xml', bytes: Buffer.from('<EnvioDTE/>'), tamano: 6 * 1024 * 1024 }])]);
  await leerBuzon(e.deps);
  assert.deepEqual(g.estado.descargas, []);
  assert.equal(acuses.length, 0);
  const c = await prisma.correoProcesado.findFirstOrThrow();
  assert.equal(c.resultado, 'ilegible');
  assert.match(c.detalle!, /pesa/);
});

test('Graph 500: termina sin lanzar, no anota nada y la siguiente vuelta lo procesa', async () => {
  const { g } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))])]);
  g.estado.errorListado = 500;
  const r = await leerBuzon(e.deps);
  assert.match(r.fallaGraph!, /500/);
  assert.equal(await prisma.correoProcesado.count(), 0);
  assert.deepEqual(e.deps.alertas, []); // una caída pasajera no manda correo cada 5 minutos
  g.estado.errorListado = undefined;
  assert.equal((await leerBuzon(e.deps)).procesados, 1);
  assert.equal(await prisma.recibido.count(), 1);
});

test('Graph 403 (permiso o política de acceso): no lanza y alerta una vez', async () => {
  const { g } = await preparar([]);
  g.estado.errorListado = 403;
  await leerBuzon(e.deps);
  await leerBuzon(e.deps);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /No se pudo leer el buzón/);
});

test('si falla el envío del acuse: correo en error con alerta, el Recibido queda y reprocesarlo no lo duplica ni lo marca repetido', async () => {
  const { acuses, avisos } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))]), correoDe('m2', [{ id: 'a2', nombre: 'x.pdf', tipo: 'application/pdf', bytes: Buffer.from('x') }], { recibido: '2026-12-06T11:00:00Z' })]);
  let falla = true;
  e.deps.enviarCorreo = async (c) => {
    if (falla) throw new Error('Graph: sendMail respondió HTTP 503');
    acuses.push(c);
  };
  const r = await leerBuzon(e.deps);
  assert.equal(r.errores, 1);
  // El correo malo no detiene al siguiente.
  assert.deepEqual((await prisma.correoProcesado.findMany({ orderBy: { recibidoEl: 'asc' } })).map((c) => [c.mensajeId, c.resultado]), [['m1', 'error'], ['m2', 'sin_envio']]);
  assert.match((await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'm1' } })).detalle!, /503/);
  assert.equal(e.deps.alertas.length, 1);
  assert.equal(await prisma.recibido.count(), 1);
  assert.equal(avisos.length, 1);

  // Reproceso manual: se borra la fila y el acuse sale con el DTE en 0 (no en 4), sin segundo aviso.
  falla = false;
  await prisma.correoProcesado.delete({ where: { mensajeId: 'm1' } });
  await leerBuzon(e.deps);
  assert.equal(await prisma.recibido.count(), 1);
  assert.equal(avisos.length, 1);
  assert.equal(acuses.length, 1);
  assert.deepEqual(campo(textoAcuse(acuses[0]), 'EstadoRecepDTE'), ['0']);
  assert.equal((await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'm1' } })).resultado, 'procesado');
});

test('un webhook caído alerta pero no impide el acuse ni el registro', async () => {
  const { acuses } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))])]);
  e.deps.notificarRecibido = async () => {
    throw new Error('sin respuesta');
  };
  await leerBuzon(e.deps);
  assert.equal(acuses.length, 1);
  assert.equal(await prisma.recibido.count(), 1);
  assert.match(e.deps.alertas[0].asunto, /Aviso de documento recibido/);
  assert.equal((await prisma.correoProcesado.findFirstOrThrow()).resultado, 'procesado');
});

test('sin GRAPH_* no hace nada y no lanza', async () => {
  e = await crearEscenario();
  assert.deepEqual(await leerBuzon(e.deps), { revisados: 0, procesados: 0, errores: 0 });
});

test('la ventana parte 2 días antes del último correo revisado (el primero pide 30 días atrás)', async () => {
  const { g } = await preparar([correoDe('m1', [{ id: 'a1', nombre: 'x.pdf', tipo: 'application/pdf', bytes: Buffer.from('x') }])]);
  await leerBuzon(e.deps);
  await leerBuzon(e.deps);
  const filtros = g.estado.peticiones.filter((p) => !/attachments/.test(p.path)).map((p) => /ge (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(decodeURIComponent(p.path))![1]);
  assert.deepEqual(filtros, ['2026-11-06T12:00:00.000Z', '2026-12-04T10:00:00.000Z']);
});

test('el aviso real va firmado a cada servicio con webhook de la empresa (y solo a esos)', async () => {
  const { acuses } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))])]);
  void acuses;
  const web = new MockAgent();
  web.disableNetConnect();
  let cuerpo = '';
  let firma = '';
  web.get('http://erp').intercept({ path: '/sii', method: 'POST', body: (b) => ((cuerpo = String(b)), true), headers: (h) => ((firma = String(h['x-sii-firma'])), true) }).reply(200, 'ok');
  e.deps.notificarRecibido = crearNotificarRecibido(e.deps, { dispatcher: web });
  await leerBuzon(e.deps);
  const ev = JSON.parse(cuerpo);
  assert.equal(ev.tipo, 'documento_recibido');
  assert.equal(ev.montoTotal, 119000);
  assert.match(firma, /^sha256=[0-9a-f]{64}$/);
  web.assertNoPendingInterceptors();
  assert.deepEqual(e.deps.alertas, []);
});

test('correo envenenado (Graph responde sin contentBytes): queda en error con alerta y los siguientes SÍ se leen en la misma vuelta', async () => {
  const { acuses } = await preparar([
    correoDe('veneno', [{ ...adjXml('a1', Buffer.from('<x/>')), sinContenido: true }]),
    correoDe('bueno', [adjXml('a2', xml(envioAjeno([dteAjeno(1)])))], { recibido: '2026-12-06T11:00:00Z' }),
  ]);
  const r = await leerBuzon(e.deps);
  assert.equal(r.fallaGraph, undefined);
  assert.deepEqual(r, { revisados: 2, procesados: 1, errores: 1 });
  assert.deepEqual((await prisma.correoProcesado.findMany({ orderBy: { recibidoEl: 'asc' } })).map((c) => [c.mensajeId, c.resultado]), [['veneno', 'error'], ['bueno', 'procesado']]);
  assert.match((await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'veneno' } })).detalle!, /contentBytes/);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(e.deps.alertas[0].asunto, /no procesado/);
  assert.equal(acuses.length, 1);
  // La vuelta siguiente no vuelve a trabarse ni a alertar por el mismo correo.
  await leerBuzon(e.deps);
  assert.equal(e.deps.alertas.length, 1);
});

test('un 403 sobre un solo correo también es de ese correo (error con alerta), no un corte de la vuelta', async () => {
  const { g } = await preparar([
    correoDe('prohibido', [adjXml('a1', Buffer.from('<x/>'))]),
    correoDe('bueno', [adjXml('a2', xml(envioAjeno([dteAjeno(1)])))], { recibido: '2026-12-06T11:00:00Z' }),
  ]);
  g.estado.prohibidoAdjuntosDe = 'prohibido';
  const r = await leerBuzon(e.deps);
  assert.deepEqual(r, { revisados: 2, procesados: 1, errores: 1 });
});

test('vueltas fallidas seguidas: una sola alerta pasada la hora, y se reinicia al leer bien', async () => {
  const { g } = await preparar([]);
  let ahora = new Date('2026-12-06T12:00:00Z').getTime();
  e.deps.reloj = () => new Date(ahora);
  g.estado.errorListado = 500;
  const vuelta = async (minutos: number) => {
    ahora += minutos * 60_000;
    await leerBuzon(e.deps);
  };
  await vuelta(0);
  await vuelta(30);
  assert.deepEqual(e.deps.alertas, []);
  await vuelta(31);
  assert.equal(e.deps.alertas.length, 1);
  assert.match(JSON.stringify(e.deps.alertas), /sin poder leerse/);
  await vuelta(5); // ya avisó: no repite en las próximas horas
  assert.equal(e.deps.alertas.length, 1);
  g.estado.errorListado = undefined;
  await vuelta(5); // lee bien: el reloj de fallas vuelve a cero
  g.estado.errorListado = 500;
  await vuelta(30);
  await vuelta(30);
  assert.equal(e.deps.alertas.length, 1);
});

test('folio en conflicto: mismo emisor, tipo y folio con otro monto en otro correo; alerta una vez, XML aparte y la fila existente intacta', async () => {
  const primero = xml(envioAjeno([dteAjeno(1, 33, 100000)]));
  const falso = xml(envioAjeno([dteAjeno(1, 33, 50000)]));
  const falso2 = xml(envioAjeno([dteAjeno(1, 33, 70000)]));
  const { acuses, avisos } = await preparar([
    correoDe('m1', [adjXml('a1', primero)]),
    correoDe('m2', [adjXml('a2', falso)], { recibido: '2026-12-06T11:00:00Z' }),
    correoDe('m3', [adjXml('a3', falso2)], { recibido: '2026-12-06T12:00:00Z' }),
  ]);
  await leerBuzon(e.deps);
  const filas = await prisma.recibido.findMany();
  assert.equal(filas.length, 1);
  assert.equal(filas[0].correoId, 'm1');
  assert.equal(filas[0].montoTotal, 119000n);
  assert.deepEqual(await e.deps.almacen.leer(filas[0].xmlClave), primero);
  assert.equal(avisos.length, 1);

  // Una sola alerta aunque hayan llegado dos conflictos del mismo documento.
  assert.deepEqual(e.deps.alertas.map((a) => a.asunto), ['Folio recibido en conflicto']);
  assert.match(e.deps.alertas[0].detalle, /total 59500 y fecha 2026-12-06, contra total 119000/);

  const conflictos = (filas[0].alertas as { conflicto: { correoId: string; xmlClave: string }[] }).conflicto;
  assert.deepEqual(conflictos.map((c) => c.correoId), ['m2', 'm3']);
  const claves = [...e.deps.almacen.objetos.keys()].filter((k) => k.includes('.conflicto-'));
  assert.deepEqual(claves.sort(), conflictos.map((c) => c.xmlClave).sort());
  assert.ok(conflictos.every((c) => c.xmlClave.startsWith(`recibidos/76222222-1/produccion/${RUT_PROVEEDOR}/33/1.conflicto-`)));
  assert.deepEqual(await e.deps.almacen.leer(conflictos[0].xmlClave), falso);
  assert.deepEqual(await e.deps.almacen.leer(conflictos[1].xmlClave), falso2);
  assert.match((await prisma.correoProcesado.findUniqueOrThrow({ where: { mensajeId: 'm2' } })).detalle!, /FOLIO EN CONFLICTO: .*folio 1/);

  // El acuse del conflictivo sigue siendo un código 4 normal.
  assert.deepEqual(campo(textoAcuse(acuses[1]), 'EstadoRecepDTE'), ['4']);

  // Reprocesar uno de los conflictivos no repite la anotación ni la alerta.
  await prisma.correoProcesado.delete({ where: { mensajeId: 'm2' } });
  await leerBuzon(e.deps);
  assert.equal(e.deps.alertas.length, 1);
  assert.equal(((await prisma.recibido.findFirstOrThrow()).alertas as { conflicto: unknown[] }).conflicto.length, 2);
});

const dosCorreos = () => [
  correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))]),
  correoDe('m2', [adjXml('a2', xml(envioAjeno([dteAjeno(2)])))], { recibido: '2026-12-06T11:00:00Z' }),
];

test('429 al mandar el acuse: la vuelta se corta SIN escribir la fila (ni alerta) y la siguiente vuelta completa el correo', async () => {
  const { acuses, avisos } = await preparar(dosCorreos());
  let limitado = true;
  e.deps.enviarCorreo = async (c) => {
    if (limitado) throw new ErrorGraph('Graph: sendMail respondió HTTP 429', 429);
    acuses.push(c);
  };
  const r = await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  assert.match(r.fallaGraph!, /429/);
  assert.equal(r.errores, 0);
  assert.equal(await prisma.correoProcesado.count(), 0); // ni m1 ni m2: nada quedó en «error»
  assert.deepEqual(e.deps.alertas, []);
  assert.equal(await prisma.recibido.count(), 1); // el Recibido de m1 se guardó antes del acuse y no se pierde
  assert.equal(avisos.length, 1);

  limitado = false;
  const r2 = await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  assert.equal(r2.fallaGraph, undefined);
  assert.deepEqual((await prisma.correoProcesado.findMany({ orderBy: { recibidoEl: 'asc' } })).map((c) => [c.mensajeId, c.resultado]), [['m1', 'procesado'], ['m2', 'procesado']]);
  assert.equal(await prisma.recibido.count(), 2);
  assert.equal(avisos.length, 2); // reprocesar m1 no repite su aviso
  assert.equal(acuses.length, 2);
  assert.deepEqual(campo(textoAcuse(acuses[0]), 'EstadoRecepDTE'), ['0']); // m1 no cuenta como repetido de sí mismo
  assert.deepEqual(e.deps.alertas, []);
});

test('un 503 o un corte de red (estado 0) al mandar el acuse también se reintentan; un 403 sigue siendo error del correo', async () => {
  await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))])]);
  for (const estado of [503, 0]) {
    e.deps.enviarCorreo = async () => {
      throw new ErrorGraph('Graph: falló', estado);
    };
    const r = await leerBuzon(e.deps, { pausaAcusesMs: 0 });
    assert.ok(r.fallaGraph, `estado ${estado}`);
    assert.equal(await prisma.correoProcesado.count(), 0);
  }
  e.deps.enviarCorreo = async () => {
    throw new ErrorGraph('Graph: sendMail respondió HTTP 403', 403);
  };
  assert.equal((await leerBuzon(e.deps, { pausaAcusesMs: 0 })).errores, 1);
  assert.equal((await prisma.correoProcesado.findFirstOrThrow()).resultado, 'error');
});

test('un 404 al mandar el acuse NO es «el correo ya no está»: es del envío, queda en error con alerta', async () => {
  await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))])]);
  e.deps.enviarCorreo = async () => {
    throw new ErrorEnvioGraph('Graph: sendMail respondió HTTP 404', 404);
  };
  assert.equal((await leerBuzon(e.deps, { pausaAcusesMs: 0 })).errores, 1);
  assert.equal((await prisma.correoProcesado.findFirstOrThrow()).resultado, 'error');
});

test('un corte al bajar el adjunto se reintenta en la próxima vuelta (no queda en error)', async () => {
  await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))])]);
  const real = e.deps.buzon!;
  let cortar = true;
  e.deps.buzon = {
    direccion: real.direccion,
    listarDesde: (d) => real.listarDesde(d),
    adjuntos: async (id) => {
      const lista = await real.adjuntos(id);
      return lista.map((a) => ({
        ...a,
        contenido: async () => {
          if (cortar) throw new ErrorGraph('Graph no respondió: terminated', 0);
          return a.contenido();
        },
      }));
    },
  };
  const r = await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  assert.ok(r.fallaGraph);
  assert.equal(await prisma.correoProcesado.count(), 0);
  cortar = false;
  assert.equal((await leerBuzon(e.deps, { pausaAcusesMs: 0 })).procesados, 1);
});

test('un 429 con Retry-After frena las vueltas siguientes hasta que pase ese plazo', async () => {
  const { g } = await preparar(dosCorreos());
  let ahora = new Date('2026-12-06T12:00:00Z');
  e.deps.reloj = () => ahora;
  let limitado = true;
  e.deps.enviarCorreo = async () => {
    if (limitado) throw new ErrorGraph('Graph: sendMail respondió HTTP 429', 429, 600);
  };
  assert.match((await leerBuzon(e.deps, { pausaAcusesMs: 0 })).fallaGraph!, /429/);
  const pedidas = g.estado.peticiones.length;

  ahora = new Date('2026-12-06T12:05:00Z'); // a los 5 min (la siguiente vuelta) todavía no
  const r = await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  assert.match(r.fallaGraph!, /Retry-After/);
  assert.equal(g.estado.peticiones.length, pedidas); // ni siquiera se llamó a Graph

  limitado = false;
  ahora = new Date('2026-12-06T12:10:01Z');
  assert.equal((await leerBuzon(e.deps, { pausaAcusesMs: 0 })).procesados, 2);
});

test('los acuses de una misma vuelta se espacian (≥ 2 s por defecto): Exchange limita ~30 mensajes por minuto por casilla', async () => {
  await preparar(dosCorreos());
  const pausas: number[] = [];
  await leerBuzon(e.deps, { dormir: async (ms) => void pausas.push(ms) });
  assert.deepEqual(pausas, [2000]); // antes del 2.º acuse, no antes del 1.º
});

test('una vuelta revisa como máximo 50 correos (con los acuses espaciados, 100 no cabrían en 5 minutos)', async () => {
  await preparar(
    Array.from({ length: 60 }, (_, i) => correoDe(`m${i}`, [{ id: `a${i}`, nombre: 'x.pdf', tipo: 'application/pdf', bytes: Buffer.from('x') }], { recibido: new Date(Date.UTC(2026, 11, 6, 8, i)).toISOString() })),
  );
  assert.equal((await leerBuzon(e.deps, { pausaAcusesMs: 0 })).revisados, 50);
});

test('buzonDesde solo vale en la PRIMERA vuelta (sin correos revisados): después manda el último correo, aunque quede antes del piso', async () => {
  const { g } = await preparar([correoDe('m1', [{ id: 'a1', nombre: 'x.pdf', tipo: 'application/pdf', bytes: Buffer.from('x') }], { recibido: '2026-12-06T10:00:00Z' })]);
  e.deps.buzonDesde = new Date('2026-12-06T09:00:00Z');
  await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  const filtros = g.estado.peticiones.filter((p) => !/attachments/.test(p.path)).map((p) => /ge (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(decodeURIComponent(p.path))![1]);
  // 1.ª: el piso. 2.ª: el último revisado (10:00) menos 2 días, que está ANTES del piso y no se corta.
  assert.deepEqual(filtros, ['2026-12-06T09:00:00.000Z', '2026-12-04T10:00:00.000Z']);
});

test('tras reiniciar el worker (buzonDesde = ahora) un correo recibido entre el último revisado y el reinicio SÍ se procesa', async () => {
  const { acuses } = await preparar([
    correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)])))], { recibido: '2026-12-06T08:00:00Z' }),
    correoDe('m2', [adjXml('a2', xml(envioAjeno([dteAjeno(2)])))], { recibido: '2026-12-06T10:00:00Z' }), // llegó con el worker caído
  ]);
  const real = e.deps.buzon!;
  let ocultarM2 = true; // en la primera vuelta m2 todavía no había llegado
  e.deps.buzon = {
    direccion: real.direccion,
    adjuntos: (id) => real.adjuntos(id),
    listarDesde: async function* (d) {
      // El Graph falso no filtra por fecha: se filtra acá como lo haría Graph con `receivedDateTime ge`.
      for await (const m of real.listarDesde(d)) if (m.recibidoEl >= d && !(ocultarM2 && m.id === 'm2')) yield m;
    },
  };
  e.deps.buzonDesde = new Date('2026-12-06T07:00:00Z');
  await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  assert.deepEqual((await prisma.correoProcesado.findMany()).map((c) => c.mensajeId), ['m1']);

  // El worker se reinicia a las 12:00: buzonDesde = ahora, MÁS NUEVO que m2. Con correos ya revisados no debe subir el piso.
  ocultarM2 = false;
  e.deps.buzonDesde = new Date('2026-12-06T12:00:00Z');
  await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  assert.deepEqual((await prisma.correoProcesado.findMany({ orderBy: { recibidoEl: 'asc' } })).map((c) => [c.mensajeId, c.resultado]), [['m1', 'procesado'], ['m2', 'procesado']]);
  assert.equal(acuses.length, 2);
});

test('el aviso lleva el ambiente del recibido: un EnvioDTE con NroResol 0 sale como certificacion (el consumidor no propone egreso)', async () => {
  const { avisos } = await preparar([correoDe('m1', [adjXml('a1', xml(envioAjeno([dteAjeno(1)], { numeroResolucion: 0 })))])]);
  await leerBuzon(e.deps, { pausaAcusesMs: 0 });
  assert.equal(avisos.length, 1);
  assert.equal(avisos[0].ambiente, 'certificacion');
  assert.equal((await prisma.recibido.findFirstOrThrow()).ambiente, 'certificacion');
});
