import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { cifrar, descifrar } from '../../src/seguridad/cifrado';

const llave = randomBytes(32);

test('ida y vuelta devuelve lo mismo', () => {
  const datos = Buffer.from('secreto ñandú 🔑');
  assert.deepEqual(descifrar(cifrar(datos, llave), llave), datos);
});

test('alterar un byte del texto lanza error', () => {
  const t = cifrar(Buffer.from('hola'), llave).split('.');
  const datos = Buffer.from(t[3], 'base64url');
  datos[0] ^= 1;
  t[3] = datos.toString('base64url');
  assert.throws(() => descifrar(t.join('.'), llave), /no se pudo descifrar/);
});

test('otra llave lanza error', () => {
  const t = cifrar(Buffer.from('hola'), llave);
  assert.throws(() => descifrar(t, randomBytes(32)), /no se pudo descifrar/);
});

test('dos cifrados del mismo dato difieren (IV aleatorio)', () => {
  const d = Buffer.from('igual');
  assert.notEqual(cifrar(d, llave), cifrar(d, llave));
});

test('el formato es v1.<iv>.<tag>.<datos>', () => {
  assert.match(cifrar(Buffer.from('x'), llave), /^v1\.[\w-]+\.[\w-]+\.[\w-]*$/);
});
