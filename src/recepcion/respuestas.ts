import type { Certificado } from '../sii/certificado';
import { firmarReferencia } from '../sii/firma';
import { aIso88591 } from '../sii/codificacion';
import { validarContraXsd } from '../sii/validar-xsd';
import { asegurarLineasCortas, el, elLn, fechaHoraChile, unirLineas } from '../sii/xml';
import { normalizarRut } from '../rut';
import type { DteLeido, EnvioLeido } from './leer-envio';

// Las tres respuestas de intercambio entre contribuyentes (acuse de recepción del envío, recibo de
// mercaderías de la Ley 19.983 y resultado de la revisión comercial) comparten forma: un XML con
// la declaración ISO-8859-1, firmado con el mismo XMLDSig de la etapa 1 (RSA-SHA1, C14N 1.0) y validado
// contra su XSD antes de salir, porque lo que no pasa acá el emisor lo rechaza sin explicar por qué.

const DECLARACION = '<?xml version="1.0" encoding="ISO-8859-1"?>\n';
const NS = 'xmlns="http://www.sii.cl/SiiDte"';
const NS_XSI = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"';

export interface Receptor {
  /** Nuestro RUT: quien responde (RutResponde). */
  rut: string;
  /** Contacto que el emisor ve en la carátula de la respuesta. */
  correo: string;
}

// ---- Códigos de recepción ----
// VERIFICAR: los significados salen del enum del XSD RespuestaEnvioDTE_v10 (EstadoRecepEnv y EstadoRecepDTE);
// falta confirmar contra el «Formato de respuesta de intercambio» del SII cuál usa cada validador del
// SII cuando un envío falla por más de un motivo (acá se informa el primero: esquema, firma, RUT receptor).
export const ENV_CONFORME = 0;
export const ENV_ERROR_ESQUEMA = 1;
export const ENV_ERROR_FIRMA = 2;
export const ENV_RUT_RECEPTOR_AJENO = 3;
export const ENV_ARCHIVO_REPETIDO = 90;
export const ENV_ARCHIVO_ILEGIBLE = 91;
export const ENV_OTROS = 99;

export const DTE_OK = 0;
export const DTE_ERROR_FIRMA = 1;
export const DTE_ERROR_RUT_EMISOR = 2;
export const DTE_ERROR_RUT_RECEPTOR = 3;
export const DTE_REPETIDO = 4;
export const DTE_OTROS = 99;

/** Clave de `porDte`: dos DTE del mismo envío con el mismo tipo y folio son el mismo documento. */
export const claveDte = (tipo: number, folio: number): string => `${tipo}-${folio}`;

const GLOSA_ENVIO: Record<number, string> = {
  [ENV_CONFORME]: 'Envio recibido conforme',
  [ENV_ERROR_ESQUEMA]: 'Envio rechazado: no cumple el esquema XML',
  [ENV_ERROR_FIRMA]: 'Envio rechazado: la firma del envio no es valida',
  [ENV_RUT_RECEPTOR_AJENO]: 'Envio rechazado: el RUT receptor no corresponde',
  [ENV_ARCHIVO_REPETIDO]: 'Envio rechazado: archivo repetido',
  [ENV_ARCHIVO_ILEGIBLE]: 'Envio rechazado: archivo ilegible',
  [ENV_OTROS]: 'Envio rechazado: otros',
};
const GLOSA_DTE: Record<number, string> = {
  [DTE_OK]: 'DTE recibido OK',
  [DTE_ERROR_FIRMA]: 'DTE no recibido: error de firma',
  [DTE_ERROR_RUT_EMISOR]: 'DTE no recibido: error en RUT emisor',
  [DTE_ERROR_RUT_RECEPTOR]: 'DTE no recibido: error en RUT receptor',
  [DTE_REPETIDO]: 'DTE no recibido: DTE repetido',
  [DTE_OTROS]: 'DTE no recibido: el timbre electronico no es valido',
};

const mismoRut = (a: string, b: string): boolean => {
  try {
    return normalizarRut(a) === normalizarRut(b);
  } catch {
    return false;
  }
};

/**
 * Decide qué se le responde al emisor. El envío se rechaza entero por esquema, firma del set o RUT
 * receptor (en ese orden: un envío que ni cumple el esquema no merece más análisis). Cada DTE se
 * evalúa aparte: firma, RUT del emisor igual al de la carátula, RUT receptor propio, repetido (ya lo
 * tenemos) y timbre; un DTE malo no tumba al resto del envío.
 */
export function codigoRecepcion(
  envio: EnvioLeido,
  rutPropio: string,
  yaRecibido: (rut: string, tipo: number, folio: number) => boolean,
): { envio: number; porDte: Map<string, number> } {
  let codigoEnvio = ENV_CONFORME;
  if (!envio.esquemaOk) codigoEnvio = ENV_ERROR_ESQUEMA;
  else if (!envio.firmaSetOk) codigoEnvio = ENV_ERROR_FIRMA;
  else if (!mismoRut(envio.rutReceptor, rutPropio)) codigoEnvio = ENV_RUT_RECEPTOR_AJENO;

  const porDte = new Map<string, number>();
  for (const d of envio.dtes) {
    const clave = claveDte(d.tipo, d.folio);
    if (porDte.has(clave)) continue; // un folio repetido dentro del mismo envío se informa una vez
    let c = DTE_OK;
    if (!d.firmaOk) c = DTE_ERROR_FIRMA;
    else if (!mismoRut(d.rutEmisor, envio.rutEmisor)) c = DTE_ERROR_RUT_EMISOR;
    else if (!mismoRut(d.rutReceptor, rutPropio)) c = DTE_ERROR_RUT_RECEPTOR;
    else if (yaRecibido(d.rutEmisor, d.tipo, d.folio)) c = DTE_REPETIDO;
    else if (!d.tedOk) c = DTE_OTROS;
    porDte.set(clave, c);
  }
  return { envio: codigoEnvio, porDte };
}

// ---- Armado ----

/** Número único de hasta 10 dígitos (IdRespuesta, CodEnvio): segundos desde 1970 del momento de la respuesta. */
const numeroUnico = (ahora: Date): number => Math.floor(ahora.getTime() / 1000);

function validarYEmitir(xmlFirmado: string, esquema: 'RespuestaEnvioDTE' | 'EnvioRecibos', nombre: string): string {
  const salida = DECLARACION + xmlFirmado;
  // El tipo de la salida debe poder escribirse en ISO-8859-1 (aIso88591 rechaza lo que no cabe).
  aIso88591(salida);
  const v = validarContraXsd(salida, esquema);
  if (!v.ok) throw new Error(`${nombre} no pasa el esquema del SII: ${v.errores.slice(0, 3).join(' | ')}`);
  asegurarLineasCortas(salida);
  return salida;
}

function caratulaRespuesta(receptor: Receptor, rutRecibe: string, nroDetalles: number, idRespuesta: number, ahora: Date): string {
  return elLn('Caratula', [
    el('RutResponde', normalizarRut(receptor.rut)),
    el('RutRecibe', normalizarRut(rutRecibe)),
    el('IdRespuesta', idRespuesta),
    el('NroDetalles', nroDetalles),
    el('MailContacto', receptor.correo),
    el('TmstFirmaResp', fechaHoraChile(ahora)),
  ]).replace('<Caratula>', '<Caratula version="1.0">');
}

function envolverRespuesta(contenido: string, cert: Certificado): string {
  const sobre =
    `<RespuestaDTE ${NS} ${NS_XSI} xsi:schemaLocation="http://www.sii.cl/SiiDte RespuestaEnvioDTE_v10.xsd" version="1.0">` +
    `\n<Resultado ID="Resultado">\n${contenido}\n</Resultado>\n</RespuestaDTE>`;
  return firmarReferencia(sobre, 'Resultado', cert);
}

/**
 * Acuse de recepción del envío (`RecepcionEnvio`): le dice al emisor que el envío llegó y qué pasó con
 * cada DTE. Si el envío se rechaza no se detallan DTE (no se leyeron como válidos).
 * `yaRecibido` permite marcar DTE repetidos (código 4); sin él ninguno lo es.
 */
export function armarRespuestaRecepcion(
  envio: EnvioLeido,
  receptor: Receptor,
  cert: Certificado,
  ahora: Date,
  nombreArchivo: string,
  yaRecibido: (rut: string, tipo: number, folio: number) => boolean = () => false,
  opciones: { idRespuesta?: number; codEnvio?: number } = {},
): string {
  const codigos = codigoRecepcion(envio, receptor.rut, yaRecibido);
  const conforme = codigos.envio === ENV_CONFORME;
  const detalle = conforme
    ? envio.dtes.map((d) => {
        const c = codigos.porDte.get(claveDte(d.tipo, d.folio)) ?? DTE_OTROS;
        return el('RecepcionDTE', [
          el('TipoDTE', d.tipo),
          el('Folio', d.folio),
          el('FchEmis', d.fechaEmision),
          el('RUTEmisor', d.rutEmisor),
          el('RUTRecep', d.rutReceptor),
          el('MntTotal', d.montoTotal.toString()),
          el('EstadoRecepDTE', c),
          el('RecepDTEGlosa', GLOSA_DTE[c]),
        ]);
      })
    : [];
  const glosaEnvio = GLOSA_ENVIO[codigos.envio] + (codigos.envio === ENV_ERROR_ESQUEMA && envio.erroresEsquema[0] ? `: ${envio.erroresEsquema[0]}`.slice(0, 200) : '');
  const recepcion = elLn('RecepcionEnvio', [
    el('NmbEnvio', nombreArchivo),
    el('FchRecep', fechaHoraChile(ahora)),
    el('CodEnvio', opciones.codEnvio ?? numeroUnico(ahora)),
    el('EnvioDTEID', envio.setId),
    el('RutEmisor', envio.rutEmisor),
    el('RutReceptor', envio.rutReceptor),
    el('EstadoRecepEnv', codigos.envio),
    el('RecepEnvGlosa', glosaEnvio),
    conforme && envio.dtes.length > 0 ? el('NroDTE', envio.dtes.length) : undefined,
    ...detalle,
  ]);
  const contenido = unirLineas([caratulaRespuesta(receptor, envio.rutEmisor, 1, opciones.idRespuesta ?? numeroUnico(ahora), ahora), recepcion]);
  return validarYEmitir(envolverRespuesta(contenido, cert), 'RespuestaEnvioDTE', 'la respuesta de recepción');
}

/**
 * Acuse para un archivo que no se pudo leer (código 91): no hay `EnvioLeido` del cual sacar nada, así que
 * solo lleva lo que el llamador pudo rescatar del texto (el RUT del emisor, que la carátula exige como
 * `RutRecibe`) y el nombre del archivo. No informa DTE ni el ID del envío (se desconocen).
 */
export function armarRespuestaArchivoIlegible(
  rutEmisor: string,
  receptor: Receptor,
  cert: Certificado,
  ahora: Date,
  nombreArchivo: string,
  opciones: { idRespuesta?: number; codEnvio?: number } = {},
): string {
  const recepcion = elLn('RecepcionEnvio', [
    el('NmbEnvio', nombreArchivo),
    el('FchRecep', fechaHoraChile(ahora)),
    el('CodEnvio', opciones.codEnvio ?? numeroUnico(ahora)),
    el('EnvioDTEID', ''),
    el('RutEmisor', normalizarRut(rutEmisor)),
    el('EstadoRecepEnv', ENV_ARCHIVO_ILEGIBLE),
    el('RecepEnvGlosa', GLOSA_ENVIO[ENV_ARCHIVO_ILEGIBLE]),
  ]);
  const contenido = unirLineas([caratulaRespuesta(receptor, rutEmisor, 1, opciones.idRespuesta ?? numeroUnico(ahora), ahora), recepcion]);
  return validarYEmitir(envolverRespuesta(contenido, cert), 'RespuestaEnvioDTE', 'la respuesta de archivo ilegible');
}

// La declaración de la Ley 19.983, letra por letra como la FIJA el esquema (Recibos_v10.xsd: atributo
// `fixed` de <Declaracion>): cualquier otra variante, incluido «Art. 4°», no valida.
export const DECLARACION_LEY_19983 =
  'El acuse de recibo que se declara en este acto, de acuerdo a lo dispuesto en la letra b) del Art. 4, y la letra c) del Art. 5 de la Ley 19.983, acredita que la entrega de mercaderias o servicio(s) prestado(s) ha(n) sido recibido(s).';

function unSoloEmisor(dtes: DteLeido[]): string {
  if (dtes.length === 0) throw new Error('se necesita al menos un DTE');
  const emisor = dtes[0].rutEmisor;
  if (dtes.some((d) => !mismoRut(d.rutEmisor, emisor))) throw new Error('los DTE son de distintos emisores: se responde un envío por emisor');
  return emisor;
}

/**
 * Envío de recibos de mercaderías o servicios (Ley 19.983): un `Recibo` firmado por DTE y el set
 * firmado encima. Es lo que le da fuerza de título ejecutivo a la factura: quien firma (el titular
 * del certificado) declara que recibió lo facturado.
 */
export function armarEnvioRecibos(dtes: DteLeido[], receptor: Receptor, cert: Certificado, ahora: Date, recinto: string): string {
  const emisor = unSoloEmisor(dtes);
  const marca = fechaHoraChile(ahora);
  const recibos = dtes.map((d, i) => {
    const id = `Recibo${i + 1}`;
    // Se firma con sus declaraciones de namespace y se incrusta tal cual, sin quitárselas (igual que el DTE en
    // armarEnvio): el SII verifica el elemento extraído con las declaraciones que trae.
    const aislado =
      `<Recibo ${NS} ${NS_XSI} version="1.0">\n<DocumentoRecibo ID="${id}">\n` +
      unirLineas([
        el('TipoDoc', d.tipo),
        el('Folio', d.folio),
        el('FchEmis', d.fechaEmision),
        el('RUTEmisor', d.rutEmisor),
        el('RUTRecep', d.rutReceptor),
        el('MntTotal', d.montoTotal.toString()),
        el('Recinto', recinto),
        el('RutFirma', cert.rutTitular),
        el('Declaracion', DECLARACION_LEY_19983),
        el('TmstFirmaRecibo', marca),
      ]) +
      '\n</DocumentoRecibo>\n</Recibo>';
    return firmarReferencia(aislado, id, cert);
  });

  const sobre =
    `<EnvioRecibos ${NS} ${NS_XSI} xsi:schemaLocation="http://www.sii.cl/SiiDte EnvioRecibos_v10.xsd" version="1.0">\n` +
    '<SetRecibos ID="SetRecibos">\n<Caratula version="1.0">\n' +
    unirLineas([
      el('RutResponde', normalizarRut(receptor.rut)),
      el('RutRecibe', normalizarRut(emisor)),
      el('MailContacto', receptor.correo),
      el('TmstFirmaEnv', marca),
    ]) +
    '\n</Caratula>\n' +
    recibos.join('\n') +
    '\n</SetRecibos>\n</EnvioRecibos>';
  return validarYEmitir(firmarReferencia(sobre, 'SetRecibos', cert), 'EnvioRecibos', 'el envío de recibos');
}

export interface ResultadoDte {
  dte: DteLeido;
  /** 0 aceptado, 1 aceptado con discrepancias, 2 rechazado. */
  estado: 0 | 1 | 2;
  glosa: string;
  /** Código del motivo de rechazo o discrepancia (entero negativo de hasta 3 dígitos), si el emisor lo pide. */
  codRchDsc?: number;
  /** CodEnvio entregado en el acuse de recepción de este DTE; sin él se usa el número único de la respuesta. */
  codEnvio?: number;
}

/** Resultado de la revisión comercial (aceptación o rechazo) de uno o más DTE de un mismo emisor. */
export function armarResultadoDte(
  resultados: ResultadoDte[],
  receptor: Receptor,
  cert: Certificado,
  ahora: Date,
  opciones: { idRespuesta?: number } = {},
): string {
  const emisor = unSoloEmisor(resultados.map((r) => r.dte));
  const porDefecto = opciones.idRespuesta ?? numeroUnico(ahora);
  const detalle = resultados.map((r) =>
    el('ResultadoDTE', [
      el('TipoDTE', r.dte.tipo),
      el('Folio', r.dte.folio),
      el('FchEmis', r.dte.fechaEmision),
      el('RUTEmisor', r.dte.rutEmisor),
      el('RUTRecep', r.dte.rutReceptor),
      el('MntTotal', r.dte.montoTotal.toString()),
      el('CodEnvio', r.codEnvio ?? porDefecto),
      el('EstadoDTE', r.estado),
      el('EstadoDTEGlosa', r.glosa),
      r.codRchDsc !== undefined ? el('CodRchDsc', r.codRchDsc) : undefined,
    ]),
  );
  const contenido = unirLineas([caratulaRespuesta(receptor, emisor, resultados.length, porDefecto, ahora), ...detalle]);
  return validarYEmitir(envolverRespuesta(contenido, cert), 'RespuestaEnvioDTE', 'el resultado de los DTE');
}
