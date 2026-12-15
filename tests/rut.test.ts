import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dvDe, normalizarRut, rutValido, separarRut } from '../src/rut';

test('dígito verificador conocido', () => {
  assert.equal(dvDe(76222222), '1');
  assert.equal(dvDe(11111111), '1');
  assert.equal(dvDe(60803000), 'K');
});
test('normaliza puntos y minúsculas', () => {
  assert.equal(normalizarRut('76.222.222-1'), '76222222-1');
  assert.equal(normalizarRut('60803000-k'), '60803000-K');
  assert.throws(() => normalizarRut('abc'));
});
test('rutValido y separarRut', () => {
  assert.equal(rutValido('76222222-1'), true);
  assert.equal(rutValido('76222222-2'), false);
  assert.deepEqual(separarRut('76.222.222-1'), { cuerpo: '76222222', dv: '1' });
});
