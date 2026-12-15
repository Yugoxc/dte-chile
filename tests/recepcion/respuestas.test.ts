import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leerEnvioDte, type EnvioLeido } from '../../src/recepcion/leer-envio';
import {
  armarEnvioRecibos,
  armarRespuestaRecepcion,
  armarResultadoDte,
  claveDte,
  codigoRecepcion,
  DECLARACION_LEY_19983,
} from '../../src/recepcion/respuestas';
import { aIso88591 } from '../../src/sii/codificacion';
import { validarContraXsd } from '../../src/sii/validar-xsd';
import { verificarFirmaXml } from '../../src/sii/verificar-firma';
import { AHORA, RUT_PROVEEDOR, RUT_EMPRESA, caratulaPara, certProveedor, dteAjeno, envioAjeno } from '../ayudas/envio-de-prueba';

// Quien responde somos nosotros (la empresa receptora); el certificado de prueba hace de titular.
const receptor = { rut: RUT_EMPRESA, correo: 'dte@ejemplo.cl' };
const nadaRecibido = () => false;
const leer = (xml: string): EnvioLeido => leerEnvioDte(aIso88591(xml));
const dosDtes = () => envioAjeno([dteAjeno(1, 33, 100000), dteAjeno(2, 34, 50000)]);
const campo = (xml: string, nombre: string): string[] => [...xml.matchAll(new RegExp(`<${nombre}>([^<]*)</${nombre}>`, 'g'))].map((m) => m[1]);

test('envío conforme: el envío y cada DTE quedan en 0', () => {
  const r = codigoRecepcion(leer(dosDtes()), RUT_EMPRESA, nadaRecibido);
  assert.equal(r.envio, 0);
  assert.deepEqual([...r.porDte], [[claveDte(33, 1), 0], [claveDte(34, 2), 0]]);
});

test('RutReceptor ajeno en la carátula: el envío es 3', () => {
  const envio = leer(envioAjeno([dteAjeno(1)], caratulaPara({ rutReceptor: '76111111-1' })));
  assert.equal(codigoRecepcion(envio, RUT_EMPRESA, nadaRecibido).envio, 3);
});

test('firma del set mala: el envío es 2', () => {
  const envio = leer(dosDtes().replace('<TmstFirmaEnv>2026-12-06T12:30:00', '<TmstFirmaEnv>2026-12-06T12:31:00'));
  assert.equal(envio.esquemaOk, true);
  assert.equal(envio.firmaSetOk, false);
  assert.equal(codigoRecepcion(envio, RUT_EMPRESA, nadaRecibido).envio, 2);
});

test('esquema malo: el envío es 1, aunque la firma también quede mala', () => {
  const envio = leer(dosDtes().replace('<FchResol>2020-01-01</FchResol>', '<FchResol>no-es-fecha</FchResol>'));
  assert.equal(envio.esquemaOk, false);
  assert.equal(codigoRecepcion(envio, RUT_EMPRESA, nadaRecibido).envio, 1);
});

test('un DTE ya recibido es 4 y no tumba el envío (0); el otro sigue en 0', () => {
  const r = codigoRecepcion(leer(dosDtes()), RUT_EMPRESA, (rut, tipo, folio) => rut === RUT_PROVEEDOR && tipo === 33 && folio === 1);
  assert.equal(r.envio, 0);
  assert.equal(r.porDte.get(claveDte(33, 1)), 4);
  assert.equal(r.porDte.get(claveDte(34, 2)), 0);
});

test('un DTE alterado es 1 (firma) y el otro sigue en 0', () => {
  const r = codigoRecepcion(leer(dosDtes().replace('<MntTotal>119000</MntTotal>', '<MntTotal>118000</MntTotal>')), RUT_EMPRESA, nadaRecibido);
  assert.equal(r.porDte.get(claveDte(33, 1)), 1);
  assert.equal(r.porDte.get(claveDte(34, 2)), 0);
});

test('un DTE dirigido a otro receptor es 3, y uno de otro emisor que el de la carátula es 2', () => {
  const r = codigoRecepcion(leer(dosDtes()), '76111111-1', nadaRecibido);
  assert.equal(r.envio, 3);
  assert.equal(r.porDte.get(claveDte(33, 1)), 3);
  // Con el RUT del emisor de la carátula distinto al de los DTE.
  const e = leer(dosDtes());
  e.rutEmisor = '76111111-1';
  assert.equal(codigoRecepcion(e, RUT_EMPRESA, nadaRecibido).porDte.get(claveDte(33, 1)), 2);
});

test('RespuestaDTE de recepción: valida contra su XSD, va en ISO-8859-1 y la firma verifica', () => {
  const envio = leer(dosDtes());
  const xml = armarRespuestaRecepcion(envio, receptor, certProveedor, AHORA, 'envío-Peñalolén.xml', (_r, t, f) => t === 34 && f === 2);
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="ISO-8859-1"?>'));
  assert.deepEqual(validarContraXsd(xml, 'RespuestaEnvioDTE'), { ok: true, errores: [] });
  assert.equal(verificarFirmaXml(xml, 'Resultado'), true);
  assert.deepEqual(campo(xml, 'EstadoRecepEnv'), ['0']);
  assert.deepEqual(campo(xml, 'EstadoRecepDTE'), ['0', '4']);
  assert.deepEqual(campo(xml, 'RutResponde'), [RUT_EMPRESA]);
  assert.deepEqual(campo(xml, 'RutRecibe'), [RUT_PROVEEDOR]);
  assert.deepEqual(campo(xml, 'EnvioDTEID'), ['SetDoc']);
  assert.deepEqual(campo(xml, 'NroDTE'), ['2']);
  assert.deepEqual(campo(xml, 'MntTotal'), ['119000', '50000']);
  assert.ok(xml.includes('envío-Peñalolén.xml'));
  assert.ok(aIso88591(xml).length > 0);
});

test('un envío rechazado se responde sin detalle de DTE y también valida y verifica', () => {
  const envio = leer(envioAjeno([dteAjeno(1)], caratulaPara({ rutReceptor: '76111111-1' })));
  const xml = armarRespuestaRecepcion(envio, receptor, certProveedor, AHORA, 'otro.xml');
  assert.deepEqual(campo(xml, 'EstadoRecepEnv'), ['3']);
  assert.equal(campo(xml, 'EstadoRecepDTE').length, 0);
  assert.equal(validarContraXsd(xml, 'RespuestaEnvioDTE').ok, true);
  assert.equal(verificarFirmaXml(xml, 'Resultado'), true);
});

test('EnvioRecibos: un Recibo firmado por DTE con la declaración de la Ley 19.983, set firmado, valida', () => {
  const envio = leer(dosDtes());
  const xml = armarEnvioRecibos(envio.dtes, receptor, certProveedor, AHORA, 'Oficina central, Providencia');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="ISO-8859-1"?>'));
  assert.deepEqual(validarContraXsd(xml, 'EnvioRecibos'), { ok: true, errores: [] });
  assert.equal(verificarFirmaXml(xml, 'SetRecibos'), true);
  assert.equal(verificarFirmaXml(xml, 'Recibo1'), true);
  assert.equal(verificarFirmaXml(xml, 'Recibo2'), true);
  assert.deepEqual(campo(xml, 'Declaracion'), [DECLARACION_LEY_19983, DECLARACION_LEY_19983]);
  assert.deepEqual(campo(xml, 'Folio'), ['1', '2']);
  assert.deepEqual(campo(xml, 'RutFirma'), ['11111111-1', '11111111-1']);
  assert.deepEqual(campo(xml, 'RutRecibe'), [RUT_PROVEEDOR]);
  // Alterar un recibo rompe su firma y la del set, y deja intacta la del otro recibo.
  const alterado = xml.replace('<MntTotal>119000</MntTotal>', '<MntTotal>1</MntTotal>');
  assert.equal(verificarFirmaXml(alterado, 'Recibo1'), false);
  assert.equal(verificarFirmaXml(alterado, 'SetRecibos'), false);
  assert.equal(verificarFirmaXml(alterado, 'Recibo2'), true);
});

test('RespuestaDTE con ResultadoDTE: aceptado, con discrepancias y rechazado; valida y verifica', () => {
  const [a, b] = leer(dosDtes()).dtes;
  const xml = armarResultadoDte(
    [
      { dte: a, estado: 0, glosa: 'Aceptado' },
      { dte: b, estado: 2, glosa: 'No corresponde a un servicio contratado', codRchDsc: -1 },
    ],
    receptor,
    certProveedor,
    AHORA,
  );
  assert.deepEqual(validarContraXsd(xml, 'RespuestaEnvioDTE'), { ok: true, errores: [] });
  assert.equal(verificarFirmaXml(xml, 'Resultado'), true);
  assert.deepEqual(campo(xml, 'EstadoDTE'), ['0', '2']);
  assert.deepEqual(campo(xml, 'NroDetalles'), ['2']);
  assert.deepEqual(campo(xml, 'CodRchDsc'), ['-1']);
  const conDiscrepancia = armarResultadoDte([{ dte: a, estado: 1, glosa: 'Monto distinto al pactado' }], receptor, certProveedor, AHORA);
  assert.deepEqual(campo(conDiscrepancia, 'EstadoDTE'), ['1']);
});

test('los datos que el esquema no admite se rechazan al armar, no al enviarlos', () => {
  const [a] = leer(dosDtes()).dtes;
  assert.throws(() => armarResultadoDte([{ dte: a, estado: 0, glosa: 'x'.repeat(300) }], receptor, certProveedor, AHORA), /esquema/);
  assert.throws(() => armarEnvioRecibos([a], receptor, certProveedor, AHORA, 'r'.repeat(81)), /esquema/);
  assert.throws(() => armarResultadoDte([{ dte: a, estado: 0, glosa: 'ok \u{1F600}' }], receptor, certProveedor, AHORA), /ISO-8859-1/);
  assert.throws(() => armarEnvioRecibos([], receptor, certProveedor, AHORA, 'r'), /al menos un DTE/);
  assert.throws(() => armarEnvioRecibos([a, { ...a, rutEmisor: '76111111-1' }], receptor, certProveedor, AHORA, 'r'), /distintos emisores/);
});
