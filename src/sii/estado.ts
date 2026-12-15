import { RUTAS, urlSii, type Ambiente } from './ambientes';
import { ErrorSii } from './errores';
import { llamarSoap, parsearXml, type OpcionesHttp } from './soap';
import { separarRut } from '../rut';

export interface ResultadoEnvio {
  estado: 'en_proceso' | 'aceptado' | 'aceptado_con_reparos' | 'rechazado';
  detalle: string;
}

export interface ResultadoDte {
  /** DOK, DNK, FAU, FNA, FAN, EMP, TMD, TMC, MMD, MMC, AND, ANC (estado_dte.pdf, 3.3). */
  codigo: string;
  glosa: string;
}

interface RespuestaEstado {
  RESPUESTA?: {
    RESP_HDR?: { ESTADO?: string; GLOSA?: string; TRACKID?: string; ERR_CODE?: string; GLOSA_ERR?: string };
    RESP_BODY?: { TIPO_DOCTO?: string; INFORMADOS?: string; ACEPTADOS?: string; RECHAZADOS?: string; REPAROS?: string };
  };
}

// Estados intermedios del envío (estado_envio.pdf, 3.3): el SII sigue trabajando.
// REC (recibido) no está en el PDF pero el SII lo usa en su sitio, y el PDF imprime SOK
// también como «SDK» en su ejemplo 4.2: ambos se tratan como «en proceso».
const EN_PROCESO = new Set(['REC', 'SOK', 'SDK', 'CRT', 'FOK', 'PDR']);
// Los tres rechazos de envío que documenta el SII (3.3; ejemplos 4.1, 4.4 y 4.7): esquema,
// firma y carátula. El envío completo no sirve y repetirlo igual no lo arregla.
const RECHAZADO_TOTAL: Record<string, string> = {
  RSC: 'rechazado por error en el esquema',
  RFR: 'rechazado por error en la firma',
  RCT: 'rechazado por error en la carátula',
};

// Errores de token de las consultas (estado_envio.pdf, 3.5.2): hay que pedir otro token.
const ERRORES_TOKEN = new Set(['001', '002', '003']);

// «Otros errores» de la consulta (3.5.3, ejemplos 4.9 a 4.22). Los que hablan del usuario o
// del RUT (-3 no existe, -6 no autorizado, -10 valida RUT, -13 RUT nulo) y ERR_CODE 1 de
// -11 («el envío no es de la empresa») no cambian por repetir la consulta: son definitivos y
// los resuelve una persona. El resto (-1, -2, -4, -5, -7, -8, -9, -12, -14 y -11 con ERR_CODE 2)
// son fallas de proceso del SII: se reintentan con la espera de siempre.
const CONSULTA_DEFINITIVA = new Set(['-3', '-6', '-10', '-13']);

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function leer(inner: string) {
  const r = (parsearXml(inner) as RespuestaEstado).RESPUESTA;
  return { hdr: r?.RESP_HDR ?? {}, body: r?.RESP_BODY ?? {} };
}

export function esErrorDeToken(e: unknown): boolean {
  return e instanceof ErrorSii && e.codigo.startsWith('TOKEN_');
}

export async function consultarEnvio(
  a: Ambiente,
  token: string,
  rutEmpresa: string,
  trackId: string,
  opts: OpcionesHttp = {},
): Promise<ResultadoEnvio> {
  const { cuerpo, dv } = separarRut(rutEmpresa);
  const url = urlSii(a, RUTAS.estadoEnvio);
  // VERIFICAR: los nombres de parámetros salen del WSDL (RutCompania, DvCompania, TrackId, Token);
  // el ejemplo de estado_envio.pdf usa Rut/Dv. Si el SII responde con error de parámetros, probar con esos.
  const inner = await llamarSoap(url, url, 'getEstUp', { RutCompania: cuerpo, DvCompania: dv, TrackId: trackId, Token: token }, { ...opts, cookieToken: token });
  const { hdr, body } = leer(inner);
  const estado = String(hdr.ESTADO ?? '');
  const glosa = String(hdr.GLOSA ?? '').trim();

  if (ERRORES_TOKEN.has(estado)) throw new ErrorSii(`token rechazado por el SII (${estado})`, `TOKEN_${estado}`, true);
  if (estado in RECHAZADO_TOTAL) return { estado: 'rechazado', detalle: `${RECHAZADO_TOTAL[estado]}${glosa ? `: ${glosa}` : ''}` };
  if (EN_PROCESO.has(estado)) return { estado: 'en_proceso', detalle: glosa || estado };

  if (estado === 'EPR') {
    const informados = num(body.INFORMADOS);
    const aceptados = num(body.ACEPTADOS);
    const rechazados = num(body.RECHAZADOS);
    const reparos = num(body.REPAROS);
    const resumen = `informados ${informados}, aceptados ${aceptados}, rechazados ${rechazados}, reparos ${reparos}`;
    if (rechazados > 0) return { estado: 'rechazado', detalle: `envío procesado: ${resumen}` };
    // VERIFICAR: no se sabe si el SII cuenta un documento con reparos también en ACEPTADOS.
    // Se trata REPAROS como prioridad sobre ACEPTADOS para no ocultar una observación.
    if (reparos > 0) return { estado: 'aceptado_con_reparos', detalle: `envío procesado: ${resumen}` };
    if (aceptados > 0) return { estado: 'aceptado', detalle: `envío procesado: ${resumen}` };
    return { estado: 'en_proceso', detalle: `envío procesado sin resultado por documento: ${resumen}` };
  }

  if (/^-\d+$/.test(estado)) {
    const errCode = String(hdr.ERR_CODE ?? '');
    const definitivo = CONSULTA_DEFINITIVA.has(estado) || (estado === '-11' && errCode === '1');
    throw new ErrorSii(`consulta de envío con error del SII (estado ${estado}${errCode ? `, ERR_CODE ${errCode}` : ''}) ${glosa}`.trim(), `CONSULTA_${estado}`, !definitivo);
  }
  // Cualquier otro estado (PRD y «05» de los ejemplos 4.5 y 4.6 del PDF, o uno nuevo): no se
  // sabe qué es, no se adivina. El worker lo deja en revisión y avisa de inmediato.
  throw new ErrorSii(`estado de envío no reconocido «${estado}» ${glosa}`.trim(), estado || 'ESTADO', false);
}

export async function consultarDte(
  a: Ambiente,
  token: string,
  datos: {
    rutConsultante: string;
    rutEmisor: string;
    rutReceptor: string;
    tipo: number;
    folio: number;
    fechaEmision: string; // AAAA-MM-DD
    montoTotal: number;
  },
  opts: OpcionesHttp = {},
): Promise<ResultadoDte> {
  const c = separarRut(datos.rutConsultante);
  const e = separarRut(datos.rutEmisor);
  const r = separarRut(datos.rutReceptor);
  const [aaaa, mm, dd] = datos.fechaEmision.split('-');
  const url = urlSii(a, RUTAS.estadoDte);
  const inner = await llamarSoap(
    url,
    url,
    'getEstDte',
    {
      RutConsultante: c.cuerpo,
      DvConsultante: c.dv,
      RutCompania: e.cuerpo,
      DvCompania: e.dv,
      RutReceptor: r.cuerpo,
      DvReceptor: r.dv,
      TipoDte: String(datos.tipo),
      FolioDte: String(datos.folio),
      // El SII pide la fecha como DDMMAAAA (estado_dte.pdf, tabla 3-2).
      FechaEmisionDte: `${dd}${mm}${aaaa}`,
      MontoDte: String(datos.montoTotal),
      Token: token,
    },
    { ...opts, cookieToken: token },
  );
  const { hdr } = leer(inner);
  const codigo = String(hdr.ESTADO ?? '');
  if (ERRORES_TOKEN.has(codigo)) throw new ErrorSii(`token rechazado por el SII (${codigo})`, `TOKEN_${codigo}`, true);
  if (!codigo) throw new ErrorSii('respuesta de estado de DTE ilegible', 'RESPUESTA', true);
  // «Otros errores» de la consulta (estado_dte.pdf, 3.5.3: -1 a -4): fallas de proceso del SII, no un
  // estado del documento. Se reintenta; jamás se interpreta como «no recibido» ni como veredicto.
  if (/^-\d+$/.test(codigo)) throw new ErrorSii(`consulta de DTE con error del SII (estado ${codigo})`, `CONSULTA_${codigo}`, true);
  return { codigo, glosa: [hdr.GLOSA, hdr.GLOSA_ERR].filter(Boolean).map((s) => String(s).trim()).join(' · ') };
}
