import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { MockAgent } from 'undici';
import { crearAlertar } from '../../src/notificaciones/alertas';
import { firmarCuerpo, notificar } from '../../src/notificaciones/webhooks';

const servicio = { webhookUrl: 'http://erp:3000/sii/eventos', webhookSecreto: 'secreto-hmac' };
const evento = { tipo: 'documento_actualizado' as const, documentoId: 'doc1', estado: 'aceptado', folio: 7 };

function agente() {
  const a = new MockAgent();
  a.disableNetConnect();
  return a;
}

test('firma el cuerpo con HMAC-SHA256 verificable en X-Sii-Firma', async () => {
  const a = agente();
  let cuerpo = '';
  let firma = '';
  a.get('http://erp:3000')
    .intercept({ path: '/sii/eventos', method: 'POST', body: (b) => ((cuerpo = String(b)), true), headers: (h) => ((firma = String(h['x-sii-firma'])), true) })
    .reply(200, 'ok');
  await notificar(servicio, evento, { dispatcher: a });
  assert.deepEqual(JSON.parse(cuerpo), evento);
  assert.equal(firma, `sha256=${createHmac('sha256', 'secreto-hmac').update(cuerpo).digest('hex')}`);
  assert.equal(firma, firmarCuerpo('secreto-hmac', cuerpo));
});

test('reintenta ante 500 y termina cuando responde bien', async () => {
  const a = agente();
  const c = a.get('http://erp:3000');
  c.intercept({ path: '/sii/eventos', method: 'POST' }).reply(500, 'x');
  c.intercept({ path: '/sii/eventos', method: 'POST' }).reply(502, 'x');
  c.intercept({ path: '/sii/eventos', method: 'POST' }).reply(204, '');
  const esperas: number[] = [];
  await notificar(servicio, evento, { dispatcher: a, dormir: async (ms) => void esperas.push(ms) });
  assert.deepEqual(esperas, [1000, 5000]);
  a.assertNoPendingInterceptors();
});

test('tras 3 intentos fallidos lanza error', async () => {
  const a = agente();
  a.get('http://erp:3000').intercept({ path: '/sii/eventos', method: 'POST' }).reply(500, 'x').times(3);
  await assert.rejects(notificar(servicio, evento, { dispatcher: a, dormir: async () => {} }), /3 intentos.*HTTP 500/);
});

test('sin URL o sin secreto no envía nada', async () => {
  const a = agente(); // sin interceptores: cualquier llamada fallaría
  await notificar({ webhookUrl: null, webhookSecreto: null }, evento, { dispatcher: a });
  await notificar({ webhookUrl: 'http://x', webhookSecreto: null }, evento, { dispatcher: a });
});

test('alertar envía el correo al destino y no lanza si el correo falla', async () => {
  const enviados: { para: string[]; asunto: string }[] = [];
  await crearAlertar(async (c) => void enviados.push(c), 'a@x.cl, b@x.cl')('Certificado por vencer', 'detalle <b>');
  assert.deepEqual(enviados[0].para, ['a@x.cl', 'b@x.cl']);
  assert.equal(enviados[0].asunto, '[dte-chile] Certificado por vencer');
  await crearAlertar(async () => {
    throw new Error('Graph caído');
  }, 'a@x.cl')('x', 'y'); // no lanza
  await crearAlertar(undefined, undefined)('sin correo', 'solo log'); // no lanza
});
