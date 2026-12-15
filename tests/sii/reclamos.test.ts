import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MockAgent } from 'undici';
import { consultarFechaRecepcion, fechaDeChile, listarEventos, registrarAccion } from '../../src/sii/reclamos';
import { ErrorSii } from '../../src/sii/errores';

const fx = (n: string) => readFileSync(new URL(`../fixtures/sii/${n}`, import.meta.url), 'utf8');
const RUTA = '/WSREGISTRORECLAMODTE/registroreclamodteservice';
const NS_SOBRE = /xmlns:m="http:\/\/ws\.registroreclamodte\.diii\.sdi\.sii\.cl"/;
const DOC = { emisorRut: '76123456-0', tipo: 33, folio: 1234 };

/** SII simulado del servicio de reclamos: guarda el cuerpo y las cabeceras que recibió. */
function siiReclamos(respuesta: string | number, origen = 'https://ws2.sii.cl') {
  const a = new MockAgent();
  a.disableNetConnect();
  const visto = { cuerpo: '', cookie: '', soapaction: '' };
  a.get(origen)
    .intercept({
      path: RUTA,
      method: 'POST',
      headers: (h) => {
        visto.cookie = String(h['cookie'] ?? '');
        visto.soapaction = String(h['soapaction'] ?? '');
        return true;
      },
      body: (b) => ((visto.cuerpo = String(b)), true),
    })
    .reply(typeof respuesta === 'number' ? respuesta : 200, typeof respuesta === 'number' ? 'error' : fx(respuesta));
  return { a, visto };
}

test('ACD con respuesta 0 devuelve el código y la glosa', async () => {
  const { a, visto } = siiReclamos('reclamo-ok.xml');
  const r = await registrarAccion('certificacion', 'tok', DOC, 'ACD', { dispatcher: a });
  assert.deepEqual(r, { codigo: 0, descripcion: 'Evento registrado correctamente' });
  assert.match(visto.cuerpo, /<m:ingresarAceptacionReclamoDoc /);
  assert.match(visto.cuerpo, NS_SOBRE);
  // Sobre rpc/literal limpio: sin encodingStyle ni xsi:type.
  assert.doesNotMatch(visto.cuerpo, /encodingStyle|xsi:type/);
  assert.match(visto.cuerpo, /<rutEmisor[^>]*>76123456<\/rutEmisor>/);
  assert.match(visto.cuerpo, /<dvEmisor[^>]*>0<\/dvEmisor>/);
  assert.match(visto.cuerpo, /<tipoDoc[^>]*>33<\/tipoDoc>/);
  assert.match(visto.cuerpo, /<folio[^>]*>1234<\/folio>/);
  assert.match(visto.cuerpo, /<accionDoc[^>]*>ACD<\/accionDoc>/);
});

test('el sobre lleva la cookie TOKEN y nunca el certificado ni el token en el cuerpo', async () => {
  const { a, visto } = siiReclamos('reclamo-ok.xml');
  await registrarAccion('certificacion', 'tok-secreto', DOC, 'RCD', { dispatcher: a });
  assert.equal(visto.cookie, 'TOKEN=tok-secreto');
  assert.doesNotMatch(visto.cuerpo, /tok-secreto/);
  assert.doesNotMatch(visto.cuerpo, /CERTIFICATE|X509|Signature|PRIVATE KEY/i);
});

test('producción va a ws1.sii.cl y certificación a ws2.sii.cl', async () => {
  const prod = siiReclamos('reclamo-ok.xml', 'https://ws1.sii.cl');
  assert.equal((await registrarAccion('produccion', 'tok', DOC, 'ERM', { dispatcher: prod.a })).codigo, 0);
  assert.match(prod.visto.cuerpo, /<accionDoc[^>]*>ERM<\/accionDoc>/);
  // Con el mock de ws2 un llamado a producción no tiene a dónde ir: la conexión está deshabilitada.
  const cert = siiReclamos('reclamo-ok.xml', 'https://ws2.sii.cl');
  await assert.rejects(registrarAccion('produccion', 'tok', DOC, 'ACD', { dispatcher: cert.a }), (e: unknown) => e instanceof ErrorSii && e.codigo === 'RED');
});

test('«ya tiene acción» es un ErrorSii definitivo YA_TIENE_ACCION', async () => {
  const { a } = siiReclamos('reclamo-ya-tiene-accion.xml');
  await assert.rejects(registrarAccion('certificacion', 'tok', DOC, 'ACD', { dispatcher: a }), (e: unknown) => e instanceof ErrorSii && e.codigo === 'YA_TIENE_ACCION' && !e.reintentable && e.provisional);
});

test('«fuera de plazo» y «no existe» son ErrorSii definitivos', async () => {
  const f = siiReclamos('reclamo-fuera-de-plazo.xml');
  await assert.rejects(registrarAccion('certificacion', 'tok', DOC, 'RCD', { dispatcher: f.a }), (e: unknown) => e instanceof ErrorSii && e.codigo === 'FUERA_DE_PLAZO' && !e.reintentable && e.provisional);
  const n = siiReclamos('reclamo-no-existe.xml');
  await assert.rejects(registrarAccion('certificacion', 'tok', DOC, 'RCD', { dispatcher: n.a }), (e: unknown) => e instanceof ErrorSii && e.codigo === 'NO_EXISTE' && !e.reintentable && e.provisional);
});

test('un código desconocido es ErrorSii reintentable y conserva la glosa', async () => {
  const { a } = siiReclamos('reclamo-otro-error.xml');
  await assert.rejects(registrarAccion('certificacion', 'tok', DOC, 'ACD', { dispatcher: a }), (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === 'REGISTRO_99' && e.provisional && /Error interno/.test(e.message));
});

test('HTTP 500 es ErrorSii reintentable', async () => {
  const { a } = siiReclamos(500);
  await assert.rejects(registrarAccion('certificacion', 'tok', DOC, 'ACD', { dispatcher: a }), (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === 'HTTP_500');
});

test('consultarFechaRecepcion devuelve la fecha en hora de Chile como instante', async () => {
  const { a, visto } = siiReclamos('reclamo-fecha.xml');
  const f = await consultarFechaRecepcion('certificacion', 'tok', DOC, { dispatcher: a });
  // 05-12-2026 14:30:15 en Chile (verano, UTC-3) = 17:30:15 UTC.
  assert.equal(f?.toISOString(), '2026-12-05T17:30:15.000Z');
  assert.match(visto.cuerpo, /<m:consultarFechaRecepcionSii /);
  assert.match(visto.cuerpo, NS_SOBRE);
  assert.equal(visto.cookie, 'TOKEN=tok');
});

test('consultarFechaRecepcion sin fecha devuelve null; texto que no es fecha es error reintentable', async () => {
  const v = siiReclamos('reclamo-fecha-vacia.xml');
  assert.equal(await consultarFechaRecepcion('certificacion', 'tok', DOC, { dispatcher: v.a }), null);
  const i = siiReclamos('reclamo-fecha-ilegible.xml');
  await assert.rejects(consultarFechaRecepcion('certificacion', 'tok', DOC, { dispatcher: i.a }), (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === 'RESPUESTA');
});

test('fechaDeChile interpreta America/Santiago: verano UTC-3, invierno UTC-4 y los cambios de hora', () => {
  assert.equal(fechaDeChile('05-12-2026 14:30:15')?.toISOString(), '2026-12-05T17:30:15.000Z');
  assert.equal(fechaDeChile('15-07-2026 14:30:00')?.toISOString(), '2026-07-15T18:30:00.000Z');
  // Cambio a horario de verano: 05-09-2026 24:00 → 06-09-2026 01:00 (la hora 00:xx no existe).
  assert.equal(fechaDeChile('05-09-2026 23:30:00')?.toISOString(), '2026-09-06T03:30:00.000Z');
  assert.equal(fechaDeChile('06-09-2026 01:30:00')?.toISOString(), '2026-09-06T04:30:00.000Z');
  // Cambio a horario de invierno: la 23:30 del 04-04-2026 ocurre dos veces; se toma la primera (UTC-3).
  assert.equal(fechaDeChile('04-04-2026 23:30:00')?.toISOString(), '2026-04-05T02:30:00.000Z');
  assert.equal(fechaDeChile('05-04-2026 00:30:00')?.toISOString(), '2026-04-05T04:30:00.000Z');
  // El mismo reloj da instantes distintos en Chile y en UTC: no se interpreta como hora del servidor.
  assert.notEqual(fechaDeChile('05-12-2026 14:30:15')?.getTime(), Date.UTC(2026, 11, 5, 14, 30, 15));
});

test('fechaDeChile acepta barras, ISO local y sin segundos; rechaza lo imposible', () => {
  assert.equal(fechaDeChile('05/12/2026 14:30:15')?.toISOString(), '2026-12-05T17:30:15.000Z');
  assert.equal(fechaDeChile('2026-12-05T14:30:15')?.toISOString(), '2026-12-05T17:30:15.000Z');
  assert.equal(fechaDeChile('05-12-2026 14:30')?.toISOString(), '2026-12-05T17:30:00.000Z');
  assert.equal(fechaDeChile('05-12-2026')?.toISOString(), '2026-12-05T03:00:00.000Z');
  assert.equal(fechaDeChile('31-02-2026 10:00:00'), null);
  assert.equal(fechaDeChile('05-12-2026 25:00:00'), null);
  assert.equal(fechaDeChile('mañana'), null);
  assert.equal(fechaDeChile(''), null);
});

test('listarEventos devuelve acción y fecha de cada evento', async () => {
  const { a, visto } = siiReclamos('reclamo-eventos.xml');
  const r = await listarEventos('certificacion', 'tok', DOC, { dispatcher: a });
  assert.deepEqual(r, [
    { accion: 'ERM', fecha: new Date('2026-12-07T12:15:00.000Z') },
    { accion: 'ACD', fecha: new Date('2026-12-06T21:05:30.000Z') },
  ]);
  assert.match(visto.cuerpo, /<m:listarEventosHistDoc /);
  assert.match(visto.cuerpo, NS_SOBRE);
});

test('listarEventos con un solo evento, sin eventos y con código de error', async () => {
  const uno = siiReclamos('reclamo-evento-uno.xml');
  assert.deepEqual(await listarEventos('certificacion', 'tok', DOC, { dispatcher: uno.a }), [{ accion: 'RCD', fecha: new Date('2026-12-06T13:00:00.000Z') }]);
  const vacio = siiReclamos('reclamo-eventos-vacio.xml');
  assert.deepEqual(await listarEventos('certificacion', 'tok', DOC, { dispatcher: vacio.a }), []);
  const err = siiReclamos('reclamo-eventos-error.xml');
  await assert.rejects(listarEventos('certificacion', 'tok', DOC, { dispatcher: err.a }), (e: unknown) => e instanceof ErrorSii && e.reintentable && e.provisional && e.codigo === 'EVENTOS_16');
});

test('listarEventos sin codResp es un error, no una lista vacía', async () => {
  const { a } = siiReclamos('reclamo-eventos-sin-codigo.xml');
  await assert.rejects(listarEventos('certificacion', 'tok', DOC, { dispatcher: a }), (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === 'RESPUESTA');
});

test('listarEventos salta las entradas nil de listaEventosDoc', async () => {
  const { a } = siiReclamos('reclamo-eventos-nil.xml');
  assert.deepEqual(await listarEventos('certificacion', 'tok', DOC, { dispatcher: a }), [{ accion: 'ACD', fecha: new Date('2026-12-06T21:05:30.000Z') }]);
});

test('la falla SOAP declarada (Exception) muestra su message como detalle, también con HTTP 500', async () => {
  const a = new MockAgent();
  a.disableNetConnect();
  a.get('https://ws2.sii.cl').intercept({ path: RUTA, method: 'POST' }).reply(500, fx('reclamo-fault.xml'));
  await assert.rejects(
    registrarAccion('certificacion', 'tok', DOC, 'ACD', { dispatcher: a }),
    (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === 'SOAP_FAULT' && /Token de sesión inválido/.test(e.message),
  );
});
