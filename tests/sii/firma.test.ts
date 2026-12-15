import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { firmarReferencia, firmarDocumentoCompleto } from '../../src/sii/firma';
import { aIso88591, desdeIso88591, esRepresentableEnIso88591 } from '../../src/sii/codificacion';
import { leerPfx } from '../../src/sii/certificado';
import { crearPfxDePrueba } from '../ayudas/pfx-de-prueba';

const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
const cert = leerPfx(pfx, clave);

const dte = '<DTE version="1.0"><Documento ID="T33F1"><Encabezado>hola ñandú</Encabezado></Documento></DTE>';

function verificar(xml: string): boolean {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const sig = doc.getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')[0];
  const v = new SignedXml({ publicCert: cert.certificadoPem });
  v.loadSignature(sig);
  return v.checkSignature(xml);
}

test('la firma usa rsa-sha1, sha1 y C14N 1.0', () => {
  const f = firmarReferencia(dte, 'T33F1', cert);
  assert.match(f, /SignatureMethod Algorithm="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#rsa-sha1"/);
  assert.match(f, /DigestMethod Algorithm="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#sha1"/);
  assert.match(f, /CanonicalizationMethod Algorithm="http:\/\/www\.w3\.org\/TR\/2001\/REC-xml-c14n-20010315"/);
  assert.match(f, /<Reference URI="#T33F1">/);
});

const C14N_URI = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
const ENV_URI = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const transforms = (xml: string): string[] => [...xml.matchAll(/<Transform Algorithm="([^"]+)"\/>/g)].map((m) => m[1]);
const digest = (xml: string): string => /<DigestValue>([^<]+)<\/DigestValue>/.exec(xml)![1];

test('transformacion por defecto: la Reference lleva solo la de C14N', () => {
  assert.deepEqual(transforms(firmarReferencia(dte, 'T33F1', cert)), [C14N_URI]);
  assert.deepEqual(transforms(firmarReferencia(dte, 'T33F1', cert, { transformacion: 'c14n' })), [C14N_URI]);
});

test("transformacion 'enveloped': la Reference lleva EXACTAMENTE un Transform enveloped-signature, la firma verifica y el formato sigue igual", () => {
  const f = firmarReferencia(dte, 'T33F1', cert, { transformacion: 'enveloped' });
  assert.deepEqual(transforms(f), [ENV_URI]);
  assert.match(f, /CanonicalizationMethod Algorithm="http:\/\/www\.w3\.org\/TR\/2001\/REC-xml-c14n-20010315"/);
  assert.match(f, /SignatureMethod Algorithm="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#rsa-sha1"/);
  assert.match(f, /DigestMethod Algorithm="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#sha1"/);
  assert.match(f, /<\/Documento>\n<Signature xmlns="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#">/);
  assert.equal(verificar(f), true);
  assert.equal(verificar(f.replace('hola', 'adiós')), false);
});

test("el DigestValue es idéntico con 'c14n' y con 'enveloped' (SHA1 del C14N 1.0 inclusivo del elemento)", () => {
  for (const xml of [dte, '<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">\n<Documento ID="T33F1">\n<A b="2"   a="1"><B/>ñ &amp; é</A>\n</Documento>\n</DTE>']) {
    assert.equal(digest(firmarReferencia(xml, 'T33F1', cert, { transformacion: 'enveloped' })), digest(firmarReferencia(xml, 'T33F1', cert, { transformacion: 'c14n' })));
  }
});

test('KeyInfo trae RSAKeyValue y X509Certificate', () => {
  const f = firmarReferencia(dte, 'T33F1', cert);
  // Los base64 van envueltos a 76 caracteres por línea (el SII rechaza líneas largas): se comparan sin los saltos.
  const sinSaltos = f.replace(/\n/g, '');
  assert.ok(sinSaltos.includes(`<Modulus>${cert.modulo}</Modulus>`));
  assert.ok(f.includes('<Exponent>AQAB</Exponent>'));
  assert.ok(sinSaltos.includes(`<X509Certificate>${cert.certificadoBase64}</X509Certificate>`));
  assert.ok(f.split('\n').every((l) => l.length < 1000), 'ninguna línea larga');
});

test('xml-crypto verifica la firma y un cambio la invalida', () => {
  const f = firmarReferencia(dte, 'T33F1', cert);
  assert.equal(verificar(f), true);
  assert.equal(verificar(f.replace('hola', 'adiós')), false);
});

test('la Signature queda justo después del elemento firmado, dentro de DTE', () => {
  const f = firmarReferencia(dte, 'T33F1', cert);
  assert.match(f, /<\/Documento>\n<Signature xmlns="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#">/);
  assert.ok(f.endsWith('</Signature>\n</DTE>'));
});

test('firmarDocumentoCompleto usa URI="" y verifica', () => {
  const f = firmarDocumentoCompleto('<getToken><item><Semilla>123</Semilla></item></getToken>', cert);
  assert.match(f, /<Reference URI="">/);
  assert.match(f, /enveloped-signature/);
  assert.equal(verificar(f), true);
});

test('codificación ISO-8859-1', () => {
  assert.equal(esRepresentableEnIso88591('Peñalolén'), true);
  assert.equal(esRepresentableEnIso88591('😀'), false);
  assert.equal(esRepresentableEnIso88591('“comillas”'), false);
  const b = aIso88591('Ñuñoa');
  assert.equal(b[0], 0xd1);
  assert.equal(desdeIso88591(b), 'Ñuñoa');
  assert.throws(() => aIso88591('hola 😀'));
});
