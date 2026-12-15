import { test } from 'node:test';
import assert from 'node:assert/strict';
import { armarLibro, type DetalleLibro } from '../../src/certificacion/libros';
import { leerEnvioDte } from '../../src/recepcion/leer-envio';
import { armarEnvioRecibos, armarRespuestaRecepcion, armarResultadoDte } from '../../src/recepcion/respuestas';
import { aIso88591 } from '../../src/sii/codificacion';
import { armarDte } from '../../src/sii/dte';
import { armarEnvio, leerEnvioPropio } from '../../src/sii/envio';
import { validarContraXsd } from '../../src/sii/validar-xsd';
import { verificarFirmaXml, verificarTed } from '../../src/sii/verificar-firma';
import { asegurarLineasCortas, lineaMasLarga } from '../../src/sii/xml';
import { AHORA, RUT_EMPRESA, caratulaPara, cafProveedor, certProveedor, dtesAjenos, entradaPara, proveedor } from '../ayudas/envio-de-prueba';

// El SII rechazó los EnvioDTE de certificación con «RSC – Rechazado por Error en Schema, (ENV-3-0) CHR-00002: Line too long
// (4090)»: todo el XML iba en una sola línea. Estas pruebas fijan que (1) ninguna línea pasa de 4000, (2) los saltos están
// antes de cada firma, así que todas verifican sobre el XML FINAL, y (3) el timbre queda byte a byte como antes.

// Muchos ítems de nombre largo: el caso que más ensancha el XML.
const dteGrande = (folio: number) => {
  const e = entradaPara(33);
  e.items = Array.from({ length: 40 }, (_, i) => ({ nombre: `Servicio de soporte mensual numero ${i + 1} con descripcion larga`, cantidad: 2, precioUnitario: 1000 + i }));
  return armarDte(e, proveedor, folio, cafProveedor(33), certProveedor, AHORA);
};

const caratula = { ...caratulaPara(), rutReceptor: '60803000-K' as const };
const enviosDePrueba = () => [...dtesAjenos(3), dteGrande(50)];

test('el EnvioDTE completo (varios DTE, uno con 40 ítems) no tiene ninguna línea de más de 4000 caracteres y pasa el XSD', () => {
  const envio = armarEnvio(enviosDePrueba(), caratula, certProveedor, AHORA);
  const max = lineaMasLarga(envio);
  console.log(`línea más larga del EnvioDTE de prueba: ${max} caracteres`);
  assert.ok(max <= 4000, `línea de ${max} caracteres`);
  assert.doesNotThrow(() => asegurarLineasCortas(envio));
  assert.deepEqual(validarContraXsd(envio, 'EnvioDTE'), { ok: true, errores: [] });
});

test('sobre el XML FINAL del EnvioDTE verifican la firma de SetDoc, la de cada Documento y cada timbre', () => {
  const envio = armarEnvio(enviosDePrueba(), caratula, certProveedor, AHORA);
  assert.equal(verificarFirmaXml(envio, 'SetDoc'), true);
  for (const id of ['T33F1', 'T33F2', 'T33F3', 'T33F50']) assert.equal(verificarFirmaXml(envio, id), true, id);
  const leido = leerEnvioDte(aIso88591(envio));
  assert.equal(leido.esquemaOk, true);
  assert.equal(leido.firmaSetOk, true);
  assert.equal(leido.dtes.length, 4);
  for (const d of leido.dtes) assert.equal(d.firmaOk && d.tedOk, true);
  // Y un cambio sigue rompiendo la firma (los saltos no la vuelven laxa).
  assert.equal(verificarFirmaXml(envio.replace('<NroResol>80</NroResol>', '<NroResol>81</NroResol>'), 'SetDoc'), false);
});

test('el <TED> queda en una sola línea, sin saltos, y su firma (FRMT) sigue válida', () => {
  const dte = dteGrande(7);
  const ted = /<TED version="1\.0">[\s\S]*?<\/TED>/.exec(dte)![0];
  assert.ok(!ted.includes('\n'), 'el TED no lleva saltos');
  assert.ok(ted.includes('</DD><FRMT algoritmo="SHA1withRSA">'));
  assert.equal(verificarTed(dte), true);
  const envio = armarEnvio([dte], caratula, certProveedor, AHORA);
  assert.ok(envio.includes(ted), 'el TED va intacto dentro del sobre');
  assert.equal(leerEnvioDte(aIso88591(envio)).dtes[0].tedOk, true);
});

test('los saltos solo van entre etiquetas y la firma del DTE queda formateada fuera de SignedInfo', () => {
  const dte = dteGrande(8);
  const sinBase64 = dte.replace(/<(X509Certificate|Modulus|SignatureValue)>[^<]*</g, '<$1><');
  assert.ok(!/[^>]\n|\n[^<]/.test(sinBase64), 'todo salto va entre una etiqueta y la siguiente (salvo el base64 envuelto)');
  const signedInfo = /<SignedInfo>[\s\S]*?<\/SignedInfo>/.exec(dte)![0];
  assert.ok(!signedInfo.includes('\n'), 'SignedInfo sin saltos');
  assert.match(dte, /<\/Documento>\n<Signature xmlns="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#">\n<SignedInfo>/);
  assert.match(dte, /<\/SignedInfo>\n<SignatureValue>/);
  assert.match(dte, /<X509Certificate>[A-Za-z0-9+/=\n]+<\/X509Certificate>/);
  for (const l of /<X509Certificate>([\s\S]*?)<\/X509Certificate>/.exec(dte)![1].split('\n')) assert.ok(l.length <= 76);
  assert.ok(dte.endsWith('</Signature>\n</DTE>'));
});

test('leerEnvioPropio sigue sacando los DTE del envío con saltos y se puede rearmar el envío', () => {
  const envio = armarEnvio(enviosDePrueba(), caratula, certProveedor, AHORA);
  const { dtes, fechaResolucion, numeroResolucion } = leerEnvioPropio(envio);
  assert.equal(dtes.length, 4);
  assert.equal(fechaResolucion, '2020-01-01');
  assert.equal(numeroResolucion, 80);
  const rearmado = armarEnvio(dtes, { ...caratula, rutReceptor: RUT_EMPRESA }, certProveedor, AHORA);
  assert.equal(verificarFirmaXml(rearmado, 'SetDoc'), true);
  assert.equal(verificarFirmaXml(rearmado, 'T33F50'), true);
  assert.ok(leerEnvioDte(aIso88591(rearmado)).dtes.every((d) => d.tedOk && d.firmaOk));
  assert.doesNotThrow(() => asegurarLineasCortas(rearmado));
});

test('un libro de ventas con muchos documentos no pasa de 4000 por línea y su firma verifica', () => {
  const docs: DetalleLibro[] = Array.from({ length: 80 }, (_, i) => ({
    tipoDoc: 33, nroDoc: i + 1, tasaImp: 19, fchDoc: '2026-12-06', rutDoc: '76123456-0', rznSoc: 'Cliente Ñandú SpA', mntNeto: 100000, mntIva: 19000, mntTotal: 119000,
  }));
  const xml = armarLibro('VENTA', '2026-12', docs, certProveedor, { empresa: { rut: '76222222-1', resolucionNumero: 0, resolucionFecha: '2026-12-01' }, folioNotificacion: 1, ahora: AHORA });
  assert.ok(lineaMasLarga(xml) <= 4000);
  assert.equal(verificarFirmaXml(xml, 'LibroVentas'), true);
  assert.deepEqual(validarContraXsd(xml, 'LibroCompraVenta'), { ok: true, errores: [] });
});

test('RespuestaDTE, Resultado y EnvioRecibos: líneas cortas y todas las firmas verifican sobre el XML final', () => {
  const envio = leerEnvioDte(aIso88591(armarEnvio(dtesAjenos(3), caratulaPara(), certProveedor, AHORA)));
  const receptor = { rut: RUT_EMPRESA, correo: 'dte@ejemplo.cl' };
  const recepcion = armarRespuestaRecepcion(envio, receptor, certProveedor, AHORA, 'envio.xml', () => false);
  const resultado = armarResultadoDte(envio.dtes.map((dte) => ({ dte, estado: 0 as const, glosa: 'Aceptado' })), receptor, certProveedor, AHORA);
  const recibos = armarEnvioRecibos(envio.dtes, receptor, certProveedor, AHORA, 'Bodega');
  for (const x of [recepcion, resultado, recibos]) assert.ok(lineaMasLarga(x) <= 4000);
  assert.equal(verificarFirmaXml(recepcion, 'Resultado'), true);
  assert.equal(verificarFirmaXml(resultado, 'Resultado'), true);
  for (const id of ['Recibo1', 'Recibo2', 'Recibo3', 'SetRecibos']) assert.equal(verificarFirmaXml(recibos, id), true, id);
  // Cada Recibo conserva sus xmlns tal como se firmó (el SII lo verifica con las declaraciones que trae).
  assert.equal(recibos.match(/<Recibo xmlns="http:\/\/www\.sii\.cl\/SiiDte" xmlns:xsi="http:\/\/www\.w3\.org\/2001\/XMLSchema-instance" version="1\.0">\n<DocumentoRecibo ID="Recibo\d">/g)?.length, 3);
  assert.deepEqual(validarContraXsd(recibos, 'EnvioRecibos').errores, []);
});

test('asegurarLineasCortas rechaza una línea de más de 4000 caracteres y acepta una de justo 4000', () => {
  assert.throws(() => asegurarLineasCortas(`<a>${'x'.repeat(4000)}</a>`), /línea de 4007 caracteres/);
  assert.doesNotThrow(() => asegurarLineasCortas(`${'x'.repeat(4000)}\n${'y'.repeat(10)}`));
  assert.equal(lineaMasLarga('a\nbcd\nef'), 3);
});
