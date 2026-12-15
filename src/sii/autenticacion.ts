import type { Dispatcher } from 'undici';
import { RUTAS, urlSii, type Ambiente } from './ambientes';
import type { Certificado } from './certificado';
import { ErrorSii } from './errores';
import { firmarDocumentoCompleto } from './firma';
import { llamarSoap, parsearXml, type OpcionesHttp } from './soap';

export { ErrorSii } from './errores';
export type { Ambiente } from './ambientes';

// Flujo del SII (autenticacion.pdf): getSeed → firmar <getToken><item><Semilla/>…
// con el certificado → getToken devuelve un TOKEN que va como cookie en el resto
// de las llamadas.

interface RespuestaSii {
  RESPUESTA?: {
    RESP_HDR?: { ESTADO?: string; GLOSA?: string };
    RESP_BODY?: { SEMILLA?: string; TOKEN?: string };
  };
}

// Estados de GetTokenFromSeed que son fallas pasajeras del lado del SII
// (08: «time-out del seed» u otros errores internos): repetir el flujo completo sirve.
const ESTADOS_REINTENTABLES = new Set(['08', '10', '-1', '-2']);

function leerRespuesta(inner: string): { estado: string; glosa: string; cuerpo: { SEMILLA?: string; TOKEN?: string } } {
  const r = (parsearXml(inner) as RespuestaSii).RESPUESTA;
  return {
    estado: String(r?.RESP_HDR?.ESTADO ?? ''),
    glosa: String(r?.RESP_HDR?.GLOSA ?? ''),
    cuerpo: r?.RESP_BODY ?? {},
  };
}

export async function obtenerSemilla(a: Ambiente, opts: OpcionesHttp = {}): Promise<string> {
  const url = urlSii(a, RUTAS.semilla);
  const inner = await llamarSoap(url, url, 'getSeed', {}, opts);
  const r = leerRespuesta(inner);
  if (r.estado !== '00' || !r.cuerpo.SEMILLA) {
    throw new ErrorSii(`el SII no entregó semilla (estado ${r.estado}) ${r.glosa}`.trim(), r.estado || 'SEMILLA', ESTADOS_REINTENTABLES.has(r.estado));
  }
  return r.cuerpo.SEMILLA;
}

// ── Token en memoria por ambiente + RUT del certificado ──
// El manual no publica cuánto dura un token. VERIFICAR: se asume que dura al
// menos 30 minutos y se renueva antes; además se invalida al recibir un error
// de token (estados 001/002/003 de las consultas) para no depender del supuesto.
const VIDA_TOKEN_MS = 30 * 60 * 1000;
const cache = new Map<string, { token: string; hasta: number }>();

const clave = (a: Ambiente, rut: string) => `${a}:${rut}`;

export function invalidarToken(a: Ambiente, rutTitular: string): void {
  cache.delete(clave(a, rutTitular));
}

export async function obtenerToken(
  a: Ambiente,
  cert: Certificado,
  opts: OpcionesHttp & { ahora?: () => number } = {},
): Promise<string> {
  const ahora = opts.ahora ?? Date.now;
  const k = clave(a, cert.rutTitular);
  const guardado = cache.get(k);
  if (guardado && guardado.hasta > ahora()) return guardado.token;

  const semilla = await obtenerSemilla(a, opts);
  const solicitud = firmarDocumentoCompleto(
    `<getToken><item><Semilla>${semilla}</Semilla></item></getToken>`,
    cert,
  );
  const url = urlSii(a, RUTAS.token);
  const inner = await llamarSoap(url, url, 'getToken', { pszXml: `<?xml version="1.0"?>${solicitud}` }, opts);
  const r = leerRespuesta(inner);
  if (r.estado !== '00' || !r.cuerpo.TOKEN) {
    throw new ErrorSii(`el SII rechazó la autenticación (estado ${r.estado}) ${r.glosa}`.trim(), r.estado || 'TOKEN', ESTADOS_REINTENTABLES.has(r.estado));
  }
  cache.set(k, { token: r.cuerpo.TOKEN, hasta: ahora() + VIDA_TOKEN_MS });
  return r.cuerpo.TOKEN;
}

export type { Dispatcher };
