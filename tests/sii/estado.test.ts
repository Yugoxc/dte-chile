import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MockAgent } from 'undici';
import { consultarDte, consultarEnvio, esErrorDeToken } from '../../src/sii/estado';
import { ErrorSii } from '../../src/sii/errores';

const fx = (n: string) => readFileSync(new URL(`../fixtures/sii/${n}`, import.meta.url), 'utf8');
const ORIGEN = 'https://maullin.sii.cl';

async function estadoEnvio(fixture: string) {
  const a = new MockAgent();
  a.disableNetConnect();
  let cuerpo = '';
  a.get(ORIGEN)
    .intercept({
      path: '/DTEWS/QueryEstUp.jws',
      method: 'POST',
      headers: (h) => h['cookie'] === 'TOKEN=tok',
      body: (b) => {
        cuerpo = String(b);
        return true;
      },
    })
    .reply(200, fx(fixture));
  const r = await consultarEnvio('certificacion', 'tok', '76222222-1', '53292', { dispatcher: a });
  return { r, cuerpo };
}

test('en proceso', async () => {
  const { r, cuerpo } = await estadoEnvio('estado-envio-proceso.xml');
  assert.equal(r.estado, 'en_proceso');
  assert.match(cuerpo, /<RutCompania[^>]*>76222222<\/RutCompania>/);
  assert.match(cuerpo, /<DvCompania[^>]*>1<\/DvCompania>/);
  assert.match(cuerpo, /<TrackId[^>]*>53292<\/TrackId>/);
  assert.match(cuerpo, /<Token[^>]*>tok<\/Token>/);
});

test('aceptado, con reparos y rechazado', async () => {
  assert.equal((await estadoEnvio('estado-envio-aceptado.xml')).r.estado, 'aceptado');
  assert.equal((await estadoEnvio('estado-envio-reparos.xml')).r.estado, 'aceptado_con_reparos');
  const rech = (await estadoEnvio('estado-envio-rechazado.xml')).r;
  assert.equal(rech.estado, 'rechazado');
  assert.match(rech.detalle, /rechazados 1/);
});

test('rechazo del envío completo por esquema (RSC)', async () => {
  const { r } = await estadoEnvio('estado-envio-esquema.xml');
  assert.equal(r.estado, 'rechazado');
  assert.match(r.detalle, /esquema/);
});

test('error de token (001) lanza ErrorSii reintentable identificable', async () => {
  await assert.rejects(estadoEnvio('estado-envio-token.xml'), (e: unknown) => esErrorDeToken(e) && e instanceof ErrorSii && e.reintentable);
});

test('consultarDte manda la fecha como DDMMAAAA y devuelve el estado', async () => {
  const a = new MockAgent();
  a.disableNetConnect();
  let cuerpo = '';
  a.get(ORIGEN)
    .intercept({ path: '/DTEWS/QueryEstDte.jws', method: 'POST', body: (b) => ((cuerpo = String(b)), true) })
    .reply(200, fx('estado-dte-dok.xml'));
  const r = await consultarDte('certificacion', 'tok', { rutConsultante: '11111111-1', rutEmisor: '76222222-1', rutReceptor: '76123456-0', tipo: 33, folio: 5, fechaEmision: '2026-12-06', montoTotal: 119000 }, { dispatcher: a });
  assert.equal(r.codigo, 'DOK');
  assert.match(cuerpo, /<FechaEmisionDte[^>]*>06122026<\/FechaEmisionDte>/);
  assert.match(cuerpo, /<MontoDte[^>]*>119000<\/MontoDte>/);
  assert.match(cuerpo, /<TipoDte[^>]*>33<\/TipoDte>/);
});

// Respuesta de QueryEstUp con el encabezado dado (los estados de estado_envio.pdf, cap. 3.3, 3.5 y 4).
function sobreEstado(hdr: string): string {
  const inner = `<?xml version="1.0" encoding="UTF-8"?><SII:RESPUESTA xmlns:SII="http://www.sii.cl/XMLSchema"><SII:RESP_HDR>${hdr}</SII:RESP_HDR></SII:RESPUESTA>`;
  const esc = inner.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><ns1:getEstUpResponse xmlns:ns1="https://maullin.sii.cl/DTEWS/QueryEstUp.jws"><getEstUpReturn>${esc}</getEstUpReturn></ns1:getEstUpResponse></soapenv:Body></soapenv:Envelope>`;
}
async function consultaConEstado(hdr: string) {
  const a = new MockAgent();
  a.disableNetConnect();
  a.get(ORIGEN).intercept({ path: '/DTEWS/QueryEstUp.jws', method: 'POST' }).reply(200, sobreEstado(hdr));
  return consultarEnvio('certificacion', 'tok', '76222222-1', '1', { dispatcher: a });
}

test('los tres rechazos de envío del SII (RSC, RFR, RCT) son rechazado', async () => {
  for (const c of ['RSC', 'RFR', 'RCT']) {
    const r = await consultaConEstado(`<ESTADO>${c}</ESTADO><GLOSA>x</GLOSA>`);
    assert.equal(r.estado, 'rechazado', c);
  }
});

test('SOK (que el PDF imprime también como SDK), CRT, FOK y PDR siguen en proceso', async () => {
  for (const c of ['SOK', 'SDK', 'CRT', 'FOK', 'PDR', 'REC']) {
    assert.equal((await consultaConEstado(`<ESTADO>${c}</ESTADO><GLOSA>x</GLOSA>`)).estado, 'en_proceso', c);
  }
});

test('un estado que el SII no documenta (PRD, 05, XYZ) no se adivina: ErrorSii no reintentable', async () => {
  for (const c of ['PRD', '05', 'XYZ']) {
    await assert.rejects(consultaConEstado(`<ESTADO>${c}</ESTADO>`), (e: unknown) => e instanceof ErrorSii && !e.reintentable && /no reconocido/.test(e.message), c);
  }
});

test('errores de consulta -N: los de permiso o RUT son definitivos; los de proceso se reintentan', async () => {
  for (const c of ['-3', '-6', '-10', '-13']) {
    await assert.rejects(consultaConEstado(`<ESTADO>${c}</ESTADO>`), (e: unknown) => e instanceof ErrorSii && !e.reintentable, c);
  }
  await assert.rejects(consultaConEstado('<ESTADO>-11</ESTADO><ERR_CODE>1</ERR_CODE>'), (e: unknown) => e instanceof ErrorSii && !e.reintentable);
  for (const c of ['-1', '-2', '-4', '-5', '-7', '-8', '-9', '-12', '-14']) {
    await assert.rejects(consultaConEstado(`<ESTADO>${c}</ESTADO>`), (e: unknown) => e instanceof ErrorSii && e.reintentable, c);
  }
  await assert.rejects(consultaConEstado('<ESTADO>-11</ESTADO><ERR_CODE>2</ERR_CODE>'), (e: unknown) => e instanceof ErrorSii && e.reintentable);
});

test('un HTTP 4xx en una consulta (403, 404) se reintenta, no queda como estado desconocido', async () => {
  for (const codigo of [401, 403, 404]) {
    const a = new MockAgent();
    a.disableNetConnect();
    a.get(ORIGEN).intercept({ path: '/DTEWS/QueryEstUp.jws', method: 'POST' }).reply(codigo, 'no');
    await assert.rejects(
      consultarEnvio('certificacion', 'tok', '76222222-1', '1', { dispatcher: a }),
      (e: unknown) => e instanceof ErrorSii && e.reintentable,
      `HTTP ${codigo}`,
    );
  }
});

test('consultarDte: un error de consulta -N del SII (estado_dte 3.5.3) es ErrorSii reintentable, no un «código» que alguien interprete', async () => {
  for (const c of ['-1', '-2', '-3', '-4']) {
    const a = new MockAgent();
    a.disableNetConnect();
    const inner = `<?xml version="1.0" encoding="UTF-8"?><SII:RESPUESTA xmlns:SII="http://www.sii.cl/XMLSchema"><SII:RESP_HDR><ESTADO>${c}</ESTADO></SII:RESP_HDR></SII:RESPUESTA>`.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const sobre = `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body><ns1:getEstDteResponse xmlns:ns1="x"><getEstDteReturn>${inner}</getEstDteReturn></ns1:getEstDteResponse></soapenv:Body></soapenv:Envelope>`;
    a.get(ORIGEN).intercept({ path: '/DTEWS/QueryEstDte.jws', method: 'POST' }).reply(200, sobre);
    await assert.rejects(
      consultarDte('certificacion', 'tok', { rutConsultante: '11111111-1', rutEmisor: '76222222-1', rutReceptor: '76123456-0', tipo: 33, folio: 5, fechaEmision: '2026-12-06', montoTotal: 119000 }, { dispatcher: a }),
      (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === `CONSULTA_${c}`,
      c,
    );
  }
});
