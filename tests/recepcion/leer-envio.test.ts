import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leerEnvioDte, ErrorEnvioIlegible, MAX_BYTES_ENVIO, MAX_DTES_ENVIO } from '../../src/recepcion/leer-envio';
import { aIso88591 } from '../../src/sii/codificacion';
import { RUT_PROVEEDOR, RUT_EMPRESA, dteAjeno, dteAjenoFirmadoSoloDefault, dteMontoGrande, dtesAjenos, envioAjeno } from '../ayudas/envio-de-prueba';

const dosDtes = () => envioAjeno([dteAjeno(1, 33, 100000), dteAjeno(2, 34, 50000)]);

test('un envío válido se lee entero: carátula, firmas, esquema, timbres y montos', () => {
  const r = leerEnvioDte(aIso88591(dosDtes()));
  assert.equal(r.setId, 'SetDoc');
  assert.equal(r.rutEmisor, RUT_PROVEEDOR);
  assert.equal(r.rutEnvia, '11111111-1');
  assert.equal(r.rutReceptor, RUT_EMPRESA);
  assert.equal(r.fechaFirma, '2026-12-06T12:30:00');
  assert.equal(r.firmaSetOk, true);
  assert.equal(r.esquemaOk, true);
  assert.deepEqual(r.erroresEsquema, []);
  assert.equal(r.dtes.length, 2);

  const [a, b] = r.dtes;
  assert.equal(a.id, 'T33F1');
  assert.equal(a.tipo, 33);
  assert.equal(a.folio, 1);
  assert.equal(a.fechaEmision, '2026-12-06');
  assert.equal(a.rutEmisor, RUT_PROVEEDOR);
  assert.equal(a.rutReceptor, RUT_EMPRESA);
  assert.equal(a.montoNeto, 100000n);
  assert.equal(a.montoIva, 19000n);
  assert.equal(a.montoExento, null);
  assert.equal(a.montoTotal, 119000n);
  assert.equal(a.firmaOk, true);
  assert.equal(a.tedOk, true);
  assert.ok(a.xml.startsWith('<DTE') && a.xml.endsWith('</DTE>') && a.xml.includes('<Documento ID="T33F1">'));
  assert.ok(!a.xml.includes('T34F2'));

  assert.equal(b.id, 'T34F2');
  assert.equal(b.montoNeto, null);
  assert.equal(b.montoIva, null);
  assert.equal(b.montoExento, 50000n);
  assert.equal(b.montoTotal, 50000n);
  assert.equal(b.firmaOk, true);
  assert.equal(b.tedOk, true);
});

test('cambiar un monto dentro de un Documento invalida la firma y el timbre de ESE DTE y no el del otro', () => {
  const alterado = dosDtes().replace('<MntTotal>119000</MntTotal>', '<MntTotal>118000</MntTotal>');
  const r = leerEnvioDte(aIso88591(alterado));
  assert.equal(r.dtes[0].montoTotal, 118000n);
  assert.equal(r.dtes[0].firmaOk, false);
  assert.equal(r.dtes[0].tedOk, false, 'el monto del encabezado ya no coincide con el del timbre');
  assert.equal(r.dtes[1].firmaOk, true);
  assert.equal(r.dtes[1].tedOk, true);
  assert.equal(r.firmaSetOk, false, 'el SetDTE firma todo lo que lleva dentro');
});

test('cambiar el monto del propio timbre invalida tedOk aunque el encabezado coincida', () => {
  const alterado = dosDtes().replace('<MNT>119000</MNT>', '<MNT>118000</MNT>').replace('<MntTotal>119000</MntTotal>', '<MntTotal>118000</MntTotal>');
  const r = leerEnvioDte(aIso88591(alterado));
  assert.equal(r.dtes[0].tedOk, false);
  assert.equal(r.dtes[1].tedOk, true);
});

test('cambiar la carátula invalida solo la firma del set', () => {
  const alterado = dosDtes().replace('<NroResol>80</NroResol>', '<NroResol>81</NroResol>');
  const r = leerEnvioDte(aIso88591(alterado));
  assert.equal(r.firmaSetOk, false);
  assert.ok(r.dtes.every((d) => d.firmaOk && d.tedOk));
});

test('un envío sin la firma del set dice firmaSetOk false', () => {
  const sinFirma = dosDtes().replace(/<\/SetDTE>\n<Signature[\s\S]*<\/Signature>\n<\/EnvioDTE>/, '</SetDTE>\n</EnvioDTE>');
  const r = leerEnvioDte(aIso88591(sinFirma));
  assert.equal(r.firmaSetOk, false);
  assert.equal(r.esquemaOk, false, 'el esquema exige la firma del set');
});

test('un XML que no es EnvioDTE o que no parsea es ErrorEnvioIlegible', () => {
  assert.throws(() => leerEnvioDte(Buffer.from('<Otro/>')), ErrorEnvioIlegible);
  assert.throws(() => leerEnvioDte(aIso88591(dosDtes()).subarray(0, 900)), ErrorEnvioIlegible);
  assert.throws(() => leerEnvioDte(Buffer.from('')), ErrorEnvioIlegible);
  assert.throws(() => leerEnvioDte(Buffer.from('esto no es xml')), ErrorEnvioIlegible);
});

test('un XML con DOCTYPE o entidades se rechaza (nunca resolvemos entidades de un tercero)', () => {
  const malo = '<?xml version="1.0"?><!DOCTYPE EnvioDTE [<!ENTITY x "y">]><EnvioDTE>&x;</EnvioDTE>';
  assert.throws(() => leerEnvioDte(Buffer.from(malo)), ErrorEnvioIlegible);
});

test('un envío con el esquema roto se lee igual, con esquemaOk false y los errores a la vista', () => {
  const roto = dosDtes().replace('<TmstFirmaEnv>2026-12-06T12:30:00</TmstFirmaEnv>', '<TmstFirmaEnv>ayer</TmstFirmaEnv>');
  const r = leerEnvioDte(aIso88591(roto));
  assert.equal(r.esquemaOk, false);
  assert.ok(r.erroresEsquema.length > 0);
  assert.equal(r.fechaFirma, 'ayer');
  assert.equal(r.dtes.length, 2);
});

test('un EnvioDTE en ISO-8859-1 con «Peñalolén» en la razón social se lee con la ñ y la é correctas', () => {
  const buf = aIso88591(envioAjeno([dteAjeno(1)]));
  assert.ok(buf.includes(Buffer.from([0xf1])), 'el fixture realmente va en latin1');
  const r = leerEnvioDte(buf);
  assert.equal(r.dtes[0].razonSocialEmisor, 'Servicios Peñalolén Ltda');
  assert.ok(r.dtes[0].xml.includes('Servicios Peñalolén Ltda'));
  assert.equal(r.firmaSetOk, true);
  assert.equal(r.esquemaOk, true);
});

test('un EnvioDTE declarado en UTF-8 también se lee bien (y la validación del esquema no se confunde)', () => {
  const utf8 = Buffer.from(envioAjeno([dteAjeno(1)]).replace('encoding="ISO-8859-1"', 'encoding="UTF-8"'), 'utf8');
  const r = leerEnvioDte(utf8);
  assert.equal(r.dtes[0].razonSocialEmisor, 'Servicios Peñalolén Ltda');
  assert.equal(r.firmaSetOk, true);
  assert.equal(r.dtes[0].firmaOk, true);
  assert.equal(r.esquemaOk, true);
});

test('un monto total de 3000000000 llega como 3000000000n (más que un entero de 32 bits)', () => {
  const r = leerEnvioDte(aIso88591(envioAjeno([dteMontoGrande(7, 3_000_000_000)])));
  assert.equal(r.esquemaOk, true, r.erroresEsquema.join('|'));
  assert.equal(r.dtes[0].montoTotal, 3_000_000_000n);
  assert.equal(r.dtes[0].montoExento, 3_000_000_000n);
  assert.equal(r.dtes[0].firmaOk, true);
  assert.equal(r.dtes[0].tedOk, true);
});

test('un DTE con el ID repetido en el envío no pasa la firma (ambigüedad de referencia)', () => {
  const alterado = envioAjeno([dteAjeno(1), dteAjeno(2)]).replace(/T33F2/g, 'T33F1');
  const r = leerEnvioDte(aIso88591(alterado));
  assert.ok(r.dtes.every((x) => !x.firmaOk));
});

test('un envío sobre el tope de bytes es ErrorEnvioIlegible antes de parsearlo', () => {
  const grande = Buffer.concat([Buffer.from('<EnvioDTE>'), Buffer.alloc(MAX_BYTES_ENVIO, 0x20)]);
  assert.throws(() => leerEnvioDte(grande), (e: unknown) => e instanceof ErrorEnvioIlegible && /bytes/.test(e.message));
});

test('un envío con más DTE que el tope es ErrorEnvioIlegible', () => {
  const base = aIso88591(dosDtes()).toString('latin1');
  const dte = /<DTE[\s\S]*?<\/DTE>/.exec(base)![0];
  const inflado = base.replace(/<DTE[\s\S]*<\/DTE>/, dte.repeat(MAX_DTES_ENVIO + 1));
  assert.ok(inflado.length < MAX_BYTES_ENVIO);
  assert.throws(() => leerEnvioDte(Buffer.from(inflado, 'latin1')), (e: unknown) => e instanceof ErrorEnvioIlegible && /DTE/.test(e.message));
});

test('guardia de rendimiento: 200 DTE se leen y verifican en pocos segundos (no cuadrático)', () => {
  const envio = aIso88591(envioAjeno(dtesAjenos(200)));
  const t0 = performance.now();
  const r = leerEnvioDte(envio);
  const ms = performance.now() - t0;
  assert.equal(r.dtes.length, 200);
  assert.equal(r.firmaSetOk, true);
  assert.ok(r.dtes.every((d) => d.firmaOk && d.tedOk), 'todas las firmas y timbres verifican sobre el extracto');
  // Antes del arreglo tomaba ~17 s (re-parseo del envío completo por DTE). Cota holgada para CI lento.
  assert.ok(ms < 5000, `tardó ${Math.round(ms)} ms`);
});

// ---- Regresión: nada que decida una firma o un timbre sale de regex sobre el texto ----

const unDte = () => envioAjeno([dteAjeno(1, 33, 100000)]);
const dteCrudo = (envio: string) => /<DTE [^>]*>[\s\S]*<\/DTE>/.exec(envio)![0];

test('ataque: DTE alterado con prefijo de namespace y el genuino escondido en un comentario no da firmaOk', () => {
  const envio = unDte();
  const genuino = dteCrudo(envio);
  // Alterado: monto 1 y neto/IVA falsos, escrito como <x:DTE> (que el regex de texto no ve y el DOM sí).
  const alterado = genuino
    .replace(/^<DTE [^>]*>/, '<x:DTE xmlns:x="http://www.sii.cl/SiiDte" version="1.0">')
    .replace('</DTE>', '</x:DTE>')
    .replace('<MntTotal>119000</MntTotal>', '<MntTotal>1</MntTotal>');
  const atacado = envio.replace(genuino, `${alterado}<!-- ${genuino} -->`);
  const r = leerEnvioDte(aIso88591(atacado));
  assert.equal(r.dtes.length, 1);
  assert.equal(r.dtes[0].montoTotal, 1n, 'lo que se lee es el nodo del DOM');
  assert.equal(r.dtes[0].firmaOk, false, 'y la firma se verifica sobre ESE nodo, no sobre el comentario');
  assert.equal(r.dtes[0].tedOk, false);
  assert.equal(r.firmaSetOk, false);
});

test('ataque: alterar campos que el timbre no mira (neto, IVA, ítems) tampoco pasa la firma del DTE', () => {
  const envio = unDte();
  const genuino = dteCrudo(envio);
  const alterado = genuino
    .replace(/^<DTE [^>]*>/, '<x:DTE xmlns:x="http://www.sii.cl/SiiDte" version="1.0">')
    .replace('</DTE>', '</x:DTE>')
    .replace('<MntNeto>100000</MntNeto>', '<MntNeto>1</MntNeto>')
    .replace('<NmbItem>Servicio de soporte</NmbItem>', '<NmbItem>Otro</NmbItem>');
  const r = leerEnvioDte(aIso88591(envio.replace(genuino, `${alterado}<!-- ${genuino} -->`)));
  assert.equal(r.dtes[0].montoNeto, 1n);
  assert.equal(r.dtes[0].firmaOk, false);
});

test('ataque: un DTE con dos Documento (uno falso primero) es ilegible, no se lee el que no está firmado', () => {
  const envio = unDte();
  const genuino = dteCrudo(envio);
  const doc = /<Documento ID="T33F1">[\s\S]*<\/Documento>/.exec(genuino)![0];
  const falso = doc.replace('ID="T33F1"', 'ID="falso"').replace('<MntTotal>119000</MntTotal>', '<MntTotal>1</MntTotal>');
  const atacado = envio.replace(doc, `${falso}${doc}`);
  assert.throws(() => leerEnvioDte(aIso88591(atacado)), ErrorEnvioIlegible);
});

test('ataque: una copia genuina del TED en un comentario antes de un TED corrupto no da tedOk', () => {
  const envio = unDte();
  const ted = /<TED version="1\.0">[\s\S]*<\/TED>/.exec(envio)![0];
  const corrupto = ted.replace('<MNT>119000</MNT>', '<MNT>118000</MNT>');
  const r = leerEnvioDte(aIso88591(envio.replace(ted, `<!-- ${ted} -->${corrupto}`)));
  assert.equal(r.dtes[0].tedOk, false);
  // Y con el encabezado también ajustado al monto corrupto: el FRMT no verifica sobre el DD corrupto.
  const r2 = leerEnvioDte(aIso88591(envio.replace(ted, `<!-- ${ted} -->${corrupto}`).replace('<MntTotal>119000</MntTotal>', '<MntTotal>118000</MntTotal>')));
  assert.equal(r2.dtes[0].tedOk, false);
});

test('las etiquetas del sobre dentro de un comentario o CDATA no cambian el resultado', () => {
  const envio = unDte();
  const limpio = leerEnvioDte(aIso88591(envio));
  const decl = '<?xml version="1.0" encoding="ISO-8859-1"?>';
  const conComentario = envio.replace(decl, `${decl}<!-- <EnvioDTE xmlns:z="http://evil" xmlns="http://evil"><SetDTE ID="SetDoc" xmlns:q="http://evil"> -->`);
  assert.deepEqual(leerEnvioDte(aIso88591(conComentario)), limpio);
  const conCdata = envio.replace('<SetDTE ID="SetDoc">', '<SetDTE ID="SetDoc"><!-- <EnvioDTE xmlns="http://evil"> --><![CDATA[<SetDTE ID="SetDoc" xmlns:q="http://evil">]]>');
  const r = leerEnvioDte(aIso88591(conCdata));
  assert.equal(r.esquemaOk, false, 'el CDATA ahí no es del esquema');
  assert.equal(r.dtes[0].firmaOk, true);
  assert.equal(r.dtes[0].tedOk, true);
});

test('el xml de cada DTE es autónomo: su firma y su timbre verifican fuera del sobre', async () => {
  const { verificarFirmaXml, verificarTed } = await import('../../src/sii/verificar-firma');
  const r = leerEnvioDte(aIso88591(dosDtes()));
  for (const d of r.dtes) {
    assert.equal(verificarFirmaXml(d.xml, d.id), true);
    assert.equal(verificarTed(d.xml), true);
  }
});

test('entrada hostil: 100.000 <DD> sin cerrar escondidos en un comentario no vuelven cuadrática la lectura', () => {
  const envio = unDte();
  const hostil = envio.replace('</EnvioDTE>', `<!--${'<DD>'.repeat(100_000)}--></EnvioDTE>`);
  const buf = aIso88591(hostil);
  assert.ok(buf.length < MAX_BYTES_ENVIO);
  const t0 = performance.now();
  const r = leerEnvioDte(buf);
  const ms = performance.now() - t0;
  assert.equal(r.firmaSetOk, true);
  assert.equal(r.dtes[0].firmaOk, true);
  assert.equal(r.dtes[0].tedOk, true);
  assert.ok(ms < 2000, `tardó ${Math.round(ms)} ms`);
});

test('entrada hostil: miles de <DD></DD> completos en un comentario tampoco cuestan ni cambian el resultado', () => {
  const hostil = unDte().replace('</EnvioDTE>', `<!--${'<DD></DD>'.repeat(50_000)}--></EnvioDTE>`);
  const t0 = performance.now();
  const r = leerEnvioDte(aIso88591(hostil));
  const ms = performance.now() - t0;
  assert.equal(r.dtes[0].firmaOk, true);
  assert.equal(r.dtes[0].tedOk, true);
  assert.ok(ms < 2000, `tardó ${Math.round(ms)} ms`);
});

// ---- DTE-3-505: se acepta la firma de proveedores de cualquier estilo (con xmlns:xsi como el nuestro, o solo con el xmlns del SII) ----

test('firma al estilo propio (con xmlns:xsi) y al de otros proveedores (solo el xmlns del SII) dan firmaOk; uno alterado, no', () => {
  const propio = leerEnvioDte(aIso88591(envioAjeno([dteAjeno(1)])));
  assert.equal(propio.dtes[0].firmaOk, true, 'estilo propio');
  assert.equal(propio.dtes[0].tedOk, true);
  assert.ok(propio.dtes[0].xml.includes('xmlns:xsi'), 'el xml queda con la variante que verificó (con xsi)');

  // El sobre con el DTE firmado solo con el xmlns del SII, que lleva su propia raíz dentro del sobre (como lo arma armarEnvio).
  const envioPropio = envioAjeno([dteAjeno(2)]);
  const soloDefault = dteAjenoFirmadoSoloDefault(2);
  const envioSoloDefault = envioPropio.replace(dteCrudo(envioPropio), () => soloDefault);
  assert.notEqual(envioSoloDefault, envioPropio);
  const r = leerEnvioDte(aIso88591(envioSoloDefault));
  assert.equal(r.dtes[0].firmaOk, true, 'estilo solo-default');
  assert.ok(!r.dtes[0].xml.includes('xmlns:xsi'), 'el xml queda con la variante que verificó (sin xsi)');

  for (const e of [envioAjeno([dteAjeno(3)]), envioSoloDefault]) {
    const alterado = e.replace('<MntTotal>119000</MntTotal>', '<MntTotal>118000</MntTotal>');
    assert.notEqual(alterado, e);
    assert.equal(leerEnvioDte(aIso88591(alterado)).dtes[0].firmaOk, false);
  }
});

test('un EnvioDTE con cada DTE trayendo su propio xmlns (el que arma armarEnvio) se lee y verifica: firmas y timbre', () => {
  const envio = envioAjeno([dteAjeno(1), dteAjeno(2, 34, 50000)]);
  assert.equal(envio.match(/<DTE xmlns="http:\/\/www\.sii\.cl\/SiiDte" xmlns:xsi="http:\/\/www\.w3\.org\/2001\/XMLSchema-instance" version="1\.0">/g)?.length, 2);
  const r = leerEnvioDte(aIso88591(envio));
  assert.equal(r.dtes.length, 2);
  assert.equal(r.firmaSetOk, true);
  for (const d of r.dtes) {
    assert.equal(d.firmaOk, true);
    assert.equal(d.tedOk, true);
  }
});
