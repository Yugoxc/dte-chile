import { request } from 'undici';
import type { PrismaClient } from '../db';
import { normalizarRut, rutValido } from '../rut';
import { RUTAS, urlSii, type Ambiente } from './ambientes';
import { desdeIso88591 } from './codificacion';
import { ErrorSii } from './errores';
import type { OpcionesHttp } from './soap';

// El SII publica la lista de contribuyentes autorizados a emitir DTE con su correo de intercambio
// (donde se le manda el EnvioDTE al receptor). No hay manual del formato: todo lo de abajo es lo que
// se asume del archivo y debe confirmarse con una bajada real (certificación primero).
//
// VERIFICAR: separador de columnas.
const SEPARADOR = ';';
// VERIFICAR: orden de las columnas (RUT; razón social; N.º de resolución; fecha de resolución; correo de intercambio; …).
const COL = { rut: 0, razonSocial: 1, resolucionNumero: 2, resolucionFecha: 3, correo: 4 } as const;
// VERIFICAR: codificación del archivo (se asume ISO-8859-1, como el resto de lo que sale del SII).
const decodificar = desdeIso88591;
// VERIFICAR: formato de la fecha de resolución. Se aceptan dd-mm-aaaa, dd/mm/aaaa y aaaa-mm-dd.
const FECHA_DMA = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/;
const FECHA_AMD = /^(\d{4})-(\d{2})-(\d{2})$/;
// VERIFICAR: si el archivo trae una línea de títulos (se salta la que empiece con «RUT» sin contarla como mala).
const ES_CABECERA = /^\s*rut\s*(;|$)/i;
const CORREO = /^[^\s@;,<>]+@[^\s@;,<>]+\.[^\s@;,<>]+$/;

export interface ContribuyenteDirectorio {
  /** Formato canónico «76123456-0». */
  rut: string;
  razonSocial: string;
  resolucionNumero: number;
  /** Medianoche UTC del día de la resolución (la columna es `date`). */
  resolucionFecha: Date;
  /** En minúsculas: los correos no distinguen mayúsculas y así se compara y se guarda siempre igual. */
  correoIntercambio: string;
}

function fechaDe(texto: string): Date | null {
  const dma = FECHA_DMA.exec(texto);
  const amd = FECHA_AMD.exec(texto);
  const [d, m, a] = dma ? [Number(dma[1]), Number(dma[2]), Number(dma[3])] : amd ? [Number(amd[3]), Number(amd[2]), Number(amd[1])] : [0, 0, 0];
  const f = new Date(Date.UTC(a, m - 1, d));
  // Date.UTC corrige las fechas que no existen (31-02 → 03-03): se comprueba que no haya corrido.
  return a > 0 && f.getUTCFullYear() === a && f.getUTCMonth() === m - 1 && f.getUTCDate() === d ? f : null;
}

function leerLinea(linea: string): ContribuyenteDirectorio | null {
  const c = linea.split(SEPARADOR).map((x) => x.trim());
  if (c.length <= COL.correo) return null;
  const rutCrudo = c[COL.rut];
  if (!rutValido(rutCrudo)) return null;
  const numero = c[COL.resolucionNumero];
  if (!/^\d{1,9}$/.test(numero)) return null;
  const fecha = fechaDe(c[COL.resolucionFecha]);
  const correo = c[COL.correo].toLowerCase();
  if (!fecha || !CORREO.test(correo)) return null;
  return { rut: normalizarRut(rutCrudo), razonSocial: c[COL.razonSocial], resolucionNumero: Number(numero), resolucionFecha: fecha, correoIntercambio: correo };
}

/**
 * Lee el archivo del directorio. Una línea mala (RUT con dígito errado, correo vacío, fecha imposible…) se
 * salta y se cuenta: el archivo es de un tercero, sin manual, y una fila rota no debe tumbar toda la carga.
 * Las líneas en blanco y la cabecera no cuentan como malas.
 */
export function leerDirectorio(texto: string): { contribuyentes: ContribuyenteDirectorio[]; descartadas: number } {
  const contribuyentes: ContribuyenteDirectorio[] = [];
  let descartadas = 0;
  for (const linea of texto.split(/\r?\n/)) {
    if (linea.trim() === '' || ES_CABECERA.test(linea)) continue;
    const c = leerLinea(linea);
    if (c) contribuyentes.push(c);
    else descartadas++;
  }
  return { contribuyentes, descartadas };
}

/** Solo la lista de contribuyentes; quien necesite saber cuántas líneas se saltaron usa `leerDirectorio`. */
export function parsearDirectorio(texto: string): ContribuyenteDirectorio[] {
  return leerDirectorio(texto).contribuyentes;
}

/** Baja el archivo del directorio del ambiente (cookie TOKEN, igual que la subida de envíos). */
export async function descargarDirectorio(a: Ambiente, token: string, opts: OpcionesHttp = {}): Promise<string> {
  let res;
  try {
    res = await request(urlSii(a, RUTAS.directorio), {
      method: 'GET',
      dispatcher: opts.dispatcher,
      headers: { cookie: `TOKEN=${token}`, accept: 'text/plain,*/*' },
      // El archivo es grande (cientos de miles de contribuyentes): más margen que una consulta normal.
      headersTimeout: opts.timeoutMs ?? 120_000,
      bodyTimeout: opts.timeoutMs ?? 120_000,
    });
  } catch (e) {
    throw new ErrorSii(`sin respuesta del SII al bajar el directorio: ${e instanceof Error ? e.message : 'error de red'}`, 'RED', true);
  }
  let cuerpo: Buffer;
  try {
    cuerpo = Buffer.from(await res.body.arrayBuffer());
  } catch (e) {
    throw new ErrorSii(`respuesta del SII cortada al bajar el directorio: ${e instanceof Error ? e.message : 'error de red'}`, 'RED', true);
  }
  if (res.statusCode >= 400) throw new ErrorSii(`el SII respondió HTTP ${res.statusCode} al bajar el directorio`, `HTTP_${res.statusCode}`, true);
  const texto = decodificar(cuerpo);
  // Una sesión vencida o una página de error llegan como HTML con HTTP 200: no es el archivo.
  if (/^\s*<(!doctype|html)/i.test(texto)) throw new ErrorSii('el SII devolvió una página HTML en vez del directorio', 'RESPUESTA', true);
  return texto;
}

/** Correo de intercambio oficial del receptor en el ambiente, o null si no figura en el directorio. */
export async function correoIntercambioDe(prisma: PrismaClient, ambiente: string, rut: string): Promise<string | null> {
  let canonico: string;
  try {
    canonico = normalizarRut(rut);
  } catch {
    return null;
  }
  const fila = await prisma.contribuyenteAutorizado.findUnique({
    where: { ambiente_rut: { ambiente, rut: canonico } },
    select: { correoIntercambio: true },
  });
  return fila?.correoIntercambio ?? null;
}
