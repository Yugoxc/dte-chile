import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Almacen } from '../almacen';
import type { PrismaClient } from '../generated/prisma/client';
import { generarMuestras } from '../pdf/documento';
import { leerEnvioDte, type DteLeido } from '../recepcion/leer-envio';
import {
  armarEnvioRecibos,
  armarRespuestaRecepcion,
  armarResultadoDte,
  claveDte,
  codigoRecepcion,
  DTE_OK,
  ENV_CONFORME,
  ENV_ERROR_ESQUEMA,
  ENV_ERROR_FIRMA,
  ENV_RUT_RECEPTOR_AJENO,
  type Receptor,
  type ResultadoDte,
} from '../recepcion/respuestas';
import type { Certificado } from '../sii/certificado';
import { aIso88591 } from '../sii/codificacion';
import { dteDeEnvio, documentosDeEnvios } from './envios';

// Intercambio entre contribuyentes y muestras impresas de la certificación. En la web de certificación el SII
// entrega un EnvioDTE (por verificar si por correo al de intercambio de la empresa, que `leer-buzon` procesaría
// solo, o para bajarlo a mano y pasarlo a este script) y pide de vuelta los tres XML de respuesta (acuse de
// recepción, resultado comercial y recibo de mercaderías); acá se arman con el mismo código que usa la recepción
// real, así lo que se prueba es lo que después corre en producción.

export class ErrorIntercambio extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorIntercambio';
  }
}

export const ARCHIVO_RECEPCION = 'respuesta-recepcion.xml';
export const ARCHIVO_RECIBOS = 'envio-recibos.xml';
export const ARCHIVO_RESULTADO = 'resultado-dte.xml';

// VERIFICAR: el SII no publica un código de motivo (CodRchDsc) para la prueba de rechazo; es opcional en el XSD,
// así que no se informa. Si la web de certificación lo exigiera, agregarlo acá y en ResultadoDte.codRchDsc.
const GLOSA_ACEPTADO = 'DTE aceptado';
const GLOSA_RECHAZADO = 'DTE rechazado por el receptor';

export interface OpcionesIntercambio {
  /** Nuestro RUT y correo: quien responde. */
  receptor: Receptor;
  cert: Certificado;
  ahora: Date;
  /**
   * De dónde salen IdRespuesta y CodEnvio. En producción es la secuencia `RespuestaIntercambioSeq` (`siguienteNumero`
   * de la recepción): un número único por respuesta, sin repetirse aunque se corra dos veces en el mismo segundo.
   */
  siguienteNumero: () => Promise<number>;
  /** Nombre del archivo que mandó el SII (va en `NmbEnvio` del acuse). */
  nombreArchivo: string;
  /** Lugar donde se «recibió» la mercadería (≤ 80 caracteres); va firmado en cada recibo. */
  recinto: string;
  /** DTE a rechazar: `<folio>` o `<tipo>:<folio>`. Debe existir en el envío. */
  rechazar?: string[];
  /**
   * No exigir el timbre (TED) de los DTE. Solo para el set de intercambio de certificación: los DTE de prueba del SII
   * (emisor 88888888-8) traen un FRMT que no verifica contra su propio DD (visto en certificación, comprobado a mano),
   * y exigirlo dejaría sin recibir el DTE que el SII espera que se acepte. Firma, RUT y esquema se siguen exigiendo.
   */
  ignorarTimbre?: boolean;
}

export interface ResultadoIntercambio {
  /** Archivos por escribir, ya con la declaración ISO-8859-1 (se escriben con `escribirIntercambio`). */
  archivos: { nombre: string; xml: string }[];
  /** El envío cumple esquema, firma y RUT receptor. Si no, solo se arma el acuse (con el motivo) y no se sigue. */
  envioConforme: boolean;
  motivo?: string;
  /** Qué se respondió por DTE: código de recepción y estado comercial (null: no se evaluó porque no se recibió). */
  resumen: { tipo: number; folio: number; recepcion: number; estado: 0 | 2 | null }[];
  advertencias: string[];
}

type Rechazo = { tipo?: number; folio: number };

function leerRechazos(specs: string[]): Rechazo[] {
  return specs.map((s) => {
    const m = /^(?:(\d{1,3}):)?(\d{1,10})$/.exec(s.trim());
    if (!m) throw new ErrorIntercambio(`--rechazar ${s}: se espera <folio> o <tipo>:<folio>`);
    return { tipo: m[1] ? Number(m[1]) : undefined, folio: Number(m[2]) };
  });
}

function motivoDelEnvio(codigo: number, erroresEsquema: string[]): string {
  if (codigo === ENV_ERROR_ESQUEMA) return `el envío no cumple el esquema XML${erroresEsquema[0] ? `: ${erroresEsquema[0]}` : ''}`;
  if (codigo === ENV_ERROR_FIRMA) return 'la firma del envío (SetDTE) no verifica';
  if (codigo === ENV_RUT_RECEPTOR_AJENO) return 'el RUT receptor del envío no es el de la empresa';
  return `el envío se rechazó en la recepción (código ${codigo})`;
}

/**
 * Arma las respuestas de intercambio a un EnvioDTE del SII. Todos los DTE se aceptan salvo los de `rechazar`.
 * Un DTE que no se pudo recibir (firma, RUT, timbre) queda fuera del resultado y de los recibos: no se puede
 * aceptar comercialmente lo que técnicamente no se recibió. Un DTE rechazado tampoco lleva recibo de mercaderías
 * (no se firma que se recibió lo que se rechaza).
 */
export async function armarIntercambio(envioBytes: Buffer, o: OpcionesIntercambio): Promise<ResultadoIntercambio> {
  const rechazos = leerRechazos(o.rechazar ?? []);
  const leido = leerEnvioDte(envioBytes);
  const envio = o.ignorarTimbre ? { ...leido, dtes: leido.dtes.map((d) => ({ ...d, tedOk: true })) } : leido;
  // Un error de tipeo en --rechazar no puede terminar en «todo aceptado» sin que nadie se entere.
  for (const r of rechazos) {
    const calzan = envio.dtes.filter((d) => d.folio === r.folio && (r.tipo === undefined || d.tipo === r.tipo));
    if (calzan.length === 0) {
      throw new ErrorIntercambio(`--rechazar ${r.tipo !== undefined ? `${r.tipo}:` : ''}${r.folio}: el envío no trae ese documento (trae ${envio.dtes.map((d) => `${d.tipo}-${d.folio}`).join(', ') || 'ninguno'})`);
    }
    // Un envío del SII suele traer el mismo folio en tipos distintos (33-1 y 61-1): rechazar los dos por un folio
    // pelado sería adivinar. Se exige el tipo.
    if (calzan.length > 1) {
      throw new ErrorIntercambio(`--rechazar ${r.folio}: el folio calza con más de un documento (${calzan.map((d) => `${d.tipo}-${d.folio}`).join(', ')}); indicar <tipo>:<folio>`);
    }
  }
  const esRechazado = (d: DteLeido) => rechazos.some((r) => r.folio === d.folio && (r.tipo === undefined || r.tipo === d.tipo));

  const recepcion = codigoRecepcion(envio, o.receptor.rut, () => false);
  const idRecepcion = await o.siguienteNumero();
  const codEnvio = await o.siguienteNumero();
  const acuse = armarRespuestaRecepcion(envio, o.receptor, o.cert, o.ahora, o.nombreArchivo, () => false, { idRespuesta: idRecepcion, codEnvio });
  const archivos = [{ nombre: ARCHIVO_RECEPCION, xml: acuse }];
  const advertencias: string[] = [];

  const resumen = envio.dtes.map((d) => ({ tipo: d.tipo, folio: d.folio, recepcion: recepcion.porDte.get(claveDte(d.tipo, d.folio)) ?? 99, estado: null as 0 | 2 | null }));
  if (recepcion.envio !== ENV_CONFORME) {
    return { archivos, envioConforme: false, motivo: motivoDelEnvio(recepcion.envio, envio.erroresEsquema), resumen, advertencias };
  }

  const aptos: DteLeido[] = [];
  envio.dtes.forEach((d, i) => {
    if (resumen[i].recepcion === DTE_OK) {
      aptos.push(d);
      resumen[i].estado = esRechazado(d) ? 2 : 0;
    } else {
      advertencias.push(`el DTE tipo ${d.tipo} folio ${d.folio} no se recibió (código ${resumen[i].recepcion}): queda fuera del resultado y de los recibos`);
      // Pedir rechazar algo que ni siquiera se recibió no puede perderse en silencio: no hay resultado donde marcarlo.
      if (esRechazado(d)) advertencias.push(`--rechazar pidió el DTE tipo ${d.tipo} folio ${d.folio}, pero no se recibió: el rechazo no se aplicó (no hay resultado para ese documento)`);
    }
  });
  if (aptos.length === 0) return { archivos, envioConforme: true, motivo: 'ningún DTE del envío se pudo recibir', resumen, advertencias };

  const resultados: ResultadoDte[] = aptos.map((d) => {
    const rechazado = esRechazado(d);
    return { dte: d, estado: rechazado ? 2 : 0, glosa: rechazado ? GLOSA_RECHAZADO : GLOSA_ACEPTADO, codEnvio };
  });
  const idResultado = await o.siguienteNumero();
  archivos.push({ nombre: ARCHIVO_RESULTADO, xml: armarResultadoDte(resultados, o.receptor, o.cert, o.ahora, { idRespuesta: idResultado }) });

  // VERIFICAR: si la web de certificación espera un recibo de mercaderías por cada DTE del envío, incluso por el
  // rechazado, quitar este filtro. Hoy un DTE rechazado no lleva recibo (no se firma que se recibió lo que se rechaza).
  const recibidos = aptos.filter((d) => !esRechazado(d));
  if (recibidos.length > 0) archivos.push({ nombre: ARCHIVO_RECIBOS, xml: armarEnvioRecibos(recibidos, o.receptor, o.cert, o.ahora, o.recinto.slice(0, 80)) });
  else advertencias.push('todos los DTE se rechazaron: no hay envío de recibos');
  return { archivos, envioConforme: true, resumen, advertencias };
}

/** Escribe los archivos en ISO-8859-1 (la codificación que declaran y con la que se firmaron). */
export async function escribirIntercambio(r: ResultadoIntercambio, carpeta: string): Promise<string[]> {
  mkdirSync(carpeta, { recursive: true });
  for (const a of r.archivos) writeFileSync(join(carpeta, a.nombre), aIso88591(a.xml));
  return r.archivos.map((a) => a.nombre);
}

/**
 * PDF de muestras impresas de los documentos de esos envíos (por trackId): por documento, la copia tributaria y, en
 * 33, 34 y 46, la cedible a continuación.
 */
export async function muestrasDeEnvios(deps: { prisma: Pick<PrismaClient, 'envio'>; almacen: Almacen }, trackIds: string[]): Promise<Buffer> {
  const { empresa, documentos } = await documentosDeEnvios(deps, trackIds);
  if (documentos.length === 0) throw new ErrorIntercambio('los envíos indicados no tienen documentos con folio');
  const xmls = documentos.map(({ documento, envioXml }) => dteDeEnvio(envioXml, documento.tipo, documento.folio!));
  return generarMuestras(xmls, empresa);
}
