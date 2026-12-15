import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calcularTotales, retieneIvaTotal } from '../../src/emision/montos';
import { ErrorEntrada } from '../../src/emision/errores';

const it = (cantidad: number, precioUnitario: number, extra: object = {}) => ({ nombre: 'x', cantidad, precioUnitario, ...extra });

test('33 simple: neto 100000, iva 19000, total 119000', () => {
  const t = calcularTotales(33, [it(1, 100000)]);
  assert.deepEqual([t.montoNeto, t.montoExento, t.iva, t.montoTotal], [100000, 0, 19000, 119000]);
  assert.equal(t.tasaIva, 19);
});

test('33 con línea exenta', () => {
  const t = calcularTotales(33, [it(1, 100000), it(1, 20000, { exento: true })]);
  assert.deepEqual([t.montoNeto, t.montoExento, t.iva, t.montoTotal], [100000, 20000, 19000, 139000]);
});

test('33 con precio decimal: 3 × 3333,33 = 10000 y iva 1900', () => {
  const t = calcularTotales(33, [it(3, 3333.33)]);
  assert.equal(t.lineas[0].montoItem, 10000);
  assert.deepEqual([t.montoNeto, t.iva, t.montoTotal], [10000, 1900, 11900]);
});

test('cantidad fraccionaria sin errores de coma flotante', () => {
  assert.equal(calcularTotales(33, [it(0.1, 30)]).lineas[0].montoItem, 3);
  assert.equal(calcularTotales(33, [it(1.5, 3)]).lineas[0].montoItem, 5); // 4,5 → 5 (half up)
  assert.equal(calcularTotales(33, [it(0.333333, 3)]).lineas[0].montoItem, 1);
});

test('el IVA redondea half up: neto 10 → 1,9 → 2; neto 3 → 0,57 → 1', () => {
  assert.equal(calcularTotales(33, [it(1, 10)]).iva, 2);
  assert.equal(calcularTotales(33, [it(1, 3)]).iva, 1);
  assert.equal(calcularTotales(33, [it(1, 2)]).iva, 0); // 0,38
});

test('descuento por línea y descuento global sobre los afectos', () => {
  const t = calcularTotales(33, [it(2, 50000, { descuentoPorcentaje: 10 }), it(1, 10000, { exento: true })], { tipo: 'porcentaje', valor: 5 });
  assert.equal(t.lineas[0].descuentoMonto, 10000);
  assert.equal(t.lineas[0].montoItem, 90000);
  assert.equal(t.descuentoGlobalMonto, 4500);
  assert.deepEqual([t.montoNeto, t.montoExento, t.iva, t.montoTotal], [85500, 10000, 16245, 111745]);
  const m = calcularTotales(33, [it(1, 100000)], { tipo: 'monto', valor: 10000 });
  assert.equal(m.montoNeto, 90000);
});

test('34: todo exento; un ítem no marcado exento es error', () => {
  assert.throws(() => calcularTotales(34, [it(1, 50000)]), (e: unknown) => e instanceof ErrorEntrada && e.campo === 'items[0].exento');
  const t = calcularTotales(34, [it(1, 50000, { exento: true })]);
  assert.deepEqual([t.montoNeto, t.montoExento, t.iva, t.montoTotal], [0, 50000, 0, 50000]);
});

test('46 con retención total de IVA: iva 19000, retención código 15, total = neto', () => {
  // Fuente: formato DTE del SII (formato_dte_202602.pdf): MntTotal resta «IVA retenido productos»
  // (factura de compra) y el código 15 es «IVA retenido total» (tabla 4 de impuestos y retenciones).
  const t = calcularTotales(46, [it(1, 100000)]);
  assert.equal(t.iva, 19000);
  assert.deepEqual(t.retenciones, [{ tipo: 15, tasa: 19, monto: 19000 }]);
  assert.equal(t.montoTotal, 100000);
});

test('cantidad 0 o negativa y precio negativo son error', () => {
  assert.throws(() => calcularTotales(33, [it(0, 100)]), ErrorEntrada);
  assert.throws(() => calcularTotales(33, [it(-1, 100)]), ErrorEntrada);
  assert.throws(() => calcularTotales(33, [it(1, -100)]), ErrorEntrada);
  assert.throws(() => calcularTotales(33, []), ErrorEntrada);
});

test('más decimales de los que admite el SII es error', () => {
  assert.throws(() => calcularTotales(33, [it(1.0000001, 100)]), /decimales/);
  assert.throws(() => calcularTotales(33, [it(1, 100.00001)]), /decimales/);
});

test('descuento global mayor que el afecto es error', () => {
  assert.throws(() => calcularTotales(33, [it(1, 1000)], { tipo: 'monto', valor: 2000 }), ErrorEntrada);
});

test('un total sobre 2.147.483.647 (el máximo de la columna) es un ErrorEntrada, no un desborde', () => {
  assert.equal(calcularTotales(34, [it(1, 2147483647, { exento: true })]).montoTotal, 2147483647);
  assert.throws(() => calcularTotales(34, [it(1, 2147483648, { exento: true })]), (e: unknown) => e instanceof ErrorEntrada && e.campo === 'items[0].precioUnitario');
  // Neto que solo con el IVA pasa el límite.
  assert.throws(() => calcularTotales(33, [it(1, 2_000_000_000)]), (e: unknown) => e instanceof ErrorEntrada && e.campo === 'montoTotal');
});

test('cifras absurdas (1e308, 1e20) son ErrorEntrada, nunca una excepción del motor', () => {
  for (const v of [1e308, 1e20, 1e15]) {
    assert.throws(() => calcularTotales(33, [it(1, v)]), (e: unknown) => e instanceof ErrorEntrada, String(v));
    assert.throws(() => calcularTotales(33, [it(v, 1)]), (e: unknown) => e instanceof ErrorEntrada, String(v));
  }
});

test('el total cero solo se admite con permitirTotalCero (notas que corrigen texto) y nunca si hay monto negativo', () => {
  assert.throws(() => calcularTotales(61, [it(1, 0)]), /mayor que cero/);
  const t = calcularTotales(61, [it(1, 0)], undefined, { permitirTotalCero: true });
  assert.deepEqual([t.montoNeto, t.montoExento, t.iva, t.montoTotal], [0, 0, 0, 0]);
  assert.throws(() => calcularTotales(61, [it(1, -5)], undefined, { permitirTotalCero: true }), ErrorEntrada);
});

test('notas de una factura de compra retienen el IVA como ella (el SII rechaza el set sin la retención)', () => {
  // NC 61 que devuelve parte de una 46: mismo neto e IVA, retención código 15 y total = neto.
  const t = calcularTotales(61, [it(352, 8028), it(13, 4461)], undefined, { retencionIvaTotal: true });
  assert.equal(t.montoNeto, 2883849);
  assert.deepEqual(t.retenciones, [{ tipo: 15, tasa: 19, monto: t.iva }]);
  assert.equal(t.montoTotal, t.montoNeto);
  // Sin la marca, una nota común no retiene; la marca no cambia una factura 33.
  assert.deepEqual(calcularTotales(61, [it(1, 100000)]).retenciones, []);
  assert.deepEqual(calcularTotales(33, [it(1, 100000)], undefined, { retencionIvaTotal: true }).retenciones, []);
});

test('retieneIvaTotal: la 46 siempre, la nota que la referencia, la nota marcada y nada más', () => {
  const ref = (tipoDoc: number | 'SET') => [{ tipoDoc: 'SET' as const }, { tipoDoc }];
  assert.equal(retieneIvaTotal(46), true);
  assert.equal(retieneIvaTotal(61, ref(46)), true);
  assert.equal(retieneIvaTotal(56, ref(61)), false);
  assert.equal(retieneIvaTotal(56, ref(61), true), true);
  assert.equal(retieneIvaTotal(61, ref(33)), false);
  assert.equal(retieneIvaTotal(33, ref(46), true), false);
});
