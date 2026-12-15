import { randomBytes } from 'node:crypto';
import { request } from 'undici';
import { RUTAS, urlSii, type Ambiente } from './ambientes';
import type { Certificado } from './certificado';
import { ErrorSii } from './errores';
import { firmarReferencia } from './firma';
import { parsearXml, type OpcionesHttp } from './soap';
import { validarContraXsd } from './validar-xsd';
import { asegurarLineasCortas, el, fechaHoraChile, unirLineas } from './xml';
import { separarRut } from '../rut';

export interface Caratula {
  rutEmisor: string;
  /** RUT de quien firma el envío: el titular del certificado. */
  rutEnvia: string;
  /**
   * El EnvioDTE que va al SII lleva el RUT del propio SII (`60803000-K`); el de intercambio, que va al
   * receptor por correo, lleva el RUT de ese receptor.
   */
  rutReceptor: string;
  fechaResolucion: string; // AAAA-MM-DD
  numeroResolucion: number;
}

const DECLARACION = '<?xml version="1.0" encoding="ISO-8859-1"?>\n';
const NS_DTE = '<DTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" version="1.0">';

/**
 * Sobre EnvioDTE con SetDTE firmado (ID="SetDoc", como en los ejemplos del SII).
 * Cada DTE ya viene firmado y se inserta TAL CUAL, con su raíz completa (xmlns y xmlns:xsi): NO se le quitan las
 * declaraciones aunque el sobre las repita.
 */
export function armarEnvio(dtesFirmados: string[], caratula: Caratula, cert: Certificado, ahora: Date): string {
  if (dtesFirmados.length === 0) throw new Error('el envío necesita al menos un DTE');
  const conteo = new Map<number, number>();
  for (const d of dtesFirmados) {
    const m = /<Documento ID="T(\d+)F\d+">/.exec(d);
    if (!m) throw new Error('DTE sin <Documento ID="T…F…">');
    conteo.set(Number(m[1]), (conteo.get(Number(m[1])) ?? 0) + 1);
  }
  const subtotales = [...conteo.entries()].sort((a, b) => a[0] - b[0]).map(([t, n]) => el('SubTotDTE', [el('TpoDTE', t), el('NroDTE', n)]));
  const cuerpo = dtesFirmados.map((d) => {
    if (!d.startsWith(NS_DTE)) throw new Error('el DTE no viene con la raíz esperada de armarDte');
    // Tal cual, con sus xmlns: el SII extrae el DTE del sobre y recalcula el digest con las declaraciones que trae el
    // propio <DTE>; si se quitan (aunque el sobre las declare) la firma no coincide (DTE-3-505).
    return d.replace(/^<\?xml[^>]*\?>\s*/, '');
  });

  // Saltos de línea (LF) entre etiquetas ANTES de firmar SetDoc: el SII rechaza líneas de 4090+ caracteres y el digest
  // del SetDTE cubre estos saltos. No se toca el texto de los DTE (ya firmados, con sus propios saltos).
  const sobre =
    '<EnvioDTE xmlns="http://www.sii.cl/SiiDte" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
    'xsi:schemaLocation="http://www.sii.cl/SiiDte EnvioDTE_v10.xsd" version="1.0">\n' +
    '<SetDTE ID="SetDoc">\n<Caratula version="1.0">\n' +
    unirLineas([
      el('RutEmisor', caratula.rutEmisor),
      el('RutEnvia', caratula.rutEnvia),
      el('RutReceptor', caratula.rutReceptor),
      el('FchResol', caratula.fechaResolucion),
      el('NroResol', caratula.numeroResolucion),
      el('TmstFirmaEnv', fechaHoraChile(ahora)),
      ...subtotales,
    ]) +
    '\n</Caratula>\n' +
    cuerpo.join('\n') +
    '\n</SetDTE>\n</EnvioDTE>';

  const firmado = DECLARACION + firmarReferencia(sobre, 'SetDoc', cert);
  const v = validarContraXsd(firmado, 'EnvioDTE');
  if (!v.ok) throw new Error(`el EnvioDTE no pasa el esquema del SII: ${v.errores.slice(0, 3).join(' | ')}`);
  asegurarLineasCortas(firmado);
  return firmado;
}

/**
 * Lo que hay que reusar de un EnvioDTE que ya emitimos para armar el de intercambio: sus DTE tal como se
 * firmaron y la resolución con que se emitió. Es nuestro propio XML (lo armó `armarEnvio`), por eso basta
 * cortar el texto: pasar por un DOM reserializaría el DTE y podría cambiar los bytes que firmó el timbre.
 */
export function leerEnvioPropio(envioXml: string): { dtes: string[]; fechaResolucion: string; numeroResolucion: number } {
  const CIERRA = '</DTE>';
  // Raíz completa (envíos actuales) o `<DTE version="1.0">` (envíos viejos ya guardados, a los que se les quitaron los xmlns).
  const ABRE = /<DTE(?= |>)[^>]*>/g;
  const dtes: string[] = [];
  for (let m = ABRE.exec(envioXml); m; m = ABRE.exec(envioXml)) {
    const fin = envioXml.indexOf(CIERRA, m.index);
    if (fin === -1) throw new Error('el EnvioDTE guardado tiene un DTE sin cerrar');
    const cuerpo = envioXml.slice(m.index + m[0].length, fin + CIERRA.length);
    // La raíz vieja sin xmlns se repone con la de armarDte (lo que `armarEnvio` exige); la completa va tal cual.
    dtes.push(m[0] === '<DTE version="1.0">' ? NS_DTE + cuerpo : m[0] + cuerpo);
    ABRE.lastIndex = fin + CIERRA.length;
  }
  const fecha = /<FchResol>(\d{4}-\d{2}-\d{2})<\/FchResol>/.exec(envioXml)?.[1];
  const numero = /<NroResol>(\d+)<\/NroResol>/.exec(envioXml)?.[1];
  if (dtes.length === 0 || !fecha || numero === undefined) throw new Error('el EnvioDTE guardado no trae DTE o resolución');
  return { dtes, fechaResolucion: fecha, numeroResolucion: Number(numero) };
}

// Estados de la subida (envio.pdf, 2.1). 0 = recibido. 5 (sin autenticar) y 9 (sistema
// bloqueado) y «otro» (error interno) se pueden reintentar; el resto es un error del
// envío mismo que no se arregla repitiéndolo.
const UPLOAD_REINTENTABLES = new Set(['5', '9']);
const UPLOAD_PERMANENTES = new Set(['1', '2', '3', '6', '7', '8']);
const GLOSAS_UPLOAD: Record<string, string> = {
  '1': 'el remitente no tiene permiso para enviar',
  '2': 'error en el tamaño del archivo',
  '3': 'archivo cortado',
  '5': 'no está autenticado (token vencido)',
  '6': 'empresa no autorizada a enviar archivos',
  '7': 'esquema inválido',
  '8': 'error en la firma del documento',
  '9': 'sistema bloqueado',
};

const USER_AGENT = 'Mozilla/4.0 (compatible; PROG 1.0; Windows NT 5.0; YComp 5.0.2.4)';

type RecepcionDte = { STATUS?: string; TRACKID?: string; DETAIL?: { ERROR?: string | string[] } };

/** Lee el RECEPCIONDTE de la respuesta; null si el cuerpo no es ese XML (una página de error, vacío…). */
function leerRecepcion(texto: string): RecepcionDte | null {
  try {
    return (parsearXml(texto) as { RECEPCIONDTE?: RecepcionDte }).RECEPCIONDTE ?? null;
  } catch {
    return null;
  }
}

/**
 * Cuerpo `multipart/form-data` armado a mano como un solo Buffer. El `FormData` de undici NO sirve para subir al SII:
 * con un archivo de ~100 KB el SII corta la conexión («other side closed», UND_ERR_SOCKET) y con uno de 30 KB responde
 * bien (diagnóstico contra maullin, 2026-12-07); el mismo archivo armado así, con content-length explícito y sin
 * stream, sube sin problema. Los bytes del archivo van tal cual (el XML ya viene en ISO-8859-1: no se recodifica) y el
 * boundary es aleatorio, solo [A-Za-z0-9], y se verifica que no esté dentro del archivo.
 */
export function cuerpoMultipart(campos: [string, string][], archivo: { nombre: string; bytes: Buffer }): { body: Buffer; contentType: string } {
  let boundary: string;
  do {
    boundary = `----sii${randomBytes(12).toString('hex')}`;
  } while (archivo.bytes.includes(boundary));
  const partes: Buffer[] = [];
  for (const [nombre, valor] of campos) {
    partes.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${nombre}"\r\n\r\n${valor}\r\n`, 'latin1'));
  }
  partes.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="archivo"; filename="${archivo.nombre}"\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: binary\r\n\r\n`,
      'latin1',
    ),
    archivo.bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
  );
  return { body: Buffer.concat(partes), contentType: `multipart/form-data; boundary=${boundary}` };
}

export async function subirEnvio(
  a: Ambiente,
  token: string,
  rutEnvia: string,
  rutEmpresa: string,
  xml: Buffer,
  opts: OpcionesHttp = {},
): Promise<string> {
  const sender = separarRut(rutEnvia);
  const company = separarRut(rutEmpresa);
  const { body, contentType } = cuerpoMultipart(
    [
      ['rutSender', sender.cuerpo],
      ['dvSender', sender.dv],
      ['rutCompany', company.cuerpo],
      ['dvCompany', company.dv],
    ],
    { nombre: 'envio.xml', bytes: xml },
  );

  let res;
  try {
    res = await request(urlSii(a, RUTAS.subida), {
      method: 'POST',
      dispatcher: opts.dispatcher,
      // «PROG 1.0» en el User-Agent hace que el SII conteste en XML (envio.pdf, 2.4).
      headers: { cookie: `TOKEN=${token}`, 'user-agent': USER_AGENT, accept: 'text/xml,*/*', 'content-type': contentType, 'content-length': String(body.length) },
      body,
      headersTimeout: opts.timeoutMs ?? 60_000,
      bodyTimeout: opts.timeoutMs ?? 60_000,
    });
  } catch (e) {
    throw new ErrorSii(`sin respuesta del SII al subir: ${e instanceof Error ? e.message : 'error de red'}`, 'RED', true);
  }
  let texto: string;
  try {
    texto = await res.body.text();
  } catch (e) {
    // Cortó a mitad de la respuesta: no sabemos si el SII alcanzó a recibirlo.
    throw new ErrorSii(`respuesta del SII cortada al subir: ${e instanceof Error ? e.message : 'error de red'}`, 'RED', true);
  }
  const r = leerRecepcion(texto);
  // Un HTTP de error (401, 403, 404, 408, 429, 5xx…) casi siempre es del lado de la infraestructura
  // (proxy, balanceador, sesión, límite de tasa): repetirlo puede resultar. El único rechazo
  // definitivo es el de contenido que el SII declara en el cuerpo (STATUS 1, 2, 3, 6, 7, 8), así que
  // si el cuerpo trae uno se respeta aunque venga con HTTP 400; en cualquier otro caso se reintenta.
  const statusDeContenido = r?.STATUS !== undefined ? String(r.STATUS) : undefined;
  if (res.statusCode >= 400 && !(statusDeContenido && UPLOAD_PERMANENTES.has(statusDeContenido))) {
    throw new ErrorSii(`el SII respondió HTTP ${res.statusCode} al subir`, `HTTP_${res.statusCode}`, true);
  }
  if (!r || r.STATUS === undefined) {
    throw new ErrorSii('respuesta de subida ilegible (no es RECEPCIONDTE)', 'RESPUESTA', true);
  }
  const status = String(r.STATUS);
  if (status !== '0') {
    const detalle = [r.DETAIL?.ERROR ?? []].flat().join(' | ');
    const base = GLOSAS_UPLOAD[status] ?? 'error interno del SII';
    throw new ErrorSii(`el SII rechazó el envío (STATUS ${status}): ${base}${detalle ? ` — ${detalle}` : ''}`, status, UPLOAD_REINTENTABLES.has(status) || !UPLOAD_PERMANENTES.has(status));
  }
  if (!r.TRACKID) throw new ErrorSii('el SII recibió el envío pero no entregó TRACKID', 'SIN_TRACKID', true);
  return String(r.TRACKID);
}
