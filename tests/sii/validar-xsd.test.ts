import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validarContraXsd } from '../../src/sii/validar-xsd';

test('un xmllint que no termina se corta por tiempo y falla con un error claro (no cuelga el worker)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmllint-falso-'));
  const falso = join(dir, 'xmllint');
  writeFileSync(falso, '#!/bin/sh\nsleep 10\n');
  chmodSync(falso, 0o755);
  const antes = Date.now();
  assert.throws(() => validarContraXsd('<EnvioDTE/>', 'EnvioDTE', { ejecutable: falso, timeoutMs: 300 }), /no terminó en/);
  assert.ok(Date.now() - antes < 5000);
});

test('con el xmllint real sigue validando', () => {
  const r = validarContraXsd('<EnvioDTE xmlns="http://www.sii.cl/SiiDte"><x/></EnvioDTE>', 'EnvioDTE');
  assert.equal(r.ok, false);
});
