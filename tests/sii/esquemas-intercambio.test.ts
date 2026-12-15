import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validarContraXsd } from '../../src/sii/validar-xsd';

// Los XSD de intercambio y el de libros (IECV, que además arrastra LceCoCertif/LceCal/LceSiiTypes) compilan: un documento de otra raíz
// falla por «sin declaración global» y no por un esquema que no carga (que sería un error de xmllint).
for (const esquema of ['RespuestaEnvioDTE', 'EnvioRecibos', 'Recibos', 'LibroCompraVenta'] as const) {
  test(`el XSD ${esquema} carga y rechaza un documento ajeno`, () => {
    const r = validarContraXsd('<Otro/>', esquema);
    assert.equal(r.ok, false);
    assert.ok(r.errores.some((l) => /No matching global declaration/.test(l)), r.errores.join('|'));
    assert.ok(!r.errores.some((l) => /failed to load|parser error|I\/O warning/i.test(l)), r.errores.join('|'));
  });
}

test('un RespuestaEnvioDTE vacío falla por contenido faltante, no por esquema roto', () => {
  const r = validarContraXsd('<RespuestaDTE xmlns="http://www.sii.cl/SiiDte" version="1.0"/>', 'RespuestaEnvioDTE');
  assert.equal(r.ok, false);
  assert.ok(r.errores.some((l) => /RespuestaDTE/.test(l)), r.errores.join('|'));
});
