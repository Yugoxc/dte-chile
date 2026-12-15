import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MockAgent } from 'undici';
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { armarEnvio, cuerpoMultipart, leerEnvioPropio, subirEnvio } from '../../src/sii/envio';
import { armarDte, type EntradaDocumento } from '../../src/sii/dte';
import { aIso88591 } from '../../src/sii/codificacion';
import { leerCaf } from '../../src/sii/caf';
import { leerPfx } from '../../src/sii/certificado';
import { validarContraXsd } from '../../src/sii/validar-xsd';
import { verificarFirmaXml, verificarTed } from '../../src/sii/verificar-firma';
import { ErrorSii } from '../../src/sii/errores';
import { crearCafDePrueba } from '../ayudas/caf-de-prueba';
import { crearPfxDePrueba } from '../ayudas/pfx-de-prueba';
import type { EmpresaEmisora } from '../../src/db';

const fx = (n: string) => readFileSync(new URL(`../fixtures/sii/${n}`, import.meta.url), 'utf8');
const RUT = '76222222-1';
const { pfx, clave } = crearPfxDePrueba({ rut: '11111111-1', vence: new Date('2030-01-01') });
const cert = leerPfx(pfx, clave);
const empresa: EmpresaEmisora = {
  rut: RUT, razonSocial: 'Empresa de Prueba SpA', giro: 'Servicios', acteco: [620100], direccion: 'Av. Providencia 1234',
  comuna: 'Providencia', ciudad: 'Santiago', resolucionNumero: 0, resolucionFecha: new Date('2026-12-01'), ambiente: 'certificacion',
};
const ahora = new Date('2026-12-06T15:30:00Z');
const entrada = (tipo: 33 | 34): EntradaDocumento => ({
  tipo,
  fechaEmision: '2026-12-06',
  receptor: { rut: '76123456-0', razonSocial: 'Cliente Ñandú SpA', giro: 'Comercio', direccion: 'Calle 1', comuna: 'Ñuñoa' },
  items: [{ nombre: 'Servicio', cantidad: 1, precioUnitario: 100000, exento: tipo === 34 }],
});
const dte = (tipo: 33 | 34, folio: number) =>
  armarDte(entrada(tipo), empresa, folio, leerCaf(crearCafDePrueba({ rut: RUT, tipo, desde: 1, hasta: 100 })), cert, ahora);
const caratula = { rutEmisor: RUT, rutEnvia: '11111111-1', rutReceptor: '60803000-K' as const, fechaResolucion: '2026-12-01', numeroResolucion: 0 };

function verificarFirma(xml: string, indice = 0): boolean {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const sig = doc.getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')[indice];
  const v = new SignedXml({ publicCert: cert.certificadoPem });
  v.loadSignature(sig);
  return v.checkSignature(xml);
}

test('el sobre con 2 DTE pasa el XSD EnvioDTE y todas las firmas verifican en su contexto', () => {
  const envio = armarEnvio([dte(33, 1), dte(34, 2)], caratula, cert, ahora);
  assert.deepEqual(validarContraXsd(envio, 'EnvioDTE').errores, []);
  assert.match(envio, /^<\?xml version="1\.0" encoding="ISO-8859-1"\?>/);
  assert.match(envio, /<SubTotDTE><TpoDTE>33<\/TpoDTE><NroDTE>1<\/NroDTE><\/SubTotDTE>\n<SubTotDTE><TpoDTE>34<\/TpoDTE><NroDTE>1<\/NroDTE><\/SubTotDTE>/);
  assert.match(envio, /<RutReceptor>60803000-K<\/RutReceptor>/);
  // Firmas: dos de Documento (índices 0 y 1) y la del SetDTE (la última, tras </SetDTE>).
  assert.equal(verificarFirma(envio, 0), true, 'firma del primer Documento dentro del sobre');
  assert.equal(verificarFirma(envio, 1), true, 'firma del segundo Documento dentro del sobre');
  assert.equal(verificarFirma(envio, 2), true, 'firma del SetDTE');
  assert.match(envio, /<\/SetDTE>\n<Signature xmlns="http:\/\/www\.w3\.org\/2000\/09\/xmldsig#">/);
  assert.match(envio, /<Reference URI="#SetDoc">/);
});

test('en el EnvioDTE final: la Reference de cada DTE lleva solo enveloped-signature, la de SetDoc sigue con C14N; cada DTE verifica aislado y en el sobre, y su TED también (DTE-3-505)', () => {
  const envio = armarEnvio([dte(33, 1), dte(34, 2)], caratula, cert, ahora);
  const referencias = [...envio.matchAll(/<Reference URI="#([^"]+)">[\s\S]*?<\/Reference>/g)];
  assert.deepEqual(referencias.map((m) => m[1]), ['T33F1', 'T34F2', 'SetDoc']);
  const transforms = (ref: string) => [...ref.matchAll(/<Transform Algorithm="([^"]+)"/g)].map((m) => m[1]);
  for (const m of referencias.slice(0, 2)) assert.deepEqual(transforms(m[0]), ['http://www.w3.org/2000/09/xmldsig#enveloped-signature'], m[1]);
  assert.deepEqual(transforms(referencias[2][0]), ['http://www.w3.org/TR/2001/REC-xml-c14n-20010315'], 'SetDoc');
  // Dentro del sobre (heredando sus namespaces) y cada DTE aislado con su raíz completa: ambos cuadran porque la raíz lleva xmlns y xmlns:xsi.
  assert.equal(verificarFirmaXml(envio, 'SetDoc'), true);
  const aislados = leerEnvioPropio(envio).dtes;
  assert.equal(aislados.length, 2);
  for (const [i, id] of ['T33F1', 'T34F2'].entries()) {
    assert.ok(aislados[i].startsWith('<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">'));
    assert.equal(verificarFirmaXml(aislados[i], id), true, `${id} aislado`);
    assert.equal(verificarFirmaXml(envio, id), true, `${id} en el sobre`);
    assert.equal(verificarTed(aislados[i]), true, `TED de ${id}`);
  }
});

test('el sobre deja cada DTE tal cual lo devolvió armarDte, con su raíz y sus xmlns (DTE-3-505)', () => {
  const dtes = [dte(33, 1), dte(34, 2)];
  const envio = armarEnvio(dtes, caratula, cert, ahora);
  assert.equal(envio.match(/<DTE /g)?.length, 2);
  for (const d of dtes) {
    assert.ok(d.startsWith('<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">'));
    assert.ok(envio.includes(d), 'bytes idénticos dentro del sobre');
  }
  assert.ok(!envio.includes('<DTE version="1.0">'));
  assert.deepEqual(leerEnvioPropio(envio).dtes, dtes);
});

test('leerEnvioPropio sigue leyendo los envíos viejos guardados con <DTE version="1.0"> (sin xmlns)', () => {
  const dtes = [dte(33, 1), dte(34, 2)];
  const NS = '<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">';
  const viejo = armarEnvio(dtes, caratula, cert, ahora).split(NS).join('<DTE version="1.0">');
  assert.equal(viejo.match(/<DTE version="1\.0">/g)?.length, 2);
  const r = leerEnvioPropio(viejo);
  assert.deepEqual(r.dtes, dtes);
  assert.equal(r.numeroResolucion, 0);
});

test('alterar el contenido invalida la firma del SetDTE', () => {
  const envio = armarEnvio([dte(33, 1)], caratula, cert, ahora);
  assert.equal(verificarFirma(envio.replace('<NroResol>0</NroResol>', '<NroResol>1</NroResol>'), 1), false);
});

test('un DTE sin la raíz esperada se rechaza (no se mete cualquier cosa en el sobre)', () => {
  assert.throws(() => armarEnvio(['<DTE></DTE>'], caratula, cert, ahora));
  assert.throws(() => armarEnvio([], caratula, cert, ahora));
});

const ORIGEN = 'https://maullin.sii.cl';
function agente() {
  const a = new MockAgent();
  a.disableNetConnect();
  return a;
}

test('subirEnvio manda multipart con rutSender, dvSender, rutCompany, dvCompany, archivo y la cookie del token', async () => {
  const a = agente();
  let cabeceras: Record<string, unknown> = {};
  let cuerpo: unknown;
  a.get(ORIGEN)
    .intercept({
      path: '/cgi_dte/UPL/DTEUpload',
      method: 'POST',
      headers: (h) => {
        cabeceras = h as Record<string, unknown>;
        return h['cookie'] === 'TOKEN=XAuSbYXiNh9Ik' && /PROG 1\.0/.test(String(h['user-agent']));
      },
      body: (b) => {
        cuerpo = b;
        return true;
      },
    })
    .reply(200, fx('subida-ok.xml'));
  const xml = aIso88591('<?xml version="1.0" encoding="ISO-8859-1"?><EnvioDTE>Ñandú</EnvioDTE>');
  const track = await subirEnvio('certificacion', 'XAuSbYXiNh9Ik', '11111111-1', RUT, xml, { dispatcher: a });
  assert.equal(track, '39');
  // El cuerpo es un Buffer armado a mano (no un FormData/stream de undici) con content-length explícito.
  assert.ok(Buffer.isBuffer(cuerpo), 'el cuerpo es un Buffer');
  const buf = cuerpo as Buffer;
  assert.equal(cabeceras['content-length'], String(buf.length));
  const boundary = /^multipart\/form-data; boundary=([A-Za-z0-9-]+)$/.exec(String(cabeceras['content-type']))?.[1];
  assert.ok(boundary);
  const texto = buf.toString('latin1');
  for (const [n, v] of [['rutSender', '11111111'], ['dvSender', '1'], ['rutCompany', '76222222'], ['dvCompany', '1']]) {
    assert.ok(texto.includes(`Content-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`), n);
  }
  assert.ok(buf.includes(xml), 'el archivo viaja en ISO-8859-1, byte por byte');
});

test('cuerpoMultipart arma exactamente la forma que acepta el SII, con los bytes del archivo intactos', () => {
  // Incluye bytes Latin-1 ≥ 0x80 (Ñ, ú) y un final sin salto de línea.
  const bytes = aIso88591('<EnvioDTE>Ñandú</EnvioDTE>');
  assert.ok(bytes.some((b) => b >= 0x80));
  const { body, contentType } = cuerpoMultipart([['rutSender', '11111111'], ['dvSender', '1']], { nombre: 'envio.xml', bytes });
  const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(contentType)![1];
  assert.match(boundary, /^[A-Za-z0-9-]+$/);
  const esperado = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="rutSender"\r\n\r\n11111111\r\n`, 'latin1'),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="dvSender"\r\n\r\n1\r\n`, 'latin1'),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="archivo"; filename="envio.xml"\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary\r\n\r\n`, 'latin1'),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
  ]);
  assert.deepEqual(body, esperado);
  // El archivo grande (100 KB, el que cortaba el FormData de undici) también queda entero.
  const grande = Buffer.concat([bytes, Buffer.alloc(100_000, 0xf1)]);
  const g = cuerpoMultipart([['rutSender', '1']], { nombre: 'envio.xml', bytes: grande });
  assert.ok(g.body.includes(grande));
});

test('el boundary de cuerpoMultipart nunca aparece dentro del archivo', () => {
  const b1 = /boundary=(.+)$/.exec(cuerpoMultipart([], { nombre: 'x.xml', bytes: Buffer.from('a') }).contentType)![1];
  assert.notEqual(b1, /boundary=(.+)$/.exec(cuerpoMultipart([], { nombre: 'x.xml', bytes: Buffer.from('a') }).contentType)![1], 'aleatorio');
  // Un archivo que contiene un boundary candidato obliga a generar otro: se simula con un archivo que trae el de la primera tirada imposible de predecir.
  for (let i = 0; i < 50; i++) {
    const bytes = Buffer.from('<x>------sii</x>');
    const { body, contentType } = cuerpoMultipart([], { nombre: 'x.xml', bytes });
    const b = /boundary=(.+)$/.exec(contentType)![1];
    assert.ok(!bytes.includes(b));
    assert.ok(body.includes(`--${b}--`));
  }
});

test('STATUS distinto de 0 lanza ErrorSii con el código y el detalle', async () => {
  const a = agente();
  a.get(ORIGEN).intercept({ path: '/cgi_dte/UPL/DTEUpload', method: 'POST' }).reply(200, fx('subida-esquema.xml'));
  await assert.rejects(
    subirEnvio('certificacion', 't', '11111111-1', RUT, Buffer.from('x'), { dispatcher: a }),
    (e: unknown) => e instanceof ErrorSii && e.codigo === '7' && e.reintentable === false && /LSX-00213/.test(e.message),
  );
});

test('sistema bloqueado (9) y 5xx se pueden reintentar', async () => {
  const a = agente();
  a.get(ORIGEN).intercept({ path: '/cgi_dte/UPL/DTEUpload', method: 'POST' }).reply(200, fx('subida-bloqueado.xml'));
  a.get(ORIGEN).intercept({ path: '/cgi_dte/UPL/DTEUpload', method: 'POST' }).reply(502, 'bad gateway');
  await assert.rejects(subirEnvio('certificacion', 't', '11111111-1', RUT, Buffer.from('x'), { dispatcher: a }), (e: unknown) => e instanceof ErrorSii && e.codigo === '9' && e.reintentable);
  await assert.rejects(subirEnvio('certificacion', 't', '11111111-1', RUT, Buffer.from('x'), { dispatcher: a }), (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === 'HTTP_502');
});

test('cualquier HTTP de error (401, 403, 404, 408, 429, 400, 502) se reintenta: el rechazo definitivo es solo el de contenido', async () => {
  for (const codigo of [400, 401, 403, 404, 408, 429, 502, 503]) {
    const a = agente();
    a.get(ORIGEN).intercept({ path: '/cgi_dte/UPL/DTEUpload', method: 'POST' }).reply(codigo, 'no');
    await assert.rejects(
      subirEnvio('certificacion', 't', '11111111-1', RUT, Buffer.from('x'), { dispatcher: a }),
      (e: unknown) => e instanceof ErrorSii && e.reintentable && e.codigo === `HTTP_${codigo}`,
      `HTTP ${codigo}`,
    );
  }
});

test('un rechazo de contenido explícito (STATUS 7) sigue siendo definitivo aunque venga con HTTP 400', async () => {
  const a = agente();
  a.get(ORIGEN).intercept({ path: '/cgi_dte/UPL/DTEUpload', method: 'POST' }).reply(400, fx('subida-esquema.xml'));
  await assert.rejects(
    subirEnvio('certificacion', 't', '11111111-1', RUT, Buffer.from('x'), { dispatcher: a }),
    (e: unknown) => e instanceof ErrorSii && e.codigo === '7' && !e.reintentable,
  );
});
