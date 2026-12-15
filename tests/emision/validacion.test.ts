import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validarEntrada } from '../../src/emision/validacion';
import type { EntradaDocumento } from '../../src/sii/dte';

const ahora = new Date('2026-12-06T15:00:00Z');
const nota = (referencias: EntradaDocumento['referencias'], precio = 1000): EntradaDocumento => ({
  tipo: 61,
  fechaEmision: '2026-12-06',
  receptor: { rut: '76123456-0', razonSocial: 'Cliente Ltda', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' },
  items: [{ nombre: 'x', cantidad: 1, precioUnitario: precio }],
  referencias,
});
const set = { tipoDoc: 'SET' as const, folio: '0', fecha: '2026-12-06', razon: 'CASO 1-1' };
const doc = { tipoDoc: 33 as const, folio: '5', fecha: '2026-12-06', razon: 'Corrige giro' };

test('la referencia SET no necesita código, pero la del documento sí', () => {
  assert.deepEqual(validarEntrada(nota([set, { ...doc, codigo: 3 }]), ahora), []);
  assert.ok(validarEntrada(nota([set, doc]), ahora).some((e) => e.campo === 'referencias[1].codigo'));
  assert.ok(validarEntrada(nota([set]), ahora).some((e) => e.campo === 'referencias'), 'solo SET no referencia ningún documento');
});

test('el total cero de una nota de solo texto se admite únicamente con la opción expresa', () => {
  const cero = nota([set, { ...doc, codigo: 2 }], 0);
  assert.ok(validarEntrada(cero, ahora).some((e) => /mayor que cero/.test(e.mensaje)));
  assert.deepEqual(validarEntrada(cero, ahora, { permitirTotalCero: true }), []);
});
