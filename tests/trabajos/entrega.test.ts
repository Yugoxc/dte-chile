import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { MockAgent } from 'undici';
import type { Correo } from '../../src/correo/graph';
import { emitir } from '../../src/trabajos/emitir';
import { crearEntregar, crearNotificarEstado } from '../../src/trabajos/entrega';
import { descifrarTexto } from '../../src/seguridad/cifrado';
import { seguir } from '../../src/trabajos/seguir';
import { leerEnvioDte } from '../../src/recepcion/leer-envio';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { crearEscenario, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
const PRUEBAS = 'dte@ejemplo.cl';
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
let e: EscenarioWorker;
after(async () => {
  await prisma.$disconnect();
  await e?.deps.prisma.$disconnect();
});

test('al aceptarse (certificación): guarda el PDF, manda XML + PDF a CORREO_PRUEBAS y avisa por webhook firmado', async () => {
  e = await crearEscenario();
  const correos: Correo[] = [];
  e.deps.entregar = crearEntregar(e.deps, async (c) => void correos.push(c));
  const a = new MockAgent();
  a.disableNetConnect();
  let cuerpo = '';
  let firma = '';
  a.get('http://erp')
    .intercept({ path: '/sii', method: 'POST', body: (b) => ((cuerpo = String(b)), true), headers: (h) => ((firma = String(h['x-sii-firma'])), true) })
    .reply(200, 'ok')
    .times(2); // uno al quedar «enviado» y otro al quedar «aceptado»
  e.deps.notificarEstado = crearNotificarEstado(e.deps, { dispatcher: a });

  await emitir(e.deps, e.documento.id);
  const envioId = (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).envioId!;
  await seguir(e.deps, envioId);

  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'aceptado');
  assert.equal(doc.pdfClave, 'emitidos/76222222-1/certificacion/33/1.pdf');
  const pdf = await e.deps.almacen.leer(doc.pdfClave!);
  assert.equal(pdf!.subarray(0, 5).toString(), '%PDF-');

  assert.equal(correos.length, 1);
  assert.deepEqual(correos[0].para, [PRUEBAS]);
  assert.match(correos[0].asunto, /Factura electrónica N° 1 de Empresa de Prueba SpA/);
  assert.deepEqual(correos[0].adjuntos!.map((x) => x.nombre), ['33-1.pdf', '33-1.xml']);
  assert.deepEqual(correos[0].adjuntos![1].contenido, await e.deps.almacen.leer(doc.xmlClave!));

  assert.deepEqual(JSON.parse(cuerpo), { tipo: 'documento_actualizado', documentoId: doc.id, estado: 'aceptado', folio: 1 });
  const secreto = descifrarTexto((await prisma.servicio.findFirstOrThrow()).webhookSecreto!, e.deps.llaveMaestra);
  assert.equal(firma, `sha256=${createHmac('sha256', secreto).update(cuerpo).digest('hex')}`);
  assert.equal(e.deps.alertas.length, 0);
});

test('si falla el correo, el documento queda aceptado, el PDF guardado y se alerta', async () => {
  e = await crearEscenario();
  e.deps.entregar = crearEntregar(e.deps, async () => {
    throw new Error('Graph: sendMail respondió HTTP 403');
  });
  await emitir(e.deps, e.documento.id);
  await seguir(e.deps, (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).envioId!);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.estado, 'aceptado');
  assert.ok(doc.pdfClave);
  assert.match(e.deps.alertas[0].asunto, /entrega/);
});

test('sin correo de contacto no envía nada y no falla', async () => {
  e = await crearEscenario();
  await prisma.documento.update({
    where: { id: e.documento.id },
    data: { solicitud: { ...(e.documento.solicitud as object), receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' } } },
  });
  const correos: Correo[] = [];
  e.deps.entregar = crearEntregar(e.deps, async (c) => void correos.push(c));
  await emitir(e.deps, e.documento.id);
  await seguir(e.deps, (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).envioId!);
  assert.equal(correos.length, 0);
  assert.equal(e.deps.alertas.length, 0);
});

test('un webhook caído alerta pero no cambia el estado del documento', async () => {
  e = await crearEscenario();
  const a = new MockAgent();
  a.disableNetConnect();
  a.get('http://erp').intercept({ path: '/sii', method: 'POST' }).reply(500, 'x').times(6);
  e.deps.notificarEstado = crearNotificarEstado(e.deps, { dispatcher: a, dormir: async () => {} });
  await emitir(e.deps, e.documento.id);
  assert.ok(e.deps.alertas.some((x) => /Webhook/.test(x.asunto)));
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).estado, 'enviado');
});

const enDirectorio = (ambiente = 'certificacion', correo = 'intercambio@cliente.cl') =>
  prisma.contribuyenteAutorizado.create({
    data: { ambiente, rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', resolucionNumero: 80, resolucionFecha: new Date('2018-03-15'), correoIntercambio: correo, actualizadoEl: new Date() },
  });

test('producción, receptor en el directorio: XML de intercambio al correo oficial (carátula con su RUT) y PDF al de contacto', async () => {
  e = await crearEscenario();
  await enDirectorio('produccion');
  const correos: Correo[] = [];
  await aceptadoSinEntregar('produccion');
  await crearEntregar(e.deps, async (c) => void correos.push(c))(e.documento.id);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });

  assert.equal(correos.length, 2);
  const [intercambio, contacto] = correos;
  assert.deepEqual(intercambio.para, ['intercambio@cliente.cl']);
  assert.equal(intercambio.adjuntos!.length, 1);
  assert.match(intercambio.adjuntos![0].nombre, /\.xml$/);

  // El XML de intercambio es un EnvioDTE nuevo, firmado, dirigido al receptor, con EL MISMO DTE que se mandó al SII.
  const original = leerEnvioDte((await e.deps.almacen.leer(doc.xmlClave!))!);
  const enviado = leerEnvioDte(intercambio.adjuntos![0].contenido);
  assert.equal(original.rutReceptor, '60803000-K');
  assert.equal(enviado.rutReceptor, '76123456-0');
  assert.equal(enviado.rutEmisor, '76222222-1');
  assert.equal(enviado.rutEnvia, original.rutEnvia);
  assert.equal(enviado.esquemaOk, true, enviado.erroresEsquema.join(' | '));
  assert.equal(enviado.firmaSetOk, true);
  assert.equal(enviado.dtes.length, 1);
  assert.equal(enviado.dtes[0].firmaOk, true);
  assert.equal(enviado.dtes[0].tedOk, true);
  assert.equal(enviado.dtes[0].xml, original.dtes[0].xml);
  assert.equal(enviado.dtes[0].folio, 1);

  // El PDF sigue yendo a quien pidió el documento, igual que antes.
  assert.deepEqual(contacto.para, ['pagos@cliente.cl']);
  assert.deepEqual(contacto.adjuntos!.map((x) => x.nombre), ['33-1.pdf', '33-1.xml']);
  assert.ok(!/ntercambio/.test(doc.detalleEstado ?? ''));
});

test('producción, receptor fuera del directorio: solo el correo de contacto y la nota en detalleEstado (una sola vez)', async () => {
  e = await crearEscenario();
  await enDirectorio('certificacion'); // otro ambiente: no cuenta
  const correos: Correo[] = [];
  const entregar = crearEntregar(e.deps, async (c) => void correos.push(c));
  await aceptadoSinEntregar('produccion');
  await entregar(e.documento.id);
  assert.equal(correos.length, 1);
  assert.deepEqual(correos[0].para, ['pagos@cliente.cl']);
  assert.deepEqual(correos[0].adjuntos!.map((x) => x.nombre), ['33-1.pdf', '33-1.xml']);
  const antes = (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).detalleEstado ?? '';
  assert.match(antes, /76123456-0.*directorio/);
  // Un reintento de la entrega no repite la nota.
  await entregar(e.documento.id);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).detalleEstado, antes);
});

test('producción, receptor en el directorio pero sin correo de contacto: igual recibe el XML de intercambio', async () => {
  e = await crearEscenario();
  await enDirectorio('produccion');
  await prisma.documento.update({
    where: { id: e.documento.id },
    data: { solicitud: { ...(e.documento.solicitud as object), receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' } } },
  });
  const correos: Correo[] = [];
  await aceptadoSinEntregar('produccion');
  await crearEntregar(e.deps, async (c) => void correos.push(c))(e.documento.id);
  assert.equal(correos.length, 1);
  assert.deepEqual(correos[0].para, ['intercambio@cliente.cl']);
});

test('con algo que enviar y sin correo configurado falla (para reintentar), no lo da por entregado', async () => {
  e = await crearEscenario();
  await enDirectorio();
  e.deps.entregar = crearEntregar(e.deps, undefined);
  await emitir(e.deps, e.documento.id);
  await seguir(e.deps, (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).envioId!);
  assert.match(e.deps.alertas[0].asunto, /entrega/);
});

/** Emite y acepta sin entregar (la entrega de la prueba es un stub) y deja el documento en el ambiente pedido: un documento de producción no se puede emitir acá (sin CAF ni resolución reales), pero la entrega solo mira `doc.ambiente`. */
async function aceptadoSinEntregar(ambiente: 'certificacion' | 'produccion' = 'certificacion') {
  await emitir(e.deps, e.documento.id);
  await seguir(e.deps, (await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).envioId!);
  if (ambiente === 'produccion') await prisma.documento.update({ where: { id: e.documento.id }, data: { ambiente } });
}

test('si falla el correo de contacto, el reintento no repite el XML de intercambio y el de contacto sale', async () => {
  e = await crearEscenario();
  await enDirectorio('produccion');
  await aceptadoSinEntregar('produccion');
  const salidos: Correo[] = [];
  let contactoCaido = true;
  const entregar = crearEntregar(e.deps, async (c) => {
    if (c.para[0] === 'pagos@cliente.cl' && contactoCaido) throw new Error('Graph: sendMail respondió HTTP 503');
    salidos.push(c);
  });

  await assert.rejects(entregar(e.documento.id), /503/);
  assert.deepEqual(salidos.map((c) => c.para[0]), ['intercambio@cliente.cl']);
  assert.ok((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).intercambioEnviadoEl);

  contactoCaido = false;
  await entregar(e.documento.id); // el reintento
  assert.deepEqual(salidos.map((c) => c.para[0]), ['intercambio@cliente.cl', 'pagos@cliente.cl']);
});

test('si el correo de intercambio mismo falla no se marca como enviado y el reintento lo manda', async () => {
  e = await crearEscenario();
  await enDirectorio('produccion');
  await aceptadoSinEntregar('produccion');
  const salidos: Correo[] = [];
  let caido = true;
  const entregar = crearEntregar(e.deps, async (c) => {
    if (caido) throw new Error('Graph caído');
    salidos.push(c);
  });
  await assert.rejects(entregar(e.documento.id), /Graph caído/);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } })).intercambioEnviadoEl, null);
  caido = false;
  await entregar(e.documento.id);
  assert.deepEqual(salidos.map((c) => c.para[0]), ['intercambio@cliente.cl', 'pagos@cliente.cl']);
});

test('si no se puede armar el XML de intercambio: alerta una vez, lo anota y el correo de contacto sale igual', async () => {
  e = await crearEscenario();
  await enDirectorio('produccion');
  await aceptadoSinEntregar('produccion');
  // XML guardado ilegible (sin DTE) y PDF ya hecho: el fallo queda solo en armar el sobre de intercambio.
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  await e.deps.almacen.guardar(doc.xmlClave!, Buffer.from('<EnvioDTE></EnvioDTE>'), 'application/xml');
  await e.deps.almacen.guardar('pdf-falso', Buffer.from('%PDF-falso'), 'application/pdf');
  await prisma.documento.update({ where: { id: doc.id }, data: { pdfClave: 'pdf-falso' } });
  const correos: Correo[] = [];
  const entregar = crearEntregar(e.deps, async (c) => void correos.push(c));

  await entregar(doc.id);
  await entregar(doc.id); // un reintento no repite ni la alerta ni la nota
  assert.deepEqual(correos.map((c) => c.para[0]), ['pagos@cliente.cl', 'pagos@cliente.cl']);
  assert.equal(e.deps.alertas.filter((a) => /armar el XML de intercambio/.test(a.asunto)).length, 1);
  const detalle = (await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } })).detalleEstado ?? '';
  assert.equal(detalle.match(/no se pudo armar/g)?.length, 1);
  assert.equal((await prisma.documento.findUniqueOrThrow({ where: { id: doc.id } })).intercambioEnviadoEl, null);
});

test('certificación: ni el receptor ni su contacto reciben nada; intercambio y PDF van a CORREO_PRUEBAS y queda anotado', async () => {
  e = await crearEscenario();
  await enDirectorio('certificacion', 'intercambio@cliente.cl'); // una casilla REAL del directorio de maullin
  await aceptadoSinEntregar('certificacion');
  const correos: Correo[] = [];
  const entregar = crearEntregar(e.deps, async (c) => void correos.push(c), 'pruebas@ejemplo.cl');
  await entregar(e.documento.id);
  await entregar(e.documento.id); // un reintento no repite la nota

  const destinos = correos.flatMap((c) => c.para);
  assert.ok(!destinos.includes('intercambio@cliente.cl'), 'no debe llegar a la casilla oficial del receptor');
  assert.ok(!destinos.includes('pagos@cliente.cl'), 'no debe llegar al contacto real');
  assert.ok(destinos.every((d) => d === 'pruebas@ejemplo.cl'));
  // Se sigue probando todo el circuito: el EnvioDTE de intercambio (con el RUT del receptor) y el PDF + XML.
  assert.equal(correos.length, 3); // intercambio + contacto, y el reintento solo repite el de contacto
  assert.equal(correos[0].adjuntos!.length, 1);
  assert.deepEqual(correos[1].adjuntos!.map((x) => x.nombre), ['33-1.pdf', '33-1.xml']);
  const doc = await prisma.documento.findUniqueOrThrow({ where: { id: e.documento.id } });
  assert.equal(doc.detalleEstado?.match(/pruebas@ejemplo\.cl/g)?.length, 1);
  assert.match(doc.detalleEstado ?? '', /certificaci/i);
});

test('certificación, receptor fuera del directorio: solo el contacto, y también a CORREO_PRUEBAS', async () => {
  e = await crearEscenario();
  await aceptadoSinEntregar('certificacion');
  const correos: Correo[] = [];
  await crearEntregar(e.deps, async (c) => void correos.push(c))(e.documento.id);
  assert.equal(correos.length, 1);
  assert.deepEqual(correos[0].para, [PRUEBAS]);
});

test('certificación sin nadie a quien entregar sigue sin enviar nada', async () => {
  e = await crearEscenario();
  await prisma.documento.update({
    where: { id: e.documento.id },
    data: { solicitud: { ...(e.documento.solicitud as object), receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' } } },
  });
  await aceptadoSinEntregar('certificacion');
  const correos: Correo[] = [];
  await crearEntregar(e.deps, async (c) => void correos.push(c))(e.documento.id);
  assert.equal(correos.length, 0);
});
