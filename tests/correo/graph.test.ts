import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent } from 'undici';
import { crearEnviarCorreo, ErrorGraph } from '../../src/correo/graph';

const cfg = { tenantId: 'tenant-1', clientId: 'cliente-1', clientSecret: 'secreto-de-prueba', remitente: 'dte@ejemplo.cl' };
const adjunto = { nombre: 'a.pdf', tipo: 'application/pdf', contenido: Buffer.from('%PDF-prueba') };

function agente() {
  const a = new MockAgent();
  a.disableNetConnect();
  return a;
}
const token = (a: MockAgent, valor: string, veces = 1) =>
  a.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: valor, expires_in: 3600 }).times(veces);

test('envía con los adjuntos en base64 y el token de client credentials', async () => {
  const a = agente();
  let cuerpoToken = '';
  a.get('https://login.microsoftonline.com')
    .intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST', body: (b) => ((cuerpoToken = String(b)), true) })
    .reply(200, { access_token: 'tok-1', expires_in: 3600 });
  let enviado!: { message: { subject: string; body: { contentType: string }; toRecipients: { emailAddress: { address: string } }[]; attachments: { name: string; contentBytes: string }[] } };
  a.get('https://graph.microsoft.com')
    .intercept({ path: '/v1.0/users/dte%40ejemplo.cl/sendMail', method: 'POST', headers: { authorization: 'Bearer tok-1' }, body: (b) => ((enviado = JSON.parse(String(b))), true) })
    .reply(202, '');
  await crearEnviarCorreo(cfg, { dispatcher: a })({ para: ['pagos@cliente.cl'], asunto: 'Factura 7', html: '<p>hola</p>', adjuntos: [adjunto] });
  assert.match(cuerpoToken, /grant_type=client_credentials/);
  assert.match(cuerpoToken, /scope=https%3A%2F%2Fgraph\.microsoft\.com%2F\.default/);
  assert.equal(enviado.message.subject, 'Factura 7');
  assert.equal(enviado.message.body.contentType, 'HTML');
  assert.equal(enviado.message.toRecipients[0].emailAddress.address, 'pagos@cliente.cl');
  assert.equal(enviado.message.attachments[0].name, 'a.pdf');
  assert.equal(Buffer.from(enviado.message.attachments[0].contentBytes, 'base64').toString(), '%PDF-prueba');
});

test('renueva el token y reintenta una vez si Graph responde 401', async () => {
  const a = agente();
  a.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 'viejo', expires_in: 3600 });
  a.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 'nuevo', expires_in: 3600 });
  const g = a.get('https://graph.microsoft.com');
  g.intercept({ path: /sendMail/, method: 'POST', headers: { authorization: 'Bearer viejo' } }).reply(401, { error: 'InvalidAuthenticationToken' });
  g.intercept({ path: /sendMail/, method: 'POST', headers: { authorization: 'Bearer nuevo' } }).reply(202, '');
  await crearEnviarCorreo(cfg, { dispatcher: a })({ para: ['x@y.cl'], asunto: 'a', html: 'b' });
  a.assertNoPendingInterceptors();
});

test('cachea el token entre envíos y lo renueva al vencer', async () => {
  const a = agente();
  token(a, 'tok-a');
  token(a, 'tok-b');
  a.get('https://graph.microsoft.com').intercept({ path: /sendMail/, method: 'POST', headers: { authorization: 'Bearer tok-a' } }).reply(202, '').times(2);
  a.get('https://graph.microsoft.com').intercept({ path: /sendMail/, method: 'POST', headers: { authorization: 'Bearer tok-b' } }).reply(202, '');
  let ahora = 0;
  const enviar = crearEnviarCorreo(cfg, { dispatcher: a, ahora: () => ahora });
  await enviar({ para: ['x@y.cl'], asunto: 'a', html: 'b' });
  ahora = 1800_000;
  await enviar({ para: ['x@y.cl'], asunto: 'a', html: 'b' }); // mismo token
  ahora = 3600_000; // dentro del último minuto: se renueva
  await enviar({ para: ['x@y.cl'], asunto: 'a', html: 'b' });
  a.assertNoPendingInterceptors();
});

test('un error de Graph lanza un mensaje sin el secreto', async () => {
  const a = agente();
  token(a, 'tok');
  a.get('https://graph.microsoft.com').intercept({ path: /sendMail/, method: 'POST' }).reply(403, { error: 'ErrorAccessDenied' });
  await assert.rejects(crearEnviarCorreo(cfg, { dispatcher: a })({ para: ['x@y.cl'], asunto: 'a', html: 'b' }), (e: Error) => /HTTP 403/.test(e.message) && !e.message.includes('secreto-de-prueba'));
});

test('sin destinatarios falla antes de llamar a Graph', async () => {
  await assert.rejects(crearEnviarCorreo(cfg, { dispatcher: agente() })({ para: [], asunto: 'a', html: 'b' }), /destinatarios/);
});

const correoSimple = { para: ['x@y.cl'], asunto: 'a', html: 'b' };

test('429 y 5xx salen como ErrorGraph con su estado (el trabajo los reintenta), y 429 trae el Retry-After', async () => {
  const a = agente();
  token(a, 'tok');
  const g = a.get('https://graph.microsoft.com');
  g.intercept({ path: /sendMail/, method: 'POST' }).reply(429, { error: 'TooManyRequests' }, { headers: { 'retry-after': '7' } });
  g.intercept({ path: /sendMail/, method: 'POST' }).reply(503, {});
  const enviar = crearEnviarCorreo(cfg, { dispatcher: a });
  await assert.rejects(enviar(correoSimple), (e: unknown) => e instanceof ErrorGraph && e.estado === 429 && e.reintentarEnS === 7 && /HTTP 429/.test(e.message));
  await assert.rejects(enviar(correoSimple), (e: unknown) => e instanceof ErrorGraph && e.estado === 503 && e.reintentarEnS === undefined);
});

test('un corte de red al enviar es un ErrorGraph con estado 0 (no una falla del correo)', async () => {
  const a = agente();
  token(a, 'tok');
  a.get('https://graph.microsoft.com').intercept({ path: /sendMail/, method: 'POST' }).replyWithError(new Error('socket hang up'));
  await assert.rejects(crearEnviarCorreo(cfg, { dispatcher: a })(correoSimple), (e: unknown) => e instanceof ErrorGraph && e.estado === 0 && /socket hang up/.test(e.message));
});

test('un 403 sigue siendo ErrorGraph 403 y un token que no se obtiene también lleva su estado', async () => {
  const a = agente();
  a.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(500, {});
  await assert.rejects(crearEnviarCorreo(cfg, { dispatcher: a })(correoSimple), (e: unknown) => e instanceof ErrorGraph && e.estado === 500 && /token/.test(e.message) && !e.message.includes('secreto-de-prueba'));
});
