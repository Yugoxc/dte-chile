import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { calcularTotales } from '../../src/emision/montos';
import { decodificarSet, ErrorSet, leerSet, leerSetConAdvertencias } from '../../src/certificacion/set';
import { rutValido } from '../../src/rut';

// El fixture imita el archivo del SII: Latin-1, fin de línea CRLF y columnas separadas por tabuladores.
const crudo = readFileSync(new URL('../fixtures/certificacion/set-basico.txt', import.meta.url));
const texto = decodificarSet(crudo);
const OPC = { fechaEmision: '2026-12-06' };

type Entrada = { tipo: 33 | 34 | 46 | 56 | 61; items: Parameters<typeof calcularTotales>[1]; descuentoGlobal?: Parameters<typeof calcularTotales>[2] };
const totalDe = (c: { entrada: Entrada }) => calcularTotales(c.entrada.tipo, c.entrada.items, c.entrada.descuentoGlobal);

test('decodificarSet lee Latin-1 y UTF-8 sin deformar las tildes', () => {
  assert.ok(texto.includes('Cajón AFECTO') && texto.includes('Pañuelo AFECTO') && texto.includes('Sillón AFECTO'));
  assert.equal(decodificarSet(Buffer.from('Cajón\tAñejo', 'utf8')), 'Cajón\tAñejo');
  assert.equal(decodificarSet(Buffer.from('\uFEFFSET', 'utf8')), 'SET', 'sin la marca de orden de bytes');
});

test('el fixture produce 4 casos con tipos, ítems y montos correctos', () => {
  const casos = leerSet(texto, OPC);
  assert.deepEqual(casos.map((c) => [c.numero, c.tipo]), [['4223190-1', 33], ['4223190-2', 33], ['4223190-3', 61], ['4223190-4', 61]]);

  const [c1, c2, c3, c4] = casos;
  assert.deepEqual(c1.entrada.items.map((i) => [i.nombre, i.cantidad, i.precioUnitario, i.exento ?? false]), [['Cajón AFECTO', 224, 3917, false], ['Relleno AFECTO', 128, 3329, false]]);
  assert.equal(totalDe(c1).montoTotal, 1551189);

  // Caso 2: descuento por ítem (4 %), una línea exenta y descuento global del 6 % sobre los afectos.
  assert.deepEqual(c2.entrada.items.map((i) => [i.nombre, i.cantidad, i.precioUnitario, i.exento ?? false, i.descuentoPorcentaje]), [
    ['Pañuelo AFECTO', 369, 3228, false, 4],
    ['Papel de regalo EXENTO', 118, 3512, true, undefined],
    ['Sillón AFECTO', 5, 85000, false, undefined],
  ]);
  assert.deepEqual(c2.entrada.descuentoGlobal, { tipo: 'porcentaje', valor: 6 });
  const t2 = totalDe(c2);
  assert.deepEqual([t2.montoNeto, t2.montoExento, t2.iva, t2.montoTotal], [1474378, 414416, 280132, 2168926]);

  // Caso 4: la devolución trae solo la cantidad; precio y descuento salen del ítem de igual nombre del caso 2.
  assert.deepEqual(c4.entrada.items.map((i) => [i.nombre, i.cantidad, i.precioUnitario, i.descuentoPorcentaje]), [['Pañuelo AFECTO', 150, 3228, 4], ['Sillón AFECTO', 2, 85000, undefined]]);
  assert.equal(totalDe(c4).montoTotal, 755450);

  // Caso 3: corrección de giro, sin montos.
  assert.equal(c3.entrada.items.length, 1);
  assert.equal(c3.entrada.items[0].precioUnitario, 0);
  assert.equal(calcularTotalesNotaDeTexto(c3), 0);
  for (const c of casos) assert.equal(c.entrada.fechaEmision, '2026-12-06');
});

function calcularTotalesNotaDeTexto(c: { entrada: Entrada }): number {
  // Sin la excepción narrow, calcularTotales rechaza un total en cero: este es el único caso admitido.
  return calcularTotales(c.entrada.tipo, c.entrada.items, undefined, { permitirTotalCero: true }).montoTotal;
}

test('cada documento lleva primero la referencia SET y las notas apuntan al caso que corrigen', () => {
  const casos = leerSet(texto, OPC);
  for (const c of casos) assert.deepEqual(c.entrada.referencias?.[0], { tipoDoc: 'SET', folio: '0', fecha: '2026-12-06', razon: `CASO ${c.numero}` });
  assert.equal(casos[0].referenciaCaso, undefined);
  assert.equal(casos[0].entrada.referencias?.length, 1);

  const [, , c3, c4] = casos;
  assert.equal(c3.referenciaCaso, '4223190-1');
  assert.equal(c3.entrada.referencias?.length, 2);
  assert.deepEqual(c3.entrada.referencias?.[1], { tipoDoc: 33, folio: '0', fecha: '2026-12-06', codigo: 2, razon: 'CORRIGE GIRO DEL RECEPTOR' });
  assert.equal(c4.referenciaCaso, '4223190-2');
  assert.deepEqual(c4.entrada.referencias?.[1], { tipoDoc: 33, folio: '0', fecha: '2026-12-06', codigo: 3, razon: 'DEVOLUCION DE MERCADERIAS' });
});

test('el mismo set con fin de línea LF, espacios en vez de tabuladores y sin la última línea en blanco da lo mismo', () => {
  const base = leerSet(texto, OPC);
  const lf = texto.replace(/\r\n/g, '\n');
  assert.deepEqual(leerSet(lf, OPC), base);
  // Varios espacios entre columnas (algunas copias del archivo pierden los tabuladores).
  const espacios = lf.replace(/\t/g, '    ');
  assert.deepEqual(leerSet(espacios, OPC), base);
  // Y con los tabuladores duplicados.
  assert.deepEqual(leerSet(lf.replace(/\t/g, '\t\t'), OPC), base);
});

test('las filas con un solo espacio entre columnas se leen de derecha a izquierda', () => {
  const t = 'CASO 9-1\nDOCUMENTO FACTURA ELECTRONICA\nITEM CANTIDAD PRECIO UNITARIO DESCUENTO ITEM\nCajón grande AFECTO 10 2500 4%\nPapel EXENTO 3 100\n';
  const [c] = leerSet(t, OPC);
  assert.deepEqual(c.entrada.items.map((i) => [i.nombre, i.cantidad, i.precioUnitario, i.descuentoPorcentaje, i.exento ?? false]), [['Cajón grande AFECTO', 10, 2500, 4, false], ['Papel EXENTO', 3, 100, undefined, true]]);
});

test('el receptor por defecto es válido y se puede cambiar', () => {
  const [c] = leerSet(texto, OPC);
  assert.ok(rutValido(c.entrada.receptor.rut));
  const [d] = leerSet(texto, { ...OPC, receptor: { rut: '76123456-0', razonSocial: 'Otro SpA', giro: 'X', direccion: 'Y 1', comuna: 'Z' } });
  assert.equal(d.entrada.receptor.rut, '76123456-0');
});

test('otras secciones del archivo se saltan con advertencias y no botan el análisis', () => {
  const extra = `${texto}\r\n\r\nSET LIBRO DE VENTAS - NUMERO DE ATENCION: 4223191\r\n===========\r\nLIBRO DE VENTAS\r\nCASO 4223191-1\r\nTIPO DOCUMENTO\tFOLIO\r\n\r\nSET GUIA DE DESPACHO - NUMERO DE ATENCION: 4223192\r\n=======\r\nCASO 4223192-1\r\n=======\r\nDOCUMENTO\tGUIA DE DESPACHO ELECTRONICA\r\nITEM\tCANTIDAD\tPRECIO UNITARIO\r\nCaja AFECTO\t1\t1000\r\n`;
  const r = leerSetConAdvertencias(extra, OPC);
  assert.equal(r.casos.length, 4);
  assert.ok(r.advertencias.some((a) => /LIBRO DE VENTAS/.test(a)), r.advertencias.join('\n'));
  assert.ok(r.advertencias.some((a) => /4223192-1/.test(a) && /GUIA DE DESPACHO/.test(a)), r.advertencias.join('\n'));
  assert.doesNotThrow(() => leerSet(extra, OPC));
});

test('ANULA FACTURA copia los montos completos del documento anulado', () => {
  const t = `${texto}\nCASO 4223190-5\nDOCUMENTO\tNOTA DE CREDITO ELECTRONICA\nREFERENCIA\tFACTURA ELECTRONICA\tCORRESPONDE A CASO 4223190-2\nRAZON REFERENCIA\tANULA FACTURA\n`;
  const casos = leerSet(t, OPC);
  const c2 = casos[1];
  const c5 = casos[4];
  assert.equal(c5.referenciaCaso, '4223190-2');
  assert.equal(c5.entrada.referencias?.[1].codigo, 1);
  assert.deepEqual(c5.entrada.items, c2.entrada.items);
  assert.deepEqual(c5.entrada.descuentoGlobal, c2.entrada.descuentoGlobal);
  assert.equal(totalDe(c5).montoTotal, totalDe(c2).montoTotal);
});

test('ANULA NOTA DE CREDITO: una nota de débito que anula a la nota de crédito, con sus mismos montos', () => {
  const t = `${texto}\nCASO 4223190-5\nDOCUMENTO\tNOTA DE DEBITO ELECTRONICA\nREFERENCIA\tNOTA DE CREDITO ELECTRONICA\tCORRESPONDE A CASO 4223190-4\nRAZON REFERENCIA\tANULA NOTA DE CREDITO\n`;
  const [, , , c4, c5] = leerSet(t, OPC);
  assert.equal(c5.tipo, 56);
  assert.deepEqual(c5.entrada.referencias?.[1], { tipoDoc: 61, folio: '0', fecha: '2026-12-06', codigo: 1, razon: 'ANULA NOTA DE CREDITO' });
  assert.deepEqual(c5.entrada.items, c4.entrada.items);
});

test('facturas exentas (34) y de compra (46) se reconocen por el nombre del documento', () => {
  const t = 'CASO 7-1\nDOCUMENTO\tFACTURA NO AFECTA O EXENTA ELECTRONICA\nITEM\tCANTIDAD\tPRECIO UNITARIO\nAsesoría EXENTO\t2\t10000\n\nCASO 7-2\nDOCUMENTO\tFACTURA DE COMPRA ELECTRONICA\nITEM\tCANTIDAD\tPRECIO UNITARIO\nServicio AFECTO\t1\t50000\n';
  const casos = leerSet(t, OPC);
  assert.deepEqual(casos.map((c) => c.tipo), [34, 46]);
  assert.equal(casos[0].entrada.items[0].exento, true);
});

test('un motivo de referencia desconocido es un error que nombra el caso (nunca se adivina el código)', () => {
  const t = `${texto}\nCASO 4223190-5\nDOCUMENTO\tNOTA DE CREDITO ELECTRONICA\nREFERENCIA\tFACTURA ELECTRONICA\tCORRESPONDE A CASO 4223190-1\nRAZON REFERENCIA\tMOTIVO INVENTADO\n`;
  assert.throws(() => leerSet(t, OPC), (e: unknown) => e instanceof ErrorSet && /4223190-5/.test(e.message) && /MOTIVO INVENTADO/.test(e.message));
});

test('errores de un caso soportado nombran el caso: sin ítems, sin precio, referencia a un caso que no existe', () => {
  assert.throws(() => leerSet('CASO 8-1\nDOCUMENTO\tFACTURA ELECTRONICA\n', OPC), (e: unknown) => e instanceof ErrorSet && /8-1/.test(e.message) && /ítems/.test(e.message));
  assert.throws(() => leerSet('CASO 8-2\nDOCUMENTO\tFACTURA ELECTRONICA\nITEM\tCANTIDAD\nCaja AFECTO\t3\n', OPC), (e: unknown) => e instanceof ErrorSet && /8-2/.test(e.message) && /precio/.test(e.message));
  assert.throws(
    () => leerSet('CASO 8-3\nDOCUMENTO\tNOTA DE CREDITO ELECTRONICA\nREFERENCIA\tFACTURA ELECTRONICA\tCORRESPONDE A CASO 8-99\nRAZON REFERENCIA\tANULA FACTURA\n', OPC),
    (e: unknown) => e instanceof ErrorSet && /8-3/.test(e.message) && /8-99/.test(e.message),
  );
  // Una devolución cuyo ítem no existe en el documento original no puede heredar precio.
  assert.throws(
    () => leerSet(`${texto}\nCASO 4223190-5\nDOCUMENTO\tNOTA DE CREDITO ELECTRONICA\nREFERENCIA\tFACTURA ELECTRONICA\tCORRESPONDE A CASO 4223190-1\nRAZON REFERENCIA\tDEVOLUCION DE MERCADERIAS\nITEM\tCANTIDAD\nOtra cosa AFECTO\t1\n`, OPC),
    (e: unknown) => e instanceof ErrorSet && /4223190-5/.test(e.message) && /Otra cosa AFECTO/.test(e.message),
  );
});

// --- Formato del set real del SII (verificado el 2026-12-07 contra el archivo entregado) ---------------------------
// El fixture es sintético (números y nombres cambiados) pero conserva lo que importa: referencias «CORRESPONDIENTE A
// CASO», libros entre medio, «NUMERO DE ATENCIÓN» con tilde en Latin-1, tabla con UNIDAD MEDIDA, notas con solo el
// VALOR UNITARIO y una línea de texto al final de una tabla.
const real = decodificarSet(readFileSync(new URL('../fixtures/certificacion/set-real-sintetico.txt', import.meta.url)));
const porNumero = (casos: ReturnType<typeof leerSet>, n: string) => casos.find((c) => c.numero === n)!;

test('real: lee los tres sets de documentos (10 casos) y deja los libros como advertencia', () => {
  const { casos, advertencias } = leerSetConAdvertencias(real, OPC);
  assert.deepEqual(casos.map((c) => c.numero), ['9100001-1', '9100001-2', '9100001-3', '9100004-1', '9100004-2', '9100004-3', '9100004-4', '9100004-5', '9100005-1', '9100005-2']);
  assert.ok(advertencias.some((a) => /LIBRO DE VENTAS/.test(a)) && advertencias.some((a) => /LIBRO DE COMPRAS/.test(a)), advertencias.join('\n'));
});

test('real 1: «CORRESPONDIENTE A CASO» y «CORRESPONDE A CASO» se aceptan por igual', () => {
  const casos = leerSet(real, OPC);
  const c2 = porNumero(casos, '9100001-2');
  assert.equal(c2.referenciaCaso, '9100001-1');
  assert.deepEqual(c2.entrada.referencias?.[1], { tipoDoc: 33, folio: '0', fecha: '2026-12-06', codigo: 2, razon: 'CORRIGE GIRO DEL RECEPTOR' });
  // Con el doble espacio del archivo real en «FACTURA  ELECTRONICA».
  const viejo = leerSet(real.replace(/CORRESPONDIENTE A CASO/g, 'CORRESPONDE A CASO'), OPC);
  assert.deepEqual(viejo, casos);
});

test('real 2: el encabezado con tilde no descarta el set de la factura exenta', () => {
  const casos = leerSet(real, OPC);
  assert.deepEqual(casos.filter((c) => c.numero.startsWith('9100004')).map((c) => c.tipo), [34, 61, 34, 61, 56]);
});

test('real 2: un encabezado de set que no se entiende es error, nunca se descarta en silencio', () => {
  assert.throws(() => leerSet(`${real}\nSET FACTURA RARA - NUMERO DE ATENCION: abc\nCASO 9-1\n`, OPC), (e: unknown) => e instanceof ErrorSet && /SET FACTURA RARA/.test(e.message));
  assert.throws(() => leerSet('SET LIBRO DE VENTAS - NUMERO DE ATENCIÓN\n', OPC), ErrorSet);
});

test('real 3: la unidad de medida se lee entre los dos números y VALOR UNITARIO equivale a PRECIO', () => {
  const casos = leerSet(real, OPC);
  const [it] = porNumero(casos, '9100004-1').entrada.items;
  assert.deepEqual(it, { nombre: 'HORAS ANALISTA', cantidad: 8, precioUnitario: 4120, unidad: 'Hora', exento: true });
  // Encabezado sin unidad.
  assert.deepEqual(porNumero(casos, '9100004-3').entrada.items.map((i) => [i.nombre, i.cantidad, i.precioUnitario]), [['SERV ASESORIA CONTABLE', 1, 180000], ['SERV ASESORIA TRIBUTARIA', 2, 95000]]);
  // Una unidad de más de 4 caracteres no cabe en UnmdItem.
  assert.throws(() => leerSet('CASO 5-1\nDOCUMENTO\tFACTURA ELECTRONICA\nITEM\tCANTIDAD\tUNIDAD MEDIDA\tVALOR UNITARIO\nCaja AFECTO\t5\tCajas\t100\n', OPC), (e: unknown) => e instanceof ErrorSet && /5-1/.test(e.message) && /Cajas/.test(e.message));
  // Fila sin la unidad que declara el encabezado.
  assert.throws(() => leerSet('CASO 5-2\nDOCUMENTO\tFACTURA ELECTRONICA\nITEM\tCANTIDAD\tUNIDAD MEDIDA\tVALOR UNITARIO\nCaja AFECTO\t5\t100\n', OPC), (e: unknown) => e instanceof ErrorSet && /5-2/.test(e.message));
});

test('real 4: la nota sin CANTIDAD hereda cantidad y unidad del ítem de igual nombre del documento referenciado', () => {
  const casos = leerSet(real, OPC);
  const [it] = porNumero(casos, '9100004-2').entrada.items;
  assert.deepEqual(it, { nombre: 'HORAS ANALISTA', cantidad: 8, precioUnitario: 530, unidad: 'Hora', exento: true });
  assert.equal(totalDe(porNumero(casos, '9100004-2')).montoTotal, 8 * 530);
  // Sin ítem de ese nombre en el documento base: error con el número del caso.
  const t = `${real}\nCASO 9100004-6\nDOCUMENTO\tNOTA DE CREDITO ELECTRONICA\nREFERENCIA\tFACTURA NO AFECTA O EXENTA ELECTRONICA CORRESPONDIENTE A CASO 9100004-1\nRAZON REFERENCIA\tMODIFICA MONTO\nITEM\tVALOR UNITARIO\nOTRA COSA\t100\n`;
  assert.throws(() => leerSet(t, OPC), (e: unknown) => e instanceof ErrorSet && /9100004-6/.test(e.message) && /OTRA COSA/.test(e.message) && /cantidad/.test(e.message));
  // Y sin documento referenciado la tabla sin cantidad tampoco se puede resolver.
  assert.throws(() => leerSet('CASO 6-1\nDOCUMENTO\tFACTURA ELECTRONICA\nITEM\tVALOR UNITARIO\nCaja AFECTO\t100\n', OPC), (e: unknown) => e instanceof ErrorSet && /6-1/.test(e.message));
});

test('real 5: una línea de texto sin números cierra la tabla como advertencia; una fila ilegible sigue siendo error', () => {
  const { casos, advertencias } = leerSetConAdvertencias(real, OPC);
  assert.deepEqual(porNumero(casos, '9100005-2').entrada.items.map((i) => [i.nombre, i.cantidad, i.precioUnitario]), [['Producto 1', 100, 7000], ['Producto 2', 5, 3300]]);
  assert.ok(advertencias.some((a) => /9100005-2/.test(a) && /línea ignorada/.test(a) && /PRECIOS UNITARIOS/.test(a)), advertencias.join('\n'));
  assert.throws(
    () => leerSet('CASO 7-1\nDOCUMENTO\tFACTURA ELECTRONICA\nITEM\tCANTIDAD\tUNIDAD MEDIDA\tVALOR UNITARIO\nCaja AFECTO\t5\t3 cosas raras\n', OPC),
    (e: unknown) => e instanceof ErrorSet && /7-1/.test(e.message),
  );
});

test('real 6: los ítems de una nota sobre una exenta (34) quedan exentos, también la glosa y la copia que anula', () => {
  const casos = leerSet(real, OPC);
  // Sobre la 34: modifica monto, glosa de «corrige giro» (precio 0) y la copia que anula esa nota.
  for (const n of ['9100004-2', '9100004-4', '9100004-5']) for (const i of porNumero(casos, n).entrada.items) assert.equal(i.exento, true, `${n}: ${i.nombre}`);
  assert.equal(porNumero(casos, '9100004-4').entrada.items[0].precioUnitario, 0);
  // Sobre una afecta (33): ni la glosa ni la devolución de un ítem afecto se marcan exentas.
  assert.equal(porNumero(casos, '9100001-2').entrada.items[0].exento, undefined);
  assert.equal(porNumero(casos, '9100001-3').entrada.items[0].exento, undefined);
});

test('las notas de una factura de compra (46) quedan marcadas para retener el IVA, también la 56 que anula la 61', () => {
  // Mismo formato que un set real (rechazado por «Datos de Impuesto Retenido No Corresponde»).
  const t = [
    'CASO 9-1', '==============', 'DOCUMENTO\tFACTURA DE COMPRA ELECTRONICA', '', 'ITEM\t\tCANTIDAD\tPRECIO UNITARIO', 'Producto 1\t   1056\t\t   8028', 'Producto 2\t     40\t\t   4461', '', '',
    'CASO 9-2', '==============', 'DOCUMENTO\t\tNOTA DE CREDITO ELECTRONICA', 'REFERENCIA\t\tFACTURA DE COMPRA ELECTRONICA CORRESPONDIENTE A CASO 9-1', 'RAZON REFERENCIA\tDEVOLUCION DE MERCADERIA ITEMS 1 Y 2', '',
    'ITEM\t\tCANTIDAD\t', 'Producto 1\t    352\t', 'Producto 2\t     13\t', '', '',
    'CASO 9-3', '==============', 'DOCUMENTO\t\tNOTA DE DEBITO ELECTRONICA', 'REFERENCIA\t\tNOTA DE CREDITO ELECTRONICA CORRESPONDIENTE A CASO 9-2', 'RAZON REFERENCIA\tANULA NOTA DE CREDITO ELECTRONICA', '',
  ].join('\n');
  const [fc, nc, nd] = leerSet(t, OPC);
  assert.deepEqual([fc.tipo, nc.tipo, nd.tipo], [46, 61, 56]);
  assert.equal(fc.entrada.retencionIvaTotal, undefined);
  assert.equal(nc.entrada.retencionIvaTotal, true);
  assert.equal(nd.entrada.retencionIvaTotal, true);
  const total = (e: typeof nc.entrada) => calcularTotales(e.tipo, e.items, e.descuentoGlobal, { retencionIvaTotal: e.retencionIvaTotal }).montoTotal;
  assert.equal(total(nc.entrada), 2883849);
  assert.equal(total(nd.entrada), 2883849);
});
