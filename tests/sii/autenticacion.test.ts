import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MockAgent } from 'undici';
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { obtenerSemilla, obtenerToken, invalidarToken, ErrorSii } from '../../src/sii/autenticacion';
import { hostSii } from '../../src/sii/ambientes';
import { leerPfx } from '../../src/sii/certificado';
import { crearPfxDePrueba } from '../ayudas/pfx-de-prueba';

const fx = (n: string) => readFileSync(new URL(`../fixtures/sii/${n}`, import.meta.url), 'utf8');
const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
const cert = leerPfx(pfx, clave);
const ORIGEN = 'https://maullin.sii.cl';

function nuevoAgente() {
  const agent = new MockAgent();
  agent.disableNetConnect();
  return agent;
}

beforeEach(() => invalidarToken('certificacion', cert.rutTitular));

test('hosts: certificación es maullin y producción palena', () => {
  assert.equal(hostSii('certificacion'), 'maullin.sii.cl');
  assert.equal(hostSii('produccion'), 'palena.sii.cl');
});

test('obtenerSemilla extrae la SEMILLA', async () => {
  const agent = nuevoAgente();
  agent.get(ORIGEN).intercept({ path: '/DTEWS/CrSeed.jws', method: 'POST' }).reply(200, fx('semilla-ok.xml'));
  assert.equal(await obtenerSemilla('certificacion', { dispatcher: agent }), '000000000078');
});

test('obtenerToken manda un getToken firmado y devuelve el TOKEN', async () => {
  const agent = nuevoAgente();
  agent.get(ORIGEN).intercept({ path: '/DTEWS/CrSeed.jws', method: 'POST' }).reply(200, fx('semilla-ok.xml'));
  let cuerpoEnviado = '';
  agent
    .get(ORIGEN)
    .intercept({
      path: '/DTEWS/GetTokenFromSeed.jws',
      method: 'POST',
      body: (b) => {
        cuerpoEnviado = b;
        return true;
      },
    })
    .reply(200, fx('token-ok.xml'));
  const token = await obtenerToken('certificacion', cert, { dispatcher: agent });
  assert.equal(token, 'XAuSbYXiNh9Ik');

  // El parámetro pszXml viaja escapado dentro del sobre SOAP: se decodifica y se verifica la firma.
  const m = /<pszXml[^>]*>([\s\S]*?)<\/pszXml>/.exec(cuerpoEnviado)!;
  const firmado = m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  assert.match(firmado, /<Semilla>000000000078<\/Semilla>/);
  const xml = firmado.replace(/^<\?xml[^>]*\?>/, '');
  const sig = new DOMParser().parseFromString(xml, 'text/xml').getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')[0];
  const v = new SignedXml({ publicCert: cert.certificadoPem });
  v.loadSignature(sig);
  assert.equal(v.checkSignature(xml), true);
});

test('el token se reutiliza y se renueva al invalidarlo', async () => {
  const agent = nuevoAgente();
  const base = agent.get(ORIGEN);
  base.intercept({ path: '/DTEWS/CrSeed.jws', method: 'POST' }).reply(200, fx('semilla-ok.xml')).times(2);
  base.intercept({ path: '/DTEWS/GetTokenFromSeed.jws', method: 'POST' }).reply(200, fx('token-ok.xml')).times(2);
  await obtenerToken('certificacion', cert, { dispatcher: agent });
  await obtenerToken('certificacion', cert, { dispatcher: agent }); // desde memoria: no consume interceptores
  invalidarToken('certificacion', cert.rutTitular);
  await obtenerToken('certificacion', cert, { dispatcher: agent });
  agent.assertNoPendingInterceptors();
});

test('el token vence según el reloj inyectado', async () => {
  const agent = nuevoAgente();
  const base = agent.get(ORIGEN);
  base.intercept({ path: '/DTEWS/CrSeed.jws', method: 'POST' }).reply(200, fx('semilla-ok.xml')).times(2);
  base.intercept({ path: '/DTEWS/GetTokenFromSeed.jws', method: 'POST' }).reply(200, fx('token-ok.xml')).times(2);
  let t = 1_000_000;
  await obtenerToken('certificacion', cert, { dispatcher: agent, ahora: () => t });
  t += 31 * 60 * 1000;
  await obtenerToken('certificacion', cert, { dispatcher: agent, ahora: () => t });
  agent.assertNoPendingInterceptors();
});

test('token-error lanza ErrorSii con el código del SII', async () => {
  const agent = nuevoAgente();
  const base = agent.get(ORIGEN);
  base.intercept({ path: '/DTEWS/CrSeed.jws', method: 'POST' }).reply(200, fx('semilla-ok.xml'));
  base.intercept({ path: '/DTEWS/GetTokenFromSeed.jws', method: 'POST' }).reply(200, fx('token-error.xml'));
  await assert.rejects(
    obtenerToken('certificacion', cert, { dispatcher: agent }),
    (e: unknown) => e instanceof ErrorSii && e.codigo === '05' && e.reintentable === false && /firma invalida/.test(e.message),
  );
});

test('un 5xx lanza ErrorSii reintentable', async () => {
  const agent = nuevoAgente();
  agent.get(ORIGEN).intercept({ path: '/DTEWS/CrSeed.jws', method: 'POST' }).reply(503, 'caído');
  await assert.rejects(
    obtenerSemilla('certificacion', { dispatcher: agent }),
    (e: unknown) => e instanceof ErrorSii && e.reintentable === true && e.codigo === 'HTTP_503',
  );
});

test('un timeout o error de red lanza ErrorSii reintentable', async () => {
  const agent = nuevoAgente();
  agent.get(ORIGEN).intercept({ path: '/DTEWS/CrSeed.jws', method: 'POST' }).replyWithError(new Error('socket hang up'));
  await assert.rejects(
    obtenerSemilla('certificacion', { dispatcher: agent }),
    (e: unknown) => e instanceof ErrorSii && e.reintentable === true && e.codigo === 'RED',
  );
});
