import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodificarSet, leerSet } from '../../src/certificacion/set';
import {
  ErrorLote,
  SERVICIO_CERTIFICACION,
  consultarLote,
  emitirLote,
  entradasDeSet,
  entradasDeSimulacion,
  prepararSet,
} from '../../src/certificacion/emitir-lote';
import { cargarCaf } from '../../src/emision/folios';
import { desdeIso88591 } from '../../src/sii/codificacion';
import { generarPdf } from '../../src/pdf/documento';
import { leerEnvioPropio } from '../../src/sii/envio';
import { recogerPendientes } from '../../src/trabajos/registro';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { RUT, crearEscenario, prohibido, timeout, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

const texto = decodificarSet(readFileSync(new URL('../fixtures/certificacion/set-basico.txt', import.meta.url)));
const casosDelSet = () => leerSet(texto, { fechaEmision: '2026-12-06' });

let e: EscenarioWorker;
after(() => e?.deps.prisma.$disconnect());

/** Empresa en certificación con CAF de facturas (33) y de notas de crédito (61). */
async function escenario(opts: { folios33?: [number, number]; folios61?: [number, number] } = {}) {
  e = await crearEscenario({ folios: null });
  const [d33, h33] = opts.folios33 ?? [1, 50];
  const [d61, h61] = opts.folios61 ?? [1, 50];
  for (const [tipo, desde, hasta] of [[33, d33, h33], [61, d61, h61]] as const) {
    await cargarCaf(e.deps.prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo, desde, hasta }), e.deps.llaveMaestra, 'certificacion', { alertar: e.deps.alertar, umbral: 0 });
  }
  return e;
}

const loteDelSet = () => entradasDeSet(casosDelSet());
const delLote = { servicio: { nombre: SERVICIO_CERTIFICACION } };
const foliosConsumidos = async () => (await prisma.caf.findMany({ orderBy: { tipo: 'asc' } })).map((c) => [c.tipo, c.siguiente - c.desde]);

test('sube UN solo envío con todos los DTE y deja un Documento por caso en el servicio certificacion', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  assert.equal(setId, '4223190');
  const r = await emitirLote(e.deps, e.empresa, entradas, { setId });

  assert.equal(e.sii.subidas.length, 1, 'un solo envío al SII');
  assert.equal(r.trackId, '1000');
  assert.deepEqual(r.documentos.map((d) => [d.caso, d.tipo, d.folio]), [['4223190-1', 33, 1], ['4223190-2', 33, 2], ['4223190-3', 61, 1], ['4223190-4', 61, 2]]);

  const xml = desdeIso88591(e.sii.subidas[0]);
  assert.equal((xml.match(/<Documento ID=/g) ?? []).length, 4);
  assert.match(xml, /<SubTotDTE><TpoDTE>33<\/TpoDTE><NroDTE>2<\/NroDTE><\/SubTotDTE>\n<SubTotDTE><TpoDTE>61<\/TpoDTE><NroDTE>2<\/NroDTE><\/SubTotDTE>/);
  assert.match(xml, /<RutReceptor>60803000-K<\/RutReceptor>/);

  const docs = await prisma.documento.findMany({ where: delLote, include: { servicio: true, envio: true }, orderBy: { creadoEl: 'asc' } });
  assert.equal(docs.length, 4);
  assert.ok(docs.every((d) => d.servicio.nombre === SERVICIO_CERTIFICACION && d.ambiente === 'certificacion' && d.estado === 'enviado'));
  assert.deepEqual(docs.map((d) => d.claveIdempotencia), ['cert-4223190-1', 'cert-4223190-2', 'cert-4223190-3', 'cert-4223190-4']);
  assert.equal(new Set(docs.map((d) => d.envioId)).size, 1, 'todos comparten el mismo Envio');
  assert.equal(docs[0].envio?.trackId, '1000');
  assert.ok(await e.deps.almacen.leer(docs[0].xmlClave!), 'el envío completo quedó guardado');
  assert.deepEqual(e.deps.alertas, []);
});

test('cada nota apunta al folio real que recibió su caso (y lleva antes la referencia SET)', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  await emitirLote(e.deps, e.empresa, entradas, { setId });
  const xml = desdeIso88591(e.sii.subidas[0]);
  const dte = (tipo: number, folio: number) => new RegExp(`<Documento ID="T${tipo}F${folio}">[\\s\\S]*?</Documento>`).exec(xml)![0];

  // Caso 3 = NC 61 folio 1 corrige la factura del caso 1 (folio 1); caso 4 = NC folio 2 devuelve la del caso 2 (folio 2).
  const nc1 = dte(61, 1);
  assert.match(nc1, /<Referencia><NroLinRef>1<\/NroLinRef><TpoDocRef>SET<\/TpoDocRef><FolioRef>0<\/FolioRef><FchRef>2026-12-06<\/FchRef><RazonRef>CASO 4223190-3<\/RazonRef><\/Referencia>/);
  assert.match(nc1, /<Referencia><NroLinRef>2<\/NroLinRef><TpoDocRef>33<\/TpoDocRef><FolioRef>1<\/FolioRef><FchRef>2026-12-06<\/FchRef><CodRef>2<\/CodRef><RazonRef>CORRIGE GIRO DEL RECEPTOR<\/RazonRef><\/Referencia>/);
  assert.match(nc1, /<MntTotal>0<\/MntTotal>/);
  const nc2 = dte(61, 2);
  assert.match(nc2, /<TpoDocRef>33<\/TpoDocRef><FolioRef>2<\/FolioRef><FchRef>2026-12-06<\/FchRef><CodRef>3<\/CodRef>/);
  assert.match(nc2, /<MntTotal>755450<\/MntTotal>/);
  assert.match(dte(33, 2), /<MntTotal>2168926<\/MntTotal>/);
});

test('reintentar el mismo set no reserva folios, no crea documentos y no sube otra vez: informa el trackId', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  const primera = await emitirLote(e.deps, e.empresa, entradas, { setId });
  const antes = await foliosConsumidos();
  const segunda = await emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId });

  assert.equal(segunda.trackId, primera.trackId);
  assert.deepEqual(segunda.documentos, primera.documentos);
  assert.equal(segunda.yaEnviado, true);
  assert.equal(primera.yaEnviado, false);
  assert.equal(e.sii.subidas.length, 1);
  assert.equal(await prisma.documento.count({ where: delLote }), 4);
  assert.equal(await prisma.envio.count(), 1);
  assert.deepEqual(await foliosConsumidos(), antes);
});

test('si el SII rechaza la subida con un 4xx, reintentar vuelve a subir el MISMO XML con los mismos folios', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  e.sii.guionSubida = [prohibido()];
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), /HTTP 403/);
  const docs1 = await prisma.documento.findMany({ where: delLote, orderBy: { creadoEl: 'asc' } });
  assert.ok(docs1.every((d) => d.estado === 'firmado' && d.folio !== null));
  const consumo = await foliosConsumidos();

  const r = await emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId });
  assert.equal(r.trackId, '1000', 'el SII falso solo numera las subidas que reciben');
  assert.equal(e.sii.subidas.length, 2);
  assert.deepEqual(e.sii.subidas[1], e.sii.subidas[0], 'no se rehízo ni se volvió a firmar el XML');
  assert.deepEqual(await foliosConsumidos(), consumo);
  assert.equal(await prisma.documento.count({ where: delLote }), 4);
});

test('una subida ambigua (timeout) no se repite sola: pide verificar en el SII, y con resubir se permite', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  e.sii.guionSubida = [timeout()];
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), /timeout/);
  const envio = await prisma.envio.findFirstOrThrow();
  assert.equal(envio.subidaAmbigua, true);

  await assert.rejects(emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId }), (x: unknown) => x instanceof ErrorLote && /pudo haber llegado/.test(x.message));
  assert.equal(e.sii.subidas.length, 1, 'no se subió de nuevo');

  const r = await emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId, resubir: true });
  assert.equal(e.sii.subidas.length, 2);
  assert.equal(r.trackId, '1000', 'el SII falso solo numera las subidas que reciben');
  assert.equal((await prisma.envio.findFirstOrThrow()).subidaAmbigua, false);
});

test('si muere al guardar el envío, ya hay folios y al reanudar se usan los mismos (no se quema ninguno)', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  const original = e.deps.almacen.guardar.bind(e.deps.almacen);
  e.deps.almacen.guardar = async () => {
    throw new Error('proceso muerto');
  };
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), /proceso muerto/);
  assert.equal(e.sii.subidas.length, 0);
  const folios = (await prisma.documento.findMany({ where: delLote, orderBy: { creadoEl: 'asc' } })).map((d) => d.folio);
  assert.deepEqual(folios, [1, 2, 1, 2]);

  e.deps.almacen.guardar = original;
  const r = await emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId });
  assert.deepEqual(r.documentos.map((d) => d.folio), [1, 2, 1, 2]);
  assert.deepEqual(await foliosConsumidos(), [[33, 2], [61, 2]]);
  assert.equal(await prisma.documento.count({ where: delLote }), 4);
});

test('el worker no recoge los documentos del lote: ni tras un fallo a medias ni ya subidos', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  const original = e.deps.almacen.guardar.bind(e.deps.almacen);
  e.deps.almacen.guardar = async () => {
    throw new Error('proceso muerto');
  };
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), /proceso muerto/);
  const reloj = () => new Date(Date.now() + 10 * 60_000);
  const deps = Object.assign({}, e.deps, { reloj });
  const delSet = new Set((await prisma.documento.findMany({ where: delLote, select: { id: true } })).map((d) => d.id));
  assert.equal(delSet.size, 4);
  // El escenario trae además un documento común en cola: ese sí se recoge (prueba que el barrido funciona).
  await recogerPendientes(deps);
  assert.equal(e.deps.encolados.length, 1);
  assert.ok(e.deps.encolados.every((x) => !delSet.has(x.datos.documentoId)), 'nada del lote se encola a medias');
  e.deps.encolados.length = 0;

  e.deps.almacen.guardar = original;
  await emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId });
  await recogerPendientes(deps);
  assert.ok(e.deps.encolados.every((x) => !delSet.has(x.datos.documentoId ?? '') && x.cola === 'emitir'), 'ni se sigue ni se entrega por el flujo de un solo documento');
});

test('con la empresa en producción falla sin reservar nada ni crear documentos ni servicio', async () => {
  await escenario();
  await prisma.empresa.update({ where: { id: e.empresa.id }, data: { ambiente: 'produccion' } });
  const empresa = await prisma.empresa.findUniqueOrThrow({ where: { id: e.empresa.id } });
  const { setId, entradas } = loteDelSet();
  await assert.rejects(emitirLote(e.deps, empresa, entradas, { setId }), (x: unknown) => x instanceof ErrorLote && /certificacion/.test(x.message));
  assert.deepEqual(await foliosConsumidos(), [[33, 0], [61, 0]]);
  assert.equal(await prisma.documento.count({ where: delLote }), 0);
  assert.equal(await prisma.servicio.count({ where: { nombre: SERVICIO_CERTIFICACION } }), 0);
  assert.equal(e.sii.subidas.length, 0);
  await assert.rejects(consultarLote(e.deps, '1000'), ErrorLote);
});

test('si faltan folios de un tipo, falla antes de reservar ninguno', async () => {
  await escenario({ folios61: [1, 1] });
  const { setId, entradas } = loteDelSet();
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), (x: unknown) => x instanceof ErrorLote && /61/.test(x.message) && /folios/.test(x.message));
  assert.deepEqual(await foliosConsumidos(), [[33, 0], [61, 0]]);
  assert.equal(e.sii.subidas.length, 0);
});

test('un caso inválido se informa completo antes de tocar la base', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  entradas[1].entrada.receptor.rut = '12345678-0';
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), (x: unknown) => x instanceof ErrorLote && /4223190-2/.test(x.message) && /RUT/.test(x.message));
  assert.deepEqual(await foliosConsumidos(), [[33, 0], [61, 0]]);
  assert.equal(await prisma.servicio.count({ where: { nombre: SERVICIO_CERTIFICACION } }), 0);
});

test('la misma clave con otro contenido es un conflicto y no emite nada nuevo', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  await emitirLote(e.deps, e.empresa, entradas, { setId });
  const otro = loteDelSet().entradas;
  otro[0].entrada.items[0].cantidad = 999;
  await assert.rejects(emitirLote(e.deps, e.empresa, otro, { setId }), (x: unknown) => x instanceof ErrorLote && /4223190-1/.test(x.message) && /otro contenido/.test(x.message));
  assert.equal(e.sii.subidas.length, 1);
});

test('una nota que referencia un caso fuera del lote es un error claro', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas.slice(2), { setId }), (x: unknown) => x instanceof ErrorLote && /4223190-3/.test(x.message) && /4223190-1/.test(x.message));
  assert.deepEqual(await foliosConsumidos(), [[33, 0], [61, 0]]);
});

test('consultarLote actualiza todos los documentos del envío cuando el resultado es final', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  const { trackId } = await emitirLote(e.deps, e.empresa, entradas, { setId });

  e.sii.guionEnvio = [{ estado: 'en_proceso', detalle: 'SOK' }];
  const a = await consultarLote(e.deps, trackId);
  assert.equal(a.estado, 'en_proceso');
  assert.ok((await prisma.documento.findMany({ where: { claveIdempotencia: { startsWith: 'cert-' } } })).every((d) => d.estado === 'enviado'));

  e.sii.guionEnvio = [{ estado: 'aceptado', detalle: 'EPR' }];
  const b = await consultarLote(e.deps, trackId);
  assert.equal(b.estado, 'aceptado');
  const docs = await prisma.documento.findMany({ where: { claveIdempotencia: { startsWith: 'cert-' } } });
  assert.equal(docs.length, 4);
  assert.ok(docs.every((d) => d.estado === 'aceptado'));
  assert.equal((await prisma.envio.findFirstOrThrow()).estado, 'aceptado');
  assert.deepEqual(e.entregados, [], 'no se entrega nada por correo: es certificación');
  // Con los documentos aceptados el barrido de entregas pendientes (SQL aparte) tampoco los toma.
  e.deps.encolados.length = 0;
  await recogerPendientes(Object.assign({}, e.deps, { reloj: () => new Date(Date.now() + 10 * 60_000) }));
  assert.ok(e.deps.encolados.every((x) => x.cola === 'emitir'), `solo el documento común: ${JSON.stringify(e.deps.encolados)}`);
  assert.ok(e.sii.ambientes.length > 0 && e.sii.ambientes.every((x) => x === 'certificacion'), 'todo fue a maullin');
});

test('simulación: lista de documentos con entre 10 y 100 elementos, reintentable con la misma clave', async () => {
  const doc = (i: number) => ({
    tipo: 33, fechaEmision: '2026-12-05',
    receptor: { rut: '76123456-0', razonSocial: `Cliente ${i} Ltda`, giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' },
    items: [{ nombre: `Servicio ${i}`, cantidad: 1, precioUnitario: 1000 * (i + 1) }],
  });
  const lista = (n: number) => Array.from({ length: n }, (_, i) => doc(i));
  assert.throws(() => entradasDeSimulacion(lista(9)), /10/);
  assert.throws(() => entradasDeSimulacion(lista(101)), /100/);
  assert.throws(() => entradasDeSimulacion({ no: 'es una lista' }), ErrorLote);

  const a = entradasDeSimulacion(lista(10));
  assert.equal(entradasDeSimulacion(lista(10)).setId, a.setId, 'el mismo contenido da el mismo setId (así se puede reanudar)');
  assert.notEqual(entradasDeSimulacion(lista(11)).setId, a.setId);

  await escenario({ folios33: [1, 50] });
  const r = await emitirLote(e.deps, e.empresa, a.entradas, { setId: a.setId });
  assert.equal(r.documentos.length, 10);
  assert.deepEqual(r.documentos.map((d) => d.folio), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.match((await prisma.documento.findFirstOrThrow({ where: { folio: 1, tipo: 33, servicio: { nombre: SERVICIO_CERTIFICACION } } })).claveIdempotencia, /^cert-sim-[0-9a-f]{12}-1$/);
  const otra = await emitirLote(e.deps, e.empresa, entradasDeSimulacion(lista(10)).entradas, { setId: a.setId });
  assert.equal(otra.yaEnviado, true);
  assert.equal(e.sii.subidas.length, 1);
});

test('repetir el set otro día (o pasados los 60 días) reutiliza la fecha del lote e informa el trackId sin conflicto', async () => {
  await escenario();
  const a = await prepararSet(e.deps, e.empresa, texto);
  assert.equal(a.fechaEmision, '2026-12-06');
  assert.equal(a.fechaReutilizada, false);
  const primera = await emitirLote(e.deps, e.empresa, a.entradas, { setId: a.setId });
  const antes = await foliosConsumidos();

  // Dos meses y medio después: la fecha de hoy sería otra (y fuera del plazo de 60 días).
  e.deps.reloj = () => new Date('2027-02-20T12:00:00Z');
  const b = await prepararSet(e.deps, e.empresa, texto);
  assert.equal(b.fechaEmision, '2026-12-06');
  assert.equal(b.fechaReutilizada, true);
  const segunda = await emitirLote(e.deps, e.empresa, b.entradas, { setId: b.setId });
  assert.equal(segunda.yaEnviado, true);
  assert.equal(segunda.trackId, primera.trackId);
  assert.deepEqual(await foliosConsumidos(), antes);
  assert.equal(e.sii.subidas.length, 1);

  // Una fecha pedida a mano manda, y entonces sí es otro contenido: conflicto con salida indicada.
  const c = await prepararSet(e.deps, e.empresa, texto, { fecha: '2027-02-19' });
  await assert.rejects(emitirLote(e.deps, e.empresa, c.entradas, { setId: c.setId }), (x: unknown) => x instanceof ErrorLote && /--fecha/.test(x.message) && /--intento/.test(x.message));
  // --intento 2 es otro lote (folios nuevos) para mandar un set corregido tras un rechazo.
  e.deps.reloj = () => new Date('2026-12-06T12:00:00Z');
  const d = await prepararSet(e.deps, e.empresa, texto, { intento: 2 });
  assert.equal(d.setId, '4223190-i2');
  assert.equal(d.fechaReutilizada, false);
  const r = await emitirLote(e.deps, e.empresa, d.entradas, { setId: d.setId });
  assert.deepEqual(r.documentos.map((x) => x.folio), [3, 4, 3, 4]);
  assert.deepEqual(r.documentos.map((x) => x.documentoId).filter((id) => primera.documentos.some((y) => y.documentoId === id)), []);
});

test('tras una subida ambigua se puede anotar el trackId visto en el SII, sin subir, y consultarlo', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  e.sii.guionSubida = [timeout()];
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), /timeout/);
  await assert.rejects(consultarLote(e.deps, '777'), ErrorLote);
  await assert.rejects(emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId, trackId: 'no-numerico' }), /numérico/);
  const r = await emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId, trackId: '777' });
  assert.equal(r.trackId, '777');
  assert.equal(e.sii.subidas.length, 1, 'no se subió de nuevo');
  assert.ok((await prisma.documento.findMany({ where: delLote })).every((d) => d.estado === 'enviado'));
  e.sii.guionEnvio = [{ estado: 'aceptado', detalle: 'EPR' }];
  assert.equal((await consultarLote(e.deps, '777')).estado, 'aceptado');
  // Y ya con trackId, repetir informa el mismo envío.
  assert.equal((await emitirLote(e.deps, e.empresa, loteDelSet().entradas, { setId })).yaEnviado, true);
});

test('el PDF de la nota que solo corrige texto (sin PrcItem, total 0) se genera sin fallar', async () => {
  await escenario();
  const { setId, entradas } = loteDelSet();
  await emitirLote(e.deps, e.empresa, entradas, { setId });
  const { dtes } = leerEnvioPropio(desdeIso88591(e.sii.subidas[0]));
  const nota = dtes.find((d) => /<Documento ID="T61F1">/.test(d))!;
  const pdf = await generarPdf(nota, e.empresa);
  assert.ok(pdf.length > 1000 && pdf.subarray(0, 4).toString() === '%PDF');
});

// --- Anular un documento de total 0 (set real del SII, 2026-12-07) ---------------------------------------------------
// La ND que anula la NC «corrige giro» (total 0) también va con total 0. Es lo único que abre el total cero fuera de la
// corrección de texto: una anulación de un documento con monto que quede en 0 sigue siendo error.
async function escenarioCompleto() {
  e = await crearEscenario({ folios: null });
  for (const tipo of [33, 34, 46, 56, 61]) {
    await cargarCaf(e.deps.prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo, desde: 1, hasta: 50 }), e.deps.llaveMaestra, 'certificacion', { alertar: e.deps.alertar, umbral: 0 });
  }
  return e;
}
const setAnulaNotaSinMonto =
  'CASO 9-1\nDOCUMENTO\tFACTURA ELECTRONICA\nITEM\tCANTIDAD\tPRECIO UNITARIO\nCaja AFECTO\t4\t1000\n\n' +
  'CASO 9-2\nDOCUMENTO\tNOTA DE CREDITO ELECTRONICA\nREFERENCIA\tFACTURA ELECTRONICA CORRESPONDIENTE A CASO 9-1\nRAZON REFERENCIA\tCORRIGE GIRO DEL RECEPTOR\n\n' +
  'CASO 9-3\nDOCUMENTO\tNOTA DE DEBITO ELECTRONICA\nREFERENCIA\tNOTA DE CREDITO ELECTRONICA CORRESPONDIENTE A CASO 9-2\nRAZON REFERENCIA\tANULA NOTA DE CREDITO ELECTRONICA\n';

test('la ND que anula una NC de total 0 se emite con total 0', async () => {
  await escenarioCompleto();
  const { setId, entradas } = entradasDeSet(leerSet(setAnulaNotaSinMonto, { fechaEmision: '2026-12-06' }));
  const r = await emitirLote(e.deps, e.empresa, entradas, { setId });
  assert.deepEqual(r.documentos.map((d) => [d.caso, d.tipo, d.folio]), [['9-1', 33, 1], ['9-2', 61, 1], ['9-3', 56, 1]]);
  const xml = desdeIso88591(e.sii.subidas[0]);
  const nd = new RegExp('<Documento ID="T56F1">[\\s\\S]*?</Documento>').exec(xml)![0];
  assert.match(nd, /<MntTotal>0<\/MntTotal>/);
  assert.match(nd, /<TpoDocRef>61<\/TpoDocRef><FolioRef>1<\/FolioRef><FchRef>2026-12-06<\/FchRef><CodRef>1<\/CodRef>/);
  const docs = await prisma.documento.findMany({ where: delLote, orderBy: { creadoEl: 'asc' } });
  assert.deepEqual(docs.map((d) => d.montoTotal), [4760, 0, 0]);
});

test('una anulación (cod 1) de un documento con monto que quedaría en total 0 sigue siendo error y no reserva folios', async () => {
  await escenarioCompleto();
  const { setId, entradas } = entradasDeSet(leerSet(setAnulaNotaSinMonto, { fechaEmision: '2026-12-06' }));
  // La ND ahora anula la factura (con monto) pero su copia quedó con precio 0: no es la anulación de un documento sin monto.
  entradas[2].referenciaCaso = '9-1';
  entradas[2].entrada.referencias![1] = { ...entradas[2].entrada.referencias![1], tipoDoc: 33 };
  await assert.rejects(emitirLote(e.deps, e.empresa, entradas, { setId }), (x: unknown) => x instanceof ErrorLote && /9-3/.test(x.message) && /mayor que cero/.test(x.message));
  assert.deepEqual((await prisma.caf.findMany()).map((c) => c.siguiente - c.desde), [0, 0, 0, 0, 0]);
  assert.equal(e.sii.subidas.length, 0);
});

test('anular una anulación de total 0 (cadena NC cod 2 → ND cod 1 → NC cod 1) también va con total 0', async () => {
  await escenarioCompleto();
  const texto = `${setAnulaNotaSinMonto}\nCASO 9-4\nDOCUMENTO\tNOTA DE CREDITO ELECTRONICA\nREFERENCIA\tNOTA DE DEBITO ELECTRONICA CORRESPONDIENTE A CASO 9-3\nRAZON REFERENCIA\tANULA NOTA DE DEBITO ELECTRONICA\n`;
  const { setId, entradas } = entradasDeSet(leerSet(texto, { fechaEmision: '2026-12-06' }));
  const r = await emitirLote(e.deps, e.empresa, entradas, { setId });
  assert.equal(r.documentos.length, 4);
});

test('los tres sets de documentos con el formato del archivo real (receptor = la propia empresa) pasan las validaciones del lote y se emiten', async () => {
  const real = decodificarSet(readFileSync(new URL('../fixtures/certificacion/set-real-sintetico.txt', import.meta.url)));
  for (const [atencion, casos] of [['9100001', 3], ['9100004', 5], ['9100005', 2]] as const) {
    await escenarioCompleto();
    const propia = { rut: RUT, razonSocial: e.empresa.razonSocial, giro: e.empresa.giro.slice(0, 40), direccion: e.empresa.direccion, comuna: e.empresa.comuna, ciudad: e.empresa.ciudad ?? undefined };
    const p = await prepararSet(e.deps, e.empresa, real, { atencion, receptor: propia, fecha: '2026-12-06' });
    const r = await emitirLote(e.deps, e.empresa, p.entradas, { setId: p.setId });
    assert.equal(r.documentos.length, casos, atencion);
    await limpiarBd(prisma);
  }
});
