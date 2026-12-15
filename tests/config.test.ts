import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cargarConfig } from '../src/config';

const base = { DATABASE_URL: 'postgresql://x', LLAVE_MAESTRA: Buffer.alloc(32).toString('base64') };

test('CORREO_PRUEBAS tiene valor por defecto y se puede cambiar', () => {
  assert.equal(cargarConfig(base).CORREO_PRUEBAS, 'dte@ejemplo.cl');
  assert.equal(cargarConfig({ ...base, CORREO_PRUEBAS: 'otra@ejemplo.cl' }).CORREO_PRUEBAS, 'otra@ejemplo.cl');
});

test('BUZON_DESDE es opcional y, si viene, debe ser una fecha', () => {
  assert.equal(cargarConfig(base).BUZON_DESDE, undefined);
  assert.equal(cargarConfig({ ...base, BUZON_DESDE: '2026-12-07' }).BUZON_DESDE, '2026-12-07');
  assert.throws(() => cargarConfig({ ...base, BUZON_DESDE: 'ayer' }), /BUZON_DESDE/);
});
