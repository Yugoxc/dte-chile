import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leerPfx, diasParaVencer, ErrorCertificado } from '../../src/sii/certificado';
import { crearPfxDePrueba } from '../ayudas/pfx-de-prueba';

const vence = new Date('2027-03-01T00:00:00Z');

test('lee el RUT desde el serialNumber del sujeto (formato IDOK) y el vencimiento', () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '12345678-5', vence });
  const c = leerPfx(pfx, clave);
  assert.equal(c.rutTitular, '12345678-5');
  assert.equal(c.venceEl.getTime(), vence.getTime());
  assert.equal(c.nombreTitular, 'PERSONA DE PRUEBA');
  assert.ok(c.certificadoBase64.length > 100 && c.modulo.length > 100 && c.exponente === 'AQAB');
  assert.match(c.llavePrivadaPem, /BEGIN RSA PRIVATE KEY/);
});

test('con puntos en el serialNumber igual se normaliza', () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11.111.111-1', vence });
  assert.equal(leerPfx(pfx, clave).rutTitular, '11111111-1');
});

test('fallback: sin serialNumber lee el RUT del otherName de subjectAltName (OID 1.3.6.1.4.1.8321.1)', () => {
  const { pfx, clave } = crearPfxDePrueba({ rut: '11.111.111-1', vence, rutEn: 'san' });
  assert.equal(leerPfx(pfx, clave).rutTitular, '11111111-1');
});

test('clave incorrecta lanza ErrorCertificado sin incluir la clave', () => {
  const { pfx } = crearPfxDePrueba({ rut: '11111111-1', vence });
  const mala = 'esta-clave-no-debe-aparecer';
  assert.throws(
    () => leerPfx(pfx, mala),
    (e: unknown) => e instanceof ErrorCertificado && e.message === 'clave incorrecta' && !e.message.includes(mala),
  );
});

test('un archivo que no es pfx lanza ErrorCertificado', () => {
  assert.throws(() => leerPfx(Buffer.from('basura'), 'x'), ErrorCertificado);
});

test('diasParaVencer da 29 para un certificado que vence en 29 días', () => {
  const hoy = new Date('2026-12-06T00:00:00Z');
  const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date(hoy.getTime() + 29 * 86_400_000) });
  assert.equal(diasParaVencer(leerPfx(pfx, clave), hoy), 29);
});
