import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Dispatcher, MockAgent } from 'undici';
import { crearBuzon, ErrorGraph, RespuestaDemasiadoGrande, RespuestaInvalidaGraph } from '../../src/correo/buzon';
import { BUZON, CFG_GRAPH, graphFalso } from '../ayudas/graph-falso';

const desde = new Date('2026-12-01T00:00:00Z');
const todos = async <T>(it: AsyncIterable<T>): Promise<T[]> => {
  const r: T[] = [];
  for await (const x of it) r.push(x);
  return r;
};

test('lista con el filtro pedido (la fecha primero), id inmutable y solo GET', async () => {
  const { agente, estado } = graphFalso([
    { id: 'm1', recibido: '2026-12-02T10:00:00Z', adjuntos: [] },
    { id: 'm2', de: null, recibido: '2026-12-03T10:00:00Z', adjuntos: [] },
  ]);
  const buzon = crearBuzon(CFG_GRAPH, { dispatcher: agente });
  const m = await todos(buzon.listarDesde(desde));
  assert.deepEqual(m.map((x) => [x.id, x.remitente]), [['m1', 'proveedor@pena.cl'], ['m2', '']]);
  assert.equal(m[0].recibidoEl.toISOString(), '2026-12-02T10:00:00.000Z');
  assert.equal(buzon.direccion, BUZON);
  const path = decodeURIComponent(estado.peticiones[0].path);
  assert.match(path, /\$filter=receivedDateTime ge 2026-12-01T00:00:00\.000Z and hasAttachments eq true/);
  assert.match(path, /\$select=id,internetMessageId,from,subject,receivedDateTime/);
  assert.match(path, /\$orderby=receivedDateTime&\$top=50/);
  assert.deepEqual(estado.prohibidas, []);
});

test('sigue @odata.nextLink pero nunca a otro host (el token no sale de Graph)', async () => {
  const a = new MockAgent();
  a.disableNetConnect();
  a.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 't', expires_in: 3600 }).persist();
  const g = a.get('https://graph.microsoft.com');
  const msg = (id: string) => ({ id, receivedDateTime: '2026-12-02T10:00:00Z', from: { emailAddress: { address: 'a@b.cl' } } });
  g.intercept({ path: (p: string) => p.includes('/messages?') && !p.includes('pagina=2'), method: 'GET' }).reply(200, { value: [msg('a')], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/users/x/messages?pagina=2' });
  g.intercept({ path: (p: string) => p.includes('pagina=2'), method: 'GET' }).reply(200, { value: [msg('b')] });
  assert.deepEqual((await todos(crearBuzon(CFG_GRAPH, { dispatcher: a }).listarDesde(desde))).map((x) => x.id), ['a', 'b']);

  const b = new MockAgent();
  b.disableNetConnect();
  b.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 't', expires_in: 3600 });
  b.get('https://graph.microsoft.com').intercept({ path: /messages/, method: 'GET' }).reply(200, { value: [msg('a')], '@odata.nextLink': 'https://malo.example.com/robar' });
  await assert.rejects(todos(crearBuzon(CFG_GRAPH, { dispatcher: b }).listarDesde(desde)), (e: unknown) => e instanceof ErrorGraph && /otro host/.test(e.message));
});

test('adjuntos: solo fileAttachment, la lista no trae contenido y se baja aparte', async () => {
  const { agente, estado } = graphFalso([
    {
      id: 'm1/con+raros=',
      recibido: '2026-12-02T10:00:00Z',
      adjuntos: [
        { id: 'a1', nombre: 'envio.xml', bytes: Buffer.from('<x/>') },
        { id: 'a2', nombre: 'otro correo', bytes: Buffer.from('zz'), odata: '#microsoft.graph.itemAttachment' },
      ],
    },
  ]);
  const buzon = crearBuzon(CFG_GRAPH, { dispatcher: agente });
  const lista = await buzon.adjuntos('m1/con+raros=');
  assert.deepEqual(lista.map((a) => [a.id, a.nombre, a.tipo, a.tamano]), [['a1', 'envio.xml', 'application/xml', 4]]);
  assert.deepEqual(estado.descargas, []);
  assert.equal((await lista[0].contenido()).toString(), '<x/>');
  assert.deepEqual(estado.descargas, ['a1']);
  assert.ok(estado.peticiones.every((p) => p.metodo === 'GET'));
  assert.deepEqual(estado.prohibidas, []);
});

test('un adjunto que pasa el tope aunque Graph diga otra cosa se corta sin decodificarlo', async () => {
  const { agente } = graphFalso([{ id: 'm1', recibido: '2026-12-02T10:00:00Z', adjuntos: [{ id: 'a1', nombre: 'grande.xml', bytes: Buffer.alloc(10_000), tamano: 10 }] }]);
  const buzon = crearBuzon(CFG_GRAPH, { dispatcher: agente, maxBytesAdjunto: 100 });
  const [a] = await buzon.adjuntos('m1');
  await assert.rejects(a.contenido(), RespuestaDemasiadoGrande);
});

test('401: renueva el token una sola vez y reintenta', async () => {
  const a = new MockAgent();
  a.disableNetConnect();
  const t = a.get('https://login.microsoftonline.com');
  t.intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 'viejo', expires_in: 3600 });
  t.intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 'nuevo', expires_in: 3600 });
  const g = a.get('https://graph.microsoft.com');
  g.intercept({ path: /messages/, method: 'GET', headers: { authorization: 'Bearer viejo' } }).reply(401, {});
  g.intercept({ path: /messages/, method: 'GET', headers: { authorization: 'Bearer nuevo' } }).reply(200, { value: [] });
  assert.deepEqual(await todos(crearBuzon(CFG_GRAPH, { dispatcher: a }).listarDesde(desde)), []);
  a.assertNoPendingInterceptors();
});

test('un 401 que se repite no entra en bucle; un 500 sale como ErrorGraph con su estado', async () => {
  const a = new MockAgent();
  a.disableNetConnect();
  a.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 't', expires_in: 3600 }).persist();
  const g = a.get('https://graph.microsoft.com');
  g.intercept({ path: /messages/, method: 'GET' }).reply(401, {}).times(2);
  await assert.rejects(todos(crearBuzon(CFG_GRAPH, { dispatcher: a }).listarDesde(desde)), (e: unknown) => e instanceof ErrorGraph && e.estado === 401);
  g.intercept({ path: /messages/, method: 'GET' }).reply(500, {});
  await assert.rejects(todos(crearBuzon(CFG_GRAPH, { dispatcher: a }).listarDesde(desde)), (e: unknown) => e instanceof ErrorGraph && e.estado === 500);
});

/** Un dispatcher que entrega los encabezados y corta el cuerpo a la mitad (un corte de red o un timeout de lectura). */
class CortaElCuerpo extends Dispatcher {
  constructor(private readonly de: MockAgent) {
    super();
  }
  dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    // Solo el cuerpo de Graph: el del token tiene que llegar entero.
    if (!String(opts.origin).includes('graph.microsoft.com')) return this.de.dispatch(opts, handler);
    const envuelto = new Proxy(handler, {
      get(t, p) {
        const h = t as unknown as Record<string | symbol, unknown>;
        if (p === 'onComplete') return () => (h.onError as (e: Error) => void).call(t, new Error('terminated'));
        if (p === 'onResponseEnd') return (...x: unknown[]) => (h.onResponseError as (c: unknown, e: Error) => void).call(t, x[0], new Error('terminated'));
        const v = h[p];
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    return this.de.dispatch(opts, envuelto as Dispatcher.DispatchHandler);
  }
}

function graphConRespuesta(cuerpo: string | object, status = 200, headers: Record<string, string> = {}) {
  const a = new MockAgent();
  a.disableNetConnect();
  a.get('https://login.microsoftonline.com').intercept({ path: '/tenant-1/oauth2/v2.0/token', method: 'POST' }).reply(200, { access_token: 't', expires_in: 3600 }).persist();
  a.get('https://graph.microsoft.com').intercept({ path: /messages/, method: 'GET' }).reply(status, cuerpo, { headers }).persist();
  return a;
}

test('un corte o timeout a mitad del cuerpo es ErrorGraph(0) (se reintenta), no RespuestaInvalidaGraph', async () => {
  const buzon = crearBuzon(CFG_GRAPH, { dispatcher: new CortaElCuerpo(graphConRespuesta({ value: [] })) });
  await assert.rejects(todos(buzon.listarDesde(desde)), (e: unknown) => e instanceof ErrorGraph && !(e instanceof RespuestaInvalidaGraph) && e.estado === 0 && /terminated/.test(e.message));
});

test('solo un cuerpo que no es JSON es RespuestaInvalidaGraph (reintentar no lo arregla)', async () => {
  const buzon = crearBuzon(CFG_GRAPH, { dispatcher: graphConRespuesta('<html>no es json</html>') });
  await assert.rejects(todos(buzon.listarDesde(desde)), (e: unknown) => e instanceof RespuestaInvalidaGraph);
});

test('un 429 de Graph lleva el Retry-After', async () => {
  const buzon = crearBuzon(CFG_GRAPH, { dispatcher: graphConRespuesta({}, 429, { 'retry-after': '120' }) });
  await assert.rejects(todos(buzon.listarDesde(desde)), (e: unknown) => e instanceof ErrorGraph && e.estado === 429 && e.reintentarEnS === 120);
});
