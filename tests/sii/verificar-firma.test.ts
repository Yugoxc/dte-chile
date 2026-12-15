import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verificarFirmaXml, verificarTed } from '../../src/sii/verificar-firma';
import { createSign } from 'node:crypto';
import { firmarReferencia, firmarDocumentoCompleto } from '../../src/sii/firma';
import { generarTed } from '../../src/sii/ted';
import { AHORA, RUT_PROVEEDOR, RUT_EMPRESA, cafProveedor, certProveedor, dteAjeno } from '../ayudas/envio-de-prueba';

const dte = '<DTE version="1.0"><Documento ID="T33F1"><Encabezado>hola ñandú</Encabezado></Documento></DTE>';

test('verifica una firma con el certificado de su propio KeyInfo (sin pasarle ninguna llave)', () => {
  const f = firmarReferencia(dte, 'T33F1', certProveedor);
  assert.equal(verificarFirmaXml(f, 'T33F1'), true);
});

test('un cambio en lo firmado la invalida', () => {
  const f = firmarReferencia(dte, 'T33F1', certProveedor);
  assert.equal(verificarFirmaXml(f.replace('hola', 'adiós'), 'T33F1'), false);
});

test('una referencia que no existe o sin Signature da false, no una excepción', () => {
  const f = firmarReferencia(dte, 'T33F1', certProveedor);
  assert.equal(verificarFirmaXml(f, 'T33F9'), false);
  assert.equal(verificarFirmaXml(dte, 'T33F1'), false);
  assert.equal(verificarFirmaXml('<a><b', 'x'), false);
});

test('con idReferencia vacío verifica la firma del documento completo (URI="")', () => {
  const f = firmarDocumentoCompleto('<getToken><item><Semilla>123</Semilla></item></getToken>', certProveedor);
  assert.equal(verificarFirmaXml(f, ''), true);
  assert.equal(verificarFirmaXml(f.replace('123', '124'), ''), false);
  assert.equal(verificarFirmaXml(f, 'T33F1'), false);
});

test('una Signature sin certificado en el KeyInfo no se puede verificar: false', () => {
  const f = firmarReferencia(dte, 'T33F1', certProveedor).replace(/<X509Data>[\s\S]*<\/X509Data>/, '');
  assert.equal(verificarFirmaXml(f, 'T33F1'), false);
});

test('una firma válida de otro elemento no sirve para el ID pedido', () => {
  const dos = '<R><A ID="uno">a</A><B ID="dos">b</B></R>';
  const f = firmarReferencia(dos, 'uno', certProveedor);
  assert.equal(verificarFirmaXml(f, 'uno'), true);
  assert.equal(verificarFirmaXml(f, 'dos'), false);
});

test('un ID repetido en el documento hace fallar la verificación aunque la firma original sea válida', () => {
  const f = firmarReferencia('<R><A ID="uno">a</A></R>', 'uno', certProveedor);
  assert.equal(verificarFirmaXml(f, 'uno'), true);
  assert.equal(verificarFirmaXml(f.replace('</R>', '<C ID="uno">intruso</C></R>'), 'uno'), false);
});

const ddDe = (ted: string) => /<DD>[\s\S]*<\/DD>/.exec(ted)![0];
const tedDe = (monto = 119000) =>
  generarTed({ rutEmisor: RUT_PROVEEDOR, tipo: 33, folio: 1, fechaEmision: '2026-12-06', rutReceptor: RUT_EMPRESA, razonSocialReceptor: 'Cliente Ñandú', montoTotal: monto, primerItem: 'Ítem', timbradoEl: AHORA }, cafProveedor(33));

test('verificarTed: el FRMT verifica con la llave pública del CAF que trae el propio DD', () => {
  const ted = tedDe();
  assert.equal(verificarTed(`<DTE><Documento>${ted}</Documento></DTE>`), true);
  assert.equal(verificarTed(dteAjeno(3)), true);
});

test('verificarTed: cualquier cambio en el DD lo invalida', () => {
  const ted = tedDe();
  assert.equal(verificarTed(ted.replace('<MNT>119000</MNT>', '<MNT>119001</MNT>')), false);
  assert.equal(verificarTed(ted.replace('<RR>', '<RR>9')), false);
});

test('verificarTed: un DD firmado con la llave de OTRO CAF no verifica contra el CAF que declara', () => {
  const a = tedDe();
  const otro = tedDe();
  // Mismo contenido, pero el FRMT de «otro» (otra llave RSA) bajo el DD (y CAF) de «a».
  const frmtOtro = /<FRMT[^>]*>[^<]+<\/FRMT>/.exec(otro)![0];
  const frmtA = /<FRMT[^>]*>[^<]+<\/FRMT>/.exec(a)![0];
  assert.equal(verificarTed(a.replace(frmtA, frmtOtro)), false);
});

test('verificarTed: tolera espacios y saltos de línea entre etiquetas (el SII firma el DD aplanado)', () => {
  const ted = tedDe();
  const dd = ddDe(ted);
  const bonito = ted.replace(dd, dd.replace(/></g, '>\n  <'));
  assert.notEqual(bonito, ted);
  assert.equal(verificarTed(bonito), true);
});

test('verificarTed: sin TED, sin CAF o con basura es false, nunca una excepción', () => {
  assert.equal(verificarTed('<DTE/>'), false);
  assert.equal(verificarTed('<TED><DD><RE>1-9</RE></DD><FRMT>AAAA</FRMT></TED>'), false);
  assert.equal(verificarTed(''), false);
  const ted = tedDe();
  assert.equal(verificarTed(ted.replace(/<FRMT[^>]*>[^<]+/, '<FRMT algoritmo="SHA1withRSA">no-es-base64-ni-firma')), false);
});

test('verificarTed: una copia genuina del TED en un comentario no salva a un TED corrupto', () => {
  const ted = tedDe();
  const corrupto = ted.replace('<MNT>119000</MNT>', '<MNT>118000</MNT>');
  assert.equal(verificarTed(`<DTE><Documento><!-- ${ted} -->${corrupto}</Documento></DTE>`), false);
  assert.equal(verificarTed(`<DTE><Documento>${ted}</Documento></DTE>`), true);
});

test('verificarTed: dos TED en el mismo documento son ambiguos: false', () => {
  const ted = tedDe();
  assert.equal(verificarTed(`<DTE><Documento>${ted}${ted}</Documento></DTE>`), false);
});

test('verificarTed: recupera los bytes firmados aunque el emisor escribiera comillas como &quot;', () => {
  const caf = cafProveedor(33);
  const base = generarTed({ rutEmisor: RUT_PROVEEDOR, tipo: 33, folio: 1, fechaEmision: '2026-12-06', rutReceptor: RUT_EMPRESA, razonSocialReceptor: 'Cliente XQX', montoTotal: 1000, primerItem: 'Ítem', timbradoEl: AHORA }, caf);
  const dd = /<DD>[\s\S]*<\/DD>/.exec(base)![0].replace('<RSR>Cliente XQX</RSR>', '<RSR>Cliente &quot;X&quot;</RSR>');
  const firma = createSign('sha1').update(Buffer.from(dd, 'latin1')).sign(caf.llavePrivadaPem, 'base64');
  const ted = `<TED version="1.0">${dd}<FRMT algoritmo="SHA1withRSA">${firma}</FRMT></TED>`;
  assert.equal(verificarTed(ted), true);
  assert.equal(verificarTed(ted.replace('&quot;X&quot;', '&quot;Y&quot;')), false);
});
