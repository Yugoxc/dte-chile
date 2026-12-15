import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodificarSet, leerSet } from '../../src/certificacion/set';
import { emitirLote, entradasDeSet } from '../../src/certificacion/emitir-lote';
import { ErrorIntercambio, armarIntercambio, escribirIntercambio, muestrasDeEnvios } from '../../src/certificacion/intercambio';
import { cargarCaf } from '../../src/emision/folios';
import { leerEnvioDte } from '../../src/recepcion/leer-envio';
import { siguienteNumero } from '../../src/recepcion/recibir';
import { aIso88591, desdeIso88591 } from '../../src/sii/codificacion';
import { validarContraXsd } from '../../src/sii/validar-xsd';
import { verificarFirmaXml } from '../../src/sii/verificar-firma';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { limpiarBd, prismaDePrueba } from '../ayudas/bd';
import { armarDte } from '../../src/sii/dte';
import { AHORA, RUT_EMPRESA, cafProveedor, caratulaPara, certProveedor, dteAjeno, entradaPara, envioAjeno, proveedor } from '../ayudas/envio-de-prueba';
import { RUT, crearEscenario, type EscenarioWorker } from '../ayudas/escenario';

const prisma = prismaDePrueba();
before(() => limpiarBd(prisma));
beforeEach(() => limpiarBd(prisma));
after(() => prisma.$disconnect());

// Quien responde somos nosotros (la empresa receptora); el certificado de prueba hace de titular.
const receptor = { rut: RUT_EMPRESA, correo: 'dte@ejemplo.cl' };
// Un recinto con ñ y tilde: si el archivo se escribiera en UTF-8 la firma dejaría de verificar al leerlo como ISO-8859-1.
const RECINTO = 'Av. Providencia 1234, Ñuñoa';

/** Contador de prueba: números conocidos para comprobar de dónde sale cada IdRespuesta/CodEnvio. */
function contador(desde = 500) {
  let n = desde;
  const pedidos: number[] = [];
  return { pedidos, siguiente: async () => { pedidos.push(n); return n++; } };
}

const envioDeDos = () => envioAjeno([dteAjeno(1, 33, 100000), dteAjeno(2, 34, 50000)]);
const base = (c = contador()) => ({ receptor, cert: certProveedor, ahora: AHORA, siguienteNumero: c.siguiente, nombreArchivo: 'EnvioSII.xml', recinto: RECINTO });
const campo = (xml: string, nombre: string): string[] => [...xml.matchAll(new RegExp(`<${nombre}>([^<]*)</${nombre}>`, 'g'))].map((m) => m[1]);

test('intercambio escribe los tres archivos en ISO-8859-1, cada uno valida contra su XSD y su firma verifica al releerlo de disco', async () => {
  const carpeta = mkdtempSync(join(tmpdir(), 'intercambio-'));
  try {
    const r = await armarIntercambio(aIso88591(envioDeDos()), base());
    assert.equal(r.envioConforme, true);
    const nombres = await escribirIntercambio(r, carpeta);
    const esperados = ['envio-recibos.xml', 'respuesta-recepcion.xml', 'resultado-dte.xml'];
    assert.deepEqual(readdirSync(carpeta).sort(), esperados);
    assert.deepEqual(nombres.sort(), esperados);

    const leer = (n: string) => desdeIso88591(readFileSync(join(carpeta, n)));
    const recepcion = leer('respuesta-recepcion.xml');
    const resultado = leer('resultado-dte.xml');
    const recibos = leer('envio-recibos.xml');
    assert.equal(validarContraXsd(recepcion, 'RespuestaEnvioDTE').ok, true, validarContraXsd(recepcion, 'RespuestaEnvioDTE').errores.join('|'));
    assert.equal(validarContraXsd(resultado, 'RespuestaEnvioDTE').ok, true, validarContraXsd(resultado, 'RespuestaEnvioDTE').errores.join('|'));
    assert.equal(validarContraXsd(recibos, 'EnvioRecibos').ok, true, validarContraXsd(recibos, 'EnvioRecibos').errores.join('|'));
    assert.equal(verificarFirmaXml(recepcion, 'Resultado'), true);
    assert.equal(verificarFirmaXml(resultado, 'Resultado'), true);
    assert.equal(verificarFirmaXml(recibos, 'SetRecibos'), true);
    for (const n of ['Recibo1', 'Recibo2']) assert.equal(verificarFirmaXml(recibos, n), true, n);
    assert.ok(recibos.includes(`<Recinto>${RECINTO}</Recinto>`), 'el recinto con ñ llegó intacto');

    // Todo aceptado: recepción 0 por DTE y estado 0 en el resultado comercial.
    assert.deepEqual(campo(recepcion, 'EstadoRecepDTE'), ['0', '0']);
    assert.deepEqual(campo(resultado, 'EstadoDTE'), ['0', '0']);
    assert.deepEqual(campo(recibos, 'Folio'), ['1', '2']);
  } finally {
    rmSync(carpeta, { recursive: true, force: true });
  }
});

test('los números de la respuesta salen del contador: IdRespuesta distintos y el CodEnvio del acuse se repite en cada ResultadoDTE', async () => {
  const c = contador(700);
  const r = await armarIntercambio(aIso88591(envioDeDos()), base(c));
  const xml = (n: string) => r.archivos.find((a) => a.nombre === n)!.xml;
  const recepcion = xml('respuesta-recepcion.xml');
  const resultado = xml('resultado-dte.xml');
  const [idRecep] = campo(recepcion, 'IdRespuesta');
  const [idResultado] = campo(resultado, 'IdRespuesta');
  const [codEnvio] = campo(recepcion, 'CodEnvio');
  assert.ok(new Set(c.pedidos).size === c.pedidos.length && c.pedidos.length === 3, `tres números distintos: ${c.pedidos}`);
  assert.deepEqual(c.pedidos, [700, 701, 702]);
  assert.equal(idRecep, '700');
  assert.equal(codEnvio, '701');
  assert.equal(idResultado, '702');
  assert.deepEqual(campo(resultado, 'CodEnvio'), ['701', '701'], 'el resultado cita el CodEnvio del acuse');
  // No es el valor por defecto (segundos desde 1970).
  assert.notEqual(idRecep, String(Math.floor(AHORA.getTime() / 1000)));
});

test('--rechazar deja ese DTE con estado 2 en el resultado, sin recibo, y el otro sigue aceptado', async () => {
  const r = await armarIntercambio(aIso88591(envioDeDos()), { ...base(), rechazar: ['2'] });
  const resultado = r.archivos.find((a) => a.nombre === 'resultado-dte.xml')!.xml;
  const recibos = r.archivos.find((a) => a.nombre === 'envio-recibos.xml')!.xml;
  assert.deepEqual(campo(resultado, 'Folio'), ['1', '2']);
  assert.deepEqual(campo(resultado, 'EstadoDTE'), ['0', '2']);
  assert.equal(validarContraXsd(resultado, 'RespuestaEnvioDTE').ok, true);
  assert.deepEqual(campo(recibos, 'Folio'), ['1'], 'un DTE rechazado no se recibe: sin recibo de mercaderías');
  assert.equal(validarContraXsd(recibos, 'EnvioRecibos').ok, true);
  assert.deepEqual(r.resumen.map((x) => [x.tipo, x.folio, x.estado]), [[33, 1, 0], [34, 2, 2]]);
});

test('--rechazar acepta tipo:folio y falla si el folio no está en el envío (un error de tipeo no puede pasar por «todo aceptado»)', async () => {
  const r = await armarIntercambio(aIso88591(envioDeDos()), { ...base(), rechazar: ['33:1'] });
  assert.deepEqual(campo(r.archivos.find((a) => a.nombre === 'resultado-dte.xml')!.xml, 'EstadoDTE'), ['2', '0']);
  await assert.rejects(armarIntercambio(aIso88591(envioDeDos()), { ...base(), rechazar: ['99'] }), (e: Error) => e instanceof ErrorIntercambio && /99/.test(e.message));
  await assert.rejects(armarIntercambio(aIso88591(envioDeDos()), { ...base(), rechazar: ['34:1'] }), ErrorIntercambio);
  await assert.rejects(armarIntercambio(aIso88591(envioDeDos()), { ...base(), rechazar: ['abc'] }), ErrorIntercambio);
});

test('si todos los DTE se rechazan no hay envío de recibos (el SII no lo admite vacío) y el resto sale igual', async () => {
  const r = await armarIntercambio(aIso88591(envioDeDos()), { ...base(), rechazar: ['1', '2'] });
  assert.deepEqual(r.archivos.map((a) => a.nombre).sort(), ['respuesta-recepcion.xml', 'resultado-dte.xml']);
  assert.deepEqual(campo(r.archivos.find((a) => a.nombre === 'resultado-dte.xml')!.xml, 'EstadoDTE'), ['2', '2']);
});

test('un envío que no es para nosotros solo recibe el acuse con el motivo; no se arma resultado ni recibos', async () => {
  const ajeno = envioAjeno([dteAjeno(1)], caratulaPara({ rutReceptor: '76111111-1' }));
  const r = await armarIntercambio(aIso88591(ajeno), base());
  assert.equal(r.envioConforme, false);
  assert.deepEqual(r.archivos.map((a) => a.nombre), ['respuesta-recepcion.xml']);
  assert.deepEqual(campo(r.archivos[0].xml, 'EstadoRecepEnv'), ['3']);
  assert.match(r.motivo ?? '', /receptor/i);
});

test('un envío con un DTE alterado se rechaza entero (firma del set): solo el acuse, con el motivo', async () => {
  const envio = envioDeDos().replace('<MntTotal>119000</MntTotal>', '<MntTotal>118000</MntTotal>');
  const r = await armarIntercambio(aIso88591(envio), base());
  assert.equal(r.envioConforme, false);
  assert.deepEqual(r.archivos.map((a) => a.nombre), ['respuesta-recepcion.xml']);
  assert.match(r.motivo ?? '', /firma/i);
});

test('un DTE dirigido a otro receptor (código de recepción 3) no entra al resultado ni a los recibos, pero se informa', async () => {
  const ajenoAOtro = armarDte({ ...entradaPara(33), receptor: { ...entradaPara(33).receptor, rut: '76111111-1' } }, proveedor, 2, cafProveedor(33), certProveedor, AHORA);
  const r = await armarIntercambio(aIso88591(envioAjeno([dteAjeno(1, 33), ajenoAOtro])), base());
  assert.equal(r.envioConforme, true);
  assert.deepEqual(r.resumen.map((x) => [x.folio, x.recepcion, x.estado]), [[1, 0, 0], [2, 3, null]]);
  assert.deepEqual(campo(r.archivos.find((a) => a.nombre === 'resultado-dte.xml')!.xml, 'Folio'), ['1']);
  assert.deepEqual(campo(r.archivos.find((a) => a.nombre === 'envio-recibos.xml')!.xml, 'Folio'), ['1']);
  assert.ok(r.advertencias.some((a) => /folio 2/i.test(a)), r.advertencias.join('|'));
});

test('--rechazar con un folio sin tipo que calza con más de un DTE (33-1 y 61-1) falla pidiendo <tipo>:<folio>', async () => {
  const nc = armarDte(
    { ...entradaPara(33), tipo: 61, referencias: [{ tipoDoc: 33, folio: '1', fecha: '2026-12-06', razon: 'Anula factura', codigo: 1 }] },
    proveedor, 1, cafProveedor(61), certProveedor, AHORA,
  );
  const envio = aIso88591(envioAjeno([dteAjeno(1, 33), nc]));
  await assert.rejects(armarIntercambio(envio, { ...base(), rechazar: ['1'] }), (e: Error) => e instanceof ErrorIntercambio && /33-1/.test(e.message) && /61-1/.test(e.message) && /<tipo>:<folio>/.test(e.message));
  // Con el tipo se rechaza solo ese DTE: la nota queda aceptada.
  const r = await armarIntercambio(envio, { ...base(), rechazar: ['61:1'] });
  assert.deepEqual(r.resumen.map((x) => [x.tipo, x.folio, x.estado]), [[33, 1, 0], [61, 1, 2]]);
});

test('--rechazar sobre un DTE que no se recibió (código ≠ 0) avisa que el rechazo no se pudo aplicar, no lo descarta en silencio', async () => {
  const ajenoAOtro = armarDte({ ...entradaPara(33), receptor: { ...entradaPara(33).receptor, rut: '76111111-1' } }, proveedor, 2, cafProveedor(33), certProveedor, AHORA);
  const r = await armarIntercambio(aIso88591(envioAjeno([dteAjeno(1, 33), ajenoAOtro])), { ...base(), rechazar: ['2'] });
  assert.ok(r.advertencias.some((a) => /rechazar/i.test(a) && /folio 2/.test(a)), r.advertencias.join('|'));
  assert.equal(r.resumen[1].estado, null);
});

test('con la base real: el contador de intercambio es la secuencia RespuestaIntercambioSeq (creciente, sin repetir)', async () => {
  const a = await siguienteNumero(prisma);
  const b = await siguienteNumero(prisma);
  assert.ok(b > a);
  const r = await armarIntercambio(aIso88591(envioDeDos()), { ...base(), siguienteNumero: () => siguienteNumero(prisma) });
  const ids = r.archivos.flatMap((x) => campo(x.xml, 'IdRespuesta')).map(Number);
  assert.ok(ids.every((n) => n > b), ids.join(','));
  assert.equal(new Set(ids).size, ids.length);
});

// ---- Muestras impresas ----

const texto = decodificarSet(readFileSync(new URL('../fixtures/certificacion/set-basico.txt', import.meta.url)));
let e: EscenarioWorker;
after(() => e?.deps.prisma.$disconnect());

async function loteEmitido() {
  e = await crearEscenario({ folios: null });
  for (const tipo of [33, 61] as const) {
    await cargarCaf(e.deps.prisma, e.empresa, crearCafDePrueba({ rut: RUT, tipo, desde: 1, hasta: 50 }), e.deps.llaveMaestra, 'certificacion', { alertar: e.deps.alertar, umbral: 0 });
  }
  const { setId, entradas } = entradasDeSet(leerSet(texto, { fechaEmision: '2026-12-06' }));
  return emitirLote(e.deps, e.empresa, entradas, { setId });
}

const paginas = (pdf: Buffer) => (pdf.toString('latin1').match(/\/Type \/Page(?![s\w])/g) ?? []).length;

test('muestras: un PDF por trackId con una página por copia (tributaria y cedible en 33, solo tributaria en 61)', async () => {
  const lote = await loteEmitido();
  const pdf = await muestrasDeEnvios(e.deps, [lote.trackId]);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  // set básico: 2 facturas (33: 2 copias cada una) + 2 notas de crédito (61: 1 copia cada una).
  assert.equal(paginas(pdf), 2 * 2 + 2 * 1);
});

test('muestras: trackId desconocido o de otro ambiente falla con un mensaje claro; dos veces el mismo no duplica páginas', async () => {
  const lote = await loteEmitido();
  await assert.rejects(muestrasDeEnvios(e.deps, ['999999']), /999999/);
  assert.equal(paginas(await muestrasDeEnvios(e.deps, [lote.trackId, lote.trackId])), 6);
});

test('leerEnvioDte del envío guardado coincide con lo que muestras imprime (mismos folios)', async () => {
  const lote = await loteEmitido();
  const doc = await e.deps.prisma.documento.findFirstOrThrow({ where: { folio: 1, tipo: 33 } });
  const guardado = await e.deps.almacen.leer(doc.xmlClave!);
  assert.deepEqual(leerEnvioDte(guardado!).dtes.map((d) => [d.tipo, d.folio]), lote.documentos.map((d) => [d.tipo, d.folio]));
});

// El set de intercambio del SII (visto en certificación) trae DTE bien firmados cuyo timbre no verifica contra su propio DD.
// Se imita timbrando con la llave privada de OTRO CAF: el DD lleva un RSAPK que no es el par de quien firmó el FRMT,
// y la firma del DTE (que cubre el timbre ya armado) sigue siendo válida.
function dteConTimbreQueNoVerifica(folio: number): string {
  const caf = cafProveedor(33);
  const cafCruzado = { ...caf, llavePrivadaPem: cafProveedor(33).llavePrivadaPem };
  return armarDte(entradaPara(33, 100000), proveedor, folio, cafCruzado, certProveedor, AHORA);
}

test('intercambio: un DTE con timbre que no verifica no se recibe, salvo con ignorarTimbre (set de intercambio del SII)', async () => {
  const envio = aIso88591(envioAjeno([dteConTimbreQueNoVerifica(7)]));
  const estricto = await armarIntercambio(envio, base());
  assert.deepEqual(estricto.resumen.map((d) => d.recepcion), [99]);
  assert.equal(estricto.archivos.length, 1);

  const sinTimbre = await armarIntercambio(envio, { ...base(), ignorarTimbre: true });
  assert.deepEqual(sinTimbre.resumen.map((d) => [d.recepcion, d.estado]), [[0, 0]]);
  assert.deepEqual(sinTimbre.archivos.map((a) => a.nombre).sort(), ['envio-recibos.xml', 'respuesta-recepcion.xml', 'resultado-dte.xml']);
});
