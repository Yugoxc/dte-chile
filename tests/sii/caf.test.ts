import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, createVerify } from 'node:crypto';
import { leerCaf, ErrorCaf } from '../../src/sii/caf';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';

test('leerCaf extrae rango, tipo, RUT y llaves', () => {
  const caf = leerCaf(crearCafDePrueba({ rut: '76222222-1', tipo: 33, desde: 1, hasta: 50, razonSocial: 'Empresa de Prueba SpA' }));
  assert.equal(caf.rutEmisor, '76222222-1');
  assert.equal(caf.tipo, 33);
  assert.equal(caf.desde, 1);
  assert.equal(caf.hasta, 50);
  assert.equal(caf.autorizadoEl, '2026-12-01');
  assert.equal(caf.razonSocial, 'Empresa de Prueba SpA');
  assert.match(caf.nodoCafXml, /^<CAF version="1\.0"><DA><RE>76222222-1<\/RE>/);
  assert.ok(caf.nodoCafXml.endsWith('</CAF>'));
  assert.ok(!caf.nodoCafXml.includes('RSASK'), 'el nodo CAF no incluye la llave privada');
  // Las llaves del CAF son un par: lo firmado con la privada verifica con la pública.
  const firma = createSign('sha1').update('prueba').sign(caf.llavePrivadaPem);
  assert.equal(createVerify('sha1').update('prueba').verify(caf.llavePublicaPem, firma), true);
});

test('un archivo que no es CAF o con llaves cruzadas se rechaza', () => {
  assert.throws(() => leerCaf('<hola/>'), ErrorCaf);
  const a = crearCafDePrueba({ rut: '76222222-1', tipo: 33, desde: 1, hasta: 5 });
  const b = crearCafDePrueba({ rut: '76222222-1', tipo: 33, desde: 1, hasta: 5 });
  const pubDeB = /<RSAPUBK>[\s\S]*<\/RSAPUBK>/.exec(b)![0];
  assert.throws(() => leerCaf(a.replace(/<RSAPUBK>[\s\S]*<\/RSAPUBK>/, pubDeB)), /no corresponde/);
});

test('rango inválido se rechaza', () => {
  assert.throws(() => leerCaf(crearCafDePrueba({ rut: '76222222-1', tipo: 33, desde: 10, hasta: 5 })), /rango/);
});
